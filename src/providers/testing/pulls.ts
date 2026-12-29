import { RepoError } from '../../errors.ts';
import { decodeCursor, encodeCursor } from '../../pagination.ts';
import type {
  PullRequest,
  PullReview,
  PullState,
  ProviderName,
  RepoProvider,
} from '../../types.ts';

const PAGE_SIZE = 2;

export interface InMemoryPullSeed {
  number?: number;
  id?: string;
  title: string;
  body?: string;
  head: string;
  headSha?: string;
  base?: string;
  state?: PullState;
  draft?: boolean;
  merged?: boolean;
  labels?: string[];
  assignees?: string[];
}

export function createInMemoryPullStore(seed: Record<string, InMemoryPullSeed[]> | undefined) {
  const pulls = new Map<string, PullRequest[]>();
  const pullReviews = new Map<string, PullReview[]>();
  for (const [repo, list] of Object.entries(seed ?? {})) {
    let nCounter = 0;
    pulls.set(
      repo,
      list.map((s) => {
        const number = s.number ?? ++nCounter;
        nCounter = Math.max(nCounter, number);
        return {
          id: s.id ?? `pr-${repo.replace(/\W+/g, '-')}-${number}`,
          number,
          repo,
          title: s.title,
          body: s.body ?? '',
          state: s.state ?? 'open',
          draft: s.draft ?? false,
          merged: s.merged ?? false,
          head: {
            ref: s.head.replace(/^[^:]+:/, ''),
            sha: s.headSha ?? `sha-head-${number}`,
            repo,
          },
          base: { ref: s.base ?? 'main', sha: `sha-base-${number}`, repo },
          labels: s.labels ?? [],
          assignees: s.assignees ?? [],
          requestedReviewers: [],
          createdAt: new Date(),
          raw: s,
        };
      }),
    );
  }
  return { pulls, pullReviews };
}

export function createInMemoryPullMethods(
  store: ReturnType<typeof createInMemoryPullStore>,
  name: ProviderName,
  branchesForRepo: (repo: string) => Array<{ name: string }> | undefined,
): Pick<
  RepoProvider,
  | 'listPulls'
  | 'getPull'
  | 'getPullByBranches'
  | 'createPull'
  | 'updatePull'
  | 'mergePull'
  | 'updatePullBranch'
  | 'listPullCommits'
  | 'listPullFiles'
  | 'getPullDiff'
  | 'listPullReviews'
  | 'createPullReview'
  | 'requestPullReviewers'
> {
  let nextId = 5000;
  let nextReviewId = 1;

  const notFound = (msg: string) => new RepoError(msg, { code: 'not_found', provider: name });

  function paginate<T>(items: T[], cursor?: string) {
    const offset = cursor ? decodeCursor<{ offset: number }>(name, cursor).offset : 0;
    const nextOffset = offset + PAGE_SIZE;
    return {
      data: items.slice(offset, nextOffset),
      cursor: nextOffset < items.length ? encodeCursor(name, { offset: nextOffset }) : undefined,
    };
  }

  function listFor(repo: string): PullRequest[] {
    const list = store.pulls.get(repo);
    if (!list) throw notFound(`Unknown repository: ${repo}`);
    return list;
  }

  function findPull(repo: string, number: number): PullRequest {
    const found = listFor(repo).find((p) => p.number === number);
    if (!found) throw notFound(`Unknown pull request #${number} in ${repo}`);
    return found;
  }

  function headMatches(repo: string, ref: string, query: string): boolean {
    const owner = repo.split('/')[0] ?? '';
    return ref === query || `${owner}:${ref}` === query;
  }

  return {
    async listPulls(params) {
      let list = listFor(params.repo);
      const state = params.state ?? 'open';
      if (state !== 'all') list = list.filter((p) => p.state === state);
      if (params.base) list = list.filter((p) => p.base.ref === params.base);
      if (params.head)
        list = list.filter((p) => headMatches(params.repo, p.head.ref, params.head!));
      return paginate(list, params.cursor);
    },

    async getPull(params) {
      return findPull(params.repo, params.number);
    },

    async getPullByBranches(params) {
      const state = params.state ?? 'open';
      return listFor(params.repo).filter(
        (p) =>
          (state === 'all' || p.state === state) &&
          p.base.ref === params.base &&
          headMatches(params.repo, p.head.ref, params.head),
      );
    },

    async createPull(params) {
      const list = listFor(params.repo);
      const number = list.reduce((m, p) => Math.max(m, p.number), 0) + 1;
      const pr: PullRequest = {
        id: `pull-${++nextId}`,
        number,
        repo: params.repo,
        title: params.title,
        body: params.body ?? '',
        state: 'open',
        draft: params.draft ?? false,
        merged: false,
        head: {
          ref: params.head.replace(/^[^:]+:/, ''),
          sha: `sha-head-${++nextId}`,
          repo: params.repo,
        },
        base: { ref: params.base },
        labels: params.labels ? [...params.labels] : [],
        assignees: params.assignees ? [...params.assignees] : [],
        requestedReviewers: [],
        createdAt: new Date(),
        raw: params,
      };
      list.push(pr);
      return pr;
    },

    async updatePull(params) {
      const pr = findPull(params.repo, params.number);
      if (params.title !== undefined) pr.title = params.title;
      if (params.body !== undefined) pr.body = params.body;
      if (params.base !== undefined) pr.base = { ...pr.base, ref: params.base };
      if (params.state !== undefined) pr.state = params.state;
      if (params.draft !== undefined) pr.draft = params.draft;
      if (params.labels !== undefined) pr.labels = [...params.labels];
      if (params.assignees !== undefined) pr.assignees = [...params.assignees];
      pr.updatedAt = new Date();
      return pr;
    },

    async mergePull(params) {
      const pr = findPull(params.repo, params.number);
      if (pr.merged) return { merged: true, sha: pr.mergeCommitSha ?? 'already-merged' };
      if (pr.state === 'closed') throw notFound(`Cannot merge closed pull request #${pr.number}`);
      pr.merged = true;
      pr.state = 'closed';
      pr.mergedAt = new Date();
      const sha = `merge-${pr.repo.replace(/\W+/g, '-')}-${pr.number}-${Date.now()}`;
      pr.mergeCommitSha = sha;
      if (params.deleteBranchAfterMerge) {
        const branches = branchesForRepo(params.repo);
        const idx = (branches ?? []).findIndex((b) => b.name === pr.head.ref);
        if (idx >= 0 && branches) branches.splice(idx, 1);
      }
      return { merged: true, sha };
    },

    async updatePullBranch(params) {
      const pr = findPull(params.repo, params.number);
      pr.updatedAt = new Date();
      return pr;
    },

    async listPullCommits(params) {
      const pr = findPull(params.repo, params.number);
      const commit = {
        sha: pr.head.sha,
        message: pr.title,
        author: { name: 'in-memory', date: new Date(0) },
        parents: [],
        raw: pr.raw,
      };
      return paginate([commit], params.cursor);
    },

    async listPullFiles(params) {
      findPull(params.repo, params.number);
      return paginate(
        [
          {
            path: 'src/changed.ts',
            status: 'modified',
            additions: 5,
            deletions: 2,
            changes: 7,
            patch: '@@ -1,2 +1,5 @@',
            raw: {},
          },
        ],
        params.cursor,
      );
    },

    async getPullDiff(params) {
      const pr = findPull(params.repo, params.number);
      return `diff --git a/src/changed.ts b/src/changed.ts\n# PR #${pr.number} ${pr.title}\n`;
    },

    async listPullReviews(params) {
      findPull(params.repo, params.number);
      const list = store.pullReviews.get(`${params.repo}#${params.number}`) ?? [];
      return paginate(list, params.cursor);
    },

    async createPullReview(params) {
      findPull(params.repo, params.number);
      const state =
        params.event === 'approve'
          ? 'approved'
          : params.event === 'request_changes'
            ? 'changes_requested'
            : 'commented';
      const review: PullReview = {
        id: `review-${nextReviewId++}`,
        state,
        ...(params.body ? { body: params.body } : {}),
        submittedAt: new Date(),
        raw: params,
      };
      const key = `${params.repo}#${params.number}`;
      store.pullReviews.set(key, [...(store.pullReviews.get(key) ?? []), review]);
      return review;
    },

    async requestPullReviewers(params) {
      const pr = findPull(params.repo, params.number);
      const cur = pr.requestedReviewers ?? [];
      pr.requestedReviewers = Array.from(new Set([...cur, ...params.reviewers]));
      return pr;
    },
  };
}

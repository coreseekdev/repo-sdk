import { RepoError } from '../../errors.ts';
import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { PullState, PullRequest, RepoProvider, ReviewEvent } from '../../types.ts';
import { clampPerPage, encodeRefPath, isRecord, parseLinkNext } from '../shared.ts';

type Methods = Pick<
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
>;

interface GitHubRefShape {
  ref?: string;
  sha?: string;
  repo?: { full_name?: string } | null;
}

interface GitHubPullShape {
  id: number;
  number: number;
  node_id?: string;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string;
  head?: GitHubRefShape;
  base?: GitHubRefShape;
  labels?: Array<{ name?: string } | string> | null;
  assignees?: Array<{ login?: string }> | null;
  requested_reviewers?: Array<{ login?: string }> | null;
  user?: { login?: string } | null;
  html_url?: string;
  diff_url?: string;
  patch_url?: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
}

function nextCursor(response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor('github', { url: next });
}

function toPull(repo: string, value: unknown): PullRequest {
  const raw = value as GitHubPullShape;
  return {
    id: String(raw.id),
    number: raw.number,
    ...(raw.node_id ? { nodeId: raw.node_id } : {}),
    repo,
    title: raw.title ?? '',
    body: raw.body ?? '',
    state: (raw.state === 'closed' ? 'closed' : 'open') as PullState,
    draft: raw.draft === true,
    merged: raw.merged === true || !!raw.merged_at,
    ...(raw.merged_at ? { mergedAt: new Date(raw.merged_at) } : {}),
    ...(raw.merge_commit_sha ? { mergeCommitSha: raw.merge_commit_sha } : {}),
    ...(typeof raw.mergeable === 'boolean' ? { mergeable: raw.mergeable } : {}),
    ...(raw.mergeable_state ? { mergeableState: raw.mergeable_state } : {}),
    head: {
      ref: raw.head?.ref ?? '',
      sha: raw.head?.sha ?? '',
      ...(raw.head?.repo?.full_name ? { repo: raw.head.repo.full_name } : {}),
    },
    base: {
      ref: raw.base?.ref ?? '',
      ...(raw.base?.sha ? { sha: raw.base.sha } : {}),
      ...(raw.base?.repo?.full_name ? { repo: raw.base.repo.full_name } : {}),
    },
    labels: (raw.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : String(l.name ?? '')))
      .filter(Boolean),
    assignees: (raw.assignees ?? []).map((a) => a.login ?? '').filter(Boolean),
    ...(raw.requested_reviewers
      ? {
          requestedReviewers: raw.requested_reviewers
            .map((u) => String(u.login ?? '').trim())
            .filter(Boolean),
        }
      : {}),
    ...(raw.user?.login ? { author: raw.user.login } : {}),
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.diff_url ? { diffUrl: raw.diff_url } : {}),
    ...(raw.patch_url ? { patchUrl: raw.patch_url } : {}),
    ...(raw.additions !== undefined ? { additions: raw.additions } : {}),
    ...(raw.deletions !== undefined ? { deletions: raw.deletions } : {}),
    ...(raw.changed_files !== undefined ? { changedFiles: raw.changed_files } : {}),
    ...(raw.created_at ? { createdAt: new Date(raw.created_at) } : {}),
    ...(raw.updated_at ? { updatedAt: new Date(raw.updated_at) } : {}),
    ...(raw.closed_at ? { closedAt: new Date(raw.closed_at) } : {}),
    raw: value,
  };
}

function toCommit(value: unknown) {
  const raw = value as {
    sha: string;
    html_url?: string;
    parents?: Array<{ sha?: string }>;
    author?: { login?: string } | null;
    commit?: {
      message?: string;
      author?: { name?: string; email?: string; date?: string } | null;
      committer?: { name?: string; email?: string; date?: string } | null;
    };
  };
  const date = raw.commit?.author?.date ? new Date(raw.commit.author.date) : new Date(0);
  return {
    sha: raw.sha,
    message: raw.commit?.message ?? '',
    author: {
      name: raw.commit?.author?.name ?? '',
      date,
      ...(raw.commit?.author?.email ? { email: raw.commit.author.email } : {}),
      ...(raw.author ? { user: { id: '', username: raw.author.login ?? '' } } : {}),
    },
    ...(raw.commit?.committer
      ? {
          committer: {
            name: raw.commit.committer.name ?? '',
            date: raw.commit.committer.date ? new Date(raw.commit.committer.date) : date,
          },
        }
      : {}),
    parents: (raw.parents ?? []).map((p) => p.sha ?? '').filter(Boolean),
    ...(raw.html_url ? { url: raw.html_url } : {}),
    raw: value,
  };
}

function normalizeReviewState(s: unknown): string {
  const v = String(s ?? '').toUpperCase();
  if (v === 'APPROVED') return 'approved';
  if (v === 'CHANGES_REQUESTED' || v === 'REQUEST_CHANGES') return 'changes_requested';
  if (v === 'COMMENTED' || v === 'COMMENT') return 'commented';
  if (v === 'DISMISSED') return 'dismissed';
  if (v === 'PENDING') return 'pending';
  return v.toLowerCase();
}

function toReview(value: unknown) {
  const raw = value as {
    id: number;
    state?: string;
    body?: string | null;
    commit_id?: string;
    html_url?: string;
    submitted_at?: string;
    user?: { login?: string } | null;
  };
  return {
    id: String(raw.id),
    state: normalizeReviewState(raw.state),
    ...(raw.user?.login ? { author: raw.user.login } : {}),
    ...(raw.body ? { body: raw.body } : {}),
    ...(raw.commit_id ? { commitId: raw.commit_id } : {}),
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.submitted_at ? { submittedAt: new Date(raw.submitted_at) } : {}),
    raw: value,
  };
}

function reviewEventName(event: ReviewEvent): string {
  // GitHub uses APPROVE while Gitea uses APPROVED.
  if (event === 'approve') return 'APPROVE';
  if (event === 'request_changes') return 'REQUEST_CHANGES';
  return 'COMMENT';
}

function normalizeHeadForRepo(repo: string, head: string): string {
  if (head.includes(':')) return head;
  const owner = repo.split('/')[0] ?? '';
  return owner ? `${owner}:${head}` : head;
}

export function createGitHubPullMethods(http: HttpClient, baseUrl: string): Required<Methods> {
  const graphqlUrl = (() => {
    const u = new URL(baseUrl);
    return `${u.origin}${/\/api\/v3\/?$/.test(u.pathname) ? '/api/graphql' : '/graphql'}`;
  })();

  function pullBase(repo: string, number?: number): string {
    return number === undefined
      ? `/repos/${repo}/pulls`
      : `/repos/${repo}/pulls/${encodeURIComponent(String(number))}`;
  }

  async function getPullImpl(params: { repo: string; number: number; signal?: AbortSignal }) {
    const { data } = await http.json(
      pullBase(params.repo, params.number),
      (b) => toPull(params.repo, b),
      {
        signal: params.signal,
      },
    );
    return data;
  }

  async function graphqlMutation(
    mutation: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    await http.json(
      graphqlUrl,
      (body) => {
        if (!isRecord(body)) throw new Error('GraphQL response not an object');
        if (Array.isArray(body.errors) && body.errors.length) {
          const first = body.errors[0];
          const msg =
            isRecord(first) && typeof first.message === 'string' ? first.message : 'GraphQL error';
          throw new RepoError(`GitHub GraphQL error: ${msg}`, {
            code: 'provider_error',
            provider: 'github',
          });
        }
        return true;
      },
      {
        method: 'POST',
        body: { query: mutation, variables },
        signal,
      },
    );
  }

  return {
    async listPulls(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map((i) => toPull(params.repo, i));
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(pullBase(params.repo), parse, {
        query: {
          state: params.state ?? 'open',
          base: params.base,
          head: params.head ? normalizeHeadForRepo(params.repo, params.head) : undefined,
          per_page: clampPerPage(params.limit),
        },
        signal: params.signal,
      });
      return { data, cursor: nextCursor(response) };
    },

    getPull: getPullImpl,

    async getPullByBranches(params) {
      const { data } = await http.json(
        pullBase(params.repo),
        (b) => (Array.isArray(b) ? b : []).map((i) => toPull(params.repo, i)),
        {
          query: {
            state: params.state ?? 'open',
            base: params.base,
            head: normalizeHeadForRepo(params.repo, params.head),
            per_page: 10,
          },
          signal: params.signal,
        },
      );
      return data;
    },

    async createPull(params) {
      const { data } = await http.json(pullBase(params.repo), (b) => toPull(params.repo, b), {
        method: 'POST',
        body: {
          title: params.title,
          body: params.body,
          head: params.head,
          base: params.base,
          draft: params.draft,
        },
        signal: params.signal,
      });
      const issueFieldsChanged =
        (params.labels !== undefined && params.labels.length > 0) ||
        (params.assignees !== undefined && params.assignees.length > 0);
      if (issueFieldsChanged) {
        await http.raw(`/repos/${params.repo}/issues/${data.number}/labels`, {
          method: 'PUT',
          body: { labels: params.labels ?? data.labels },
          signal: params.signal,
        });
      }
      if (params.assignees !== undefined && params.assignees.length > 0) {
        await http.raw(`/repos/${params.repo}/issues/${data.number}`, {
          method: 'PATCH',
          body: { assignees: params.assignees },
          signal: params.signal,
        });
      }
      return issueFieldsChanged
        ? getPullImpl({ repo: params.repo, number: data.number, signal: params.signal })
        : data;
    },

    async updatePull(params) {
      const body: Record<string, unknown> = {};
      if (params.title !== undefined) body.title = params.title;
      if (params.body !== undefined) body.body = params.body;
      if (params.base !== undefined) body.base = params.base;
      if (params.state !== undefined) body.state = params.state;
      if (Object.keys(body).length) {
        await http.raw(pullBase(params.repo, params.number), {
          method: 'PATCH',
          body,
          signal: params.signal,
        });
      }
      if (params.labels !== undefined || params.assignees !== undefined) {
        await http.raw(`/repos/${params.repo}/issues/${params.number}`, {
          method: 'PATCH',
          body: {
            ...(params.labels !== undefined ? { labels: params.labels } : {}),
            ...(params.assignees !== undefined ? { assignees: params.assignees } : {}),
          },
          signal: params.signal,
        });
      }
      if (params.draft !== undefined) {
        // GitHub REST PATCH cannot toggle draft; ProjectsV2-era GraphQL mutations handle it cleanly.
        const current = await getPullImpl(params);
        if (current.draft !== params.draft) {
          if (!current.nodeId) {
            throw new RepoError('Cannot toggle draft state: pull request has no node_id', {
              code: 'provider_error',
              provider: 'github',
            });
          }
          const mutation = params.draft
            ? 'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { pullRequest { isDraft } } }'
            : 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }';
          await graphqlMutation(mutation, { id: current.nodeId }, params.signal);
        }
      }
      return getPullImpl(params);
    },

    async mergePull(params) {
      let headRefToDelete: string | undefined;
      if (params.deleteBranchAfterMerge) {
        const before = await getPullImpl(params);
        // Only delete same-repository branches — never touch a branch on an external fork.
        if (before.head.ref && (!before.head.repo || before.head.repo === params.repo)) {
          headRefToDelete = before.head.ref;
        }
      }
      const { data } = await http.json(
        `${pullBase(params.repo, params.number)}/merge`,
        (b) => (isRecord(b) ? b : {}),
        {
          method: 'PUT',
          body: {
            merge_method: params.mergeMethod ?? 'merge',
            ...(params.commitTitle ? { commit_title: params.commitTitle } : {}),
            ...(params.commitMessage ? { commit_message: params.commitMessage } : {}),
            ...(params.sha ? { sha: params.sha } : {}),
          },
          signal: params.signal,
        },
      );
      const d = data as { sha?: string; merged?: boolean; message?: string };
      if (d.merged && headRefToDelete) {
        try {
          await http.raw(`/repos/${params.repo}/git/refs/heads/${encodeRefPath(headRefToDelete)}`, {
            method: 'DELETE',
            signal: params.signal,
          });
        } catch (error) {
          if (!(error instanceof RepoError && error.code === 'not_found')) throw error;
        }
      }
      return {
        merged: d.merged === true,
        ...(d.sha ? { sha: d.sha } : {}),
        ...(d.message ? { message: d.message } : {}),
        raw: data,
      };
    },

    async updatePullBranch(params) {
      // GitHub returns 202 { message, url } rather than a PR object; re-read the PR after updating.
      await http.raw(`${pullBase(params.repo, params.number)}/update-branch`, {
        method: 'PUT',
        signal: params.signal,
      });
      return getPullImpl(params);
    },

    async listPullCommits(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toCommit);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/commits`,
        parse,
        {
          query: { per_page: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(response) };
    },

    async listPullFiles(params) {
      const parse = (b: unknown) =>
        (Array.isArray(b) ? b : []).map((f) => {
          const raw = f as {
            filename: string;
            previous_filename?: string;
            status?: string;
            additions?: number;
            deletions?: number;
            changes?: number;
            patch?: string;
            sha?: string;
            raw_url?: string;
          };
          return {
            path: raw.filename,
            ...(raw.previous_filename ? { previousPath: raw.previous_filename } : {}),
            status: raw.status ?? '',
            additions: raw.additions ?? 0,
            deletions: raw.deletions ?? 0,
            ...(raw.changes !== undefined ? { changes: raw.changes } : {}),
            ...(raw.patch !== undefined ? { patch: raw.patch } : {}),
            ...(raw.sha !== undefined ? { sha: raw.sha } : {}),
            ...(raw.raw_url ? { url: raw.raw_url } : {}),
            raw: f,
          };
        });
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/files`,
        parse,
        {
          query: { per_page: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(response) };
    },

    async getPullDiff(params) {
      const res = await http.raw(pullBase(params.repo, params.number), {
        headers: {
          Accept:
            params.format === 'patch'
              ? 'application/vnd.github.patch'
              : 'application/vnd.github.diff',
        },
        signal: params.signal,
      });
      return res.text();
    },

    async listPullReviews(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toReview);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/reviews`,
        parse,
        {
          query: { per_page: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(response) };
    },

    async createPullReview(params) {
      const { data } = await http.json(
        `${pullBase(params.repo, params.number)}/reviews`,
        toReview,
        {
          method: 'POST',
          body: {
            event: reviewEventName(params.event),
            body: params.body,
            commit_id: params.commitId,
          },
          signal: params.signal,
        },
      );
      return data;
    },

    async requestPullReviewers(params) {
      const { data } = await http.json(
        `${pullBase(params.repo, params.number)}/requested_reviewers`,
        (b) => toPull(params.repo, b),
        {
          method: 'POST',
          body: { reviewers: params.reviewers },
          signal: params.signal,
        },
      );
      return data;
    },
  };
}

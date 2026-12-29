import { RepoError } from '../../errors.ts';
import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { PullState, PullRequest, RepoProvider, ReviewEvent } from '../../types.ts';
import { clampPerPage, encodeRefPath, parseLinkNext } from '../shared.ts';
import { resolveGiteaLabelIds } from './issues.ts';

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

const WIP_PREFIX = 'WIP: ';

interface RefShape {
  ref?: string;
  sha?: string;
  repo?: { full_name?: string } | null;
}

interface GiteaPullShape {
  id: number;
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  mergeable?: boolean;
  mergeable_state?: string;
  head?: RefShape;
  base?: RefShape;
  labels?: Array<{ name?: string }> | null;
  assignees?: Array<{ login?: string; username?: string }> | null;
  requested_reviewers?: Array<{ login?: string; username?: string }> | null;
  user?: { login?: string; username?: string } | null;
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
  return next === undefined ? undefined : encodeCursor('gitea', { url: next });
}

// Gitea marks draft PRs with a `WIP: ` title prefix on create/update; the JSON `draft` flag reflects it.
function draftTitle(title: string, draft: boolean | undefined): string {
  const clean = title.replace(/^WIP:\s*/i, '');
  if (draft === undefined) return title;
  return draft ? `${WIP_PREFIX}${clean}` : clean;
}

function toPull(repo: string, value: unknown): PullRequest {
  const raw = value as GiteaPullShape;
  const rawTitle = raw.title ?? '';
  const isDraft = raw.draft === true || /^WIP:\s*/i.test(rawTitle);
  const cleanTitle = isDraft ? rawTitle.replace(/^WIP:\s*/i, '') : rawTitle;
  return {
    id: String(raw.id),
    number: raw.number,
    repo,
    title: cleanTitle,
    body: raw.body ?? '',
    state: (raw.state === 'closed' ? 'closed' : 'open') as PullState,
    draft: isDraft,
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
    labels: (raw.labels ?? []).map((l) => String(l.name ?? '')).filter(Boolean),
    assignees: (raw.assignees ?? [])
      .map((a) => String(a.login ?? a.username ?? ''))
      .filter(Boolean),
    ...(raw.user ? { author: String(raw.user.login ?? raw.user.username ?? '') } : {}),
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
    author?: { login?: string; username?: string; avatar_url?: string } | null;
    commit?: {
      message?: string;
      author?: { name?: string; date?: string };
      committer?: { name?: string; date?: string };
    };
  };
  const date = raw.commit?.author?.date ? new Date(raw.commit.author.date) : new Date(0);
  return {
    sha: raw.sha,
    message: raw.commit?.message ?? '',
    author: {
      name: raw.commit?.author?.name ?? '',
      date,
      ...(raw.author
        ? { user: { id: '', username: String(raw.author.login ?? raw.author.username ?? '') } }
        : {}),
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
  if (v === 'REQUEST_CHANGES' || v === 'CHANGES_REQUESTED') return 'changes_requested';
  if (v === 'COMMENT' || v === 'COMMENTED') return 'commented';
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
    user?: { login?: string; username?: string };
  };
  return {
    id: String(raw.id),
    state: normalizeReviewState(raw.state),
    ...(raw.user ? { author: String(raw.user.login ?? raw.user.username ?? '') } : {}),
    ...(raw.body ? { body: raw.body } : {}),
    ...(raw.commit_id ? { commitId: raw.commit_id } : {}),
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.submitted_at ? { submittedAt: new Date(raw.submitted_at) } : {}),
    raw: value,
  };
}

function reviewEventName(event: ReviewEvent): string {
  if (event === 'approve') return 'APPROVED';
  if (event === 'request_changes') return 'REQUEST_CHANGES';
  return 'COMMENT';
}

export function createGiteaPullMethods(http: HttpClient, baseUrl: string): Required<Methods> {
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

  return {
    async listPulls(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map((i) => toPull(params.repo, i));
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(pullBase(params.repo), parse, {
        query: {
          state: params.state ?? 'open',
          base: params.base,
          // Gitea head query param expects owner:branch when qualified
          head: params.head,
          limit: clampPerPage(params.limit),
        },
        signal: params.signal,
      });
      return { data, cursor: nextCursor(response) };
    },

    getPull: getPullImpl,

    async getPullByBranches(params) {
      const path = `/repos/${params.repo}/pulls/${encodeURIComponent(params.base)}/${encodeRefPath(params.head)}`;
      try {
        const { data } = await http.json(path, (b) => b, { signal: params.signal });
        if (Array.isArray(data)) return data.map((i) => toPull(params.repo, i));
        if (data && typeof data === 'object') return [toPull(params.repo, data)];
        return [];
      } catch (error) {
        if (error instanceof RepoError && error.code === 'not_found') return [];
        throw error;
      }
    },

    async createPull(params) {
      const title = draftTitle(params.title, params.draft);
      const labels =
        params.labels !== undefined
          ? await resolveGiteaLabelIds(http, params.repo, params.labels, params.signal)
          : undefined;
      const { data } = await http.json(pullBase(params.repo), (b) => toPull(params.repo, b), {
        method: 'POST',
        body: {
          title,
          body: params.body,
          head: params.head,
          base: params.base,
          ...(labels !== undefined ? { labels } : {}),
          ...(params.assignees !== undefined ? { assignees: params.assignees } : {}),
        },
        signal: params.signal,
      });
      return data;
    },

    async updatePull(params) {
      const body: Record<string, unknown> = {};
      if (params.body !== undefined) body.body = params.body;
      if (params.base !== undefined) body.base = params.base;
      if (params.state !== undefined) body.state = params.state;
      if (params.assignees !== undefined) body.assignees = params.assignees;
      if (params.labels !== undefined)
        body.labels = await resolveGiteaLabelIds(http, params.repo, params.labels, params.signal);
      if (params.title !== undefined || params.draft !== undefined) {
        let baseTitle = params.title;
        if (baseTitle === undefined) baseTitle = (await getPullImpl(params)).title;
        body.title = params.draft !== undefined ? draftTitle(baseTitle, params.draft) : baseTitle;
      }
      if (Object.keys(body).length) {
        const { data } = await http.json(
          pullBase(params.repo, params.number),
          (b) => toPull(params.repo, b),
          {
            method: 'PATCH',
            body,
            signal: params.signal,
          },
        );
        return data;
      }
      return getPullImpl(params);
    },

    async mergePull(params) {
      const res = await http.raw(`${pullBase(params.repo, params.number)}/merge`, {
        method: 'POST',
        body: {
          do: params.mergeMethod ?? 'merge',
          ...(params.commitTitle ? { merge_title_field: params.commitTitle } : {}),
          ...(params.commitMessage ? { merge_message_field: params.commitMessage } : {}),
          ...(params.deleteBranchAfterMerge !== undefined
            ? { delete_branch_after_merge: params.deleteBranchAfterMerge }
            : {}),
        },
        signal: params.signal,
      });
      const text = await res.text();
      if (!text.trim()) return { merged: true };
      try {
        const d = JSON.parse(text) as { sha?: string; merged?: boolean; message?: string };
        return {
          merged: d.merged ?? true,
          ...(d.sha ? { sha: d.sha } : {}),
          ...(d.message ? { message: d.message } : {}),
          raw: d,
        };
      } catch {
        return { merged: true, message: text };
      }
    },

    async updatePullBranch(params) {
      await http.raw(`${pullBase(params.repo, params.number)}/update`, {
        method: 'POST',
        signal: params.signal,
      });
      return getPullImpl(params);
    },

    async listPullCommits(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toCommit);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/commits`,
        parse,
        {
          query: {
            limit: clampPerPage(params.limit),
            stat: false,
            verification: false,
            files: false,
          },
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
            raw_url?: string;
          };
          const st = raw.status ?? '';
          return {
            path: raw.filename,
            ...(raw.previous_filename ? { previousPath: raw.previous_filename } : {}),
            status: st === 'deleted' ? 'removed' : st,
            additions: raw.additions ?? 0,
            deletions: raw.deletions ?? 0,
            ...(raw.changes !== undefined ? { changes: raw.changes } : {}),
            ...(raw.raw_url ? { url: raw.raw_url } : {}),
            raw: f,
          };
        });
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/files`,
        parse,
        {
          query: { limit: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(response) };
    },

    async getPullDiff(params) {
      const ext = params.format === 'patch' ? 'patch' : 'diff';
      const res = await http.raw(`${pullBase(params.repo, params.number)}.${ext}`, {
        signal: params.signal,
      });
      return res.text();
    },

    async listPullReviews(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toReview);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${pullBase(params.repo, params.number)}/reviews`,
        parse,
        {
          query: { limit: clampPerPage(params.limit) },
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
        (b) => b,
        {
          method: 'POST',
          body: { reviewers: params.reviewers },
          signal: params.signal,
        },
      );
      if (data && typeof data === 'object' && 'number' in (data as Record<string, unknown>)) {
        return toPull(params.repo, data);
      }
      return getPullImpl(params);
    },
  };
}

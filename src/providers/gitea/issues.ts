import { RepoError } from '../../errors.ts';
import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { RepoProvider } from '../../types.ts';
import { clampPerPage, isRecord, parseLinkNext } from '../shared.ts';

type Methods = Pick<
  RepoProvider,
  | 'listIssues'
  | 'getIssue'
  | 'createIssue'
  | 'updateIssue'
  | 'setIssueLabels'
  | 'listIssueComments'
  | 'createIssueComment'
  | 'listIssueDependencies'
  | 'addIssueDependency'
  | 'removeIssueDependency'
>;

interface GiteaIssueShape {
  id: number;
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  labels?: Array<{ name?: string }> | null;
  assignees?: Array<{ login?: string; username?: string }> | null;
  milestone?: { title?: string } | null;
  user?: { login?: string; username?: string } | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

function nextCursor(response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor('gitea', { url: next });
}

function toIssue(repo: string, value: unknown) {
  const raw = value as GiteaIssueShape;
  return {
    id: String(raw.id),
    number: raw.number,
    repo,
    title: raw.title ?? '',
    body: raw.body ?? '',
    state: (raw.state === 'closed' ? 'closed' : 'open') as 'open' | 'closed',
    labels: (raw.labels ?? []).map((l) => String(l.name ?? '')).filter(Boolean),
    assignees: (raw.assignees ?? [])
      .map((a) => String(a.login ?? a.username ?? ''))
      .filter(Boolean),
    ...(raw.milestone?.title ? { milestone: raw.milestone.title } : {}),
    ...(raw.user ? { author: String(raw.user.login ?? raw.user.username ?? '') } : {}),
    isPullRequest: raw.pull_request != null,
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.created_at ? { createdAt: new Date(raw.created_at) } : {}),
    ...(raw.updated_at ? { updatedAt: new Date(raw.updated_at) } : {}),
    ...(raw.closed_at ? { closedAt: new Date(raw.closed_at) } : {}),
    raw: value,
  };
}

function parseIssues(repo: string) {
  return (body: unknown) => {
    const arr = Array.isArray(body)
      ? body
      : isRecord(body) && Array.isArray(body.data)
        ? body.data
        : [];
    return arr.map((item) => toIssue(repo, item)).filter((issue) => !issue.isPullRequest);
  };
}

function toComment(value: unknown) {
  const raw = value as {
    id: number;
    body?: string;
    html_url?: string;
    user?: { login?: string };
    created_at?: string;
    updated_at?: string;
  };
  return {
    id: String(raw.id),
    body: raw.body ?? '',
    ...(raw.user?.login ? { author: raw.user.login } : {}),
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.created_at ? { createdAt: new Date(raw.created_at) } : {}),
    ...(raw.updated_at ? { updatedAt: new Date(raw.updated_at) } : {}),
    raw: value,
  };
}

// Gitea CreateIssueOption.labels requires label IDs; IssueLabelsOption on PUT accepts names or IDs
// and we pass resolved IDs consistently so unknown labels fail loudly instead of disappearing.
export async function resolveGiteaLabelIds(
  http: HttpClient,
  repo: string,
  names: string[],
  signal?: AbortSignal,
): Promise<number[]> {
  if (!names.length) return [];
  const { data } = await http.json(
    `/repos/${repo}/labels`,
    (b) => (Array.isArray(b) ? (b as Array<{ id: number; name: string }>) : []),
    { query: { limit: 100 }, signal },
  );
  const byName = new Map<string, number>();
  for (const l of data) byName.set(l.name, l.id);
  const missing = names.filter((n) => !byName.has(n));
  if (missing.length) {
    throw new RepoError(`Unknown labels in ${repo}: ${missing.join(', ')}`, {
      code: 'validation',
      provider: 'gitea',
    });
  }
  return names.map((n) => byName.get(n)!);
}

export function createGiteaIssueMethods(http: HttpClient, baseUrl: string): Required<Methods> {
  function issueBase(repo: string, number: number): string {
    return `/repos/${repo}/issues/${encodeURIComponent(String(number))}`;
  }

  async function setIssueLabelsImpl(
    params: Parameters<NonNullable<RepoProvider['setIssueLabels']>>[0],
  ) {
    const ids = await resolveGiteaLabelIds(http, params.repo, params.labels, params.signal);
    await http.raw(`${issueBase(params.repo, params.number)}/labels`, {
      method: 'PUT',
      body: { labels: ids },
      signal: params.signal,
    });
    const { data } = await http.json(
      issueBase(params.repo, params.number),
      (b) => toIssue(params.repo, b),
      {
        signal: params.signal,
      },
    );
    return data;
  }

  return {
    async listIssues(params) {
      const decodePage = (body: unknown) => parseIssues(params.repo)(body);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, decodePage, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(`/repos/${params.repo}/issues`, decodePage, {
        query: {
          type: 'issues',
          state: params.state ?? 'open',
          labels: params.labels && params.labels.length ? params.labels.join(',') : undefined,
          assignee: params.assignee,
          limit: clampPerPage(params.limit),
        },
        signal: params.signal,
      });
      return { data, cursor: nextCursor(response) };
    },

    async getIssue(params) {
      const { data } = await http.json(
        issueBase(params.repo, params.number),
        (b) => toIssue(params.repo, b),
        {
          signal: params.signal,
        },
      );
      return data;
    },

    async createIssue(params) {
      const labels =
        params.labels !== undefined
          ? await resolveGiteaLabelIds(http, params.repo, params.labels, params.signal)
          : undefined;
      const { data } = await http.json(
        `/repos/${params.repo}/issues`,
        (b) => toIssue(params.repo, b),
        {
          method: 'POST',
          body: {
            title: params.title,
            body: params.body,
            labels,
            assignees: params.assignees,
          },
          signal: params.signal,
        },
      );
      return data;
    },

    async updateIssue(params) {
      const body: Record<string, unknown> = {};
      if (params.title !== undefined) body.title = params.title;
      if (params.body !== undefined) body.body = params.body;
      if (params.state !== undefined) body.state = params.state;
      if (params.assignees !== undefined) body.assignees = params.assignees;
      if (Object.keys(body).length) {
        await http.json(issueBase(params.repo, params.number), (b) => toIssue(params.repo, b), {
          method: 'PATCH',
          body,
          signal: params.signal,
        });
      }
      if (params.labels !== undefined) {
        const ids = await resolveGiteaLabelIds(http, params.repo, params.labels, params.signal);
        await http.raw(`${issueBase(params.repo, params.number)}/labels`, {
          method: 'PUT',
          body: { labels: ids },
          signal: params.signal,
        });
      }
      const { data } = await http.json(
        issueBase(params.repo, params.number),
        (b) => toIssue(params.repo, b),
        {
          signal: params.signal,
        },
      );
      return data;
    },

    setIssueLabels: setIssueLabelsImpl,

    async listIssueComments(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toComment);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${issueBase(params.repo, params.number)}/comments`,
        parse,
        {
          query: { limit: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(response) };
    },

    async createIssueComment(params) {
      const { data } = await http.json(
        `${issueBase(params.repo, params.number)}/comments`,
        toComment,
        {
          method: 'POST',
          body: { body: params.body },
          signal: params.signal,
        },
      );
      return data;
    },

    async listIssueDependencies(params) {
      const seg = (params.kind ?? 'depends_on') === 'blocks' ? 'blocks' : 'dependencies';
      const { data } = await http.json(
        `${issueBase(params.repo, params.number)}/${seg}`,
        (b) => (Array.isArray(b) ? b : []).map((item) => toIssue(params.repo, item)),
        { query: { limit: 100 }, signal: params.signal },
      );
      return data;
    },

    async addIssueDependency(params) {
      const seg = (params.kind ?? 'depends_on') === 'blocks' ? 'blocks' : 'dependencies';
      const parts = (params.targetRepo ?? params.repo).split('/');
      const repoName = parts.pop() ?? '';
      const owner = parts.pop() ?? '';
      await http.raw(`${issueBase(params.repo, params.number)}/${seg}`, {
        method: 'POST',
        body: { index: params.targetNumber, owner, repo: repoName },
        signal: params.signal,
      });
    },

    async removeIssueDependency(params) {
      const seg = (params.kind ?? 'depends_on') === 'blocks' ? 'blocks' : 'dependencies';
      const parts = (params.targetRepo ?? params.repo).split('/');
      const repoName = parts.pop() ?? '';
      const owner = parts.pop() ?? '';
      await http.raw(`${issueBase(params.repo, params.number)}/${seg}`, {
        method: 'DELETE',
        body: { index: params.targetNumber, owner, repo: repoName },
        signal: params.signal,
      });
    },
  };
}

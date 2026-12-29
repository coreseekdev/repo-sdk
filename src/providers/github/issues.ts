import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { Issue, RepoProvider } from '../../types.ts';
import { clampPerPage, parseLinkNext } from '../shared.ts';

type Methods = Pick<
  RepoProvider,
  | 'listIssues'
  | 'getIssue'
  | 'createIssue'
  | 'updateIssue'
  | 'setIssueLabels'
  | 'listIssueComments'
  | 'createIssueComment'
>;

interface GitHubLabel {
  name?: string;
}

interface GitHubIssueShape {
  id: number;
  node_id?: string;
  number: number;
  title?: string;
  body?: string | null;
  state?: string;
  state_reason?: string | null;
  labels?: Array<string | GitHubLabel> | null;
  assignees?: Array<{ login?: string }> | null;
  milestone?: { title?: string } | null;
  user?: { login?: string } | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

function nextCursor(response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor('github', { url: next });
}

function toIssue(repo: string, value: unknown): Issue {
  const raw = value as GitHubIssueShape;
  return {
    id: String(raw.id),
    number: raw.number,
    ...(raw.node_id ? { nodeId: raw.node_id } : {}),
    repo,
    title: raw.title ?? '',
    body: raw.body ?? '',
    state: (raw.state === 'closed' ? 'closed' : 'open') as 'open' | 'closed',
    ...(raw.state_reason ? { stateReason: raw.state_reason } : {}),
    labels: (raw.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : String(l.name ?? '')))
      .filter(Boolean),
    assignees: (raw.assignees ?? []).map((a) => a.login ?? '').filter(Boolean),
    ...(raw.milestone?.title ? { milestone: raw.milestone.title } : {}),
    ...(raw.user?.login ? { author: raw.user.login } : {}),
    isPullRequest: raw.pull_request !== undefined && raw.pull_request !== null,
    ...(raw.html_url ? { url: raw.html_url } : {}),
    ...(raw.created_at ? { createdAt: new Date(raw.created_at) } : {}),
    ...(raw.updated_at ? { updatedAt: new Date(raw.updated_at) } : {}),
    ...(raw.closed_at ? { closedAt: new Date(raw.closed_at) } : {}),
    raw: value,
  };
}

function parseIssues(repo: string) {
  return (body: unknown) =>
    (Array.isArray(body) ? body : [])
      .map((item) => toIssue(repo, item))
      // GitHub's /issues endpoint mixes pull requests into results — drop them like Gitea drops via type=issues.
      .filter((issue) => !issue.isPullRequest);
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

export function createGitHubIssueMethods(http: HttpClient, baseUrl: string): Required<Methods> {
  function issueBase(repo: string, number: number): string {
    return `/repos/${repo}/issues/${encodeURIComponent(String(number))}`;
  }

  return {
    async listIssues(params) {
      const decodePage = parseIssues(params.repo);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, decodePage, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(`/repos/${params.repo}/issues`, decodePage, {
        query: {
          state: params.state ?? 'open',
          labels: params.labels && params.labels.length ? params.labels.join(',') : undefined,
          assignee: params.assignee,
          per_page: clampPerPage(params.limit),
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
      const { data } = await http.json(
        `/repos/${params.repo}/issues`,
        (b) => toIssue(params.repo, b),
        {
          method: 'POST',
          body: {
            title: params.title,
            body: params.body,
            ...(params.labels !== undefined ? { labels: params.labels } : {}),
            ...(params.assignees !== undefined ? { assignees: params.assignees } : {}),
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
      if (params.labels !== undefined) body.labels = params.labels;
      if (params.assignees !== undefined) body.assignees = params.assignees;
      const { data } = await http.json(
        issueBase(params.repo, params.number),
        (b) => toIssue(params.repo, b),
        {
          method: 'PATCH',
          body,
          signal: params.signal,
        },
      );
      return data;
    },

    async setIssueLabels(params) {
      const { data } = await http.json(
        issueBase(params.repo, params.number),
        (b) => toIssue(params.repo, b),
        {
          method: 'PATCH',
          body: { labels: params.labels },
          signal: params.signal,
        },
      );
      return data;
    },

    async listIssueComments(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toComment);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json(
        `${issueBase(params.repo, params.number)}/comments`,
        parse,
        {
          query: { per_page: clampPerPage(params.limit) },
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
  };
}

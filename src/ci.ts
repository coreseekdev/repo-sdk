import type { HttpClient } from './http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from './pagination.ts';
import type { CiRun, CiState, CiStatus, RepoProvider } from './types.ts';
import { clampPerPage, isRecord, parseLinkNext } from './providers/shared.ts';

export function isCiPassing(state: CiState): boolean {
  return state === 'success';
}

export function mapCiState(value: unknown): CiState {
  const s = String(value ?? '').toLowerCase();
  if (s === 'success') return 'success';
  if (s === 'failure' || s === 'fail') return 'failure';
  if (s === 'error') return 'error';
  if (s === 'warning') return 'warning';
  if (s === 'skipped') return 'skipped';
  // Gitea uses `running` for an in-progress pending status.
  return 'pending';
}

export function toCiStatus(value: unknown): CiStatus {
  const raw = isRecord(value) ? value : {};
  // Gitea's single-status JSON uses `status`, while GitHub and combined statuses use `state`.
  // CreateStatus requests on both platforms take `state` in the request body.
  const st = raw.state !== undefined ? raw.state : raw.status;
  const creator =
    isRecord(raw.creator) && typeof raw.creator.login === 'string' ? raw.creator.login : undefined;
  return {
    ...(raw.id !== undefined ? { id: String(raw.id) } : {}),
    context: String(raw.context ?? ''),
    kind: 'status',
    state: mapCiState(st),
    ...(typeof raw.description === 'string' && raw.description
      ? { description: raw.description }
      : {}),
    ...(typeof raw.target_url === 'string' && raw.target_url ? { targetUrl: raw.target_url } : {}),
    ...(typeof raw.sha === 'string' ? { sha: raw.sha } : {}),
    ...(typeof raw.updated_at === 'string' ? { updatedAt: new Date(raw.updated_at) } : {}),
    ...(creator ? { creator } : {}),
    raw: value,
  };
}

function mapCheckRunState(status: unknown, conclusion: unknown): CiState {
  const st = String(status ?? '').toLowerCase();
  if (st !== 'completed') return 'pending';
  switch (String(conclusion ?? '').toLowerCase()) {
    case 'success':
      return 'success';
    case 'skipped':
    case 'neutral':
      return 'skipped';
    case 'cancelled':
    case 'timed_out':
    case 'action_required':
    case 'failure':
    case 'stale':
      return 'failure';
    default:
      return 'pending';
  }
}

function toCiCheckRun(value: unknown): CiStatus {
  const raw = isRecord(value) ? value : {};
  const out = raw.output && isRecord(raw.output) ? raw.output : {};
  const desc =
    typeof out.title === 'string' && out.title
      ? out.title
      : typeof out.summary === 'string'
        ? out.summary.slice(0, 200)
        : undefined;
  return {
    ...(raw.id !== undefined ? { id: String(raw.id) } : {}),
    context: String(raw.name ?? ''),
    kind: 'check_run',
    state: mapCheckRunState(raw.status, raw.conclusion),
    ...(desc ? { description: desc } : {}),
    ...(typeof raw.details_url === 'string' && raw.details_url
      ? { targetUrl: raw.details_url }
      : {}),
    ...(typeof raw.head_sha === 'string' ? { sha: raw.head_sha } : {}),
    ...(typeof raw.completed_at === 'string' ? { updatedAt: new Date(raw.completed_at) } : {}),
    raw: value,
  };
}

export function summarizeCiState(statuses: CiStatus[]): CiState {
  // Conservative merge gate: failure > pending (including empty checks) > warning > all skipped > success.
  if (statuses.length === 0) return 'pending';
  if (statuses.some((s) => s.state === 'failure' || s.state === 'error')) return 'failure';
  if (statuses.some((s) => s.state === 'pending')) return 'pending';
  if (statuses.some((s) => s.state === 'warning')) return 'warning';
  if (statuses.every((s) => s.state === 'skipped')) return 'skipped';
  return 'success';
}

function nextCursor(tag: 'github' | 'gitea', response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor(tag, { url: next });
}

type CiAdapterMethods = Pick<
  RepoProvider,
  'getCombinedCiStatus' | 'listCiStatuses' | 'createCiStatus' | 'listCiRuns'
>;

// Both GitHub and Gitea expose compatible commit-status REST endpoints; only pagination parameter
// names and tag labels differ. Gitea/Actions runs are filtered by head SHA client-side for consistency.
export function createCiMethods(
  http: HttpClient,
  tag: 'github' | 'gitea',
  baseUrl: string,
): CiAdapterMethods {
  return {
    async getCombinedCiStatus(params) {
      const statusPromise = http.json(
        `/repos/${params.repo}/commits/${encodeURIComponent(params.ref)}/status`,
        (body) => {
          const raw = isRecord(body) ? body : {};
          return (Array.isArray(raw.statuses) ? raw.statuses : []).map(toCiStatus);
        },
        { signal: params.signal },
      );
      // GitHub Actions reports Check Runs rather than legacy commit statuses (a repo can have 5 green
      // Actions runs and zero statuses). Merge both on GitHub so `ci.getStatus` is a real CI merge gate.
      if (tag === 'github') {
        const [statusRes, checksRes] = await Promise.all([
          statusPromise,
          http.json(
            `/repos/${params.repo}/commits/${encodeURIComponent(params.ref)}/check-runs`,
            (body) => {
              const raw = isRecord(body) ? body : {};
              return (Array.isArray(raw.check_runs) ? raw.check_runs : []).map(toCiCheckRun);
            },
            { query: { per_page: 100 }, signal: params.signal },
          ),
        ]);
        const statuses = [...statusRes.data, ...checksRes.data];
        return {
          state: summarizeCiState(statuses),
          totalCount: statuses.length,
          statuses,
          raw: { statuses: statusRes.data, checks: checksRes.data },
        };
      }
      const { data } = await statusPromise.then((r) => ({ data: r.data }));
      const statuses = data;
      return {
        state: summarizeCiState(statuses),
        totalCount: statuses.length,
        statuses,
        raw: { statuses },
      };
    },

    async listCiStatuses(params) {
      const parse = (b: unknown) => (Array.isArray(b) ? b : []).map(toCiStatus);
      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>(tag, params.cursor);
        assertSameOriginUrl(tag, baseUrl, url);
        const { data, response } = await http.json(url, parse, { signal: params.signal });
        return { data, cursor: nextCursor(tag, response) };
      }
      const { data, response } = await http.json(
        `/repos/${params.repo}/statuses/${encodeURIComponent(params.ref)}`,
        parse,
        {
          query: { [tag === 'gitea' ? 'limit' : 'per_page']: clampPerPage(params.limit) },
          signal: params.signal,
        },
      );
      return { data, cursor: nextCursor(tag, response) };
    },

    async createCiStatus(params) {
      const { data } = await http.json(
        `/repos/${params.repo}/statuses/${encodeURIComponent(params.ref)}`,
        toCiStatus,
        {
          method: 'POST',
          body: {
            state: params.state,
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.description !== undefined ? { description: params.description } : {}),
            ...(params.targetUrl !== undefined ? { target_url: params.targetUrl } : {}),
          },
          signal: params.signal,
        },
      );
      return data;
    },

    async listCiRuns(params) {
      const query: Record<string, string | number | undefined> = {
        ...(params.branch ? { branch: params.branch } : {}),
        ...(params.status ? { status: params.status } : {}),
      };
      query[tag === 'gitea' ? 'limit' : 'per_page'] = 100;
      const { data } = await http.json(
        `/repos/${params.repo}/actions/runs`,
        (b) => (isRecord(b) && Array.isArray(b.workflow_runs) ? b.workflow_runs : []),
        { query, signal: params.signal },
      );
      const runs: CiRun[] = (data as Array<Record<string, unknown>>)
        .filter((r) => !params.sha || r.head_sha === params.sha)
        .map((r) => ({
          id: String(r.id ?? ''),
          name: String(r.name ?? r.display_title ?? 'workflow'),
          status: String(r.status ?? ''),
          ...(typeof r.conclusion === 'string' ? { conclusion: r.conclusion } : {}),
          ...(typeof r.event === 'string' ? { event: r.event } : {}),
          ...(typeof r.head_sha === 'string' ? { headSha: r.head_sha } : {}),
          ...(typeof r.head_branch === 'string' ? { headBranch: r.head_branch } : {}),
          ...(typeof r.html_url === 'string' ? { url: r.html_url } : {}),
          ...(typeof r.created_at === 'string' ? { createdAt: new Date(r.created_at) } : {}),
          raw: r,
        }));
      return runs.slice(0, params.limit ?? 50);
    },
  };
}

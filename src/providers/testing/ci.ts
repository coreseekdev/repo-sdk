import { decodeCursor, encodeCursor } from '../../pagination.ts';
import type { CiRun, CiState, CiStatus, ProviderName, RepoProvider } from '../../types.ts';
import { mapCiState } from '../../ci.ts';

const PAGE_SIZE = 2;

export interface InMemoryCiStatusSeed {
  state: CiState;
  context?: string;
  description?: string;
  targetUrl?: string;
}

export interface InMemoryCiRunSeed {
  id?: string;
  name?: string;
  status?: string;
  conclusion?: string;
  event?: string;
  headSha?: string;
  headBranch?: string;
  url?: string;
}

export function createInMemoryCiStore(seed: {
  ciStatuses?: Record<string, InMemoryCiStatusSeed[]>;
  ciRuns?: Record<string, InMemoryCiRunSeed[]>;
}) {
  const ciStatuses = new Map<string, CiStatus[]>();
  const ciRuns = new Map<string, CiRun[]>();
  for (const [key, list] of Object.entries(seed.ciStatuses ?? {})) {
    ciStatuses.set(
      key,
      list.map((s, i) => ({
        id: `status-${key}-${i}`,
        context: s.context ?? 'ci/test',
        state: mapCiState(s.state),
        ...(s.description ? { description: s.description } : {}),
        ...(s.targetUrl ? { targetUrl: s.targetUrl } : {}),
        sha: key.split('@').pop(),
        raw: s,
      })),
    );
  }
  for (const [repo, list] of Object.entries(seed.ciRuns ?? {})) {
    ciRuns.set(
      repo,
      list.map((r, i) => ({
        id: r.id ?? `run-${repo}-${i}`,
        name: r.name ?? 'ci',
        status: r.status ?? 'completed',
        ...(r.conclusion ? { conclusion: r.conclusion } : {}),
        ...(r.event ? { event: r.event } : {}),
        ...(r.headSha ? { headSha: r.headSha } : {}),
        ...(r.headBranch ? { headBranch: r.headBranch } : {}),
        ...(r.url ? { url: r.url } : {}),
        raw: r,
      })),
    );
  }
  return { ciStatuses, ciRuns };
}

export function createInMemoryCiMethods(
  store: ReturnType<typeof createInMemoryCiStore>,
  name: ProviderName,
): Pick<RepoProvider, 'getCombinedCiStatus' | 'listCiStatuses' | 'createCiStatus' | 'listCiRuns'> {
  function paginate<T>(items: T[], cursor?: string) {
    const offset = cursor ? decodeCursor<{ offset: number }>(name, cursor).offset : 0;
    const nextOffset = offset + PAGE_SIZE;
    return {
      data: items.slice(offset, nextOffset),
      cursor: nextOffset < items.length ? encodeCursor(name, { offset: nextOffset }) : undefined,
    };
  }

  return {
    async getCombinedCiStatus(params) {
      const list = store.ciStatuses.get(`${params.repo}@${params.ref}`) ?? [];
      // Conservative merge-gate semantics: zero statuses = pending (never green by default);
      // any error/failure dominates, then pending, then warning, then success.
      let state: CiState = 'pending';
      if (list.length > 0) {
        if (list.some((s) => s.state === 'error' || s.state === 'failure')) state = 'failure';
        else if (list.some((s) => s.state === 'pending')) state = 'pending';
        else if (list.some((s) => s.state === 'warning')) state = 'warning';
        else state = 'success';
      }
      return {
        state,
        totalCount: list.length,
        statuses: [...list],
        raw: { repo: params.repo, ref: params.ref },
      };
    },

    async listCiStatuses(params) {
      return paginate(store.ciStatuses.get(`${params.repo}@${params.ref}`) ?? [], params.cursor);
    },

    async createCiStatus(params) {
      const key = `${params.repo}@${params.ref}`;
      const cur = store.ciStatuses.get(key) ?? [];
      const nextItem: CiStatus = {
        id: `status-${params.ref}-${Date.now()}`,
        context: params.context ?? 'default',
        state: mapCiState(params.state),
        ...(params.description ? { description: params.description } : {}),
        ...(params.targetUrl ? { targetUrl: params.targetUrl } : {}),
        sha: params.ref,
        updatedAt: new Date(),
        raw: params,
      };
      const idx = cur.findIndex((s) => s.context === nextItem.context);
      if (idx >= 0) cur.splice(idx, 1, nextItem);
      else cur.push(nextItem);
      store.ciStatuses.set(key, cur);
      return nextItem;
    },

    async listCiRuns(params) {
      const list = (store.ciRuns.get(params.repo) ?? []).filter(
        (r) =>
          (!params.sha || r.headSha === params.sha) &&
          (!params.branch || r.headBranch === params.branch) &&
          (!params.status || r.status === params.status),
      );
      return list.slice(0, params.limit ?? 50);
    },
  };
}

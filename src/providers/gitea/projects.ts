import { RepoError } from '../../errors.ts';
import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { ProjectScope, RepoProvider } from '../../types.ts';
import { clampPerPage, parseLinkNext } from '../shared.ts';

type Methods = Pick<
  RepoProvider,
  | 'listProjects'
  | 'getProject'
  | 'createProject'
  | 'listProjectColumns'
  | 'listProjectItems'
  | 'moveProjectItem'
>;

interface GiteaProjectShape {
  id: number;
  title?: string;
  description?: string;
  is_closed?: boolean;
  state?: string;
  html_url?: string;
}

interface GiteaColumnShape {
  id: number;
  title?: string;
  sorting?: number;
  default?: boolean;
}

interface GiteaIssueShape {
  id: number;
  number: number;
  title?: string;
  html_url?: string;
}

function nextCursor(response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor('gitea', { url: next });
}

function toProject(
  value: unknown,
  meta: { scope: ProjectScope; namespace?: string; repo?: string },
) {
  const raw = value as GiteaProjectShape;
  return {
    id: String(raw.id),
    number: raw.id,
    title: raw.title ?? '',
    ...(raw.description ? { description: raw.description } : {}),
    state: raw.is_closed ? 'closed' : (raw.state ?? 'open'),
    ...(meta.namespace ? { namespace: meta.namespace } : {}),
    ...(meta.repo ? { repo: meta.repo } : {}),
    scope: meta.scope,
    ...(raw.html_url ? { url: raw.html_url } : {}),
    raw: value,
  };
}

export function createGiteaProjectMethods(http: HttpClient, baseUrl: string): Required<Methods> {
  function projectBase(params: {
    number: number;
    repo?: string;
    namespace?: string;
    scope?: ProjectScope;
  }): string {
    if (
      params.scope === 'repository' ||
      (params.repo && params.scope !== 'organization' && params.scope !== 'user')
    ) {
      if (!params.repo) {
        throw new RepoError('A repository-scoped project target requires repo', {
          code: 'validation',
          provider: 'gitea',
        });
      }
      return `/repos/${params.repo}/projects/${encodeURIComponent(String(params.number))}`;
    }
    if (params.scope === 'user') {
      return `/users/${encodeURIComponent(params.namespace ?? '')}/projects/${encodeURIComponent(String(params.number))}`;
    }
    if (params.namespace) {
      return `/orgs/${encodeURIComponent(params.namespace)}/projects/${encodeURIComponent(String(params.number))}`;
    }
    if (params.repo)
      return `/repos/${params.repo}/projects/${encodeURIComponent(String(params.number))}`;
    throw new RepoError('Project target requires repo or namespace', {
      code: 'validation',
      provider: 'gitea',
    });
  }

  async function listColumnsImpl(
    params: Parameters<NonNullable<RepoProvider['listProjectColumns']>>[0],
  ) {
    const { data } = await http.json(
      `${projectBase(params)}/columns`,
      (b) =>
        (Array.isArray(b) ? b : []).map((item) => {
          const raw = item as GiteaColumnShape;
          return {
            id: String(raw.id),
            name: raw.title ?? '',
            ...(raw.sorting !== undefined ? { position: raw.sorting } : {}),
            ...(raw.default !== undefined ? { isDefault: raw.default } : {}),
            raw: item,
          };
        }),
      { signal: params.signal },
    );
    return data;
  }

  return {
    async listProjects(params) {
      const decodePage = (scope: ProjectScope, ns?: string, repo?: string) => (body: unknown) => {
        const arr = Array.isArray(body) ? body : [];
        return arr.map((item) =>
          toProject(item, { scope, ...(ns ? { namespace: ns } : {}), ...(repo ? { repo } : {}) }),
        );
      };

      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('gitea', params.cursor);
        assertSameOriginUrl('gitea', baseUrl, url);
        const scope: ProjectScope = params.repo ? 'repository' : 'organization';
        const { data, response } = await http.json(
          url,
          decodePage(scope, params.namespace, params.repo),
          {
            signal: params.signal,
          },
        );
        return { data, cursor: nextCursor(response) };
      }

      const limit = clampPerPage(params.limit);
      if (params.repo) {
        const { data, response } = await http.json(
          `/repos/${params.repo}/projects`,
          decodePage('repository', undefined, params.repo),
          { query: { limit }, signal: params.signal },
        );
        return { data, cursor: nextCursor(response) };
      }
      if (params.namespace) {
        try {
          const { data, response } = await http.json(
            `/orgs/${encodeURIComponent(params.namespace)}/projects`,
            decodePage('organization', params.namespace),
            { query: { limit }, signal: params.signal },
          );
          return { data, cursor: nextCursor(response) };
        } catch (error) {
          if (!(error instanceof RepoError && error.code === 'not_found')) throw error;
        }
        const { data, response } = await http.json(
          `/users/${encodeURIComponent(params.namespace)}/projects`,
          decodePage('user', params.namespace),
          { query: { limit }, signal: params.signal },
        );
        return { data, cursor: nextCursor(response) };
      }
      const { data, response } = await http.json('/user/projects', decodePage('user'), {
        query: { limit },
        signal: params.signal,
      });
      return { data, cursor: nextCursor(response) };
    },

    async getProject(params) {
      const scope = params.scope ?? (params.repo ? 'repository' : 'organization');
      const { data } = await http.json(
        projectBase(params),
        (b) =>
          toProject(b, {
            scope,
            ...(params.namespace ? { namespace: params.namespace } : {}),
            ...(params.repo ? { repo: params.repo } : {}),
          }),
        { signal: params.signal },
      );
      return data;
    },

    async createProject(params) {
      let path: string;
      let scope: ProjectScope;
      if (params.repo) {
        path = `/repos/${params.repo}/projects`;
        scope = 'repository';
      } else if (params.scope === 'user' && params.namespace) {
        path = `/users/${encodeURIComponent(params.namespace)}/projects`;
        scope = 'user';
      } else if (params.namespace) {
        path = `/orgs/${encodeURIComponent(params.namespace)}/projects`;
        scope = 'organization';
      } else {
        throw new RepoError('createProject requires repo or namespace', {
          code: 'validation',
          provider: 'gitea',
        });
      }
      const { data } = await http.json(
        path,
        (b) =>
          toProject(b, {
            scope,
            ...(params.namespace ? { namespace: params.namespace } : {}),
            ...(params.repo ? { repo: params.repo } : {}),
          }),
        {
          method: 'POST',
          body: { title: params.title, description: params.description },
          signal: params.signal,
        },
      );
      return data;
    },

    listProjectColumns: listColumnsImpl,

    async listProjectItems(params) {
      const columns = params.columnId
        ? [{ id: params.columnId, name: '' }]
        : await listColumnsImpl(params);
      const perColumn = await Promise.all(
        columns.map(async (col) => {
          const { data } = await http.json(
            `${projectBase(params)}/columns/${encodeURIComponent(col.id)}/issues`,
            (b) => (Array.isArray(b) ? b : []),
            {
              query: { limit: clampPerPage(params.limit ?? 100) },
              signal: params.signal,
            },
          );
          return (data as GiteaIssueShape[]).map((issue) => ({
            id: String(issue.id),
            columnId: col.id,
            title: issue.title ?? '',
            issue: {
              id: String(issue.id),
              number: issue.number,
              title: issue.title ?? '',
              ...(issue.html_url ? { url: issue.html_url } : {}),
            },
            raw: issue,
          }));
        }),
      );
      return perColumn.flat();
    },

    async moveProjectItem(params) {
      await http.raw(`${projectBase(params)}/issues/${encodeURIComponent(params.itemId)}/move`, {
        method: 'POST',
        body: {
          column_id: Number(params.columnId),
          ...(params.position !== undefined ? { sorting: params.position } : {}),
        },
        signal: params.signal,
      });
    },
  };
}

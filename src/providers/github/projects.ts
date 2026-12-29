import { RepoError } from '../../errors.ts';
import type { HttpClient } from '../../http.ts';
import { assertSameOriginUrl, decodeCursor, encodeCursor } from '../../pagination.ts';
import type { Project, ProjectScope, RepoProvider } from '../../types.ts';
import { clampPerPage, isRecord, parseLinkNext } from '../shared.ts';

type Methods = Pick<
  RepoProvider,
  | 'listProjects'
  | 'getProject'
  | 'createProject'
  | 'listProjectColumns'
  | 'listProjectItems'
  | 'moveProjectItem'
>;

// ProjectsV2 REST endpoints require the Projects API version header (defaults 2022-11-28 on issues endpoints).
const PROJECTS_API_VERSION = '2026-03-10';
const PROJECTS_HEADERS = { 'X-GitHub-Api-Version': PROJECTS_API_VERSION };

function nextCursor(response: Response): string | undefined {
  const next = parseLinkNext(response.headers.get('link'));
  return next === undefined ? undefined : encodeCursor('github', { url: next });
}

// GitHub REST 2026-03-10 localized label strings are `{ raw, html }` objects rather than plain strings.
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.raw === 'string') return value.raw;
  return '';
}

function toProject(value: unknown, scope: ProjectScope, namespace: string): Project {
  const raw = value as Record<string, unknown>;
  return {
    id: String(raw.id),
    number: Number(raw.number),
    ...(typeof raw.node_id === 'string' ? { nodeId: raw.node_id } : {}),
    title: String(raw.title ?? ''),
    ...(typeof raw.short_description === 'string' && raw.short_description
      ? { description: raw.short_description }
      : typeof raw.body === 'string' && raw.body
        ? { description: raw.body }
        : {}),
    state: raw.closed_at ? 'closed' : typeof raw.state === 'string' ? raw.state : 'open',
    scope,
    namespace,
    ...(typeof raw.html_url === 'string' ? { url: raw.html_url } : {}),
    raw: value,
  };
}

function parseGraphqlData<T>(pick: (data: Record<string, unknown>) => T) {
  return (body: unknown): T => {
    if (!isRecord(body)) throw new Error('GraphQL response is not an object');
    if (Array.isArray(body.errors) && body.errors.length) {
      const first = body.errors[0];
      const msg =
        isRecord(first) && typeof first.message === 'string' ? first.message : 'GraphQL error';
      throw new RepoError(`GitHub GraphQL error: ${msg}`, {
        code: 'provider_error',
        provider: 'github',
      });
    }
    const data = isRecord(body.data) ? body.data : {};
    return pick(data);
  };
}

export function createGitHubProjectMethods(http: HttpClient, baseUrl: string): Required<Methods> {
  const graphqlUrl = (() => {
    const u = new URL(baseUrl);
    return `${u.origin}${/\/api\/v3\/?$/.test(u.pathname) ? '/api/graphql' : '/graphql'}`;
  })();

  async function ownerBaseForNamespace(
    namespace: string,
    scope: ProjectScope | undefined,
    signal?: AbortSignal,
  ): Promise<{ prefix: string; scope: ProjectScope }> {
    if (scope === 'organization')
      return { prefix: `/orgs/${encodeURIComponent(namespace)}/projectsV2`, scope: 'organization' };
    if (scope === 'user')
      return { prefix: `/users/${encodeURIComponent(namespace)}/projectsV2`, scope: 'user' };
    const { data } = await http.json(
      `/users/${encodeURIComponent(namespace)}`,
      (b) => (isRecord(b) && typeof b.type === 'string' ? b.type : ''),
      { signal },
    );
    return data === 'Organization'
      ? { prefix: `/orgs/${encodeURIComponent(namespace)}/projectsV2`, scope: 'organization' }
      : { prefix: `/users/${encodeURIComponent(namespace)}/projectsV2`, scope: 'user' };
  }

  async function projectBase(params: {
    number: number;
    namespace?: string;
    repo?: string;
    scope?: ProjectScope;
    signal?: AbortSignal;
  }): Promise<{ base: string; scope: ProjectScope; namespace: string }> {
    let ns = params.namespace;
    if (!ns && params.repo) ns = params.repo.split('/')[0];
    if (!ns) {
      const { data } = await http.json(
        '/user',
        (b) => String((b as { login?: string }).login ?? ''),
        {
          signal: params.signal,
        },
      );
      ns = data;
    }
    const resolved = await ownerBaseForNamespace(ns, params.scope, params.signal);
    return {
      base: `${resolved.prefix}/${encodeURIComponent(String(params.number))}`,
      scope: resolved.scope,
      namespace: ns,
    };
  }

  async function getProjectImpl(params: Parameters<NonNullable<RepoProvider['getProject']>>[0]) {
    const { base, scope, namespace } = await projectBase(params);
    const { data } = await http.json(base, (b) => toProject(b, scope, namespace), {
      headers: PROJECTS_HEADERS,
      signal: params.signal,
    });
    return data;
  }

  return {
    async listProjects(params) {
      const decodeFor = (scope: ProjectScope, ns: string) => (body: unknown) =>
        (Array.isArray(body) ? body : []).map((item) => toProject(item, scope, ns));

      if (params.cursor) {
        const { url } = decodeCursor<{ url: string }>('github', params.cursor);
        assertSameOriginUrl('github', baseUrl, url);
        const ns = params.namespace ?? (params.repo ? (params.repo.split('/')[0] ?? '') : '');
        const { data, response } = await http.json(
          url,
          decodeFor(params.repo ? 'organization' : 'organization', ns),
          {
            headers: PROJECTS_HEADERS,
            signal: params.signal,
          },
        );
        return { data, cursor: nextCursor(response) };
      }

      const perPage = clampPerPage(params.limit);
      if (params.namespace || params.repo) {
        const ns = (params.namespace ?? params.repo!.split('/')[0])!;
        // Try organization projects first; personal user namespaces fall back to /users/... (404).
        try {
          const { data, response } = await http.json(
            `/orgs/${encodeURIComponent(ns)}/projectsV2`,
            decodeFor('organization', ns),
            { query: { per_page: perPage }, headers: PROJECTS_HEADERS, signal: params.signal },
          );
          return { data, cursor: nextCursor(response) };
        } catch (error) {
          if (!(error instanceof RepoError && error.code === 'not_found')) throw error;
        }
        const { data, response } = await http.json(
          `/users/${encodeURIComponent(ns)}/projectsV2`,
          decodeFor('user', ns),
          { query: { per_page: perPage }, headers: PROJECTS_HEADERS, signal: params.signal },
        );
        return { data, cursor: nextCursor(response) };
      }

      const { data: login } = await http.json(
        '/user',
        (b) => String((b as { login?: string }).login ?? ''),
        {
          signal: params.signal,
        },
      );
      const { data, response } = await http.json(
        `/users/${encodeURIComponent(login)}/projectsV2`,
        decodeFor('user', login),
        { query: { per_page: perPage }, headers: PROJECTS_HEADERS, signal: params.signal },
      );
      return { data, cursor: nextCursor(response) };
    },

    getProject: getProjectImpl,

    async createProject(params) {
      let ownerNs = params.namespace;
      let scope: ProjectScope = params.scope ?? (params.repo ? 'organization' : 'user');
      if (!ownerNs && params.repo) ownerNs = params.repo.split('/')[0];
      if (params.scope) scope = params.scope;
      let nodeId: string;
      if (ownerNs) {
        const { data } = await http.json(
          `/users/${encodeURIComponent(ownerNs)}`,
          (b) => {
            const r = b as { node_id?: string; type?: string };
            if (!params.scope && r.type === 'Organization') scope = 'organization';
            else if (!params.scope && r.type === 'User') scope = 'user';
            return String(r.node_id ?? '');
          },
          { signal: params.signal },
        );
        nodeId = data;
      } else {
        const { data: u } = await http.json(
          '/user',
          (b) => {
            const r = b as { node_id?: string; login?: string };
            return { nodeId: String(r.node_id ?? ''), login: String(r.login ?? '') };
          },
          { signal: params.signal },
        );
        nodeId = u.nodeId;
        ownerNs = u.login;
        scope = 'user';
      }

      const mutationQuery =
        'mutation($ownerId: ID!, $title: String!) { createProjectV2(input: {ownerId: $ownerId, title: $title}) { projectV2 { id number } } }';
      const mutationVariables = { ownerId: nodeId, title: params.title };
      const { data: created } = await http.json(
        graphqlUrl,
        parseGraphqlData((d) => {
          const pv = (isRecord(d.createProjectV2) ? d.createProjectV2 : {}).projectV2 as
            { number?: number } | undefined;
          if (!pv || pv.number === undefined)
            throw new Error('createProjectV2 returned no projectV2');
          return { number: pv.number };
        }),
        {
          method: 'POST',
          body: { query: mutationQuery, variables: mutationVariables },
          headers: PROJECTS_HEADERS,
          signal: params.signal,
        },
      );
      const projectNumber = created.number;
      // Fetch via REST so `Project.id` / metadata have the exact normalized REST shape.
      return getProjectImpl({
        number: projectNumber,
        ...(ownerNs ? { namespace: ownerNs } : {}),
        scope,
        signal: params.signal,
      });
    },

    async listProjectColumns(params) {
      const { base } = await projectBase(params);
      const { data } = await http.json(
        `${base}/fields`,
        (b) =>
          (Array.isArray(b) ? b : []).filter(
            (f): f is Record<string, unknown> =>
              isRecord(f) && String(f.name ?? '').toLowerCase() === 'status',
          ),
        { headers: PROJECTS_HEADERS, signal: params.signal },
      );
      const status = (data as Array<Record<string, unknown>>)[0];
      const options = status && Array.isArray(status.options) ? status.options : [];
      return options.map((opt): { id: string; name: string; raw: unknown } => {
        const r = isRecord(opt) ? opt : {};
        return { id: String(r.id ?? ''), name: textOf(r.name), raw: opt };
      });
    },

    async listProjectItems(params) {
      const { base } = await projectBase(params);
      const { data } = await http.json(`${base}/items`, (b) => (Array.isArray(b) ? b : []), {
        query: { per_page: clampPerPage(params.limit ?? 100) },
        headers: PROJECTS_HEADERS,
        signal: params.signal,
      });
      const items = data.map(
        (
          item,
        ): {
          id: string;
          nodeId?: string;
          issue?: { id: string; number: number; title: string; url?: string; nodeId?: string };
          title?: string;
          columnId?: string;
          raw: unknown;
        } => {
          const raw = isRecord(item) ? item : {};
          const fields = Array.isArray(raw.fields) ? raw.fields : [];
          let columnId: string | undefined;
          for (const f of fields) {
            if (
              isRecord(f) &&
              String(f.name ?? '').toLowerCase() === 'status' &&
              isRecord(f.value)
            ) {
              if (f.value.id !== undefined) columnId = String(f.value.id);
            }
          }
          const content = isRecord(raw.content) ? raw.content : undefined;
          let issue:
            | { id: string; number: number; title: string; url?: string; nodeId?: string }
            | undefined;
          if (content && typeof content.number === 'number') {
            issue = {
              id: String(content.id ?? ''),
              number: content.number,
              title: String(content.title ?? ''),
              ...(typeof content.url === 'string' ? { url: content.url } : {}),
              ...(typeof content.node_id === 'string' ? { nodeId: content.node_id } : {}),
            };
          }
          return {
            id: String(raw.id ?? ''),
            ...(typeof raw.node_id === 'string' ? { nodeId: raw.node_id } : {}),
            ...(issue ? { issue } : {}),
            ...(issue ? { title: issue.title } : {}),
            ...(columnId !== undefined ? { columnId } : {}),
            raw: item,
          };
        },
      );
      return params.columnId ? items.filter((i) => i.columnId === params.columnId) : items;
    },

    async moveProjectItem(params) {
      const { base } = await projectBase(params);
      const { data: statusId } = await http.json(
        `${base}/fields`,
        (b) => {
          const fields = Array.isArray(b) ? b : [];
          const status = fields.find(
            (f) => isRecord(f) && String(f.name ?? '').toLowerCase() === 'status',
          ) as Record<string, unknown> | undefined;
          return status ? Number(status.id) : 0;
        },
        { headers: PROJECTS_HEADERS, signal: params.signal },
      );
      if (!statusId) {
        throw new RepoError('Project has no Status field to update for column move', {
          code: 'not_found',
          provider: 'github',
        });
      }
      await http.json(`${base}/items/${encodeURIComponent(params.itemId)}`, (b) => b, {
        method: 'PATCH',
        body: { fields: [{ id: statusId, value: params.columnId }] },
        headers: PROJECTS_HEADERS,
        signal: params.signal,
      });
    },
  };
}

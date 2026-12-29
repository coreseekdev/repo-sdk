import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { github } from '../../src/github.ts';
import { createFetchStub, type StubHandler } from '../helpers/fetch-stub.ts';

function setup(handler: StubHandler) {
  const stub = createFetchStub(handler);
  const provider = github({ auth: { token: 'ghp_test' }, fetch: stub.fetch });
  return { client: createClient({ provider }), stub };
}

describe('github issues adapter', () => {
  it('filters pull requests out of /issues pages and maps normalized Issue fields', async () => {
    const { client, stub } = setup(() => ({
      json: [
        {
          id: 1,
          number: 10,
          title: 'A PR',
          state: 'open',
          pull_request: { url: '...' },
          labels: [],
          assignees: [],
        },
        {
          id: 2,
          number: 11,
          node_id: 'I_11',
          title: 'Real issue',
          body: 'b',
          state: 'closed',
          state_reason: 'completed',
          labels: [{ name: 'bug' }],
          assignees: [{ login: 'bob' }],
          html_url: 'https://github.com/o/r/issues/11',
        },
      ],
    }));
    const page = await client.issues.list({ repo: 'o/r', state: 'all' });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      id: '2',
      number: 11,
      nodeId: 'I_11',
      title: 'Real issue',
      state: 'closed',
      stateReason: 'completed',
      labels: ['bug'],
      isPullRequest: false,
    });
    expect(new URL(stub.requests[0]!.url).pathname).toBe('/repos/o/r/issues');
  });

  it('passes label names directly on create and label replacement via PATCH', async () => {
    const { client, stub } = setup(() => ({
      status: 200,
      json: {
        id: 3,
        number: 12,
        title: 'T',
        body: '',
        state: 'open',
        labels: [{ name: 'bug' }],
        assignees: [],
      },
    }));
    await client.issues.create({ repo: 'o/r', title: 'T', labels: ['bug'] });
    expect(stub.requests).toHaveLength(1);
    expect(JSON.parse(stub.requests[0]!.body!)).toMatchObject({ title: 'T', labels: ['bug'] });

    await client.issues.setLabels({ repo: 'o/r', number: 12, labels: ['bug', 'p1'] });
    expect(JSON.parse(stub.requests[1]!.body!)).toEqual({ labels: ['bug', 'p1'] });
  });
});

describe('github ProjectsV2 adapter (REST 2026-03-10 + GraphQL create)', () => {
  it('lists projects via orgs first and falls back to users with the Projects API version header', async () => {
    const { client, stub } = setup((req) => {
      if (new URL(req.url).pathname.includes('/orgs/'))
        return { status: 404, json: { message: 'Not Found' } };
      return {
        json: [
          {
            id: 297,
            number: 1,
            node_id: 'PVT_1',
            title: 'My Board',
            html_url: 'https://github.com/users/acme/projects/1',
          },
        ],
      };
    });
    const page = await client.projects.list({ namespace: 'acme' });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      number: 1,
      nodeId: 'PVT_1',
      title: 'My Board',
      scope: 'user',
      namespace: 'acme',
    });
    expect(stub.requests).toHaveLength(2);
    for (const r of stub.requests) {
      expect(r.headers['x-github-api-version']).toBe('2026-03-10');
    }
  });

  it('maps Status field options (including localized {raw,html} names) to columns', async () => {
    const { client } = setup(() => ({
      json: [
        {
          id: 555,
          name: 'Status',
          data_type: 'single_select',
          options: [
            { id: 'o1', name: { raw: 'Todo', html: 'Todo' } },
            { id: 'o2', name: 'Done' },
          ],
        },
      ],
    }));
    const cols = await client.projects.listColumns({ number: 1, namespace: 'acme', scope: 'user' });
    expect(cols.map((c) => [c.id, c.name])).toEqual([
      ['o1', 'Todo'],
      ['o2', 'Done'],
    ]);
  });

  it('maps item Status values to columnId and moves items via {fields:[{id,value}]} PATCH', async () => {
    const { client, stub } = setup((req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith('/fields')) {
        return { json: [{ id: 555, name: 'Status', options: [{ id: 'o2', name: 'Done' }] }] };
      }
      if (req.method === 'PATCH') return { json: { id: 88 } };
      return {
        json: [
          {
            id: 88,
            node_id: 'PVTI_88',
            content: {
              id: 2001,
              number: 42,
              title: 'Ship feature',
              url: 'https://github.com/o/r/issues/42',
            },
            fields: [{ id: 555, name: 'Status', value: { id: 'o1' } }],
          },
        ],
      };
    });
    const target = { number: 1, namespace: 'acme', scope: 'user' as const };
    const items = await client.projects.listItems(target);
    expect(items[0]).toMatchObject({ id: '88', columnId: 'o1', title: 'Ship feature' });
    expect(items[0]!.issue).toMatchObject({ number: 42 });

    await client.projects.moveItem({ ...target, itemId: '88', columnId: 'o2' });
    const patchReq = stub.requests.find((r) => r.method === 'PATCH')!;
    expect(new URL(patchReq.url).pathname).toBe('/users/acme/projectsV2/1/items/88');
    expect(JSON.parse(patchReq.body!)).toEqual({ fields: [{ id: 555, value: 'o2' }] });
  });

  it('creates a project via GraphQL then returns normalized REST project', async () => {
    const { client, stub } = setup((req) => {
      const u = new URL(req.url);
      if (u.pathname === '/graphql') {
        return { json: { data: { createProjectV2: { projectV2: { id: 'PVT_new', number: 7 } } } } };
      }
      if (u.pathname === '/user') return { json: { login: 'acme', node_id: 'U_acme' } };
      return {
        json: {
          id: 2977,
          number: 7,
          node_id: 'PVT_new',
          title: 'New Board',
          html_url: 'https://github.com/users/acme/projects/7',
        },
      };
    });
    const p = await client.projects.create({ title: 'New Board' });
    expect(p).toMatchObject({ number: 7, title: 'New Board', scope: 'user', namespace: 'acme' });
    const gqlReq = stub.requests.find((r) => new URL(r.url).pathname === '/graphql')!;
    expect(JSON.parse(gqlReq.body!).variables).toEqual({ ownerId: 'U_acme', title: 'New Board' });
  });

  it('surfaces GraphQL errors as RepoError provider_error rather than silent empty data', async () => {
    const { client } = setup(() => ({
      json: { data: null, errors: [{ message: 'missing project scope' }] },
    }));
    await expect(client.projects.create({ title: 'Denied' })).rejects.toMatchObject({
      code: 'provider_error',
    });
  });
});

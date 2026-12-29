import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { gitea } from '../../src/gitea.ts';
import { encodeCursor } from '../../src/pagination.ts';
import { createFetchStub, type StubHandler } from '../helpers/fetch-stub.ts';

const BASE = 'https://gitea.example.com/api/v1';

function setup(handler: StubHandler) {
  const stub = createFetchStub(handler);
  const provider = gitea({ auth: { token: 'gitea-token' }, baseUrl: BASE, fetch: stub.fetch });
  return { client: createClient({ provider }), stub };
}

function giteaIssue(id: number, number: number, title = 'Issue title') {
  return {
    id,
    number,
    title,
    body: 'body text',
    state: 'open',
    labels: [{ id: 7, name: 'bug' }],
    assignees: [{ login: 'alice' }],
    html_url: `https://gitea.example.com/org/repo/issues/${number}`,
  };
}

describe('gitea issues adapter', () => {
  it('lists issues with type=issues and label names and paginates via Link cursor', async () => {
    const { client, stub } = setup(() => ({
      json: [giteaIssue(101, 5)],
      headers: { link: `<${BASE}/repos/org/repo/issues?page=2>; rel="next"` },
    }));
    const page = await client.issues.list({ repo: 'org/repo', labels: ['bug'] });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      id: '101',
      number: 5,
      labels: ['bug'],
      isPullRequest: false,
    });
    expect(page.cursor).toBeDefined();
    const url = new URL(stub.requests[0]!.url);
    expect(url.pathname).toBe('/api/v1/repos/org/repo/issues');
    expect(url.searchParams.get('type')).toBe('issues');
    expect(url.searchParams.get('labels')).toBe('bug');
  });

  it('rejects forged cross-origin cursors with validation error', async () => {
    const { client } = setup(() => ({ json: [] }));
    const cursor = encodeCursor('gitea', {
      url: 'https://evil.example/api/v1/repos/org/repo/issues',
    });
    await expect(client.issues.list({ repo: 'org/repo', cursor })).rejects.toMatchObject({
      code: 'validation',
    });
  });

  it('resolves label names to IDs on create and rejects unknown labels without posting issue', async () => {
    const { client, stub } = setup((req) => {
      if (req.url.includes('/labels')) return { json: [{ id: 7, name: 'bug' }] };
      return { status: 201, json: giteaIssue(102, 6, 'New issue') };
    });
    const created = await client.issues.create({
      repo: 'org/repo',
      title: 'New issue',
      labels: ['bug'],
    });
    expect(created.number).toBe(6);
    const postReq = stub.requests.find((r) => r.method === 'POST')!;
    expect(JSON.parse(postReq.body!).labels).toEqual([7]);

    const bad = setup(() => ({ json: [{ id: 7, name: 'bug' }] }));
    await expect(
      bad.client.issues.create({ repo: 'org/repo', title: 'x', labels: ['nonexistent'] }),
    ).rejects.toMatchObject({ code: 'validation' });
    expect(bad.stub.requests).toHaveLength(1);
  });

  it('updates fields via PATCH and labels via PUT /labels with resolved IDs', async () => {
    const { client, stub } = setup((req) => {
      if (new URL(req.url).pathname.endsWith('/labels')) return { json: [{ id: 7, name: 'bug' }] };
      if (req.method === 'PATCH') return { json: giteaIssue(101, 5, 'Renamed') };
      return { json: giteaIssue(101, 5, 'Renamed') };
    });
    const updated = await client.issues.update({
      repo: 'org/repo',
      number: 5,
      title: 'Renamed',
      labels: ['bug'],
    });
    expect(updated.title).toBe('Renamed');
    // Verify explicit sequence of endpoints
    const paths = stub.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`);
    expect(paths).toContain('PATCH /api/v1/repos/org/repo/issues/5');
    expect(paths).toContain('PUT /api/v1/repos/org/repo/issues/5/labels');
  });

  it('adds/removes and lists blocking dependencies via IssueMeta', async () => {
    const { client, stub } = setup((req) => {
      if (req.method === 'GET') return { json: [giteaIssue(103, 9)] };
      return { status: req.method === 'POST' ? 201 : 200, json: {} };
    });
    await client.issues.addDependency({ repo: 'org/repo', number: 5, targetNumber: 9 });
    const deps = await client.issues.listDependencies({ repo: 'org/repo', number: 5 });
    expect(deps[0]!.number).toBe(9);
    await client.issues.removeDependency({
      repo: 'org/repo',
      number: 5,
      targetNumber: 9,
      kind: 'blocks',
    });

    const addReq = stub.requests.find((r) => r.method === 'POST')!;
    expect(new URL(addReq.url).pathname).toBe('/api/v1/repos/org/repo/issues/5/dependencies');
    expect(JSON.parse(addReq.body!)).toEqual({ index: 9, owner: 'org', repo: 'repo' });
    const delReq = stub.requests.find((r) => r.method === 'DELETE')!;
    expect(new URL(delReq.url).pathname).toBe('/api/v1/repos/org/repo/issues/5/blocks');
  });
});

describe('gitea projects adapter', () => {
  it('lists org projects and falls back to user namespace on 404', async () => {
    const { client } = setup((req) => {
      if (req.url.includes('/orgs/')) return { status: 404, json: { message: 'not found' } };
      return { json: [{ id: 21, title: 'Personal board', is_closed: false }] };
    });
    const page = await client.projects.list({ namespace: 'someuser' });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      number: 21,
      title: 'Personal board',
      scope: 'user',
      namespace: 'someuser',
    });
  });

  it('aggregates column items and moves cards by global issue id', async () => {
    const { client, stub } = setup((req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith('/columns')) {
        return {
          json: [
            { id: 301, title: 'Todo' },
            { id: 302, title: 'Done' },
          ],
        };
      }
      if (u.pathname.includes('/columns/301/issues'))
        return { json: [giteaIssue(501, 3, 'Card A')] };
      if (u.pathname.includes('/columns/302/issues'))
        return { json: [giteaIssue(502, 4, 'Card B')] };
      return { json: {} };
    });
    const target = { number: 11, namespace: 'acme', scope: 'organization' as const };
    const items = await client.projects.listItems(target);
    expect(items.map((i) => [i.id, i.columnId, i.issue?.number])).toEqual([
      ['501', '301', 3],
      ['502', '302', 4],
    ]);

    await client.projects.moveItem({ ...target, itemId: '501', columnId: '302', position: 2 });
    const moveReq = stub.requests[stub.requests.length - 1]!;
    expect(moveReq.method).toBe('POST');
    expect(new URL(moveReq.url).pathname).toBe('/api/v1/orgs/acme/projects/11/issues/501/move');
    expect(JSON.parse(moveReq.body!)).toEqual({ column_id: 302, sorting: 2 });
  });
});

import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { RepoError } from '../../src/errors.ts';
import { createInMemoryProvider } from '../../src/testing.ts';

function seededClient(
  capabilities?: NonNullable<Parameters<typeof createInMemoryProvider>[1]>['capabilities'],
) {
  const provider = createInMemoryProvider(
    {
      repositories: { 'acme/app': { name: 'app', namespace: 'acme' } },
      issues: {
        'acme/app': [
          { number: 1, title: 'Design parser', labels: ['design'] },
          { number: 2, title: 'Implement parser', labels: ['code'] },
          { number: 3, title: 'Closed task', state: 'closed' },
        ],
      },
      projects: [
        {
          title: 'Roadmap',
          repo: 'acme/app',
          columns: [{ name: 'Todo' }, { name: 'Doing' }, { name: 'Done' }],
          items: [{ issueNumber: 1, columnId: 'seed' }],
        },
      ],
    },
    capabilities ? { capabilities } : {},
  );
  return { provider, client: createClient({ provider }) };
}

describe('issues/projects capability gating in fat client', () => {
  it('throws unsupported without calling adapters when issues capability is false', async () => {
    const { client } = seededClient({ issues: false, projects: false, issueDependencies: false });
    await expect(client.issues.list({ repo: 'acme/app' })).rejects.toMatchObject({
      code: 'unsupported',
    } satisfies Partial<RepoError>);
    await expect(client.projects.list()).rejects.toMatchObject({ code: 'unsupported' });
    await expect(
      client.issues.listDependencies({ repo: 'acme/app', number: 1 }),
    ).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('validates required parameters before calling adapters', async () => {
    const { client } = seededClient();
    await expect(client.issues.create({ repo: 'acme/app', title: '' })).rejects.toMatchObject({
      code: 'validation',
    });
    await expect(client.issues.get({ repo: 'acme/app', number: 0 })).rejects.toMatchObject({
      code: 'validation',
    });
    await expect(
      client.projects.moveItem({ number: 1, itemId: '', columnId: 'c1' }),
    ).rejects.toMatchObject({ code: 'validation' });
  });
});

describe('in-memory issues and DAG dependencies', () => {
  it('paginates issues with listAll and filters PR/state/labels', async () => {
    const { client } = seededClient();
    const all = [];
    for await (const issue of client.issues.listAll({ repo: 'acme/app', state: 'all' }))
      all.push(issue);
    expect(all.map((i) => i.number).sort()).toEqual([1, 2, 3]);
    const open = await client.issues.list({ repo: 'acme/app' });
    expect(open.data.every((i) => i.state === 'open')).toBe(true);
  });

  it('enforces a DAG on depends_on edges and supports cycle-free fan-in', async () => {
    const { client, provider } = seededClient();
    // 2 depends on 1; 3 depends on 1 and 2 (diamond fan-in is valid)
    await client.issues.addDependency({ repo: 'acme/app', number: 2, targetNumber: 1 });
    await client.issues.addDependency({ repo: 'acme/app', number: 3, targetNumber: 1 });
    await client.issues.addDependency({ repo: 'acme/app', number: 3, targetNumber: 2 });
    await expect(
      client.issues.addDependency({ repo: 'acme/app', number: 1, targetNumber: 3 }),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      client.issues.addDependency({ repo: 'acme/app', number: 1, targetNumber: 1 }),
    ).rejects.toMatchObject({ code: 'validation' });

    const depsOf3 = await client.issues.listDependencies({ repo: 'acme/app', number: 3 });
    expect(depsOf3.map((i) => i.number).sort()).toEqual([1, 2]);
    const blockersOf1 = await client.issues.listDependencies({
      repo: 'acme/app',
      number: 1,
      kind: 'blocks',
    });
    expect(blockersOf1.map((i) => i.number).sort()).toEqual([2, 3]);

    await client.issues.removeDependency({ repo: 'acme/app', number: 3, targetNumber: 2 });
    expect(provider.state.issueDependencies.get('acme/app#3')).toEqual(['acme/app#1']);
  });

  it('supports issue CRUD and comments in memory with state assertions', async () => {
    const { client, provider } = seededClient();
    const created = await client.issues.create({
      repo: 'acme/app',
      title: 'New issue',
      labels: ['bug'],
    });
    expect(created.number).toBe(4);
    const updated = await client.issues.update({
      repo: 'acme/app',
      number: created.number,
      state: 'closed',
      labels: ['done'],
    });
    expect(updated.state).toBe('closed');
    expect(updated.labels).toEqual(['done']);
    await client.issues.createComment({
      repo: 'acme/app',
      number: created.number,
      body: 'Looks good',
    });
    const comments = await client.issues.listComments({ repo: 'acme/app', number: created.number });
    expect(comments.data.map((c) => c.body)).toEqual(['Looks good']);
    expect(provider.state.issues.get('acme/app')).toHaveLength(4);
  });
});

describe('in-memory project boards', () => {
  it('lists projects/columns/items and moves items between columns', async () => {
    const { client, provider } = seededClient();
    const boards = await client.projects.list({ repo: 'acme/app' });
    expect(boards.data).toHaveLength(1);
    const board = boards.data[0]!;
    const cols = await client.projects.listColumns({ number: board.number, repo: 'acme/app' });
    expect(cols.map((c) => c.name)).toEqual(['Todo', 'Doing', 'Done']);
    // Seed item had explicit columnId 'seed'; move it to second column
    const items = await client.projects.listItems({ number: board.number, repo: 'acme/app' });
    const item = items[0]!;
    await client.projects.moveItem({
      number: board.number,
      repo: 'acme/app',
      itemId: item.id,
      columnId: cols[1]!.id,
    });
    const moved = await client.projects.listItems({
      number: board.number,
      repo: 'acme/app',
      columnId: cols[1]!.id,
    });
    expect(moved).toHaveLength(1);
    expect(provider.state.projectItems.get(String(board.number))![0]!.columnId).toBe(cols[1]!.id);
  });
});

import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { createInMemoryProvider } from '../../src/testing.ts';

describe('pulls fat client gating and validation', () => {
  it('throws unsupported when pulls capability is disabled', async () => {
    const provider = createInMemoryProvider({}, { capabilities: { pulls: false } });
    const client = createClient({ provider });
    await expect(client.pulls.list({ repo: 'a/b' })).rejects.toMatchObject({ code: 'unsupported' });
    await expect(client.pulls.get({ repo: 'a/b', number: 1 })).rejects.toMatchObject({
      code: 'unsupported',
    });
    await expect(client.pulls.merge({ repo: 'a/b', number: 1 })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('validates mergeMethod, review event and reviewers list', async () => {
    const provider = createInMemoryProvider({ repositories: { 'a/b': {} }, pulls: { 'a/b': [] } });
    const client = createClient({ provider });
    await expect(
      client.pulls.merge({ repo: 'a/b', number: 1, mergeMethod: 'octopus' as never }),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      client.pulls.createReview({ repo: 'a/b', number: 1, event: 'shipit' as never }),
    ).rejects.toMatchObject({ code: 'validation' });
    await expect(
      client.pulls.requestReviewers({ repo: 'a/b', number: 1, reviewers: [] }),
    ).rejects.toMatchObject({
      code: 'validation',
    });
  });
});

describe('in-memory pull request workflow', () => {
  it('runs branch PR -> reviewers -> review -> merge and cleans up branch', async () => {
    const provider = createInMemoryProvider({
      repositories: { 'acme/app': { defaultBranch: 'main' } },
      branches: {
        'acme/app': [
          { name: 'main', sha: 's-main' },
          { name: 'feat-x', sha: 's-feat' },
        ],
      },
      pulls: { 'acme/app': [] },
    });
    const client = createClient({ provider });

    const pr = await client.pulls.create({
      repo: 'acme/app',
      title: 'Add feature',
      body: 'fixes #42',
      head: 'feat-x',
      base: 'main',
      draft: true,
    });
    expect(pr.number).toBe(1);
    expect(pr.draft).toBe(true);

    await client.pulls.requestReviewers({
      repo: 'acme/app',
      number: pr.number,
      reviewers: ['alice', 'bob'],
    });
    const ready = await client.pulls.update({ repo: 'acme/app', number: pr.number, draft: false });
    expect(ready.draft).toBe(false);
    expect(ready.requestedReviewers).toEqual(['alice', 'bob']);

    const rev = await client.pulls.createReview({
      repo: 'acme/app',
      number: pr.number,
      event: 'approve',
      body: 'LGTM',
    });
    expect(rev.state).toBe('approved');
    const reviews = await client.pulls.listReviews({ repo: 'acme/app', number: pr.number });
    expect(reviews.data).toHaveLength(1);

    const byBranch = await client.pulls.getByBranches({
      repo: 'acme/app',
      base: 'main',
      head: 'acme:feat-x',
    });
    expect(byBranch.map((p) => p.number)).toEqual([pr.number]);

    const files = await client.pulls.listFiles({ repo: 'acme/app', number: pr.number });
    expect(files.data.length).toBeGreaterThan(0);
    expect(await client.pulls.getDiff({ repo: 'acme/app', number: pr.number })).toContain('diff');

    const merged = await client.pulls.merge({
      repo: 'acme/app',
      number: pr.number,
      mergeMethod: 'squash',
      deleteBranchAfterMerge: true,
    });
    expect(merged.merged).toBe(true);
    const after = await client.pulls.get({ repo: 'acme/app', number: pr.number });
    expect(after.merged).toBe(true);
    expect(after.state).toBe('closed');
    expect(provider.state.branches.get('acme/app')!.some((b) => b.name === 'feat-x')).toBe(false);
  });

  it('supports close and paginated listAll', async () => {
    const provider = createInMemoryProvider({
      repositories: { 'acme/app': {} },
      pulls: {
        'acme/app': [
          { title: 'P1', head: 'b1' },
          { title: 'P2', head: 'b2' },
          { title: 'P3', head: 'b3' },
        ],
      },
    });
    const client = createClient({ provider });
    await client.pulls.close({ repo: 'acme/app', number: 1 });
    const all = [];
    for await (const p of client.pulls.listAll({ repo: 'acme/app', state: 'all' }))
      all.push(p.number);
    expect(all).toEqual([1, 2, 3]);
  });
});

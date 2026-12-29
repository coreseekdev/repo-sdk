import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { gitea } from '../../src/gitea.ts';
import { createFetchStub, type StubHandler } from '../helpers/fetch-stub.ts';

const BASE = 'https://gitea.example.com/api/v1';

function setup(handler: StubHandler) {
  const stub = createFetchStub(handler);
  const provider = gitea({ auth: { token: 'gitea-token' }, baseUrl: BASE, fetch: stub.fetch });
  return { client: createClient({ provider }), stub };
}

function prPayload(number: number, extra: Record<string, unknown> = {}) {
  return {
    id: 9000 + number,
    number,
    title: 'Feature PR',
    body: 'body',
    state: 'open',
    head: { ref: 'feat-x', sha: 'abc123', repo: { full_name: 'org/repo' } },
    base: { ref: 'main', sha: 'def456', repo: { full_name: 'org/repo' } },
    labels: [],
    assignees: [],
    html_url: `https://gitea.example.com/org/repo/pulls/${number}`,
    ...extra,
  };
}

describe('gitea pulls adapter', () => {
  it('maps draft flag via WIP: title prefix on create and strips prefix in normalized title', async () => {
    const { client, stub } = setup(() => ({
      status: 201,
      json: prPayload(5, { title: 'WIP: Draft feature', draft: true }),
    }));
    const pr = await client.pulls.create({
      repo: 'org/repo',
      title: 'Draft feature',
      head: 'feat-x',
      base: 'main',
      draft: true,
    });
    expect(JSON.parse(stub.requests[0]!.body!).title).toBe('WIP: Draft feature');
    expect(pr.draft).toBe(true);
    expect(pr.title).toBe('Draft feature');
  });

  it('wraps single-PR response from getPullByBranches into an array', async () => {
    const { client, stub } = setup(() => ({ json: prPayload(5) }));
    const list = await client.pulls.getByBranches({
      repo: 'org/repo',
      base: 'main',
      head: 'feat-x',
    });
    expect(list).toHaveLength(1);
    expect(list[0]!.number).toBe(5);
    expect(new URL(stub.requests[0]!.url).pathname).toBe(
      '/api/v1/repos/org/repo/pulls/main/feat-x',
    );
  });

  it('merges via POST with do field and tolerates empty 200 response body', async () => {
    const { client, stub } = setup(() => ({ status: 200, body: '' }));
    const res = await client.pulls.merge({
      repo: 'org/repo',
      number: 5,
      mergeMethod: 'squash',
      deleteBranchAfterMerge: true,
    });
    expect(res.merged).toBe(true);
    expect(stub.requests[0]!.method).toBe('POST');
    expect(new URL(stub.requests[0]!.url).pathname).toBe('/api/v1/repos/org/repo/pulls/5/merge');
    expect(JSON.parse(stub.requests[0]!.body!)).toEqual({
      do: 'squash',
      delete_branch_after_merge: true,
    });
  });

  it('maps Gitea changed files fields and deleted -> removed status', async () => {
    const { client } = setup(() => ({
      json: [
        {
          filename: 'src/a.ts',
          previous_filename: 'src/old.ts',
          status: 'deleted',
          additions: 0,
          deletions: 10,
        },
      ],
    }));
    const page = await client.pulls.listFiles({ repo: 'org/repo', number: 5 });
    expect(page.data[0]).toMatchObject({
      path: 'src/a.ts',
      previousPath: 'src/old.ts',
      status: 'removed',
      deletions: 10,
    });
    expect(page.data[0]!.patch).toBeUndefined();
  });

  it('uses APPROVED (not APPROVE) for Gitea review event and normalizes state', async () => {
    const { client, stub } = setup(() => ({
      status: 200,
      json: { id: 77, state: 'APPROVED', body: 'lgtm', user: { login: 'bob' } },
    }));
    const rev = await client.pulls.createReview({
      repo: 'org/repo',
      number: 5,
      event: 'approve',
      body: 'lgtm',
    });
    expect(JSON.parse(stub.requests[0]!.body!).event).toBe('APPROVED');
    expect(rev.state).toBe('approved');
    expect(rev.author).toBe('bob');
  });
});

import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import { github } from '../../src/github.ts';
import { createFetchStub, type StubHandler } from '../helpers/fetch-stub.ts';

function setup(handler: StubHandler) {
  const stub = createFetchStub(handler);
  const provider = github({ auth: { token: 'ghp_token' }, fetch: stub.fetch });
  return { client: createClient({ provider }), stub };
}

function prPayload(number: number, extra: Record<string, unknown> = {}) {
  return {
    id: 100 + number,
    node_id: `PR_${number}`,
    number,
    title: 'PR title',
    body: 'body',
    state: 'open',
    draft: false,
    head: { ref: 'feat-a', sha: 'aaa111', repo: { full_name: 'o/r' } },
    base: { ref: 'main', sha: 'bbb222', repo: { full_name: 'o/r' } },
    labels: [],
    assignees: [],
    ...extra,
  };
}

describe('github pulls adapter', () => {
  it('qualifies head query with owner and uses PUT for merge', async () => {
    const { client, stub } = setup((req) => {
      if (req.method === 'PUT') return { json: { sha: 'merged-sha', merged: true, message: 'ok' } };
      return { json: [] };
    });
    await client.pulls.list({ repo: 'o/r', head: 'feat-a' });
    expect(new URL(stub.requests[0]!.url).searchParams.get('head')).toBe('o:feat-a');

    const res = await client.pulls.merge({ repo: 'o/r', number: 5, mergeMethod: 'squash' });
    expect(res).toMatchObject({ merged: true, sha: 'merged-sha' });
    const put = stub.requests.find((r) => r.method === 'PUT')!;
    expect(new URL(put.url).pathname).toBe('/repos/o/r/pulls/5/merge');
    expect(JSON.parse(put.body!).merge_method).toBe('squash');
  });

  it('deletes same-repo branch on merge when requested but never a fork branch', async () => {
    const sameRepo = setup((req) => {
      if (req.method === 'DELETE') return { status: 204 };
      if (req.method === 'PUT') return { json: { sha: 'm1', merged: true } };
      return { json: prPayload(5) };
    });
    await sameRepo.client.pulls.merge({ repo: 'o/r', number: 5, deleteBranchAfterMerge: true });
    const del = sameRepo.stub.requests.find((r) => r.method === 'DELETE');
    expect(del).toBeDefined();
    expect(new URL(del!.url).pathname).toBe('/repos/o/r/git/refs/heads/feat-a');

    const forkPr = setup((req) => {
      if (req.method === 'DELETE') return { status: 204 };
      if (req.method === 'PUT') return { json: { sha: 'm1', merged: true } };
      return {
        json: prPayload(5, {
          head: { ref: 'feat-a', sha: 'aaa111', repo: { full_name: 'someoneelse/fork' } },
        }),
      };
    });
    await forkPr.client.pulls.merge({ repo: 'o/r', number: 5, deleteBranchAfterMerge: true });
    expect(forkPr.stub.requests.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it('toggles draft via GraphQL mutation on update and uses APPROVE event on reviews', async () => {
    let draftState = true;
    const { client, stub } = setup((req) => {
      const u = new URL(req.url);
      if (u.pathname === '/graphql') {
        draftState = false;
        return {
          json: { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } },
        };
      }
      if (u.pathname.endsWith('/reviews')) {
        return { json: { id: 1, state: 'APPROVED', user: { login: 'reviewer' } } };
      }
      return { json: prPayload(5, { draft: draftState, title: draftState ? 'Draft' : 'Ready' }) };
    });
    const pr = await client.pulls.update({ repo: 'o/r', number: 5, draft: false });
    expect(pr.draft).toBe(false);
    const gql = stub.requests.find((r) => new URL(r.url).pathname === '/graphql')!;
    expect(JSON.parse(gql.body!).query).toContain('markPullRequestReadyForReview');

    const rev = await client.pulls.createReview({ repo: 'o/r', number: 5, event: 'approve' });
    expect(
      JSON.parse(stub.requests.find((r) => new URL(r.url).pathname.endsWith('/reviews'))!.body!)
        .event,
    ).toBe('APPROVE');
    expect(rev.state).toBe('approved');
  });

  it('fetches diff with vendor media type and refreshes PR after update-branch', async () => {
    const { client } = setup((req) => {
      if (req.headers['accept'] === 'application/vnd.github.diff')
        return { body: 'diff --git a b\n' };
      if (req.method === 'PUT') return { status: 202, json: { message: 'Updating' } };
      return { json: prPayload(5, { mergeable: true, mergeable_state: 'clean' }) };
    });
    const diff = await client.pulls.getDiff({ repo: 'o/r', number: 5, format: 'diff' });
    expect(diff).toContain('diff --git');
    const pr = await client.pulls.updateBranch({ repo: 'o/r', number: 5 });
    expect(pr.mergeable).toBe(true);
    expect(pr.mergeableState).toBe('clean');
  });
});

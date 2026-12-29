import { describe, expect, it } from 'vitest';
import { createClient, isCiPassing } from '../../src/index.ts';
import { gitea } from '../../src/gitea.ts';
import { github } from '../../src/github.ts';
import { createInMemoryProvider } from '../../src/testing.ts';
import { encodeCursor } from '../../src/pagination.ts';
import { createFetchStub } from '../helpers/fetch-stub.ts';

describe('CI status adapters (github and gitea wire compatibility)', () => {
  it('normalizes GitHub state field and Gitea status field into the same CiStatus model', async () => {
    const ghStub = createFetchStub(() => ({
      status: 201,
      json: { id: 1, context: 'ci/unit', state: 'success', target_url: 'https://ci/1' },
    }));
    const gh = createClient({ provider: github({ auth: { token: 't' }, fetch: ghStub.fetch }) });
    const st1 = await gh.ci.createStatus({
      repo: 'o/r',
      ref: 'abc123',
      state: 'success',
      context: 'ci/unit',
      targetUrl: 'https://ci/1',
    });
    expect(st1.state).toBe('success');
    expect(isCiPassing(st1.state)).toBe(true);
    expect(JSON.parse(ghStub.requests[0]!.body!)).toEqual({
      state: 'success',
      context: 'ci/unit',
      target_url: 'https://ci/1',
    });

    // Gitea individual status objects return `status` (not `state`) and use `running` for pending
    const gStub = createFetchStub((req) => {
      const u = new URL(req.url);
      if (req.method === 'POST')
        return { status: 201, json: { id: 2, context: 'gitea/ci', status: 'success' } };
      if (u.pathname.endsWith('/status')) {
        return {
          json: {
            state: 'pending',
            total_count: 2,
            statuses: [
              { context: 'gitea/ci', status: 'running' },
              { context: 'ok', status: 'success' },
            ],
          },
        };
      }
      return { json: [] };
    });
    const g = createClient({
      provider: gitea({
        auth: { token: 't' },
        baseUrl: 'https://gitea.example.com/api/v1',
        fetch: gStub.fetch,
      }),
    });
    const st2 = await g.ci.createStatus({
      repo: 'org/r',
      ref: 'sha-9',
      state: 'success',
      context: 'gitea/ci',
    });
    expect(st2.state).toBe('success');
    const summary = await g.ci.getStatus({ repo: 'org/r', ref: 'sha-9' });
    expect(summary.state).toBe('pending');
    expect(summary.statuses.map((s) => s.state)).toEqual(['pending', 'success']);
  });

  it('guards status pagination cursors by origin', async () => {
    const stub = createFetchStub(() => ({ json: [] }));
    const g = createClient({ provider: github({ auth: { token: 't' }, fetch: stub.fetch }) });
    const cursor = encodeCursor('github', { url: 'https://evil.example/repos/o/r/statuses/abc' });
    await expect(g.ci.listStatuses({ repo: 'o/r', ref: 'abc', cursor })).rejects.toMatchObject({
      code: 'validation',
    });
    expect(stub.requests).toHaveLength(0);
  });

  it('lists workflow CI runs filtered client-side by commit sha', async () => {
    const stub = createFetchStub((req) => {
      expect(req.url).toContain('limit=100'); // gitea uses limit param
      return {
        json: {
          workflow_runs: [
            {
              id: 101,
              name: 'ci.yaml',
              status: 'completed',
              conclusion: 'success',
              head_sha: 'shaA',
              html_url: 'http://g/101',
            },
            {
              id: 102,
              name: 'ci.yaml',
              status: 'in_progress',
              head_sha: 'shaB',
              html_url: 'http://g/102',
            },
          ],
        },
      };
    });
    const g = createClient({
      provider: gitea({
        auth: { token: 't' },
        baseUrl: 'https://gitea.example.com/api/v1',
        fetch: stub.fetch,
      }),
    });
    const runs = await g.ci.listRuns({ repo: 'org/r', sha: 'shaB' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: '102', status: 'in_progress', headSha: 'shaB' });
  });
});

describe('CI capability gating and in-memory merge gate semantics', () => {
  it('throws unsupported when ci capability is false and validates common state subset', async () => {
    const off = createClient({
      provider: createInMemoryProvider({}, { capabilities: { ci: false } }),
    });
    await expect(off.ci.getStatus({ repo: 'o/r', ref: 'x' })).rejects.toMatchObject({
      code: 'unsupported',
    });

    const on = createClient({ provider: createInMemoryProvider({}) });
    // Gitea-only input states like 'running' or 'warning' are rejected so behavior is identical across providers
    await expect(
      on.ci.createStatus({ repo: 'o/r', ref: 'x', state: 'running' as never }),
    ).rejects.toMatchObject({
      code: 'validation',
    });
  });

  it('never reports green with zero statuses and upserts statuses by context', async () => {
    const client = createClient({ provider: createInMemoryProvider({}) });
    const s0 = await client.ci.getStatus({ repo: 'o/r', ref: 'commit1' });
    expect(s0.state).toBe('pending'); // conservative: zero checks is not green
    expect(isCiPassing(s0.state)).toBe(false);

    await client.ci.createStatus({
      repo: 'o/r',
      ref: 'commit1',
      state: 'success',
      context: 'build',
    });
    expect((await client.ci.getStatus({ repo: 'o/r', ref: 'commit1' })).state).toBe('success');

    await client.ci.createStatus({
      repo: 'o/r',
      ref: 'commit1',
      state: 'failure',
      context: 'lint',
    });
    expect((await client.ci.getStatus({ repo: 'o/r', ref: 'commit1' })).state).toBe('failure');

    // Same context overwrites its previous status instead of stacking
    await client.ci.createStatus({
      repo: 'o/r',
      ref: 'commit1',
      state: 'success',
      context: 'lint',
    });
    const s3 = await client.ci.getStatus({ repo: 'o/r', ref: 'commit1' });
    expect(s3.totalCount).toBe(2);
    expect(s3.state).toBe('success');
  });
});

describe('GitHub CI gate merges legacy commit statuses with Actions check runs', () => {
  it('reports pending when legacy status is green but a check run is still in progress', async () => {
    const stub = createFetchStub((req) => {
      if (new URL(req.url).pathname.endsWith('/check-runs')) {
        return {
          json: {
            total_count: 2,
            check_runs: [
              { id: 11, name: 'build', status: 'completed', conclusion: 'success' },
              { id: 12, name: 'lint', status: 'in_progress', conclusion: null },
            ],
          },
        };
      }
      return {
        json: {
          state: 'success',
          total_count: 1,
          statuses: [{ id: 1, context: 'legacy', state: 'success' }],
        },
      };
    });
    const gh = createClient({ provider: github({ auth: { token: 't' }, fetch: stub.fetch }) });
    const sum = await gh.ci.getStatus({ repo: 'o/r', ref: 'main' });
    expect(sum.totalCount).toBe(3);
    expect(sum.state).toBe('pending');
    expect(isCiPassing(sum.state)).toBe(false);
    expect(sum.statuses.some((s) => s.kind === 'check_run' && s.context === 'build')).toBe(true);
  });

  it('returns success when all statuses and check runs succeed', async () => {
    const stub = createFetchStub((req) => {
      if (new URL(req.url).pathname.endsWith('/check-runs')) {
        return {
          json: {
            total_count: 1,
            check_runs: [{ id: 11, name: 'build', status: 'completed', conclusion: 'success' }],
          },
        };
      }
      return { json: { state: 'success', total_count: 0, statuses: [] } };
    });
    const gh = createClient({ provider: github({ auth: { token: 't' }, fetch: stub.fetch }) });
    const sum = await gh.ci.getStatus({ repo: 'o/r', ref: 'main' });
    expect(sum.state).toBe('success');
    expect(isCiPassing(sum.state)).toBe(true);
  });
});

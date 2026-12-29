import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createClient } from '../../src/client.ts';
import {
  parseWebhookEvent as parseGitHub,
  verifyWebhook as verifyGitHub,
} from '../../src/providers/github/webhooks.ts';
import {
  parseWebhookEvent as parseGitea,
  verifyWebhook as verifyGitea,
} from '../../src/providers/gitea/webhooks.ts';
import { github } from '../../src/github.ts';
import { gitea } from '../../src/gitea.ts';
import { gitlab } from '../../src/gitlab.ts';
import { bitbucket } from '../../src/bitbucket.ts';
import { azureDevOps } from '../../src/azure-devops.ts';
import { createInMemoryProvider } from '../../src/testing.ts';
import type { WebhookEventType } from '../../src/types.ts';
import { createFetchStub } from '../helpers/fetch-stub.ts';

function hmacHex(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

const GH_REPO_URL = 'https://github.com/octo-org/hello-world';

function ghIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 4801,
    number: 42,
    title: 'Webhook payload probe',
    body: 'Initial body',
    state: 'open',
    labels: [{ name: 'backend' }, { name: 'bug' }],
    html_url: `${GH_REPO_URL}/issues/42`,
    user: { login: 'alice' },
    ...overrides,
  };
}

function ghIssuesBody(
  action: string,
  issue: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return JSON.stringify({
    action,
    number: 42,
    issue: ghIssue(issue),
    repository: { full_name: 'octo-org/hello-world' },
    sender: { login: 'bob' },
    ...extra,
  });
}

function ghCommentBody(
  action: string,
  options: { issue?: Record<string, unknown>; comment?: Record<string, unknown> } = {},
) {
  return JSON.stringify({
    action,
    issue: ghIssue(options.issue ?? {}),
    comment: {
      id: 9001,
      body: 'First comment @alice',
      html_url: `${GH_REPO_URL}/issues/42#issuecomment-9001`,
      user: { login: 'alice' },
      ...options.comment,
    },
    repository: { full_name: 'octo-org/hello-world' },
    sender: { login: 'bob' },
  });
}

function gtIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: 48,
    number: 1,
    url: 'https://gitea.example.test/api/v1/repos/octo-org/hello-world/issues/1',
    html_url: 'https://gitea.example.test/octo-org/hello-world/issues/1',
    user: {
      id: 7,
      login: 'alice',
      username: 'alice',
      avatar_url: 'https://gitea.example.test/avatars/alice.png',
    },
    title: 'Webhook payload probe',
    body: 'Initial body',
    labels: [] as { id: number; name: string }[],
    state: 'open',
    pull_request: null,
    ...overrides,
  };
}

const GT_BACKEND_LABEL = { id: 18, name: 'backend', color: '123456' };

// Modeled on Gitea 29 webhook payloads: `label_updated` has no top-level label,
// `changes` appears on edited/assigned, and a deleted issue still reports state open.
function gtIssuesPayload(
  action: string,
  issueOverrides: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return {
    action,
    number: 1,
    issue: gtIssue(issueOverrides),
    repository: {
      id: 31,
      name: 'hello-world',
      full_name: 'octo-org/hello-world',
      owner: { login: 'octo-org' },
      html_url: 'https://gitea.example.test/octo-org/hello-world',
      ssh_url: 'ssh://git@gitea.example.test:2222/octo-org/hello-world.git',
    },
    sender: {
      id: 9,
      login: 'bob',
      username: 'bob',
      avatar_url: 'https://gitea.example.test/avatars/bob.png',
    },
    commit_id: '',
    ...extra,
  };
}

function gtCommentPayload(
  action: string,
  options: {
    isPull?: boolean;
    issue?: Record<string, unknown>;
    comment?: Record<string, unknown>;
  } = {},
) {
  const isPull = options.isPull ?? false;
  const payload: Record<string, unknown> = {
    action,
    issue: gtIssue(options.issue ?? {}),
    comment: {
      id: 149,
      html_url: isPull
        ? 'https://gitea.example.test/octo-org/hello-world/pulls/1#issuecomment-149'
        : 'https://gitea.example.test/octo-org/hello-world/issues/1#issuecomment-149',
      pull_request_url: isPull ? 'https://gitea.example.test/octo-org/hello-world/pulls/1' : '',
      issue_url: 'https://gitea.example.test/octo-org/hello-world/issues/1',
      user: { id: 7, login: 'alice', username: 'alice' },
      body: action === 'edited' ? 'Edited comment body' : 'First comment @alice',
      ...options.comment,
    },
    repository: {
      id: 31,
      name: 'hello-world',
      full_name: 'octo-org/hello-world',
      owner: { login: 'octo-org' },
    },
    sender: { id: 9, login: 'bob', username: 'bob' },
    is_pull: isPull,
  };
  if (action === 'edited') {
    payload.changes = {
      body: { from: 'First comment @alice' },
      added_labels: null,
      removed_labels: null,
    };
  }
  return payload;
}

describe('GitHub issues and issue_comment webhooks', () => {
  it('parses an opened issues delivery with object and string labels, sender, repo, and deliveryId', async () => {
    const body = ghIssuesBody('opened', {
      labels: [{ name: 'backend' }, 'good first issue', { name: '' }],
    });
    const ev = await parseGitHub({
      headers: {
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-del-issues-1',
        'x-github-hook-id': '555',
      },
      body,
    });

    expect(ev.type).toBe('issues');
    expect(ev.repo).toBe('octo-org/hello-world');
    expect(ev.action).toBe('opened');
    expect(ev.sender).toBe('bob');
    expect(ev.deliveryId).toBe('gh-del-issues-1');
    expect(ev.webhookId).toBe('555');
    expect(ev.issue).toEqual({
      number: 42,
      title: 'Webhook payload probe',
      body: 'Initial body',
      state: 'open',
      labels: ['backend', 'good first issue'],
      url: `${GH_REPO_URL}/issues/42`,
      author: 'alice',
    });
    expect(ev.comment).toBeUndefined();
    expect(ev.raw).toEqual(JSON.parse(body));
  });

  it.each([
    ['closed', 'closed'],
    ['labeled', 'open'],
    ['assigned', 'open'],
    ['unlabeled', 'open'],
    ['unassigned', 'open'],
  ] as const)(
    'preserves raw GitHub issues action %s and maps state',
    async (action, expectedState) => {
      const body = ghIssuesBody(action, {
        state: expectedState,
        body: null,
        labels: ['bug'],
      });
      const ev = await parseGitHub({ headers: { 'x-github-event': 'issues' }, body });

      expect(ev.type).toBe('issues');
      expect(ev.action).toBe(action);
      expect(ev.issue?.state).toBe(expectedState);
      expect(ev.issue?.labels).toEqual(['bug']);
      expect(ev.issue && 'body' in ev.issue).toBe(false);
    },
  );

  it('sets issue.isPullRequest only for PR-backed issues and omits missing optional fields', async () => {
    const prEv = await parseGitHub({
      headers: { 'x-github-event': 'issues' },
      body: ghIssuesBody('opened', { pull_request: { url: `${GH_REPO_URL}/pulls/42` } }),
    });
    expect(prEv.issue?.isPullRequest).toBe(true);

    const bare = await parseGitHub({
      headers: { 'x-github-event': 'issues' },
      body: JSON.stringify({
        action: 'edited',
        number: 9,
        issue: { number: 9, title: 'Bare', state: 'open' },
      }),
    });
    expect(bare.issue).toEqual({ number: 9, title: 'Bare', state: 'open', labels: [] });
    expect(bare.sender).toBeUndefined();
  });

  it.each(['created', 'edited', 'deleted'] as const)(
    'parses GitHub issue_comment action %s with string id and normalized comment fields',
    async (action) => {
      const body = ghCommentBody(action, { comment: { body: undefined } });
      const ev = await parseGitHub({
        headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-del-comment-1' },
        body,
      });

      expect(ev.type).toBe('issue_comment');
      expect(ev.action).toBe(action);
      expect(ev.repo).toBe('octo-org/hello-world');
      expect(ev.sender).toBe('bob');
      expect(ev.deliveryId).toBe('gh-del-comment-1');
      expect(ev.issue?.number).toBe(42);
      expect(ev.issue?.isPullRequest).toBeUndefined();
      expect(ev.comment).toEqual({
        id: '9001',
        body: '',
        author: 'alice',
        url: `${GH_REPO_URL}/issues/42#issuecomment-9001`,
      });
    },
  );

  it('defaults null issue_comment body to empty string and flags PR comments on both issue and comment', async () => {
    const body = ghCommentBody('created', {
      issue: { pull_request: { url: `${GH_REPO_URL}/pulls/42` } },
      comment: { body: null },
    });
    const ev = await parseGitHub({ headers: { 'x-github-event': 'issue_comment' }, body });

    expect(ev.comment?.isPullRequest).toBe(true);
    expect(ev.issue?.isPullRequest).toBe(true);
    expect(ev.comment?.body).toBe('');
  });

  it('verifies GitHub HMAC-SHA256 for both issues and issue_comment and rejects tampering', async () => {
    const secret = 'gh-whsec-issues';
    for (const [eventName, raw] of [
      ['issues', ghIssuesBody('opened')],
      ['issue_comment', ghCommentBody('created')],
    ] as const) {
      const digest = hmacHex(secret, raw);
      expect(digest).toMatch(/^[0-9a-f]{64}$/);

      const request = new Request('https://hook.example.test/github', {
        method: 'POST',
        headers: {
          'x-github-event': eventName,
          'x-hub-signature-256': `sha256=${digest}`,
        },
        body: raw,
      });
      expect(await verifyGitHub({ request, secret })).toBe(true);

      const tampered = raw.replace('Webhook payload probe', 'Tampered title');
      expect(
        await verifyGitHub({
          headers: { 'x-hub-signature-256': `sha256=${digest}` },
          body: tampered,
          secret,
        }),
      ).toBe(false);
      expect(
        await verifyGitHub({
          headers: { 'x-hub-signature-256': `sha256=${digest}` },
          body: raw,
          secret: 'wrong-secret',
        }),
      ).toBe(false);
    }
  });
});

describe('Gitea issues and issue_comment webhooks', () => {
  it.each([
    {
      action: 'opened',
      overrides: {},
      labels: [],
      state: 'open',
    },
    {
      action: 'edited',
      overrides: { title: 'Webhook payload probe edited' },
      extra: {
        changes: {
          title: { from: 'Webhook payload probe' },
          added_labels: null,
          removed_labels: null,
        },
      },
      labels: [],
      state: 'open',
    },
    {
      action: 'closed',
      overrides: { state: 'closed', body: 'Updated body text', labels: [GT_BACKEND_LABEL] },
      labels: ['backend'],
      state: 'closed',
    },
    {
      action: 'reopened',
      overrides: { state: 'open', labels: [GT_BACKEND_LABEL] },
      labels: ['backend'],
      state: 'open',
    },
    {
      action: 'assigned',
      overrides: { labels: [GT_BACKEND_LABEL] },
      extra: {
        changes: { added_labels: null, removed_labels: null, added_assignees: [{ login: 'bob' }] },
      },
      labels: ['backend'],
      state: 'open',
    },
    {
      action: 'label_updated',
      overrides: { labels: [GT_BACKEND_LABEL] },
      labels: ['backend'],
      state: 'open',
    },
    {
      action: 'deleted',
      overrides: { labels: [] },
      labels: [],
      state: 'open',
    },
  ])(
    'parses real-shape Gitea issues action $action reading labels from issue.labels',
    async ({ action, overrides, extra = {}, labels, state }) => {
      const payload = gtIssuesPayload(action, overrides, extra);
      expect(payload).not.toHaveProperty('label');
      const body = JSON.stringify(payload);
      const ev = await parseGitea({
        headers: { 'x-gitea-event': 'issues', 'x-gitea-delivery': `gt-del-${action}` },
        body,
      });

      expect(ev.type).toBe('issues');
      expect(ev.action).toBe(action);
      expect(ev.repo).toBe('octo-org/hello-world');
      expect(ev.sender).toBe('bob');
      expect(ev.deliveryId).toBe(`gt-del-${action}`);
      expect(ev.issue).toEqual({
        number: 1,
        title: (overrides.title as string | undefined) ?? 'Webhook payload probe',
        body: (overrides.body as string | undefined) ?? 'Initial body',
        state,
        labels,
        url: 'https://gitea.example.test/octo-org/hello-world/issues/1',
        author: 'alice',
      });
    },
  );

  it.each(['created', 'edited', 'deleted'] as const)(
    'parses real-shape Gitea issue_comment action %s (created, not create)',
    async (action) => {
      const payload = gtCommentPayload(action);
      const ev = await parseGitea({
        headers: { 'x-gitea-event': 'issue_comment', 'x-gitea-delivery': `gt-c-del-${action}` },
        body: JSON.stringify(payload),
      });

      expect(ev.type).toBe('issue_comment');
      expect(ev.action).toBe(action);
      expect(ev.repo).toBe('octo-org/hello-world');
      expect(ev.sender).toBe('bob');
      expect(ev.deliveryId).toBe(`gt-c-del-${action}`);
      expect(ev.comment?.id).toBe('149');
      expect(ev.comment?.body).toBe(
        action === 'edited' ? 'Edited comment body' : 'First comment @alice',
      );
      expect(ev.comment?.author).toBe('alice');
      expect(ev.comment?.url).toBe(
        'https://gitea.example.test/octo-org/hello-world/issues/1#issuecomment-149',
      );
      expect(ev.comment?.isPullRequest).toBeUndefined();
      expect(ev.issue?.isPullRequest).toBeUndefined();
    },
  );

  it('flags PR comments via is_pull or issue.pull_request and omits clean optional fields', async () => {
    const viaIsPull = await parseGitea({
      headers: { 'x-gitea-event': 'issue_comment' },
      body: JSON.stringify(gtCommentPayload('created', { isPull: true })),
    });
    expect(viaIsPull.comment?.isPullRequest).toBe(true);
    expect(viaIsPull.issue?.isPullRequest).toBe(true);
    expect(viaIsPull.comment?.url).toBe(
      'https://gitea.example.test/octo-org/hello-world/pulls/1#issuecomment-149',
    );

    const viaIssuePr = await parseGitea({
      headers: { 'x-gitea-event': 'issue_comment' },
      body: JSON.stringify(
        gtCommentPayload('created', {
          isPull: false,
          issue: { pull_request: { merged: false } },
        }),
      ),
    });
    expect(viaIssuePr.issue?.isPullRequest).toBe(true);
    expect(viaIssuePr.comment?.isPullRequest).toBe(true);

    const bare = await parseGitea({
      headers: { 'x-gitea-event': 'issues' },
      body: JSON.stringify({
        action: 'edited',
        issue: { number: 5, title: 'Bare', body: null, state: 'open' },
      }),
    });
    expect(bare.issue).toEqual({
      number: 5,
      title: 'Bare',
      state: 'open',
      labels: [],
    });
    expect(bare.sender).toBeUndefined();
  });

  it('verifies Gitea bare-hex HMAC-SHA256 for both issues and issue_comment and rejects tampering', async () => {
    const secret = 'gitea-whsec-issues';
    for (const [eventName, payload] of [
      ['issues', gtIssuesPayload('label_updated', { labels: [GT_BACKEND_LABEL] })],
      ['issue_comment', gtCommentPayload('created')],
    ] as const) {
      const raw = JSON.stringify(payload);
      const digest = hmacHex(secret, raw);

      const ok = await verifyGitea({
        request: new Request('https://hook.example.test/gitea', {
          method: 'POST',
          headers: { 'x-gitea-event': eventName, 'x-gitea-signature': digest },
          body: raw,
        }),
        secret,
      });
      expect(ok).toBe(true);

      const tampered = raw.replace('octo-org/hello-world', 'octo-org/other-repo');
      expect(
        await verifyGitea({
          headers: { 'x-gitea-signature': digest },
          body: tampered,
          secret,
        }),
      ).toBe(false);
      expect(
        await verifyGitea({
          headers: { 'x-gitea-signature': `sha256=${digest}` },
          body: raw,
          secret,
        }),
      ).toBe(false);
    }
  });
});

describe('edge cases and ping handling', () => {
  it('keeps ping handling intact on GitHub and Gitea', async () => {
    const ghPing = await parseGitHub({
      headers: { 'x-github-event': 'ping' },
      body: JSON.stringify({ zen: 'Design for failure.' }),
    });
    const gtPing = await parseGitea({
      headers: { 'x-gitea-event': 'ping' },
      body: JSON.stringify({ zen: 'Keep it simple.' }),
    });
    expect(ghPing.type).toBe('ping');
    expect(gtPing.type).toBe('ping');
  });

  it('matches pull_request behavior when issue or comment is absent (omits field, keeps action)', async () => {
    const missingIssue = await parseGitHub({
      headers: { 'x-github-event': 'issues' },
      body: JSON.stringify({ action: 'closed', repository: { full_name: 'o/r' } }),
    });
    expect(missingIssue.type).toBe('issues');
    expect(missingIssue.action).toBe('closed');
    expect(missingIssue.issue).toBeUndefined();

    const missingComment = await parseGitea({
      headers: { 'x-gitea-event': 'issue_comment' },
      body: JSON.stringify({ action: 'created', issue: { number: 3, title: 'T' } }),
    });
    expect(missingComment.type).toBe('issue_comment');
    expect(missingComment.action).toBe('created');
    expect(missingComment.issue?.number).toBe(3);
    expect(missingComment.comment).toBeUndefined();
  });
});

describe('webhooks.create / update / list event mapping round-trip', () => {
  const hookEvents: WebhookEventType[] = ['issues', 'issue_comment'];
  const nativeHook = (events: string[], id = 1) => ({
    id,
    active: true,
    events,
    config: { url: 'https://cb.example.test/hook', content_type: 'json', insecure_ssl: '0' },
  });

  it('maps GitHub issues and issue_comment 1:1 without crossing pull_request', async () => {
    const ghStub = createFetchStub((req) => {
      if (req.method === 'GET') {
        return { status: 200, json: [nativeHook(['issues', 'issue_comment', 'pull_request'])] };
      }
      const sent = JSON.parse(req.body ?? '{}') as { events?: string[] };
      return {
        status: req.method === 'POST' ? 201 : 200,
        json: nativeHook(sent.events ?? ['issues'], 7),
      };
    });
    const client = createClient({
      provider: github({ auth: { token: 't' }, fetch: ghStub.fetch }),
    });
    expect(client.capabilities.webhookEvents).toEqual(
      expect.arrayContaining(['issues', 'issue_comment', 'pull_request']),
    );

    const created = await client.webhooks.create({
      repo: 'octo-org/hello-world',
      url: 'https://cb.example.test/hook',
      events: hookEvents,
    });
    expect(JSON.parse(ghStub.requests[0]!.body!).events).toEqual(['issues', 'issue_comment']);
    expect(created.events).toEqual(['issues', 'issue_comment']);

    const combined = await client.webhooks.create({
      repo: 'octo-org/hello-world',
      url: 'https://cb.example.test/hook',
      events: ['issues', 'pull_request'],
    });
    expect(JSON.parse(ghStub.requests[1]!.body!).events).toEqual(['issues', 'pull_request']);
    expect(combined.events).toEqual(['issues', 'pull_request']);

    const updated = await client.webhooks.update({
      repo: 'octo-org/hello-world',
      id: '7',
      events: ['issue_comment'],
    });
    expect(ghStub.requests[2]!.method).toBe('PATCH');
    expect(JSON.parse(ghStub.requests[2]!.body!).events).toEqual(['issue_comment']);
    expect(updated.events).toEqual(['issue_comment']);

    const listed = await client.webhooks.list({ repo: 'octo-org/hello-world' });
    expect(listed.data[0]!.events).toEqual(['issues', 'issue_comment', 'pull_request']);
  });

  it('maps Gitea issues and issue_comment 1:1 on create, update, and list', async () => {
    const gtStub = createFetchStub((req) => {
      if (req.method === 'GET') {
        return { status: 200, json: [nativeHook(['issues', 'issue_comment', 'pull_request'])] };
      }
      const sent = JSON.parse(req.body ?? '{}') as { events?: string[] };
      return {
        status: req.method === 'POST' ? 201 : 200,
        json: nativeHook(sent.events ?? ['issues'], 12),
      };
    });
    const client = createClient({ provider: gitea({ auth: { token: 't' }, fetch: gtStub.fetch }) });
    expect(client.capabilities.webhookEvents).toEqual(
      expect.arrayContaining(['issues', 'issue_comment', 'pull_request']),
    );

    const created = await client.webhooks.create({
      repo: 'octo-org/hello-world',
      url: 'https://cb.example.test/hook',
      events: hookEvents,
    });
    const createBody = JSON.parse(gtStub.requests[0]!.body!);
    expect(createBody.events).toEqual(['issues', 'issue_comment']);
    expect(created.events).toEqual(['issues', 'issue_comment']);

    await client.webhooks.create({
      repo: 'octo-org/hello-world',
      url: 'https://cb.example.test/hook',
      events: ['issue_comment', 'pull_request'],
    });
    expect(JSON.parse(gtStub.requests[1]!.body!).events).toEqual(['issue_comment', 'pull_request']);

    const updated = await client.webhooks.update({
      repo: 'octo-org/hello-world',
      id: '12',
      events: ['issues', 'issue_comment', 'push'],
    });
    expect(gtStub.requests[2]!.method).toBe('PATCH');
    expect(JSON.parse(gtStub.requests[2]!.body!).events).toEqual([
      'issues',
      'issue_comment',
      'push',
    ]);
    expect(updated.events).toEqual(['issues', 'issue_comment', 'push']);

    const listed = await client.webhooks.list({ repo: 'octo-org/hello-world' });
    expect(listed.data[0]!.events).toEqual(['issues', 'issue_comment', 'pull_request']);
  });

  it('round-trips issues and issue_comment on the in-memory testing provider', async () => {
    const client = createClient({
      provider: createInMemoryProvider({
        repositories: { 'octo-org/hello-world': { name: 'hello-world', namespace: 'octo-org' } },
      }),
    });
    expect(client.capabilities.webhookEvents).toEqual(
      expect.arrayContaining(['issues', 'issue_comment']),
    );

    const hook = await client.webhooks.create({
      repo: 'octo-org/hello-world',
      url: 'https://cb.example.test/hook',
      events: hookEvents,
    });
    expect(hook.events).toEqual(['issues', 'issue_comment']);

    const { data: listed } = await client.webhooks.list({ repo: 'octo-org/hello-world' });
    expect(listed[0]!.events).toEqual(['issues', 'issue_comment']);

    const updated = await client.webhooks.update({
      repo: 'octo-org/hello-world',
      id: hook.id,
      events: ['issue_comment', 'issues', 'pull_request'],
    });
    expect(updated.events).toEqual(['issue_comment', 'issues', 'pull_request']);
  });

  it('leaves non-supporting providers unchanged and rejects the new events via client gating', async () => {
    const stub = createFetchStub(() => ({ status: 200, json: {} }));
    const gl = createClient({ provider: gitlab({ auth: { token: 't' }, fetch: stub.fetch }) });
    const bb = createClient({
      provider: bitbucket({ auth: { accessToken: 't' }, fetch: stub.fetch }),
    });
    const az = createClient({
      provider: azureDevOps({ organization: 'octo-org', auth: { pat: 't' }, fetch: stub.fetch }),
    });

    for (const client of [gl, bb, az]) {
      expect(client.capabilities.webhookEvents).not.toContain('issues');
      expect(client.capabilities.webhookEvents).not.toContain('issue_comment');
      await expect(
        client.webhooks.create({
          repo: 'octo-org/hello-world',
          url: 'https://cb.example.test/hook',
          events: ['issues'],
        }),
      ).rejects.toMatchObject({ code: 'unsupported' });
      await expect(
        client.webhooks.update({
          repo: 'octo-org/hello-world',
          id: '1',
          events: ['issue_comment'],
        }),
      ).rejects.toMatchObject({ code: 'unsupported' });
    }
    expect(stub.requests).toHaveLength(0);
  });
});

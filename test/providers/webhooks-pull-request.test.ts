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
import { hmacSha256Hex } from '../../src/webhooks/verify.ts';
import { github } from '../../src/github.ts';
import { gitea } from '../../src/gitea.ts';
import { gitlab } from '../../src/gitlab.ts';
import { createFetchStub } from '../helpers/fetch-stub.ts';

describe('pull_request webhook parsing and verification', () => {
  const prBody = JSON.stringify({
    action: 'synchronize',
    number: 12,
    repository: { full_name: 'o/r' },
    pull_request: {
      number: 12,
      title: 'Feature work',
      state: 'open',
      draft: false,
      merged: false,
      html_url: 'https://github.com/o/r/pull/12',
      head: { ref: 'feat-branch', sha: 'abc123def' },
      base: { ref: 'main' },
    },
  });

  it('parses and HMAC-verifies GitHub pull_request webhooks', async () => {
    const secret = 'whsec-test';
    const sig = `sha256=${await hmacSha256Hex(secret, prBody)}`;
    const ok = await verifyGitHub({
      request: new Request('https://hook.local', {
        method: 'POST',
        headers: { 'x-hub-signature-256': sig },
        body: prBody,
      }),
      secret,
    });
    const bad = await verifyGitHub({
      request: new Request('https://hook.local', {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=bad' },
        body: prBody,
      }),
      secret,
    });
    expect(ok).toBe(true);
    expect(bad).toBe(false);

    const ev = await parseGitHub({
      headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'del-1' },
      body: prBody,
    });
    expect(ev.type).toBe('pull_request');
    expect(ev.action).toBe('synchronize');
    expect(ev.deliveryId).toBe('del-1');
    expect(ev.pullRequest).toMatchObject({
      number: 12,
      title: 'Feature work',
      state: 'open',
      draft: false,
      headBranch: 'feat-branch',
      headSha: 'abc123def',
      baseBranch: 'main',
    });
  });

  it('parses and bare-hex HMAC-verifies Gitea pull_request webhooks including WIP title draft and ping', async () => {
    const giteaBody = JSON.stringify({
      action: 'opened',
      number: 7,
      repository: { full_name: 'org/g' },
      pull_request: {
        number: 7,
        title: 'WIP: Draft feature',
        state: 'open',
        head: { ref: 'd', sha: 'h1' },
        base: { ref: 'main' },
      },
    });
    const secret = 'gitea-secret';
    const hexSig = await hmacSha256Hex(secret, giteaBody);
    expect(
      await verifyGitea({
        request: new Request('https://hook.local', {
          method: 'POST',
          headers: { 'x-gitea-signature': hexSig },
          body: giteaBody,
        }),
        secret,
      }),
    ).toBe(true);
    expect(
      await verifyGitea({
        request: new Request('https://hook.local', {
          method: 'POST',
          headers: { 'x-gitea-signature': 'wrong' },
          body: giteaBody,
        }),
        secret,
      }),
    ).toBe(false);

    const ev = await parseGitea({ headers: { 'x-gitea-event': 'pull_request' }, body: giteaBody });
    expect(ev.type).toBe('pull_request');
    expect(ev.pullRequest).toMatchObject({ number: 7, title: 'Draft feature', draft: true });

    const ping = await parseGitea({
      headers: { 'x-gitea-event': 'ping' },
      body: JSON.stringify({ zen: 'hello' }),
    });
    expect(ping.type).toBe('ping');
  });

  it('registers pull_request webhook event on github and gitea via client.webhooks, rejects on gitlab', async () => {
    const ghStub = createFetchStub(() => ({
      status: 201,
      json: {
        id: 1,
        active: true,
        events: ['pull_request'],
        config: { url: 'https://cb.example/hook' },
      },
    }));
    const ghClient = createClient({
      provider: github({ auth: { token: 't' }, fetch: ghStub.fetch }),
    });
    expect(ghClient.capabilities.webhookEvents).toContain('pull_request');
    const hook = await ghClient.webhooks.create({
      repo: 'o/r',
      url: 'https://cb.example/hook',
      events: ['pull_request'],
    });
    expect(JSON.parse(ghStub.requests[0]!.body!).events).toEqual(['pull_request']);
    expect(hook.events).toEqual(['pull_request']);

    const gStub = createFetchStub(() => ({
      status: 201,
      json: {
        id: 2,
        active: true,
        events: ['pull_request'],
        config: { url: 'https://cb.example/hook', content_type: 'json' },
      },
    }));
    const gClient = createClient({ provider: gitea({ auth: { token: 't' }, fetch: gStub.fetch }) });
    const gHook = await gClient.webhooks.create({
      repo: 'o/r',
      url: 'https://cb.example/hook',
      events: ['pull_request'],
    });
    expect(gHook.events).toEqual(['pull_request']);

    const glClient = createClient({
      provider: gitlab({ auth: { token: 't' }, fetch: gStub.fetch }),
    });
    expect(glClient.capabilities.webhookEvents).not.toContain('pull_request');
    await expect(
      glClient.webhooks.create({
        repo: 'o/r',
        url: 'https://cb.example/hook',
        events: ['pull_request'],
      }),
    ).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

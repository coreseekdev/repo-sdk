import type { IncomingWebhookRequest, ParsedWebhookEvent } from '../../types.ts';
import {
  headShaOrUndefined,
  parseIssueWebhookFields,
  parsePullRequestWebhookFields,
  type IssueCommentLikePayload,
} from '../../webhooks/parse.ts';
import {
  toIncomingWebhook,
  verifyHmacSignature,
  type VerifyWebhookParams,
} from '../../webhooks/verify.ts';

export type { VerifyWebhookParams } from '../../webhooks/verify.ts';

interface GitHubWebhookPayload extends IssueCommentLikePayload {
  ref?: string;
  ref_type?: string;
  after?: string;
  repository?: { full_name?: string };
  action?: string;
  number?: number;
  pull_request?: {
    number?: number;
    title?: string;
    state?: string;
    draft?: boolean;
    merged?: boolean;
    merged_at?: string | null;
    html_url?: string;
    head?: { ref?: string; sha?: string };
    base?: { ref?: string };
  };
  commits?: { id?: string; message?: string }[];
}

export function verifyWebhook(params: VerifyWebhookParams): Promise<boolean> {
  return verifyHmacSignature(params, { header: 'x-hub-signature-256' });
}

export async function parseWebhookEvent(
  input: Request | IncomingWebhookRequest,
): Promise<ParsedWebhookEvent> {
  const incoming = await toIncomingWebhook(input);
  const eventName = incoming.headers['x-github-event'];
  const payload = (incoming.body ? JSON.parse(incoming.body) : {}) as GitHubWebhookPayload;

  let type: ParsedWebhookEvent['type'] = 'unknown';
  let ref = payload.ref;

  if (eventName === 'push') {
    type = payload.ref?.startsWith('refs/tags/') ? 'tag_push' : 'push';
  } else if (eventName === 'create' || eventName === 'delete') {
    if (payload.ref_type === 'tag') {
      type = 'tag_push';
      ref = `refs/tags/${payload.ref}`;
    }
  } else if (eventName === 'release') {
    type = 'release';
  } else if (eventName === 'pull_request') {
    type = 'pull_request';
  } else if (eventName === 'issues') {
    type = 'issues';
  } else if (eventName === 'issue_comment') {
    type = 'issue_comment';
  } else if (eventName === 'ping') {
    type = 'ping';
  }

  const commits = Array.isArray(payload.commits)
    ? payload.commits.map((commit) => ({ sha: commit.id ?? '', message: commit.message }))
    : undefined;

  return {
    type,
    repo: payload.repository?.full_name,
    ref,
    commits,
    headCommitSha: headShaOrUndefined(payload.after),
    ...(type === 'pull_request' ? parsePullRequestWebhookFields(payload) : {}),
    ...(type === 'issues' || type === 'issue_comment' ? parseIssueWebhookFields(payload) : {}),
    deliveryId: incoming.headers['x-github-delivery'],
    webhookId: incoming.headers['x-github-hook-id'],
    raw: payload,
  };
}

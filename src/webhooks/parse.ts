/**
 * A push that deletes its ref reports an all-zero object id; normalize that to
 * undefined so `headCommitSha` is only set when the ref still points at a commit.
 */
export function headShaOrUndefined(sha: string | undefined): string | undefined {
  if (!sha || /^0+$/.test(sha)) return undefined;
  return sha;
}

export interface PullRequestLikePayload {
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
}

/** Normalizes GitHub and Gitea `pull_request` webhook payloads into ParsedWebhookEvent PR fields. */
export function parsePullRequestWebhookFields(payload: PullRequestLikePayload): {
  action?: string;
  pullRequest?: NonNullable<import('../types.ts').ParsedWebhookEvent['pullRequest']>;
} {
  const pr = payload.pull_request;
  if (!pr) {
    return typeof payload.action === 'string' ? { action: payload.action } : {};
  }
  const state = pr.state === 'closed' ? 'closed' : 'open';
  const draft = pr.draft === true || /^WIP:\s*/i.test(pr.title ?? '');
  return {
    ...(typeof payload.action === 'string' ? { action: payload.action } : {}),
    pullRequest: {
      number: pr.number ?? payload.number ?? 0,
      title: draft ? (pr.title ?? '').replace(/^WIP:\s*/i, '') : (pr.title ?? ''),
      state,
      draft,
      merged: pr.merged === true || !!pr.merged_at,
      headBranch: pr.head?.ref ?? '',
      headSha: pr.head?.sha ?? '',
      baseBranch: pr.base?.ref ?? '',
      ...(pr.html_url ? { url: pr.html_url } : {}),
    },
  };
}

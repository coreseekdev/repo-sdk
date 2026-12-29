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

interface IssueLikeShape {
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  labels?: Array<string | { name?: string | null }> | null;
  html_url?: string;
  user?: { login?: string; username?: string } | null;
  pull_request?: unknown;
}

interface CommentLikeShape {
  id?: number | string;
  body?: string | null;
  html_url?: string;
  user?: { login?: string; username?: string } | null;
}

export interface IssueCommentLikePayload {
  action?: string;
  number?: number;
  issue?: IssueLikeShape | null;
  comment?: CommentLikeShape | null;
  sender?: { login?: string; username?: string } | null;
  is_pull?: boolean;
}

type NormalizedWebhookIssue = NonNullable<import('../types.ts').ParsedWebhookEvent['issue']>;
type NormalizedWebhookComment = NonNullable<import('../types.ts').ParsedWebhookEvent['comment']>;

/** Normalizes GitHub and Gitea `issues` and `issue_comment` payloads (raw action preserved). */
export function parseIssueWebhookFields(payload: IssueCommentLikePayload): {
  action?: string;
  sender?: string;
  issue?: NormalizedWebhookIssue;
  comment?: NormalizedWebhookComment;
} {
  const senderLogin = payload.sender?.login ?? payload.sender?.username;
  const issueRaw = payload.issue;
  const commentRaw = payload.comment;
  const isPullRequest =
    payload.is_pull === true || (issueRaw != null && issueRaw.pull_request != null);
  const authorOf = (user?: { login?: string; username?: string } | null): string | undefined =>
    user?.login ?? user?.username;
  const issueAuthor = authorOf(issueRaw?.user);
  const commentAuthor = authorOf(commentRaw?.user);

  const issue: NormalizedWebhookIssue | undefined = issueRaw
    ? {
        number: issueRaw.number ?? payload.number ?? 0,
        title: issueRaw.title ?? '',
        ...(typeof issueRaw.body === 'string' ? { body: issueRaw.body } : {}),
        state: issueRaw.state === 'closed' ? 'closed' : 'open',
        labels: Array.isArray(issueRaw.labels)
          ? issueRaw.labels
              .map((label) => (typeof label === 'string' ? label : String(label?.name ?? '')))
              .filter(Boolean)
          : [],
        ...(issueRaw.html_url ? { url: issueRaw.html_url } : {}),
        ...(issueAuthor ? { author: issueAuthor } : {}),
        ...(isPullRequest ? { isPullRequest: true } : {}),
      }
    : undefined;

  const comment: NormalizedWebhookComment | undefined = commentRaw
    ? {
        id: String(commentRaw.id),
        body: commentRaw.body != null ? String(commentRaw.body) : '',
        ...(commentAuthor ? { author: commentAuthor } : {}),
        ...(commentRaw.html_url ? { url: commentRaw.html_url } : {}),
        ...(isPullRequest ? { isPullRequest: true } : {}),
      }
    : undefined;

  return {
    ...(typeof payload.action === 'string' ? { action: payload.action } : {}),
    ...(senderLogin ? { sender: senderLogin } : {}),
    ...(issue ? { issue } : {}),
    ...(comment ? { comment } : {}),
  };
}

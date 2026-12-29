export type ProviderName =
  'github' | 'gitlab' | 'bitbucket' | 'azure-devops' | 'gitea' | 'git-http';

export type WebhookEventType =
  'push' | 'tag_push' | 'release' | 'pull_request' | 'issues' | 'issue_comment';

export type ArchiveFormat = 'zip' | 'tar.gz';

export type NamespaceKind = 'user' | 'organization' | 'group' | 'workspace' | 'project';

export type WebhookVerificationMethod = 'hmac-sha256' | 'shared-token' | 'basic-auth' | 'none';

/**
 * Mints a bearer token for each request. `forceRefresh` is true only on the
 * single retry after a 401 — bypass any cache and mint a fresh token then.
 */
export type TokenProvider = (context: { forceRefresh: boolean }) => Promise<string>;

/** How a provider sends its requests. */
export interface TransportOptions {
  fetch?: typeof fetch;
  /** Sent as the `User-Agent` header of every request. Defaults to `repo-sdk`. */
  userAgent?: string;
}

export interface Page<T> {
  data: T[];
  cursor?: string;
}

export interface Namespace {
  id: string;
  slug: string;
  name: string;
  kind: NamespaceKind;
  parent?: string;
  avatarUrl?: string;
  raw: unknown;
}

export interface Repository {
  id: string;
  name: string;
  path: string;
  namespace: string;
  defaultBranch?: string;
  private: boolean;
  archived?: boolean;
  urls: {
    /** Always present; constructed from the provider's base URL when the API omits it. */
    web: string;
    cloneHttp?: string;
    cloneSsh?: string;
  };
  raw: unknown;
}

export interface CloneUrl {
  /** Always carries the resolved credential embedded in the URL. */
  url: string;
  expiresAt?: Date;
}

/**
 * Clone credentials kept separate from the URL, for handing to a git credential
 * helper instead of persisting a tokenized remote in `.git/config`. Both
 * components are raw, never percent-encoded.
 */
export interface CloneCredentials {
  expiresAt?: Date;
  /** The secret, or `null` when the provider carries the token in `username` (Gitea) or access is anonymous. */
  password: string | null;
  /** Clone URL without any embedded credential. */
  url: string;
  /** The static username the provider expects, the token itself for Gitea, or `null` for anonymous access. */
  username: string | null;
}

/** The account behind the configured credentials (see the `userProfile` capability). */
export interface AuthenticatedUser {
  id: string;
  username: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  raw: unknown;
}

/** Provider account resolved for a commit actor, when the provider can match one. */
export interface UserRef {
  id: string;
  username: string;
  avatarUrl?: string;
}

export interface GitActor {
  name: string;
  email?: string;
  date: Date;
  /** Set when the provider resolves this actor to an account (see `commitUserRef` capability). */
  user?: UserRef;
}

export interface Commit {
  sha: string;
  message: string;
  author: GitActor;
  committer?: GitActor;
  parents: string[];
  url?: string;
  raw: unknown;
}

export interface Tag {
  name: string;
  sha: string;
  message?: string;
  date?: Date;
  isAnnotated?: boolean;
  raw: unknown;
}

export interface Branch {
  name: string;
  sha: string;
  raw: unknown;
}

export type RefType = 'branch' | 'tag' | 'commit';

export interface RefMatch {
  type: RefType;
  name: string;
  /** Fully-qualified form — `refs/heads/<name>` for branches, `refs/tags/<name>` for tags, the SHA itself for commits. Any `ref` value round-trips through `refs.resolve`. */
  ref: string;
  /** SHA the ref points to. In `refs.search` results on GitHub and Gitea, annotated tags carry the tag object SHA rather than the commit; `refs.resolve` and `tags.get` always return the peeled commit SHA. */
  sha: string;
  raw: unknown;
}

/** `RefMatch` as produced by provider adapters, before the client derives the fully-qualified `ref`. */
export type ProviderRefMatch = Omit<RefMatch, 'ref'>;

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEventType[];
  active: boolean;
  raw: unknown;
}

export interface Archive {
  stream: ReadableStream<Uint8Array>;
  contentType?: string;
  filename?: string;
}

export interface ParsedWebhookEvent {
  type: WebhookEventType | 'ping' | 'unknown';
  repo?: string;
  ref?: string;
  commits?: { sha: string; message?: string }[];
  /** SHA the ref points to after the push; undefined when the push deleted the ref. */
  headCommitSha?: string;
  /** Action name for action-based deliveries (pull_request, issues, issue_comment). Raw provider string: GitHub label changes use `labeled`/`unlabeled` while Gitea uses `label_updated`. */
  action?: string;
  /** Pull request summary on `type: 'pull_request'` deliveries. */
  pullRequest?: {
    number: number;
    title: string;
    state: PullState;
    draft: boolean;
    merged: boolean;
    headBranch: string;
    headSha: string;
    baseBranch: string;
    url?: string;
  };
  /** Issue summary on `issues` and `issue_comment` deliveries. `isPullRequest` is set only for PR-backed issues/comments. */
  issue?: {
    number: number;
    title: string;
    body?: string;
    state: IssueState;
    labels: string[];
    url?: string;
    author?: string;
    isPullRequest?: boolean;
  };
  /** Comment summary on `issue_comment` deliveries. `id` is stringified from the provider's numeric id. */
  comment?: {
    id: string;
    body: string;
    author?: string;
    url?: string;
    isPullRequest?: boolean;
  };
  /** Login of the actor (`sender.login`) that triggered the webhook. */
  sender?: string;
  deliveryId?: string;
  /** Provider-assigned identifier of the webhook registration that produced this delivery. */
  webhookId?: string;
  raw: unknown;
}

export interface IncomingWebhookRequest {
  headers: Record<string, string>;
  body: string;
}

interface BaseParams {
  signal?: AbortSignal;
}

export interface GetAuthenticatedUserParams extends BaseParams {
  /**
   * Also resolve the primary verified email when the profile endpoint omits it
   * (GitHub private emails, Bitbucket) — at most one extra request. A missing
   * email scope leaves `email` unset instead of throwing. No-op on providers
   * whose profile call already carries the email.
   */
  includeEmail?: boolean;
}

export interface ListNamespacesParams extends BaseParams {
  cursor?: string;
  limit?: number;
}

export interface ListRepositoriesParams extends BaseParams {
  namespace?: string;
  owned?: boolean;
  query?: string;
  cursor?: string;
  limit?: number;
}

export interface GetRepositoryParams extends BaseParams {
  repo: string;
}

export interface ListCommitsParams extends BaseParams {
  repo: string;
  ref?: string;
  since?: Date;
  until?: Date;
  path?: string;
  author?: string;
  cursor?: string;
  limit?: number;
}

export interface GetCommitParams extends BaseParams {
  repo: string;
  ref: string;
}

export interface ListTagsParams extends BaseParams {
  repo: string;
  cursor?: string;
  limit?: number;
}

export interface ListBranchesParams extends BaseParams {
  repo: string;
  cursor?: string;
  limit?: number;
}

export interface GetBranchParams extends BaseParams {
  repo: string;
  name: string;
}

export interface GetTagParams extends BaseParams {
  repo: string;
  name: string;
}

export interface ResolveRefParams extends BaseParams {
  repo: string;
  /** A branch or tag name, a fully-qualified ref (`refs/heads/…`, `refs/tags/…`), a 4–40 hex commit SHA, or `HEAD`. */
  ref: string;
  /** Restrict resolution to one ref type; when omitted, a full 40-hex `ref` is tried as a commit first, then branches and tags (tag wins on collision), then abbreviated commit SHAs. A fully-qualified `ref` implies its type; passing a contradicting `type` throws a validation error. */
  type?: RefType;
}

export interface SearchRefsParams extends BaseParams {
  repo: string;
  /** Prefix to match ref names against; an empty string lists the first refs unfiltered. */
  query: string;
  types?: RefType[];
  limit?: number;
}

export interface ProviderSearchRefsParams extends BaseParams {
  repo: string;
  query: string;
  types: Exclude<RefType, 'commit'>[];
  limit: number;
}

export interface DownloadArchiveParams extends BaseParams {
  repo: string;
  ref: string;
  format?: ArchiveFormat;
}

export interface GetCloneCredentialsParams extends BaseParams {
  repo: string;
}

export interface GetCloneUrlParams extends BaseParams {
  repo: string;
}

export interface CreateWebhookParams extends BaseParams {
  repo: string;
  url: string;
  events: WebhookEventType[];
  secret?: string;
  active?: boolean;
}

export interface ListWebhooksParams extends BaseParams {
  repo: string;
  cursor?: string;
  limit?: number;
}

export interface GetWebhookParams extends BaseParams {
  repo: string;
  id: string;
}

export interface UpdateWebhookParams extends BaseParams {
  repo: string;
  id: string;
  url?: string;
  events?: WebhookEventType[];
  secret?: string;
  active?: boolean;
}

export interface DeleteWebhookParams extends BaseParams {
  repo: string;
  id: string;
}

export interface RepoCapabilities {
  /** Whether the authenticated user profile can be resolved (`users.me`); false e.g. for GitHub App installation tokens. */
  userProfile: boolean;
  tagDates: boolean;
  repoSearch: boolean;
  ownedRepoFilter: boolean;
  commitUserRef: boolean;
  refSearch: boolean;
  webhookEvents: WebhookEventType[];
  webhookVerification: WebhookVerificationMethod;
  archiveFormats: ArchiveFormat[];
  /** Whether the provider supports commit status CI checks (client.ci). */
  ci: boolean;
  /** Whether the provider supports issues read/write (client.issues). */
  issues: boolean;
  /** Whether the provider supports project boards (client.projects). */
  projects: boolean;
  /** Whether the provider supports pull requests (client.pulls). */
  pulls: boolean;
  /** Whether the provider exposes native issue blocking dependencies. */
  issueDependencies: boolean;
}

export interface RepoProvider {
  name: ProviderName;
  capabilities: RepoCapabilities;
  getAuthenticatedUser(params: GetAuthenticatedUserParams): Promise<AuthenticatedUser>;
  listNamespaces(params: ListNamespacesParams): Promise<Page<Namespace>>;
  listRepositories(params: ListRepositoriesParams): Promise<Page<Repository>>;
  getRepository(params: GetRepositoryParams): Promise<Repository>;
  listCommits(params: ListCommitsParams): Promise<Page<Commit>>;
  getCommit(params: GetCommitParams): Promise<Commit>;
  listTags(params: ListTagsParams): Promise<Page<Tag>>;
  listBranches(params: ListBranchesParams): Promise<Page<Branch>>;
  /** Exact-match a branch by name; throws `not_found` on a miss. */
  getBranch(params: GetBranchParams): Promise<Branch>;
  /** Exact-match a tag by name, peeled to the commit SHA for annotated tags; throws `not_found` on a miss. */
  getTag(params: GetTagParams): Promise<Tag>;
  /** Prefix-match refs of the requested types, branches before tags, at most `limit` results. */
  searchRefs(params: ProviderSearchRefsParams): Promise<ProviderRefMatch[]>;
  downloadArchive(params: DownloadArchiveParams): Promise<Archive>;
  getCloneCredentials(params: GetCloneCredentialsParams): Promise<CloneCredentials>;
  /** The same credentials embedded in the URL; derived from `getCloneCredentials`. */
  getCloneUrl(params: GetCloneUrlParams): Promise<CloneUrl>;
  createWebhook(params: CreateWebhookParams): Promise<Webhook>;
  listWebhooks(params: ListWebhooksParams): Promise<Page<Webhook>>;
  getWebhook(params: GetWebhookParams): Promise<Webhook>;
  updateWebhook(params: UpdateWebhookParams): Promise<Webhook>;
  deleteWebhook(params: DeleteWebhookParams): Promise<void>;
  listIssues?(params: ListIssuesParams): Promise<Page<Issue>>;
  getIssue?(params: GetIssueParams): Promise<Issue>;
  createIssue?(params: CreateIssueParams): Promise<Issue>;
  updateIssue?(params: UpdateIssueParams): Promise<Issue>;
  setIssueLabels?(params: SetIssueLabelsParams): Promise<Issue>;
  listIssueComments?(params: ListIssueCommentsParams): Promise<Page<IssueComment>>;
  createIssueComment?(params: CreateIssueCommentParams): Promise<IssueComment>;
  listIssueDependencies?(params: IssueDependenciesParams): Promise<Issue[]>;
  addIssueDependency?(params: MutateIssueDependencyParams): Promise<void>;
  removeIssueDependency?(params: MutateIssueDependencyParams): Promise<void>;
  listProjects?(params: ListProjectsParams): Promise<Page<Project>>;
  getProject?(params: ProjectTargetParams): Promise<Project>;
  createProject?(params: CreateProjectParams): Promise<Project>;
  listProjectColumns?(params: ProjectTargetParams): Promise<ProjectColumn[]>;
  listProjectItems?(params: ListProjectItemsParams): Promise<ProjectItem[]>;
  moveProjectItem?(params: MoveProjectItemParams): Promise<void>;
  listPulls?(params: ListPullsParams): Promise<Page<PullRequest>>;
  getPull?(params: GetPullParams): Promise<PullRequest>;
  getPullByBranches?(params: GetPullByBranchesParams): Promise<PullRequest[]>;
  createPull?(params: CreatePullParams): Promise<PullRequest>;
  updatePull?(params: UpdatePullParams): Promise<PullRequest>;
  mergePull?(params: MergePullParams): Promise<MergePullResult>;
  updatePullBranch?(params: PullTargetParams): Promise<PullRequest>;
  listPullCommits?(params: PullTargetParams): Promise<Page<Commit>>;
  listPullFiles?(params: PullTargetParams): Promise<Page<PullFile>>;
  getPullDiff?(params: GetPullDiffParams): Promise<string>;
  listPullReviews?(params: PullTargetParams): Promise<Page<PullReview>>;
  createPullReview?(params: CreatePullReviewParams): Promise<PullReview>;
  requestPullReviewers?(params: RequestReviewersParams): Promise<PullRequest>;
  getCombinedCiStatus?(params: GetCiStatusParams): Promise<CiStatusSummary>;
  listCiStatuses?(params: ListCiStatusParams): Promise<Page<CiStatus>>;
  createCiStatus?(params: CreateCiStatusParams): Promise<CiStatus>;
  listCiRuns?(params: ListCiRunsParams): Promise<CiRun[]>;
}

export type IssueState = 'open' | 'closed';

export interface Issue {
  /** Global provider issue ID as a string. */
  id: string;
  /** Repository-local issue number (index). */
  number: number;
  /** GraphQL node ID where the provider exposes one (e.g. GitHub). */
  nodeId?: string;
  /** Full repository path such as `owner/repo`. */
  repo: string;
  title: string;
  body: string;
  state: IssueState;
  stateReason?: string;
  labels: string[];
  assignees: string[];
  milestone?: string;
  author?: string;
  isPullRequest: boolean;
  url?: string;
  createdAt?: Date;
  updatedAt?: Date;
  closedAt?: Date;
  raw: unknown;
}

export interface IssueComment {
  id: string;
  body: string;
  author?: string;
  url?: string;
  createdAt?: Date;
  updatedAt?: Date;
  raw: unknown;
}

export interface ListIssuesParams {
  repo: string;
  state?: IssueState | 'all';
  labels?: string[];
  assignee?: string;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface GetIssueParams {
  repo: string;
  number: number;
  signal?: AbortSignal;
}

export interface CreateIssueParams {
  repo: string;
  title: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
  signal?: AbortSignal;
}

export interface UpdateIssueParams {
  repo: string;
  number: number;
  title?: string;
  body?: string;
  state?: IssueState;
  /** Replaces the full label set when provided; an empty array clears labels. */
  labels?: string[];
  assignees?: string[];
  signal?: AbortSignal;
}

export interface SetIssueLabelsParams {
  repo: string;
  number: number;
  labels: string[];
  signal?: AbortSignal;
}

export interface ListIssueCommentsParams {
  repo: string;
  number: number;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface CreateIssueCommentParams {
  repo: string;
  number: number;
  body: string;
  signal?: AbortSignal;
}

export type IssueDependencyKind = 'depends_on' | 'blocks';

export interface IssueDependenciesParams {
  repo: string;
  number: number;
  /** `depends_on` lists prerequisites (default); `blocks` lists issues blocked by this one. */
  kind?: IssueDependencyKind;
  signal?: AbortSignal;
}

export interface MutateIssueDependencyParams {
  repo: string;
  number: number;
  /** Defaults to `repo` when omitted (cross-repository dependency target). */
  targetRepo?: string;
  targetNumber: number;
  kind?: IssueDependencyKind;
  signal?: AbortSignal;
}

export type ProjectScope = 'repository' | 'organization' | 'user';

export interface Project {
  /** Provider primary project ID as a string. */
  id: string;
  /** Path identifier for project endpoints: Gitea project ID or GitHub `project_number`. */
  number: number;
  nodeId?: string;
  title: string;
  description?: string;
  state?: string;
  namespace?: string;
  repo?: string;
  scope: ProjectScope;
  url?: string;
  raw: unknown;
}

export interface ProjectColumn {
  /** Column key for grouping items: Gitea column ID string or GitHub Status option ID. */
  id: string;
  name: string;
  position?: number;
  isDefault?: boolean;
  raw: unknown;
}

export interface ProjectItem {
  /** Board item key for moveProjectItem: GitHub project item ID string or Gitea global issue ID string. */
  id: string;
  nodeId?: string;
  issue?: {
    id: string;
    number: number;
    title: string;
    url?: string;
    nodeId?: string;
  };
  title?: string;
  /** Normalized grouping column key matching `ProjectColumn.id`. */
  columnId?: string;
  raw: unknown;
}

export interface ListProjectsParams {
  namespace?: string;
  repo?: string;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface ProjectTargetParams {
  number: number;
  namespace?: string;
  repo?: string;
  scope?: ProjectScope;
  signal?: AbortSignal;
}

export interface CreateProjectParams {
  title: string;
  description?: string;
  namespace?: string;
  repo?: string;
  scope?: ProjectScope;
  signal?: AbortSignal;
}

export interface ListProjectItemsParams extends ProjectTargetParams {
  columnId?: string;
  limit?: number;
}

export interface MoveProjectItemParams extends ProjectTargetParams {
  /** Value from `ProjectItem.id` (global issue ID on Gitea, item ID string on GitHub). */
  itemId: string;
  /** Target column ID from `ProjectColumn.id`. */
  columnId: string;
  position?: number;
}

export type PullState = 'open' | 'closed';
export type MergeMethod = 'merge' | 'squash' | 'rebase';
export type ReviewEvent = 'approve' | 'request_changes' | 'comment';

export interface PullRequest {
  /** Global numeric ID as a string. */
  id: string;
  /** Repository-local PR number (index on Gitea). */
  number: number;
  nodeId?: string;
  repo: string;
  title: string;
  body: string;
  state: PullState;
  draft: boolean;
  merged: boolean;
  mergedAt?: Date;
  mergeCommitSha?: string;
  mergeable?: boolean;
  mergeableState?: string;
  head: { ref: string; sha: string; repo?: string };
  base: { ref: string; sha?: string; repo?: string };
  labels: string[];
  assignees: string[];
  requestedReviewers?: string[];
  author?: string;
  url?: string;
  diffUrl?: string;
  patchUrl?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  createdAt?: Date;
  updatedAt?: Date;
  closedAt?: Date;
  raw: unknown;
}

export interface PullFile {
  path: string;
  previousPath?: string;
  /** Normalized status: added | modified | removed | renamed (plus provider-specific values verbatim). */
  status: string;
  additions: number;
  deletions: number;
  changes?: number;
  /** Present on GitHub; Gitea files endpoints omit inline patches. */
  patch?: string;
  sha?: string;
  url?: string;
  raw: unknown;
}

export interface PullReview {
  id: string;
  author?: string;
  /** Normalized lowercase state: approved | changes_requested | commented | pending (raw value lowercased otherwise). */
  state: string;
  body?: string;
  commitId?: string;
  url?: string;
  submittedAt?: Date;
  raw: unknown;
}

export interface MergePullResult {
  merged: boolean;
  sha?: string;
  message?: string;
  raw?: unknown;
}

export interface ListPullsParams {
  repo: string;
  state?: PullState | 'all';
  base?: string;
  head?: string;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface GetPullParams {
  repo: string;
  number: number;
  signal?: AbortSignal;
}

export interface GetPullByBranchesParams {
  repo: string;
  base: string;
  head: string;
  /** Defaults to `'open'` for workflow lookups. */
  state?: PullState | 'all';
  signal?: AbortSignal;
}

export interface CreatePullParams {
  repo: string;
  title: string;
  head: string;
  base: string;
  body?: string;
  draft?: boolean;
  labels?: string[];
  assignees?: string[];
  signal?: AbortSignal;
}

export interface UpdatePullParams {
  repo: string;
  number: number;
  title?: string;
  body?: string;
  base?: string;
  state?: PullState;
  draft?: boolean;
  labels?: string[];
  assignees?: string[];
  signal?: AbortSignal;
}

export interface MergePullParams {
  repo: string;
  number: number;
  mergeMethod?: MergeMethod;
  commitTitle?: string;
  commitMessage?: string;
  sha?: string;
  deleteBranchAfterMerge?: boolean;
  signal?: AbortSignal;
}

export interface PullTargetParams {
  repo: string;
  number: number;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface GetPullDiffParams {
  repo: string;
  number: number;
  format?: 'diff' | 'patch';
  signal?: AbortSignal;
}

export interface CreatePullReviewParams {
  repo: string;
  number: number;
  event: ReviewEvent;
  body?: string;
  commitId?: string;
  signal?: AbortSignal;
}

export interface RequestReviewersParams {
  repo: string;
  number: number;
  reviewers: string[];
  signal?: AbortSignal;
}

export type CiState = 'success' | 'failure' | 'pending' | 'error' | 'warning' | 'skipped';

export interface CiStatus {
  id?: string;
  context: string;
  /** `status` for commit statuses (or Gitea statuses) and `check_run` for GitHub Check Runs entries. */
  kind?: 'status' | 'check_run';
  /** `state` on GitHub statuses and `status` on Gitea statuses are both normalized into this field. */
  state: CiState;
  description?: string;
  targetUrl?: string;
  sha?: string;
  updatedAt?: Date;
  creator?: string;
  raw: unknown;
}

export interface CiStatusSummary {
  state: CiState;
  totalCount: number;
  statuses: CiStatus[];
  raw: unknown;
}

export interface CiRun {
  id: string;
  name: string;
  status: string;
  conclusion?: string;
  event?: string;
  headSha?: string;
  headBranch?: string;
  url?: string;
  createdAt?: Date;
  raw: unknown;
}

export interface GetCiStatusParams {
  repo: string;
  ref: string;
  signal?: AbortSignal;
}

export interface ListCiStatusParams {
  repo: string;
  ref: string;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface CreateCiStatusParams {
  /** Common state subset supported by both GitHub and Gitea create endpoints. */
  state: 'success' | 'failure' | 'pending' | 'error';
  repo: string;
  ref: string;
  context?: string;
  description?: string;
  targetUrl?: string;
  signal?: AbortSignal;
}

export interface ListCiRunsParams {
  repo: string;
  /** Filter runs to this commit SHA (applied client-side after fetch so it works on all providers). */
  sha?: string;
  branch?: string;
  status?: string;
  limit?: number;
  signal?: AbortSignal;
}

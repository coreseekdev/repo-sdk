import { RepoError } from '../../errors.ts';
import { decodeCursor, encodeCursor } from '../../pagination.ts';
import type {
  Issue,
  IssueComment,
  Project,
  ProjectColumn,
  ProjectItem,
  ProjectScope,
  ProviderName,
  RepoProvider,
} from '../../types.ts';

const PAGE_SIZE = 2;

export interface InMemoryIssueSeed {
  id?: string;
  number?: number;
  title: string;
  body?: string;
  state?: IssueStateLike;
  labels?: string[];
  assignees?: string[];
  milestone?: string;
  author?: string;
  url?: string;
}

type IssueStateLike = 'open' | 'closed';

export interface InMemoryProjectSeed {
  id?: string;
  number?: number;
  title: string;
  description?: string;
  scope?: ProjectScope;
  namespace?: string;
  repo?: string;
  columns?: Array<{ id?: string; name: string }>;
  items?: Array<{ issueNumber: number; columnId?: string }>;
}

export interface WorkItemState {
  issues: Map<string, Issue[]>;
  issueComments: Map<string, IssueComment[]>;
  projects: Project[];
  projectColumns: Map<string, ProjectColumn[]>;
  projectItems: Map<string, ProjectItem[]>;
  issueDependencies: Map<string, string[]>;
}

export function createWorkItemStore(seed: {
  issues?: Record<string, InMemoryIssueSeed[]>;
  projects?: InMemoryProjectSeed[];
}): WorkItemState {
  let projectNumCounter = 0;
  const store: WorkItemState = {
    issues: new Map(),
    issueComments: new Map(),
    projects: [],
    projectColumns: new Map(),
    projectItems: new Map(),
    issueDependencies: new Map(),
  };

  for (const [repo, list] of Object.entries(seed.issues ?? {})) {
    let nCounter = 0;
    store.issues.set(
      repo,
      list.map((s) => {
        const number = s.number ?? ++nCounter;
        nCounter = Math.max(nCounter, number);
        return {
          id: s.id ?? `issue-${repo.replace(/\W+/g, '-')}-${number}`,
          number,
          repo,
          title: s.title,
          body: s.body ?? '',
          state: s.state ?? 'open',
          labels: s.labels ?? [],
          assignees: s.assignees ?? [],
          ...(s.milestone ? { milestone: s.milestone } : {}),
          ...(s.author ? { author: s.author } : {}),
          isPullRequest: false,
          ...(s.url ? { url: s.url } : {}),
          raw: s,
        };
      }),
    );
  }

  for (const ps of seed.projects ?? []) {
    const number = ps.number ?? ++projectNumCounter;
    projectNumCounter = Math.max(projectNumCounter, number);
    const scope: ProjectScope = ps.scope ?? (ps.repo ? 'repository' : 'organization');
    const project: Project = {
      id: ps.id ?? `project-${number}`,
      number,
      title: ps.title,
      ...(ps.description ? { description: ps.description } : {}),
      state: 'open',
      ...(ps.namespace ? { namespace: ps.namespace } : {}),
      ...(ps.repo ? { repo: ps.repo } : {}),
      scope,
      raw: ps,
    };
    store.projects.push(project);
    const key = String(number);
    const cols: ProjectColumn[] = (
      ps.columns ?? [{ name: 'Todo' }, { name: 'In Progress' }, { name: 'Done' }]
    ).map((c, i) => ({
      id: c.id ?? `${number}-col-${i + 1}`,
      name: c.name,
      position: i + 1,
      raw: c,
    }));
    store.projectColumns.set(key, cols);
    store.projectItems.set(
      key,
      (ps.items ?? []).map((item) => {
        const issue = (store.issues.get(ps.repo ?? '') ?? []).find(
          (x) => x.number === item.issueNumber,
        );
        return {
          id: issue ? issue.id : `item-${number}-${item.issueNumber}`,
          ...(issue
            ? {
                issue: {
                  id: issue.id,
                  number: issue.number,
                  title: issue.title,
                  ...(issue.url ? { url: issue.url } : {}),
                },
                title: issue.title,
              }
            : {}),
          columnId: item.columnId ?? cols[0]?.id,
          raw: item,
        };
      }),
    );
  }
  return store;
}

function issueKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

function findIssueInStore(store: WorkItemState, key: string): Issue | undefined {
  for (const list of store.issues.values()) {
    const found = list.find((i) => issueKey(i.repo, i.number) === key);
    if (found) return found;
  }
  return undefined;
}

export function createInMemoryIssueMethods(
  store: WorkItemState,
  name: ProviderName,
): Pick<
  RepoProvider,
  | 'listIssues'
  | 'getIssue'
  | 'createIssue'
  | 'updateIssue'
  | 'setIssueLabels'
  | 'listIssueComments'
  | 'createIssueComment'
  | 'listIssueDependencies'
  | 'addIssueDependency'
  | 'removeIssueDependency'
> {
  let nextIssueId = 1000;
  let nextCommentId = 1;

  const notFound = (msg: string) => new RepoError(msg, { code: 'not_found', provider: name });
  const invalid = (msg: string) => new RepoError(msg, { code: 'validation', provider: name });

  function paginate<T>(items: T[], cursor?: string) {
    const offset = cursor ? decodeCursor<{ offset: number }>(name, cursor).offset : 0;
    const nextOffset = offset + PAGE_SIZE;
    return {
      data: items.slice(offset, nextOffset),
      cursor: nextOffset < items.length ? encodeCursor(name, { offset: nextOffset }) : undefined,
    };
  }

  function listForRepo(repo: string): Issue[] {
    const list = store.issues.get(repo);
    if (!list) throw notFound(`Unknown repository: ${repo}`);
    return list;
  }

  function findIssue(repo: string, number: number): Issue {
    const found = listForRepo(repo).find((i) => i.number === number);
    if (!found) throw notFound(`Unknown issue #${number} in ${repo}`);
    return found;
  }

  // Reachability in `dependsOn` direction: returns true if `to` is reachable from `from`.
  function dependsReaches(from: string, to: string, visited = new Set<string>()): boolean {
    if (from === to) return true;
    if (visited.has(from)) return false;
    visited.add(from);
    for (const next of store.issueDependencies.get(from) ?? []) {
      if (dependsReaches(next, to, visited)) return true;
    }
    return false;
  }

  return {
    async listIssues(params) {
      let list = listForRepo(params.repo);
      const state = params.state ?? 'open';
      if (state !== 'all') list = list.filter((i) => i.state === state);
      if (params.labels && params.labels.length) {
        list = list.filter((i) => params.labels!.every((l) => i.labels.includes(l)));
      }
      if (params.assignee) list = list.filter((i) => i.assignees.includes(params.assignee!));
      return paginate(list, params.cursor);
    },

    async getIssue(params) {
      return findIssue(params.repo, params.number);
    },

    async createIssue(params) {
      const list = listForRepo(params.repo);
      const number = list.reduce((max, i) => Math.max(max, i.number), 0) + 1;
      const issue: Issue = {
        id: `issue-${++nextIssueId}`,
        number,
        repo: params.repo,
        title: params.title,
        body: params.body ?? '',
        state: 'open',
        labels: params.labels ? [...params.labels] : [],
        assignees: params.assignees ? [...params.assignees] : [],
        isPullRequest: false,
        createdAt: new Date(),
        raw: params,
      };
      list.push(issue);
      return issue;
    },

    async updateIssue(params) {
      const issue = findIssue(params.repo, params.number);
      if (params.title !== undefined) issue.title = params.title;
      if (params.body !== undefined) issue.body = params.body;
      if (params.state !== undefined) issue.state = params.state;
      if (params.labels !== undefined) issue.labels = [...params.labels];
      if (params.assignees !== undefined) issue.assignees = [...params.assignees];
      issue.updatedAt = new Date();
      return issue;
    },

    async setIssueLabels(params) {
      return thisUpdateLabels(params.repo, params.number, params.labels);
    },

    async listIssueComments(params) {
      findIssue(params.repo, params.number);
      const list = store.issueComments.get(issueKey(params.repo, params.number)) ?? [];
      return paginate(list, params.cursor);
    },

    async createIssueComment(params) {
      findIssue(params.repo, params.number);
      const key = issueKey(params.repo, params.number);
      const comment: IssueComment = {
        id: `comment-${nextCommentId++}`,
        body: params.body,
        createdAt: new Date(),
        raw: params,
      };
      store.issueComments.set(key, [...(store.issueComments.get(key) ?? []), comment]);
      return comment;
    },

    async listIssueDependencies(params) {
      findIssue(params.repo, params.number);
      const selfKey = issueKey(params.repo, params.number);
      if ((params.kind ?? 'depends_on') === 'blocks') {
        const out: Issue[] = [];
        for (const [src, targets] of store.issueDependencies.entries()) {
          if (targets.includes(selfKey)) {
            const target = findIssueInStore(store, src);
            if (target) out.push(target);
          }
        }
        return out;
      }
      return (store.issueDependencies.get(selfKey) ?? [])
        .map((k) => findIssueInStore(store, k))
        .filter((i): i is Issue => i !== undefined);
    },

    async addIssueDependency(params) {
      findIssue(params.repo, params.number);
      const targetRepo = params.targetRepo ?? params.repo;
      findIssue(targetRepo, params.targetNumber);
      let fromKey = issueKey(params.repo, params.number);
      let toKey = issueKey(targetRepo, params.targetNumber);
      if (params.kind === 'blocks') {
        fromKey = toKey;
        toKey = issueKey(params.repo, params.number);
      }
      if (fromKey === toKey) throw invalid('An issue cannot depend on itself');
      if (dependsReaches(toKey, fromKey))
        throw invalid('Dependency cycle detected (would not form a DAG)');
      const deps = store.issueDependencies.get(fromKey) ?? [];
      if (!deps.includes(toKey)) store.issueDependencies.set(fromKey, [...deps, toKey]);
    },

    async removeIssueDependency(params) {
      let fromKey = issueKey(params.repo, params.number);
      let toKey = issueKey(params.targetRepo ?? params.repo, params.targetNumber);
      if (params.kind === 'blocks') {
        fromKey = toKey;
        toKey = issueKey(params.repo, params.number);
      }
      store.issueDependencies.set(
        fromKey,
        (store.issueDependencies.get(fromKey) ?? []).filter((k) => k !== toKey),
      );
    },
  };

  function thisUpdateLabels(repo: string, number: number, labels: string[]) {
    const issue = findIssue(repo, number);
    issue.labels = [...labels];
    return Promise.resolve(issue);
  }
}

export function createInMemoryProjectMethods(
  store: WorkItemState,
  name: ProviderName,
): Pick<
  RepoProvider,
  | 'listProjects'
  | 'getProject'
  | 'createProject'
  | 'listProjectColumns'
  | 'listProjectItems'
  | 'moveProjectItem'
> {
  function findProject(params: { number: number; repo?: string }): Project {
    const found = store.projects.find(
      (p) => p.number === params.number && (!params.repo || p.repo === params.repo),
    );
    if (!found)
      throw new RepoError(`Unknown project number ${params.number}`, {
        code: 'not_found',
        provider: name,
      });
    return found;
  }

  return {
    async listProjects(params = {}) {
      let list = store.projects;
      if (params.repo) list = list.filter((p) => p.repo === params.repo);
      else if (params.namespace) list = list.filter((p) => p.namespace === params.namespace);
      const offset = params.cursor
        ? decodeCursor<{ offset: number }>(name, params.cursor).offset
        : 0;
      const nextOffset = offset + PAGE_SIZE;
      return {
        data: list.slice(offset, nextOffset),
        cursor: nextOffset < list.length ? encodeCursor(name, { offset: nextOffset }) : undefined,
      };
    },

    async getProject(params) {
      return findProject(params);
    },

    async createProject(params) {
      const number = store.projects.reduce((max, p) => Math.max(max, p.number), 0) + 1;
      const scope: ProjectScope = params.scope ?? (params.repo ? 'repository' : 'organization');
      const project: Project = {
        id: `project-${number}`,
        number,
        title: params.title,
        ...(params.description ? { description: params.description } : {}),
        state: 'open',
        ...(params.namespace ? { namespace: params.namespace } : {}),
        ...(params.repo ? { repo: params.repo } : {}),
        scope,
        raw: params,
      };
      store.projects.push(project);
      store.projectColumns.set(
        String(number),
        [{ name: 'Todo' }, { name: 'In Progress' }, { name: 'Done' }].map((c, i) => ({
          id: `${number}-col-${i + 1}`,
          name: c.name,
          position: i + 1,
          isDefault: i === 0,
          raw: c,
        })),
      );
      store.projectItems.set(String(number), []);
      return project;
    },

    async listProjectColumns(params) {
      findProject(params);
      return store.projectColumns.get(String(params.number)) ?? [];
    },

    async listProjectItems(params) {
      findProject(params);
      const list = store.projectItems.get(String(params.number)) ?? [];
      return params.columnId ? list.filter((i) => i.columnId === params.columnId) : list;
    },

    async moveProjectItem(params) {
      findProject(params);
      const list = store.projectItems.get(String(params.number)) ?? [];
      const item = list.find((i) => i.id === params.itemId);
      if (!item)
        throw new RepoError(`Unknown project item ${params.itemId}`, {
          code: 'not_found',
          provider: name,
        });
      item.columnId = params.columnId;
    },
  };
}

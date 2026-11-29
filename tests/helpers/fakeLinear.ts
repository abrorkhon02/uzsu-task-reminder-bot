import { LinearError, type LinearClient, type LinearIssue, type LinearState, type LinearTeam, type LinearUser } from '../../src/linear/types';

export const STATES = {
  todo: { id: 'st-todo', name: 'Todo', type: 'unstarted' },
  progress: { id: 'st-progress', name: 'In Progress', type: 'started' },
  review: { id: 'st-review', name: 'In Review', type: 'started' },
  done: { id: 'st-done', name: 'Done', type: 'completed' },
  canceled: { id: 'st-canceled', name: 'Canceled', type: 'canceled' },
} satisfies Record<string, LinearState>;

export const TEAMS = {
  ops: { id: 'team-ops', name: 'Operations' },
  /** A team whose workflow has no "In Review" state. */
  design: { id: 'team-design', name: 'Design' },
} satisfies Record<string, LinearTeam>;

/** The Linear users of the tests, by id: the name and email an issue shows for its assignee. */
export const LINEAR_USERS: Record<string, { name: string; email: string }> = {
  'lu-amina': { name: 'Amina Karimova', email: 'amina.karimova@example.org' },
  'lu-bek': { name: 'Bekzod Nurov', email: 'bekzod@example.org' },
  'lu-dilnoza': { name: 'Dilnoza Saidova', email: 'dilnoza@example.org' },
  'lu-outsider': { name: 'Olga Outsider', email: 'olga@example.org' },
};

export interface IssueSpec {
  id: string;
  identifier?: string;
  title?: string;
  dueDate?: string | null;
  team?: LinearTeam;
  state?: LinearState;
  assigneeId?: string | null;
  url?: string;
  /** A task deleted in Linear: Linear keeps it, with its old state and assignee, trashed and archived. */
  trashed?: boolean;
  archivedAt?: string | null;
}

export function makeIssue(spec: IssueSpec): LinearIssue {
  const assigneeId = spec.assigneeId === undefined ? null : spec.assigneeId;
  return {
    id: spec.id,
    identifier: spec.identifier ?? `OPS-${spec.id.replace(/\D/g, '') || '1'}`,
    title: spec.title ?? `Task ${spec.id}`,
    url: spec.url ?? `https://linear.app/example/issue/${spec.identifier ?? spec.id}`,
    dueDate: spec.dueDate === undefined ? null : spec.dueDate,
    team: spec.team ?? TEAMS.ops,
    state: spec.state ?? STATES.progress,
    assigneeId,
    assigneeName: assigneeId ? (LINEAR_USERS[assigneeId]?.name ?? 'Someone') : null,
    assigneeEmail: assigneeId ? (LINEAR_USERS[assigneeId]?.email ?? null) : null,
    trashed: spec.trashed ?? false,
    archivedAt: spec.archivedAt ?? null,
  };
}

export type FakeMethod = keyof LinearClient;

/**
 * In-memory Linear. listAssignedOpenIssues returns every issue assigned to
 * the user, and listOpenIssues every issue of the workspace, closed ones included, so the bot's own filtering is what the
 * tests exercise. Writes change the stored issue, as Linear would.
 */
export class FakeLinear implements LinearClient {
  readonly users: LinearUser[] = [];
  readonly issues = new Map<string, LinearIssue>();
  readonly teamStates = new Map<string, LinearState[]>([
    [TEAMS.ops.id, [STATES.todo, STATES.progress, STATES.review, STATES.done, STATES.canceled]],
    [TEAMS.design.id, [STATES.todo, STATES.progress, STATES.done, STATES.canceled]],
  ]);
  /** Every call, by method name. */
  readonly calls: { method: FakeMethod; args: unknown[] }[] = [];
  /** Changes made through the bot: state moves and comments. */
  readonly writes: { kind: 'state' | 'comment'; issueId: string; value: string }[] = [];
  private readonly failures: FakeMethod[] = [];

  addUser(user: LinearUser): void {
    this.users.push(user);
  }

  setIssue(issue: LinearIssue): void {
    this.issues.set(issue.id, issue);
  }

  /** The next call of `method` rejects with a LinearError. */
  failNext(method: FakeMethod, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(method);
  }

  callsOf(method: FakeMethod): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  private enter(method: FakeMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    const index = this.failures.indexOf(method);
    if (index >= 0) {
      this.failures.splice(index, 1);
      throw new LinearError('fake failure', 'NETWORK');
    }
  }

  viewer(): Promise<LinearUser> {
    this.enter('viewer', []);
    return Promise.resolve(this.users[0] ?? { id: 'viewer', name: 'Viewer', email: 'viewer@example.org' });
  }

  findUserByEmail(email: string): Promise<LinearUser | null> {
    this.enter('findUserByEmail', [email]);
    return Promise.resolve(this.users.find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? null);
  }

  listAssignedOpenIssues(userId: string): Promise<LinearIssue[]> {
    this.enter('listAssignedOpenIssues', [userId]);
    return Promise.resolve([...this.issues.values()].filter((i) => i.assigneeId === userId).map((i) => ({ ...i })));
  }

  listOpenIssues(): Promise<LinearIssue[]> {
    this.enter('listOpenIssues', []);
    return Promise.resolve([...this.issues.values()].map((i) => ({ ...i })));
  }

  getIssue(issueId: string): Promise<LinearIssue | null> {
    this.enter('getIssue', [issueId]);
    const issue = this.issues.get(issueId);
    return Promise.resolve(issue ? { ...issue } : null);
  }

  listTeams(): Promise<LinearTeam[]> {
    this.enter('listTeams', []);
    return Promise.resolve([TEAMS.ops, TEAMS.design]);
  }

  listTeamStates(teamId: string): Promise<LinearState[]> {
    this.enter('listTeamStates', [teamId]);
    return Promise.resolve([...(this.teamStates.get(teamId) ?? [])]);
  }

  setIssueState(issueId: string, stateId: string): Promise<void> {
    this.enter('setIssueState', [issueId, stateId]);
    const issue = this.issues.get(issueId);
    const state = [...this.teamStates.values()].flat().find((s) => s.id === stateId);
    if (!issue || !state) throw new LinearError('unknown issue or state', 'REJECTED');
    this.issues.set(issueId, { ...issue, state });
    this.writes.push({ kind: 'state', issueId, value: state.name });
    return Promise.resolve();
  }

  addComment(issueId: string, body: string): Promise<void> {
    this.enter('addComment', [issueId, body]);
    this.writes.push({ kind: 'comment', issueId, value: body });
    return Promise.resolve();
  }
}

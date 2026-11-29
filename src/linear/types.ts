import type { IsoDate } from '../domain/types';

/** Workflow state types in Linear that mean the work is over. */
export const CLOSED_STATE_TYPES: readonly string[] = ['completed', 'canceled'];

/** Workflow state types that count as open work on a board. */
export const OPEN_STATE_TYPES: readonly string[] = ['unstarted', 'started'];

export interface LinearUser {
  id: string;
  name: string;
  email: string;
}

export interface LinearState {
  id: string;
  name: string;
  /** Linear's state type: triage, backlog, unstarted, started, completed or canceled. */
  type: string;
}

export interface LinearTeam {
  id: string;
  name: string;
}

export interface LinearIssue {
  /** Linear's UUID of the issue. */
  id: string;
  /** The readable key, for example "OPS-12". */
  identifier: string;
  title: string;
  url: string;
  /** Null when the issue has no deadline. */
  dueDate: IsoDate | null;
  team: LinearTeam;
  state: LinearState;
  /** Null when nobody is assigned. */
  assigneeId: string | null;
  assigneeName: string | null;
  assigneeEmail: string | null;
  /** Linear keeps a deleted issue, with its old state and assignee, in the trash. */
  trashed: boolean;
  /** When the issue was archived (a deleted issue is archived too); null when it was not. */
  archivedAt: string | null;
}

/**
 * Everything the bot needs from Linear. The HTTP implementation lives in
 * ./http.ts; tests use a fake. Every method rejects with a LinearError when
 * the call fails.
 */
export interface LinearClient {
  /** The user behind the API key. */
  viewer(): Promise<LinearUser>;
  /** The active user with this email, or null when there is none. */
  findUserByEmail(email: string): Promise<LinearUser | null>;
  /**
   * The issues assigned to a user whose state is not completed or canceled,
   * with or without a due date.
   */
  listAssignedOpenIssues(userId: string): Promise<LinearIssue[]>;
  /**
   * Every issue of the workspace whose state type is unstarted or started,
   * assigned or not, for the department boards.
   */
  listOpenIssues(): Promise<LinearIssue[]>;
  /** One issue as it is now, or null when it does not exist or is not visible. A deleted issue is still returned, trashed. */
  getIssue(issueId: string): Promise<LinearIssue | null>;
  listTeams(): Promise<LinearTeam[]>;
  /** The workflow states of one team. */
  listTeamStates(teamId: string): Promise<LinearState[]>;
  setIssueState(issueId: string, stateId: string): Promise<void>;
  addComment(issueId: string, body: string): Promise<void>;
}

/** A failed Linear call. The message never carries the API key. */
export class LinearError extends Error {
  override readonly name = 'LinearError';
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

import { isIsoDate } from '../domain/dates';
import { logError, type Logger } from '../logger';
import { realSleep, type Sleep } from '../text';
import {
  CLOSED_STATE_TYPES,
  LinearError,
  OPEN_STATE_TYPES,
  type LinearClient,
  type LinearIssue,
  type LinearState,
  type LinearTeam,
  type LinearUser,
} from './types';

export const LINEAR_ENDPOINT = 'https://api.linear.app/graphql';

const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_AFTER_SECONDS = 2;
const MAX_RETRY_AFTER_SECONDS = 30;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
/** The workspace-wide list for the boards may be longer than one person's tasks. */
const MAX_OPEN_PAGES = 30;

export interface HttpLinearOptions {
  apiKey: string;
  logger: Logger;
  /** Defaults to the global fetch; tests pass a stub. */
  fetch?: typeof fetch;
  /** Waits out a rate limit; tests pass one that does not wait. */
  sleep?: Sleep;
  endpoint?: string;
}

interface GraphQlResponse {
  data?: unknown;
  errors?: { message?: unknown; extensions?: { code?: unknown } }[];
}

const ISSUE_FIELDS = `
  id
  identifier
  title
  url
  dueDate
  team { id name }
  state { id name type }
  assignee { id name email }
  trashed
  archivedAt
`;

/**
 * Linear over GraphQL with `fetch`, authenticated with one workspace API key
 * (the Authorization header carries the bare key). The key is never logged
 * and never put into an error.
 */
export class HttpLinearClient implements LinearClient {
  private readonly apiKey: string;
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly sleep: Sleep;
  private readonly endpoint: string;

  constructor(options: HttpLinearOptions) {
    this.apiKey = options.apiKey;
    this.logger = options.logger;
    this.fetchImpl = options.fetch;
    this.sleep = options.sleep ?? realSleep;
    this.endpoint = options.endpoint ?? LINEAR_ENDPOINT;
  }

  async viewer(): Promise<LinearUser> {
    const data = await this.request<{ viewer?: unknown }>('query Viewer { viewer { id name email } }', {});
    const user = parseUser(data.viewer);
    if (!user) throw new LinearError('unexpected viewer answer', 'BAD_RESPONSE');
    return user;
  }

  async findUserByEmail(email: string): Promise<LinearUser | null> {
    const data = await this.request<{ users?: { nodes?: unknown[] } }>(
      `query UserByEmail($email: String!) {
         users(filter: { email: { eqIgnoreCase: $email } }, first: 5) { nodes { id name email active } }
       }`,
      { email },
    );
    const wanted = email.toLowerCase();
    for (const node of data.users?.nodes ?? []) {
      const user = parseUser(node);
      if (user && user.email.toLowerCase() === wanted && (node as { active?: unknown }).active !== false) return user;
    }
    return null;
  }

  async listAssignedOpenIssues(userId: string): Promise<LinearIssue[]> {
    return this.pageIssues(
      `query AssignedIssues($userId: ID!, $first: Int!, $after: String, $closed: [String!]) {
         issues(
           first: $first
           after: $after
           filter: { assignee: { id: { eq: $userId } }, state: { type: { nin: $closed } } }
         ) {
           nodes { ${ISSUE_FIELDS} }
           pageInfo { hasNextPage endCursor }
         }
       }`,
      { userId, closed: CLOSED_STATE_TYPES },
      MAX_PAGES,
    );
  }

  async listOpenIssues(): Promise<LinearIssue[]> {
    return this.pageIssues(
      `query OpenIssues($first: Int!, $after: String, $types: [String!]) {
         issues(first: $first, after: $after, filter: { state: { type: { in: $types } } }) {
           nodes { ${ISSUE_FIELDS} }
           pageInfo { hasNextPage endCursor }
         }
       }`,
      { types: OPEN_STATE_TYPES },
      MAX_OPEN_PAGES,
    );
  }

  /** Follows the cursor of a paginated `issues` query; the query takes $first and $after. */
  private async pageIssues(query: string, variables: Record<string, unknown>, maxPages: number): Promise<LinearIssue[]> {
    const issues: LinearIssue[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const data: { issues?: { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } } } =
        await this.request(query, { ...variables, first: PAGE_SIZE, after: cursor });
      for (const node of data.issues?.nodes ?? []) {
        const issue = parseIssue(node);
        if (issue) issues.push(issue);
      }
      const info = data.issues?.pageInfo;
      if (!info?.hasNextPage || !info.endCursor) return issues;
      cursor = info.endCursor;
    }
    this.logger.warn({ event: 'linear_issue_pages_capped', pages: maxPages }, 'issue list capped');
    return issues;
  }

  async getIssue(issueId: string): Promise<LinearIssue | null> {
    try {
      const data = await this.request<{ issue?: unknown }>(
        `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`,
        { id: issueId },
      );
      return parseIssue(data.issue);
    } catch (error) {
      if (error instanceof LinearError && error.code === 'NOT_FOUND') return null;
      throw error;
    }
  }

  async listTeams(): Promise<LinearTeam[]> {
    const data = await this.request<{ teams?: { nodes?: unknown[] } }>(
      'query Teams { teams(first: 100) { nodes { id name } } }',
      {},
    );
    return (data.teams?.nodes ?? []).flatMap((node) => {
      const team = parseTeam(node);
      return team ? [team] : [];
    });
  }

  async listTeamStates(teamId: string): Promise<LinearState[]> {
    const data = await this.request<{ team?: { states?: { nodes?: unknown[] } } }>(
      'query TeamStates($id: String!) { team(id: $id) { states(first: 100) { nodes { id name type } } } }',
      { id: teamId },
    );
    return (data.team?.states?.nodes ?? []).flatMap((node) => {
      const state = parseState(node);
      return state ? [state] : [];
    });
  }

  async setIssueState(issueId: string, stateId: string): Promise<void> {
    const data = await this.request<{ issueUpdate?: { success?: boolean } }>(
      `mutation SetState($id: String!, $stateId: String!) {
         issueUpdate(id: $id, input: { stateId: $stateId }) { success }
       }`,
      { id: issueId, stateId },
    );
    if (data.issueUpdate?.success !== true) throw new LinearError('issueUpdate was not successful', 'REJECTED');
  }

  async addComment(issueId: string, body: string): Promise<void> {
    const data = await this.request<{ commentCreate?: { success?: boolean } }>(
      `mutation AddComment($issueId: String!, $body: String!) {
         commentCreate(input: { issueId: $issueId, body: $body }) { success }
       }`,
      { issueId, body },
    );
    if (data.commentCreate?.success !== true) throw new LinearError('commentCreate was not successful', 'REJECTED');
  }

  /**
   * One GraphQL call. A rate-limited answer (HTTP 429, or a GraphQL error
   * coded RATELIMITED) is waited out once and repeated; a second refusal is
   * thrown for the caller to log and skip.
   */
  private async request<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const outcome = await this.send(query, variables);
      if (outcome.kind === 'ok') return outcome.data as T;
      if (outcome.kind === 'rate_limited') {
        if (attempt >= 1) throw new LinearError('rate limited by Linear', 'RATE_LIMITED');
        logError(this.logger, new LinearError('rate limited', 'RATE_LIMITED'), 'linear_rate_limited');
        await this.sleep(outcome.waitSeconds * 1000);
        continue;
      }
      throw outcome.error;
    }
  }

  private async send(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<
    | { kind: 'ok'; data: unknown }
    | { kind: 'rate_limited'; waitSeconds: number }
    | { kind: 'failed'; error: LinearError }
  > {
    const doFetch = this.fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await doFetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: this.apiKey },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { kind: 'failed', error: new LinearError('Linear could not be reached', 'NETWORK') };
    }
    if (response.status === 429) return { kind: 'rate_limited', waitSeconds: retryAfterSeconds(response) };

    let body: GraphQlResponse | null = null;
    try {
      body = (await response.json()) as GraphQlResponse;
    } catch {
      body = null;
    }
    const codes = (body?.errors ?? []).map((e) => (typeof e.extensions?.code === 'string' ? e.extensions.code : ''));
    if (codes.includes('RATELIMITED')) return { kind: 'rate_limited', waitSeconds: retryAfterSeconds(response) };
    if (!response.ok) {
      const code = response.status === 401 || response.status === 403 ? 'UNAUTHORIZED' : `HTTP_${response.status}`;
      return { kind: 'failed', error: new LinearError(`Linear answered HTTP ${response.status}`, code) };
    }
    if (body?.errors && body.errors.length > 0) {
      // A missing id is answered with HTTP 200, data null and this error.
      const notFound = codes.includes('INPUT_ERROR') && /^entity not found/i.test(firstMessage(body));
      return {
        kind: 'failed',
        error: new LinearError('Linear returned GraphQL errors', notFound ? 'NOT_FOUND' : (codes[0] || 'GRAPHQL')),
      };
    }
    if (!body || body.data === undefined || body.data === null) {
      return { kind: 'failed', error: new LinearError('Linear sent no data', 'BAD_RESPONSE') };
    }
    return { kind: 'ok', data: body.data };
  }
}

function firstMessage(body: GraphQlResponse): string {
  const message = body.errors?.[0]?.message;
  return typeof message === 'string' ? message : '';
}

function retryAfterSeconds(response: Response): number {
  const header = Number(response.headers.get('retry-after'));
  const seconds = Number.isFinite(header) && header > 0 ? header : DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

type Loose = Record<string, unknown>;

function asObject(value: unknown): Loose | null {
  return value && typeof value === 'object' ? (value as Loose) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseUser(value: unknown): LinearUser | null {
  const node = asObject(value);
  const id = str(node?.id);
  const email = str(node?.email);
  if (!node || !id || !email) return null;
  return { id, name: str(node.name) ?? email, email };
}

function parseTeam(value: unknown): LinearTeam | null {
  const node = asObject(value);
  const id = str(node?.id);
  const name = str(node?.name);
  return node && id && name ? { id, name } : null;
}

function parseState(value: unknown): LinearState | null {
  const node = asObject(value);
  const id = str(node?.id);
  const name = str(node?.name);
  const type = str(node?.type);
  return node && id && name && type ? { id, name, type } : null;
}

function parseIssue(value: unknown): LinearIssue | null {
  const node = asObject(value);
  if (!node) return null;
  const id = str(node.id);
  const identifier = str(node.identifier);
  const title = typeof node.title === 'string' ? node.title : null;
  const url = str(node.url);
  const team = parseTeam(node.team);
  const state = parseState(node.state);
  if (!id || !identifier || title === null || !url || !team || !state) return null;
  const rawDue = node.dueDate;
  const dueDate = typeof rawDue === 'string' && isIsoDate(rawDue.slice(0, 10)) ? rawDue.slice(0, 10) : null;
  const assignee = asObject(node.assignee);
  return {
    id,
    identifier,
    title,
    url,
    dueDate,
    team,
    state,
    assigneeId: str(assignee?.id),
    assigneeName: str(assignee?.name),
    assigneeEmail: str(assignee?.email),
    trashed: node.trashed === true,
    archivedAt: str(node.archivedAt),
  };
}

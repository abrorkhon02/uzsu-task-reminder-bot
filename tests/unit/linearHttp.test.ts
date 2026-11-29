import { describe, expect, it } from 'vitest';
import { HttpLinearClient } from '../../src/linear/http';
import { LinearError } from '../../src/linear/types';
import { createLogger } from '../../src/logger';

const KEY = 'lin_api_test_not_a_real_key';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: { query: string; variables: Record<string, unknown> };
}

type Answer = { status?: number; headers?: Record<string, string>; body: unknown } | 'network-error';

/** A fetch that records each request and answers from a queue. */
function stubFetch(answers: Answer[]): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const queue = [...answers];
  const stub = ((url: string, init: { headers: Record<string, string>; body: string }) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Sent['body'] });
    const answer = queue.shift();
    if (!answer) throw new Error('unexpected request');
    if (answer === 'network-error') return Promise.reject(new TypeError('fetch failed'));
    return Promise.resolve(
      new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: answer.headers ?? {} }),
    );
  }) as unknown as typeof fetch;
  return { fetch: stub, sent };
}

function client(answers: Answer[]) {
  const { fetch, sent } = stubFetch(answers);
  const sleeps: number[] = [];
  const logs: string[] = [];
  const logger = createLogger('trace', { write: (line: string) => void logs.push(line) });
  const http = new HttpLinearClient({
    apiKey: KEY,
    logger,
    fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { http, sent, sleeps, logs };
}

const issueNode = (over: Record<string, unknown> = {}) => ({
  id: 'issue-1',
  identifier: 'OPS-1',
  title: 'Book the hall',
  url: 'https://linear.app/example/issue/OPS-1/book-the-hall',
  dueDate: '2026-10-31',
  team: { id: 'team-ops', name: 'Operations' },
  state: { id: 'st-1', name: 'In Progress', type: 'started' },
  assignee: { id: 'u-1', name: 'Amina Karimova', email: 'amina@example.org' },
  trashed: false,
  archivedAt: null,
  ...over,
});

describe('HttpLinearClient', () => {
  it('posts to the GraphQL endpoint with the bare key in the Authorization header', async () => {
    const { http, sent } = client([{ body: { data: { viewer: { id: 'u-1', name: 'Amina', email: 'a@example.org' } } } }]);
    await http.viewer();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.linear.app/graphql');
    expect(sent[0]!.headers.Authorization).toBe(KEY);
    expect(sent[0]!.headers['Content-Type']).toBe('application/json');
    expect(sent[0]!.body.query).toContain('viewer');
  });

  it('finds a user by email, case-insensitively, and skips inactive users', async () => {
    const nodes = [
      { id: 'u-old', name: 'Old', email: 'amina@example.org', active: false },
      { id: 'u-1', name: 'Amina', email: 'Amina@Example.org', active: true },
    ];
    const { http, sent } = client([{ body: { data: { users: { nodes } } } }]);
    const user = await http.findUserByEmail('amina@example.org');
    expect(user).toMatchObject({ id: 'u-1', name: 'Amina' });
    expect(sent[0]!.body.variables).toEqual({ email: 'amina@example.org' });
  });

  it('returns null when no user has the email', async () => {
    const { http } = client([{ body: { data: { users: { nodes: [] } } } }]);
    expect(await http.findUserByEmail('nobody@example.org')).toBeNull();
  });

  it('lists assigned issues across pages and asks Linear to leave out completed and canceled ones', async () => {
    const { http, sent } = client([
      { body: { data: { issues: { nodes: [issueNode()], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } } },
      { body: { data: { issues: { nodes: [issueNode({ id: 'issue-2', identifier: 'OPS-2', dueDate: null })], pageInfo: { hasNextPage: false, endCursor: null } } } } },
    ]);
    const issues = await http.listAssignedOpenIssues('u-1');
    expect(issues.map((i) => [i.id, i.identifier, i.dueDate, i.assigneeId, i.team.name, i.state.type])).toEqual([
      ['issue-1', 'OPS-1', '2026-10-31', 'u-1', 'Operations', 'started'],
      ['issue-2', 'OPS-2', null, 'u-1', 'Operations', 'started'],
    ]);
    expect(sent[0]!.body.variables).toMatchObject({ userId: 'u-1', after: null, closed: ['completed', 'canceled'] });
    expect(sent[1]!.body.variables).toMatchObject({ after: 'c1' });
  });

  it('reads the assignee name and email, and null when nobody is assigned', async () => {
    const { http } = client([
      { body: { data: { issues: { nodes: [issueNode(), issueNode({ id: 'issue-2', assignee: null })], pageInfo: { hasNextPage: false } } } } },
    ]);
    const issues = await http.listAssignedOpenIssues('u-1');
    expect(issues[0]).toMatchObject({ assigneeId: 'u-1', assigneeName: 'Amina Karimova', assigneeEmail: 'amina@example.org' });
    expect(issues[1]).toMatchObject({ assigneeId: null, assigneeName: null, assigneeEmail: null });
  });

  it('lists the open issues of the whole workspace page by page, asking for unstarted and started states only', async () => {
    const { http, sent } = client([
      { body: { data: { issues: { nodes: [issueNode()], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } } },
      { body: { data: { issues: { nodes: [issueNode({ id: 'issue-2', identifier: 'OPS-2', assignee: null })], pageInfo: { hasNextPage: false } } } } },
    ]);
    const issues = await http.listOpenIssues();
    expect(issues.map((i) => i.id)).toEqual(['issue-1', 'issue-2']);
    expect(sent[0]!.body.variables).toMatchObject({ types: ['unstarted', 'started'], after: null, first: 100 });
    expect(sent[1]!.body.variables).toMatchObject({ after: 'c1' });
  });

  it('skips nodes that lack a field the bot needs', async () => {
    const { http } = client([
      { body: { data: { issues: { nodes: [issueNode({ team: null }), issueNode({ id: 'issue-3', identifier: 'OPS-3' })], pageInfo: { hasNextPage: false } } } } },
    ]);
    expect((await http.listAssignedOpenIssues('u-1')).map((i) => i.id)).toEqual(['issue-3']);
  });

  it('reads a due date given as a full timestamp as its date part', async () => {
    const { http } = client([{ body: { data: { issue: issueNode({ dueDate: '2026-10-31T00:00:00.000Z' }) } } }]);
    expect((await http.getIssue('issue-1'))?.dueDate).toBe('2026-10-31');
  });

  // Live answers of 2026-11-01: a missing id is HTTP 200 with data null and the error below.
  it('returns null for an issue Linear does not know', async () => {
    const { http } = client([
      { body: { errors: [{ message: 'Entity not found: Issue', extensions: { code: 'INPUT_ERROR' } }], data: null } },
    ]);
    expect(await http.getIssue('missing')).toBeNull();
  });

  it('does not take another input error for a missing issue', async () => {
    const { http } = client([
      { body: { errors: [{ message: 'Argument Validation Error', extensions: { code: 'INPUT_ERROR' } }], data: null } },
    ]);
    await expect(http.getIssue('not-an-id')).rejects.toMatchObject({ name: 'LinearError', code: 'INPUT_ERROR' });
  });

  it('asks for trashed and archivedAt, and reads them from a deleted issue Linear still returns', async () => {
    const { http, sent } = client([
      { body: { data: { issue: issueNode({ trashed: true, archivedAt: '2026-11-01T10:00:00.000Z' }) } } },
      { body: { data: { issue: issueNode() } } },
    ]);
    expect(await http.getIssue('issue-1')).toMatchObject({ id: 'issue-1', trashed: true, archivedAt: '2026-11-01T10:00:00.000Z' });
    expect(await http.getIssue('issue-1')).toMatchObject({ trashed: false, archivedAt: null });
    expect(sent[0]!.body.query).toContain('trashed');
    expect(sent[0]!.body.query).toContain('archivedAt');
  });

  it('asks for trashed and archivedAt in the lists too', async () => {
    const { http, sent } = client([
      { body: { data: { issues: { nodes: [issueNode({ trashed: true })], pageInfo: { hasNextPage: false } } } } },
      { body: { data: { issues: { nodes: [issueNode()], pageInfo: { hasNextPage: false } } } } },
    ]);
    expect((await http.listAssignedOpenIssues('u-1'))[0]).toMatchObject({ trashed: true });
    await http.listOpenIssues();
    for (const request of sent) expect(request.body.query).toMatch(/trashed[\s\S]*archivedAt/);
  });

  it('lists the workflow states of a team', async () => {
    const { http, sent } = client([
      { body: { data: { team: { states: { nodes: [{ id: 's1', name: 'In Review', type: 'started' }, { id: 's2' }] } } } } },
    ]);
    expect(await http.listTeamStates('team-ops')).toEqual([{ id: 's1', name: 'In Review', type: 'started' }]);
    expect(sent[0]!.body.variables).toEqual({ id: 'team-ops' });
  });

  it('sends the state change and the comment as mutations', async () => {
    const { http, sent } = client([
      { body: { data: { issueUpdate: { success: true } } } },
      { body: { data: { commentCreate: { success: true } } } },
    ]);
    await http.setIssueState('issue-1', 's1');
    await http.addComment('issue-1', 'Marked done from Telegram by Amina.');
    expect(sent[0]!.body.query).toContain('issueUpdate');
    expect(sent[0]!.body.variables).toEqual({ id: 'issue-1', stateId: 's1' });
    expect(sent[1]!.body.query).toContain('commentCreate');
    expect(sent[1]!.body.variables).toEqual({ issueId: 'issue-1', body: 'Marked done from Telegram by Amina.' });
  });

  it('throws when a mutation reports no success', async () => {
    const { http } = client([{ body: { data: { issueUpdate: { success: false } } } }]);
    await expect(http.setIssueState('issue-1', 's1')).rejects.toMatchObject({ name: 'LinearError', code: 'REJECTED' });
  });

  it('throws on GraphQL errors without quoting them', async () => {
    const { http } = client([{ body: { errors: [{ message: 'Secret detail about lin_api_xyz', extensions: { code: 'FORBIDDEN' } }], data: null } }]);
    const error = await http.viewer().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinearError);
    expect((error as LinearError).code).toBe('FORBIDDEN');
    expect((error as LinearError).message).not.toContain('Secret detail');
  });

  it('reports a rejected key as UNAUTHORIZED', async () => {
    const { http } = client([{ status: 401, body: { errors: [{ message: 'Authentication required' }] } }]);
    await expect(http.viewer()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('reports a network failure without the request details', async () => {
    const { http } = client(['network-error']);
    await expect(http.viewer()).rejects.toMatchObject({ code: 'NETWORK' });
  });

  describe('rate limits', () => {
    const ok = { body: { data: { viewer: { id: 'u-1', name: 'Amina', email: 'a@example.org' } } } };

    it('waits for Retry-After and repeats an HTTP 429 once', async () => {
      const { http, sent, sleeps } = client([{ status: 429, headers: { 'retry-after': '3' }, body: {} }, ok]);
      await http.viewer();
      expect(sent).toHaveLength(2);
      expect(sleeps).toEqual([3000]);
    });

    it('treats a RATELIMITED GraphQL error like a 429', async () => {
      const limited = { status: 400, body: { errors: [{ message: 'Rate limit exceeded', extensions: { code: 'RATELIMITED' } }] } };
      const { http, sent, sleeps } = client([limited, ok]);
      await http.viewer();
      expect(sent).toHaveLength(2);
      expect(sleeps).toHaveLength(1);
    });

    it('gives up after one retry and throws RATE_LIMITED', async () => {
      const { http, sent, sleeps } = client([
        { status: 429, body: {} },
        { status: 429, body: {} },
        ok,
      ]);
      await expect(http.viewer()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(sent).toHaveLength(2);
      expect(sleeps).toEqual([2000]);
    });

    it('caps a long Retry-After', async () => {
      const { http, sleeps } = client([{ status: 429, headers: { 'retry-after': '600' }, body: {} }, ok]);
      await http.viewer();
      expect(sleeps).toEqual([30_000]);
    });
  });

  it('never writes the key to the log', async () => {
    const { http, logs } = client([
      { status: 429, body: {} },
      { status: 429, body: {} },
    ]);
    await http.viewer().catch(() => undefined);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('')).not.toContain(KEY);
  });
});

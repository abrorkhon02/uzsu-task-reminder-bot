import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { visibleLength } from '../../src/text';
import {
  createHarness,
  DEPARTMENTS_CONFIG,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  STATES,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { botMembership, groupText, plainText } from '../helpers/telegram';

const todo = STATES.todo;
const progress = STATES.progress;
const review = STATES.review;

let h: Harness;
beforeEach(async () => {
  h = await createHarness({ departments: DEPARTMENTS_CONFIG });
  await link(h, TG.amina);
  await link(h, TG.bek);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function put(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

function advance(ms: number): void {
  h.now.value = new Date(h.now.value.getTime() + ms);
}

/** Boards the bot posted in the group (new-task notices, which also go to the topics, are left out). */
function posts() {
  return h.tg
    .callsOf('sendMessage')
    .filter((c) => c.payload.chat_id === GROUP.chatId && String(c.payload.text).startsWith('📋 <b>'));
}

function edits() {
  return h.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === GROUP.chatId);
}

function boardOf(topic: number): string {
  const post = posts().find((c) => c.payload.message_thread_id === topic)!;
  return plainText(String(h.tg.message(GROUP.chatId, post.messageId!).html));
}

describe('the first board', () => {
  beforeEach(() => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', state: todo });
    put({ id: 'i2', identifier: 'OPS-2', title: 'Print flyers', dueDate: '2026-10-28', state: progress }, LINEAR_IDS.bek);
    put({ id: 'i3', identifier: 'OPS-3', title: 'Pay the invoice', state: review });
    put({ id: 'i4', identifier: 'FIN-1', title: 'Close the books', dueDate: '2026-10-27', state: progress }, LINEAR_IDS.dilnoza);
  });

  it('is posted silently into each department\'s topic and pinned silently', async () => {
    await h.app.poll();

    expect(posts().map((c) => [c.payload.message_thread_id, c.payload.disable_notification])).toEqual([
      [GROUP.opsTopic, true],
      [GROUP.financeTopic, true],
    ]);
    const pins = h.tg.callsOf('pinChatMessage');
    expect(pins.map((c) => [c.payload.chat_id, c.payload.message_id, c.payload.disable_notification])).toEqual(
      posts().map((c) => [GROUP.chatId, c.messageId, true]),
    );
  });

  it('shows the open count, the sections in order with their lines, and the Berlin time', async () => {
    await h.app.poll();

    // Today is Wed 28 Oct 2026.
    expect(boardOf(GROUP.opsTopic)).toBe(
      [
        '📋 OPERATIONS · 3 open',
        '',
        '🛠 In progress',
        'Today · Print flyers · Bekzod',
        '',
        '👀 In review',
        'No date · Pay the invoice · Amina',
        '',
        '📝 To do',
        '31 Oct · Book the hall · Amina',
        '',
        'Updated 09:00',
      ].join('\n'),
    );
    // Dilnoza's task is on the Finance board only, marked overdue; the sections without tasks are left out.
    expect(boardOf(GROUP.financeTopic)).toBe(
      ['📋 FINANCE · 1 open', '', '🛠 In progress', '⚠️ 27 Oct · Close the books · Dilnoza', '', 'Updated 09:00'].join('\n'),
    );
  });

  it('is sent as HTML: bold name and dates, linked titles without identifier, italic footer', async () => {
    await h.app.poll();
    const post = posts().find((c) => c.payload.message_thread_id === GROUP.financeTopic)!;
    expect(h.tg.message(GROUP.chatId, post.messageId!).html).toBe(
      [
        '📋 <b>FINANCE</b> · 1 open',
        '',
        '🛠 <b>In progress</b>',
        '⚠️ <b>27 Oct</b> · <a href="https://linear.app/example/issue/FIN-1">Close the books</a> · Dilnoza',
        '',
        '<i>Updated 09:00</i>',
      ].join('\n'),
    );
  });

  it('leaves out tasks deleted or archived in Linear', async () => {
    put({ id: 'i5', identifier: 'OPS-5', title: 'Deleted task', state: progress, trashed: true, archivedAt: '2026-10-28T07:00:00.000Z' });
    put({ id: 'i6', identifier: 'OPS-6', title: 'Archived task', state: todo, archivedAt: '2026-10-20T07:00:00.000Z' });
    await h.app.poll();
    expect(boardOf(GROUP.opsTopic)).toContain('OPERATIONS · 3 open');
    expect(boardOf(GROUP.opsTopic)).not.toContain('Deleted task');
    expect(boardOf(GROUP.opsTopic)).not.toContain('Archived task');
  });

  it('says so when a department has nothing open', async () => {
    const empty = await createHarness({ departments: DEPARTMENTS_CONFIG });
    await empty.app.poll();
    expect(plainText(String(empty.tg.callsOf('sendMessage').find((c) => c.payload.message_thread_id === GROUP.financeTopic)!.payload.text))).toBe(
      ['📋 FINANCE · 0 open', '', 'Nothing open. 🪿', '', 'Updated 09:00'].join('\n'),
    );
  });

  it('links each line to its issue', async () => {
    await h.app.poll();
    const post = posts().find((c) => c.payload.message_thread_id === GROUP.opsTopic)!;
    expect(h.tg.message(GROUP.chatId, post.messageId!).html).toContain(
      '<a href="https://linear.app/example/issue/OPS-1">Book the hall</a>',
    );
  });

  it('stores the message so that a restart edits it instead of posting again', async () => {
    await h.app.poll();
    const post = posts().find((c) => c.payload.message_thread_id === GROUP.opsTopic)!;
    expect(await h.store.getBoard('ops')).toMatchObject({ chatId: GROUP.chatId, topicId: GROUP.opsTopic, messageId: post.messageId });

    const restarted = await createHarness({ store: h.store, linear: h.linear, departments: DEPARTMENTS_CONFIG, now: h.now.value });
    await restarted.app.poll();
    expect(restarted.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
    expect(restarted.tg.callsOf('editMessageText')).toEqual([]);
  });

  it('still stands when pinning is refused', async () => {
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message');
    await h.app.poll();
    expect(posts()).toHaveLength(2);
    expect(await h.store.getBoard('ops')).not.toBeNull();
    expect(h.logs.join('')).toContain('board_pin_failed');
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(posts()).toHaveLength(2);
  });
});

describe('pinning', () => {
  beforeEach(() => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: todo });
  });

  const pins = () => h.tg.callsOf('pinChatMessage');

  it('retries a pin that was refused at the first post, silently, until it works, then stops', async () => {
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message', GROUP.chatId);
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message', GROUP.chatId);
    await h.app.poll();
    expect(posts()).toHaveLength(2);
    expect((await h.store.getBoard('ops'))!.pinned).toBe(false);
    expect((await h.store.getBoard('finance'))!.pinned).toBe(false);
    expect(pins()).toEqual([]);

    // The board text did not change; the missing pin is retried all the same.
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(pins().map((c) => [c.payload.message_id, c.payload.disable_notification])).toEqual([
      [(await h.store.getBoard('ops'))!.messageId, true],
      [(await h.store.getBoard('finance'))!.messageId, true],
    ]);
    expect(edits()).toEqual([]);
    expect(posts()).toHaveLength(2);
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);
    expect((await h.store.getBoard('finance'))!.pinned).toBe(true);

    h.tg.reset();
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(pins()).toEqual([]);
  });

  it('keeps trying at every poll while the bot may not pin', async () => {
    for (let n = 0; n < 3; n += 1) {
      h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message');
      h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message');
      advance(5 * 60 * 1000);
      await h.app.poll();
    }
    expect((await h.store.getBoard('ops'))!.pinned).toBe(false);
    expect(h.logs.join('').match(/board_pin_failed/g)!.length).toBeGreaterThanOrEqual(6);
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);
  });

  it('counts "already pinned" as pinned and does not try again', async () => {
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: message is already pinned');
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: message is already pinned');
    await h.app.poll();
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);
    expect((await h.store.getBoard('finance'))!.pinned).toBe(true);
    expect(h.logs.join('')).not.toContain('board_pin_failed');
    h.tg.reset();
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(pins()).toEqual([]);
  });

  it('pins an existing board that the database holds as unpinned (the migration default), and treats a board pinned by hand as done', async () => {
    await h.app.poll();
    const ops = (await h.store.getBoard('ops'))!;
    await h.store.saveBoard({ ...ops, pinned: false }, h.now.value);
    h.tg.reset();
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: message is already pinned');

    advance(5 * 60 * 1000);
    await h.app.poll();

    expect(pins().map((c) => c.payload.message_id)).toEqual([]);
    expect(h.tg.calls.filter((c) => c.method === 'pinChatMessage')).toHaveLength(1);
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);
    expect(h.logs.slice(-5).join('')).not.toContain('board_pin_failed');
  });

  it('pins on an edit too when the earlier pin had failed, and posts a re-posted board unpinned first, then pinned', async () => {
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message');
    await h.app.poll();
    const first = (await h.store.getBoard('ops'))!;
    expect(first.pinned).toBe(false);
    h.tg.reset();

    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: progress });
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(edits()).toHaveLength(1);
    expect(pins().map((c) => c.payload.message_id)).toContain(first.messageId);
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);

    // The message is deleted: the new post starts unpinned and is pinned.
    h.tg.markGone(GROUP.chatId, first.messageId);
    h.tg.reset();
    h.tg.failNext('pinChatMessage', 400, 'Bad Request: not enough rights to pin a message');
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: review });
    advance(5 * 60 * 1000);
    await h.app.poll();
    const reposted = (await h.store.getBoard('ops'))!;
    expect(reposted.messageId).not.toBe(first.messageId);
    expect(reposted.pinned).toBe(false);
    h.tg.reset();
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(pins().map((c) => c.payload.message_id)).toEqual([reposted.messageId]);
    expect((await h.store.getBoard('ops'))!.pinned).toBe(true);
  });
});

describe('keeping a board current', () => {
  beforeEach(async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', state: todo });
    await h.app.poll();
    h.tg.reset();
  });

  it('does not touch the message when nothing changed, however much time passed', async () => {
    advance(5 * 60 * 1000);
    await h.app.poll();
    advance(60 * 60 * 1000);
    await h.app.poll();
    expect(h.tg.calls.filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
    expect(h.tg.notModified).toEqual([]);
  });

  it('edits the same message when a task changes state, and only that department\'s', async () => {
    const before = await h.store.getBoard('ops');
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', state: progress });
    advance(5 * 60 * 1000);
    await h.app.poll();

    expect(edits()).toHaveLength(1);
    expect(edits()[0]!.payload.message_id).toBe(before!.messageId);
    expect(posts()).toEqual([]);
    const text = plainText(String(edits()[0]!.payload.text));
    expect(text).not.toContain('To do');
    expect(text).toContain('🛠 In progress\n31 Oct · Book the hall · Amina');
    expect(text).toContain('Updated 09:05');
    expect((await h.store.getBoard('ops'))!.contentHash).not.toBe(before!.contentHash);
    // The next poll with the same data does nothing again.
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(edits()).toHaveLength(1);
  });

  it('posts a new board, pins it and stores it when the old message was deleted', async () => {
    const before = (await h.store.getBoard('ops'))!;
    h.tg.markGone(GROUP.chatId, before.messageId);
    put({ id: 'i2', identifier: 'OPS-2', title: 'Another', state: todo });

    advance(5 * 60 * 1000);
    await h.app.poll();

    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.payload.message_thread_id).toBe(GROUP.opsTopic);
    expect(posts()[0]!.payload.disable_notification).toBe(true);
    const pinned = h.tg.callsOf('pinChatMessage');
    expect(pinned.map((c) => c.payload.message_id)).toEqual([posts()[0]!.messageId]);
    const after = (await h.store.getBoard('ops'))!;
    expect(after.messageId).toBe(posts()[0]!.messageId);
    expect(after.messageId).not.toBe(before.messageId);

    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(posts()).toHaveLength(1);
  });

  it('leaves the board alone and tries again later when Telegram fails for another reason', async () => {
    put({ id: 'i2', identifier: 'OPS-2', title: 'Another', state: todo });
    h.tg.failNext('editMessageText', 500, 'Internal Server Error');
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(posts()).toEqual([]);
    expect(h.logs.join('')).toContain('board_sync_failed');

    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(edits()).toHaveLength(1);
  });

  it('keeps the boards as they are when Linear cannot be read', async () => {
    h.linear.failNext('listOpenIssues');
    advance(5 * 60 * 1000);
    await h.app.poll();
    expect(h.tg.calls.filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
    expect(h.logs.join('')).toContain('board_poll_failed');
  });

  it('posts again when the board was stored for another topic', async () => {
    await h.store.saveBoard({ departmentKey: 'ops', chatId: GROUP.chatId, topicId: 99, messageId: 5, contentHash: 'x', pinned: true }, h.now.value);
    await h.app.poll();
    expect(posts().map((c) => c.payload.message_thread_id)).toEqual([GROUP.opsTopic]);
    expect(edits()).toEqual([]);
  });
});

describe('what a board contains', () => {
  it('leaves out closed tasks, tasks in other states, and tasks of people in no department', async () => {
    put({ id: 'ok', identifier: 'OPS-1', title: 'Counted', state: todo });
    put({ id: 'done', identifier: 'OPS-2', title: 'Finished', state: STATES.done });
    put({ id: 'canceled', identifier: 'OPS-3', title: 'Dropped', state: STATES.canceled });
    put({ id: 'backlog', identifier: 'OPS-4', title: 'Parked', state: { id: 'st-b', name: 'Backlog', type: 'backlog' } });
    put({ id: 'outsider', identifier: 'OPS-5', title: 'Not ours', state: todo }, 'lu-outsider');
    h.linear.setIssue(makeIssue({ id: 'nobody', identifier: 'OPS-6', title: 'Unowned', state: todo, assigneeId: null }));

    await h.app.poll();

    const text = boardOf(GROUP.opsTopic);
    expect(text).toContain('📋 OPERATIONS · 1 open');
    expect(text).toContain('📝 To do\nNo date · Counted · Amina');
    for (const hidden of ['Finished', 'Dropped', 'Parked', 'Not ours', 'Unowned']) {
      expect(text).not.toContain(hidden);
      expect(boardOf(GROUP.financeTopic)).not.toContain(hidden);
    }
  });

  it('logs only counts for the tasks it ignored', async () => {
    put({ id: 'outsider', identifier: 'OPS-5', title: 'Not ours', state: todo }, 'lu-outsider');
    h.linear.setIssue(makeIssue({ id: 'nobody', identifier: 'OPS-6', title: 'Unowned', state: todo, assigneeId: null }));
    await h.app.poll();
    const line = h.logs.find((l) => l.includes('board_poll'))!;
    expect(JSON.parse(line)).toMatchObject({ event: 'board_poll', issues: 2, unassigned: 1, outsiders: 1 });
    expect(h.logs.join('')).not.toContain('olga@example.org');
    expect(h.logs.join('')).not.toContain('Not ours');
  });

  it('matches the done state by name ignoring case, and uses the configured name', async () => {
    const custom = await createHarness({ departments: DEPARTMENTS_CONFIG, doneStateName: 'ready for qa' });
    custom.linear.setIssue(makeIssue({ id: 'q', identifier: 'OPS-1', title: 'QA', assigneeId: LINEAR_IDS.amina, state: { id: 's', name: 'Ready for QA', type: 'started' } }));
    custom.linear.setIssue(makeIssue({ id: 'r', identifier: 'OPS-2', title: 'Review', assigneeId: LINEAR_IDS.amina, state: review }));
    await custom.app.poll();
    const text = plainText(String(custom.tg.callsOf('sendMessage')[0]!.payload.text));
    expect(text).toContain('🛠 In progress\nNo date · Review · Amina');
    expect(text).toContain('👀 In review\nNo date · QA · Amina');
  });

  it('sorts by due date with tasks without one last, and marks overdue ones', async () => {
    put({ id: 'a', identifier: 'OPS-10', title: 'No date', state: todo });
    put({ id: 'b', identifier: 'OPS-3', title: 'Later', dueDate: '2026-11-20', state: todo });
    put({ id: 'c', identifier: 'OPS-7', title: 'Overdue', dueDate: '2026-10-20', state: todo });
    put({ id: 'd', identifier: 'OPS-2', title: 'Today', dueDate: '2026-10-28', state: todo });
    await h.app.poll();
    expect(boardOf(GROUP.opsTopic).split('\n').slice(3, 7)).toEqual([
      '⚠️ 20 Oct · Overdue · Amina',
      'Today · Today · Amina',
      '20 Nov · Later · Amina',
      'No date · No date · Amina',
    ]);
  });

  it('shows at most 12 lines per section and says how many more', async () => {
    for (let n = 1; n <= 14; n += 1) {
      put({ id: `t${n}`, identifier: `OPS-${n}`, title: `Task ${n}`, dueDate: `2026-11-${String(n).padStart(2, '0')}`, state: todo });
    }
    await h.app.poll();
    const lines = boardOf(GROUP.opsTopic).split('\n');
    expect(lines[0]).toBe('📋 OPERATIONS · 14 open');
    const start = lines.indexOf('📝 To do');
    expect(lines.slice(start + 1, start + 13).every((l) => / · Task \d+ · Amina$/.test(l))).toBe(true);
    expect(lines[start + 13]).toBe('and 2 more in Linear');
    expect(lines.filter((l) => l.endsWith(' · Amina'))).toHaveLength(12);
  });

  it('cuts long titles at a word boundary within 42 characters', async () => {
    put({ id: 'long', identifier: 'OPS-1', title: 'Research prices for printing the UzSU flag and banners', state: todo });
    await h.app.poll();
    expect(boardOf(GROUP.opsTopic).split('\n')).toContain('No date · Research prices for printing the UzSU… · Amina');
  });

  it('names an assignee who is not in people.json by the Linear name, never by an email', async () => {
    const custom = await createHarness({
      departments: {
        ...DEPARTMENTS_CONFIG,
        departments: [{ ...DEPARTMENTS_CONFIG.departments[0]!, members: ['olga@example.org'] }],
      },
    });
    custom.linear.setIssue(makeIssue({ id: 'o', identifier: 'OPS-1', title: 'Outside help', assigneeId: 'lu-outsider', state: todo }));
    await custom.app.poll();
    const text = plainText(String(custom.tg.callsOf('sendMessage')[0]!.payload.text));
    expect(text).toContain('No date · Outside help · Olga');
    expect(text).not.toContain('@');
  });

  it('keeps a full board within Telegram\'s message limit by showing fewer lines', async () => {
    for (let n = 1; n <= 40; n += 1) {
      const state = n % 3 === 0 ? review : n % 3 === 1 ? todo : progress;
      put({ id: `t${n}`, identifier: `OPS-${n}`, title: 'x'.repeat(300), dueDate: '2026-11-01', state });
    }
    await h.app.poll();
    const post = posts().find((c) => c.payload.message_thread_id === GROUP.opsTopic)!;
    const html = h.tg.message(GROUP.chatId, post.messageId!).html;
    expect(visibleLength(html)).toBeLessThanOrEqual(4096);
    expect(html).toContain('📋 <b>OPERATIONS</b> · 40 open');
    expect(html).toMatch(/and \d+ more in Linear/);
  });
});

describe('the department group', () => {
  it('stays in the configured group and leaves every other one', async () => {
    await h.send(botMembership({ id: GROUP.chatId, type: 'supergroup' }, 'administrator', TG.amina));
    expect(h.tg.callsOf('leaveChat')).toEqual([]);

    await h.send(botMembership({ id: -1001000000099, type: 'supergroup' }, 'member', TG.amina));
    await h.send(botMembership({ id: -1001000000055, type: 'channel' }, 'administrator', TG.amina));
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([-1001000000099, -1001000000055]);
  });

  it('ignores everything said in the group except its commands', async () => {
    await h.send(groupText(TG.amina, GROUP.chatId, 'hello everyone', GROUP.opsTopic));
    await h.send(groupText(TG.amina, GROUP.chatId, '/start', GROUP.opsTopic));
    await h.send(groupText(TG.amina, GROUP.chatId, '/tasksplease', GROUP.opsTopic));
    expect(h.tg.calls).toEqual([]);
    expect(h.linear.callsOf('listAssignedOpenIssues')).toEqual([]);
  });

  it('leaves a group when no departments are configured', async () => {
    const plain = await createHarness({ departments: null });
    await plain.send(botMembership({ id: GROUP.chatId, type: 'supergroup' }, 'member', TG.amina));
    expect(plain.tg.callsOf('leaveChat')).toHaveLength(1);
    await plain.app.poll();
    expect(plain.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
  });
});

describe('/board', () => {
  beforeEach(async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: todo });
    await h.app.poll();
    h.tg.reset();
    h.linear.calls.length = 0;
  });

  it('refreshes the board of that topic at once when an executive sends it, and removes the command', async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: progress });
    const update = groupText(TG.amina, GROUP.chatId, '/board', GROUP.opsTopic);

    await h.send(update);

    expect(edits()).toHaveLength(1);
    expect(plainText(String(edits()[0]!.payload.text))).toContain('🛠 In progress');
    expect(h.tg.callsOf('deleteMessage').map((c) => [c.payload.chat_id, c.payload.message_id])).toEqual([
      [GROUP.chatId, update.message!.message_id],
    ]);
  });

  it('works for an executive in people.json who has not pressed /start', async () => {
    put({ id: 'f1', identifier: 'FIN-1', title: 'Close the books', state: progress }, LINEAR_IDS.dilnoza);
    await h.send(groupText(TG.dilnoza, GROUP.chatId, '/board', GROUP.financeTopic));
    expect(h.tg.callsOf('editMessageText').map((c) => c.payload.message_id)).toEqual([
      (await h.store.getBoard('finance'))!.messageId,
    ]);
  });

  it('refreshes only the department of its topic', async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: progress });
    put({ id: 'f1', identifier: 'FIN-1', title: 'Close the books', state: progress }, LINEAR_IDS.dilnoza);
    await h.send(groupText(TG.amina, GROUP.chatId, '/board', GROUP.opsTopic));
    expect(edits().map((c) => c.payload.message_id)).toEqual([(await h.store.getBoard('ops'))!.messageId]);
  });

  it('does nothing when nothing changed, apart from removing the command', async () => {
    await h.send(groupText(TG.amina, GROUP.chatId, '/board', GROUP.opsTopic));
    expect(edits()).toEqual([]);
    expect(posts()).toEqual([]);
    expect(h.tg.callsOf('deleteMessage')).toHaveLength(1);
  });

  it('is ignored silently from anyone who is not in people.json', async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: progress });
    const strangers = [
      groupText(TG.stranger, GROUP.chatId, '/board', GROUP.opsTopic),
      groupText(TG.noUsername, GROUP.chatId, '/board', GROUP.opsTopic),
    ];
    for (const update of strangers) await h.send(update);
    // Nothing is answered or refreshed; the command messages are removed.
    expect(h.tg.calls.map((c) => c.method)).toEqual(['deleteMessage', 'deleteMessage']);
    expect(h.linear.calls).toEqual([]);
  });

  it('gets a short silent hint outside a department topic, in the topic where it was sent, and refreshes nothing', async () => {
    await h.send(groupText(TG.amina, GROUP.chatId, '/board'));
    await h.send(groupText(TG.amina, GROUP.chatId, '/board', 4711));
    const hints = h.tg.callsOf('sendMessage');
    expect(hints.map((c) => [c.payload.text, c.payload.disable_notification, c.payload.message_thread_id])).toEqual([
      ['Use /board in a department topic.', true, undefined],
      ['Use /board in a department topic.', true, 4711],
    ]);
    expect(edits()).toEqual([]);
    expect(h.tg.callsOf('deleteMessage')).toHaveLength(2);
  });

  it('still refreshes when the command cannot be deleted', async () => {
    put({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', state: progress });
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message can\'t be deleted');
    await h.send(groupText(TG.amina, GROUP.chatId, '/board', GROUP.opsTopic));
    expect(edits()).toHaveLength(1);
  });
});

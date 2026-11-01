import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { RETRY_DELAY_MS } from '../../src/services/reminders';
import { LAST_RUN_KEY } from '../../src/store/types';
import { privateText, user } from '../helpers/telegram';
import {
  createHarness,
  DEPARTMENTS_CONFIG,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  NINE_BERLIN,
  STATES,
  TEAMS,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';

// Wednesday 28 October 2026, 09:00 in Berlin.
const DUE_IN_3 = '2026-10-31';
const DUE_TODAY = '2026-10-28';
const DUE_YESTERDAY = '2026-10-27';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0]): void {
  h.linear.setIssue(makeIssue({ assigneeId: LINEAR_IDS.amina, ...spec }));
}

/** What was posted in the Operations topic, where Amina and Bek work. */
function texts(): string[] {
  return h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
}

/** The posts that mention one person (by name, once linked). */
function textsFor(name: string): string[] {
  return texts().filter((t) => t.split('\n')[1] === name);
}

/** The labels of an inline keyboard, row by row. */
function rows(markup: unknown): string[][] {
  return (markup as { inline_keyboard: { text: string }[][] }).inline_keyboard.map((row) => row.map((b) => b.text));
}

function advanceDays(days: number): void {
  h.now.value = new Date(h.now.value.getTime() + days * 24 * 60 * 60 * 1000);
}

describe('which day sends which reminder', () => {
  it('sends one message for each of the three kinds, with its line and its due date', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: DUE_IN_3 });
    assign({ id: 'i2', identifier: 'OPS-2', title: 'Pay the invoice', dueDate: DUE_TODAY });
    assign({ id: 'i3', identifier: 'OPS-3', title: 'Send the report', dueDate: DUE_YESTERDAY });

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ date: '2026-10-28', people: 3, sent: 3, duplicates: 0, failures: 0 });
    const byId = (id: string) => texts().find((t) => t.includes(id))!;
    expect(byId('OPS-1')).toBe('🪿 Honk. Due in 3 days\nAmina\nOPS-1 Book the hall\nTeam: Operations\nDue: Sat 31 Oct');
    expect(byId('OPS-2')).toBe('🪿 HONK. Due today\nAmina\nOPS-2 Pay the invoice\nTeam: Operations\nDue: Wed 28 Oct');
    expect(byId('OPS-3')).toBe('🪿 Honk. Was this one finished?\nAmina\nOPS-3 Send the report\nTeam: Operations\nDue: Tue 27 Oct\n\nIf not, maybe move the deadline in Linear.');
  });

  it.each([
    ['4 days ahead', '2026-11-01'],
    ['2 days ahead', '2026-10-30'],
    ['tomorrow', '2026-10-29'],
    ['2 days ago', '2026-10-26'],
    ['a week ago', '2026-10-21'],
    ['next month', '2026-11-28'],
  ])('sends nothing for a task due %s', async (_label, dueDate) => {
    assign({ id: 'i1', dueDate });
    expect(await h.app.reminders.run()).toMatchObject({ sent: 0 });
    expect(texts()).toEqual([]);
  });

  it('uses the Berlin date, also late in the evening when UTC is a day behind', async () => {
    assign({ id: 'i1', dueDate: '2026-10-29' });
    // 22:30 UTC on 28 October is 23:30 in Berlin: still the 28th, so a task due the 29th is not yet due.
    h.now.value = new Date('2026-10-28T22:30:00Z');
    expect(await h.app.reminders.run()).toMatchObject({ date: '2026-10-28', sent: 0 });
    // 23:30 UTC is 00:30 on the 29th in Berlin: due today.
    h.now.value = new Date('2026-10-28T23:30:00Z');
    expect(await h.app.reminders.run()).toMatchObject({ date: '2026-10-29', sent: 1 });
    expect(texts()[0]).toContain('Due today');
  });

  it('follows a due date at the end of a month', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', dueDate: '2026-11-02' });
    h.now.value = new Date('2026-10-30T08:00:00Z');
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1 });
    expect(texts()[0]).toContain('Due in 3 days');
    expect(texts()[0]).toContain('Due: Mon 2 Nov');
  });
});

describe('which tasks are reminded', () => {
  it('skips completed, canceled and done-state tasks, tasks without a due date, and tasks of other people', async () => {
    assign({ id: 'ok', identifier: 'OPS-1', dueDate: DUE_TODAY });
    assign({ id: 'completed', identifier: 'OPS-2', dueDate: DUE_TODAY, state: STATES.done });
    assign({ id: 'canceled', identifier: 'OPS-3', dueDate: DUE_TODAY, state: STATES.canceled });
    assign({ id: 'review', identifier: 'OPS-4', dueDate: DUE_TODAY, state: STATES.review });
    assign({ id: 'nodue', identifier: 'OPS-5', dueDate: null });
    h.linear.setIssue(makeIssue({ id: 'other', identifier: 'OPS-6', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.bek }));
    h.linear.setIssue(makeIssue({ id: 'unassigned', identifier: 'OPS-7', dueDate: DUE_TODAY, assigneeId: null }));

    await h.app.reminders.run();

    // Amina is reminded of her one eligible task; Bek, who is also in people.json, of his own.
    expect(textsFor('Amina')).toHaveLength(1);
    expect(textsFor('Amina')[0]).toContain('OPS-1');
    expect(textsFor('@bekzod_n')).toHaveLength(1);
    expect(textsFor('@bekzod_n')[0]).toContain('OPS-6');
    expect(texts()).toHaveLength(2);
  });

  it('skips a task deleted in Linear, which Linear still lists with its old state and assignee', async () => {
    assign({ id: 'trashed', identifier: 'OPS-2', dueDate: DUE_TODAY, trashed: true, archivedAt: '2026-10-28T07:00:00.000Z' });
    assign({ id: 'archived', identifier: 'OPS-3', dueDate: DUE_TODAY, archivedAt: '2026-10-20T07:00:00.000Z' });
    assign({ id: 'ok', identifier: 'OPS-1', dueDate: DUE_TODAY });

    await h.app.reminders.run();

    expect(textsFor('Amina')).toHaveLength(1);
    expect(textsFor('Amina')[0]).toContain('OPS-1');
  });

  it('matches the done state by name ignoring case, and uses the configured name', async () => {
    const custom = await createHarness({ doneStateName: 'ready for qa' });
    await link(custom, TG.amina);
    custom.tg.reset();
    custom.linear.teamStates.set(TEAMS.ops.id, [STATES.progress, { id: 'st-qa', name: 'Ready for QA', type: 'started' }]);
    custom.linear.setIssue(makeIssue({ id: 'qa', identifier: 'OPS-1', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.amina, state: { id: 'st-qa', name: 'Ready for QA', type: 'started' } }));
    custom.linear.setIssue(makeIssue({ id: 'review', identifier: 'OPS-2', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.amina, state: STATES.review }));

    await custom.app.reminders.run();

    // With "ready for qa" configured, In Review is an ordinary open state.
    expect(custom.tg.textsIn(GROUP.chatId, GROUP.opsTopic).map((t) => t.match(/OPS-\d/)![0])).toEqual(['OPS-2']);
  });

  it('skips a task whose reminders were switched off for that person', async () => {
    assign({ id: 'muted', identifier: 'OPS-1', dueDate: DUE_TODAY });
    assign({ id: 'live', identifier: 'OPS-2', dueDate: DUE_TODAY });
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    await h.store.muteIssue(person.id, 'muted', 'STOPPED');

    await h.app.reminders.run();

    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('OPS-2');
  });

  it('reminds people who never pressed /start too, mentioning them by username', async () => {
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-9', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    expect(texts()).toEqual(['🪿 HONK. Due today\n@bekzod_n\nOPS-9 Task b1\nTeam: Operations\nDue: Wed 28 Oct']);
    // The Linear user of each entry was looked up once and is kept without a Telegram id.
    const bek = (await h.store.findPersonByEmail('bekzod@example.org'))!;
    expect(bek).toMatchObject({ linearUserId: LINEAR_IDS.bek, telegramId: null });
  });

  it('looks up a person\'s Linear user by email only the first time', async () => {
    await h.app.reminders.run();
    await h.app.reminders.run();
    // Amina's was looked up when she pressed /start in beforeEach.
    expect(h.linear.callsOf('findUserByEmail').map(([email]) => email)).toEqual([
      'Amina.Karimova@example.org',
      'bekzod@example.org',
      'dilnoza@example.org',
    ]);
  });

  it('skips a person whose email Linear does not know, without failing the run', async () => {
    h.linear.users.splice(h.linear.users.findIndex((u) => u.id === LINEAR_IDS.dilnoza), 1);
    expect(await h.app.reminders.run()).toMatchObject({ unresolved: 1, failures: 0 });
  });

  it('stops reminding someone whose entry is removed from people.json', async () => {
    const removed = await createHarness({
      store: h.store,
      linear: h.linear,
      people: [{ name: 'Bekzod Nurov', telegramUsername: 'bekzod_n', linearEmail: 'bekzod@example.org' }],
    });
    assign({ id: 'a1', identifier: 'OPS-1', dueDate: DUE_TODAY });
    expect(await removed.app.reminders.run()).toMatchObject({ people: 1, sent: 0 });
    expect(removed.linear.callsOf('listAssignedOpenIssues')).toEqual([[LINEAR_IDS.bek]]);
  });
});

describe('where reminders are posted', () => {
  it('puts a reminder in the topic of the assignee\'s department, with the mention, four buttons in two rows, silently', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: DUE_TODAY, url: 'https://linear.app/example/issue/OPS-1' });
    h.linear.setIssue(makeIssue({ id: 'f1', identifier: 'FIN-1', title: 'Close the books', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.dilnoza }));

    await h.app.reminders.run();

    const ops = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic);
    const finance = h.tg.messagesIn(GROUP.chatId, GROUP.financeTopic);
    expect(ops).toHaveLength(1);
    expect(finance).toHaveLength(1);
    expect(String(finance[0]!.payload.text)).toContain('FIN-1 Close the books');
    // Silent for the group; the mention is in the text.
    expect(ops[0]!.payload.disable_notification).toBe(true);
    expect(rows(ops[0]!.payload.reply_markup)).toEqual([['✅ Done', '👍 Got it'], ['💤 Tomorrow', '🔕 Stop for this task']]);
    const shown = h.tg.message(GROUP.chatId, ops[0]!.messageId!);
    expect(shown.buttons).toEqual([
      { text: '✅ Done', data: 'd:i1' },
      { text: '👍 Got it', data: 'g:i1' },
      { text: '💤 Tomorrow', data: 'z:i1' },
      { text: '🔕 Stop for this task', data: 'm:i1' },
    ]);
  });

  it('mentions a linked person by Telegram id and an unlinked one by username, on a line of their own', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', dueDate: DUE_TODAY });
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    const [first, second] = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic).map((c) => h.tg.message(GROUP.chatId, c.messageId!).html);
    expect(first!.split('\n')[1]).toBe(`<a href="tg://user?id=${TG.amina.id}">Amina</a>`);
    expect(second!.split('\n')[1]).toBe('@bekzod_n');
  });

  it('keeps mentioning a linked person by id after their username changed', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.send(privateText(user(TG.amina.id, 'Amina', 'brand_new_name'), '/start'));
    await h.app.reminders.run();
    const html = h.tg.message(GROUP.chatId, h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!.messageId!).html;
    expect(html).toContain(`tg://user?id=${TG.amina.id}`);
    expect(html).not.toContain('brand_new_name');
  });

  it('sends nothing, and says how many people were left out, for a person whose department is not configured', async () => {
    const partial = await createHarness({
      departments: { ...DEPARTMENTS_CONFIG, departments: DEPARTMENTS_CONFIG.departments.filter((d) => d.key === 'finance') },
    });
    partial.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-1', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.amina }));
    partial.linear.setIssue(makeIssue({ id: 'f1', identifier: 'FIN-1', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.dilnoza }));

    const summary = await partial.app.reminders.run();

    expect(summary).toMatchObject({ people: 1, noDepartment: 2, sent: 1 });
    expect(partial.tg.callsOf('sendMessage').map((c) => c.payload.message_thread_id)).toEqual([GROUP.financeTopic]);
    // Only counts are logged, never who.
    const line = JSON.parse(partial.logs.find((l) => l.includes('reminder_run'))!) as Record<string, unknown>;
    expect(line.noDepartment).toBe(2);
    expect(partial.logs.join('')).not.toContain('amina');
  });

  it('sends nothing for a person who is not in people.json', async () => {
    h.linear.setIssue(makeIssue({ id: 'o1', identifier: 'OPS-5', dueDate: DUE_TODAY, assigneeId: 'lu-outsider' }));
    await h.app.reminders.run();
    expect(texts()).toEqual([]);
    expect(h.linear.callsOf('listAssignedOpenIssues').map(([id]) => id)).not.toContain('lu-outsider');
  });

  it('posts nowhere when no departments are configured', async () => {
    const none = await createHarness({ departments: null });
    none.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-1', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.amina }));
    expect(await none.app.reminders.run()).toMatchObject({ sent: 0, noDepartment: 3 });
    expect(none.tg.callsOf('sendMessage')).toEqual([]);
  });

  it('sends a linked person nothing in private but the short ping that goes with each group post', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    assign({ id: 'i2', dueDate: DUE_IN_3 });
    await h.app.reminders.run();
    await h.app.reminders.runIfDue();
    const sends = h.tg.calls.filter((c) => c.method === 'sendMessage');
    const group = sends.filter((c) => c.payload.chat_id === GROUP.chatId);
    const private_ = sends.filter((c) => (c.payload.chat_id as number) > 0);
    expect(group).toHaveLength(2);
    expect(private_).toHaveLength(2);
    expect(private_.every((c) => c.payload.chat_id === TG.amina.id && String(c.payload.text).startsWith('🪿 Honk. You have a reminder in Operations'))).toBe(true);
  });
});

describe('no reminder is sent twice', () => {
  it('sends nothing the second time the same day', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, duplicates: 0 });
    expect(await h.app.reminders.run()).toMatchObject({ sent: 0, duplicates: 1 });
    expect(texts()).toHaveLength(1);
  });

  it('sends nothing after a restart', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.app.reminders.run();

    const restarted = await createHarness({ store: h.store, linear: h.linear });
    expect(await restarted.app.reminders.run()).toMatchObject({ sent: 0, duplicates: 1 });
    expect(restarted.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual([]);
  });

  it('records the delivery with the message id', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.app.reminders.run();
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    const record = (await h.store.findLatestReminder(person.id, 'i1'))!;
    expect(record).toMatchObject({ kind: 'DUE', dueDate: DUE_TODAY, identifier: 'OPS-1', teamName: 'Operations' });
    expect(record.messageId).toBe(h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!.messageId);
    expect(record.chatId).toBe(GROUP.chatId);
    expect(record.sentAt).not.toBeNull();
  });

  it('sends the reminders of the following days as new ones', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.app.reminders.run(); // DUE
    advanceDays(1);
    await h.app.reminders.run(); // OVERDUE
    advanceDays(1);
    await h.app.reminders.run(); // nothing more
    expect(texts().map((t) => t.split('\n')[0])).toEqual(['🪿 HONK. Due today', '🪿 Honk. Was this one finished?']);
  });

  it('treats a changed due date as a new task: its reminders follow the new date', async () => {
    assign({ id: 'i1', dueDate: DUE_IN_3 });
    await h.app.reminders.run(); // BEFORE for 31 Oct, sent on 28 Oct
    expect(texts()).toHaveLength(1);

    // The deadline moves to 1 Nov, which makes today (29 Oct) its three-days-ahead day.
    assign({ id: 'i1', dueDate: '2026-11-01' });
    advanceDays(1);
    await h.app.reminders.run();
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('Due in 3 days');
    expect(texts()[1]).toContain('Due: Sun 1 Nov');

    // The old date no longer produces reminders, and the new one is not repeated.
    advanceDays(2);
    await h.app.reminders.run(); // 31 Oct: the old due date; the issue is now due 1 Nov
    expect(texts()).toHaveLength(2);
    advanceDays(1);
    await h.app.reminders.run(); // 1 Nov: DUE for the new date
    expect(texts()).toHaveLength(3);
    expect(texts()[2]).toContain('Due today');
  });
});

describe('delivery failures', () => {
  it('releases the claim when the message cannot be sent, so the next run sends it', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.tg.failNext('sendMessage', 500, 'Internal Server Error');

    expect(await h.app.reminders.run()).toMatchObject({ sent: 0, failures: 1 });
    expect(texts()).toEqual([]);

    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, failures: 0 });
    expect(texts()).toHaveLength(1);
  });

  it('does not count a person who blocked the bot as a failure, and still releases the claim', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user');
    expect(await h.app.reminders.run()).toMatchObject({ sent: 0, failures: 0 });
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1 });
  });

  it('waits out Telegram flood control and still delivers once', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.tg.rateLimitNext('sendMessage', 4);
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, failures: 0 });
    expect(h.sleeps).toEqual([4000]);
    expect(texts()).toHaveLength(1);
  });

  it('keeps the claim when only the delivery record fails, so the reminder is never sent twice', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    const original = h.store.markReminderSent.bind(h.store);
    h.store.markReminderSent = () => Promise.reject(new Error('database went away'));
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, failures: 0 });
    h.store.markReminderSent = original;
    expect(await h.app.reminders.run()).toMatchObject({ sent: 0, duplicates: 1 });
    expect(texts()).toHaveLength(1);
  });

  it('goes on with the other tasks when one cannot be recorded', async () => {
    assign({ id: 'bad', identifier: 'OPS-1', dueDate: DUE_TODAY });
    assign({ id: 'good', identifier: 'OPS-2', dueDate: DUE_TODAY });
    const original = h.store.claimReminder.bind(h.store);
    h.store.claimReminder = (data) => (data.issueId === 'bad' ? Promise.reject(new Error('value too long')) : original(data));
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, failures: 1 });
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('OPS-2');
  });

  it('skips a person whose tasks cannot be read, reminds the others, and logs by name only', async () => {
    await link(h, TG.bek);
    h.tg.reset();
    assign({ id: 'a1', identifier: 'OPS-1', dueDate: DUE_TODAY });
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.bek }));
    h.linear.failNext('listAssignedOpenIssues');

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ people: 3, sent: 1, failures: 1 });
    expect(h.logs.join('')).toContain('reminder_issue_fetch_failed');
    expect(h.logs.join('')).not.toContain('fake failure');
  });
});

describe('the daily run and the catch-up', () => {
  const lastRun = () => h.store.getState(LAST_RUN_KEY);

  it('does nothing before the reminder hour in Berlin', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.now.value = new Date('2026-10-28T07:59:00Z'); // 08:59 in Berlin
    expect(await h.app.reminders.runIfDue()).toBeNull();
    expect(texts()).toEqual([]);
    expect(await lastRun()).toBeNull();
  });

  it('runs at the reminder hour, records the day, and does not run again that day', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.now.value = new Date('2026-10-28T08:00:00Z'); // 09:00 in Berlin
    expect(await h.app.reminders.runIfDue()).toMatchObject({ sent: 1 });
    expect(await lastRun()).toBe('2026-10-28');
    h.now.value = new Date('2026-10-28T15:00:00Z');
    expect(await h.app.reminders.runIfDue()).toBeNull();
    expect(texts()).toHaveLength(1);
  });

  it('runs the next day again', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.app.reminders.runIfDue();
    advanceDays(1);
    expect(await h.app.reminders.runIfDue()).toMatchObject({ date: '2026-10-29', sent: 1 });
    expect(await lastRun()).toBe('2026-10-29');
  });

  it('catches up at startup when today\'s run has not completed', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    h.now.value = new Date('2026-10-28T15:20:00Z'); // 16:20 in Berlin, the bot was down at 09:00
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: h.now.value });
    expect(await restarted.app.reminders.runIfDue()).toMatchObject({ sent: 1 });
    expect(restarted.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
  });

  it('does not catch up after a restart when today\'s run completed', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    await h.app.reminders.runIfDue();
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: new Date('2026-10-28T15:20:00Z') });
    expect(await restarted.app.reminders.runIfDue()).toBeNull();
    expect(restarted.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual([]);
  });

  it('does not back-fill days the bot missed', async () => {
    // Down from the 28th to the 30th. A task due the 28th would have had its
    // DUE reminder on the 28th and OVERDUE on the 29th; on the 30th it gets nothing.
    assign({ id: 'missed', identifier: 'OPS-1', dueDate: DUE_TODAY });
    assign({ id: 'today', identifier: 'OPS-2', dueDate: '2026-10-30' });
    h.now.value = new Date('2026-10-30T14:00:00Z');
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: h.now.value });
    expect(await restarted.app.reminders.runIfDue()).toMatchObject({ date: '2026-10-30', sent: 1 });
    const sent = restarted.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('OPS-2');
  });

  it('keeps the day open after a failure and retries once the delay has passed, without repeats', async () => {
    await link(h, TG.bek);
    h.tg.reset();
    assign({ id: 'a1', identifier: 'OPS-1', dueDate: DUE_TODAY });
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: DUE_TODAY, assigneeId: LINEAR_IDS.bek }));
    h.linear.failNext('listAssignedOpenIssues'); // Amina's read fails; Bek's succeeds

    expect(await h.app.reminders.runIfDue()).toMatchObject({ sent: 1, failures: 1 });
    expect(await lastRun()).toBeNull();

    // Too soon: the next tick leaves it alone.
    h.now.value = new Date(h.now.value.getTime() + RETRY_DELAY_MS - 1000);
    expect(await h.app.reminders.runIfDue()).toBeNull();

    h.now.value = new Date(h.now.value.getTime() + 2000);
    expect(await h.app.reminders.runIfDue()).toMatchObject({ sent: 1, duplicates: 1, failures: 0 });
    expect(await lastRun()).toBe('2026-10-28');
    expect(textsFor('Bekzod')).toHaveLength(1);
    expect(textsFor('Amina')).toHaveLength(1);
    expect(texts()).toHaveLength(2);
  });

  it('never runs two at once', async () => {
    assign({ id: 'i1', dueDate: DUE_TODAY });
    const [a, b] = await Promise.all([h.app.reminders.runIfDue(), h.app.reminders.runIfDue()]);
    expect([a, b].filter((r) => r !== null)).toHaveLength(1);
    expect(texts()).toHaveLength(1);
  });

  it('uses the configured hour', async () => {
    const late = await createHarness({ reminderHour: 11, now: NINE_BERLIN });
    expect(await late.app.reminders.runIfDue()).toBeNull();
    late.now.value = new Date('2026-10-28T10:00:00Z'); // 11:00 in Berlin
    expect(await late.app.reminders.runIfDue()).not.toBeNull();
  });
});

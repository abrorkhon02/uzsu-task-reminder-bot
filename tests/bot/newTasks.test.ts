import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  DEPARTMENTS_CONFIG,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  press,
  STATES,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { user } from '../helpers/telegram';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

function at(utc: string): void {
  h.now.value = new Date(utc);
}

/** Lets the first poll record the existing tasks of everyone in people.json, silently. */
async function seeded(): Promise<void> {
  assign({ id: 'old1', identifier: 'OPS-1', title: 'Existing task', dueDate: '2026-11-03' });
  assign({ id: 'old2', identifier: 'OPS-2', title: 'Another existing task' });
  assign({ id: 'oldb', identifier: 'OPS-3', title: 'Bek has this already' }, LINEAR_IDS.bek);
  await h.app.poll();
  h.tg.reset();
}

/** New-task notices in the Operations topic (boards left out). */
function ops(): string[] {
  return h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
}

/** The notices that mention one person, by the second line of the message. */
function mentioning(mention: string): string[] {
  return ops().filter((t) => t.split('\n')[1] === mention);
}

describe('the first poll', () => {
  it('records everyone\'s existing tasks without a single message, whether or not they pressed /start', async () => {
    assign({ id: 'old1', identifier: 'OPS-1', dueDate: '2026-11-03' });
    assign({ id: 'old2', identifier: 'OPS-2' }, LINEAR_IDS.bek);

    await h.app.newTasks.run();

    expect(h.tg.callsOf('sendMessage')).toEqual([]);
    const amina = (await h.store.findPersonByEmail('amina.karimova@example.org'))!;
    const bek = (await h.store.findPersonByEmail('bekzod@example.org'))!;
    expect(await h.store.seenIssueIds(amina.id)).toEqual(new Set(['old1']));
    expect(await h.store.seenIssueIds(bek.id)).toEqual(new Set(['old2']));
    expect(amina.seededAt).not.toBeNull();
    expect(bek.telegramId).toBeNull();
  });

  it('seeds a person added to people.json later on that person\'s own first poll', async () => {
    const small = await createHarness({
      people: [{ name: 'Amina Karimova', telegramUsername: 'AminaK', linearEmail: 'Amina.Karimova@example.org' }],
    });
    small.linear.setIssue(makeIssue({ id: 'a0', identifier: 'OPS-1', assigneeId: LINEAR_IDS.amina }));
    await small.app.poll();
    small.tg.reset();

    // Bek joins people.json with a task he already has; Amina gets a new one.
    const larger = await createHarness({ store: small.store, linear: small.linear });
    small.linear.setIssue(makeIssue({ id: 'b0', identifier: 'OPS-8', title: 'Bek has this already', assigneeId: LINEAR_IDS.bek }));
    small.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-3', title: 'Fresh for Amina', assigneeId: LINEAR_IDS.amina }));
    await larger.app.newTasks.run();

    const texts = larger.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('OPS-3 Fresh for Amina');
  });

  it('announces the first task of a person who had none when seeded', async () => {
    await h.app.poll();
    h.tg.reset();
    assign({ id: 'a1', identifier: 'OPS-1', title: 'First ever' });
    await h.app.poll();
    expect(ops()).toHaveLength(1);
  });
});

describe('an empty answer from Linear', () => {
  it('keeps what a person has seen, so the tasks are not announced again when they come back', async () => {
    await seeded();
    const hidden = [...h.linear.issues.values()].filter((issue) => issue.assigneeId === LINEAR_IDS.amina);
    for (const issue of hidden) h.linear.issues.delete(issue.id);

    await h.app.poll();
    for (const issue of hidden) h.linear.setIssue(issue);
    await h.app.poll();

    expect(ops()).toEqual([]);
  });
});

describe('a new assignment', () => {
  it('is posted in the department topic with the mention, the task, its team, its due date, four buttons and silently', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', dueDate: '2026-11-03', url: 'https://linear.app/example/issue/OPS-9' });

    await h.app.poll();

    expect(ops()).toEqual(['🪿 Honk. New task for you:\n@AminaK\nOPS-9 Order the banners\nTeam: Operations\nDue: Tue 3 Nov']);
    const post = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic).find((c) => !String(c.payload.text).startsWith('<b>📋'))!;
    expect(post.payload.disable_notification).toBe(true);
    const message = h.tg.message(GROUP.chatId, post.messageId!);
    expect(message.html).toContain('<a href="https://linear.app/example/issue/OPS-9">OPS-9 Order the banners</a>');
    expect(message.buttons).toEqual([
      { text: '✅ Done', data: 'd:new1' },
      { text: '👍 Got it', data: 'g:new1' },
      { text: '💤 Tomorrow', data: 'z:new1' },
      { text: '🔕 Stop for this task', data: 'm:new1' },
    ]);
  });

  it('cuts a long title to 42 characters at a word boundary and keeps the identifier', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Research prices for printing the UzSU flag and banners' });
    await h.app.poll();
    expect(ops()[0]!.split('\n')[2]).toBe('OPS-9 Research prices for printing the UzSU…');
  });

  it('mentions a linked person by Telegram id', async () => {
    await link(h, TG.amina);
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    await h.app.poll();
    expect(mentioning('Amina')).toHaveLength(1);
    const post = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic).at(-1)!;
    expect(h.tg.message(GROUP.chatId, post.messageId!).html).toContain(`<a href="tg://user?id=${TG.amina.id}">Amina</a>`);
  });

  it('goes to the topic of the assignee\'s department', async () => {
    await seeded();
    assign({ id: 'f1', identifier: 'FIN-1', title: 'Close the books' }, LINEAR_IDS.dilnoza);
    await h.app.poll();
    // Dilnoza had no tasks when seeded, so hers is new.
    expect(h.tg.textsIn(GROUP.chatId, GROUP.financeTopic)).toEqual([
      '🪿 Honk. New task for you:\n@dilnoza_s\nFIN-1 Close the books\nTeam: Operations\nNo deadline',
    ]);
    expect(ops()).toEqual([]);
  });

  it('says "No deadline" for a task without a due date', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Open-ended' });
    await h.app.poll();
    expect(ops()[0]!.split('\n').at(-1)).toBe('No deadline');
  });

  it('writes to the group, and privately only the ping of a person who has a Telegram id', async () => {
    await link(h, TG.amina);
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9' });
    assign({ id: 'new2', identifier: 'OPS-10' }, LINEAR_IDS.bek);
    h.tg.reset();
    await h.app.newTasks.run();
    const sends = h.tg.calls.filter((c) => c.method === 'sendMessage');
    // Amina is linked: her group notice and her ping. Bek never pressed Start: his group notice only.
    expect(sends.filter((c) => c.payload.chat_id === GROUP.chatId)).toHaveLength(2);
    expect(sends.filter((c) => (c.payload.chat_id as number) > 0).map((c) => c.payload.chat_id)).toEqual([TG.amina.id]);
  });

  it('sends nothing for the same task at the next poll, nor after a restart', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9' });
    await h.app.poll();
    await h.app.poll();
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: h.now.value });
    await restarted.app.poll();
    expect(ops()).toHaveLength(1);
    expect(restarted.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual([]);
  });

  it('announces to the other person when the task is reassigned to them, and to the first again if it comes back', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    await h.app.poll();
    expect(mentioning('@AminaK')).toHaveLength(1);

    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' }, LINEAR_IDS.bek);
    await h.app.poll();
    expect(mentioning('@bekzod_n')).toHaveLength(1);
    expect(mentioning('@bekzod_n')[0]).toContain('OPS-9 Order the banners');
    expect(mentioning('@AminaK')).toHaveLength(1);

    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    await h.app.poll();
    expect(mentioning('@AminaK')).toHaveLength(2);
    expect(mentioning('@bekzod_n')).toHaveLength(1);
  });

  it('does not announce a task that is already in the done state or finished', async () => {
    await seeded();
    assign({ id: 'rev', identifier: 'OPS-5', state: STATES.review });
    assign({ id: 'fin', identifier: 'OPS-6', state: STATES.done });
    assign({ id: 'can', identifier: 'OPS-7', state: STATES.canceled });
    await h.app.poll();
    expect(ops()).toEqual([]);
    // It does not become "new" when it moves on to In Progress later.
    assign({ id: 'rev', identifier: 'OPS-5', state: STATES.progress });
    await h.app.poll();
    expect(ops()).toEqual([]);
  });

  it('announces nothing for an assignee who is in no department or not in people.json', async () => {
    const partial = await createHarness({
      departments: { ...DEPARTMENTS_CONFIG, departments: DEPARTMENTS_CONFIG.departments.filter((d) => d.key === 'finance') },
    });
    await partial.app.poll();
    partial.linear.setIssue(makeIssue({ id: 'n1', identifier: 'OPS-1', assigneeId: LINEAR_IDS.amina }));
    partial.linear.setIssue(makeIssue({ id: 'n2', identifier: 'OPS-2', assigneeId: 'lu-outsider' }));
    partial.tg.reset();

    const summary = await partial.app.newTasks.run();

    expect(summary).toMatchObject({ people: 1, noDepartment: 2, announced: 0 });
    expect(partial.tg.callsOf('sendMessage')).toEqual([]);
    expect(partial.linear.callsOf('listAssignedOpenIssues').map(([id]) => id)).not.toContain(LINEAR_IDS.amina);
  });

  it('tries again at the next poll when the message could not be sent', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9' });
    h.tg.failNext('sendMessage', 500, 'Internal Server Error');
    expect(await h.app.newTasks.run()).toMatchObject({ announced: 0, failures: 1 });
    expect(ops()).toEqual([]);
    expect(await h.app.newTasks.run()).toMatchObject({ announced: 1, failures: 0 });
    expect(ops()).toHaveLength(1);
  });

  it('does not ask again every poll when the bot may not post (403)', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9' });
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was kicked from the supergroup chat');
    await h.app.newTasks.run();
    await h.app.newTasks.run();
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  });

  it('skips a person whose tasks cannot be read and goes on with the others', async () => {
    await seeded();
    assign({ id: 'a1', identifier: 'OPS-1' });
    assign({ id: 'b1', identifier: 'OPS-2' }, LINEAR_IDS.bek);
    h.linear.failNext('listAssignedOpenIssues');
    expect(await h.app.newTasks.run()).toMatchObject({ failures: 1, announced: 1 });
    expect(mentioning('@AminaK')).toEqual([]);
    expect(mentioning('@bekzod_n')).toHaveLength(1);
  });
});

describe('quiet hours', () => {
  // Berlin is on CET (UTC+1) from 25 October 2026.
  it('hold a new task from 22:00 to 08:00 Berlin time and deliver it at the first poll after 08:00', async () => {
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Late assignment' });

    at('2026-10-28T21:00:00Z'); // 22:00 CET
    await h.app.newTasks.run();
    at('2026-10-29T02:00:00Z'); // 03:00
    await h.app.newTasks.run();
    at('2026-10-29T06:59:00Z'); // 07:59
    await h.app.newTasks.run();
    expect(ops()).toEqual([]);
    const amina = (await h.store.findPersonByEmail('amina.karimova@example.org'))!;
    expect((await h.store.seenIssueIds(amina.id)).has('new1')).toBe(false);

    at('2026-10-29T07:00:00Z'); // 08:00 CET
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(1);
    expect(ops()[0]).toContain('OPS-9 Late assignment');

    at('2026-10-29T07:05:00Z');
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(1);
  });

  it('send up to 21:59 and follow summer time', async () => {
    await seeded();
    assign({ id: 'n1', identifier: 'OPS-9' });
    at('2026-07-15T19:59:00Z'); // 21:59 CEST
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(1);

    assign({ id: 'n2', identifier: 'OPS-10' });
    at('2026-07-15T20:00:00Z'); // 22:00 CEST
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(1);
    at('2026-07-16T05:59:00Z'); // 07:59 CEST
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(1);
    at('2026-07-16T06:00:00Z'); // 08:00 CEST
    await h.app.newTasks.run();
    expect(ops()).toHaveLength(2);
  });

  it('still seed silently', async () => {
    assign({ id: 'old1', identifier: 'OPS-1' });
    at('2026-10-28T23:30:00Z');
    await h.app.newTasks.run();
    at('2026-10-29T08:00:00Z');
    await h.app.newTasks.run();
    expect(h.tg.callsOf('sendMessage')).toEqual([]);
  });
});

describe('the buttons of a new-task notice', () => {
  async function announced() {
    await link(h, TG.amina);
    await seeded();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', url: 'https://linear.app/example/issue/OPS-9' });
    await h.app.newTasks.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    h.tg.calls.length = 0;
    return message;
  }

  it('remember whom the notice was for', async () => {
    const message = await announced();
    const owner = await h.store.findMessageOwner(message.chatId, message.messageId);
    expect(owner?.email).toBe('amina.karimova@example.org');
  });

  it('Done, pressed by the assignee, moves the task, comments, rewrites the message and mutes the task', async () => {
    const message = await announced();

    await press(h, TG.amina, message, 'd:new1');

    expect(h.linear.writes).toEqual([
      { kind: 'state', issueId: 'new1', value: 'In Review' },
      { kind: 'comment', issueId: 'new1', value: 'Marked done from Telegram by Amina Karimova.' },
    ]);
    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('✅ Done\nOPS-9 Order the banners\nTeam: Operations\nMoved to In Review in Linear. No more reminders for this task.');
    expect(shown.buttons).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['new1']));
  });

  it('Stop reminding rewrites the message from the stored snapshot, without asking Linear, and removes the buttons', async () => {
    const message = await announced();
    h.linear.calls.length = 0;

    await press(h, TG.amina, message, 'm:new1');

    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('🔕 Reminders are off for this task.\nOPS-9 Order the banners');
    expect(shown.buttons).toEqual([]);
    expect(h.linear.calls).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['new1']));
  });

  it('are refused to anyone but the assignee', async () => {
    const message = await announced();
    await press(h, TG.bek, message, 'm:new1');
    await press(h, TG.bek, message, 'd:new1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Amina can do this.', 'Only Amina can do this.']);
    expect(h.linear.writes).toEqual([]);
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
  });

  it('work for an assignee who never pressed /start, by username, and link them', async () => {
    await seeded();
    assign({ id: 'new2', identifier: 'OPS-10', title: 'Print flyers' }, LINEAR_IDS.bek);
    await h.app.newTasks.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    h.tg.calls.length = 0;

    await press(h, user(TG.bek.id, 'Bek', 'Bekzod_N'), message, 'm:new2');

    expect(h.tg.message(message.chatId, message.messageId).text).toContain('Reminders are off');
    expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBe(TG.bek.id);
  });

  it('keep a stopped task out of the daily reminders as well', async () => {
    const message = await announced();
    await press(h, TG.amina, message, 'm:new1');
    assign({ id: 'new1', identifier: 'OPS-9', dueDate: '2026-10-28' });
    h.tg.reset();
    await h.app.reminders.run();
    expect(ops().filter((t) => t.includes('OPS-9'))).toEqual([]);
  });
});

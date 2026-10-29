import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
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

/** Links Amina, gives her two existing tasks, and lets the first poll seed them. */
async function seededAmina(): Promise<void> {
  await link(h, TG.amina);
  assign({ id: 'old1', identifier: 'OPS-1', title: 'Existing task', dueDate: '2026-11-03' });
  assign({ id: 'old2', identifier: 'OPS-2', title: 'Another existing task' });
  await h.app.poll();
  h.tg.reset();
}

function texts(who = TG.amina): string[] {
  return h.tg.textsTo(who.id);
}

describe('the first poll', () => {
  it('records a person\'s existing tasks without a single message', async () => {
    await link(h, TG.amina);
    assign({ id: 'old1', identifier: 'OPS-1', dueDate: '2026-11-03' });
    assign({ id: 'old2', identifier: 'OPS-2' });
    h.tg.reset();

    await h.app.poll();

    expect(h.tg.callsOf('sendMessage')).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.seenIssueIds(person.id)).toEqual(new Set(['old1', 'old2']));
    expect((await h.store.findPersonByTelegramId(TG.amina.id))!.seededAt).not.toBeNull();
  });

  it('seeds a person who links later on that person\'s own first poll, while others are announced to', async () => {
    await seededAmina();
    await link(h, TG.bek);
    h.tg.reset();
    assign({ id: 'b1', identifier: 'OPS-8', title: 'Bek has this already' }, LINEAR_IDS.bek);
    assign({ id: 'a3', identifier: 'OPS-3', title: 'Fresh for Amina' });

    await h.app.poll();

    expect(texts(TG.bek)).toEqual([]);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('OPS-3 Fresh for Amina');
  });

  it('announces the first task of a person who had none when seeded', async () => {
    await link(h, TG.amina);
    await h.app.poll();
    h.tg.reset();
    assign({ id: 'a1', identifier: 'OPS-1', title: 'First ever' });
    await h.app.poll();
    expect(texts()).toHaveLength(1);
  });
});

describe('a new assignment', () => {
  it('sends one message with the task, its team, its due date and the three buttons', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', dueDate: '2026-11-03', url: 'https://linear.app/example/issue/OPS-9' });

    await h.app.poll();

    expect(texts()).toEqual(['🪿 Honk. New task for you:\nOPS-9 Order the banners\nTeam: Operations\nDue: Tue 3 Nov']);
    const message = h.tg.latestShown(TG.amina.id);
    expect(message.html).toContain('<a href="https://linear.app/example/issue/OPS-9">OPS-9 Order the banners</a>');
    expect(message.buttons).toEqual([
      { text: '✅ Done', data: 'd:new1' },
      { text: '🔕 Stop reminding', data: 'm:new1' },
      { text: 'Open in Linear', url: 'https://linear.app/example/issue/OPS-9' },
    ]);
  });

  it('says "No deadline" for a task without a due date', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Open-ended' });
    await h.app.poll();
    expect(texts()[0]!.split('\n').at(-1)).toBe('No deadline');
  });

  it('sends nothing for the same task at the next poll, nor after a restart', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9' });
    await h.app.poll();
    await h.app.poll();
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: h.now.value });
    await restarted.app.poll();
    expect(texts()).toHaveLength(1);
    expect(restarted.tg.textsTo(TG.amina.id)).toEqual([]);
  });

  it('messages the other linked person when the task is reassigned to them, and does not repeat for the first', async () => {
    await seededAmina();
    await link(h, TG.bek);
    await h.app.poll(); // seeds Bek
    h.tg.reset();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    await h.app.poll();
    expect(texts()).toHaveLength(1);

    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' }, LINEAR_IDS.bek);
    await h.app.poll();
    expect(texts(TG.bek)).toHaveLength(1);
    expect(texts(TG.bek)[0]).toContain('OPS-9 Order the banners');
    expect(texts()).toHaveLength(1);

    // Handed back to Amina later: it is new to her again.
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    await h.app.poll();
    expect(texts()).toHaveLength(2);
    expect(texts(TG.bek)).toHaveLength(1);
  });

  it('does not announce a task that is already in the done state or finished', async () => {
    await seededAmina();
    assign({ id: 'rev', identifier: 'OPS-5', state: STATES.review });
    assign({ id: 'fin', identifier: 'OPS-6', state: STATES.done });
    assign({ id: 'can', identifier: 'OPS-7', state: STATES.canceled });
    await h.app.poll();
    expect(texts()).toEqual([]);
    // It does not become "new" when it moves on to In Progress later.
    assign({ id: 'rev', identifier: 'OPS-5', state: STATES.progress });
    await h.app.poll();
    expect(texts()).toEqual([]);
  });

  it('does not announce tasks of a person who never pressed /start', async () => {
    await seededAmina();
    assign({ id: 'b1', identifier: 'OPS-8' }, LINEAR_IDS.bek);
    await h.app.poll();
    expect(texts(TG.bek)).toEqual([]);
    expect(h.linear.callsOf('listAssignedOpenIssues').every(([id]) => id === LINEAR_IDS.amina)).toBe(true);
  });

  it('tries again at the next poll when the message could not be sent', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9' });
    h.tg.failNext('sendMessage', 500, 'Internal Server Error');
    expect(await h.app.newTasks.run()).toMatchObject({ announced: 0, failures: 1 });
    expect(texts()).toEqual([]);
    expect(await h.app.newTasks.run()).toMatchObject({ announced: 1, failures: 0 });
    expect(texts()).toHaveLength(1);
  });

  it('does not ask again every poll when the person blocked the bot', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9' });
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user');
    await h.app.poll();
    await h.app.poll();
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  });

  it('skips a person whose tasks cannot be read and goes on with the others', async () => {
    await seededAmina();
    await link(h, TG.bek);
    await h.app.poll();
    h.tg.reset();
    assign({ id: 'a1', identifier: 'OPS-1' });
    assign({ id: 'b1', identifier: 'OPS-2' }, LINEAR_IDS.bek);
    h.linear.failNext('listAssignedOpenIssues');
    expect(await h.app.newTasks.run()).toMatchObject({ failures: 1, announced: 1 });
    expect(texts()).toEqual([]);
    expect(texts(TG.bek)).toHaveLength(1);
  });
});

describe('quiet hours', () => {
  // Berlin is on CET (UTC+1) until the last Sunday of October 2026, i.e. in summer 22:00 is 20:00 UTC.
  it('hold a new task from 22:00 to 08:00 Berlin time and deliver it at the first poll after 08:00', async () => {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Late assignment' });

    at('2026-10-28T21:00:00Z'); // 22:00 CET
    await h.app.poll();
    at('2026-10-29T02:00:00Z'); // 03:00
    await h.app.poll();
    at('2026-10-29T06:59:00Z'); // 07:59
    await h.app.poll();
    expect(texts()).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect((await h.store.seenIssueIds(person.id)).has('new1')).toBe(false);

    at('2026-10-29T07:00:00Z'); // 08:00 CET
    await h.app.poll();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('OPS-9 Late assignment');

    at('2026-10-29T07:05:00Z');
    await h.app.poll();
    expect(texts()).toHaveLength(1);
  });

  it('send up to 21:59 and follow summer time', async () => {
    await seededAmina();
    assign({ id: 'n1', identifier: 'OPS-9' });
    at('2026-07-15T19:59:00Z'); // 21:59 CEST
    await h.app.poll();
    expect(texts()).toHaveLength(1);

    assign({ id: 'n2', identifier: 'OPS-10' });
    at('2026-07-15T20:00:00Z'); // 22:00 CEST
    await h.app.poll();
    expect(texts()).toHaveLength(1);
    at('2026-07-16T05:59:00Z'); // 07:59 CEST
    await h.app.poll();
    expect(texts()).toHaveLength(1);
    at('2026-07-16T06:00:00Z'); // 08:00 CEST
    await h.app.poll();
    expect(texts()).toHaveLength(2);
  });

  it('still seed silently', async () => {
    await link(h, TG.amina);
    assign({ id: 'old1', identifier: 'OPS-1' });
    at('2026-10-28T23:30:00Z');
    h.tg.reset();
    await h.app.poll();
    at('2026-10-29T08:00:00Z');
    await h.app.poll();
    expect(texts()).toEqual([]);
  });
});

describe('the buttons of a new-task message', () => {
  async function announced() {
    await seededAmina();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', url: 'https://linear.app/example/issue/OPS-9' });
    await h.app.poll();
    const message = h.tg.latestShown(TG.amina.id);
    h.tg.calls.length = 0;
    return message;
  }

  it('Done moves the task, comments, rewrites the message and mutes the task', async () => {
    const message = await announced();

    await press(h, TG.amina, message, 'd:new1');

    expect(h.linear.writes).toEqual([
      { kind: 'state', issueId: 'new1', value: 'In Review' },
      { kind: 'comment', issueId: 'new1', value: 'Marked done from Telegram by Amina Karimova.' },
    ]);
    const shown = h.tg.message(TG.amina.id, message.messageId);
    expect(shown.text).toBe('✅ Done\nOPS-9 Order the banners\nTeam: Operations\nMoved to In Review in Linear. No more reminders for this task.');
    expect(shown.buttons).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['new1']));
  });

  it('Stop reminding rewrites the message from the stored snapshot, without asking Linear, and keeps Open in Linear', async () => {
    const message = await announced();
    h.linear.calls.length = 0;

    await press(h, TG.amina, message, 'm:new1');

    const shown = h.tg.message(TG.amina.id, message.messageId);
    expect(shown.text).toBe('🔕 Reminders are off for this task.\nOPS-9 Order the banners');
    expect(shown.buttons).toEqual([{ text: 'Open in Linear', url: 'https://linear.app/example/issue/OPS-9' }]);
    expect(h.linear.calls).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['new1']));
  });

  it('a stopped task gets no daily reminder either', async () => {
    const message = await announced();
    await press(h, TG.amina, message, 'm:new1');
    assign({ id: 'new1', identifier: 'OPS-9', dueDate: '2026-10-28' });
    h.tg.reset();
    await h.app.reminders.run();
    expect(texts()).toEqual([]);
  });
});

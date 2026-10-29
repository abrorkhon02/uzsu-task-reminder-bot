import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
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
import type { ShownMessage } from '../helpers/telegram';

// Wednesday 28 October 2026, 09:00 in Berlin.
let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

function nextDay(): void {
  h.now.value = new Date(h.now.value.getTime() + 24 * 60 * 60 * 1000);
}

function ops(): string[] {
  return h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
}

async function snoozes(): Promise<string[]> {
  const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
  return (await h.store.listSnoozes(amina.id, '2099-12-31')).map((s) => `${s.issueId}@${s.sendOn}`);
}

/** The reminder for the issue, due in three days, as the group shows it. */
async function reminded(over: Partial<Parameters<typeof makeIssue>[0]> = {}): Promise<ShownMessage> {
  assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', url: 'https://linear.app/example/issue/OPS-1', ...over });
  await h.app.reminders.run();
  const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
  h.tg.reset();
  return message;
}

describe('Got it', () => {
  it('shrinks the message to one line without buttons, changes nothing in Linear, and keeps the mute list empty', async () => {
    const message = await reminded();

    await press(h, TG.amina, message, 'g:i1');

    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('👍 Amina saw it: OPS-1 Book the hall · Sat 31 Oct');
    expect(shown.html).toContain('<a href="https://linear.app/example/issue/OPS-1">OPS-1 Book the hall</a>');
    expect(shown.buttons).toEqual([]);
    expect(h.linear.writes).toEqual([]);
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(amina.id)).toEqual(new Set());
    expect(await snoozes()).toEqual([]);
  });

  it('leaves the next scheduled reminder in place', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'g:i1');
    h.tg.reset();

    h.now.value = new Date('2026-10-31T08:00:00.000Z'); // the due date, 09:00
    await h.app.reminders.run();

    expect(ops()).toEqual(['🪿 HONK. Due today\nAmina\nOPS-1 Book the hall\nTeam: Operations\nDue: Sat 31 Oct']);
  });

  it('shows no date when Linear does not answer, and no deadline for a task without one', async () => {
    const message = await reminded();
    h.linear.failNext('getIssue');
    await press(h, TG.amina, message, 'g:i1');
    expect(h.tg.message(message.chatId, message.messageId).text).toBe('👍 Amina saw it: OPS-1 Book the hall');

    assign({ id: 'new1', identifier: 'OPS-2', title: 'Open-ended' });
    await h.app.poll(); // seeds
    assign({ id: 'new2', identifier: 'OPS-3', title: 'Also open-ended' });
    await h.app.poll();
    const notice = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.amina, notice, 'g:new2');
    expect(h.tg.message(notice.chatId, notice.messageId).text).toBe('👍 Amina saw it: OPS-3 Also open-ended · no deadline');
  });

  it('is refused to anyone but the assignee, and the message stays as it was', async () => {
    const message = await reminded();
    await press(h, TG.bek, message, 'g:i1');
    expect(h.tg.answers.at(-1)).toEqual({ text: 'Only Amina can do this.', alert: false });
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    expect(h.tg.message(message.chatId, message.messageId).buttons).toHaveLength(4);
  });
});

describe('Tomorrow', () => {
  it('shrinks the message to one line without buttons and schedules one reminder for the next Berlin day', async () => {
    const message = await reminded();

    await press(h, TG.amina, message, 'z:i1');

    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('💤 Amina snoozed OPS-1 Book the hall until tomorrow');
    expect(shown.buttons).toEqual([]);
    expect(await snoozes()).toEqual(['i1@2026-10-29']);
    expect(h.linear.writes).toEqual([]);
  });

  it('sends exactly one message the next day, with the usual body, and none the day after', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'z:i1');
    h.tg.reset();

    nextDay();
    await h.app.reminders.run();
    await h.app.reminders.run();

    expect(ops()).toEqual(['🪿 Honk. Snoozed from yesterday:\nAmina\nOPS-1 Book the hall\nTeam: Operations\nDue: Sat 31 Oct']);
    const sent = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(sent.payload.disable_notification).toBe(true);
    expect(h.tg.message(GROUP.chatId, sent.messageId!).buttons).toHaveLength(4);
    expect(await snoozes()).toEqual([]);

    h.tg.reset();
    nextDay();
    await h.app.reminders.run();
    expect(ops()).toEqual([]);
  });

  it('is not repeated when the day\'s run is repeated after a failure', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'z:i1');
    h.tg.reset();
    nextDay();
    h.tg.failNext('sendMessage', 500, 'Internal Server Error');
    expect((await h.app.reminders.run()).failures).toBe(1);
    expect(await snoozes()).toEqual(['i1@2026-10-29']);
    await h.app.reminders.run();
    await h.app.reminders.run();
    expect(ops()).toHaveLength(1);
  });

  it('collapses with a reminder the task has the same day: only that one is sent', async () => {
    // A new task due tomorrow: snoozed today, due tomorrow.
    assign({ id: 'old', identifier: 'OPS-1', title: 'Existing' });
    await h.app.poll();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', dueDate: '2026-10-29' });
    await h.app.poll();
    const notice = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.amina, notice, 'z:new1');
    expect(await snoozes()).toEqual(['new1@2026-10-29']);
    h.tg.reset();

    nextDay();
    await h.app.reminders.run();

    expect(ops()).toEqual(['🪿 HONK. Due today\nAmina\nOPS-9 Order the banners\nTeam: Operations\nDue: Thu 29 Oct']);
    expect(await snoozes()).toEqual([]);
  });

  it('sends nothing when the task is done by then', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'z:i1');
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', state: STATES.done });
    h.tg.reset();
    nextDay();
    await h.app.reminders.run();
    expect(ops()).toEqual([]);
    expect(await snoozes()).toEqual([]);
  });

  it('sends nothing when the task is in the done state, closed, muted or reassigned by then', async () => {
    for (const change of ['review', 'canceled', 'muted', 'reassigned'] as const) {
      const harness = await createHarness();
      await link(harness, TG.amina);
      harness.linear.setIssue(
        makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31', assigneeId: LINEAR_IDS.amina }),
      );
      await harness.app.reminders.run();
      const message = harness.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
      await press(harness, TG.amina, message, 'z:i1');
      const amina = (await harness.store.findPersonByTelegramId(TG.amina.id))!;
      const base = { id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31' };
      if (change === 'review') harness.linear.setIssue(makeIssue({ ...base, assigneeId: LINEAR_IDS.amina, state: STATES.review }));
      if (change === 'canceled') harness.linear.setIssue(makeIssue({ ...base, assigneeId: LINEAR_IDS.amina, state: STATES.canceled }));
      if (change === 'muted') await harness.store.muteIssue(amina.id, 'i1', 'STOPPED');
      if (change === 'reassigned') harness.linear.setIssue(makeIssue({ ...base, assigneeId: LINEAR_IDS.bek }));
      harness.tg.reset();
      harness.now.value = new Date(harness.now.value.getTime() + 24 * 60 * 60 * 1000);

      await harness.app.reminders.run();

      const aminaPosts = harness.tg.textsIn(GROUP.chatId, GROUP.opsTopic).filter((t) => t.split('\n')[1] === 'Amina');
      expect(aminaPosts, change).toEqual([]);
      expect(await harness.store.listSnoozes(amina.id, '2099-12-31'), change).toEqual([]);
    }
  });

  it('a second press on another reminder of the same task replaces the first snooze', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'z:i1');
    nextDay();
    await h.app.reminders.run();
    const again = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.amina, again, 'z:i1');
    expect(await snoozes()).toEqual(['i1@2026-10-30']);
    h.tg.reset();
    nextDay();
    await h.app.reminders.run();
    expect(ops()).toHaveLength(1);
    expect(ops()[0]).toContain('Snoozed from yesterday:');
  });

  it('is refused to anyone but the assignee, and schedules nothing', async () => {
    const message = await reminded();
    await press(h, TG.bek, message, 'z:i1');
    expect(h.tg.answers.at(-1)).toEqual({ text: 'Only Amina can do this.', alert: false });
    expect(await snoozes()).toEqual([]);
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
  });
});

describe('Done and Stop for this task in the new layout', () => {
  it('are refused to anyone but the assignee', async () => {
    const message = await reminded();
    await press(h, TG.bek, message, 'd:i1');
    await press(h, TG.bek, message, 'm:i1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Amina can do this.', 'Only Amina can do this.']);
    expect(h.linear.writes).toEqual([]);
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
  });

  it('Done still moves the task, comments and edits the message', async () => {
    const message = await reminded();
    await press(h, TG.amina, message, 'd:i1');
    expect(h.linear.writes.map((w) => w.kind)).toEqual(['state', 'comment']);
    expect(h.tg.message(message.chatId, message.messageId).buttons).toEqual([]);
  });
});

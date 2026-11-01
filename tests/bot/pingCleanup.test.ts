import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DELETE_WINDOW_MS } from '../../src/services/pings';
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

// Wednesday 28 October 2026, 09:00 in Berlin (CET).
const TODAY = '2026-10-28';
const END_OF_DAY = new Date('2026-10-28T22:59:00.000Z'); // 23:59 Berlin
const NEXT_MIDNIGHT = new Date('2026-10-28T23:00:00.000Z'); // 00:00 on 29 October

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

/** A reminder for Amina; returns the group message and the id of her private ping. */
async function reminded(harness: Harness = h): Promise<{ group: ShownMessage; pingId: number }> {
  harness.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: TODAY, assigneeId: LINEAR_IDS.amina }));
  await harness.app.reminders.run();
  const group = harness.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
  const ping = harness.tg.messagesTo(TG.amina.id).at(-1)!;
  harness.tg.reset();
  return { group, pingId: ping.messageId! };
}

function pingDeletes(harness: Harness = h): number[] {
  return harness.tg
    .callsOf('deleteMessage')
    .filter((c) => c.payload.chat_id === TG.amina.id)
    .map((c) => c.payload.message_id as number);
}

async function pingRow(group: ShownMessage) {
  return h.store.takePing(group.chatId, group.messageId);
}

describe('the ping goes when the assignee handles the group message', () => {
  it.each([
    ['Done', 'd:i1'],
    ['Got it', 'g:i1'],
    ['Tomorrow', 'z:i1'],
    ['Stop for this task', 'm:i1'],
  ])('%s', async (_name, data) => {
    const { group, pingId } = await reminded();

    await press(h, TG.amina, group, data);

    expect(pingDeletes()).toEqual([pingId]);
    expect(await pingRow(group)).toBeNull();
    // The group message was handled all the same.
    expect(h.tg.message(group.chatId, group.messageId).buttons).toEqual([]);
  });

  it('but not when someone else presses: the ping stays', async () => {
    const { group, pingId } = await reminded();
    await press(h, TG.bek, group, 'd:i1');
    await press(h, TG.bek, group, 'z:i1');
    expect(pingDeletes()).toEqual([]);
    expect(await pingRow(group)).toMatchObject({ messageId: pingId });
  });

  it('a delete that fails does not break the button, and the row is gone', async () => {
    const { group } = await reminded();
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message to delete not found', TG.amina.id);

    await press(h, TG.amina, group, 'd:i1');

    expect(h.linear.writes.map((w) => w.kind)).toEqual(['state', 'comment']);
    expect(h.tg.message(group.chatId, group.messageId).text).toContain('Done');
    expect(h.tg.answers.at(-1)!.text).toBe('Marked as done in Linear.');
    expect(h.logs.join('')).toContain('ping_delete_failed');
    expect(await pingRow(group)).toBeNull();
  });

  it('on an older message whose ping is already gone: nothing to delete, the action still works', async () => {
    const { group } = await reminded();
    await pingRow(group); // takes the row, as an earlier cleanup would have
    await press(h, TG.amina, group, 'g:i1');
    expect(pingDeletes()).toEqual([]);
    expect(h.tg.message(group.chatId, group.messageId).text).toContain('saw it');
  });
});

describe('the ping goes at the end of its Berlin day', () => {
  it('not at 23:59, at the first poll after midnight', async () => {
    const { group, pingId } = await reminded();

    h.now.value = END_OF_DAY;
    await h.app.poll();
    expect(pingDeletes()).toEqual([]);

    h.now.value = NEXT_MIDNIGHT;
    await h.app.poll();
    expect(pingDeletes()).toEqual([pingId]);
    expect(await pingRow(group)).toBeNull();

    await h.app.poll();
    expect(pingDeletes()).toEqual([pingId]);
  });

  it('still works after a restart: a new process with the same database deletes it', async () => {
    const { pingId } = await reminded();
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: NEXT_MIDNIGHT });

    await restarted.app.poll();

    expect(pingDeletes(restarted)).toEqual([pingId]);
  });

  it('logs and drops a ping whose delete fails, without trying again', async () => {
    const { group } = await reminded();
    h.now.value = NEXT_MIDNIGHT;
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message to delete not found', TG.amina.id);

    const summary = await h.app.pings.run();
    await h.app.pings.run();

    expect(summary).toEqual({ deleted: 0, dropped: 0, failed: 1 });
    expect(h.logs.join('')).toContain('ping_delete_failed');
    expect(h.tg.calls.filter((c) => c.method === 'deleteMessage' && c.payload.chat_id === TG.amina.id)).toHaveLength(1);
    expect(await pingRow(group)).toBeNull();
  });

  it('only drops a ping older than the 48 hours Telegram allows', async () => {
    const { group } = await reminded();
    h.now.value = new Date(new Date('2026-10-28T08:00:00.000Z').getTime() + DELETE_WINDOW_MS + 60 * 1000);

    const summary = await h.app.pings.run();

    expect(summary).toEqual({ deleted: 0, dropped: 1, failed: 0 });
    expect(pingDeletes()).toEqual([]);
    expect(await pingRow(group)).toBeNull();
  });

  it('leaves the pings of today alone', async () => {
    const { group, pingId } = await reminded();
    h.now.value = new Date('2026-10-28T20:00:00.000Z'); // 21:00
    await h.app.pings.run();
    expect(pingDeletes()).toEqual([]);
    expect(await pingRow(group)).toMatchObject({ messageId: pingId });
  });
});

describe('the ping goes with its group message when that is removed', () => {
  it('a newer message about the same task replaces the older one, so one ping is left', async () => {
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-29', assigneeId: LINEAR_IDS.amina }));
    h.now.value = new Date('2026-10-26T08:00:00.000Z');
    await h.app.reminders.run();
    const earlier = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    const earlierPing = h.tg.messagesTo(TG.amina.id).at(-1)!.messageId!;
    h.tg.reset();

    h.now.value = new Date('2026-10-29T08:00:00.000Z');
    await h.app.reminders.run();
    const later = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    const laterPing = h.tg.messagesTo(TG.amina.id).at(-1)!.messageId!;

    expect(pingDeletes()).toEqual([earlierPing]);
    expect(await h.store.takePing(earlier.chatId, earlier.messageId)).toBeNull();
    expect(await h.store.takePing(later.chatId, later.messageId)).toMatchObject({ messageId: laterPing });
  });

  it('a task that closed in Linear takes its ping with the message, once the removal is final', async () => {
    const { group, pingId } = await reminded();
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: TODAY, assigneeId: LINEAR_IDS.amina, state: STATES.done }));
    h.tg.failNext('deleteMessage', 500, 'Internal Server Error', GROUP.chatId);

    await h.app.honks.sweep();
    expect(pingDeletes()).toEqual([]);
    expect((await h.store.listPingsSentBefore(new Date('2099-01-01T00:00:00Z'))).map((ping) => ping.messageId)).toEqual([pingId]);

    await h.app.honks.sweep();
    expect(pingDeletes()).toEqual([pingId]);
    expect(await pingRow(group)).toBeNull();
  });
});

describe('no row', () => {
  it('is kept for a person without a Telegram id, whose group post goes out without a ping', async () => {
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', title: 'Bek task', dueDate: TODAY, assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    const group = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    expect(await pingRow(group)).toBeNull();
    // Nothing for the cleanup to do either.
    h.now.value = NEXT_MIDNIGHT;
    expect(await h.app.pings.run()).toEqual({ deleted: 0, dropped: 0, failed: 0 });
  });

  it('is kept for a ping that could not be sent', async () => {
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: TODAY, assigneeId: LINEAR_IDS.amina }));
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', TG.amina.id);
    await h.app.reminders.run();
    const group = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    expect(await pingRow(group)).toBeNull();
  });
});

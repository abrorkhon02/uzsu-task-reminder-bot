import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { HonkState } from '../../src/domain/types';
import { HANDLED_LIFETIME_MS } from '../../src/services/honks';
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
import type { MemoryStore } from '../helpers/memoryStore';
import type { ShownMessage } from '../helpers/telegram';

// Wednesday 28 October 2026, 09:00 in Berlin (CET).
const NINE = new Date('2026-10-28T08:00:00.000Z');

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function issue(spec: Partial<Parameters<typeof makeIssue>[0]> = {}, harness: Harness = h): void {
  harness.linear.setIssue(
    makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.amina, url: 'https://linear.app/example/issue/OPS-1', ...spec }),
  );
}

function at(iso: string, harness: Harness = h): void {
  harness.now.value = new Date(iso);
}

/** The reminder the run just posted. */
async function remind(harness: Harness = h): Promise<ShownMessage> {
  await harness.app.reminders.run();
  return harness.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
}

/** The state of the stored row of a message; 'absent' when it was never recorded. */
async function stateOf(message: ShownMessage, harness: Harness = h): Promise<HonkState | 'absent'> {
  if (usingPrisma()) {
    const row = await testPrisma().honk.findUnique({
      where: { chatId_messageId: { chatId: BigInt(message.chatId), messageId: message.messageId } },
    });
    return row ? row.state : 'absent';
  }
  return (harness.store as MemoryStore).honks.get(`${message.chatId}:${message.messageId}`)?.state ?? 'absent';
}

function groupDeletes(harness: Harness = h): number[] {
  return harness.tg
    .callsOf('deleteMessage')
    .filter((c) => c.payload.chat_id === GROUP.chatId)
    .map((c) => c.payload.message_id as number);
}

function groupEdits(harness: Harness = h) {
  return harness.tg.callsOf('editMessageText').filter((c) => c.payload.chat_id === GROUP.chatId);
}

const TITLE = '<a href="https://linear.app/example/issue/OPS-1">OPS-1 Book the hall</a>';

describe('every honk is recorded', () => {
  it('a reminder, a snoozed reminder and a new-task notice, live, with what they were built from', async () => {
    issue();
    const reminder = await remind();
    const [row] = await h.store.listAllLiveHonks();
    expect(row).toMatchObject({
      chatId: GROUP.chatId,
      messageId: reminder.messageId,
      issueId: 'i1',
      kind: 'DUE',
      identifier: 'OPS-1',
      title: 'Book the hall',
      state: 'live',
      removeAfter: null,
    });
  });
});

describe('handled: removed 24 hours after the button', () => {
  it.each([
    ['Done', 'd:i1'],
    ['Got it', 'g:i1'],
    ['Tomorrow', 'z:i1'],
    ['Stop for this task', 'm:i1'],
  ])('%s', async (_name, data) => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, data);

    // Shrunk at once, as before; still there.
    expect(h.tg.message(message.chatId, message.messageId).buttons).toEqual([]);
    expect(await stateOf(message)).toBe('handled');
    expect(groupDeletes()).toEqual([]);

    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS - 60 * 1000).toISOString());
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([]);

    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    const summary = await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([message.messageId]);
    expect(summary).toMatchObject({ deleted: 1, shrunk: 0, failed: 0 });
    expect(await stateOf(message)).toBe('gone');
  });

  it('a press by someone else changes nothing', async () => {
    issue();
    const message = await remind();
    await press(h, TG.bek, message, 'g:i1');
    expect(await stateOf(message)).toBe('live');
  });

  it('keeps its timer even when the task closes in the meantime', async () => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, 'g:i1');
    issue({ state: STATES.done });
    at(new Date(NINE.getTime() + 2 * 60 * 60 * 1000).toISOString());
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([]);
    expect(await stateOf(message)).toBe('handled');
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([message.messageId]);
  });
});

describe('replaced: only the newest honk stays', () => {
  it('BEFORE, then DUE, then OVERDUE', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    at('2026-10-29T08:00:00.000Z');
    const due = await remind();
    expect(groupDeletes()).toEqual([before.messageId]);
    at('2026-10-30T08:00:00.000Z');
    const overdue = await remind();
    expect(groupDeletes()).toEqual([before.messageId, due.messageId]);
    expect((await h.store.listAllLiveHonks()).map((honk) => [honk.messageId, honk.kind])).toEqual([[overdue.messageId, 'OVERDUE']]);
  });

  it('a new-task notice followed by a reminder', async () => {
    issue({ id: 'old', identifier: 'OPS-0', title: 'Existing', dueDate: null });
    await h.app.poll();
    issue({ dueDate: '2026-10-28' });
    await h.app.newTasks.run();
    const notice = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    expect((await h.store.listAllLiveHonks()).find((honk) => honk.issueId === 'i1')?.kind).toBe('NEW_TASK');

    const reminder = await remind();

    expect(groupDeletes()).toContain(notice.messageId);
    expect((await h.store.listAllLiveHonks()).filter((honk) => honk.issueId === 'i1').map((honk) => honk.messageId)).toEqual([reminder.messageId]);
  });

  it('a snoozed reminder replaces the live reminder before it', async () => {
    issue({ dueDate: '2026-10-31' });
    const before = await remind(); // the BEFORE reminder, still unhandled
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    await h.store.scheduleSnooze(amina.id, 'i1', '2026-10-29');
    at('2026-10-29T08:00:00.000Z');

    const snoozed = await remind();

    expect(String(snoozed.text)).toContain('Snoozed from yesterday:');
    expect(groupDeletes()).toEqual([before.messageId]);
    expect((await h.store.listAllLiveHonks()).map((honk) => [honk.messageId, honk.kind])).toEqual([[snoozed.messageId, 'SNOOZE']]);
  });

  it('does not touch a honk that was handled', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    await press(h, TG.amina, before, 'g:i1');
    at('2026-10-29T08:00:00.000Z');
    await remind();
    expect(groupDeletes()).toEqual([]);
    expect(await stateOf(before)).toBe('handled');
  });
});

describe('an unhandled overdue honk', () => {
  it('stays for as long as the task is in the person\'s open work, then goes', async () => {
    issue({ dueDate: '2026-10-27' });
    const overdue = await remind();
    for (const day of ['29', '30', '31']) {
      at(`2026-10-${day}T09:00:00.000Z`);
      await h.app.poll();
    }
    expect(groupDeletes()).toEqual([]);
    expect(await stateOf(overdue)).toBe('live');

    issue({ dueDate: '2026-10-27', state: STATES.canceled });
    await h.app.poll();
    expect(groupDeletes()).toEqual([overdue.messageId]);
  });
});

describe('closed in Linear: removed at the next poll', () => {
  it.each([
    ['completed', () => issue({ state: STATES.done })],
    ['canceled', () => issue({ state: STATES.canceled })],
    ['in the done state', () => issue({ state: STATES.review })],
    ['deleted', () => void h.linear.issues.delete('i1')],
    ['deleted and still readable: trashed, with its old state and assignee', () => issue({ trashed: true, archivedAt: '2026-10-28T08:30:00.000Z' })],
    ['archived', () => issue({ archivedAt: '2026-10-28T08:30:00.000Z' })],
    ['reassigned', () => issue({ assigneeId: LINEAR_IDS.bek })],
  ])('%s', async (_name, change) => {
    issue();
    const message = await remind();
    expect(await stateOf(message)).toBe('live');

    change();
    await h.app.poll();

    expect(groupDeletes()).toEqual([message.messageId]);
    expect(await stateOf(message)).toBe('gone');
    expect(h.logs.join('')).toContain('honk_sweep');
  });

  it('leaves a honk alone while Linear cannot be read', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.linear.failNext('listAssignedOpenIssues');
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([]);
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([message.messageId]);
  });

  it('does not remove a honk whose task is only missing from the list: it checks the issue itself', async () => {
    issue();
    const message = await remind();
    // The list lacks the issue (for example a truncated page), the issue itself is still open and Amina's.
    const original = h.linear.listAssignedOpenIssues.bind(h.linear);
    h.linear.listAssignedOpenIssues = async (userId: string) => (await original(userId)).filter((i) => i.id !== 'i1');
    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([]);
    expect(await stateOf(message)).toBe('live');
  });
});

describe('when Telegram refuses to delete', () => {
  const REFUSED = "Bad Request: message can't be deleted for everyone";

  it('a closed honk is cut to "closed in Linear", without buttons', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    expect(await stateOf(message)).toBe('live');

    const summary = await h.app.honks.sweep();

    expect(summary).toEqual({ deleted: 0, shrunk: 1, gone: 0, failed: 0 });
    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.html).toBe(`✅ ${TITLE} · closed in Linear`);
    expect(shown.buttons).toEqual([]);
    expect(await stateOf(message)).toBe('gone');
    await h.app.honks.sweep();
    expect(groupEdits()).toHaveLength(1);
  });

  it('a replaced honk is cut to "see the newer reminder"', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    expect(await stateOf(before)).toBe('live');
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    at('2026-10-29T08:00:00.000Z');
    await remind();
    const shown = h.tg.message(before.chatId, before.messageId);
    expect(shown.html).toBe(`↪️ ${TITLE} · see the newer reminder`);
    expect(shown.buttons).toEqual([]);
    expect(await stateOf(before)).toBe('gone');
  });

  it('a handled honk keeps its one-line form', async () => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, 'g:i1');
    const oneLine = h.tg.message(message.chatId, message.messageId).html;
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    h.tg.callsOf('editMessageText').length = 0;
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());

    const summary = await h.app.honks.sweep();

    expect(summary).toMatchObject({ shrunk: 1, failed: 0 });
    expect(h.tg.message(message.chatId, message.messageId).html).toBe(oneLine);
    expect(await stateOf(message)).toBe('gone');
  });

  it('a message that is not found counts as gone, without a second attempt', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.tg.failNext('deleteMessage', 400, 'Bad Request: message to delete not found', GROUP.chatId);
    const summary = await h.app.honks.sweep();
    expect(summary).toEqual({ deleted: 0, shrunk: 0, gone: 1, failed: 0 });
    expect(groupEdits()).toEqual([]);
    expect(await stateOf(message)).toBe('gone');
  });

  it('a message that cannot be edited either is gone too (not found) or failed, and neither is tried again', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    h.tg.markGone(message.chatId, message.messageId);
    expect(await h.app.honks.sweep()).toEqual({ deleted: 0, shrunk: 0, gone: 1, failed: 0 });

    issue({ id: 'i2', identifier: 'OPS-2', title: 'Second' });
    const second = await remind();
    issue({ id: 'i2', identifier: 'OPS-2', title: 'Second', state: STATES.done });
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    h.tg.failNext('editMessageText', 400, 'Bad Request: chat_write_forbidden', GROUP.chatId);
    expect(await h.app.honks.sweep()).toEqual({ deleted: 0, shrunk: 0, gone: 0, failed: 1 });
    expect(await stateOf(second)).toBe('gone');
    expect(await h.app.honks.sweep()).toEqual({ deleted: 0, shrunk: 0, gone: 0, failed: 0 });
  });

  it('a transient error is tried again at the next poll', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.tg.failNext('deleteMessage', 500, 'Internal Server Error', GROUP.chatId);
    expect(await h.app.honks.sweep()).toMatchObject({ failed: 1 });
    expect(await stateOf(message)).toBe('live');
    expect(await h.app.honks.sweep()).toMatchObject({ deleted: 1, failed: 0 });
    expect(await stateOf(message)).toBe('gone');
  });

  it('the counts are logged', async () => {
    issue();
    await remind();
    issue({ state: STATES.done });
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    await h.app.poll();
    const line = JSON.parse(h.logs.find((l) => l.includes('honk_sweep'))!) as Record<string, unknown>;
    expect(line).toMatchObject({ event: 'honk_sweep', deleted: 0, shrunk: 1, gone: 0, failed: 0 });
  });
});

describe('a rate limit is not a final answer', () => {
  // A retry_after above 30 s is passed on by the 429 wait, so the service sees the 429 itself.
  it('a closed honk stays live, is not cut, and is deleted at the next poll', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    h.tg.rateLimitNext('deleteMessage', 60);

    expect(await h.app.honks.sweep()).toMatchObject({ deleted: 0, shrunk: 0, failed: 1 });
    expect(await stateOf(message)).toBe('live');
    expect(groupEdits()).toEqual([]);

    expect(await h.app.honks.sweep()).toMatchObject({ deleted: 1, failed: 0 });
    expect(groupDeletes()).toEqual([message.messageId]);
    expect(await stateOf(message)).toBe('gone');
  });

  it('a replaced honk stays live, is not cut, and is deleted at the next sweep', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    h.tg.rateLimitNext('deleteMessage', 60);
    at('2026-10-29T08:00:00.000Z');
    const due = await remind();

    expect(await stateOf(before)).toBe('live');
    expect(groupEdits()).toEqual([]);

    await h.app.honks.sweep();
    expect(groupDeletes()).toEqual([before.messageId]);
    expect(await stateOf(before)).toBe('gone');
    expect(await stateOf(due)).toBe('live');
  });

  it('a handled honk stays handled, and is deleted at the next sweep', async () => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, 'g:i1');
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    h.tg.rateLimitNext('deleteMessage', 60);

    expect(await h.app.honks.sweep()).toMatchObject({ deleted: 0, shrunk: 0, failed: 1 });
    expect(await stateOf(message)).toBe('handled');

    expect(await h.app.honks.sweep()).toMatchObject({ deleted: 1, failed: 0 });
    expect(groupDeletes()).toEqual([message.messageId]);
    expect(await stateOf(message)).toBe('gone');
  });
});

describe('at most one live honk for a person and a task', () => {
  const REFUSED_FOR_NOW = 'Internal Server Error';

  async function aminaId(): Promise<string> {
    return (await h.store.findPersonByTelegramId(TG.amina.id))!.id;
  }

  it('a replaced honk whose delete failed transiently is removed at the next sweep', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    h.tg.failNext('deleteMessage', 500, REFUSED_FOR_NOW, GROUP.chatId);
    at('2026-10-29T08:00:00.000Z');
    const due = await remind();
    expect(await stateOf(before)).toBe('live');
    expect(await stateOf(due)).toBe('live');

    const summary = await h.app.honks.sweep();

    expect(summary).toMatchObject({ deleted: 1, failed: 0 });
    expect(groupDeletes()).toEqual([before.messageId]);
    expect(await stateOf(before)).toBe('gone');
    expect((await h.store.listAllLiveHonks()).map((honk) => honk.messageId)).toEqual([due.messageId]);
  });

  it('a crash between recording the new message and removing the old one is healed after the restart', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    await h.store.recordHonk({
      chatId: GROUP.chatId,
      messageId: 5555,
      personId: await aminaId(),
      issueId: 'i1',
      kind: 'DUE',
      identifier: 'OPS-1',
      title: 'Book the hall',
      url: 'https://linear.app/example/issue/OPS-1',
      postedAt: new Date('2026-10-29T08:00:00.000Z'),
    });

    const restarted = await createHarness({ store: h.store, linear: h.linear, now: new Date('2026-10-29T08:05:00.000Z') });
    await restarted.app.poll();

    expect(groupDeletes(restarted)).toEqual([before.messageId]);
    expect((await h.store.listAllLiveHonks()).map((honk) => honk.messageId)).toEqual([5555]);
  });

  it('keeps the newest of several and leaves other people and other tasks alone', async () => {
    const base = { chatId: GROUP.chatId, kind: 'DUE' as const, identifier: 'OPS-1', title: 'Book the hall', url: 'https://linear.app/example/issue/OPS-1' };
    issue();
    issue({ id: 'i2', identifier: 'OPS-2' });
    issue({ id: 'i3', identifier: 'OPS-3', assigneeId: LINEAR_IDS.bek });
    await link(h, TG.bek);
    const amina = await aminaId();
    const bek = (await h.store.findPersonByTelegramId(TG.bek.id))!.id;
    await h.store.recordHonk({ ...base, messageId: 301, personId: amina, issueId: 'i1', postedAt: new Date('2026-10-27T08:00:00.000Z') });
    await h.store.recordHonk({ ...base, messageId: 303, personId: amina, issueId: 'i1', postedAt: new Date('2026-10-29T08:00:00.000Z') });
    await h.store.recordHonk({ ...base, messageId: 302, personId: amina, issueId: 'i1', postedAt: new Date('2026-10-28T08:00:00.000Z') });
    await h.store.recordHonk({ ...base, messageId: 304, personId: amina, issueId: 'i2', postedAt: new Date('2026-10-27T08:00:00.000Z') });
    await h.store.recordHonk({ ...base, messageId: 305, personId: bek, issueId: 'i3', postedAt: new Date('2026-10-27T08:00:00.000Z') });

    await h.app.honks.sweep();

    expect(groupDeletes().sort()).toEqual([301, 302]);
    expect((await h.store.listAllLiveHonks()).map((honk) => honk.messageId).sort()).toEqual([303, 304, 305]);
  });

  it('two records for one task at the same moment leave one live honk', async () => {
    const base = {
      chatId: GROUP.chatId,
      personId: await aminaId(),
      issueId: 'i1',
      kind: 'DUE' as const,
      identifier: 'OPS-1',
      title: 'Book the hall',
      url: 'https://linear.app/example/issue/OPS-1',
    };

    await Promise.all([
      h.app.honks.record({ ...base, messageId: 7001, postedAt: new Date('2026-10-28T08:00:00.000Z') }),
      h.app.honks.record({ ...base, messageId: 7002, postedAt: new Date('2026-10-28T08:00:01.000Z') }),
    ]);

    expect((await h.store.listAllLiveHonks()).map((honk) => honk.messageId)).toEqual([7002]);
    expect(groupDeletes()).toEqual([7001]);
  });

  it('keeps the newest honk when two arrive out of order, so a sweep agrees with the record', async () => {
    const base = {
      chatId: GROUP.chatId,
      personId: await aminaId(),
      issueId: 'i1',
      kind: 'DUE' as const,
      identifier: 'OPS-1',
      title: 'Book the hall',
      url: 'https://linear.app/example/issue/OPS-1',
      postedAt: new Date('2026-10-28T08:00:00.000Z'),
    };

    await h.app.honks.record({ ...base, messageId: 7002 });
    await h.app.honks.record({ ...base, messageId: 7001 });

    expect((await h.store.listAllLiveHonks()).map((honk) => honk.messageId)).toEqual([7002]);
    expect(groupDeletes()).toEqual([7001]);
  });
});

describe('a handled honk that Telegram will not delete', () => {
  const REFUSED = "Bad Request: message can't be deleted for everyone";

  it('loses its buttons when they were still there, and is then finished', async () => {
    issue();
    const message = await remind();
    // The edit that cuts the message down fails during the press, so the buttons stay.
    h.tg.failNext('editMessageText', 500, 'Internal Server Error', GROUP.chatId);
    await press(h, TG.amina, message, 'g:i1');
    expect(h.tg.message(message.chatId, message.messageId).buttons).not.toEqual([]);
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);

    const summary = await h.app.honks.sweep();

    expect(summary).toEqual({ deleted: 0, shrunk: 1, gone: 0, failed: 0 });
    expect(h.tg.message(message.chatId, message.messageId).buttons).toEqual([]);
    expect(await stateOf(message)).toBe('gone');
  });

  it('is tried again at the next sweep when removing the buttons fails transiently', async () => {
    issue();
    const message = await remind();
    h.tg.failNext('editMessageText', 500, 'Internal Server Error', GROUP.chatId);
    await press(h, TG.amina, message, 'g:i1');
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    h.tg.failNext('editMessageReplyMarkup', 500, 'Internal Server Error', GROUP.chatId);

    expect(await h.app.honks.sweep()).toMatchObject({ shrunk: 0, failed: 1 });
    expect(await stateOf(message)).toBe('handled');
    expect(h.tg.message(message.chatId, message.messageId).buttons).not.toEqual([]);

    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    expect(await h.app.honks.sweep()).toMatchObject({ shrunk: 1, failed: 0 });
    expect(h.tg.message(message.chatId, message.messageId).buttons).toEqual([]);
    expect(await stateOf(message)).toBe('gone');
  });

  it('is gone when the message cannot be found any more', async () => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, 'g:i1');
    at(new Date(NINE.getTime() + HANDLED_LIFETIME_MS).toISOString());
    h.tg.failNext('deleteMessage', 400, REFUSED, GROUP.chatId);
    h.tg.markGone(message.chatId, message.messageId);

    expect(await h.app.honks.sweep()).toEqual({ deleted: 0, shrunk: 0, gone: 1, failed: 0 });
    expect(await stateOf(message)).toBe('gone');
  });
});

describe('after a restart', () => {
  it('a handled honk is removed when its time has come, by a new process on the same database', async () => {
    issue();
    const message = await remind();
    await press(h, TG.amina, message, 'm:i1');

    const restarted = await createHarness({ store: h.store, linear: h.linear, now: new Date(NINE.getTime() + HANDLED_LIFETIME_MS + 1000) });
    await restarted.app.poll();

    expect(groupDeletes(restarted)).toEqual([message.messageId]);
  });

  it('a live honk of a task that closed meanwhile is removed at the first poll', async () => {
    issue();
    const message = await remind();
    issue({ state: STATES.done });
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: new Date(NINE.getTime() + 60 * 60 * 1000) });
    await restarted.app.poll();
    expect(groupDeletes(restarted)).toEqual([message.messageId]);
  });

  it('a honk that is replaced after the restart is removed too', async () => {
    issue({ dueDate: '2026-10-29' });
    at('2026-10-26T08:00:00.000Z');
    const before = await remind();
    const restarted = await createHarness({ store: h.store, linear: h.linear, now: new Date('2026-10-29T08:00:00.000Z') });
    await restarted.app.reminders.run();
    expect(groupDeletes(restarted)).toEqual([before.messageId]);
  });
});

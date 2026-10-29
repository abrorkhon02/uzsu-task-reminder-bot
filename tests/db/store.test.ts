import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { NewReminder, PersonRecord } from '../../src/domain/types';
import { PrismaStore } from '../../src/store/prismaStore';
import { PersonConflictError } from '../../src/store/types';
import { testPrisma, truncateAll } from '../helpers/harness';

const prisma = testPrisma();
const store = new PrismaStore(prisma);

beforeEach(async () => {
  await truncateAll(prisma);
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A person with a Telegram id (the person of a linked executive). */
async function person(telegramId = 7001, email = 'amina@example.org'): Promise<PersonRecord> {
  const created = await store.ensurePerson({ id: randomUUID(), email, linearUserId: `lu-${email}` });
  return store.linkTelegram(created.id, telegramId);
}

function reminder(personId: string, over: Partial<NewReminder> = {}): NewReminder {
  return {
    id: randomUUID(),
    issueId: 'issue-1',
    identifier: 'OPS-1',
    title: 'Pay the invoice',
    url: 'https://linear.app/example/issue/OPS-1',
    teamName: 'Operations',
    kind: 'DUE',
    dueDate: '2026-10-28',
    personId,
    chatId: -1001000000300,
    ...over,
  };
}

describe('people', () => {
  it('stores a Telegram id beyond 32 bits and reads it back as a number', async () => {
    const created = await person(5_123_456_789);
    expect(created.telegramId).toBe(5_123_456_789);
    expect((await store.findPersonByTelegramId(5_123_456_789))?.id).toBe(created.id);
  });

  it('lower-cases the email and finds it by any case', async () => {
    await person(7001, 'Amina.Karimova@Example.org');
    expect((await store.findPersonByEmail('AMINA.KARIMOVA@example.org'))?.email).toBe('amina.karimova@example.org');
  });

  it('creates a person without a Telegram id, once per email, and finds them by Linear user', async () => {
    const first = await store.ensurePerson({ id: randomUUID(), email: 'Amina@Example.org', linearUserId: 'lu-1' });
    const again = await store.ensurePerson({ id: randomUUID(), email: 'amina@example.org', linearUserId: 'lu-1' });
    expect(first.telegramId).toBeNull();
    expect(again.id).toBe(first.id);
    expect(await store.listPeople()).toHaveLength(1);
    expect((await store.findPersonByLinearUserId('lu-1'))?.id).toBe(first.id);
    expect(await store.findPersonByLinearUserId('unknown')).toBeNull();
  });

  it('allows many people without a Telegram id', async () => {
    await store.ensurePerson({ id: randomUUID(), email: 'a@example.org', linearUserId: 'lu-a' });
    await store.ensurePerson({ id: randomUUID(), email: 'b@example.org', linearUserId: 'lu-b' });
    expect(await store.listPeople()).toHaveLength(2);
  });

  it('links a Telegram account to a person, idempotently, and refuses a second account or a taken one', async () => {
    const a = await store.ensurePerson({ id: randomUUID(), email: 'a@example.org', linearUserId: 'lu-a' });
    const b = await store.ensurePerson({ id: randomUUID(), email: 'b@example.org', linearUserId: 'lu-b' });
    expect((await store.linkTelegram(a.id, 7001)).telegramId).toBe(7001);
    expect((await store.linkTelegram(a.id, 7001)).telegramId).toBe(7001);
    await expect(store.linkTelegram(a.id, 7002)).rejects.toBeInstanceOf(PersonConflictError);
    await expect(store.linkTelegram(b.id, 7001)).rejects.toBeInstanceOf(PersonConflictError);
    expect((await store.findPersonByEmail('b@example.org'))!.telegramId).toBeNull();
  });
});

describe('message owners', () => {
  it('finds the person of a group reminder and of a group announcement', async () => {
    const a = await person(7001, 'a@example.org');
    const b = await person(7002, 'b@example.org');
    const claim = (await store.claimReminder(reminder(a.id)))!;
    await store.markReminderSent(claim.id, 501, new Date());
    await store.claimSeen(b.id, { issueId: 'x', identifier: 'OPS-9', title: 'T', url: 'https://linear.app/x', teamName: 'Ops' });
    await store.recordAnnouncement(b.id, 'x', -1001000000300, 502);
    expect((await store.findMessageOwner(-1001000000300, 501))?.id).toBe(a.id);
    expect((await store.findMessageOwner(-1001000000300, 502))?.id).toBe(b.id);
    expect(await store.findMessageOwner(-1001000000300, 503)).toBeNull();
    expect(await store.findMessageOwner(-1001, 501)).toBeNull();
  });

  it('keeps the chat of a reminder', async () => {
    const a = await person();
    const claim = (await store.claimReminder(reminder(a.id)))!;
    expect(claim.chatId).toBe(-1001000000300);
  });
});

describe('reminders', () => {
  it('lets exactly one of several simultaneous claims through', async () => {
    const owner = await person();
    const results = await Promise.all(Array.from({ length: 8 }, () => store.claimReminder(reminder(owner.id))));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await prisma.sentReminder.count()).toBe(1);
  });

  it('keys a reminder by person, issue, kind and due date', async () => {
    const owner = await person();
    expect(await store.claimReminder(reminder(owner.id))).not.toBeNull();
    expect(await store.claimReminder(reminder(owner.id))).toBeNull();
    expect(await store.claimReminder(reminder(owner.id, { kind: 'OVERDUE' }))).not.toBeNull();
    expect(await store.claimReminder(reminder(owner.id, { dueDate: '2026-11-05' }))).not.toBeNull();
    expect(await store.claimReminder(reminder(owner.id, { issueId: 'issue-2' }))).not.toBeNull();
    const other = await person(7002, 'bek@example.org');
    expect(await store.claimReminder(reminder(other.id))).not.toBeNull();
    expect(await store.claimReminder(reminder(other.id))).toBeNull();
  });

  it('round-trips the due date as a calendar date', async () => {
    const owner = await person();
    const claim = await store.claimReminder(reminder(owner.id, { dueDate: '2026-02-28' }));
    expect(claim?.dueDate).toBe('2026-02-28');
  });

  it('frees the slot when a claim is released, but never releases a sent reminder', async () => {
    const owner = await person();
    const first = (await store.claimReminder(reminder(owner.id)))!;
    await store.releaseReminder(first.id);
    const second = (await store.claimReminder(reminder(owner.id)))!;
    expect(second).not.toBeNull();

    await store.markReminderSent(second.id, 4711, new Date('2026-10-28T08:00:01Z'));
    await store.releaseReminder(second.id);
    expect(await store.claimReminder(reminder(owner.id))).toBeNull();
    expect(await store.findLatestReminder(owner.id, 'issue-1')).toMatchObject({ id: second.id, messageId: 4711 });
  });

  it('finds the newest delivered reminder and ignores claims still in flight', async () => {
    const owner = await person();
    const older = (await store.claimReminder(reminder(owner.id, { kind: 'BEFORE', dueDate: '2026-10-31' })))!;
    await store.markReminderSent(older.id, 1, new Date('2026-10-28T08:00:00Z'));
    const newer = (await store.claimReminder(reminder(owner.id, { kind: 'DUE', dueDate: '2026-10-31' })))!;
    await store.markReminderSent(newer.id, 2, new Date('2026-10-31T08:00:00Z'));
    await store.claimReminder(reminder(owner.id, { kind: 'OVERDUE', dueDate: '2026-10-31' }));
    expect((await store.findLatestReminder(owner.id, 'issue-1'))?.kind).toBe('DUE');
    expect(await store.findLatestReminder(owner.id, 'unknown')).toBeNull();
  });
});

describe('mutes', () => {
  it('is idempotent and per person', async () => {
    const a = await person(7001, 'a@example.org');
    const b = await person(7002, 'b@example.org');
    await store.muteIssue(a.id, 'issue-1', 'STOPPED');
    await store.muteIssue(a.id, 'issue-1', 'DONE');
    await store.muteIssue(a.id, 'issue-2', 'DONE');
    expect(await store.mutedIssueIds(a.id)).toEqual(new Set(['issue-1', 'issue-2']));
    expect(await store.mutedIssueIds(b.id)).toEqual(new Set());
    expect(await prisma.issueMute.count()).toBe(2);
  });
});

describe('state', () => {
  it('reads nothing before a write and the latest value after', async () => {
    expect(await store.getState('last_completed_run')).toBeNull();
    await store.setState('last_completed_run', '2026-10-27');
    await store.setState('last_completed_run', '2026-10-28');
    expect(await store.getState('last_completed_run')).toBe('2026-10-28');
  });
});

describe('seen issues', () => {
  const snapshot = (issueId: string) => ({
    issueId,
    identifier: `OPS-${issueId}`,
    title: 'Order the banners',
    url: 'https://linear.app/example/issue/OPS-9',
    teamName: 'Operations',
  });

  it('marks a person as seeded and records their issues without a snapshot', async () => {
    const owner = await person();
    expect(owner.seededAt).toBeNull();
    await store.seedSeen(owner.id, ['a', 'b'], new Date('2026-10-30T08:00:00Z'));
    await store.seedSeen(owner.id, ['b', 'c'], new Date('2026-10-30T08:05:00Z'));
    expect(await store.seenIssueIds(owner.id)).toEqual(new Set(['a', 'b', 'c']));
    expect((await store.findPersonByTelegramId(7001))!.seededAt).toBeInstanceOf(Date);
    expect(await store.findSnapshot(owner.id, 'a')).toBeNull();
  });

  it('lets exactly one of several simultaneous claims through, and frees the slot on release', async () => {
    const owner = await person();
    const results = await Promise.all(Array.from({ length: 8 }, () => store.claimSeen(owner.id, snapshot('x'))));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.claimSeen(owner.id, snapshot('x'))).toBe(false);
    await store.releaseSeen(owner.id, 'x');
    expect(await store.claimSeen(owner.id, snapshot('x'))).toBe(true);
  });

  it('does not claim an issue that was seeded', async () => {
    const owner = await person();
    await store.seedSeen(owner.id, ['x'], new Date());
    expect(await store.claimSeen(owner.id, snapshot('x'))).toBe(false);
  });

  it('keeps the snapshot of an announcement, for Stop reminding', async () => {
    const owner = await person();
    await store.claimSeen(owner.id, snapshot('x'));
    expect(await store.findSnapshot(owner.id, 'x')).toEqual(snapshot('x'));
  });

  it('prefers the newest delivered reminder as the snapshot', async () => {
    const owner = await person();
    await store.claimSeen(owner.id, { ...snapshot('issue-1'), title: 'Old title' });
    const claim = (await store.claimReminder(reminder(owner.id)))!;
    await store.markReminderSent(claim.id, 1, new Date());
    expect((await store.findSnapshot(owner.id, 'issue-1'))?.title).toBe('Pay the invoice');
  });

  it('forgets issues that are no longer assigned, for that person only', async () => {
    const a = await person(7001, 'a@example.org');
    const b = await person(7002, 'b@example.org');
    await store.seedSeen(a.id, ['one', 'two', 'three'], new Date());
    await store.seedSeen(b.id, ['one', 'two'], new Date());
    await store.pruneSeen(a.id, ['two']);
    expect(await store.seenIssueIds(a.id)).toEqual(new Set(['two']));
    expect(await store.seenIssueIds(b.id)).toEqual(new Set(['one', 'two']));
    await store.pruneSeen(a.id, []);
    expect(await store.seenIssueIds(a.id)).toEqual(new Set());
  });

  it('marks one issue seen silently, idempotently', async () => {
    const owner = await person();
    await store.markSeen(owner.id, 'x');
    await store.markSeen(owner.id, 'x');
    expect(await prisma.seenIssue.count()).toBe(1);
  });
});

describe('department boards', () => {
  it('stores and updates the message of a department', async () => {
    expect(await store.getBoard('ops')).toBeNull();
    await store.saveBoard({ departmentKey: 'ops', chatId: -1001000000300, topicId: 11, messageId: 501, contentHash: 'h1' }, new Date());
    await store.saveBoard({ departmentKey: 'ops', chatId: -1001000000300, topicId: 11, messageId: 502, contentHash: 'h2' }, new Date());
    await store.saveBoard({ departmentKey: 'finance', chatId: -1001000000300, topicId: 12, messageId: 600, contentHash: 'h3' }, new Date());
    expect(await store.getBoard('ops')).toEqual({ departmentKey: 'ops', chatId: -1001000000300, topicId: 11, messageId: 502, contentHash: 'h2' });
    expect((await store.getBoard('finance'))?.messageId).toBe(600);
  });
});

describe('removing a person', () => {
  it('removes their reminders and mutes with them', async () => {
    const owner = await person();
    await store.claimReminder(reminder(owner.id));
    await store.muteIssue(owner.id, 'issue-1', 'STOPPED');
    await store.markSeen(owner.id, 'issue-1');
    await prisma.person.delete({ where: { id: owner.id } });
    expect(await prisma.sentReminder.count()).toBe(0);
    expect(await prisma.issueMute.count()).toBe(0);
    expect(await prisma.seenIssue.count()).toBe(0);
  });
});

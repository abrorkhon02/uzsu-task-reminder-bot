import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type {
  BoardRecord,
  IsoDate,
  IssueSnapshot,
  MuteReason,
  MuteRecord,
  NewPerson,
  NewReminder,
  HonkRecord,
  PersonRecord,
  PingRecord,
  ReminderRecord,
  SnoozeRecord,
} from '../domain/types';
import { PersonConflictError, type Store } from './types';

type PersonRow = Prisma.PersonGetPayload<object>;
type ReminderRow = Prisma.SentReminderGetPayload<object>;

function toPerson(row: PersonRow): PersonRecord {
  return {
    id: row.id,
    email: row.email,
    telegramId: row.telegramId === null ? null : Number(row.telegramId),
    linearUserId: row.linearUserId,
    linkedAt: row.linkedAt,
    seededAt: row.seededAt,
    pausedUntil: row.pausedUntil,
  };
}

function toReminder(row: ReminderRow): ReminderRecord {
  return {
    id: row.id,
    issueId: row.issueId,
    kind: row.kind,
    dueDate: row.dueDate.toISOString().slice(0, 10),
    personId: row.personId,
    identifier: row.identifier,
    title: row.title,
    url: row.url,
    teamName: row.teamName,
    chatId: row.chatId === null ? null : Number(row.chatId),
    claimedAt: row.claimedAt,
    sentAt: row.sentAt,
    messageId: row.messageId,
  };
}

function toHonk(row: Prisma.HonkGetPayload<object>): HonkRecord {
  return {
    chatId: Number(row.chatId),
    messageId: row.messageId,
    personId: row.personId,
    issueId: row.issueId,
    kind: row.kind,
    identifier: row.identifier,
    title: row.title,
    url: row.url,
    postedAt: row.postedAt,
    state: row.state,
    removeAfter: row.removeAfter,
  };
}

function toPing(row: Prisma.PingGetPayload<object>): PingRecord {
  return {
    groupChatId: Number(row.groupChatId),
    groupMessageId: row.groupMessageId,
    chatId: Number(row.chatId),
    messageId: row.messageId,
    sentAt: row.sentAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export class PrismaStore implements Store {
  constructor(private readonly prisma: PrismaClient) {}

  async findPersonByTelegramId(telegramId: number): Promise<PersonRecord | null> {
    const row = await this.prisma.person.findUnique({ where: { telegramId: BigInt(telegramId) } });
    return row ? toPerson(row) : null;
  }

  async findPersonByEmail(email: string): Promise<PersonRecord | null> {
    const row = await this.prisma.person.findUnique({ where: { email: email.toLowerCase() } });
    return row ? toPerson(row) : null;
  }

  async listPeople(): Promise<PersonRecord[]> {
    const rows = await this.prisma.person.findMany({ orderBy: { linkedAt: 'asc' } });
    return rows.map(toPerson);
  }

  async findPersonByLinearUserId(linearUserId: string): Promise<PersonRecord | null> {
    const row = await this.prisma.person.findFirst({ where: { linearUserId } });
    return row ? toPerson(row) : null;
  }

  async ensurePerson(data: NewPerson): Promise<PersonRecord> {
    const email = data.email.toLowerCase();
    try {
      const row = await this.prisma.person.create({ data: { id: data.id, email, linearUserId: data.linearUserId } });
      return toPerson(row);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await this.prisma.person.findUnique({ where: { email } });
      if (!existing) throw error;
      return toPerson(existing);
    }
  }

  async linkTelegram(personId: string, telegramId: number): Promise<PersonRecord> {
    try {
      const result = await this.prisma.person.updateMany({
        where: { id: personId, OR: [{ telegramId: null }, { telegramId: BigInt(telegramId) }] },
        data: { telegramId: BigInt(telegramId) },
      });
      if (result.count === 0) throw new PersonConflictError('person has another account');
    } catch (error) {
      if (isUniqueViolation(error)) throw new PersonConflictError('account belongs to another person');
      throw error;
    }
    const row = await this.prisma.person.findUniqueOrThrow({ where: { id: personId } });
    return toPerson(row);
  }

  async relinkTelegram(personId: string, expected: number | null, telegramId: number): Promise<PersonRecord> {
    try {
      const result = await this.prisma.person.updateMany({
        where: { id: personId, telegramId: expected === null ? null : BigInt(expected) },
        data: { telegramId: BigInt(telegramId) },
      });
      if (result.count === 0) throw new PersonConflictError('stored account changed');
    } catch (error) {
      if (isUniqueViolation(error)) throw new PersonConflictError('account belongs to another person');
      throw error;
    }
    const row = await this.prisma.person.findUniqueOrThrow({ where: { id: personId } });
    return toPerson(row);
  }

  async setPause(personId: string, until: Date): Promise<void> {
    await this.prisma.person.update({ where: { id: personId }, data: { pausedUntil: until } });
  }

  async clearPause(personId: string, expected?: Date): Promise<boolean> {
    const result = await this.prisma.person.updateMany({
      where: { id: personId, pausedUntil: expected ?? { not: null } },
      data: { pausedUntil: null },
    });
    return result.count > 0;
  }

  async recordHonk(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void> {
    const data = {
      personId: honk.personId,
      issueId: honk.issueId,
      kind: honk.kind,
      identifier: honk.identifier,
      title: honk.title,
      url: honk.url,
      postedAt: honk.postedAt,
    };
    await this.prisma.honk.upsert({
      where: { chatId_messageId: { chatId: BigInt(honk.chatId), messageId: honk.messageId } },
      create: { chatId: BigInt(honk.chatId), messageId: honk.messageId, ...data },
      update: { ...data, state: 'live', removeAfter: null },
    });
  }

  async listLiveHonks(personId: string, issueId: string): Promise<HonkRecord[]> {
    const rows = await this.prisma.honk.findMany({ where: { personId, issueId, state: 'live' }, orderBy: { postedAt: 'asc' } });
    return rows.map(toHonk);
  }

  async listAllLiveHonks(): Promise<HonkRecord[]> {
    const rows = await this.prisma.honk.findMany({ where: { state: 'live' }, orderBy: { postedAt: 'asc' } });
    return rows.map(toHonk);
  }

  async listHandledHonksDue(now: Date): Promise<HonkRecord[]> {
    const rows = await this.prisma.honk.findMany({
      where: { state: 'handled', removeAfter: { lte: now } },
      orderBy: { removeAfter: 'asc' },
    });
    return rows.map(toHonk);
  }

  async markHonkHandled(chatId: number, messageId: number, removeAfter: Date): Promise<boolean> {
    const result = await this.prisma.honk.updateMany({
      where: { chatId: BigInt(chatId), messageId, state: 'live' },
      data: { state: 'handled', removeAfter },
    });
    return result.count > 0;
  }

  async markHonkGone(chatId: number, messageId: number): Promise<boolean> {
    const result = await this.prisma.honk.updateMany({
      where: { chatId: BigInt(chatId), messageId, state: { not: 'gone' } },
      data: { state: 'gone' },
    });
    return result.count > 0;
  }

  async purgeGoneHonks(before: Date): Promise<void> {
    await this.prisma.honk.deleteMany({ where: { state: 'gone', postedAt: { lt: before } } });
  }

  async recordPing(record: PingRecord): Promise<void> {
    const data = {
      chatId: BigInt(record.chatId),
      messageId: record.messageId,
      sentAt: record.sentAt,
    };
    await this.prisma.ping.upsert({
      where: { groupChatId_groupMessageId: { groupChatId: BigInt(record.groupChatId), groupMessageId: record.groupMessageId } },
      create: { groupChatId: BigInt(record.groupChatId), groupMessageId: record.groupMessageId, ...data },
      update: data,
    });
  }

  async takePing(groupChatId: number, groupMessageId: number): Promise<PingRecord | null> {
    const where = { groupChatId: BigInt(groupChatId), groupMessageId };
    const row = await this.prisma.ping.findUnique({ where: { groupChatId_groupMessageId: where } });
    if (!row) return null;
    // Only the caller whose delete removes the row gets the ping.
    const result = await this.prisma.ping.deleteMany({ where });
    return result.count > 0 ? toPing(row) : null;
  }

  async listPingsSentBefore(cutoff: Date): Promise<PingRecord[]> {
    const rows = await this.prisma.ping.findMany({ where: { sentAt: { lt: cutoff } }, orderBy: { sentAt: 'asc' } });
    return rows.map(toPing);
  }

  async scheduleSnooze(personId: string, issueId: string, sendOn: IsoDate): Promise<void> {
    const date = new Date(`${sendOn}T00:00:00.000Z`);
    await this.prisma.snooze.upsert({
      where: { personId_issueId: { personId, issueId } },
      create: { personId, issueId, sendOn: date },
      update: { sendOn: date },
    });
  }

  async listSnoozes(personId: string, upTo: IsoDate): Promise<SnoozeRecord[]> {
    const rows = await this.prisma.snooze.findMany({
      where: { personId, sendOn: { lte: new Date(`${upTo}T00:00:00.000Z`) } },
      orderBy: { sendOn: 'asc' },
    });
    return rows.map((row) => ({ personId: row.personId, issueId: row.issueId, sendOn: row.sendOn.toISOString().slice(0, 10) }));
  }

  async deleteSnooze(personId: string, issueId: string): Promise<void> {
    await this.prisma.snooze.deleteMany({ where: { personId, issueId } });
  }

  async findMessageOwner(chatId: number, messageId: number): Promise<PersonRecord | null> {
    const chat = BigInt(chatId);
    const reminder = await this.prisma.sentReminder.findFirst({
      where: { chatId: chat, messageId },
      select: { personId: true },
    });
    const personId =
      reminder?.personId ??
      (await this.prisma.seenIssue.findFirst({ where: { chatId: chat, messageId }, select: { personId: true } }))?.personId;
    if (!personId) return null;
    const row = await this.prisma.person.findUnique({ where: { id: personId } });
    return row ? toPerson(row) : null;
  }

  async claimReminder(data: NewReminder): Promise<ReminderRecord | null> {
    try {
      const row = await this.prisma.sentReminder.create({
        data: {
          id: data.id,
          issueId: data.issueId,
          kind: data.kind,
          dueDate: new Date(`${data.dueDate}T00:00:00.000Z`),
          personId: data.personId,
          identifier: data.identifier,
          title: data.title,
          url: data.url,
          teamName: data.teamName,
          chatId: BigInt(data.chatId),
        },
      });
      return toReminder(row);
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  async markReminderSent(id: string, messageId: number, sentAt: Date): Promise<void> {
    await this.prisma.sentReminder.update({ where: { id }, data: { messageId, sentAt } });
  }

  async releaseReminder(id: string): Promise<void> {
    await this.prisma.sentReminder.deleteMany({ where: { id, sentAt: null } });
  }

  async findLatestReminder(personId: string, issueId: string): Promise<ReminderRecord | null> {
    const row = await this.prisma.sentReminder.findFirst({
      where: { personId, issueId, sentAt: { not: null } },
      orderBy: { sentAt: 'desc' },
    });
    return row ? toReminder(row) : null;
  }

  async mutedIssueIds(personId: string): Promise<Set<string>> {
    const rows = await this.prisma.issueMute.findMany({ where: { personId }, select: { issueId: true } });
    return new Set(rows.map((row) => row.issueId));
  }

  async listMutes(personId: string): Promise<MuteRecord[]> {
    const rows = await this.prisma.issueMute.findMany({ where: { personId } });
    return rows.map((row) => ({
      issueId: row.issueId,
      reason: row.reason,
      dueDate: row.dueDate ? row.dueDate.toISOString().slice(0, 10) : null,
    }));
  }

  async muteIssue(personId: string, issueId: string, reason: MuteReason, dueDate: IsoDate | null = null): Promise<void> {
    const due = dueDate ? new Date(`${dueDate}T00:00:00.000Z`) : null;
    await this.prisma.issueMute.upsert({
      where: { personId_issueId: { personId, issueId } },
      create: { id: randomUUID(), personId, issueId, reason, dueDate: reason === 'DONE' ? due : null },
      update: {},
    });
    // A second Done on a task that is still muted by Done restarts the comparison from the new date.
    if (reason === 'DONE') {
      await this.prisma.issueMute.updateMany({ where: { personId, issueId, reason: 'DONE' }, data: { dueDate: due } });
    }
  }

  async unmuteIssue(personId: string, issueId: string): Promise<void> {
    await this.prisma.issueMute.deleteMany({ where: { personId, issueId } });
  }

  async findSnapshot(personId: string, issueId: string): Promise<IssueSnapshot | null> {
    const reminder = await this.findLatestReminder(personId, issueId);
    if (reminder) {
      return {
        issueId,
        identifier: reminder.identifier,
        title: reminder.title,
        url: reminder.url,
        teamName: reminder.teamName,
      };
    }
    const seen = await this.prisma.seenIssue.findUnique({ where: { personId_issueId: { personId, issueId } } });
    if (!seen?.identifier || seen.title === null || !seen.url || !seen.teamName) return null;
    return { issueId, identifier: seen.identifier, title: seen.title, url: seen.url, teamName: seen.teamName };
  }

  async seedSeen(personId: string, issueIds: readonly string[], at: Date): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.seenIssue.createMany({
        data: issueIds.map((issueId) => ({ personId, issueId })),
        skipDuplicates: true,
      }),
      this.prisma.person.update({ where: { id: personId }, data: { seededAt: at } }),
    ]);
  }

  async seenIssueIds(personId: string): Promise<Set<string>> {
    const rows = await this.prisma.seenIssue.findMany({ where: { personId }, select: { issueId: true } });
    return new Set(rows.map((row) => row.issueId));
  }

  async recordAnnouncement(personId: string, issueId: string, chatId: number, messageId: number): Promise<void> {
    await this.prisma.seenIssue.updateMany({ where: { personId, issueId }, data: { chatId: BigInt(chatId), messageId } });
  }

  async markSeen(personId: string, issueId: string): Promise<void> {
    await this.prisma.seenIssue.createMany({ data: [{ personId, issueId }], skipDuplicates: true });
  }

  async claimSeen(personId: string, snapshot: IssueSnapshot): Promise<boolean> {
    try {
      await this.prisma.seenIssue.create({
        data: {
          personId,
          issueId: snapshot.issueId,
          identifier: snapshot.identifier,
          title: snapshot.title,
          url: snapshot.url,
          teamName: snapshot.teamName,
        },
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  async releaseSeen(personId: string, issueId: string): Promise<void> {
    await this.prisma.seenIssue.deleteMany({ where: { personId, issueId } });
  }

  async pruneSeen(personId: string, keepIssueIds: readonly string[]): Promise<void> {
    await this.prisma.seenIssue.deleteMany({ where: { personId, issueId: { notIn: [...keepIssueIds] } } });
  }

  async getBoard(departmentKey: string): Promise<BoardRecord | null> {
    const row = await this.prisma.departmentBoard.findUnique({ where: { departmentKey } });
    return row
      ? {
          departmentKey: row.departmentKey,
          chatId: Number(row.chatId),
          topicId: row.topicId,
          messageId: row.messageId,
          contentHash: row.contentHash,
          pinned: row.pinned,
        }
      : null;
  }

  async saveBoard(record: BoardRecord, at: Date): Promise<void> {
    const data = {
      chatId: BigInt(record.chatId),
      topicId: record.topicId,
      messageId: record.messageId,
      contentHash: record.contentHash,
      pinned: record.pinned,
      updatedAt: at,
    };
    await this.prisma.departmentBoard.upsert({
      where: { departmentKey: record.departmentKey },
      create: { departmentKey: record.departmentKey, ...data },
      update: data,
    });
  }

  async getState(key: string): Promise<string | null> {
    const row = await this.prisma.botState.findUnique({ where: { key } });
    return row?.value ?? null;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.prisma.botState.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
}

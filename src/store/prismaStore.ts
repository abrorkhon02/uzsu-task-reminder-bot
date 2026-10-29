import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { MuteReason, NewPerson, NewReminder, PersonRecord, ReminderRecord } from '../domain/types';
import { PersonConflictError, type Store } from './types';

type PersonRow = Prisma.PersonGetPayload<object>;
type ReminderRow = Prisma.SentReminderGetPayload<object>;

function toPerson(row: PersonRow): PersonRecord {
  return {
    id: row.id,
    email: row.email,
    telegramId: Number(row.telegramId),
    linearUserId: row.linearUserId,
    linkedAt: row.linkedAt,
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
    claimedAt: row.claimedAt,
    sentAt: row.sentAt,
    messageId: row.messageId,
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

  async linkPerson(data: NewPerson): Promise<PersonRecord> {
    try {
      const row = await this.prisma.person.create({
        data: {
          id: data.id,
          email: data.email.toLowerCase(),
          telegramId: BigInt(data.telegramId),
          linearUserId: data.linearUserId,
        },
      });
      return toPerson(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new PersonConflictError('already linked');
      throw error;
    }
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

  async muteIssue(personId: string, issueId: string, reason: MuteReason): Promise<void> {
    await this.prisma.issueMute.upsert({
      where: { personId_issueId: { personId, issueId } },
      create: { id: randomUUID(), personId, issueId, reason },
      update: {},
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

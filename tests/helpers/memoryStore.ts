import type {
  BoardRecord,
  IssueSnapshot,
  MuteReason,
  NewPerson,
  NewReminder,
  PersonRecord,
  ReminderRecord,
} from '../../src/domain/types';
import { PersonConflictError, type Store } from '../../src/store/types';

/** In-memory Store with the same uniqueness rules as the database. */
export class MemoryStore implements Store {
  readonly people: PersonRecord[] = [];
  readonly reminders: ReminderRecord[] = [];
  readonly mutes = new Map<string, MuteReason>();
  readonly state = new Map<string, string>();
  /** Seen issues by person id, then issue id; a null snapshot means recorded silently. */
  readonly seen = new Map<string, Map<string, IssueSnapshot | null>>();
  readonly boards = new Map<string, BoardRecord>();

  findPersonByTelegramId(telegramId: number): Promise<PersonRecord | null> {
    return Promise.resolve(this.people.find((p) => p.telegramId === telegramId) ?? null);
  }

  findPersonByEmail(email: string): Promise<PersonRecord | null> {
    return Promise.resolve(this.people.find((p) => p.email === email.toLowerCase()) ?? null);
  }

  listPeople(): Promise<PersonRecord[]> {
    return Promise.resolve([...this.people]);
  }

  linkPerson(data: NewPerson): Promise<PersonRecord> {
    const email = data.email.toLowerCase();
    if (this.people.some((p) => p.email === email || p.telegramId === data.telegramId)) {
      return Promise.reject(new PersonConflictError('already linked'));
    }
    const record: PersonRecord = {
      id: data.id,
      email,
      telegramId: data.telegramId,
      linearUserId: data.linearUserId,
      linkedAt: new Date(),
      seededAt: null,
    };
    this.people.push(record);
    return Promise.resolve(record);
  }

  claimReminder(data: NewReminder): Promise<ReminderRecord | null> {
    const taken = this.reminders.some(
      (r) => r.personId === data.personId && r.issueId === data.issueId && r.kind === data.kind && r.dueDate === data.dueDate,
    );
    if (taken) return Promise.resolve(null);
    const record: ReminderRecord = { ...data, claimedAt: new Date(), sentAt: null, messageId: null };
    this.reminders.push(record);
    return Promise.resolve(record);
  }

  markReminderSent(id: string, messageId: number, sentAt: Date): Promise<void> {
    const record = this.reminders.find((r) => r.id === id);
    if (record) {
      record.messageId = messageId;
      record.sentAt = sentAt;
    }
    return Promise.resolve();
  }

  releaseReminder(id: string): Promise<void> {
    const index = this.reminders.findIndex((r) => r.id === id && r.sentAt === null);
    if (index >= 0) this.reminders.splice(index, 1);
    return Promise.resolve();
  }

  findLatestReminder(personId: string, issueId: string): Promise<ReminderRecord | null> {
    const sent = this.reminders
      .filter((r) => r.personId === personId && r.issueId === issueId && r.sentAt !== null)
      .sort((a, b) => b.sentAt!.getTime() - a.sentAt!.getTime());
    return Promise.resolve(sent[0] ?? null);
  }

  mutedIssueIds(personId: string): Promise<Set<string>> {
    const prefix = `${personId}:`;
    return Promise.resolve(
      new Set([...this.mutes.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))),
    );
  }

  muteIssue(personId: string, issueId: string, reason: MuteReason): Promise<void> {
    const key = `${personId}:${issueId}`;
    if (!this.mutes.has(key)) this.mutes.set(key, reason);
    return Promise.resolve();
  }

  findSnapshot(personId: string, issueId: string): Promise<IssueSnapshot | null> {
    return this.findLatestReminder(personId, issueId).then((reminder) => {
      if (reminder) {
        const { identifier, title, url, teamName } = reminder;
        return { issueId, identifier, title, url, teamName };
      }
      return this.seen.get(personId)?.get(issueId) ?? null;
    });
  }

  private seenOf(personId: string): Map<string, IssueSnapshot | null> {
    let map = this.seen.get(personId);
    if (!map) {
      map = new Map();
      this.seen.set(personId, map);
    }
    return map;
  }

  seedSeen(personId: string, issueIds: readonly string[], at: Date): Promise<void> {
    const map = this.seenOf(personId);
    for (const id of issueIds) if (!map.has(id)) map.set(id, null);
    const person = this.people.find((p) => p.id === personId);
    if (person) person.seededAt = at;
    return Promise.resolve();
  }

  seenIssueIds(personId: string): Promise<Set<string>> {
    return Promise.resolve(new Set(this.seenOf(personId).keys()));
  }

  markSeen(personId: string, issueId: string): Promise<void> {
    const map = this.seenOf(personId);
    if (!map.has(issueId)) map.set(issueId, null);
    return Promise.resolve();
  }

  claimSeen(personId: string, snapshot: IssueSnapshot): Promise<boolean> {
    const map = this.seenOf(personId);
    if (map.has(snapshot.issueId)) return Promise.resolve(false);
    map.set(snapshot.issueId, snapshot);
    return Promise.resolve(true);
  }

  releaseSeen(personId: string, issueId: string): Promise<void> {
    this.seenOf(personId).delete(issueId);
    return Promise.resolve();
  }

  pruneSeen(personId: string, keepIssueIds: readonly string[]): Promise<void> {
    const keep = new Set(keepIssueIds);
    const map = this.seenOf(personId);
    for (const id of [...map.keys()]) if (!keep.has(id)) map.delete(id);
    return Promise.resolve();
  }

  getBoard(departmentKey: string): Promise<BoardRecord | null> {
    return Promise.resolve(this.boards.get(departmentKey) ?? null);
  }

  saveBoard(record: BoardRecord): Promise<void> {
    this.boards.set(record.departmentKey, { ...record });
    return Promise.resolve();
  }

  getState(key: string): Promise<string | null> {
    return Promise.resolve(this.state.get(key) ?? null);
  }

  setState(key: string, value: string): Promise<void> {
    this.state.set(key, value);
    return Promise.resolve();
  }
}

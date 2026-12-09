import type {
  BoardRecord,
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
} from '../../src/domain/types';
import { PersonConflictError, type Store } from '../../src/store/types';

/** In-memory Store with the same uniqueness rules as the database. */
export class MemoryStore implements Store {
  readonly people: PersonRecord[] = [];
  readonly reminders: ReminderRecord[] = [];
  readonly mutes = new Map<string, { reason: MuteReason; dueDate: string | null }>();
  readonly state = new Map<string, string>();
  /** Seen issues by person id, then issue id; a null snapshot means recorded silently. */
  readonly seen = new Map<string, Map<string, IssueSnapshot | null>>();
  readonly boards = new Map<string, BoardRecord>();
  /** Person id of each announcement, by "chat:message". */
  readonly announced = new Map<string, string>();
  /** Honks by "chat:message". */
  readonly honks = new Map<string, HonkRecord>();
  /** Pings by "group chat:group message". */
  readonly pings = new Map<string, PingRecord>();
  /** Snoozes by "person:issue". */
  readonly snoozes = new Map<string, SnoozeRecord>();

  findPersonByTelegramId(telegramId: number): Promise<PersonRecord | null> {
    return Promise.resolve(this.people.find((p) => p.telegramId === telegramId) ?? null);
  }

  findPersonByEmail(email: string): Promise<PersonRecord | null> {
    return Promise.resolve(this.people.find((p) => p.email === email.toLowerCase()) ?? null);
  }

  listPeople(): Promise<PersonRecord[]> {
    return Promise.resolve([...this.people]);
  }

  findPersonByLinearUserId(linearUserId: string): Promise<PersonRecord | null> {
    return Promise.resolve(this.people.find((p) => p.linearUserId === linearUserId) ?? null);
  }

  ensurePerson(data: NewPerson): Promise<PersonRecord> {
    const email = data.email.toLowerCase();
    const existing = this.people.find((p) => p.email === email);
    if (existing) return Promise.resolve(existing);
    const record: PersonRecord = {
      id: data.id,
      email,
      telegramId: null,
      linearUserId: data.linearUserId,
      linkedAt: new Date(),
      seededAt: null,
      pausedUntil: null,
    };
    this.people.push(record);
    return Promise.resolve(record);
  }

  linkTelegram(personId: string, telegramId: number): Promise<PersonRecord> {
    const person = this.people.find((p) => p.id === personId);
    if (!person) return Promise.reject(new Error('unknown person'));
    if (person.telegramId !== null && person.telegramId !== telegramId) {
      return Promise.reject(new PersonConflictError('person has another account'));
    }
    if (this.people.some((p) => p.id !== personId && p.telegramId === telegramId)) {
      return Promise.reject(new PersonConflictError('account belongs to another person'));
    }
    person.telegramId = telegramId;
    return Promise.resolve(person);
  }

  relinkTelegram(personId: string, expected: number | null, telegramId: number): Promise<PersonRecord> {
    const person = this.people.find((p) => p.id === personId);
    if (!person) return Promise.reject(new Error('unknown person'));
    if (person.telegramId !== expected) return Promise.reject(new PersonConflictError('stored account changed'));
    if (this.people.some((p) => p.id !== personId && p.telegramId === telegramId)) {
      return Promise.reject(new PersonConflictError('account belongs to another person'));
    }
    person.telegramId = telegramId;
    return Promise.resolve(person);
  }

  setPause(personId: string, until: Date): Promise<void> {
    const person = this.people.find((p) => p.id === personId);
    if (person) person.pausedUntil = until;
    return Promise.resolve();
  }

  clearPause(personId: string, expected?: Date): Promise<boolean> {
    const person = this.people.find((p) => p.id === personId);
    if (!person?.pausedUntil) return Promise.resolve(false);
    if (expected && person.pausedUntil.getTime() !== expected.getTime()) return Promise.resolve(false);
    person.pausedUntil = null;
    return Promise.resolve(true);
  }

  recordHonk(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void> {
    this.honks.set(`${honk.chatId}:${honk.messageId}`, { ...honk, state: 'live', removeAfter: null });
    return Promise.resolve();
  }

  listLiveHonks(personId: string, issueId: string): Promise<HonkRecord[]> {
    return Promise.resolve(
      [...this.honks.values()]
        .filter((h) => h.personId === personId && h.issueId === issueId && h.state === 'live')
        .sort((a, b) => a.postedAt.getTime() - b.postedAt.getTime()),
    );
  }

  listAllLiveHonks(): Promise<HonkRecord[]> {
    return Promise.resolve([...this.honks.values()].filter((h) => h.state === 'live'));
  }

  listHandledHonksDue(now: Date): Promise<HonkRecord[]> {
    return Promise.resolve(
      [...this.honks.values()].filter((h) => h.state === 'handled' && h.removeAfter !== null && h.removeAfter <= now),
    );
  }

  markHonkHandled(chatId: number, messageId: number, removeAfter: Date): Promise<boolean> {
    const honk = this.honks.get(`${chatId}:${messageId}`);
    if (!honk || honk.state !== 'live') return Promise.resolve(false);
    honk.state = 'handled';
    honk.removeAfter = removeAfter;
    return Promise.resolve(true);
  }

  markHonkGone(chatId: number, messageId: number): Promise<boolean> {
    const honk = this.honks.get(`${chatId}:${messageId}`);
    if (!honk || honk.state === 'gone') return Promise.resolve(false);
    honk.state = 'gone';
    return Promise.resolve(true);
  }

  purgeGoneHonks(before: Date): Promise<void> {
    for (const [key, honk] of this.honks) if (honk.state === 'gone' && honk.postedAt < before) this.honks.delete(key);
    return Promise.resolve();
  }

  recordPing(record: PingRecord): Promise<void> {
    this.pings.set(`${record.groupChatId}:${record.groupMessageId}`, { ...record });
    return Promise.resolve();
  }

  takePing(groupChatId: number, groupMessageId: number): Promise<PingRecord | null> {
    const key = `${groupChatId}:${groupMessageId}`;
    const ping = this.pings.get(key) ?? null;
    this.pings.delete(key);
    return Promise.resolve(ping);
  }

  listPingsSentBefore(cutoff: Date): Promise<PingRecord[]> {
    return Promise.resolve(
      [...this.pings.values()].filter((p) => p.sentAt < cutoff).sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime()),
    );
  }

  scheduleSnooze(personId: string, issueId: string, sendOn: string): Promise<void> {
    this.snoozes.set(`${personId}:${issueId}`, { personId, issueId, sendOn });
    return Promise.resolve();
  }

  listSnoozes(personId: string, upTo: string): Promise<SnoozeRecord[]> {
    return Promise.resolve(
      [...this.snoozes.values()].filter((s) => s.personId === personId && s.sendOn <= upTo).sort((a, b) => a.sendOn.localeCompare(b.sendOn)),
    );
  }

  deleteSnooze(personId: string, issueId: string): Promise<void> {
    this.snoozes.delete(`${personId}:${issueId}`);
    return Promise.resolve();
  }

  findMessageOwner(chatId: number, messageId: number): Promise<PersonRecord | null> {
    const reminder = this.reminders.find((r) => r.chatId === chatId && r.messageId === messageId);
    const personId = reminder?.personId ?? this.announced.get(`${chatId}:${messageId}`);
    return Promise.resolve(this.people.find((p) => p.id === personId) ?? null);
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

  listMutes(personId: string): Promise<MuteRecord[]> {
    const prefix = `${personId}:`;
    return Promise.resolve(
      [...this.mutes.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, mute]) => ({ issueId: key.slice(prefix.length), reason: mute.reason, dueDate: mute.dueDate })),
    );
  }

  muteIssue(personId: string, issueId: string, reason: MuteReason, dueDate: string | null = null): Promise<void> {
    const key = `${personId}:${issueId}`;
    const existing = this.mutes.get(key);
    if (!existing) this.mutes.set(key, { reason, dueDate: reason === 'DONE' ? dueDate : null });
    else if (existing.reason === 'DONE' && reason === 'DONE') existing.dueDate = dueDate;
    return Promise.resolve();
  }

  unmuteIssue(personId: string, issueId: string): Promise<void> {
    this.mutes.delete(`${personId}:${issueId}`);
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

  recordAnnouncement(personId: string, issueId: string, chatId: number, messageId: number): Promise<void> {
    if (this.seen.get(personId)?.has(issueId)) this.announced.set(`${chatId}:${messageId}`, personId);
    return Promise.resolve();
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

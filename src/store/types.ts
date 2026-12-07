import type {
  BoardRecord,
  IsoDate,
  IssueSnapshot,
  MuteReason,
  MuteRecord,
  NewPerson,
  HonkRecord,
  NewReminder,
  PersonRecord,
  PingRecord,
  ReminderRecord,
  SnoozeRecord,
} from '../domain/types';

/** Thrown by linkTelegram when the Telegram account belongs to another person or the person has another account. */
export class PersonConflictError extends Error {
  override readonly name = 'PersonConflictError';
}

/**
 * Persistence boundary. Implemented by PrismaStore in production and by an
 * in-memory store in the bot tests. Each method is atomic.
 */
export interface Store {
  findPersonByTelegramId(telegramId: number): Promise<PersonRecord | null>;
  findPersonByEmail(email: string): Promise<PersonRecord | null>;
  listPeople(): Promise<PersonRecord[]>;
  findPersonByLinearUserId(linearUserId: string): Promise<PersonRecord | null>;
  /** The person of a config entry, created without a Telegram id when there is none yet. */
  ensurePerson(data: NewPerson): Promise<PersonRecord>;
  /**
   * Attaches a Telegram account to a person. Idempotent for the same account;
   * rejects with PersonConflictError when the person has another account or
   * the account belongs to another person.
   */
  linkTelegram(personId: string, telegramId: number): Promise<PersonRecord>;
  /**
   * Sets a person's Telegram account to `telegramId` when their stored id is
   * still `expected` (null for none), replacing a stale link. Rejects with
   * PersonConflictError when the stored id changed meanwhile or the account
   * belongs to another person.
   */
  relinkTelegram(personId: string, expected: number | null, telegramId: number): Promise<PersonRecord>;
  /** Pauses a person's reminders and new-task messages until an instant. */
  setPause(personId: string, until: Date): Promise<void>;
  /**
   * Ends a pause. With `expected`, only when the stored instant is still that
   * one. Returns whether a pause was ended, so that only one caller announces it.
   */
  clearPause(personId: string, expected?: Date): Promise<boolean>;
  /**
   * The person whose reminder or announcement is the message in a group
   * chat, or null when the bot posted no such message.
   */
  findMessageOwner(chatId: number, messageId: number): Promise<PersonRecord | null>;

  /**
   * Takes the (personId, issueId, kind, dueDate) slot for a reminder about to be sent.
   * Returns the claim, or null when the slot is already taken: the reminder
   * was sent, or another run is sending it.
   */
  claimReminder(data: NewReminder): Promise<ReminderRecord | null>;
  markReminderSent(id: string, messageId: number, sentAt: Date): Promise<void>;
  /** Frees the slot of a claim whose message was not delivered, so a later run can try again. */
  releaseReminder(id: string): Promise<void>;
  /** The newest delivered reminder to a person about an issue, or null. */
  findLatestReminder(personId: string, issueId: string): Promise<ReminderRecord | null>;

  /** Records a message just posted in a topic; it starts live. */
  recordHonk(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void>;
  /** The live honks about one task for one person. */
  listLiveHonks(personId: string, issueId: string): Promise<HonkRecord[]>;
  /** Every live honk. */
  listAllLiveHonks(): Promise<HonkRecord[]>;
  /** Handled honks whose removal time has come. */
  listHandledHonksDue(now: Date): Promise<HonkRecord[]>;
  /** Live to handled, removed at `removeAfter`. False when the honk is not live (or unknown). */
  markHonkHandled(chatId: number, messageId: number, removeAfter: Date): Promise<boolean>;
  /** To gone, from any other state. False when it was gone already (or unknown): only one caller removes it. */
  markHonkGone(chatId: number, messageId: number): Promise<boolean>;
  /** Forgets gone honks posted before an instant. */
  purgeGoneHonks(before: Date): Promise<void>;

  /** Remembers the private ping that belongs to a group message. */
  recordPing(record: PingRecord): Promise<void>;
  /** Removes and returns the ping of a group message; null when there is none (or another caller took it). */
  takePing(groupChatId: number, groupMessageId: number): Promise<PingRecord | null>;
  /** The pings sent before an instant, oldest first. */
  listPingsSentBefore(cutoff: Date): Promise<PingRecord[]>;

  /** Schedules a one-off reminder for a Berlin date; a second one for the same issue replaces the first. */
  scheduleSnooze(personId: string, issueId: string, sendOn: IsoDate): Promise<void>;
  /** The person's snoozes scheduled for `upTo` or earlier. */
  listSnoozes(personId: string, upTo: IsoDate): Promise<SnoozeRecord[]>;
  deleteSnooze(personId: string, issueId: string): Promise<void>;

  mutedIssueIds(personId: string): Promise<Set<string>>;
  listMutes(personId: string): Promise<MuteRecord[]>;
  /**
   * Idempotent: a second mute of the same issue for the same person changes
   * nothing, except that a repeated DONE mute takes the new due date.
   * `dueDate` is the task's due date at the press (null when it has none).
   */
  muteIssue(personId: string, issueId: string, reason: MuteReason, dueDate?: IsoDate | null): Promise<void>;
  unmuteIssue(personId: string, issueId: string): Promise<void>;

  /**
   * What a message about an issue was built from: the newest delivered
   * reminder, else the announcement of the issue as a new task. Null when
   * neither exists.
   */
  findSnapshot(personId: string, issueId: string): Promise<IssueSnapshot | null>;

  /** Records issues as seen without announcing them, and marks the person as seeded. */
  seedSeen(personId: string, issueIds: readonly string[], at: Date): Promise<void>;
  seenIssueIds(personId: string): Promise<Set<string>>;
  /** Records where an announcement was posted. */
  recordAnnouncement(personId: string, issueId: string, chatId: number, messageId: number): Promise<void>;
  /** Records an issue as seen silently (no snapshot). Idempotent. */
  markSeen(personId: string, issueId: string): Promise<void>;
  /**
   * Takes the (person, issue) slot for an announcement about to be sent.
   * Returns false when the issue was already seen or is being announced.
   */
  claimSeen(personId: string, snapshot: IssueSnapshot): Promise<boolean>;
  /** Frees the slot of an announcement that was not delivered, so a later poll can try again. */
  releaseSeen(personId: string, issueId: string): Promise<void>;
  /** Forgets seen issues that are no longer assigned to the person, so a later reassignment is new again. */
  pruneSeen(personId: string, keepIssueIds: readonly string[]): Promise<void>;

  getBoard(departmentKey: string): Promise<BoardRecord | null>;
  saveBoard(record: BoardRecord, at: Date): Promise<void>;

  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
}

export const LAST_RUN_KEY = 'last_completed_run';

export type { IsoDate };

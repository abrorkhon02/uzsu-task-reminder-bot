import type { IsoDate, MuteReason, NewPerson, NewReminder, PersonRecord, ReminderRecord } from '../domain/types';

/** Thrown by linkPerson when the config entry or the Telegram account is already linked. */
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
  /** Links a config entry to a Telegram account; rejects with PersonConflictError when either is taken. */
  linkPerson(data: NewPerson): Promise<PersonRecord>;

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

  mutedIssueIds(personId: string): Promise<Set<string>>;
  /** Idempotent: a second mute of the same issue for the same person changes nothing. */
  muteIssue(personId: string, issueId: string, reason: MuteReason): Promise<void>;

  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
}

export const LAST_RUN_KEY = 'last_completed_run';

export type { IsoDate };

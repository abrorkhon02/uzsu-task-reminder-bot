/** A calendar date, YYYY-MM-DD. */
export type IsoDate = string;

export const REMINDER_KINDS = ['BEFORE', 'DUE', 'OVERDUE'] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export type MuteReason = 'STOPPED' | 'DONE';

/** An executive who pressed /start and was matched to an entry of config/people.json. */
export interface PersonRecord {
  id: string;
  /** Lower-case Linear email: the key of the config entry. */
  email: string;
  telegramId: number;
  linearUserId: string;
  linkedAt: Date;
  /** When the person's existing issues were recorded as seen, silently; null before the first poll. */
  seededAt: Date | null;
}

export interface NewPerson {
  id: string;
  email: string;
  telegramId: number;
  linearUserId: string;
}

/** What the reminder message was built from; kept so a button press can rebuild the text without Linear. */
export interface IssueSnapshot {
  issueId: string;
  identifier: string;
  title: string;
  url: string;
  teamName: string;
}

export interface NewReminder extends IssueSnapshot {
  id: string;
  kind: ReminderKind;
  dueDate: IsoDate;
  personId: string;
}

export interface ReminderRecord extends NewReminder {
  claimedAt: Date;
  /** Null while the message is being sent. */
  sentAt: Date | null;
  messageId: number | null;
}

export interface BoardRecord {
  departmentKey: string;
  chatId: number;
  topicId: number;
  messageId: number;
  /** Hash of the board text without its footer; an edit is sent only when it changes. */
  contentHash: string;
}

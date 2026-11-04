/** A calendar date, YYYY-MM-DD. */
export type IsoDate = string;

/** BEFORE, DUE and OVERDUE follow the due date; SNOOZE is the one-off reminder the Tomorrow button schedules. */
export const REMINDER_KINDS = ['BEFORE', 'DUE', 'OVERDUE', 'SNOOZE'] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export type MuteReason = 'STOPPED' | 'DONE';

export interface MuteRecord {
  issueId: string;
  reason: MuteReason;
  /** For a DONE mute the due date at the press; null when the task had none, or the mute predates the column. */
  dueDate: IsoDate | null;
}

/** An executive of config/people.json, with the Linear user resolved from the email. */
export interface PersonRecord {
  id: string;
  /** Lower-case Linear email: the key of the config entry. */
  email: string;
  /** Null until the person presses /start or one of their buttons in the group. */
  telegramId: number | null;
  linearUserId: string;
  linkedAt: Date;
  /** When the person's existing issues were recorded as seen, silently; null before the first poll. */
  seededAt: Date | null;
  /** Reminders and new-task messages are off until this instant; null when not paused. */
  pausedUntil: Date | null;
}

export type HonkKind = ReminderKind | 'NEW_TASK';
export type HonkState = 'live' | 'handled' | 'gone';

/** A message in a department topic about one task for one person. */
export interface HonkRecord {
  chatId: number;
  messageId: number;
  personId: string;
  issueId: string;
  kind: HonkKind;
  identifier: string;
  title: string;
  url: string;
  postedAt: Date;
  state: HonkState;
  /** For a handled honk: when it is removed. */
  removeAfter: Date | null;
}

/** The private ping that belongs to a group message. */
export interface PingRecord {
  groupChatId: number;
  groupMessageId: number;
  /** The private chat and message of the ping. */
  chatId: number;
  messageId: number;
  sentAt: Date;
}

/** A one-off reminder scheduled by the Tomorrow button. */
export interface SnoozeRecord {
  personId: string;
  issueId: string;
  /** The Berlin date on which it is sent, at the reminder hour. */
  sendOn: IsoDate;
}

export interface NewPerson {
  id: string;
  email: string;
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
  /** The group chat the reminder is posted in. */
  chatId: number;
}

export interface ReminderRecord extends Omit<NewReminder, 'chatId'> {
  /** Null for reminders sent to a private chat before reminders moved to the group. */
  chatId: number | null;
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
  /** Whether pinning succeeded; polls retry while it is false. */
  pinned: boolean;
}

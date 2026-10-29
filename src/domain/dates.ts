import type { IsoDate, ReminderKind } from './types';

// Reminder days are Europe/Berlin calendar days. A Linear due date is a
// timeless calendar date, so day arithmetic runs on UTC midnights: that
// never meets a daylight-saving change, and a 23 or 25 hour day counts as
// one day.

export const TIME_ZONE = 'Europe/Berlin';

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Berlin calendar date of an instant, YYYY-MM-DD. */
export function berlinDate(instant: Date): IsoDate {
  return dateFormatter.format(instant);
}

/** Berlin wall-clock time of an instant, HH:MM. */
export function berlinTime(instant: Date): string {
  return timeFormatter.format(instant);
}

/** Minutes since Berlin midnight at an instant. */
export function berlinMinutesOfDay(instant: Date): number {
  const parts = timeFormatter.formatToParts(instant);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** UTC midnight of a YYYY-MM-DD date; throws on anything that is not a real calendar date. */
function utcMidnight(date: IsoDate): number {
  const match = ISO_DATE.exec(date);
  if (!match) throw new RangeError('not a YYYY-MM-DD date');
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  const time = Date.UTC(y, m - 1, d);
  const back = new Date(time);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    throw new RangeError('not a real calendar date');
  }
  return time;
}

/** True for a well-formed, real calendar date. */
export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== 'string') return false;
  try {
    utcMidnight(value);
    return true;
  } catch {
    return false;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole calendar days from `from` to `to`; negative when `to` is earlier. */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  return Math.round((utcMidnight(to) - utcMidnight(from)) / DAY_MS);
}

/** The date `days` calendar days after (or before, when negative) `date`. */
export function addDays(date: IsoDate, days: number): IsoDate {
  return new Date(utcMidnight(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Days before the due date at which the early reminder goes out. */
export const DAYS_BEFORE = 3;

/**
 * The reminder owed on `today` for an issue due on `dueDate`: three days
 * before, on the day, or one day after; null on every other day.
 */
export function reminderKindFor(today: IsoDate, dueDate: IsoDate): ReminderKind | null {
  const daysLeft = daysBetween(today, dueDate);
  if (daysLeft === DAYS_BEFORE) return 'BEFORE';
  if (daysLeft === 0) return 'DUE';
  if (daysLeft === -1) return 'OVERDUE';
  return null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A due date for people: "Fri 31 Oct". */
export function formatDueDate(date: IsoDate): string {
  const time = new Date(utcMidnight(date));
  return `${WEEKDAYS[time.getUTCDay()]} ${time.getUTCDate()} ${MONTHS[time.getUTCMonth()]}`;
}

/**
 * The instant at which the Berlin clock shows `hour`:00 on `date`. Used for
 * the end of a pause, which is the reminder hour of its last day.
 */
export function berlinInstant(date: IsoDate, hour: number): Date {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  // Berlin is UTC+1 (CET) or UTC+2 (CEST); the offset whose wall clock matches is the right one.
  for (const offset of [1, 2]) {
    const candidate = new Date(Date.UTC(year, month - 1, day, hour - offset));
    if (berlinDate(candidate) === date && berlinMinutesOfDay(candidate) === hour * 60) return candidate;
  }
  return new Date(Date.UTC(year, month - 1, day, hour - 1));
}

/** A due date as day and month: "31 Oct". */
export function formatDayMonth(date: IsoDate): string {
  const time = new Date(utcMidnight(date));
  return `${time.getUTCDate()} ${MONTHS[time.getUTCMonth()]}`;
}

/**
 * Whether the daily run is owed at `now`: the reminder hour of the Berlin
 * day has begun and no run has completed on that Berlin day yet. The same
 * test serves the regular start and the catch-up after a restart.
 */
export function isRunDue(now: Date, reminderHour: number, lastCompleted: IsoDate | null): boolean {
  if (berlinMinutesOfDay(now) < reminderHour * 60) return false;
  return lastCompleted === null || lastCompleted < berlinDate(now);
}

/** New-task messages are held from 22:00 until 08:00 Berlin time. */
export const QUIET_FROM_HOUR = 22;
export const QUIET_UNTIL_HOUR = 8;

/** Whether the Berlin clock is inside the quiet hours at an instant. */
export function isQuietHour(instant: Date): boolean {
  const minutes = berlinMinutesOfDay(instant);
  return minutes >= QUIET_FROM_HOUR * 60 || minutes < QUIET_UNTIL_HOUR * 60;
}

import { randomUUID } from 'node:crypto';
import type { Api } from 'grammy';
import { GrammyError } from 'grammy';
import { reminderKeyboard } from '../bot/keyboards';
import { reminderText } from '../copy';
import type { PeopleDirectory } from '../config';
import { berlinDate, isIsoDate, isRunDue, reminderKindFor, type Clock } from '../domain/dates';
import type { PersonRecord, ReminderKind } from '../domain/types';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { LAST_RUN_KEY, type Store } from '../store/types';
import { isOpen, snapshotOf } from './issues';

/** After a run with failures, the next attempt waits at least this long. */
export const RETRY_DELAY_MS = 10 * 60 * 1000;

export interface RunSummary {
  /** The Berlin date the run was for. */
  date: string;
  people: number;
  sent: number;
  /** Eligible reminders that were already sent or claimed. */
  duplicates: number;
  /** People whose issues could not be read, and reminders that could not be delivered but may be tried again. */
  failures: number;
}

export interface ReminderServiceOptions {
  store: Store;
  linear: LinearClient;
  api: Pick<Api, 'sendMessage'>;
  people: PeopleDirectory;
  logger: Logger;
  clock: Clock;
  doneStateName: string;
  reminderHour: number;
}

/**
 * The daily reminder run. A run looks at the Berlin date of its start and
 * sends, for each linked person, one message per open Linear issue whose due
 * date is three days away, today, or was yesterday. Sending is
 * claim-then-send: the (person, issue, kind, due date) slot is written first, so a
 * restart or a second run can never send the same reminder again, and is
 * released when the message was not delivered. A crash between the claim and
 * the send loses that single reminder rather than sending it twice.
 */
export class ReminderService {
  private chain: Promise<unknown> = Promise.resolve();
  private lastFailedAttempt: number | null = null;

  constructor(private readonly options: ReminderServiceOptions) {}

  /**
   * Runs when the day's run is owed (the reminder hour has begun and no run
   * has completed today), and does nothing otherwise. Called once at
   * startup, which is the catch-up, and by a timer every minute, which
   * starts the regular run and repeats one that had failures. Calls never
   * overlap. Returns the summary, or null when no run was owed.
   */
  runIfDue(): Promise<RunSummary | null> {
    return this.serial(async () => {
      const now = this.options.clock();
      const last = await this.options.store.getState(LAST_RUN_KEY);
      const lastCompleted = last !== null && isIsoDate(last) ? last : null;
      if (!isRunDue(now, this.options.reminderHour, lastCompleted)) return null;
      if (this.lastFailedAttempt !== null && now.getTime() - this.lastFailedAttempt < RETRY_DELAY_MS) return null;
      const summary = await this.execute(now);
      if (summary.failures === 0) {
        this.lastFailedAttempt = null;
        await this.options.store.setState(LAST_RUN_KEY, summary.date);
      } else {
        this.lastFailedAttempt = now.getTime();
      }
      return summary;
    });
  }

  /** One run for the current Berlin date, whether or not it is owed. Does not touch the last-run date. */
  run(): Promise<RunSummary> {
    return this.serial(() => this.execute(this.options.clock()));
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work, work);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private async execute(now: Date): Promise<RunSummary> {
    const { store, people } = this.options;
    const today = berlinDate(now);
    const summary: RunSummary = { date: today, people: 0, sent: 0, duplicates: 0, failures: 0 };
    for (const person of await store.listPeople()) {
      // Removing someone from config/people.json switches their reminders off.
      if (!people.findByEmail(person.email)) continue;
      summary.people += 1;
      try {
        await this.remindPerson(person, today, summary);
      } catch (error) {
        logError(this.options.logger, error, 'reminder_person_failed');
        summary.failures += 1;
      }
    }
    this.options.logger.info({ event: 'reminder_run', ...summary }, 'reminder run finished');
    return summary;
  }

  private async remindPerson(person: PersonRecord, today: string, summary: RunSummary): Promise<void> {
    const { store, linear, logger, doneStateName } = this.options;
    let issues;
    try {
      issues = await linear.listAssignedOpenIssues(person.linearUserId);
    } catch (error) {
      logError(logger, error, 'reminder_issue_fetch_failed');
      summary.failures += 1;
      return;
    }
    const muted = await store.mutedIssueIds(person.id);
    for (const issue of issues) {
      if (issue.assigneeId !== person.linearUserId) continue;
      if (!issue.dueDate || !isOpen(issue, doneStateName) || muted.has(issue.id)) continue;
      const kind = reminderKindFor(today, issue.dueDate);
      if (!kind) continue;
      try {
        await this.remind(person, issue, kind, issue.dueDate, summary);
      } catch (error) {
        // One task that cannot be recorded must not stop the person's other reminders.
        logError(logger, error, 'reminder_failed');
        summary.failures += 1;
      }
    }
  }

  private async remind(
    person: PersonRecord,
    issue: LinearIssue,
    kind: ReminderKind,
    dueDate: string,
    summary: RunSummary,
  ): Promise<void> {
    const { store, api, logger } = this.options;
    const snapshot = snapshotOf(issue);
    const claim = await store.claimReminder({
      id: randomUUID(),
      ...snapshot,
      kind,
      dueDate,
      personId: person.id,
    });
    if (!claim) {
      summary.duplicates += 1;
      return;
    }
    let messageId: number;
    try {
      const sent = await api.sendMessage(person.telegramId, reminderText(kind, snapshot, dueDate), {
        reply_markup: reminderKeyboard(issue.id, issue.url),
      });
      messageId = sent.message_id;
    } catch (error) {
      await store.releaseReminder(claim.id);
      logError(logger, error, 'reminder_send_failed');
      // A person who blocked the bot cannot be reached by trying again within the day.
      if (!(error instanceof GrammyError && error.error_code === 403)) summary.failures += 1;
      return;
    }
    summary.sent += 1;
    // The message is out: the claim stays even when recording the delivery fails.
    await store.markReminderSent(claim.id, messageId, this.options.clock()).catch((error: unknown) => {
      logError(logger, error, 'reminder_mark_sent_failed');
    });
  }
}

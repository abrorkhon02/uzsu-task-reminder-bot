import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import { reminderKeyboard } from '../bot/keyboards';
import { newTaskText } from '../copy';
import { departmentOf, type DepartmentEntry, type DepartmentsConfig, type PeopleDirectory } from '../config';
import { isQuietHour, type Clock } from '../domain/dates';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { isOpen, snapshotOf } from './issues';
import { endExpiredPause, isPaused, mentionOf } from './pauses';
import type { HonkService } from './honks';
import { pingPrivately } from './pings';
import { loadRoster, type RosterMember } from './roster';

export interface NewTaskServiceOptions {
  store: Store;
  linear: LinearClient;
  api: Pick<Api, 'sendMessage' | 'deleteMessage'>;
  people: PeopleDirectory;
  logger: Logger;
  clock: Clock;
  doneStateName: string;
  /** Where announcements go; without it nothing is posted and nobody is seeded. */
  departments: DepartmentsConfig | null;
  /** Keeps track of the messages posted, so that old ones are removed. */
  honks: HonkService;
}

/** What one poll did, in counts only. */
export interface NewTaskSummary {
  people: number;
  /** People left out because their department is not in config/departments.json. */
  noDepartment: number;
  /** People left out because they paused their reminders. */
  paused: number;
  /** Private pings sent after a group post. */
  pinged: number;
  /** Announcements without a ping because the person has no Telegram id (never pressed Start). */
  noPing: number;
  /** People whose existing issues were recorded silently. */
  seeded: number;
  announced: number;
  /** New tasks kept for later because of the quiet hours. */
  held: number;
  failures: number;
}

/**
 * Announces an issue newly assigned to a person of config/people.json, in
 * the topic of their department, mentioning them. A person's first poll only
 * records their current issues, so nobody is flooded; from then on an issue
 * the bot has not seen assigned to them is announced once. Announcing is
 * claim-then-send, like the reminders: the (person, issue) slot is taken
 * first and freed when the message was not delivered. Nothing is posted
 * between 22:00 and 08:00 Berlin time; such issues stay unseen and go out at
 * the first poll after 08:00. The group message is silent, so a private ping
 * with sound follows it (see pings.ts).
 */
export class NewTaskService {
  constructor(private readonly options: NewTaskServiceOptions) {}

  async run(): Promise<NewTaskSummary> {
    const { store, linear, people, logger, clock, departments } = this.options;
    const now = clock();
    const quiet = isQuietHour(now);
    const summary: NewTaskSummary = { people: 0, noDepartment: 0, paused: 0, pinged: 0, noPing: 0, seeded: 0, announced: 0, held: 0, failures: 0 };
    const roster = await loadRoster({ store, linear, people, logger });
    summary.failures += roster.failures;
    for (const member of roster.members) {
      const department = departments ? departmentOf(departments, member.entry.linearEmail) : undefined;
      if (!department || !departments) {
        summary.noDepartment += 1;
        continue;
      }
      summary.people += 1;
      try {
        await endExpiredPause({ store, api: this.options.api, departments, logger }, member.person, member.entry, now);
        await this.pollPerson(member, department, departments.chatId, quiet, isPaused(member.person, now), summary);
      } catch (error) {
        logError(logger, error, 'new_task_poll_failed');
        summary.failures += 1;
      }
    }
    logger.info({ event: 'new_task_poll', ...summary }, 'new task poll finished');
    return summary;
  }

  private async pollPerson(
    member: RosterMember,
    department: DepartmentEntry,
    chatId: number,
    quiet: boolean,
    paused: boolean,
    summary: NewTaskSummary,
  ): Promise<void> {
    const { store, linear, clock, doneStateName } = this.options;
    const { person } = member;
    const issues = await linear.listAssignedOpenIssues(person.linearUserId);
    const mine = issues.filter((issue) => issue.assigneeId === person.linearUserId);

    if (!person.seededAt) {
      await store.seedSeen(person.id, mine.map((issue) => issue.id), clock());
      summary.seeded += 1;
      return;
    }

    // While paused nothing is announced and nothing is forgotten: the tasks stay unseen and go out after the pause.
    if (paused) {
      summary.paused += 1;
      return;
    }

    const seen = await store.seenIssueIds(person.id);
    // An issue that left the person (reassigned, closed) is forgotten, so coming back counts as new.
    // An empty answer is not trusted for this: a lost view of Linear would make the whole backlog new again.
    if (mine.length > 0) await store.pruneSeen(person.id, mine.map((issue) => issue.id));
    for (const issue of mine) {
      if (seen.has(issue.id)) continue;
      if (!isOpen(issue, doneStateName)) {
        // Already in review or finished: never announced.
        await store.markSeen(person.id, issue.id);
        continue;
      }
      if (quiet) {
        summary.held += 1;
        continue;
      }
      await this.announce(member, department, chatId, issue, summary);
    }
  }

  private async announce(
    member: RosterMember,
    department: DepartmentEntry,
    chatId: number,
    issue: LinearIssue,
    summary: NewTaskSummary,
  ): Promise<void> {
    const { store, api, logger } = this.options;
    const { person, entry } = member;
    const snapshot = snapshotOf(issue);
    if (!(await store.claimSeen(person.id, snapshot))) return;
    try {
      const text = newTaskText(snapshot, issue.dueDate, mentionOf(person, entry));
      const sent = await api.sendMessage(chatId, text, {
        message_thread_id: department.topicId,
        disable_notification: true,
        reply_markup: reminderKeyboard(issue.id),
      });
      summary.announced += 1;
      // The buttons under the message find their person through this record.
      await store.recordAnnouncement(person.id, issue.id, chatId, sent.message_id).catch((error: unknown) => {
        logError(logger, error, 'new_task_record_failed');
      });
      await this.options.honks.record({
        chatId,
        messageId: sent.message_id,
        personId: person.id,
        issueId: issue.id,
        kind: 'NEW_TASK',
        identifier: snapshot.identifier,
        title: snapshot.title,
        url: snapshot.url,
        postedAt: this.options.clock(),
      });
      // Group messages are silent; the person is pinged privately. Whatever happens to the ping, the announcement stands.
      const ping = await pingPrivately(
        { api, logger, store, now: this.options.clock() },
        person,
        entry,
        { kind: 'new task', departmentName: department.name, issue: snapshot },
        { chatId, topicId: department.topicId, messageId: sent.message_id },
      );
      if (ping === 'sent') summary.pinged += 1;
      if (ping === 'no-telegram-id') summary.noPing += 1;
    } catch (error) {
      logError(logger, error, 'new_task_send_failed');
      // A bot that was removed from the group (403) is not asked again every five minutes; any other failure is retried at the next poll.
      if (error instanceof GrammyError && error.error_code === 403) return;
      await store.releaseSeen(person.id, issue.id);
      summary.failures += 1;
    }
  }
}

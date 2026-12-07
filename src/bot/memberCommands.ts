import { randomUUID } from 'node:crypto';
import type { DepartmentsConfig, PeopleDirectory } from '../config';
import * as copy from '../copy';
import { addDays, berlinDate, berlinInstant, type Clock } from '../domain/dates';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { isOpen, orderTasks } from '../services/issues';
import { mentionOf, postInTopic } from '../services/pauses';
import { PersonConflictError, type Store } from '../store/types';
import { identify, type BotContext, type Member } from './context';

export const MIN_PAUSE_DAYS = 1;
export const MAX_PAUSE_DAYS = 14;

export interface MemberCommandOptions {
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
  clock: Clock;
  doneStateName: string;
  reminderHour: number;
  /** Where the pause and resume posts go; without it nothing is posted. */
  departments: DepartmentsConfig | null;
}

/** The answer to /pause or /resume, and the topic the lasting ⏸ or ▶️ line went to (null when none was posted). */
export interface Outcome {
  answer: string;
  lineTopic: number | null;
}

/** The sender as a member, or why not, with the line a private chat answers. */
export type Connected =
  | { ok: true; member: Member; fresh: boolean }
  | { ok: false; reason: 'stranger' | 'elsewhere' | 'linear'; text: string };

/**
 * What /pause, /resume and /tasks do for the sender. The private chat and the
 * department group share these: each returns the text of its answer and the
 * caller decides how it is sent. The pause and resume lines in the sender's
 * department topic are posted here, wherever the command came from.
 */
export function createMemberCommands(options: MemberCommandOptions) {
  const { store, linear, people, logger, clock, doneStateName, reminderHour, departments } = options;

  /**
   * The sender as a member, linked to their config entry on first use: by
   * Telegram id when already linked, else through the entry that lists their
   * Telegram id in people.json. A username alone never links. Says nothing itself.
   */
  async function connect(ctx: BotContext): Promise<Connected> {
    const known = await identify(ctx, store, people);
    if (known) return { ok: true, member: known, fresh: false };
    const entry = ctx.from ? people.findByTelegramId(ctx.from.id) : undefined;
    if (!ctx.from || !entry) return { ok: false, reason: 'stranger', text: copy.notForYou };
    let person = await store.findPersonByEmail(entry.linearEmail);
    if (person?.telegramId != null) {
      // The entry belongs to another Telegram account (a username that changed hands).
      return { ok: false, reason: 'elsewhere', text: copy.startAlreadyLinkedElsewhere };
    }
    if (!person) {
      let user;
      try {
        user = await linear.findUserByEmail(entry.linearEmail);
      } catch (error) {
        logError(logger, error, 'start_linear_lookup_failed');
        return { ok: false, reason: 'linear', text: copy.startLinearDown };
      }
      if (!user) return { ok: false, reason: 'linear', text: copy.startLinearUnknown(entry.linearEmail) };
      person = await store.ensurePerson({ id: randomUUID(), email: entry.linearEmail, linearUserId: user.id });
    }
    try {
      const linked = await store.linkTelegram(person.id, ctx.from.id);
      logger.info({ event: 'person_linked' }, 'person linked');
      return { ok: true, member: { person: linked, entry }, fresh: true };
    } catch (error) {
      if (!(error instanceof PersonConflictError)) throw error;
      // Two taps at once: the second sees the link made by the first.
      const again = await identify(ctx, store, people);
      if (again) return { ok: true, member: again, fresh: false };
      return { ok: false, reason: 'elsewhere', text: copy.startAlreadyLinkedElsewhere };
    }
  }

  const pauseDeps = (ctx: BotContext) => ({ store, api: ctx.api, departments, logger });

  /** Pauses the member's reminders; `arg` is the text after the command. Returns the answer. */
  async function pause(ctx: BotContext, member: Member, arg: string): Promise<Outcome> {
    const { person, entry } = member;
    const text = arg.trim();
    const parsed = text === '' ? 7 : /^(\d{1,2})d?$/i.exec(text)?.[1];
    const days = Number(parsed);
    if (parsed === undefined || !Number.isInteger(days) || days < MIN_PAUSE_DAYS || days > MAX_PAUSE_DAYS) {
      return { answer: copy.pauseUsage, lineTopic: null };
    }
    // The pause ends at the reminder hour on the end date, Berlin time.
    const endDate = addDays(berlinDate(clock()), days);
    await store.setPause(person.id, berlinInstant(endDate, reminderHour));
    const lineTopic = await postInTopic(pauseDeps(ctx), entry, copy.pausedPost(mentionOf(person, entry), endDate));
    return { answer: copy.pauseConfirmed(endDate, reminderHour), lineTopic };
  }

  async function resume(ctx: BotContext, member: Member): Promise<Outcome> {
    const { person, entry } = member;
    if (!(await store.clearPause(person.id))) return { answer: copy.notPaused, lineTopic: null };
    const lineTopic = await postInTopic(pauseDeps(ctx), entry, copy.resumedPost(mentionOf(person, entry)));
    return { answer: copy.resumeConfirmed, lineTopic };
  }

  /** The member's open tasks, soonest deadline first. */
  async function tasks(member: Member): Promise<string> {
    let issues: LinearIssue[];
    try {
      issues = await linear.listAssignedOpenIssues(member.person.linearUserId);
    } catch (error) {
      logError(logger, error, 'tasks_fetch_failed');
      return copy.tasksLinearDown;
    }
    const open = orderTasks(
      issues.filter((issue) => issue.assigneeId === member.person.linearUserId && isOpen(issue, doneStateName)),
    );
    if (open.length === 0) return copy.tasksNone;
    return copy.tasksList(open.slice(0, copy.MAX_TASKS_LISTED), open.length, berlinDate(clock()));
  }

  return { connect, pause, resume, tasks };
}

export type MemberCommands = ReturnType<typeof createMemberCommands>;

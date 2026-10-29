import { randomUUID } from 'node:crypto';
import { Composer } from 'grammy';
import type { DepartmentsConfig, PeopleDirectory } from '../config';
import * as copy from '../copy';
import { addDays, berlinDate, berlinInstant, type Clock } from '../domain/dates';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { isOpen, orderTasks } from '../services/issues';
import { mentionOf, postInTopic } from '../services/pauses';
import { PersonConflictError, type Store } from '../store/types';
import { identify, type BotContext, type Member } from './context';

export interface PrivateOptions {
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

export const MIN_PAUSE_DAYS = 1;
export const MAX_PAUSE_DAYS = 14;

/** /start, /tasks, /help and everything else typed in a private chat. */
export function privateComposer(options: PrivateOptions): Composer<BotContext> {
  const { store, linear, people, logger, clock, doneStateName, reminderHour, departments } = options;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  /**
   * The sender as a member, linked to their config entry on first use: by
   * Telegram id when already linked, else by username through the entry's
   * Linear email. Replies itself when it cannot (not an executive, Linear
   * down, entry linked to another account) and returns null.
   */
  async function connect(ctx: BotContext): Promise<{ member: Member; fresh: boolean } | null> {
    const known = await identify(ctx, store, people);
    if (known) return { member: known, fresh: false };
    const entry = people.findByUsername(ctx.from?.username);
    if (!ctx.from || !entry) {
      await ctx.reply(copy.notForYou);
      return null;
    }
    let person = await store.findPersonByEmail(entry.linearEmail);
    if (person?.telegramId != null) {
      // The entry belongs to another Telegram account (a username that changed hands).
      await ctx.reply(copy.startAlreadyLinkedElsewhere);
      return null;
    }
    if (!person) {
      let user;
      try {
        user = await linear.findUserByEmail(entry.linearEmail);
      } catch (error) {
        logError(logger, error, 'start_linear_lookup_failed');
        await ctx.reply(copy.startLinearDown);
        return null;
      }
      if (!user) {
        await ctx.reply(copy.startLinearUnknown(entry.linearEmail));
        return null;
      }
      person = await store.ensurePerson({ id: randomUUID(), email: entry.linearEmail, linearUserId: user.id });
    }
    try {
      const linked = await store.linkTelegram(person.id, ctx.from.id);
      logger.info({ event: 'person_linked' }, 'person linked');
      return { member: { person: linked, entry }, fresh: true };
    } catch (error) {
      if (!(error instanceof PersonConflictError)) throw error;
      // Two taps at once: the second sees the link made by the first.
      const again = await identify(ctx, store, people);
      if (again) return { member: again, fresh: false };
      await ctx.reply(copy.startAlreadyLinkedElsewhere);
      return null;
    }
  }

  priv.command('start', async (ctx) => {
    const connected = await connect(ctx);
    if (!connected) return;
    const { member, fresh } = connected;
    await ctx.reply(fresh ? copy.welcome(member.entry.name, member.entry.linearEmail, reminderHour) : copy.welcomeBack(member.entry.name));
  });

  const pauseDeps = (ctx: BotContext) => ({ store, api: ctx.api, departments, logger });

  priv.command('pause', async (ctx) => {
    const connected = await connect(ctx);
    if (!connected) return;
    const { person, entry } = connected.member;
    const arg = ctx.match.trim();
    const parsed = arg === '' ? 7 : /^(\d{1,2})d?$/i.exec(arg)?.[1];
    const days = Number(parsed);
    if (parsed === undefined || !Number.isInteger(days) || days < MIN_PAUSE_DAYS || days > MAX_PAUSE_DAYS) {
      await ctx.reply(copy.pauseUsage);
      return;
    }
    // The pause ends at the reminder hour on the end date, Berlin time.
    const endDate = addDays(berlinDate(clock()), days);
    await store.setPause(person.id, berlinInstant(endDate, reminderHour));
    await ctx.reply(copy.pauseConfirmed(endDate, reminderHour));
    await postInTopic(pauseDeps(ctx), entry, copy.pausedPost(mentionOf(person, entry), endDate));
  });

  priv.command('resume', async (ctx) => {
    const connected = await connect(ctx);
    if (!connected) return;
    const { person, entry } = connected.member;
    if (!(await store.clearPause(person.id))) {
      await ctx.reply(copy.notPaused);
      return;
    }
    await ctx.reply(copy.resumeConfirmed);
    await postInTopic(pauseDeps(ctx), entry, copy.resumedPost(mentionOf(person, entry)));
  });

  priv.command('help', async (ctx) => {
    if (!(await identify(ctx, store, people))) {
      await ctx.reply(copy.notForYou);
      return;
    }
    await ctx.reply(copy.help(reminderHour, doneStateName));
  });

  priv.command('tasks', async (ctx) => {
    const member = await identify(ctx, store, people);
    if (!member) {
      await ctx.reply(copy.notForYou);
      return;
    }
    let issues: LinearIssue[];
    try {
      issues = await linear.listAssignedOpenIssues(member.person.linearUserId);
    } catch (error) {
      logError(logger, error, 'tasks_fetch_failed');
      await ctx.reply(copy.tasksLinearDown);
      return;
    }
    const open = orderTasks(
      issues.filter((issue) => issue.assigneeId === member.person.linearUserId && isOpen(issue, doneStateName)),
    );
    if (open.length === 0) {
      await ctx.reply(copy.tasksNone);
      return;
    }
    await ctx.reply(copy.tasksList(open.slice(0, copy.MAX_TASKS_LISTED), open.length, berlinDate(clock())));
  });

  // Any other message: a short pointer for members, the one polite line for everyone else.
  priv.on('message', async (ctx) => {
    const member = await identify(ctx, store, people);
    await ctx.reply(member ? copy.hintLinked : copy.notForYou);
  });

  return composer;
}

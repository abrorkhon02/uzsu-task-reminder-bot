import { randomUUID } from 'node:crypto';
import { Composer } from 'grammy';
import type { PeopleDirectory } from '../config';
import * as copy from '../copy';
import { berlinDate, type Clock } from '../domain/dates';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { isOpen, orderTasks } from '../services/issues';
import { PersonConflictError, type Store } from '../store/types';
import { identify, type BotContext } from './context';

export interface PrivateOptions {
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
  clock: Clock;
  doneStateName: string;
  reminderHour: number;
}

/** /start, /tasks, /help and everything else typed in a private chat. */
export function privateComposer(options: PrivateOptions): Composer<BotContext> {
  const { store, linear, people, logger, clock, doneStateName, reminderHour } = options;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  priv.command('start', async (ctx) => {
    const member = await identify(ctx, store, people);
    if (member) {
      await ctx.reply(copy.welcomeBack(member.entry.name));
      return;
    }
    const entry = people.findByUsername(ctx.from?.username);
    if (!ctx.from || !entry) {
      await ctx.reply(copy.notForYou);
      return;
    }
    let person = await store.findPersonByEmail(entry.linearEmail);
    if (person?.telegramId != null) {
      // The entry belongs to another Telegram account (a username that changed hands).
      await ctx.reply(copy.startAlreadyLinkedElsewhere);
      return;
    }
    if (!person) {
      let user;
      try {
        user = await linear.findUserByEmail(entry.linearEmail);
      } catch (error) {
        logError(logger, error, 'start_linear_lookup_failed');
        await ctx.reply(copy.startLinearDown);
        return;
      }
      if (!user) {
        await ctx.reply(copy.startLinearUnknown(entry.linearEmail));
        return;
      }
      person = await store.ensurePerson({ id: randomUUID(), email: entry.linearEmail, linearUserId: user.id });
    }
    try {
      await store.linkTelegram(person.id, ctx.from.id);
    } catch (error) {
      if (!(error instanceof PersonConflictError)) throw error;
      // Two /start taps at once: the second sees the link made by the first.
      const again = await identify(ctx, store, people);
      await ctx.reply(again ? copy.welcomeBack(again.entry.name) : copy.startAlreadyLinkedElsewhere);
      return;
    }
    logger.info({ event: 'person_linked' }, 'person linked');
    await ctx.reply(copy.welcome(entry.name, entry.linearEmail, reminderHour));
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

import { Bot, type BotConfig, type Transformer } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import type { DepartmentsConfig, PeopleDirectory } from './config';
import { toast } from './copy';
import { systemClock, type Clock } from './domain/dates';
import type { LinearClient } from './linear/types';
import { logError, type Logger } from './logger';
import { actionsComposer } from './bot/actions';
import type { BotContext } from './bot/context';
import { groupCommands } from './bot/groupCommands';
import { groupGuard } from './bot/groupGuard';
import { createMemberCommands } from './bot/memberCommands';
import { privateComposer } from './bot/private';
import { syncCommands, syncDescriptions } from './bot/profile';
import { MAX_RETRY_ATTEMPTS, MAX_RETRY_DELAY_SECONDS, rateLimitRetry } from './bot/rateLimitRetry';
import { BoardService } from './services/boards';
import { NewTaskService } from './services/newTasks';
import { HonkService } from './services/honks';
import { PingCleanup } from './services/pings';
import { ReminderService } from './services/reminders';
import type { Store } from './store/types';
import { realSleep, type Sleep } from './text';

export interface AppOptions {
  token: string;
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
  doneStateName: string;
  reminderHour: number;
  /** The department group and its topics; main.ts requires it, tests may leave it out. */
  departments?: DepartmentsConfig | null;
  clock?: Clock;
  /** Set in tests so the bot never calls getMe. */
  botInfo?: UserFromGetMe;
  /** Delay function for 429 waits; tests pass one that does not wait. */
  sleep?: Sleep;
  /**
   * Innermost API transformer, installed before the HTML parse mode so it
   * sees the final payload. Tests pass the offline Telegram stub here.
   */
  transport?: Transformer;
}

export interface App {
  bot: Bot<BotContext>;
  reminders: ReminderService;
  /** Null when config/departments.json is absent. */
  boards: BoardService | null;
  newTasks: NewTaskService;
  /** Deletes the private pings left at the end of their day. */
  pings: PingCleanup;
  /** Removes the group messages that are handled, replaced or closed. */
  honks: HonkService;
  /** One poll: the department boards, then the new-task messages. Joins a queue, so polls never overlap. */
  poll: () => Promise<void>;
  /** Sets the command menu where it differs from copy.ts. */
  syncCommands: () => Promise<boolean>;
  /** Sets the short description and description where they differ from copy.ts. */
  syncDescriptions: () => Promise<boolean>;
  /** Both syncs for startup; a failure of either is logged and never stops the start. */
  syncProfile: () => Promise<void>;
  /** Stops polling Telegram, then waits for the reminder run and the poll in progress. The timers must be stopped first. */
  shutdown: () => Promise<void>;
}

/** Methods whose text is sent in HTML parse mode. */
const HTML_METHODS = new Set(['sendMessage', 'editMessageText']);

/**
 * Every message and edit is sent in HTML parse mode. copy.ts escapes all
 * Linear and user text, so input is never read as markup. Link previews are
 * off: a preview card under every reminder would bury the text.
 */
export const htmlParseMode: Transformer = (prev, method, payload, signal) => {
  if (HTML_METHODS.has(method) && payload) {
    const options = {
      ...('parse_mode' in payload ? {} : { parse_mode: 'HTML' }),
      ...('link_preview_options' in payload ? {} : { link_preview_options: { is_disabled: true } }),
    };
    return prev(method, { ...payload, ...options } as typeof payload, signal);
  }
  return prev(method, payload, signal);
};

export function createApp(options: AppOptions): App {
  const clock = options.clock ?? systemClock;
  const config: BotConfig<BotContext> = options.botInfo ? { botInfo: options.botInfo } : {};
  const bot = new Bot<BotContext>(options.token, config);
  if (options.transport) bot.api.config.use(options.transport);
  // Flood control (429): wait as Telegram asks and repeat the call.
  bot.api.config.use(
    rateLimitRetry({
      maxRetryAttempts: MAX_RETRY_ATTEMPTS,
      maxDelaySeconds: MAX_RETRY_DELAY_SECONDS,
      sleep: options.sleep ?? realSleep,
    }),
  );
  bot.api.config.use(htmlParseMode);

  // Errors are logged by name and code only; the update is never logged.
  bot.catch((error) => logError(options.logger, error.error, 'update_failed'));

  const shared = {
    store: options.store,
    linear: options.linear,
    people: options.people,
    logger: options.logger,
    doneStateName: options.doneStateName,
  };
  const boards = options.departments
    ? new BoardService({
        store: options.store,
        linear: options.linear,
        api: bot.api,
        config: options.departments,
        people: options.people,
        doneStateName: options.doneStateName,
        logger: options.logger,
        clock,
      })
    : null;
  bot.use(groupGuard(options.logger, options.departments?.chatId));
  const memberCommandOptions = {
    ...shared,
    clock,
    reminderHour: options.reminderHour,
    departments: options.departments ?? null,
  };
  const members = createMemberCommands(memberCommandOptions);
  if (boards && options.departments) {
    bot.use(groupCommands({ config: options.departments, boards, members, logger: options.logger }));
  }
  bot.use(actionsComposer({ ...shared, clock, departments: options.departments ?? null }));
  bot.use(privateComposer(memberCommandOptions));
  // Any other button press, for example one on a very old message.
  bot.on('callback_query', async (ctx) => {
    await ctx.answerCallbackQuery({ text: toast.stale });
  });

  const honks = new HonkService({
    store: options.store,
    linear: options.linear,
    api: bot.api,
    logger: options.logger,
    clock,
    doneStateName: options.doneStateName,
  });
  const reminders = new ReminderService({
    ...shared,
    honks,
    api: bot.api,
    clock,
    reminderHour: options.reminderHour,
    departments: options.departments ?? null,
  });
  const newTasks = new NewTaskService({ ...shared, honks, api: bot.api, clock, departments: options.departments ?? null });

  const pings = new PingCleanup({ store: options.store, api: bot.api, logger: options.logger, clock });

  let polling: Promise<unknown> = Promise.resolve();
  const poll = (): Promise<void> => {
    const run = async (): Promise<void> => {
      if (boards) await boards.refreshAll().catch((error: unknown) => logError(options.logger, error, 'board_poll_failed'));
      await newTasks.run().catch((error: unknown) => logError(options.logger, error, 'new_task_poll_failed'));
      await honks.sweep().catch((error: unknown) => logError(options.logger, error, 'honk_sweep_failed'));
      await pings.run().catch((error: unknown) => logError(options.logger, error, 'ping_cleanup_failed'));
    };
    const result = polling.then(run);
    polling = result.catch(() => undefined);
    return result;
  };

  const syncProfileSteps = async (): Promise<void> => {
    await syncCommands(bot.api, options.departments?.chatId).catch((error: unknown) => logError(options.logger, error, 'command_sync_failed'));
    await syncDescriptions(bot.api).catch((error: unknown) => logError(options.logger, error, 'description_sync_failed'));
  };

  const shutdown = async (): Promise<void> => {
    await bot.stop().catch((error: unknown) => logError(options.logger, error, 'bot_stop_failed'));
    await Promise.all([reminders.idle(), polling]);
  };

  return {
    bot,
    reminders,
    boards,
    newTasks,
    pings,
    honks,
    poll,
    syncCommands: () => syncCommands(bot.api, options.departments?.chatId),
    syncDescriptions: () => syncDescriptions(bot.api),
    syncProfile: syncProfileSteps,
    shutdown,
  };
}

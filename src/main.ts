import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createApp } from './app';
import { ConfigError, loadDepartments, loadPeople, parseEnv, PeopleDirectory } from './config';
import { HttpLinearClient } from './linear/http';
import { createLogger, logError } from './logger';
import { scheduleEvery } from './scheduler';
import { PrismaStore } from './store/prismaStore';

/** How often the bot checks whether the daily run is owed. */
const TICK_MS = 60 * 1000;
/** How often the department boards and the new-task messages are brought up to date. */
const POLL_MS = 5 * 60 * 1000;

async function main(): Promise<void> {
  const env = parseEnv(process.env);
  const people = new PeopleDirectory(loadPeople(resolve(process.cwd(), 'config/people.json')));
  // Reminders are posted in the department topics, so the file is required.
  const departments = loadDepartments(resolve(process.cwd(), 'config/departments.json'));
  if (!departments) throw new ConfigError('departments config is missing: reminders are posted in the department topics');
  const logger = createLogger(env.LOG_LEVEL);

  // No query or parameter logging. Errors surface as exceptions and are
  // logged by name and code.
  const prisma = new PrismaClient({ log: [], errorFormat: 'minimal' });
  const store = new PrismaStore(prisma);
  const linear = new HttpLinearClient({ apiKey: env.LINEAR_API_KEY, logger });
  const app = createApp({
    token: env.BOT_TOKEN,
    store,
    linear,
    people,
    logger,
    doneStateName: env.DONE_STATE_NAME,
    reminderHour: env.REMINDER_HOUR,
    departments,
  });

  process.on('unhandledRejection', (error) => logError(logger, error, 'unhandled_rejection'));
  process.on('uncaughtException', (error) => {
    logError(logger, error, 'uncaught_exception');
    process.exit(1);
  });

  const stopTick = scheduleEvery(logger, 'reminder_run', TICK_MS, () => app.reminders.runIfDue());
  const stopPoll = scheduleEvery(logger, 'poll', POLL_MS, () => app.poll());

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    stopTick();
    stopPoll();
    void app.bot
      .stop()
      .catch((error: unknown) => logError(logger, error, 'bot_stop_failed'))
      .finally(() => {
        void prisma.$disconnect().finally(() => process.exit(0));
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await prisma.$connect();
  await app.bot.init();
  await app.syncCommands();
  await app.syncDescriptions().catch((error: unknown) => logError(logger, error, 'description_sync_failed'));
  // Catch-up: when today's run is owed and has not completed, it starts now.
  // The call joins the same queue as the timer, so the two never overlap.
  app.reminders.runIfDue().catch((error: unknown) => logError(logger, error, 'startup_run_failed'));
  // The first poll after a release seeds every linked person silently, then posts the boards.
  app.poll().catch((error: unknown) => logError(logger, error, 'startup_poll_failed'));
  await app.bot.start({
    // my_chat_member: the bot learns it was added to a group or channel, and leaves.
    allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    onStart: () => logger.info('bot started'),
  });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    // Config errors name paths and rules only, never values.
    process.stderr.write(`${error.message}\n`);
  } else {
    const name = error instanceof Error ? error.name : typeof error;
    process.stderr.write(`startup failed: ${name}\n`);
  }
  process.exit(1);
});

import { Writable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { BotError } from 'grammy';
import type { Update } from 'grammy/types';
import { expect } from 'vitest';
import { createApp, type App } from '../../src/app';
import type { BotContext } from '../../src/bot/context';
import { parseDepartments, parsePeople, PeopleDirectory } from '../../src/config';
import { createLogger, type Logger } from '../../src/logger';
import { PrismaStore } from '../../src/store/prismaStore';
import type { Store } from '../../src/store/types';
import { FakeLinear, makeIssue, STATES, TEAMS } from './fakeLinear';
import { MemoryStore } from './memoryStore';
import { BOT_INFO, TelegramStub, TEST_TOKEN, groupCallback, privateCallback, privateText, user, type ShownMessage } from './telegram';

/** Wednesday 28 October 2026, 09:00 in Berlin (CET, UTC+1: daylight saving ended on 25 October). */
export const NINE_BERLIN = new Date('2026-10-28T08:00:00.000Z');

/** The Telegram accounts of the tests. Amina's username differs in case from her config entry. */
export const TG = {
  amina: user(7001, 'Amina', 'aminak'),
  bek: user(7002, 'Bek', 'bekzod_n'),
  dilnoza: user(7003, 'Dilnoza', 'dilnoza_s'),
  stranger: user(7999, 'Stranger', 'some_stranger'),
  noUsername: user(7998, 'Hidden'),
};

export const LINEAR_IDS = { amina: 'lu-amina', bek: 'lu-bek', dilnoza: 'lu-dilnoza' };

export const PEOPLE_CONFIG = [
  { name: 'Amina Karimova', telegramUsername: 'AminaK', telegramId: 7001, linearEmail: 'Amina.Karimova@example.org' },
  { name: 'Bekzod Nurov', telegramUsername: 'bekzod_n', telegramId: 7002, linearEmail: 'bekzod@example.org' },
  { name: 'Dilnoza Saidova', telegramUsername: 'dilnoza_s', telegramId: 7003, linearEmail: 'dilnoza@example.org' },
];

/** The department group of the tests: the Operations topic holds Amina and Bek, Finance holds Dilnoza. */
export const GROUP = { chatId: -1001000000300, opsTopic: 11, financeTopic: 12 };

export const DEPARTMENTS_CONFIG = {
  chatId: GROUP.chatId,
  departments: [
    {
      key: 'ops',
      name: 'Operations',
      emoji: '🛠',
      topicId: GROUP.opsTopic,
      members: ['amina.karimova@example.org', 'bekzod@example.org'],
    },
    { key: 'finance', name: 'Finance', emoji: '💶', topicId: GROUP.financeTopic, members: ['dilnoza@example.org'] },
  ],
};

let sharedPrisma: PrismaClient | null = null;

export function usingPrisma(): boolean {
  return process.env.TEST_STORE === 'prisma';
}

export function testPrisma(): PrismaClient {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required for database tests');
  sharedPrisma ??= new PrismaClient({ datasourceUrl: url, log: [] });
  return sharedPrisma;
}

/** Empties every table. Only ever pointed at the throwaway test database. */
export async function truncateAll(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "sent_reminders", "pings", "honks", "snoozes", "issue_mutes", "seen_issues", "department_boards", "people", "bot_state" CASCADE');
}

async function makeStore(): Promise<Store> {
  if (!usingPrisma()) return new MemoryStore();
  const prisma = testPrisma();
  await truncateAll(prisma);
  return new PrismaStore(prisma);
}

export interface Harness {
  app: App;
  tg: TelegramStub;
  store: Store;
  linear: FakeLinear;
  logs: string[];
  logger: Logger;
  now: { value: Date };
  /** Every 429 wait the app asked for, in ms (tests never actually wait). */
  sleeps: number[];
  send(update: Update): Promise<void>;
}

export interface HarnessOptions {
  /** Reuse a store as it is, as after a restart; otherwise a fresh, empty one. */
  store?: Store;
  /** Reuse the Linear fake of an earlier harness. */
  linear?: FakeLinear;
  now?: Date;
  doneStateName?: string;
  reminderHour?: number;
  people?: unknown;
  /** The department group; DEPARTMENTS_CONFIG when left out, none (boards off, nowhere to post) when null. */
  departments?: unknown;
}

/** The Linear workspace of the tests: three users, with the emails of PEOPLE_CONFIG. */
export function seedLinear(linear: FakeLinear): FakeLinear {
  linear.addUser({ id: LINEAR_IDS.amina, name: 'Amina Karimova', email: 'amina.karimova@example.org' });
  linear.addUser({ id: LINEAR_IDS.bek, name: 'Bekzod Nurov', email: 'bekzod@example.org' });
  linear.addUser({ id: LINEAR_IDS.dilnoza, name: 'Dilnoza Saidova', email: 'dilnoza@example.org' });
  return linear;
}

/** A bot on the offline Telegram stub and the fake Linear. */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      logs.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger('trace', sink);
  const store = options.store ?? (await makeStore());
  const linear = options.linear ?? seedLinear(new FakeLinear());
  const now = { value: options.now ?? NINE_BERLIN };
  const tg = new TelegramStub();
  const sleeps: number[] = [];
  const app = createApp({
    token: TEST_TOKEN,
    store,
    linear,
    people: new PeopleDirectory(parsePeople(options.people ?? PEOPLE_CONFIG)),
    logger,
    doneStateName: options.doneStateName ?? 'In Review',
    reminderHour: options.reminderHour ?? 9,
    departments: options.departments === null ? null : parseDepartments(options.departments ?? DEPARTMENTS_CONFIG),
    clock: () => now.value,
    botInfo: BOT_INFO,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    transport: tg.transformer,
  });
  // bot.handleUpdate rethrows middleware errors; the polling loop of
  // bot.start() hands them to the installed error handler instead. The
  // harness does the same, so tests exercise the production handler.
  const send = async (update: Update): Promise<void> => {
    try {
      await app.bot.handleUpdate(update);
    } catch (error) {
      if (error instanceof BotError) await app.bot.errorHandler(error as BotError<BotContext>);
      else throw error;
    }
    // Every message the bot sent must parse as Telegram HTML, carry a
    // well-formed keyboard and keep callback data within 64 bytes.
    expect(tg.htmlErrors).toEqual([]);
    expect(tg.markupErrors).toEqual([]);
    expect(tg.dataErrors).toEqual([]);
  };
  return { app, tg, store, linear, logs, logger, now, sleeps, send };
}

/** Links an executive the way a person does: by sending /start. */
export async function link(h: Harness, who: (typeof TG)[keyof typeof TG]): Promise<void> {
  await h.send(privateText(who, '/start'));
}

/** Presses the button with the given callback data on a message, wherever the message is shown (private chat or group). */
export async function press(h: Harness, who: (typeof TG)[keyof typeof TG], message: ShownMessage, data: string): Promise<void> {
  if (message.chatId < 0) {
    await h.send(groupCallback(who, message.chatId, data, message.messageId, message.threadId));
  } else {
    await h.send(privateCallback(who, data, message.messageId));
  }
}

export { makeIssue, STATES, TEAMS };

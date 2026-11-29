import { Composer } from 'grammy';
import type { DepartmentsConfig, PeopleDirectory } from '../config';
import * as copy from '../copy';
import type { Clock } from '../domain/dates';
import type { LinearClient } from '../linear/types';
import type { Logger } from '../logger';
import type { Store } from '../store/types';
import { identify, type BotContext } from './context';
import { createMemberCommands } from './memberCommands';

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

/** /start, /tasks, /help and everything else typed in a private chat. */
export function privateComposer(options: PrivateOptions): Composer<BotContext> {
  const { store, people, doneStateName, reminderHour } = options;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  const commandsFor = createMemberCommands(options);

  priv.command('start', async (ctx) => {
    const connected = await commandsFor.connect(ctx);
    if (!connected.ok) {
      await ctx.reply(connected.text);
      return;
    }
    const { member, fresh } = connected;
    await ctx.reply(fresh ? copy.welcome(member.entry.name, member.entry.linearEmail, reminderHour) : copy.welcomeBack(member.entry.name));
  });

  priv.command('pause', async (ctx) => {
    const connected = await commandsFor.connect(ctx);
    if (!connected.ok) {
      await ctx.reply(connected.text);
      return;
    }
    await ctx.reply((await commandsFor.pause(ctx, connected.member, ctx.match)).answer);
  });

  priv.command('resume', async (ctx) => {
    const connected = await commandsFor.connect(ctx);
    if (!connected.ok) {
      await ctx.reply(connected.text);
      return;
    }
    await ctx.reply((await commandsFor.resume(ctx, connected.member)).answer);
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
    await ctx.reply(member ? await commandsFor.tasks(member) : copy.notForYou);
  });

  // Any other message: a short pointer for members, the one polite line for everyone else.
  priv.on('message', async (ctx) => {
    const member = await identify(ctx, store, people);
    await ctx.reply(member ? copy.hintLinked : copy.notForYou);
  });

  return composer;
}

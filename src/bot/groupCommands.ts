import { Composer } from 'grammy';
import type { DepartmentsConfig } from '../config';
import * as copy from '../copy';
import { logError, type Logger } from '../logger';
import type { BoardService } from '../services/boards';
import type { BotContext, Member } from './context';
import type { MemberCommands, Outcome } from './memberCommands';

/** How long a short answer stays in the group. */
export const ANSWER_LIFETIME_MS = 20 * 1000;
/** How long a task list or the help stays in the group. */
export const LIST_LIFETIME_MS = 60 * 1000;

export interface GroupCommandOptions {
  config: DepartmentsConfig;
  boards: BoardService;
  members: MemberCommands;
  logger: Logger;
}

/**
 * The commands of the department group: /pause, /resume, /tasks, /board and
 * /help, in any topic including General, each acting on the person who sent
 * it. Only people of config/people.json may use them; from anyone else the
 * command is ignored without an answer. The command message is deleted at
 * once. Answers are silent, in the topic of the command, and deleted by an
 * in-memory timer; a timer lost in a restart leaves its answer in the group.
 * The lasting ⏸ and ▶️ lines of /pause and /resume are posted in the topic of
 * the sender's department, not necessarily the topic of the command.
 */
export function groupCommands(options: GroupCommandOptions): Composer<BotContext> {
  const { config, boards, members, logger } = options;
  const composer = new Composer<BotContext>();
  const group = composer.chatType(['group', 'supergroup']).filter((ctx) => ctx.chat?.id === config.chatId);

  /** Answers silently in the topic of the command and removes the answer after `lifetimeMs`. */
  async function answer(ctx: BotContext, text: string, lifetimeMs: number): Promise<void> {
    const chatId = config.chatId;
    try {
      const sent = await ctx.api.sendMessage(chatId, text, {
        disable_notification: true,
        ...(ctx.message?.message_thread_id === undefined ? {} : { message_thread_id: ctx.message.message_thread_id }),
      });
      const timer = setTimeout(() => {
        ctx.api.deleteMessage(chatId, sent.message_id).catch(() => undefined);
      }, lifetimeMs);
      timer.unref();
    } catch (error) {
      logError(logger, error, 'group_answer_failed');
    }
  }

  /** The command message goes first, whoever sent it. Without the right to delete messages it stays. */
  async function removeCommand(ctx: BotContext): Promise<void> {
    if (!ctx.message) return;
    try {
      await ctx.api.deleteMessage(ctx.chat!.id, ctx.message.message_id);
    } catch {
      // Not allowed to delete: the command stays.
    }
  }

  /** Runs `act` for the sender when they are an executive; strangers get no answer at all. */
  function command(name: string, act: (ctx: BotContext, member: Member) => Promise<void>): void {
    group.command(name, async (ctx) => {
      await removeCommand(ctx);
      const connected = await members.connect(ctx);
      if (!connected.ok) {
        // A stranger or a username that belongs to another account is ignored; a Linear outage is worth a word.
        if (connected.reason === 'linear') await answer(ctx, connected.text, ANSWER_LIFETIME_MS);
        return;
      }
      await act(ctx, connected.member);
    });
  }

  /**
   * The answer to /pause or /resume. When the ⏸ or ▶️ line went to the topic of the
   * command it says the same, so no answer is added; from another topic, or
   * when there was no line, the answer is kept.
   */
  async function answerPauseCommand(ctx: BotContext, outcome: Outcome): Promise<void> {
    if (outcome.lineTopic !== null && outcome.lineTopic === ctx.message?.message_thread_id) return;
    await answer(ctx, outcome.answer, ANSWER_LIFETIME_MS);
  }

  command('pause', async (ctx, member) =>
    answerPauseCommand(ctx, await members.pause(ctx, member, typeof ctx.match === 'string' ? ctx.match : '')),
  );
  command('resume', async (ctx, member) => answerPauseCommand(ctx, await members.resume(ctx, member)));
  command('tasks', async (ctx, member) => answer(ctx, await members.tasks(member), LIST_LIFETIME_MS));
  command('help', async (ctx) => answer(ctx, copy.groupHelp, LIST_LIFETIME_MS));
  command('board', async (ctx) => {
    const topicId = ctx.message?.message_thread_id;
    const department = config.departments.find((d) => d.topicId === topicId);
    if (!department) {
      await answer(ctx, copy.boardHint, ANSWER_LIFETIME_MS);
      return;
    }
    try {
      await boards.refreshDepartment(department.key);
    } catch (error) {
      logError(logger, error, 'board_command_failed');
    }
  });

  return composer;
}

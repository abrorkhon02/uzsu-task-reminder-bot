import { Composer } from 'grammy';
import type { DepartmentsConfig, PeopleDirectory } from '../config';
import { logError, type Logger } from '../logger';
import type { BoardService } from '../services/boards';
import type { Store } from '../store/types';
import { identify, type BotContext } from './context';

export interface BoardCommandOptions {
  config: DepartmentsConfig;
  boards: BoardService;
  store: Store;
  people: PeopleDirectory;
  logger: Logger;
}

/**
 * The only thing the bot does in the department group: /board in a
 * department's topic, from a person listed in config/people.json, brings
 * that department's board up to date and removes the command message when
 * it can. Everything else in the group, and /board from anyone else, is
 * ignored without an answer.
 */
export function boardCommand(options: BoardCommandOptions): Composer<BotContext> {
  const { config, boards, store, people, logger } = options;
  const composer = new Composer<BotContext>();
  composer.chatType(['group', 'supergroup']).command('board', async (ctx) => {
    if (ctx.chat.id !== config.chatId) return;
    const topicId = ctx.message.message_thread_id;
    const department = config.departments.find((d) => d.topicId === topicId);
    if (!department) return;
    // A linked executive, or one who is in the config but has not pressed /start yet.
    const known = (await identify(ctx, store, people)) ?? people.findByUsername(ctx.from?.username);
    if (!known) return;
    try {
      await boards.refreshDepartment(department.key);
    } catch (error) {
      logError(logger, error, 'board_command_failed');
    }
    try {
      await ctx.api.deleteMessage(ctx.chat.id, ctx.message.message_id);
    } catch {
      // Without the right to delete messages the command stays.
    }
  });
  return composer;
}

import { Composer } from 'grammy';
import { logError, type Logger } from '../logger';
import type { BotContext } from './context';

/**
 * The bot works in private chats, and in the one department group when
 * boards are configured. Any update from another group, supergroup or
 * channel, including the update that says the bot was added there, makes it
 * leave the chat without a word and without handling the update.
 */
export function groupGuard(logger: Logger, allowedChatId?: number): Composer<BotContext> {
  const composer = new Composer<BotContext>();
  composer.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || chat.type === 'private') return next();
    if (chat.id === allowedChatId) return next();
    const status = ctx.myChatMember?.new_chat_member.status;
    if (status === 'left' || status === 'kicked') return; // Already out.
    try {
      await ctx.api.leaveChat(chat.id);
      logger.info({ event: 'left_unknown_chat' }, 'left unknown chat');
    } catch (error) {
      logError(logger, error, 'leave_unknown_chat_failed');
    }
  });
  return composer;
}

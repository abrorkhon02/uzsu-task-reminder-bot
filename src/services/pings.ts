import { InlineKeyboard, type Api } from 'grammy';
import { button, pingText } from '../copy';
import type { IssueSnapshot, PersonRecord } from '../domain/types';
import { logError, type Logger } from '../logger';

export interface PingDeps {
  api: Pick<Api, 'sendMessage'>;
  logger: Logger;
}

/**
 * The link to a message in a topic of a supergroup:
 * https://t.me/c/<chat id without the -100 prefix>/<topic>/<message>.
 * Null for a chat id that is not a supergroup's.
 */
export function groupMessageUrl(chatId: number, topicId: number, messageId: number): string | null {
  const id = String(chatId);
  if (!id.startsWith('-100')) return null;
  return `https://t.me/c/${id.slice(4)}/${topicId}/${messageId}`;
}

export type PingOutcome = 'sent' | 'no-telegram-id' | 'failed';

/**
 * Pings the person privately, with sound, about a message just posted
 * silently in the group: group messages do not notify anyone, a private
 * message does. The ping is best effort and never retried. It cannot fail the
 * group post: nothing is thrown, and no claim is touched. A person without a
 * Telegram id (who never pressed Start) is skipped.
 */
export async function pingPrivately(
  deps: PingDeps,
  person: PersonRecord,
  about: { kind: 'reminder' | 'new task'; departmentName: string; issue: IssueSnapshot },
  where: { chatId: number; topicId: number; messageId: number },
): Promise<PingOutcome> {
  if (person.telegramId === null) return 'no-telegram-id';
  try {
    const url = groupMessageUrl(where.chatId, where.topicId, where.messageId);
    await deps.api.sendMessage(person.telegramId, pingText(about.kind, about.departmentName, about.issue), {
      ...(url ? { reply_markup: new InlineKeyboard().url(button.openInGroup, url) } : {}),
    });
    return 'sent';
  } catch (error) {
    // A person who blocked the bot or never started it (403) is the normal case; nothing is retried either way.
    logError(deps.logger, error, 'ping_failed');
    return 'failed';
  }
}

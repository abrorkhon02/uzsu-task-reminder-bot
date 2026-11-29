import type { Transformer } from 'grammy';
import type { Update, User, UserFromGetMe } from 'grammy/types';
import { TELEGRAM_MAX_TEXT } from '../../src/text';

// Offline stand-in for the Telegram Bot API. The transformer answers every
// call itself and never calls the next transformer, so no request leaves
// the process.

export const BOT_INFO: UserFromGetMe = {
  id: 4242,
  is_bot: true,
  first_name: 'Reminder Test Bot',
  username: 'reminder_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
} as UserFromGetMe;

export const TEST_TOKEN = '123456:TEST-TOKEN-NOT-A-REAL-TELEGRAM-TOKEN';

export interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
  /** The stub answered this call with an error. */
  failed: boolean;
  /** message_id returned for a successful sendMessage. */
  messageId?: number;
}

/** Tags the bot may use in HTML parse mode. */
const ALLOWED_TAG = /^<(\/?)(b|i|code)>$|^<a href="(?:https:\/\/[^"<>]+|tg:\/\/user\?id=\d+)">$|^<\/a>$/;

/**
 * Checks text as Telegram's HTML parser would for the subset the bot uses:
 * only b, i, code, https links and tg://user mentions, balanced, and no bare "<", ">" or "&".
 * Returns a description of the first problem, or null.
 */
export function htmlProblem(text: string): string | null {
  const stack: string[] = [];
  const tokens = text.match(/<[^>]*>|&[^;\s]*;?|[<>]/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith('&')) {
      if (!/^&(amp|lt|gt|quot);$/.test(token)) return `bad entity ${token}`;
      continue;
    }
    if (token === '<' || token === '>') return 'bare angle bracket';
    const match = ALLOWED_TAG.exec(token);
    if (!match) return `tag not allowed ${token}`;
    const name = token.startsWith('<a') || token === '</a>' ? 'a' : match[2]!;
    const closing = token.startsWith('</');
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return `unbalanced ${token}`;
  }
  return stack.length > 0 ? 'unclosed tag' : null;
}

/** Text as the reader sees it: tags removed and entities decoded. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export interface ShownButton {
  text: string;
  data?: string;
  url?: string;
}

/** A message as the chat shows it now: last text and current inline buttons. */
export interface ShownMessage {
  chatId: number;
  messageId: number;
  /** The HTML as sent. */
  html: string;
  /** The text as the reader sees it. */
  text: string;
  buttons: ShownButton[];
  /** The topic the message is in, for a group message. */
  threadId?: number;
}

function inlineButtons(markup: unknown): ShownButton[] {
  const rows = (markup as { inline_keyboard?: ShownButton[][] } | undefined)?.inline_keyboard;
  return rows
    ? rows.flat().map((b) => ({
        text: b.text,
        ...((b as { callback_data?: string }).callback_data === undefined
          ? {}
          : { data: (b as { callback_data?: string }).callback_data }),
        ...(b.url === undefined ? {} : { url: b.url }),
      }))
    : [];
}

export class TelegramStub {
  /** Every call, in order. */
  readonly calls: ApiCall[] = [];
  private nextMessageId = 1000;
  /** Messages by "<chatId>:<messageId>", as the chat currently shows them. */
  readonly shown = new Map<string, ShownMessage>();
  /** Texts rejected by the HTML check; tests expect this to stay empty. */
  readonly htmlErrors: string[] = [];
  /** Inline keyboards with an empty row; tests expect this to stay empty. */
  readonly markupErrors: string[] = [];
  /** Edits that changed nothing, which Telegram refuses; tests expect this to stay empty. */
  readonly notModified: string[] = [];
  private readonly gone = new Set<string>();
  /** Callback buttons longer than Telegram's 64 bytes; tests expect this to stay empty. */
  readonly dataErrors: string[] = [];
  /** Command menus by scope (the type, or chat:<id> for a chat), as setMyCommands wrote them. */
  readonly commands: Record<string, { command: string; description: string }[]> = {};
  private readonly failures: {
    method: string;
    code: number;
    description: string;
    chatId?: number;
    retryAfter?: number;
  }[] = [];

  /** The next call of `method` (to `chatId`, when given) fails with a Bot API error. */
  failNext(method: string, code: number, description: string, chatId?: number): void {
    this.failures.push({ method, code, description, ...(chatId === undefined ? {} : { chatId }) });
  }

  /** The next `times` calls of `method` are refused by flood control: 429 with `retry_after` seconds. */
  rateLimitNext(method: string, retryAfter: number, times = 1): void {
    for (let i = 0; i < times; i += 1) {
      this.failures.push({ method, code: 429, description: `Too Many Requests: retry after ${retryAfter}`, retryAfter });
    }
  }

  /** The message no longer exists in the chat (deleted by someone); editing it fails like in Telegram. */
  markGone(chatId: number, messageId: number): void {
    this.gone.add(`${chatId}:${messageId}`);
  }

  readonly transformer: Transformer = (_prev, method, payload) => {
    const plain = JSON.parse(JSON.stringify(payload ?? {})) as Record<string, unknown>;
    const call: ApiCall = { method, payload: plain, failed: false };
    this.calls.push(call);
    const rows = (plain.reply_markup as { inline_keyboard?: unknown[][] } | undefined)?.inline_keyboard;
    if (rows?.some((row) => row.length === 0)) this.markupErrors.push(`${method}: empty keyboard row`);
    for (const button of inlineButtons(plain.reply_markup)) {
      if (button.data !== undefined && Buffer.byteLength(button.data) > 64) this.dataErrors.push(button.data);
    }
    if ((method === 'sendMessage' || method === 'editMessageText') && typeof plain.text === 'string') {
      const text = plain.text;
      const problem = plain.parse_mode === 'HTML' ? htmlProblem(text) : null;
      if (problem) {
        this.htmlErrors.push(`${problem} in: ${text.slice(0, 200)}`);
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${problem}` } as never);
      }
      if (plainText(text).length > TELEGRAM_MAX_TEXT) {
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message is too long' } as never);
      }
    }
    if (method === 'editMessageReplyMarkup') {
      const key = `${plain.chat_id as number}:${plain.message_id as number}`;
      if (this.gone.has(key)) {
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' } as never);
      }
      const existing = this.shown.get(key);
      if (existing && JSON.stringify(existing.buttons) === JSON.stringify(inlineButtons(plain.reply_markup))) {
        this.notModified.push(key);
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' } as never);
      }
    }
    if (method === 'editMessageText') {
      const key = `${plain.chat_id as number}:${plain.message_id as number}`;
      if (this.gone.has(key)) {
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' } as never);
      }
      const existing = this.shown.get(key);
      const buttons = JSON.stringify(inlineButtons(plain.reply_markup));
      if (existing && existing.html === plain.text && JSON.stringify(existing.buttons) === buttons) {
        this.notModified.push(key);
        call.failed = true;
        return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' } as never);
      }
    }
    const failureIndex = this.failures.findIndex(
      (f) => f.method === method && (f.chatId === undefined || f.chatId === plain.chat_id),
    );
    if (failureIndex >= 0) {
      call.failed = true;
      const [failure] = this.failures.splice(failureIndex, 1);
      return Promise.resolve({
        ok: false,
        error_code: failure!.code,
        description: failure!.description,
        ...(failure!.retryAfter === undefined ? {} : { parameters: { retry_after: failure!.retryAfter } }),
      } as never);
    }
    const result = this.result(method, plain);
    if (method === 'sendMessage') call.messageId = (result as { message_id: number }).message_id;
    this.track(method, plain, call.messageId);
    return Promise.resolve({ ok: true, result } as never);
  };

  private track(method: string, payload: Record<string, unknown>, sentId?: number): void {
    if (method === 'editMessageReplyMarkup') {
      const key = `${payload.chat_id as number}:${payload.message_id as number}`;
      const existing = this.shown.get(key);
      if (existing) this.shown.set(key, { ...existing, buttons: inlineButtons(payload.reply_markup) });
      return;
    }
    if (method !== 'sendMessage' && method !== 'editMessageText') return;
    const chatId = payload.chat_id as number;
    const messageId = (sentId ?? payload.message_id) as number;
    const existing = this.shown.get(`${chatId}:${messageId}`);
    this.shown.set(`${chatId}:${messageId}`, {
      chatId,
      messageId,
      html: String(payload.text),
      text: plainText(String(payload.text)),
      buttons: inlineButtons(payload.reply_markup),
      ...(existing?.threadId !== undefined
        ? { threadId: existing.threadId }
        : typeof payload.message_thread_id === 'number'
          ? { threadId: payload.message_thread_id }
          : {}),
    });
  }

  private result(method: string, payload: Record<string, unknown>): unknown {
    const chatId = payload.chat_id as number;
    const chat = { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' };
    switch (method) {
      case 'sendMessage':
        this.nextMessageId += 1;
        return { message_id: this.nextMessageId, date: 0, chat, from: BOT_INFO, text: payload.text };
      case 'editMessageText':
        return { message_id: payload.message_id, date: 0, chat, from: BOT_INFO, text: payload.text };
      case 'getMyCommands':
        return this.commands[scopeKey(payload.scope)] ?? [];
      case 'setMyCommands':
        this.commands[scopeKey(payload.scope)] =
          payload.commands as { command: string; description: string }[];
        return true;
      default:
        return true;
    }
  }

  /** Calls of one method, failed attempts excluded. */
  callsOf(method: string): ApiCall[] {
    return this.calls.filter((c) => c.method === method && !c.failed);
  }

  /** Messages delivered to a chat (failed attempts excluded). */
  messagesTo(chatId: number): ApiCall[] {
    return this.callsOf('sendMessage').filter((c) => c.payload.chat_id === chatId);
  }

  /** Messages delivered to one topic of a group chat. */
  messagesIn(chatId: number, topicId: number): ApiCall[] {
    return this.messagesTo(chatId).filter((c) => c.payload.message_thread_id === topicId);
  }

  /**
   * Texts posted in one topic as the reader sees them, department boards
   * (which start with the clipboard icon) left out.
   */
  textsIn(chatId: number, topicId: number): string[] {
    return this.messagesIn(chatId, topicId)
      .map((c) => plainText(String(c.payload.text)))
      .filter((t) => !t.startsWith('📋'));
  }

  /** The newest message the bot posted in a topic, as the chat shows it now. */
  latestIn(chatId: number, topicId: number): ShownMessage {
    const sent = this.messagesIn(chatId, topicId).at(-1);
    if (!sent?.messageId) throw new Error(`nothing posted in topic ${topicId}`);
    return this.message(chatId, sent.messageId);
  }

  /** Texts sent to a chat as the reader sees them. */
  textsTo(chatId: number): string[] {
    return this.messagesTo(chatId).map((c) => plainText(String(c.payload.text)));
  }

  lastTextTo(chatId: number): string {
    return this.textsTo(chatId).at(-1) ?? '';
  }

  /** The message with this id as the chat currently shows it. */
  message(chatId: number, messageId: number): ShownMessage {
    const message = this.shown.get(`${chatId}:${messageId}`);
    if (!message) throw new Error(`no message ${messageId} in chat ${chatId}`);
    return message;
  }

  /** The newest message the bot sent to a chat, as the chat shows it now. */
  latestShown(chatId: number): ShownMessage {
    const sent = this.messagesTo(chatId).at(-1);
    if (!sent?.messageId) throw new Error(`nothing sent to chat ${chatId}`);
    return this.message(chatId, sent.messageId);
  }

  /** Answers to button presses, in order. */
  get answers(): { text: string | undefined; alert: boolean }[] {
    return this.callsOf('answerCallbackQuery').map((c) => ({
      text: c.payload.text as string | undefined,
      alert: c.payload.show_alert === true,
    }));
  }

  reset(): void {
    this.calls.length = 0;
  }
}

function scopeKey(scope: unknown): string {
  const s = scope as { type?: string; chat_id?: number } | undefined;
  if (!s?.type) return 'default';
  return s.type === 'chat' ? `chat:${s.chat_id}` : s.type;
}

let updateId = 1;
let messageId = 1;

export function user(id: number, firstName: string, username?: string): User {
  return { id, is_bot: false, first_name: firstName, ...(username ? { username } : {}) };
}

function commandEntities(text: string) {
  if (!text.startsWith('/')) return {};
  const length = text.split(/\s/)[0]!.length;
  return { entities: [{ type: 'bot_command' as const, offset: 0, length }] };
}

export function privateText(from: User, text: string): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: from.id, type: 'private', first_name: from.first_name },
      from,
      text,
      ...commandEntities(text),
    },
  };
}

/** A button press in a private chat, on the bot message `onMessage`. */
export function privateCallback(from: User, data: string, onMessage: number): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: 'private',
      data,
      message: {
        message_id: onMessage,
        date: 0,
        chat: { id: from.id, type: 'private', first_name: from.first_name },
        from: BOT_INFO,
        text: 'reminder',
      },
    },
  };
}

/** A button press on a message of a supergroup. */
export function groupCallback(from: User, chatId: number, data: string, onMessage: number, threadId?: number): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`,
      from,
      chat_instance: `group${chatId}`,
      data,
      message: {
        message_id: onMessage,
        date: 0,
        chat: { id: chatId, type: 'supergroup', title: 'Some group' },
        from: BOT_INFO,
        text: 'reminder',
        ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
      },
    },
  };
}

export function groupText(from: User, chatId: number, text: string, threadId?: number): Update {
  return {
    update_id: updateId++,
    message: {
      message_id: messageId++,
      date: 0,
      chat: { id: chatId, type: 'supergroup', title: 'Some group' },
      from,
      text,
      ...commandEntities(text),
      ...(threadId ? { message_thread_id: threadId, is_topic_message: true } : {}),
    },
  };
}

/** The bot's own membership changed in a chat, for example it was added to a group. */
export function botMembership(
  chat: { id: number; type: 'group' | 'supergroup' | 'channel' },
  status: 'member' | 'administrator' | 'left' | 'kicked',
  by: User,
): Update {
  return {
    update_id: updateId++,
    my_chat_member: {
      chat: { ...chat, title: 'Some chat' },
      from: by,
      date: 0,
      old_chat_member: { user: BOT_INFO, status: 'left' },
      new_chat_member:
        status === 'kicked' ? { user: BOT_INFO, status, until_date: 0 } : { user: BOT_INFO, status },
    },
  } as unknown as Update;
}

import type { Api } from 'grammy';
import { mention, resumedPost } from '../copy';
import { departmentOf, type DepartmentsConfig, type PersonEntry } from '../config';
import type { PersonRecord } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { effectiveTelegramId } from './roster';

/** How long the pause and resume lines stay in the topic. */
export const NOTICE_LIFETIME_MS = 20 * 1000;

export interface PauseDeps {
  store: Store;
  api: Pick<Api, 'sendMessage' | 'deleteMessage'>;
  departments: DepartmentsConfig | null;
  logger: Logger;
}

/** Whether a person's reminders and new-task messages are off at an instant. */
export function isPaused(person: Pick<PersonRecord, 'pausedUntil'>, now: Date): boolean {
  return person.pausedUntil !== null && now < person.pausedUntil;
}

/** The mention of a person as the group sees it: by Telegram id once known and still matching people.json, else by username. */
export function mentionOf(person: PersonRecord, entry: PersonEntry): string {
  return mention(entry.name, entry.telegramUsername, effectiveTelegramId(person, entry));
}

/**
 * Posts a line in the topic of the person's department, silently, and removes
 * it after NOTICE_LIFETIME_MS by an in-memory timer (a restart in between
 * leaves it in the topic). A person in no department has no topic and
 * nothing is posted. A failure is logged, never thrown: the pause itself
 * stands. Returns the topic the line went to, or null when there is none.
 */
export async function postInTopic(deps: PauseDeps, entry: PersonEntry, text: string): Promise<number | null> {
  const department = deps.departments ? departmentOf(deps.departments, entry.linearEmail) : undefined;
  if (!deps.departments || !department) return null;
  const chatId = deps.departments.chatId;
  try {
    const sent = await deps.api.sendMessage(chatId, text, { message_thread_id: department.topicId, disable_notification: true });
    const timer = setTimeout(() => {
      deps.api.deleteMessage(chatId, sent.message_id).catch(() => undefined);
    }, NOTICE_LIFETIME_MS);
    timer.unref();
    return department.topicId;
  } catch (error) {
    logError(deps.logger, error, 'pause_post_failed');
    return null;
  }
}

/**
 * Ends a pause whose time has come and announces that the reminders are
 * back. The daily run and the new-task poll both call this; the conditional
 * clear lets only one of them announce. The record is updated in place.
 */
export async function endExpiredPause(deps: PauseDeps, person: PersonRecord, entry: PersonEntry, now: Date): Promise<void> {
  const until = person.pausedUntil;
  if (until === null || now < until) return;
  const ended = await deps.store.clearPause(person.id, until);
  person.pausedUntil = null;
  if (ended) {
    await postInTopic(deps, entry, resumedPost(mentionOf(person, entry)));
  }
}

import type { Api } from 'grammy';
import { mention, resumedPost } from '../copy';
import { departmentOf, type DepartmentsConfig, type PersonEntry } from '../config';
import type { PersonRecord } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';

export interface PauseDeps {
  store: Store;
  api: Pick<Api, 'sendMessage'>;
  departments: DepartmentsConfig | null;
  logger: Logger;
}

/** Whether a person's reminders and new-task messages are off at an instant. */
export function isPaused(person: Pick<PersonRecord, 'pausedUntil'>, now: Date): boolean {
  return person.pausedUntil !== null && now < person.pausedUntil;
}

/** The mention of a person as the group sees it: by Telegram id once known, else by username. */
export function mentionOf(person: PersonRecord, entry: PersonEntry): string {
  return mention(entry.name, entry.telegramUsername, person.telegramId);
}

/**
 * Posts a line in the topic of the person's department, silently. A person in
 * no department has no topic and nothing is posted. A failure is logged, never
 * thrown: the pause itself stands.
 */
export async function postInTopic(deps: PauseDeps, entry: PersonEntry, text: string): Promise<void> {
  const department = deps.departments ? departmentOf(deps.departments, entry.linearEmail) : undefined;
  if (!deps.departments || !department) return;
  try {
    await deps.api.sendMessage(deps.departments.chatId, text, { message_thread_id: department.topicId, disable_notification: true });
  } catch (error) {
    logError(deps.logger, error, 'pause_post_failed');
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

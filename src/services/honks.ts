import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import { closedHonkText, replacedHonkText } from '../copy';
import type { Clock } from '../domain/dates';
import type { HonkRecord } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import type { LinearClient } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { isOpen } from './issues';
import { dismissPing } from './pings';

/** A handled honk stays this long after the person pressed a button. */
export const HANDLED_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Rows of removed honks are kept this long, then forgotten. */
const GONE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export type RemovalReason = 'handled' | 'replaced' | 'closed';
/** deleted: the message is gone. shrunk: Telegram refused the delete, the message was cut to one line (for a handled honk, its buttons were removed). gone: it was not there. failed: nothing worked. retry: a transient error, tried again at the next poll. */
export type Removal = 'deleted' | 'shrunk' | 'gone' | 'failed' | 'retry';

export interface HonkSweepSummary {
  deleted: number;
  shrunk: number;
  gone: number;
  failed: number;
}

export interface HonkServiceOptions {
  store: Store;
  linear: LinearClient;
  api: Pick<Api, 'deleteMessage' | 'editMessageText' | 'editMessageReplyMarkup'>;
  logger: Logger;
  clock: Clock;
  doneStateName: string;
}

const NOT_FOUND = /message to (delete|edit) not found|message_id_invalid|message can't be found/i;

function isNotFound(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 && NOT_FOUND.test(error.description);
}

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 && /message is not modified/i.test(error.description);
}

/** An error Telegram answered with a 4xx other than flood control: trying again will not change it. */
function isDefinitive(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code < 500 && error.error_code !== 429;
}

const isNewer = (a: HonkRecord, b: HonkRecord): boolean =>
  a.postedAt.getTime() === b.postedAt.getTime() ? a.messageId > b.messageId : a.postedAt.getTime() > b.postedAt.getTime();

/** Every live honk except the newest of its person and task. */
function supersededHonks(live: readonly HonkRecord[]): HonkRecord[] {
  const newest = new Map<string, HonkRecord>();
  for (const honk of live) {
    const key = `${honk.personId}:${honk.issueId}`;
    const current = newest.get(key);
    if (!current || isNewer(honk, current)) newest.set(key, honk);
  }
  return live.filter((honk) => newest.get(`${honk.personId}:${honk.issueId}`) !== honk);
}

/**
 * The life of the messages the bot posts in the department topics about one
 * task for one person (reminders, snoozed reminders, new-task notices).
 * Every such message is a row. A message lives until it is handled (the
 * person pressed a button: removed 24 hours later), replaced (a newer message
 * about the same task for the same person is posted: removed at once), or its
 * task leaves the person's open work (removed at the next poll). Removing is
 * a delete; when Telegram refuses (for example past 48 hours) the message is
 * cut to one line instead. Everything is rows with due times, so a restart
 * loses nothing.
 */
export class HonkService {
  /** Records for one person and task run one after another, so each sees the one before. */
  private readonly recording = new KeyedLock();

  constructor(private readonly options: HonkServiceOptions) {}

  /**
   * Records a message just posted and removes the older live ones about the
   * same task for the same person. Never throws: a message that was posted
   * stays posted. A removal that has to wait is finished by the next sweep.
   */
  async record(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void> {
    const { logger } = this.options;
    try {
      await this.recording.run(`${honk.personId}:${honk.issueId}`, () => this.recordAndReplace(honk));
    } catch (error) {
      logError(logger, error, 'honk_record_failed');
    }
  }

  private async recordAndReplace(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void> {
    const { store } = this.options;
    const older = await store.listLiveHonks(honk.personId, honk.issueId);
    await store.recordHonk(honk);
    for (const previous of older) {
      if (previous.chatId === honk.chatId && previous.messageId === honk.messageId) continue;
      await this.remove(previous, 'replaced');
    }
  }

  /**
   * Removes one message by delete, else by cutting it to one line. Marks it
   * gone when the outcome is final, and a replaced or closed message takes
   * its private ping with it.
   */
  async remove(honk: HonkRecord, reason: RemovalReason): Promise<Removal> {
    const { store, api, logger } = this.options;
    const result = await this.takeDown(honk, reason);
    if (result === 'retry') return result;
    await store.markHonkGone(honk.chatId, honk.messageId);
    if (reason !== 'handled') await dismissPing({ api, logger, store }, honk.chatId, honk.messageId);
    return result;
  }

  private async takeDown(honk: HonkRecord, reason: RemovalReason): Promise<Removal> {
    const { api, logger } = this.options;
    try {
      await api.deleteMessage(honk.chatId, honk.messageId);
      return 'deleted';
    } catch (error) {
      if (isNotFound(error)) return 'gone';
      if (!isDefinitive(error)) {
        logError(logger, error, 'honk_delete_failed');
        return 'retry';
      }
    }
    // Telegram refuses the delete (older than 48 hours, or no right to delete): cut the message down instead.
    try {
      if (reason === 'handled') await api.editMessageReplyMarkup(honk.chatId, honk.messageId, {});
      else await api.editMessageText(honk.chatId, honk.messageId, reason === 'closed' ? closedHonkText(honk) : replacedHonkText(honk), {});
      return 'shrunk';
    } catch (editError) {
      if (isNotModified(editError)) return 'shrunk';
      if (isNotFound(editError)) return 'gone';
      logError(logger, editError, 'honk_shrink_failed');
      return isDefinitive(editError) ? 'failed' : 'retry';
    }
  }

  /**
   * Removes the handled messages whose 24 hours are up, every live message
   * but the newest about one task for one person, and the live ones whose
   * task is completed, canceled, in the done state, deleted or no longer
   * assigned to the person. Run at startup and with every poll.
   */
  async sweep(): Promise<HonkSweepSummary> {
    const { store, linear, logger, clock, doneStateName } = this.options;
    const now = clock();
    const summary: HonkSweepSummary = { deleted: 0, shrunk: 0, gone: 0, failed: 0 };
    const tally = (result: Removal): void => {
      if (result === 'deleted') summary.deleted += 1;
      if (result === 'shrunk') summary.shrunk += 1;
      if (result === 'gone') summary.gone += 1;
      if (result === 'failed' || result === 'retry') summary.failed += 1;
    };

    for (const honk of await store.listHandledHonksDue(now)) tally(await this.remove(honk, 'handled'));

    let live = await store.listAllLiveHonks();
    const superseded = supersededHonks(live);
    for (const honk of superseded) tally(await this.remove(honk, 'replaced'));
    const dropped = new Set(superseded);
    live = live.filter((honk) => !dropped.has(honk));
    if (live.length > 0) {
      const people = new Map((await store.listPeople()).map((person) => [person.id, person]));
      const byPerson = new Map<string, HonkRecord[]>();
      for (const honk of live) byPerson.set(honk.personId, [...(byPerson.get(honk.personId) ?? []), honk]);
      for (const [personId, honks] of byPerson) {
        const person = people.get(personId);
        if (!person) {
          for (const honk of honks) await store.markHonkGone(honk.chatId, honk.messageId);
          continue;
        }
        let openIds: Set<string>;
        try {
          const issues = await linear.listAssignedOpenIssues(person.linearUserId);
          openIds = new Set(
            issues.filter((issue) => issue.assigneeId === person.linearUserId && isOpen(issue, doneStateName)).map((issue) => issue.id),
          );
        } catch (error) {
          logError(logger, error, 'honk_issue_fetch_failed');
          continue;
        }
        for (const honk of honks) {
          if (openIds.has(honk.issueId)) continue;
          // Absent from the list: make sure with the issue itself before a message is removed.
          try {
            const issue = await linear.getIssue(honk.issueId);
            if (issue && issue.assigneeId === person.linearUserId && isOpen(issue, doneStateName)) continue;
          } catch (error) {
            logError(logger, error, 'honk_issue_fetch_failed');
            continue;
          }
          tally(await this.remove(honk, 'closed'));
        }
      }
    }

    await store.purgeGoneHonks(new Date(now.getTime() - GONE_KEEP_MS));
    if (summary.deleted + summary.shrunk + summary.gone + summary.failed > 0) {
      logger.info({ event: 'honk_sweep', ...summary }, 'honk sweep finished');
    }
    return summary;
  }
}

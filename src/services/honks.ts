import { GrammyError } from 'grammy';
import type { Api } from 'grammy';
import { closedHonkText, replacedHonkText } from '../copy';
import type { Clock } from '../domain/dates';
import type { HonkRecord } from '../domain/types';
import type { LinearClient } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { isOpen } from './issues';

/** A handled honk stays this long after the person pressed a button. */
export const HANDLED_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Rows of removed honks are kept this long, then forgotten. */
const GONE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export type RemovalReason = 'handled' | 'replaced' | 'closed';
/** deleted: the message is gone. shrunk: Telegram refused the delete, the message was cut to one line (or, for a handled honk, left as it is). gone: it was not there. failed: nothing worked. retry: a transient error, tried again at the next poll. */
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
  api: Pick<Api, 'deleteMessage' | 'editMessageText'>;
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

/** An error Telegram answered with a 4xx: trying again will not change it. */
function isDefinitive(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code < 500;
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
  constructor(private readonly options: HonkServiceOptions) {}

  /**
   * Records a message just posted and removes the older live ones about the
   * same task for the same person. Never throws: a message that was posted
   * stays posted.
   */
  async record(honk: Omit<HonkRecord, 'state' | 'removeAfter'>): Promise<void> {
    const { store, logger } = this.options;
    try {
      const older = await store.listLiveHonks(honk.personId, honk.issueId);
      await store.recordHonk(honk);
      for (const previous of older) {
        if (previous.chatId === honk.chatId && previous.messageId === honk.messageId) continue;
        await this.remove(previous, 'replaced');
      }
    } catch (error) {
      logError(logger, error, 'honk_record_failed');
    }
  }

  /** The person pressed a button on the message: it goes 24 hours from now. */
  async handled(chatId: number, messageId: number): Promise<void> {
    const { store, clock, logger } = this.options;
    try {
      await store.markHonkHandled(chatId, messageId, new Date(clock().getTime() + HANDLED_LIFETIME_MS));
    } catch (error) {
      logError(logger, error, 'honk_handled_failed');
    }
  }

  /** Removes one message by delete, else by cutting it to one line. Marks it gone when the outcome is final. */
  async remove(honk: HonkRecord, reason: RemovalReason): Promise<Removal> {
    const { store, api, logger } = this.options;
    const finish = async (result: Removal): Promise<Removal> => {
      if (result !== 'retry') await store.markHonkGone(honk.chatId, honk.messageId);
      return result;
    };
    try {
      await api.deleteMessage(honk.chatId, honk.messageId);
      return await finish('deleted');
    } catch (error) {
      if (isNotFound(error)) return finish('gone');
      if (!isDefinitive(error)) {
        logError(logger, error, 'honk_delete_failed');
        return 'retry';
      }
      // Telegram refuses the delete (older than 48 hours, or no right to delete): cut the message down instead.
      if (reason === 'handled') return finish('shrunk');
      const text = reason === 'closed' ? closedHonkText(honk) : replacedHonkText(honk);
      try {
        await api.editMessageText(honk.chatId, honk.messageId, text, {});
        return await finish('shrunk');
      } catch (editError) {
        if (isNotModified(editError)) return finish('shrunk');
        if (isNotFound(editError)) return finish('gone');
        logError(logger, editError, 'honk_shrink_failed');
        return finish(isDefinitive(editError) ? 'failed' : 'retry');
      }
    }
  }

  /**
   * Removes the handled messages whose 24 hours are up, and the live ones
   * whose task is completed, canceled, in the done state, deleted or no
   * longer assigned to the person. Run at startup and with every poll.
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

    const live = await store.listAllLiveHonks();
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

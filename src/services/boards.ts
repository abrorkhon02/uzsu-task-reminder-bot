import { createHash } from 'node:crypto';
import type { Api } from 'grammy';
import { GrammyError } from 'grammy';
import { boardBody, boardFooter, board as boardCopy, type BoardLine, type BoardSection } from '../copy';
import type { DepartmentEntry, DepartmentsConfig, PeopleDirectory } from '../config';
import { berlinDate, berlinTime, type Clock } from '../domain/dates';
import { OPEN_STATE_TYPES, type LinearClient, type LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { visibleLength } from '../text';
import { assigneeLabel, isRemoved, orderTasks } from './issues';

/** Lines shown per section, tried in turn until the message fits Telegram's limit. */
export const SECTION_CAPS = [12, 10, 8, 6, 4, 3, 2, 1];
/** Visible characters a board may use; Telegram allows 4096. */
const BOARD_LIMIT = 4000;

export interface BoardServiceOptions {
  store: Store;
  linear: LinearClient;
  api: Pick<Api, 'sendMessage' | 'editMessageText' | 'pinChatMessage'>;
  config: DepartmentsConfig;
  people: PeopleDirectory;
  doneStateName: string;
  logger: Logger;
  clock: Clock;
}

/** What one refresh did, in counts only. */
export interface BoardSummary {
  departments: number;
  /** Open issues considered. */
  issues: number;
  /** Open issues with no assignee. */
  unassigned: number;
  /** Open issues whose assignee is in no department. */
  outsiders: number;
  posted: number;
  edited: number;
  /** Boards pinned during this refresh (new boards and retries). */
  pinned: number;
  failures: number;
}

type Outcome = { result: 'posted' | 'edited' | 'unchanged'; pinned: boolean };

/** The department each configured member belongs to, by lower-case email. */
function departmentByEmail(config: DepartmentsConfig): Map<string, DepartmentEntry> {
  const map = new Map<string, DepartmentEntry>();
  for (const department of config.departments) {
    for (const email of department.members) map.set(email.toLowerCase(), department);
  }
  return map;
}

function isGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i.test(error.description)
  );
}

/** Telegram answers 400 when the message is pinned already; that is the state wanted. */
function isAlreadyPinned(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 && /already pinned/i.test(error.description);
}

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 && /message is not modified/i.test(error.description);
}

/**
 * One message per department in its topic of the group: three sections of
 * open tasks (to do, in progress, in review) by the department's members.
 * The message is edited only when its content changed, never when only the
 * footer's time would.
 */
export class BoardService {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: BoardServiceOptions) {}

  /** Reads the open issues of the workspace once and brings every department's board up to date. */
  refreshAll(): Promise<BoardSummary> {
    return this.serial(() => this.refresh(this.options.config.departments));
  }

  /** The same for one department, for /board. */
  refreshDepartment(key: string): Promise<BoardSummary> {
    return this.serial(() => this.refresh(this.options.config.departments.filter((d) => d.key === key)));
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work, work);
    this.chain = result.catch(() => undefined);
    return result;
  }

  private async refresh(departments: readonly DepartmentEntry[]): Promise<BoardSummary> {
    const { linear, logger, clock, config } = this.options;
    const now = clock();
    const today = berlinDate(now);
    const all = (await linear.listOpenIssues()).filter((issue) => !isRemoved(issue) && OPEN_STATE_TYPES.includes(issue.state.type));

    const owners = departmentByEmail(config);
    const byDepartment = new Map<string, LinearIssue[]>();
    const summary: BoardSummary = {
      departments: departments.length,
      issues: all.length,
      unassigned: 0,
      outsiders: 0,
      posted: 0,
      edited: 0,
      pinned: 0,
      failures: 0,
    };
    for (const issue of all) {
      if (!issue.assigneeId) {
        summary.unassigned += 1;
        continue;
      }
      const department = issue.assigneeEmail ? owners.get(issue.assigneeEmail.toLowerCase()) : undefined;
      if (!department) {
        summary.outsiders += 1;
        continue;
      }
      byDepartment.set(department.key, [...(byDepartment.get(department.key) ?? []), issue]);
    }

    // Sequential, so the edits stay inside Telegram's flood limits.
    for (const department of departments) {
      try {
        const outcome = await this.sync(department, byDepartment.get(department.key) ?? [], today, now);
        if (outcome.result === 'posted') summary.posted += 1;
        if (outcome.result === 'edited') summary.edited += 1;
        if (outcome.pinned) summary.pinned += 1;
      } catch (error) {
        logError(logger, error, 'board_sync_failed');
        summary.failures += 1;
      }
    }
    logger.info({ event: 'board_poll', ...summary }, 'board poll finished');
    return summary;
  }

  /** The body of a board (everything but the footer), shortened until it fits one message. */
  private render(department: DepartmentEntry, issues: readonly LinearIssue[], today: string): string {
    const { doneStateName, people } = this.options;
    const toLine = (issue: LinearIssue): BoardLine => ({
      title: issue.title,
      url: issue.url,
      assignee: assigneeLabel(issue, people),
      dueDate: issue.dueDate,
    });
    const isReview = (issue: LinearIssue) => issue.state.name.trim().toLowerCase() === doneStateName.trim().toLowerCase();
    const groups: { heading: BoardSection['heading']; issues: LinearIssue[] }[] = [
      { heading: boardCopy.inProgress, issues: orderTasks(issues.filter((i) => !isReview(i) && i.state.type === 'started')) },
      { heading: boardCopy.inReview, issues: orderTasks(issues.filter(isReview)) },
      { heading: boardCopy.todo, issues: orderTasks(issues.filter((i) => !isReview(i) && i.state.type === 'unstarted')) },
    ];
    let body = '';
    for (const cap of SECTION_CAPS) {
      const sections: BoardSection[] = groups.map((group) => ({
        heading: group.heading,
        lines: group.issues.slice(0, cap).map(toLine),
        total: group.issues.length,
      }));
      body = boardBody(department, sections, today);
      if (visibleLength(body) <= BOARD_LIMIT) break;
    }
    return body;
  }

  private async sync(department: DepartmentEntry, issues: LinearIssue[], today: string, now: Date): Promise<Outcome> {
    const { store, api, logger, config } = this.options;
    const body = this.render(department, issues, today);
    const text = `${body}\n\n${boardFooter(berlinTime(now))}`;
    const contentHash = createHash('sha256').update(body).digest('hex');
    const chatId = config.chatId;
    const topicId = department.topicId;

    const stored = await store.getBoard(department.key);
    // A board stored for another chat or topic (the config moved) is not this department's message.
    const current = stored && stored.chatId === chatId && stored.topicId === topicId ? stored : null;
    if (current) {
      let result: Outcome['result'] = 'unchanged';
      if (current.contentHash !== contentHash) {
        try {
          await api.editMessageText(chatId, current.messageId, text);
          result = 'edited';
        } catch (error) {
          if (isNotModified(error)) {
            result = 'unchanged';
          } else if (isGone(error)) {
            logger.info({ event: 'board_message_gone' }, 'board message is gone, posting a new one');
            return this.post(department, text, contentHash, now);
          } else {
            throw error;
          }
        }
      }
      // A board whose pin failed earlier is pinned now, silently.
      const pinned = current.pinned || (await this.pin(chatId, current.messageId));
      if (current.contentHash !== contentHash || pinned !== current.pinned) await store.saveBoard({ ...current, contentHash, pinned }, now);
      return { result, pinned: pinned && !current.pinned };
    }
    return this.post(department, text, contentHash, now);
  }

  /** Posts a new board and tries to pin it; it is stored unpinned when pinning fails, and retried at the next poll. */
  private async post(department: DepartmentEntry, text: string, contentHash: string, now: Date): Promise<Outcome> {
    const { store, api, config } = this.options;
    const chatId = config.chatId;
    const topicId = department.topicId;
    const sent = await api.sendMessage(chatId, text, { message_thread_id: topicId, disable_notification: true });
    const pinned = await this.pin(chatId, sent.message_id);
    await store.saveBoard({ departmentKey: department.key, chatId, topicId, messageId: sent.message_id, contentHash, pinned }, now);
    return { result: 'posted', pinned };
  }

  /** Pins silently. Already pinned counts as pinned; any other refusal is logged and the pin is tried again at the next poll. */
  private async pin(chatId: number, messageId: number): Promise<boolean> {
    const { api, logger } = this.options;
    try {
      await api.pinChatMessage(chatId, messageId, { disable_notification: true });
      return true;
    } catch (error) {
      if (isAlreadyPinned(error)) return true;
      logError(logger, error, 'board_pin_failed');
      return false;
    }
  }
}

import { createHash } from 'node:crypto';
import type { Api } from 'grammy';
import { GrammyError } from 'grammy';
import { boardBody, boardFooter, board as boardCopy, type BoardLine, type BoardSection } from '../copy';
import type { DepartmentEntry, DepartmentsConfig } from '../config';
import { berlinDate, berlinTime, type Clock } from '../domain/dates';
import { OPEN_STATE_TYPES, type LinearClient, type LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';
import { visibleLength } from '../text';
import { orderTasks } from './issues';

/** Lines shown per section, tried in turn until the message fits Telegram's limit. */
export const SECTION_CAPS = [12, 10, 8, 6, 4, 3, 2, 1];
/** Visible characters a board may use; Telegram allows 4096. */
const BOARD_LIMIT = 4000;

export interface BoardServiceOptions {
  store: Store;
  linear: LinearClient;
  api: Pick<Api, 'sendMessage' | 'editMessageText' | 'pinChatMessage'>;
  config: DepartmentsConfig;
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
  failures: number;
}

type Outcome = 'posted' | 'edited' | 'unchanged';

/** The department each configured member belongs to, by lower-case email. */
function departmentByEmail(config: DepartmentsConfig): Map<string, DepartmentEntry> {
  const map = new Map<string, DepartmentEntry>();
  for (const department of config.departments) {
    for (const email of department.members) map.set(email.toLowerCase(), department);
  }
  return map;
}

function firstName(name: string | null): string {
  return name?.trim().split(/\s+/)[0] || 'Someone';
}

function toLine(issue: LinearIssue): BoardLine {
  return {
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    assignee: firstName(issue.assigneeName),
    dueDate: issue.dueDate,
  };
}

function isGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|MESSAGE_ID_INVALID|message can't be edited/i.test(error.description)
  );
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
    const all = (await linear.listOpenIssues()).filter((issue) => OPEN_STATE_TYPES.includes(issue.state.type));

    const owners = departmentByEmail(config);
    const byDepartment = new Map<string, LinearIssue[]>();
    const summary: BoardSummary = {
      departments: departments.length,
      issues: all.length,
      unassigned: 0,
      outsiders: 0,
      posted: 0,
      edited: 0,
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
        if (outcome === 'posted') summary.posted += 1;
        if (outcome === 'edited') summary.edited += 1;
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
    const { doneStateName } = this.options;
    const isReview = (issue: LinearIssue) => issue.state.name.trim().toLowerCase() === doneStateName.trim().toLowerCase();
    const groups: { heading: string; issues: LinearIssue[] }[] = [
      { heading: boardCopy.todo, issues: orderTasks(issues.filter((i) => !isReview(i) && i.state.type === 'unstarted')) },
      { heading: boardCopy.inProgress, issues: orderTasks(issues.filter((i) => !isReview(i) && i.state.type === 'started')) },
      { heading: boardCopy.inReview, issues: orderTasks(issues.filter(isReview)) },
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
      if (current.contentHash === contentHash) return 'unchanged';
      try {
        await api.editMessageText(chatId, current.messageId, text);
        await store.saveBoard({ ...current, contentHash }, now);
        return 'edited';
      } catch (error) {
        if (isNotModified(error)) {
          await store.saveBoard({ ...current, contentHash }, now);
          return 'unchanged';
        }
        if (!isGone(error)) throw error;
        logger.info({ event: 'board_message_gone' }, 'board message is gone, posting a new one');
      }
    }

    const sent = await api.sendMessage(chatId, text, { message_thread_id: topicId, disable_notification: true });
    try {
      await api.pinChatMessage(chatId, sent.message_id, { disable_notification: true });
    } catch (error) {
      logError(logger, error, 'board_pin_failed');
    }
    await store.saveBoard({ departmentKey: department.key, chatId, topicId, messageId: sent.message_id, contentHash }, now);
    return 'posted';
  }
}

import { DAYS_BEFORE, formatDueDate } from './domain/dates';
import type { IsoDate, IssueSnapshot, ReminderKind } from './domain/types';
import { bold, escapeHtml, link, oneLine, truncate } from './text';

// Every word the bot says, in one place. English, British spelling. Text
// that carries Linear or user data goes through escapeHtml (directly or via
// link) before it is sent in HTML parse mode.

/** Telegram allows 200 characters in the text of a callback answer. */
export const TOAST_MAX = 200;

export const MAX_TASKS_LISTED = 15;
const MAX_TITLE = 200;

export const commands = [
  { command: 'tasks', description: 'Your open Linear tasks, soonest deadline first' },
  { command: 'help', description: 'What this bot does' },
  { command: 'start', description: 'Connect your Telegram account to Linear' },
];

export const button = {
  done: '✅ Done',
  stop: '🔕 Stop reminding',
  open: 'Open in Linear',
};

/** The bot's profile texts (plain text, set through the Bot API at startup). */
export const profile = {
  shortDescription: 'Honks 3 days before your deadline, on the day, and once more if you’re late 🪿',
  description:
    'I watch your UzSU Germany tasks in Linear and honk in good time: 3 days before the deadline, on the day, ' +
    'and once more the day after if it is still open. Mark a task done or tell me to stop, right from the message.',
};

export const notForYou = 'This bot is for UzSU Germany executives only.';

export function welcome(name: string, email: string, reminderHour: number): string {
  const hour = String(reminderHour).padStart(2, '0');
  return [
    `Hello, ${escapeHtml(name)}. This chat is now connected to your Linear account (${escapeHtml(email)}).`,
    '',
    `Every day at ${hour}:00 (Berlin time) a message for each of your Linear tasks that is due in ${DAYS_BEFORE} days, due today, or overdue since yesterday is posted in your department's topic of the group, with a mention of you. Pressing Start is optional; it only lets you use /tasks here.`,
    '',
    'Use /tasks to see your open tasks and /help for more.',
  ].join('\n');
}

export function welcomeBack(name: string): string {
  return `Welcome back, ${escapeHtml(name)}. This chat is already connected to Linear. Use /tasks to see your open tasks.`;
}

export const startLinearUnknown = (email: string) =>
  `No Linear account was found for ${escapeHtml(email)}. Please ask IT to check your entry.`;

export const startLinearDown = 'Linear is not reachable right now. Please send /start again in a few minutes.';

export const startAlreadyLinkedElsewhere =
  'Your entry is already connected to another Telegram account. Please ask IT to reset it.';

export const hintLinked = 'Use /tasks to see your open tasks, or /help.';

export function help(reminderHour: number, doneStateName: string): string {
  const hour = String(reminderHour).padStart(2, '0');
  return [
    bold('Task reminders'),
    `Every day at ${hour}:00 (Berlin time) this bot posts one message per Linear task that is due in ${DAYS_BEFORE} days, due today, or overdue since yesterday, in your department's topic of the group, and mentions the person the task is assigned to. New tasks are announced there too.`,
    '',
    'Under each message, for the person the task is assigned to:',
    `• ${escapeHtml(button.done)} moves the task to ${bold(escapeHtml(doneStateName))} in Linear and adds a comment.`,
    `• ${escapeHtml(button.stop)} switches reminders off for that task.`,
    `• ${escapeHtml(button.open)} opens the task.`,
    '',
    'Commands:',
    '/tasks: your open tasks, soonest deadline first',
    '/help: this message',
  ].join('\n');
}

export const tasksLinearDown = 'Linear is not reachable right now. Please try /tasks again in a few minutes.';
export const tasksNone = 'You have no open tasks in Linear.';

export interface TaskLine extends Pick<IssueSnapshot, 'identifier' | 'title' | 'url'> {
  dueDate: IsoDate | null;
}

export function tasksList(lines: readonly TaskLine[], total: number, today: IsoDate): string {
  const rows = lines.map((task) => {
    const label = task.dueDate
      ? `${formatDueDate(task.dueDate)}${task.dueDate < today ? ' (overdue)' : ''}`
      : 'no deadline';
    return `• ${label}: ${taskLink(task)}`;
  });
  const more = total > lines.length ? [`and ${total - lines.length} more in Linear`] : [];
  return [bold('Your open tasks'), ...rows, ...more].join('\n');
}

function taskLink(task: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return link(task.url, `${task.identifier} ${truncate(oneLine(task.title), MAX_TITLE)}`);
}

const KIND_LINE: Record<ReminderKind, string> = {
  BEFORE: `Due in ${DAYS_BEFORE} days`,
  DUE: 'Due today',
  OVERDUE: 'Overdue since yesterday',
};

/** The goose gets louder as the deadline gets closer. */
const KIND_HONK: Record<ReminderKind, string> = {
  BEFORE: '🪿 Honk.',
  DUE: '🪿 HONK.',
  OVERDUE: '🪿 HONK HONK.',
};

/**
 * Mentions the assignee on a line of their own: by Telegram id once it is
 * known (the mention keeps notifying after a username change), by username
 * before that.
 */
export function mention(name: string, username: string, telegramId: number | null): string {
  return telegramId === null
    ? `@${escapeHtml(username)}`
    : `<a href="tg://user?id=${telegramId}">${escapeHtml(oneLine(name))}</a>`;
}

export function reminderText(kind: ReminderKind, issue: IssueSnapshot, dueDate: IsoDate, mentionHtml: string): string {
  return [
    `${KIND_HONK[kind]} ${bold(KIND_LINE[kind])}`,
    mentionHtml,
    taskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    `Due: ${formatDueDate(dueDate)}`,
  ].join('\n');
}

export function doneText(issue: IssueSnapshot, stateName: string): string {
  return [
    `✅ ${bold('Done')}`,
    taskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    `Moved to ${bold(escapeHtml(stateName))} in Linear. No more reminders for this task.`,
  ].join('\n');
}

export function stoppedText(issue: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return [`🔕 ${bold('Reminders are off for this task.')}`, taskLink(issue)].join('\n');
}

export function newTaskText(issue: IssueSnapshot, dueDate: IsoDate | null, mentionHtml: string): string {
  return [
    `\uD83E\uDEBF Honk. ${bold('New task for you:')}`,
    mentionHtml,
    taskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    dueDate ? `Due: ${formatDueDate(dueDate)}` : 'No deadline',
  ].join('\n');
}

export const doneComment = (name: string) => `Marked done from Telegram by ${name}.`;

export const toast = {
  stale: 'This button is out of date.',
  done: 'Marked as done in Linear.',
  alreadyDone: 'This task is already done in Linear.',
  /** Refusal for anyone but the person the task is assigned to. */
  only: (firstName: string) => truncate(`Only ${firstName} can do this.`, TOAST_MAX),
  issueGone: 'This task could not be found in Linear. Nothing was changed.',
  linearFailed: 'Linear did not answer. Nothing was changed. Please try again later.',
  stopped: 'Reminders are off for this task.',
  noDoneState: (teamName: string, stateName: string) =>
    truncate(`The team ${oneLine(teamName)} has no state named ${stateName}. Nothing was changed.`, TOAST_MAX),
};

// Department boards.

export const board = {
  todo: 'To do',
  inProgress: 'In progress',
  inReview: 'In review',
  nothing: 'Nothing here.',
};

/** Longest title on a board line. */
const BOARD_TITLE = 60;

export interface BoardLine extends Pick<IssueSnapshot, 'identifier' | 'title' | 'url'> {
  /** First name of the assignee. */
  assignee: string;
  dueDate: IsoDate | null;
}

export interface BoardSection {
  heading: string;
  /** The lines shown, at most the cap. */
  lines: BoardLine[];
  /** All tasks in the section. */
  total: number;
}

function boardLine(line: BoardLine, today: IsoDate): string {
  const due = line.dueDate ? `${formatDueDate(line.dueDate)}${line.dueDate < today ? ' (overdue)' : ''}` : 'no deadline';
  const label = `${line.identifier} ${truncate(oneLine(line.title), BOARD_TITLE)}`;
  return `\u2022 ${link(line.url, label)} \u00B7 ${escapeHtml(line.assignee)} \u00B7 ${due}`;
}

/** The board without its footer: the part whose change makes the message worth editing. */
export function boardBody(department: { emoji: string; name: string }, sections: readonly BoardSection[], today: IsoDate): string {
  const blocks = sections.map((section) => {
    const rows =
      section.lines.length === 0
        ? [board.nothing]
        : [
            ...section.lines.map((line) => boardLine(line, today)),
            ...(section.total > section.lines.length ? [`and ${section.total - section.lines.length} more`] : []),
          ];
    return [bold(`${escapeHtml(section.heading)} (${section.total})`), ...rows].join('\n');
  });
  const title = bold(`\uD83D\uDCCB ${escapeHtml(department.emoji)} ${escapeHtml(department.name)}: open tasks`);
  return [title, ...blocks].join('\n\n');
}

export const boardFooter = (time: string) => `Updated ${time} Berlin time`;

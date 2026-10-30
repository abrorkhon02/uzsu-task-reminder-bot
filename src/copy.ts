import { DAYS_BEFORE, formatDayMonth, formatDueDate } from './domain/dates';
import type { IsoDate, IssueSnapshot, ReminderKind } from './domain/types';
import { bold, cutTitle, escapeHtml, link, oneLine, truncate } from './text';

// Every word the bot says, in one place. English, British spelling. Text
// that carries Linear or user data goes through escapeHtml (directly or via
// link) before it is sent in HTML parse mode.

/** Telegram allows 200 characters in the text of a callback answer. */
export const TOAST_MAX = 200;

export const MAX_TASKS_LISTED = 15;
const MAX_TITLE = 200;

/** The command menu of the department group: the commands that act on the sender. */
export const groupCommands = [
  { command: 'pause', description: 'Pause your reminders for a few days' },
  { command: 'resume', description: 'Switch your reminders back on' },
  { command: 'tasks', description: 'Your open Linear tasks' },
  { command: 'board', description: 'Refresh the board of this topic' },
  { command: 'help', description: 'What the commands do' },
];

export const groupHelp = [
  bold('Commands in this group'),
  'They act on you only, and the answer disappears after a minute.',
  '/pause: no reminders for 7 days, or 1 to 14 days with /pause 3d',
  '/resume: end your pause early',
  '/tasks: your open tasks',
  '/board: refresh the board of this topic',
  '/help: this message',
].join('\n');

export const boardHint = 'Use /board in a department topic.';

export const commands = [
  { command: 'tasks', description: 'Your open Linear tasks, soonest deadline first' },
  { command: 'help', description: 'What this bot does' },
  { command: 'pause', description: 'Pause reminders for a few days' },
  { command: 'resume', description: 'Switch reminders back on' },
  { command: 'start', description: 'Connect your Telegram account to Linear' },
];

export const button = {
  done: '✅ Done',
  gotIt: '👍 Got it',
  tomorrow: '💤 Tomorrow',
  stop: '🔕 Stop for this task',
  openInGroup: 'Open in group',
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
    `Every day at ${hour}:00 (Berlin time) a message for each of your Linear tasks that is due in ${DAYS_BEFORE} days, due today, or past its due date since yesterday is posted in your department's topic of the group, with a mention of you. Group messages are silent, so the bot also pings you here, privately, and only you are notified. The ping has a button that opens the message in the group.`,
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
    `Every day at ${hour}:00 (Berlin time) this bot posts one message per Linear task that is due in ${DAYS_BEFORE} days, due today, or past its due date since yesterday, in your department's topic of the group, and mentions the person the task is assigned to. New tasks are announced there too.`,
    '',
    'The group messages are silent. To notify only the person concerned, the bot sends them a private message with a button that opens the group message (press Start once to receive these).',
    '',
    'Under each message in the group, for the person the task is assigned to:',
    `• ${escapeHtml(button.done)} moves the task to ${bold(escapeHtml(doneStateName))} in Linear and adds a comment.`,
    `• ${escapeHtml(button.gotIt)} only tells the group you saw it; the reminders go on.`,
    `• ${escapeHtml(button.tomorrow)} repeats the reminder tomorrow at ${hour}:00.`,
    `• ${escapeHtml(button.stop)} switches reminders off for that task.`,
    '',
    'Commands:',
    '/tasks: your open tasks, soonest deadline first',
    '/pause: no reminders and no new-task messages for 7 days, or for 1 to 14 days with /pause 3d',
    '/resume: end the pause early',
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

/** The task link of a message in the group: the title is cut short so the line stays on one row. */
function groupTaskLink(task: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return link(task.url, `${task.identifier} ${cutTitle(task.title)}`);
}

/** The second line of the day-after reminder: a nudge, not a reprimand. */
const OVERDUE_HINT = 'If not, maybe move the deadline in Linear.';

const KIND_LINE: Record<ReminderKind, string> = {
  BEFORE: `Due in ${DAYS_BEFORE} days`,
  DUE: 'Due today',
  OVERDUE: 'Was this one finished?',
  SNOOZE: 'Snoozed from yesterday:',
};

/** The goose is loudest on the due day and gentle once the date has passed. */
const KIND_HONK: Record<ReminderKind, string> = {
  BEFORE: '🪿 Honk.',
  DUE: '🪿 HONK.',
  OVERDUE: '🪿 Honk.',
  SNOOZE: '🪿 Honk.',
};

/**
 * Mentions the assignee on a line of their own: by Telegram id once it is
 * known (the mention keeps notifying after a username change), by username
 * before that.
 */
export function mention(name: string, username: string, telegramId: number | null): string {
  return telegramId === null
    ? `@${escapeHtml(username)}`
    : `<a href="tg://user?id=${telegramId}">${escapeHtml(oneLine(name).split(' ')[0] ?? '')}</a>`;
}

export function reminderText(kind: ReminderKind, issue: IssueSnapshot, dueDate: IsoDate | null, mentionHtml: string): string {
  return [
    `${KIND_HONK[kind]} ${bold(KIND_LINE[kind])}`,
    mentionHtml,
    groupTaskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    dueDate ? `Due: ${formatDueDate(dueDate)}` : 'No deadline',
    ...(kind === 'OVERDUE' ? ['', OVERDUE_HINT] : []),
  ].join('\n');
}

/** What a message shrinks to when its task has left the person's open work and Telegram will not delete it. */
export function closedHonkText(honk: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return `\u2705 ${groupTaskLink(honk)} \u00B7 closed in Linear`;
}

/** What a message shrinks to when a newer one replaced it and Telegram will not delete it. */
export function replacedHonkText(honk: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return `\u21AA\uFE0F ${groupTaskLink(honk)} \u00B7 see the newer reminder`;
}

/** The private ping that goes with a silent group message about a task. */
export function pingText(kind: 'reminder' | 'new task', departmentName: string, issue: IssueSnapshot): string {
  return `\uD83E\uDEBF Honk. You have a ${kind} in ${escapeHtml(oneLine(departmentName))}: ${groupTaskLink(issue)}`;
}

/** What "Got it" leaves of the message: one line, no buttons. `dueDate` undefined leaves the date out. */
export function ackText(name: string, issue: IssueSnapshot, dueDate: IsoDate | null | undefined): string {
  const when = dueDate === undefined ? '' : ` \u00B7 ${dueDate ? formatDueDate(dueDate) : 'no deadline'}`;
  return `\uD83D\uDC4D ${escapeHtml(name)} saw it: ${groupTaskLink(issue)}${when}`;
}

/** What "Tomorrow" leaves of the message: one line, no buttons. */
export function snoozedText(name: string, issue: IssueSnapshot): string {
  return `\uD83D\uDCA4 ${escapeHtml(name)} snoozed ${groupTaskLink(issue)} until tomorrow`;
}

export function doneText(issue: IssueSnapshot, stateName: string): string {
  return [
    `✅ ${bold('Done')}`,
    groupTaskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    `Moved to ${bold(escapeHtml(stateName))} in Linear. No more reminders for this task.`,
  ].join('\n');
}

export function stoppedText(issue: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'>): string {
  return [`🔕 ${bold('Reminders are off for this task.')}`, groupTaskLink(issue)].join('\n');
}

export function newTaskText(issue: IssueSnapshot, dueDate: IsoDate | null, mentionHtml: string): string {
  return [
    `\uD83E\uDEBF Honk. ${bold('New task for you:')}`,
    mentionHtml,
    groupTaskLink(issue),
    `Team: ${escapeHtml(oneLine(issue.teamName))}`,
    dueDate ? `Due: ${formatDueDate(dueDate)}` : 'No deadline',
  ].join('\n');
}

/** The post in the department topic when a person pauses; the mention puts it in their mentions. */
export const pausedPost = (mentionHtml: string, until: IsoDate) => `\u23F8 ${mentionHtml} paused reminders until ${formatDueDate(until)}.`;
export const resumedPost = (mentionHtml: string) => `\u25B6\uFE0F ${mentionHtml}'s reminders are back.`;

export const pauseUsage = 'Use /pause for 7 days, or /pause 3d for 1 to 14 days.';
export function pauseConfirmed(until: IsoDate, reminderHour: number): string {
  return `Reminders are paused until ${formatDueDate(until)}, ${String(reminderHour).padStart(2, '0')}:00 Berlin time. No reminders and no new-task messages until then. /resume ends the pause early.`;
}
export const resumeConfirmed = 'Reminders are back on.';
export const notPaused = 'Reminders are not paused.';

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
  acknowledged: 'Noted.',
  snoozed: 'You will be reminded tomorrow.',
  noDoneState: (teamName: string, stateName: string) =>
    truncate(`The team ${oneLine(teamName)} has no state named ${stateName}. Nothing was changed.`, TOAST_MAX),
};

// Department boards.

export const board = {
  inProgress: { emoji: '\uD83D\uDEE0', label: 'In progress' },
  inReview: { emoji: '\uD83D\uDC40', label: 'In review' },
  todo: { emoji: '\uD83D\uDCDD', label: 'To do' },
  nothing: 'Nothing open. \uD83E\uDEBF',
};

export interface BoardLine extends Pick<IssueSnapshot, 'title' | 'url'> {
  /** First name of the assignee. */
  assignee: string;
  dueDate: IsoDate | null;
}

export interface BoardSection {
  heading: { emoji: string; label: string };
  /** The lines shown, at most the cap. */
  lines: BoardLine[];
  /** All tasks in the section. */
  total: number;
}

/** One task on one row: due date in bold (overdue marked), the title as the link, the assignee. */
function boardLine(line: BoardLine, today: IsoDate): string {
  const overdue = line.dueDate !== null && line.dueDate < today;
  const when = line.dueDate === null ? 'No date' : line.dueDate === today ? 'Today' : formatDayMonth(line.dueDate);
  return `${overdue ? '\u26A0\uFE0F ' : ''}${bold(when)} \u00B7 ${link(line.url, cutTitle(line.title))} \u00B7 ${escapeHtml(line.assignee)}`;
}

/** The board without its footer: the part whose change makes the message worth editing. Empty sections are left out. */
export function boardBody(department: { name: string }, sections: readonly BoardSection[], today: IsoDate): string {
  const open = sections.reduce((sum, section) => sum + section.total, 0);
  const title = `\uD83D\uDCCB ${bold(escapeHtml(oneLine(department.name).toUpperCase()))} \u00B7 ${open} open`;
  const blocks = sections
    .filter((section) => section.total > 0)
    .map((section) =>
      [
        `${section.heading.emoji} ${bold(escapeHtml(section.heading.label))}`,
        ...section.lines.map((line) => boardLine(line, today)),
        ...(section.total > section.lines.length ? [`and ${section.total - section.lines.length} more in Linear`] : []),
      ].join('\n'),
    );
  return [title, ...(blocks.length > 0 ? blocks : [board.nothing])].join('\n\n');
}

export const boardFooter = (time: string) => `<i>Updated ${time}</i>`;

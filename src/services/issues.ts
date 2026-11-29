import type { PeopleDirectory } from '../config';
import { oneLine, truncate } from '../text';
import type { IssueSnapshot } from '../domain/types';
import { CLOSED_STATE_TYPES, type LinearIssue } from '../linear/types';

/** An issue deleted or archived in Linear: it keeps its old state and assignee, but its work is over. */
export function isRemoved(issue: Pick<LinearIssue, 'trashed' | 'archivedAt'>): boolean {
  return issue.trashed || issue.archivedAt !== null;
}

/**
 * Whether the work on an issue is still open: not deleted or archived, not
 * completed, not canceled and not in the configured "done" state (by name,
 * ignoring case).
 */
export function isOpen(issue: LinearIssue, doneStateName: string): boolean {
  if (isRemoved(issue)) return false;
  if (CLOSED_STATE_TYPES.includes(issue.state.type)) return false;
  return issue.state.name.trim().toLowerCase() !== doneStateName.trim().toLowerCase();
}

const firstWord = (name: string): string => name.trim().split(/\s+/)[0] ?? '';

/**
 * How an assignee is named on a board: the first word of the name in
 * people.json, else of the Linear name unless that is an email address, else
 * the part of the email before any digit or dot, capitalised. Never an email.
 */
export function assigneeLabel(
  issue: Pick<LinearIssue, 'assigneeName' | 'assigneeEmail'>,
  people: Pick<PeopleDirectory, 'findByEmail'>,
): string {
  const entry = issue.assigneeEmail ? people.findByEmail(issue.assigneeEmail) : undefined;
  const fromEntry = entry ? firstWord(entry.name) : '';
  if (fromEntry) return fromEntry;
  const linearName = issue.assigneeName?.trim() ?? '';
  if (linearName && !linearName.includes('@')) return firstWord(linearName);
  const source = linearName.includes('@') ? linearName : (issue.assigneeEmail ?? '');
  const local = (source.split('@')[0] ?? '').split(/[\d.]/)[0] ?? '';
  return local ? local.charAt(0).toUpperCase() + local.slice(1).toLowerCase() : 'Someone';
}

/** Longest title and team name kept; the database columns are wider, and the message shortens the title further. */
const MAX_TITLE = 400;
const MAX_TEAM_NAME = 100;

export function snapshotOf(issue: LinearIssue): IssueSnapshot {
  return {
    issueId: issue.id,
    identifier: issue.identifier,
    title: truncate(oneLine(issue.title), MAX_TITLE),
    url: issue.url,
    teamName: truncate(oneLine(issue.team.name), MAX_TEAM_NAME),
  };
}

/** Open tasks in the order /tasks shows them: soonest deadline first, tasks without one last. */
export function orderTasks(issues: readonly LinearIssue[]): LinearIssue[] {
  return [...issues].sort((a, b) => {
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return a.identifier.localeCompare(b.identifier, 'en', { numeric: true });
  });
}

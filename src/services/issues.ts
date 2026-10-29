import { oneLine, truncate } from '../text';
import type { IssueSnapshot } from '../domain/types';
import { CLOSED_STATE_TYPES, type LinearIssue } from '../linear/types';

/**
 * Whether the work on an issue is still open: not completed, not canceled
 * and not in the configured "done" state (by name, ignoring case).
 */
export function isOpen(issue: LinearIssue, doneStateName: string): boolean {
  if (CLOSED_STATE_TYPES.includes(issue.state.type)) return false;
  return issue.state.name.trim().toLowerCase() !== doneStateName.trim().toLowerCase();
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

import { InlineKeyboard } from 'grammy';
import { button } from '../copy';

/** Callback data is limited to 64 bytes: a prefix and Linear's 36-character issue id fit with room to spare. */
export const DONE_PREFIX = 'd:';
export const STOP_PREFIX = 'm:';
export const GOT_IT_PREFIX = 'g:';
export const SNOOZE_PREFIX = 'z:';

export function doneData(issueId: string): string {
  return `${DONE_PREFIX}${issueId}`;
}

export function stopData(issueId: string): string {
  return `${STOP_PREFIX}${issueId}`;
}

export function gotItData(issueId: string): string {
  return `${GOT_IT_PREFIX}${issueId}`;
}

export function snoozeData(issueId: string): string {
  return `${SNOOZE_PREFIX}${issueId}`;
}

/** The four buttons under a reminder or a new-task message, in two rows. The title in the text is the link to the task. */
export function reminderKeyboard(issueId: string): InlineKeyboard {
  return new InlineKeyboard()
    .text(button.done, doneData(issueId))
    .text(button.gotIt, gotItData(issueId))
    .row()
    .text(button.tomorrow, snoozeData(issueId))
    .text(button.stop, stopData(issueId));
}

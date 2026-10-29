import { InlineKeyboard } from 'grammy';
import { button } from '../copy';
import { safeUrl } from '../text';

/** Callback data is limited to 64 bytes: a prefix and Linear's 36-character issue id fit with room to spare. */
export const DONE_PREFIX = 'd:';
export const STOP_PREFIX = 'm:';

export function doneData(issueId: string): string {
  return `${DONE_PREFIX}${issueId}`;
}

export function stopData(issueId: string): string {
  return `${STOP_PREFIX}${issueId}`;
}

/** The three buttons under a reminder; the link button is left out when the URL is not https. */
export function reminderKeyboard(issueId: string, url: string): InlineKeyboard {
  const keyboard = new InlineKeyboard().text(button.done, doneData(issueId)).text(button.stop, stopData(issueId));
  const safe = safeUrl(url);
  if (safe) keyboard.row().url(button.open, safe);
  return keyboard;
}

/** The one button that stays under a message after the reminders were switched off. */
export function openKeyboard(url: string): InlineKeyboard | undefined {
  const safe = safeUrl(url);
  return safe ? new InlineKeyboard().url(button.open, safe) : undefined;
}

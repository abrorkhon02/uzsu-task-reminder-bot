import type { Api } from 'grammy';
import { commands, groupCommands, profile } from '../copy';

type Menu = readonly { command: string; description: string }[];

async function syncMenu(
  api: Pick<Api, 'getMyCommands' | 'setMyCommands'>,
  scope: { type: 'all_private_chats' } | { type: 'chat'; chat_id: number },
  wanted: Menu,
): Promise<boolean> {
  const current = await api.getMyCommands({ scope });
  const same =
    current.length === wanted.length &&
    current.every((c, i) => c.command === wanted[i]!.command && c.description === wanted[i]!.description);
  if (same) return false;
  await api.setMyCommands(wanted, { scope });
  return true;
}

/**
 * Sets the command menu of every private chat, and of the department group
 * when there is one, where it differs from copy.ts. Returns true when one was written.
 */
export async function syncCommands(
  api: Pick<Api, 'getMyCommands' | 'setMyCommands'>,
  groupChatId?: number,
): Promise<boolean> {
  const privateWritten = await syncMenu(api, { type: 'all_private_chats' }, commands);
  const groupWritten =
    groupChatId === undefined ? false : await syncMenu(api, { type: 'chat', chat_id: groupChatId }, groupCommands);
  return privateWritten || groupWritten;
}

/** Sets the bot's short description and description when they differ from copy.ts. Returns true when one was written. */
export async function syncDescriptions(
  api: Pick<Api, 'getMyShortDescription' | 'setMyShortDescription' | 'getMyDescription' | 'setMyDescription'>,
): Promise<boolean> {
  let written = false;
  if ((await api.getMyShortDescription()).short_description !== profile.shortDescription) {
    await api.setMyShortDescription(profile.shortDescription);
    written = true;
  }
  if ((await api.getMyDescription()).description !== profile.description) {
    await api.setMyDescription(profile.description);
    written = true;
  }
  return written;
}

import type { Api } from 'grammy';
import { commands } from '../copy';

/** Sets the command menu of every private chat when it differs from copy.ts. Returns true when it was written. */
export async function syncCommands(api: Pick<Api, 'getMyCommands' | 'setMyCommands'>): Promise<boolean> {
  const scope = { type: 'all_private_chats' } as const;
  const current = await api.getMyCommands({ scope });
  const same =
    current.length === commands.length &&
    current.every((c, i) => c.command === commands[i]!.command && c.description === commands[i]!.description);
  if (same) return false;
  await api.setMyCommands(commands, { scope });
  return true;
}

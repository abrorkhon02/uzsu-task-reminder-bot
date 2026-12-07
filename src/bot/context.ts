import type { Context } from 'grammy';
import type { PeopleDirectory, PersonEntry } from '../config';
import type { PersonRecord } from '../domain/types';
import type { Store } from '../store/types';

export type BotContext = Context;

/** A linked executive who is still listed in config/people.json. */
export interface Member {
  person: PersonRecord;
  entry: PersonEntry;
}

/**
 * The Telegram id a person is linked to, as far as people.json allows it.
 * When the entry lists a telegramId the stored id must equal it; a stored id
 * that differs is a stale link and counts as no link.
 */
export function effectiveTelegramId(person: PersonRecord, entry: PersonEntry): number | null {
  if (entry.telegramId !== undefined && person.telegramId !== entry.telegramId) return null;
  return person.telegramId;
}

/**
 * The sender as a member: matched by Telegram id, never by username, and
 * only while their entry is still in config/people.json (removing the entry
 * switches the person off). A stored link that disagrees with the telegramId
 * of the entry is not honoured.
 */
export async function identify(ctx: BotContext, store: Store, people: PeopleDirectory): Promise<Member | null> {
  if (!ctx.from) return null;
  const person = await store.findPersonByTelegramId(ctx.from.id);
  if (!person) return null;
  const entry = people.findByEmail(person.email);
  if (!entry || effectiveTelegramId(person, entry) !== ctx.from.id) return null;
  return { person, entry };
}

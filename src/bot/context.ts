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
 * The sender as a member: matched by Telegram id, never by username, and
 * only while their entry is still in config/people.json (removing the entry
 * switches the person off).
 */
export async function identify(ctx: BotContext, store: Store, people: PeopleDirectory): Promise<Member | null> {
  if (!ctx.from) return null;
  const person = await store.findPersonByTelegramId(ctx.from.id);
  if (!person) return null;
  const entry = people.findByEmail(person.email);
  return entry ? { person, entry } : null;
}

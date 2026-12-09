import { randomUUID } from 'node:crypto';
import type { PeopleDirectory, PersonEntry } from '../config';
import type { PersonRecord } from '../domain/types';
import type { LinearClient } from '../linear/types';
import { logError, type Logger } from '../logger';
import type { Store } from '../store/types';

/**
 * The Telegram id a person is linked to, as far as people.json allows it.
 * When the entry lists a telegramId the stored id must equal it; a stored id
 * that differs is a stale link and counts as no link.
 */
export function effectiveTelegramId(person: PersonRecord, entry: PersonEntry): number | null {
  if (entry.telegramId !== undefined && person.telegramId !== entry.telegramId) return null;
  return person.telegramId;
}

/** A person of config/people.json with the Linear user resolved from their email. */
export interface RosterMember {
  person: PersonRecord;
  entry: PersonEntry;
}

export interface Roster {
  members: RosterMember[];
  /** Entries whose email Linear does not know. */
  unresolved: number;
  /** Entries that could not be looked up because Linear failed; tried again at the next run. */
  failures: number;
}

/**
 * Everyone in config/people.json, no matter whether they ever pressed
 * /start. The Linear user of an entry is looked up by email the first time
 * and kept in the people table (without a Telegram id), so later runs read
 * the database only.
 */
export async function loadRoster(deps: {
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
}): Promise<Roster> {
  const { store, linear, people, logger } = deps;
  const roster: Roster = { members: [], unresolved: 0, failures: 0 };
  for (const entry of people.entries) {
    let person = await store.findPersonByEmail(entry.linearEmail);
    if (!person) {
      try {
        const user = await linear.findUserByEmail(entry.linearEmail);
        if (!user) {
          roster.unresolved += 1;
          continue;
        }
        person = await store.ensurePerson({ id: randomUUID(), email: entry.linearEmail, linearUserId: user.id });
      } catch (error) {
        logError(logger, error, 'roster_lookup_failed');
        roster.failures += 1;
        continue;
      }
    }
    roster.members.push({ person, entry });
  }
  if (roster.unresolved > 0) logger.warn({ event: 'roster_unresolved', count: roster.unresolved }, 'people without a Linear account');
  return roster;
}

import { readFileSync } from 'node:fs';
import { z } from 'zod';

// Environment and people configuration, both validated at boot. A failed
// validation stops the process before the bot connects to anything.

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export const DEFAULT_DONE_STATE_NAME = 'In Review';
export const DEFAULT_REMINDER_HOUR = 9;

export const envSchema = z.object({
  BOT_TOKEN: z
    .string({ error: 'is required' })
    .regex(/^\d{5,}:[A-Za-z0-9_-]{30,}$/, 'must look like a Telegram bot token'),
  DATABASE_URL: z
    .string({ error: 'is required' })
    .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// URL'),
  LINEAR_API_KEY: z.string({ error: 'is required' }).trim().min(1, 'is required'),
  DONE_STATE_NAME: z.string().trim().min(1).max(64).default(DEFAULT_DONE_STATE_NAME),
  REMINDER_HOUR: z.coerce
    .number()
    .int('must be a whole number')
    .min(0, 'must be between 0 and 23')
    .max(23, 'must be between 0 and 23')
    .default(DEFAULT_REMINDER_HOUR),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

export type Env = z.infer<typeof envSchema>;

/** One executive of config/people.json. */
export const personSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    // Without the @; a Telegram username has 5 to 32 letters, digits and underscores.
    telegramUsername: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_]{4,31}$/, 'must be a Telegram username without the @'),
    linearEmail: z.email().max(254),
  })
  .strict();

export const peopleSchema = z
  .array(personSchema)
  .min(1, 'must list at least one person')
  .max(100)
  .superRefine((people, ctx) => {
    const usernames = new Set<string>();
    const emails = new Set<string>();
    people.forEach((person, index) => {
      const username = person.telegramUsername.toLowerCase();
      if (usernames.has(username)) {
        ctx.addIssue({ code: 'custom', path: [index, 'telegramUsername'], message: 'listed twice' });
      }
      usernames.add(username);
      const email = person.linearEmail.toLowerCase();
      if (emails.has(email)) {
        ctx.addIssue({ code: 'custom', path: [index, 'linearEmail'], message: 'listed twice' });
      }
      emails.add(email);
    });
  });

export type PersonEntry = z.infer<typeof personSchema>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Lists each invalid path and message, without echoing any value. */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  // A variable left empty (as in .env.example) counts as not set.
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    cleaned[key] = value === undefined || value.trim() === '' ? undefined : value;
  }
  const result = envSchema.safeParse(cleaned);
  if (!result.success) throw new ConfigError(`invalid environment: ${describeIssues(result.error)}`);
  return result.data;
}

export function parsePeople(raw: unknown): PersonEntry[] {
  const result = peopleSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(`invalid people config: ${describeIssues(result.error)}`);
  return result.data;
}

export function loadPeople(path: string): PersonEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ConfigError('people config is missing or is not valid JSON');
  }
  return parsePeople(raw);
}

/** The configured executives, looked up by Telegram username or by Linear email, both case-insensitively. */
export class PeopleDirectory {
  private readonly byUsername = new Map<string, PersonEntry>();
  private readonly byEmail = new Map<string, PersonEntry>();

  constructor(readonly entries: readonly PersonEntry[]) {
    for (const entry of entries) {
      this.byUsername.set(entry.telegramUsername.toLowerCase(), entry);
      this.byEmail.set(entry.linearEmail.toLowerCase(), entry);
    }
  }

  findByUsername(username: string | undefined): PersonEntry | undefined {
    return username ? this.byUsername.get(username.toLowerCase()) : undefined;
  }

  findByEmail(email: string): PersonEntry | undefined {
    return this.byEmail.get(email.toLowerCase());
  }
}

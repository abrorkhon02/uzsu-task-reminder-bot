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
    // The bot links an account to this entry only by this id; an entry without it is never linked by username.
    telegramId: z.number().int().positive().optional(),
  })
  .strict();

export const peopleSchema = z
  .array(personSchema)
  .min(1, 'must list at least one person')
  .max(100)
  .superRefine((people, ctx) => {
    const usernames = new Set<string>();
    const emails = new Set<string>();
    const ids = new Set<number>();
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
      if (person.telegramId !== undefined) {
        if (ids.has(person.telegramId)) {
          ctx.addIssue({ code: 'custom', path: [index, 'telegramId'], message: 'listed twice' });
        }
        ids.add(person.telegramId);
      }
    });
  });

export type PersonEntry = z.infer<typeof personSchema>;

/** One department: a topic of the group, and the people whose tasks its board shows. */
export const departmentSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/, 'must be 2 to 32 lower-case letters, digits, - or _'),
    name: z.string().trim().min(1).max(60),
    emoji: z.string().trim().min(1).max(16),
    topicId: z.number().int().positive(),
    members: z.array(z.email().max(254)).min(1, 'must list at least one member').max(100),
  })
  .strict();

/** The group that holds one topic per department. */
export const departmentsSchema = z
  .object({
    chatId: z.number().int().refine((n) => n < 0, 'must be a group chat id (a negative number)'),
    departments: z.array(departmentSchema).min(1).max(30),
  })
  .strict()
  .superRefine((config, ctx) => {
    const keys = new Set<string>();
    const topics = new Set<number>();
    const members = new Set<string>();
    config.departments.forEach((department, index) => {
      if (keys.has(department.key)) {
        ctx.addIssue({ code: 'custom', path: ['departments', index, 'key'], message: 'listed twice' });
      }
      keys.add(department.key);
      if (topics.has(department.topicId)) {
        ctx.addIssue({ code: 'custom', path: ['departments', index, 'topicId'], message: 'used by two departments' });
      }
      topics.add(department.topicId);
      department.members.forEach((email, memberIndex) => {
        const lower = email.toLowerCase();
        if (members.has(lower)) {
          ctx.addIssue({
            code: 'custom',
            path: ['departments', index, 'members', memberIndex],
            message: 'a member may be in only one department',
          });
        }
        members.add(lower);
      });
    });
  });

export type DepartmentEntry = z.infer<typeof departmentSchema>;
export type DepartmentsConfig = z.infer<typeof departmentsSchema>;

/** The department whose members include a Linear email, ignoring case. */
export function departmentOf(config: DepartmentsConfig, email: string): DepartmentEntry | undefined {
  const lower = email.toLowerCase();
  return config.departments.find((department) => department.members.some((member) => member.toLowerCase() === lower));
}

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

export function parseDepartments(raw: unknown): DepartmentsConfig {
  const result = departmentsSchema.safeParse(raw);
  if (!result.success) throw new ConfigError(`invalid departments config: ${describeIssues(result.error)}`);
  return result.data;
}

/**
 * config/departments.json. Null when the file is absent, which main.ts
 * refuses to start with: reminders are posted in the department topics. A
 * file that is present but invalid stops the start.
 */
export function loadDepartments(path: string): DepartmentsConfig | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ConfigError('departments config cannot be read');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('departments config is not valid JSON');
  }
  return parseDepartments(raw);
}

/** The configured executives, looked up by Telegram id, or by Linear email (case-insensitively). */
export class PeopleDirectory {
  private readonly byTelegramId = new Map<number, PersonEntry>();
  private readonly byEmail = new Map<string, PersonEntry>();

  constructor(readonly entries: readonly PersonEntry[]) {
    for (const entry of entries) {
      if (entry.telegramId !== undefined) this.byTelegramId.set(entry.telegramId, entry);
      this.byEmail.set(entry.linearEmail.toLowerCase(), entry);
    }
  }

  findByTelegramId(telegramId: number): PersonEntry | undefined {
    return this.byTelegramId.get(telegramId);
  }

  findByEmail(email: string): PersonEntry | undefined {
    return this.byEmail.get(email.toLowerCase());
  }
}

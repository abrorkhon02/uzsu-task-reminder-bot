import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { Api } from 'grammy';
import { ConfigError, loadDepartments, loadPeople, parseEnv, type DepartmentsConfig, type Env, type PersonEntry } from './config';
import { HttpLinearClient } from './linear/http';
import type { LinearClient } from './linear/types';
import { createLogger } from './logger';

// Read-only check to run on the server after a deploy and restart:
//
//   npm run smoke
//
// It reads from Telegram (getMe, getChatMember), from Linear (viewer, teams, workflow
// states) and from the database (SELECT only), prints one PASS or FAIL line
// per check and exits non-zero when any check fails. It never sends, edits
// or writes anything, and never prints the bot token, the Linear key or the
// database URL, errors included.

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AppliedMigration {
  name: string;
  /** Set when the migration ran to the end. */
  finishedAt: Date | null;
  /** Set when an operator marked a failed migration as rolled back. */
  rolledBackAt: Date | null;
}

/** The connections the checks use, built from a valid environment. */
export interface SmokeServices {
  telegram: {
    getMe(): Promise<{ id: number; username?: string }>;
    getChatMember(chatId: number, userId: number): Promise<{ status: string; can_pin_messages?: boolean; can_delete_messages?: boolean }>;
  };
  linear: Pick<LinearClient, 'viewer' | 'listTeams' | 'listTeamStates'>;
  /** Runs `SELECT 1`; throws when the database is unreachable. */
  ping: () => Promise<void>;
  /** Reads the rows of `_prisma_migrations`; throws when the table is missing. */
  readApplied: () => Promise<AppliedMigration[]>;
}

export interface SmokeDeps {
  /** The raw environment (process.env). */
  env: Record<string, string | undefined>;
  build: (env: Env) => SmokeServices;
  /** Reads config/people.json; throws ConfigError when it is missing or invalid. */
  readPeople: () => PersonEntry[];
  /** Reads config/departments.json (required); null when the file is absent, ConfigError when it is invalid. */
  readDepartments: () => DepartmentsConfig | null;
  /** Names of the migration directories of this release. */
  migrationsOnDisk: () => string[];
}

const REDACTED = '[redacted]';
const MAX_DETAIL = 200;
const REQUIRED_VARIABLES = ['BOT_TOKEN', 'DATABASE_URL', 'LINEAR_API_KEY'] as const;

/**
 * Removes the given secrets, and anything shaped like a bot API URL, a
 * Linear key or a database URL, from a text. Used on every error before it
 * is printed.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join(REDACTED);
  }
  return out
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, `bot${REDACTED}`)
    .replace(/\d{5,}:[A-Za-z0-9_-]{30,}/g, REDACTED)
    .replace(/lin_(?:api|oauth)_[A-Za-z0-9]+/g, REDACTED)
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, REDACTED);
}

/** An error as one short, redacted line: its name and message, never a stack. */
export function describeError(error: unknown, secrets: readonly string[]): string {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : '';
  const text = redact(message ? `${name}: ${message}` : name, secrets).replace(/\s+/g, ' ').trim();
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}...` : text;
}

/** Everything in the environment that must stay out of the output: the token, the key, the URL, and the URL's password. */
export function secretsFrom(env: Record<string, string | undefined>): string[] {
  const secrets: string[] = [];
  for (const name of REQUIRED_VARIABLES) {
    const value = env[name];
    if (value) secrets.push(value);
  }
  if (env.DATABASE_URL) {
    try {
      const url = new URL(env.DATABASE_URL);
      for (const part of new Set([url.password, safeDecode(url.password)])) {
        if (part.length > 0) secrets.push(part);
      }
    } catch {
      // An unparsable URL is still covered whole, and by the URL pattern in redact().
    }
  }
  return secrets;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatResult(result: CheckResult): string {
  return `${result.ok ? 'PASS' : 'FAIL'} ${result.name}: ${result.detail}`;
}

/** Names of the required variables that are missing or empty. */
export function missingVariables(env: Record<string, string | undefined>): string[] {
  return REQUIRED_VARIABLES.filter((name) => !env[name] || env[name].trim() === '');
}

/**
 * Compares the migrations the database has finished with the directories of
 * this release. A migration that is only on disk is pending; one that failed
 * midway, or that the database has and this release lacks, fails the check.
 */
export function checkMigrations(applied: readonly AppliedMigration[], onDisk: readonly string[]): CheckResult {
  const name = 'database migrations';
  const finished = new Set(applied.filter((m) => m.finishedAt !== null && m.rolledBackAt === null).map((m) => m.name));
  const failed = [
    ...new Set(applied.filter((m) => m.finishedAt === null && m.rolledBackAt === null).map((m) => m.name)),
  ].filter((n) => !finished.has(n));
  const disk = new Set(onDisk);
  const pending = onDisk.filter((n) => !finished.has(n) && !failed.includes(n));
  const unknown = [...finished].filter((n) => !disk.has(n));
  const problems: string[] = [];
  if (pending.length > 0) problems.push(`pending: ${pending.join(', ')}`);
  if (failed.length > 0) problems.push(`failed: ${failed.join(', ')}`);
  if (unknown.length > 0) problems.push(`applied but not in this release: ${unknown.join(', ')}`);
  if (problems.length > 0) return { name, ok: false, detail: problems.join('; ') };
  return { name, ok: true, detail: `${onDisk.length} applied, none pending` };
}

/** The migration directories under `prisma/migrations`, sorted; the lock file is not one. */
export function listMigrationDirs(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * In the department group the bot must be a member, and an administrator
 * with the right to pin messages (the boards are pinned). Without the right
 * to delete messages the check still passes: old reminders are then cut to
 * one line instead of deleted, and /board commands stay in the topic.
 */
export function checkGroupMember(member: {
  status: string;
  can_pin_messages?: boolean;
  can_delete_messages?: boolean;
}): CheckResult {
  const name = 'department group membership';
  if (member.status === 'creator') return { name, ok: true, detail: 'owner of the group' };
  if (member.status !== 'administrator') {
    const detail = member.status === 'member' ? 'the bot is a member but not an administrator' : `the bot is "${member.status}" in the group`;
    return { name, ok: false, detail };
  }
  if (member.can_pin_messages !== true) return { name, ok: false, detail: 'administrator without the right to pin messages' };
  const note = member.can_delete_messages === true ? 'may pin and delete messages' : 'may pin messages; cannot delete messages, so old reminders are cut to one line and /board commands stay in the topic';
  return { name, ok: true, detail: `administrator, ${note}` };
}

/** Runs one check; any thrown error becomes a FAIL line with a redacted message. */
async function guard(name: string, secrets: readonly string[], run: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await run();
  } catch (error) {
    return { name, ok: false, detail: describeError(error, secrets) };
  }
}

/** The configured done state must exist in at least one team; teams without it are named. */
export async function checkDoneState(
  linear: Pick<LinearClient, 'listTeams' | 'listTeamStates'>,
  doneStateName: string,
): Promise<CheckResult> {
  const name = 'done state in Linear';
  const teams = await linear.listTeams();
  if (teams.length === 0) return { name, ok: false, detail: 'the key sees no team' };
  const without: string[] = [];
  for (const team of teams) {
    const states = await linear.listTeamStates(team.id);
    if (!states.some((s) => s.name.trim().toLowerCase() === doneStateName.trim().toLowerCase())) without.push(team.name);
  }
  const found = teams.length - without.length;
  if (found === 0) return { name, ok: false, detail: `no team has a state named ${doneStateName}` };
  const missing = without.length > 0 ? `; the Done button refuses in: ${without.join(', ')}` : '';
  return { name, ok: true, detail: `${doneStateName} exists in ${found} of ${teams.length} teams${missing}` };
}

/** Every check, in the order they print. Never throws and never writes anywhere. */
export async function runSmoke(deps: SmokeDeps): Promise<CheckResult[]> {
  const secrets = secretsFrom(deps.env);
  const results: CheckResult[] = [];

  let env: Env | null = null;
  const missing = missingVariables(deps.env);
  if (missing.length > 0) {
    results.push({ name: 'environment', ok: false, detail: `missing: ${missing.join(', ')}` });
  } else {
    try {
      env = parseEnv(deps.env);
      results.push({ name: 'environment', ok: true, detail: 'all required variables are set and well-formed' });
    } catch (error) {
      results.push({ name: 'environment', ok: false, detail: describeError(error, secrets) });
    }
  }

  results.push(
    await guard('people config', secrets, () => {
      const people = deps.readPeople();
      return Promise.resolve({ name: 'people config', ok: true, detail: `${people.length} people listed` });
    }),
  );

  let departments: DepartmentsConfig | null = null;
  try {
    departments = deps.readDepartments();
    results.push(
      departments
        ? { name: 'departments config', ok: true, detail: `${departments.departments.length} departments in one group` }
        : {
            name: 'departments config',
            ok: false,
            detail: 'config/departments.json is missing; reminders are posted in the department topics',
          },
    );
  } catch (error) {
    results.push({ name: 'departments config', ok: false, detail: describeError(error, secrets) });
  }

  const services: SmokeServices | null = env ? deps.build(env) : null;
  const skipped = (name: string): CheckResult => ({ name, ok: false, detail: 'skipped, the environment is not valid' });

  let botId: number | null = null;
  results.push(
    services
      ? await guard('telegram getMe', secrets, async () => {
          const me = await services.telegram.getMe();
          botId = me.id;
          return { name: 'telegram getMe', ok: true, detail: me.username ? `@${me.username}` : 'bot answered' };
        })
      : skipped('telegram getMe'),
  );

  const group = departments;
  if (group) {
    results.push(
      services
        ? await guard('department group membership', secrets, async () => {
            if (botId === null) return { name: 'department group membership', ok: false, detail: 'skipped, getMe failed' };
            return checkGroupMember(await services.telegram.getChatMember(group.chatId, botId));
          })
        : skipped('department group membership'),
    );
  }

  results.push(
    services
      ? await guard('linear viewer', secrets, async () => {
          await services.linear.viewer();
          return { name: 'linear viewer', ok: true, detail: 'the API key is accepted' };
        })
      : skipped('linear viewer'),
  );

  const doneState = env?.DONE_STATE_NAME;
  results.push(
    services && doneState
      ? await guard('done state in Linear', secrets, () => checkDoneState(services.linear, doneState))
      : skipped('done state in Linear'),
  );

  let reachable = false;
  results.push(
    services
      ? await guard('database reachable', secrets, async () => {
          await services.ping();
          reachable = true;
          return { name: 'database reachable', ok: true, detail: 'answered' };
        })
      : skipped('database reachable'),
  );
  results.push(
    services
      ? await guard('database migrations', secrets, async () => {
          if (!reachable) return { name: 'database migrations', ok: false, detail: 'skipped, database not reachable' };
          return checkMigrations(await services.readApplied(), deps.migrationsOnDisk());
        })
      : skipped('database migrations'),
  );
  return results;
}

interface MigrationRow {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
}

async function main(): Promise<void> {
  const prisma = new PrismaClient({ log: [], errorFormat: 'minimal' });
  let results: CheckResult[];
  try {
    results = await runSmoke({
      env: process.env,
      build: (env) => ({
        telegram: new Api(env.BOT_TOKEN),
        linear: new HttpLinearClient({ apiKey: env.LINEAR_API_KEY, logger: createLogger('silent') }),
        ping: async () => {
          await prisma.$queryRaw`SELECT 1`;
        },
        readApplied: async () => {
          const rows = await prisma.$queryRaw<MigrationRow[]>`SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations`;
          return rows.map((row) => ({ name: row.migration_name, finishedAt: row.finished_at, rolledBackAt: row.rolled_back_at }));
        },
      }),
      readPeople: () => loadPeople(resolve(process.cwd(), 'config/people.json')),
      readDepartments: () => loadDepartments(resolve(process.cwd(), 'config/departments.json')),
      migrationsOnDisk: () => listMigrationDirs(resolve(process.cwd(), 'prisma/migrations')),
    });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
  for (const result of results) process.stdout.write(`${formatResult(result)}\n`);
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(failed === 0 ? `All ${results.length} checks passed.\n` : `${failed} of ${results.length} checks failed.\n`);
  if (failed > 0) process.exitCode = 1;
}

// Runs only as the entry point, never when a test imports this module.
if (typeof module !== 'undefined' && typeof require !== 'undefined' && require.main === module) {
  main().catch((error: unknown) => {
    // Config errors name paths and rules only, never values.
    const text = error instanceof ConfigError ? error.message : `smoke check failed: ${error instanceof Error ? error.name : typeof error}`;
    process.stderr.write(`${text}\n`);
    process.exit(1);
  });
}

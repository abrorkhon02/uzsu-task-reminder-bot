import { describe, expect, it } from 'vitest';
import { ConfigError, parseDepartments, parsePeople } from '../../src/config';
import {
  checkGroupMember,
  checkMigrations,
  describeError,
  formatResult,
  missingVariables,
  redact,
  runSmoke,
  secretsFrom,
  type SmokeDeps,
  type SmokeServices,
} from '../../src/smoke';
import { FakeLinear, STATES, TEAMS } from '../helpers/fakeLinear';

const ENV = {
  BOT_TOKEN: '123456:TEST-TOKEN-NOT-A-REAL-TELEGRAM-TOKEN',
  DATABASE_URL: 'postgresql://reminder:s3cretpw@127.0.0.1:5432/uzsu_reminder?schema=public',
  LINEAR_API_KEY: 'lin_api_testkeynotarealkey',
};

const finished = { finishedAt: new Date(), rolledBackAt: null };

function deps(over: Partial<SmokeDeps> & { services?: Partial<SmokeServices>; linear?: FakeLinear } = {}): SmokeDeps {
  const linear = over.linear ?? new FakeLinear();
  const services: SmokeServices = {
    telegram: {
      getMe: () => Promise.resolve({ id: 1, username: 'reminder_test_bot' }),
      getChatMember: () => Promise.resolve({ status: 'administrator', can_pin_messages: true, can_delete_messages: true }),
    },
    linear,
    ping: () => Promise.resolve(),
    readApplied: () => Promise.resolve([{ name: '20261029120000_init', ...finished }]),
    ...over.services,
  };
  return {
    env: over.env ?? ENV,
    build: () => services,
    readDepartments: over.readDepartments ?? (() => null),
    readPeople: over.readPeople ?? (() => parsePeople([{ name: 'A B', telegramUsername: 'a_user', linearEmail: 'a@example.org' }])),
    migrationsOnDisk: over.migrationsOnDisk ?? (() => ['20261029120000_init']),
  };
}

const oneGroup = () =>
  parseDepartments({
    chatId: -1001000000300,
    departments: [{ key: 'ops', name: 'Operations', emoji: 'x', topicId: 11, members: ['a@example.org'] }],
  });

describe('runSmoke', () => {
  it('passes every check on a healthy setup', async () => {
    const results = await runSmoke(deps({ readDepartments: oneGroup }));
    expect(results.map(formatResult)).toEqual([
      'PASS environment: all required variables are set and well-formed',
      'PASS people config: 1 people listed',
      'PASS departments config: 1 departments in one group',
      'PASS telegram getMe: @reminder_test_bot',
      'PASS department group membership: administrator, may pin and delete messages',
      'PASS linear viewer: the API key is accepted',
      'PASS done state in Linear: In Review exists in 1 of 2 teams; the Done button refuses in: Design',
      'PASS database reachable: answered',
      'PASS database migrations: 1 applied, none pending',
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('fails when departments.json is absent, because reminders are posted in the department topics', async () => {
    const results = await runSmoke(deps());
    expect(formatResult(results[2]!)).toBe(
      'FAIL departments config: config/departments.json is missing; reminders are posted in the department topics',
    );
    expect(results.some((r) => r.name === 'department group membership')).toBe(false);
  });

  describe('with a department group', () => {
    const group = oneGroup;

    it('checks the configuration and the bot\'s rights in the group, asking for the bot itself', async () => {
      const asked: [number, number][] = [];
      const results = await runSmoke(
        deps({
          readDepartments: group,
          services: {
            telegram: {
              getMe: () => Promise.resolve({ id: 4242, username: 'reminder_test_bot' }),
              getChatMember: (chatId, userId) => {
                asked.push([chatId, userId]);
                return Promise.resolve({ status: 'administrator', can_pin_messages: true, can_delete_messages: true });
              },
            },
          },
        }),
      );
      expect(results.map(formatResult).slice(2, 5)).toEqual([
        'PASS departments config: 1 departments in one group',
        'PASS telegram getMe: @reminder_test_bot',
        'PASS department group membership: administrator, may pin and delete messages',
      ]);
      expect(asked).toEqual([[-1001000000300, 4242]]);
    });

    it('fails an invalid departments file and does not look at the group', async () => {
      const results = await runSmoke(
        deps({
          readDepartments: () => {
            throw new ConfigError('invalid departments config: chatId: must be a group chat id (a negative number)');
          },
        }),
      );
      expect(formatResult(results[2]!)).toBe(
        'FAIL departments config: ConfigError: invalid departments config: chatId: must be a group chat id (a negative number)',
      );
      expect(results.some((r) => r.name === 'department group membership')).toBe(false);
    });

    it('fails when the bot is not in the group or the call fails', async () => {
      const results = await runSmoke(
        deps({
          readDepartments: group,
          services: {
            telegram: {
              getMe: () => Promise.resolve({ id: 4242 }),
              getChatMember: () => Promise.reject(new Error('Bad Request: chat not found')),
            },
          },
        }),
      );
      expect(formatResult(results[4]!)).toBe('FAIL department group membership: Error: Bad Request: chat not found');
    });

    it.each([
      [{ status: 'left' }, 'FAIL', 'the bot is "left" in the group'],
      [{ status: 'member' }, 'FAIL', 'the bot is a member but not an administrator'],
      [{ status: 'administrator', can_delete_messages: true }, 'FAIL', 'administrator without the right to pin messages'],
      [{ status: 'administrator', can_pin_messages: true }, 'PASS', 'administrator, may pin messages; cannot delete messages, so old reminders are cut to one line and /board commands stay in the topic'],
      [{ status: 'creator' }, 'PASS', 'owner of the group'],
    ])('judges the bot\'s rights %j', (member, verdict, detail) => {
      expect(formatResult(checkGroupMember(member))).toBe(`${verdict} department group membership: ${detail}`);
    });
  });

  it('fails the environment check by naming the missing variables only', async () => {
    const results = await runSmoke(deps({ env: { BOT_TOKEN: ENV.BOT_TOKEN, LINEAR_API_KEY: '' } }));
    expect(formatResult(results[0]!)).toBe('FAIL environment: missing: DATABASE_URL, LINEAR_API_KEY');
    expect(results.slice(3).every((r) => !r.ok && r.detail.startsWith('skipped'))).toBe(true);
  });

  it('fails a malformed environment without echoing a value', async () => {
    const results = await runSmoke(deps({ env: { ...ENV, BOT_TOKEN: 'not-a-token-at-all' } }));
    expect(results[0]).toMatchObject({ ok: false });
    expect(results[0]!.detail).toContain('BOT_TOKEN');
    expect(results[0]!.detail).not.toContain('not-a-token-at-all');
  });

  it('fails an invalid people config and still runs the other checks', async () => {
    const results = await runSmoke(
      deps({
        readPeople: () => {
          throw new ConfigError('people config is missing or is not valid JSON');
        },
      }),
    );
    expect(formatResult(results[1]!)).toBe('FAIL people config: ConfigError: people config is missing or is not valid JSON');
    expect(results[3]!.ok).toBe(true);
  });

  it('fails when no team has the done state', async () => {
    const linear = new FakeLinear();
    linear.teamStates.set(TEAMS.ops.id, [STATES.todo, STATES.done]);
    const results = await runSmoke(deps({ linear }));
    expect(formatResult(results[5]!)).toBe('FAIL done state in Linear: no team has a state named In Review');
  });

  it('fails the migrations check when one is pending', async () => {
    const results = await runSmoke(deps({ services: { readApplied: () => Promise.resolve([]) } }));
    expect(formatResult(results.at(-1)!)).toBe('FAIL database migrations: pending: 20261029120000_init');
  });

  it('skips the migrations check when the database is down', async () => {
    const results = await runSmoke(deps({ services: { ping: () => Promise.reject(new Error('connect ECONNREFUSED')) } }));
    expect(results.at(-2)!.ok).toBe(false);
    expect(results.at(-1)!.detail).toBe('skipped, database not reachable');
  });

  it('never prints the token, the key or the database URL, even when an error quotes them', async () => {
    const leak = new Error(`failed with ${ENV.BOT_TOKEN} and ${ENV.LINEAR_API_KEY} at ${ENV.DATABASE_URL} password s3cretpw`);
    const results = await runSmoke(
      deps({
        services: {
          telegram: { getMe: () => Promise.reject(leak), getChatMember: () => Promise.reject(leak) },
          linear: { viewer: () => Promise.reject(leak), listTeams: () => Promise.reject(leak), listTeamStates: () => Promise.reject(leak) },
          ping: () => Promise.reject(leak),
        },
      }),
    );
    const output = results.map(formatResult).join('\n');
    for (const secret of [ENV.BOT_TOKEN, ENV.LINEAR_API_KEY, ENV.DATABASE_URL, 's3cretpw']) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('[redacted]');
    expect(results.filter((r) => !r.ok).length).toBeGreaterThanOrEqual(4);
  });
});

describe('helpers', () => {
  it('lists missing variables, treating blank as missing', () => {
    expect(missingVariables({ BOT_TOKEN: ' ', DATABASE_URL: 'x', LINEAR_API_KEY: undefined })).toEqual(['BOT_TOKEN', 'LINEAR_API_KEY']);
  });

  it('collects the secrets of an environment, the URL password included', () => {
    expect(secretsFrom(ENV)).toEqual(expect.arrayContaining([ENV.BOT_TOKEN, ENV.LINEAR_API_KEY, ENV.DATABASE_URL, 's3cretpw']));
  });

  it('redacts shapes even without a known secret', () => {
    expect(redact('see lin_api_abcDEF123 and postgres://u:p@h/db', [])).toBe('see [redacted] and [redacted]');
  });

  it('shortens long errors', () => {
    expect(describeError(new Error('x'.repeat(500)), []).length).toBeLessThan(260);
  });

  it('flags failed and unknown migrations', () => {
    expect(
      checkMigrations([{ name: 'a', finishedAt: null, rolledBackAt: null }, { name: 'z', ...finished }], ['a']).detail,
    ).toBe('failed: a; applied but not in this release: z');
  });
});

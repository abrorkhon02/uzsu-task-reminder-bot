import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadDepartments, parseDepartments, parseEnv, parsePeople, PeopleDirectory } from '../../src/config';

const GOOD_ENV = {
  BOT_TOKEN: '123456:TEST-TOKEN-NOT-A-REAL-TELEGRAM-TOKEN',
  DATABASE_URL: 'postgresql://reminder:secret@127.0.0.1:5432/uzsu_reminder?schema=public',
  LINEAR_API_KEY: 'lin_api_test_not_a_real_key',
};

describe('parseEnv', () => {
  it('applies the defaults for the optional variables', () => {
    const env = parseEnv(GOOD_ENV);
    expect(env.DONE_STATE_NAME).toBe('In Review');
    expect(env.REMINDER_HOUR).toBe(9);
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('treats variables left empty, as in .env.example, as not set', () => {
    const env = parseEnv({ ...GOOD_ENV, DONE_STATE_NAME: '', REMINDER_HOUR: '', LOG_LEVEL: '' });
    expect(env.DONE_STATE_NAME).toBe('In Review');
    expect(env.REMINDER_HOUR).toBe(9);
  });

  it('reads the optional variables', () => {
    const env = parseEnv({ ...GOOD_ENV, DONE_STATE_NAME: 'Ready for QA', REMINDER_HOUR: '7', LOG_LEVEL: 'debug' });
    expect(env).toMatchObject({ DONE_STATE_NAME: 'Ready for QA', REMINDER_HOUR: 7, LOG_LEVEL: 'debug' });
  });

  it.each(['BOT_TOKEN', 'DATABASE_URL', 'LINEAR_API_KEY'])('refuses to start without %s', (name) => {
    const source: Record<string, string | undefined> = { ...GOOD_ENV };
    delete source[name];
    expect(() => parseEnv(source)).toThrow(ConfigError);
    expect(() => parseEnv(source)).toThrow(new RegExp(`${name}: is required`));
    expect(() => parseEnv({ ...source, [name]: '' })).toThrow(ConfigError);
  });

  it('rejects a reminder hour outside the day', () => {
    expect(() => parseEnv({ ...GOOD_ENV, REMINDER_HOUR: '24' })).toThrow(/REMINDER_HOUR/);
    expect(() => parseEnv({ ...GOOD_ENV, REMINDER_HOUR: '-1' })).toThrow(/REMINDER_HOUR/);
    expect(() => parseEnv({ ...GOOD_ENV, REMINDER_HOUR: '9.5' })).toThrow(/REMINDER_HOUR/);
    expect(() => parseEnv({ ...GOOD_ENV, REMINDER_HOUR: 'nine' })).toThrow(/REMINDER_HOUR/);
  });

  it('never echoes a value in its error', () => {
    try {
      parseEnv({ ...GOOD_ENV, BOT_TOKEN: 'super-secret-value', DATABASE_URL: 'mysql://user:hunter2@host/db' });
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('super-secret-value');
      expect(String((error as Error).message)).not.toContain('hunter2');
    }
  });
});

describe('parsePeople', () => {
  const entry = { name: 'Amina Karimova', telegramUsername: 'AminaK', linearEmail: 'amina@example.org' };

  it('accepts a valid list', () => {
    expect(parsePeople([entry])).toEqual([entry]);
  });

  it.each([
    ['an empty list', []],
    ['an object instead of a list', entry],
    ['a username with the @', [{ ...entry, telegramUsername: '@AminaK' }]],
    ['a username that is too short', [{ ...entry, telegramUsername: 'abc' }]],
    ['an email that is not one', [{ ...entry, linearEmail: 'amina' }]],
    ['a missing name', [{ telegramUsername: 'AminaK', linearEmail: 'amina@example.org' }]],
    ['an unknown field', [{ ...entry, role: 'chair' }]],
    ['a username listed twice, in another case', [entry, { ...entry, telegramUsername: 'aminak', linearEmail: 'other@example.org' }]],
    ['a Telegram id listed twice', [{ ...entry, telegramId: 7001 }, { ...entry, telegramUsername: 'other_user', linearEmail: 'other@example.org', telegramId: 7001 }]],
    ['a Telegram id that is not a positive whole number', [{ ...entry, telegramId: -5 }]],
    ['an email listed twice, in another case', [entry, { ...entry, telegramUsername: 'other_user', linearEmail: 'AMINA@example.org' }]],
  ])('rejects %s', (_label, raw) => {
    expect(() => parsePeople(raw)).toThrow(ConfigError);
  });

  it('does not echo a value', () => {
    try {
      parsePeople([{ ...entry, linearEmail: 'private-address-not-an-email' }]);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('private-address-not-an-email');
    }
  });
});

describe('PeopleDirectory', () => {
  const directory = new PeopleDirectory(
    parsePeople([
      { name: 'Amina Karimova', telegramUsername: 'AminaK', telegramId: 7001, linearEmail: 'Amina@Example.org' },
      { name: 'No Id', telegramUsername: 'no_id_user', linearEmail: 'noid@example.org' },
    ]),
  );

  it('finds by Telegram id, and never by username', () => {
    expect(directory.findByTelegramId(7001)?.name).toBe('Amina Karimova');
    expect(directory.findByTelegramId(7002)).toBeUndefined();
  });

  it('finds by email ignoring case', () => {
    expect(directory.findByEmail('amina@example.org')?.name).toBe('Amina Karimova');
  });
});

describe('parseDepartments', () => {
  const ops = { key: 'ops', name: 'Operations', emoji: '🛠', topicId: 11, members: ['amina@example.org'] };
  const finance = { key: 'finance', name: 'Finance', emoji: '💶', topicId: 12, members: ['dilnoza@example.org'] };
  const valid = { chatId: -1001000000300, departments: [ops, finance] };

  it('accepts a valid file', () => {
    expect(parseDepartments(valid)).toEqual(valid);
  });

  it.each([
    ['a chat id that is not a group', { ...valid, chatId: 5 }],
    ['no departments', { ...valid, departments: [] }],
    ['an unknown field', { ...valid, extra: true }],
    ['a department without members', { ...valid, departments: [{ ...ops, members: [] }] }],
    ['a member that is not an email', { ...valid, departments: [{ ...ops, members: ['amina'] }] }],
    ['a topic id of zero', { ...valid, departments: [{ ...ops, topicId: 0 }] }],
    ['a topic id as text', { ...valid, departments: [{ ...ops, topicId: '11' }] }],
    ['a key with capitals', { ...valid, departments: [{ ...ops, key: 'Ops' }] }],
    ['an empty name', { ...valid, departments: [{ ...ops, name: ' ' }] }],
    ['a key used twice', { ...valid, departments: [ops, { ...finance, key: 'ops' }] }],
    ['a topic used twice', { ...valid, departments: [ops, { ...finance, topicId: 11 }] }],
    ['a member in two departments, in another case', { ...valid, departments: [ops, { ...finance, members: ['AMINA@example.org'] }] }],
    ['a member twice in one department', { ...valid, departments: [{ ...ops, members: ['amina@example.org', 'Amina@example.org'] }] }],
  ])('rejects %s', (_label, raw) => {
    expect(() => parseDepartments(raw)).toThrow(ConfigError);
  });

  it('does not echo a value', () => {
    try {
      parseDepartments({ ...valid, departments: [{ ...ops, members: ['secret-not-an-email'] }] });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-not-an-email');
    }
  });
});

describe('loadDepartments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'departments-'));

  it('returns null when the file does not exist: the boards are off', () => {
    expect(loadDepartments(join(dir, 'absent.json'))).toBeNull();
  });

  it('reads a valid file', () => {
    const path = join(dir, 'ok.json');
    writeFileSync(
      path,
      JSON.stringify({ chatId: -1001, departments: [{ key: 'ops', name: 'Ops', emoji: 'x', topicId: 2, members: ['a@example.org'] }] }),
    );
    expect(loadDepartments(path)?.chatId).toBe(-1001);
  });

  it('refuses a file that is present but broken', () => {
    const path = join(dir, 'broken.json');
    writeFileSync(path, '{ not json');
    expect(() => loadDepartments(path)).toThrow(/not valid JSON/);
    writeFileSync(path, '{"chatId": 1, "departments": []}');
    expect(() => loadDepartments(path)).toThrow(ConfigError);
  });
});

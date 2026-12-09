import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  PEOPLE_CONFIG,
  press,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, privateText, user } from '../helpers/telegram';

const WITHOUT_ID = PEOPLE_CONFIG.map(({ telegramId: _id, ...entry }) => entry);
const WITH_ID = PEOPLE_CONFIG;
const NOT_FOR_YOU = 'This bot is for UzSU Germany executives only.';

let h: Harness;
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

describe('an entry without a telegramId', () => {
  beforeEach(async () => {
    h = await createHarness({ people: WITHOUT_ID });
  });

  it('is not linked by /start from an account that only has the username', async () => {
    await link(h, TG.amina);
    expect(h.tg.textsTo(TG.amina.id)).toEqual([NOT_FOR_YOU]);
    expect(await h.store.listPeople()).toEqual([]);
  });

  it('is not linked by a group command from an account that only has the username', async () => {
    await h.send(groupText(TG.amina, GROUP.chatId, '/pause', GROUP.opsTopic));
    expect(await h.store.findPersonByTelegramId(TG.amina.id)).toBeNull();
  });

  it('is not linked by a button press from an account that only has the username', async () => {
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.bek, message, 'd:b1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Bekzod can do this.']);
    expect(h.linear.writes).toEqual([]);
    expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBeNull();
  });
});

describe('an entry with a telegramId', () => {
  beforeEach(async () => {
    h = await createHarness({ people: WITH_ID });
  });

  it('is linked by /start from the account with that id', async () => {
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Hello, Amina Karimova.');
    expect((await h.store.findPersonByTelegramId(TG.amina.id))?.email).toBe('amina.karimova@example.org');
  });

  it('is linked whatever username the account has now', async () => {
    const renamed = user(TG.amina.id, 'Amina', 'another_name');
    await h.send(privateText(renamed, '/start'));
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Hello, Amina Karimova.');
  });

  it('is not linked by another account that holds the username', async () => {
    const impostor = user(8123, 'Mallory', 'aminak');
    await h.send(privateText(impostor, '/start'));
    expect(h.tg.textsTo(impostor.id)).toEqual([NOT_FOR_YOU]);
    expect(await h.store.listPeople()).toEqual([]);
  });

  it('is linked by a button press from the account with that id', async () => {
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, user(TG.bek.id, 'Bek', 'renamed_bek'), message, 'd:b1');
    expect(h.linear.writes.map((w) => w.issueId)).toEqual(['b1', 'b1']);
    expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBe(TG.bek.id);
  });

  it('is not linked by a button press from another account that holds the username', async () => {
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.bek }));
    await h.app.reminders.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, user(9001, 'Mallory', 'bekzod_n'), message, 'd:b1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Bekzod can do this.']);
    expect(h.linear.writes).toEqual([]);
  });
});

describe('a link stored for another account than the entry lists', () => {
  const OTHER = 8123;

  async function seedStale(): Promise<void> {
    const person = await h.store.ensurePerson({ id: randomUUID(), email: 'amina.karimova@example.org', linearUserId: LINEAR_IDS.amina });
    await h.store.linkTelegram(person.id, OTHER);
  }

  beforeEach(async () => {
    h = await createHarness({ people: WITH_ID });
    await seedStale();
  });

  it('is refused for the stored account on /start', async () => {
    await h.send(privateText(user(OTHER, 'Mallory', 'aminak'), '/start'));
    expect(h.tg.textsTo(OTHER)).toEqual([NOT_FOR_YOU]);
    expect((await h.store.findPersonByEmail('amina.karimova@example.org'))!.telegramId).toBe(OTHER);
  });

  it('is replaced by /start from the configured account', async () => {
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Hello, Amina Karimova.');
    expect((await h.store.findPersonByEmail('amina.karimova@example.org'))!.telegramId).toBe(TG.amina.id);
    expect(await h.store.findPersonByTelegramId(OTHER)).toBeNull();
  });

  it('is refused for the stored account on a button press and accepted for the configured account', async () => {
    h.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-3', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.amina }));
    await h.app.reminders.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, user(OTHER, 'Mallory', 'x'), message, 'd:a1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Amina can do this.']);
    expect(h.linear.writes).toEqual([]);
    await press(h, TG.amina, message, 'd:a1');
    expect(h.linear.writes.length).toBeGreaterThan(0);
    expect((await h.store.findPersonByEmail('amina.karimova@example.org'))!.telegramId).toBe(TG.amina.id);
  });
});

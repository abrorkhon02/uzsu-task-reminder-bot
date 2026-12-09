import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PeopleDirectory, parsePeople } from '../../src/config';
import { groupMessageUrl, pingPrivately } from '../../src/services/pings';
import { snapshotOf } from '../../src/services/issues';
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
import { plainText, privateText } from '../helpers/telegram';

// Wednesday 28 October 2026, 09:00 in Berlin.
const TODAY = '2026-10-28';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

/** What Amina received in private, newest last. */
function dms(who: { id: number } = TG.amina): ReturnType<Harness['tg']['messagesTo']> {
  return h.tg.messagesTo(who.id);
}

describe('groupMessageUrl', () => {
  it('drops the -100 prefix of a supergroup id and adds the topic and the message', () => {
    expect(groupMessageUrl(-1001000000300, 11, 57)).toBe('https://t.me/c/1000000300/11/57');
    expect(groupMessageUrl(-1002345678901, 2, 9)).toBe('https://t.me/c/2345678901/2/9');
  });

  it('has no link for a chat that is not a supergroup', () => {
    expect(groupMessageUrl(-4711, 2, 9)).toBeNull();
    expect(groupMessageUrl(7001, 2, 9)).toBeNull();
  });
});

describe('the private ping after a group reminder', () => {
  it('goes to a linked person with sound, names the department, links the task and opens the group message', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: TODAY, url: 'https://linear.app/example/issue/OPS-1' });

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ sent: 1, pinged: 1, noPing: 0, failures: 0 });
    const group = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(group.payload.disable_notification).toBe(true);
    expect(dms()).toHaveLength(1);
    const ping = dms()[0]!;
    expect(ping.payload.disable_notification).toBeUndefined();
    expect(plainText(String(ping.payload.text))).toBe('🪿 Honk. You have a reminder in Operations: OPS-1 Book the hall');
    expect(h.tg.message(TG.amina.id, ping.messageId!).html).toContain('<a href="https://linear.app/example/issue/OPS-1">OPS-1 Book the hall</a>');
    expect(h.tg.message(TG.amina.id, ping.messageId!).buttons).toEqual([
      { text: 'Open in group', url: `https://t.me/c/1000000300/${GROUP.opsTopic}/${group.messageId}` },
    ]);
  });

  it('cuts a long title like the group messages do, and points into the topic of the person\'s own department', async () => {
    await link(h, TG.dilnoza);
    h.linear.setIssue(
      makeIssue({ id: 'f1', identifier: 'FIN-1', title: 'Research prices for printing the UzSU flag and banners', dueDate: TODAY, assigneeId: LINEAR_IDS.dilnoza }),
    );
    h.tg.reset();

    await h.app.reminders.run();

    const ping = dms(TG.dilnoza)[0]!;
    expect(plainText(String(ping.payload.text))).toBe('🪿 Honk. You have a reminder in Finance: FIN-1 Research prices for printing the UzSU…');
    const group = h.tg.messagesIn(GROUP.chatId, GROUP.financeTopic)[0]!;
    expect(h.tg.message(TG.dilnoza.id, ping.messageId!).buttons).toEqual([
      { text: 'Open in group', url: `https://t.me/c/1000000300/${GROUP.financeTopic}/${group.messageId}` },
    ]);
  });

  it('is sent once per group reminder: a repeated run sends no second ping', async () => {
    assign({ id: 'i1', dueDate: TODAY });
    await h.app.reminders.run();
    await h.app.reminders.run();
    expect(dms()).toHaveLength(1);
  });

  it('is skipped for a person who never pressed Start: the group post goes out, a count is logged, no id is', async () => {
    assign({ id: 'b1', identifier: 'OPS-2', title: 'Bek task', dueDate: TODAY }, LINEAR_IDS.bek);

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ sent: 1, pinged: 0, noPing: 1, failures: 0 });
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
    expect(h.tg.callsOf('sendMessage').filter((c) => (c.payload.chat_id as number) > 0)).toEqual([]);
    const line = JSON.parse(h.logs.find((l) => l.includes('reminder_run'))!) as Record<string, unknown>;
    expect(line).toMatchObject({ pinged: 0, noPing: 1 });
    expect(h.logs.join('')).not.toContain(String(TG.bek.id));
  });

  it('that fails with 403 is logged and forgotten: the group reminder stays recorded and is sent once', async () => {
    assign({ id: 'i1', dueDate: TODAY });
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', TG.amina.id);

    const first = await h.app.reminders.run();
    const second = await h.app.reminders.run();
    const third = await h.app.reminders.runIfDue();

    expect(first).toMatchObject({ sent: 1, pinged: 0, failures: 0 });
    expect(second).toMatchObject({ sent: 0, duplicates: 1, pinged: 0 });
    expect(third === null || third.sent === 0).toBe(true);
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
    expect(h.logs.join('')).toContain('ping_failed');
    // One attempt only; nothing retried.
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === TG.amina.id)).toHaveLength(1);
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect((await h.store.findLatestReminder(amina.id, 'i1'))?.sentAt).not.toBeNull();
  });

  it('that fails for another reason does not release the claim or fail the run either', async () => {
    assign({ id: 'i1', dueDate: TODAY });
    h.tg.failNext('sendMessage', 500, 'Internal Server Error', TG.amina.id);
    expect(await h.app.reminders.run()).toMatchObject({ sent: 1, failures: 0 });
    expect(await h.app.reminders.run()).toMatchObject({ sent: 0, duplicates: 1 });
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
  });

  it('is not sent when the group post fails', async () => {
    assign({ id: 'i1', dueDate: TODAY });
    h.tg.failNext('sendMessage', 500, 'Internal Server Error', GROUP.chatId);
    await h.app.reminders.run();
    expect(dms()).toEqual([]);
  });
});

describe('the private ping after a new-task notice', () => {
  it('says "new task" and opens the notice', async () => {
    assign({ id: 'old', identifier: 'OPS-1', title: 'Existing' });
    await h.app.poll();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', url: 'https://linear.app/example/issue/OPS-9' });
    h.tg.reset();

    const summary = await h.app.newTasks.run();

    expect(summary).toMatchObject({ announced: 1, pinged: 1 });
    const notice = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    const ping = dms()[0]!;
    expect(ping.payload.disable_notification).toBeUndefined();
    expect(plainText(String(ping.payload.text))).toBe('🪿 Honk. You have a new task in Operations: OPS-9 Order the banners');
    expect(h.tg.message(TG.amina.id, ping.messageId!).buttons).toEqual([
      { text: 'Open in group', url: `https://t.me/c/1000000300/${GROUP.opsTopic}/${notice.messageId}` },
    ]);
  });

  it('is skipped without a Telegram id, and a 403 on it leaves the announcement recorded', async () => {
    assign({ id: 'old', identifier: 'OPS-1', title: 'Existing' });
    assign({ id: 'oldb', identifier: 'OPS-2', title: 'Existing Bek' }, LINEAR_IDS.bek);
    await h.app.poll();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'For Amina' });
    assign({ id: 'new2', identifier: 'OPS-10', title: 'For Bek' }, LINEAR_IDS.bek);
    h.tg.reset();
    h.tg.failNext('sendMessage', 403, 'Forbidden: bot was blocked by the user', TG.amina.id);

    const summary = await h.app.newTasks.run();
    const again = await h.app.newTasks.run();

    expect(summary).toMatchObject({ announced: 2, pinged: 0, failures: 0 });
    expect(summary.noPing).toBeGreaterThanOrEqual(1);
    expect(again.announced).toBe(0);
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(2);
    expect(h.tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === TG.amina.id)).toHaveLength(1);
  });
});

describe('the private ping after a snoozed reminder', () => {
  it('says "reminder" and opens the snoozed message', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-31' });
    await h.app.reminders.run();
    const message = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.amina, message, 'z:i1');
    h.tg.reset();
    h.now.value = new Date(h.now.value.getTime() + 24 * 60 * 60 * 1000);

    await h.app.reminders.run();

    const snoozed = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(String(snoozed.payload.text)).toContain('Snoozed from yesterday:');
    const ping = dms()[0]!;
    expect(plainText(String(ping.payload.text))).toBe('🪿 Honk. You have a reminder in Operations: OPS-1 Book the hall');
    expect(h.tg.message(TG.amina.id, ping.messageId!).buttons).toEqual([
      { text: 'Open in group', url: `https://t.me/c/1000000300/${GROUP.opsTopic}/${snoozed.messageId}` },
    ]);
  });
});

describe('no ping', () => {
  it('goes with a pause or resume post, nor with a board', async () => {
    assign({ id: 'i1', identifier: 'OPS-1', title: 'On the board' });
    await h.app.poll();
    h.tg.reset();

    await h.send(privateText(TG.amina, '/pause'));
    await h.send(privateText(TG.amina, '/resume'));
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'On the board', assigneeId: LINEAR_IDS.amina, dueDate: '2026-11-30' }));
    h.now.value = new Date(h.now.value.getTime() + 5 * 60 * 1000);
    await h.app.poll();

    // The group got the pause, the resume and the edited board; Amina got her two command replies and nothing else.
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(2);
    expect(h.tg.callsOf('editMessageText').length).toBeGreaterThan(0);
    expect(dms().map((c) => plainText(String(c.payload.text)))).toEqual([
      expect.stringContaining('Reminders are paused until'),
      'Reminders are back on.',
    ]);
  });

  it('goes with the end of a pause either', async () => {
    await h.send(privateText(TG.amina, '/pause 1'));
    h.tg.reset();
    h.now.value = new Date('2026-10-29T08:00:00.000Z');
    await h.app.reminders.run();
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual(["▶️ Amina's reminders are back."]);
    expect(dms()).toEqual([]);
  });
});

describe('the texts', () => {
  it('/start says that reminders are posted in the topic and that the bot pings privately', async () => {
    const fresh = await createHarness();
    await fresh.send(privateText(TG.amina, '/start'));
    const welcome = fresh.tg.lastTextTo(TG.amina.id);
    expect(welcome).toContain("posted in your department's topic of the group");
    expect(welcome).toContain('the bot also pings you here, privately, and only you are notified');
  });

  it('/help mentions the ping', async () => {
    await h.send(privateText(TG.amina, '/help'));
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('sends them a private message with a button that opens the group message');
  });
});

describe('the ping and the mention when the stored Telegram id differs from people.json', () => {
  const STALE_ID = 9999;
  const AMINA_EMAIL = 'amina.karimova@example.org';

  async function staleAmina(): Promise<void> {
    const person = (await h.store.findPersonByEmail(AMINA_EMAIL))!;
    await h.store.relinkTelegram(person.id, TG.amina.id, STALE_ID);
  }

  it('sends no private ping after a group reminder and mentions by username, not by the stale id', async () => {
    await staleAmina();
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: TODAY });

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ sent: 1, pinged: 0, noPing: 1, failures: 0 });
    expect(h.tg.callsOf('sendMessage').filter((c) => (c.payload.chat_id as number) > 0)).toEqual([]);
    const group = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    const html = h.tg.message(GROUP.chatId, group.messageId!).html;
    expect(html).toContain('@AminaK');
    expect(html).not.toContain('tg://user');
    expect(html).not.toContain(String(STALE_ID));
  });

  it('sends no private ping after a new-task announcement', async () => {
    await staleAmina();
    await h.app.newTasks.run();
    assign({ id: 'n1', identifier: 'OPS-5', title: 'Fresh task' });
    h.tg.reset();

    const summary = await h.app.newTasks.run();

    expect(summary).toMatchObject({ announced: 1, pinged: 0, noPing: 1 });
    expect(h.tg.callsOf('sendMessage').filter((c) => (c.payload.chat_id as number) > 0)).toEqual([]);
  });

  it('pingPrivately returns no-telegram-id and sends nothing for a stale stored id', async () => {
    await staleAmina();
    const person = (await h.store.findPersonByEmail(AMINA_EMAIL))!;
    const entry = new PeopleDirectory(parsePeople(PEOPLE_CONFIG)).findByEmail(AMINA_EMAIL)!;
    h.tg.reset();

    const outcome = await pingPrivately({ api: h.app.bot.api, logger: h.logger, store: h.store, now: h.now.value }, person, entry, ABOUT, WHERE);

    expect(outcome).toBe('no-telegram-id');
    expect(h.tg.callsOf('sendMessage')).toEqual([]);
  });

  it('pingPrivately sends to the stored id when it equals the id in people.json', async () => {
    const person = (await h.store.findPersonByEmail(AMINA_EMAIL))!;
    const entry = new PeopleDirectory(parsePeople(PEOPLE_CONFIG)).findByEmail(AMINA_EMAIL)!;
    h.tg.reset();

    const outcome = await pingPrivately({ api: h.app.bot.api, logger: h.logger, store: h.store, now: h.now.value }, person, entry, ABOUT, WHERE);

    expect(outcome).toBe('sent');
    expect(dms()).toHaveLength(1);
    expect(h.tg.callsOf('sendMessage')[0]!.payload.chat_id).toBe(TG.amina.id);
  });
});

const ABOUT = {
  kind: 'reminder' as const,
  departmentName: 'Operations',
  issue: snapshotOf(makeIssue({ id: 'x1', identifier: 'OPS-9', title: 'Direct ping' })),
};
const WHERE = { chatId: GROUP.chatId, topicId: GROUP.opsTopic, messageId: 57 };

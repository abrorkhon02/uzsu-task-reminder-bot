import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  DEPARTMENTS_CONFIG,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  press,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { plainText, privateText } from '../helpers/telegram';

// Wednesday 28 October 2026, 09:00 in Berlin (CET).
const TODAY = '2026-10-28';
const PAUSE_END = new Date('2026-11-04T08:00:00.000Z'); // 7 days on, 09:00 Berlin

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

function ops(): string[] {
  return h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
}

async function say(who: (typeof TG)[keyof typeof TG], text: string): Promise<string> {
  h.tg.reset();
  await h.send(privateText(who, text));
  return h.tg.lastTextTo(who.id);
}

async function pausedUntil(): Promise<Date | null> {
  return (await h.store.findPersonByEmail('amina.karimova@example.org'))?.pausedUntil ?? null;
}

describe('/pause', () => {
  it('pauses for seven days, links the person on use, confirms with the end date and announces in the topic', async () => {
    const reply = await say(TG.amina, '/pause');

    expect(reply).toBe(
      'Reminders are paused until Wed 4 Nov, 09:00 Berlin time. No reminders and no new-task messages until then. /resume ends the pause early.',
    );
    expect(await pausedUntil()).toEqual(PAUSE_END);
    expect((await h.store.findPersonByTelegramId(TG.amina.id))?.email).toBe('amina.karimova@example.org');
    expect(ops()).toEqual(['⏸ Amina paused reminders until Wed 4 Nov.']);
    const post = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(post.payload.disable_notification).toBe(true);
    expect(h.tg.message(GROUP.chatId, post.messageId!).html).toContain(`<a href="tg://user?id=${TG.amina.id}">Amina</a>`);
  });

  it('takes a length of 1 to 14 days, with or without the d', async () => {
    expect(await say(TG.amina, '/pause 3d')).toContain('paused until Sat 31 Oct, 09:00');
    expect(await pausedUntil()).toEqual(new Date('2026-10-31T08:00:00.000Z'));
    expect(await say(TG.amina, '/pause 14d')).toContain('paused until Wed 11 Nov');
    expect(await say(TG.amina, '/pause 1')).toContain('paused until Thu 29 Oct');
    expect(await say(TG.amina, '/pause 03D')).toContain('paused until Sat 31 Oct');
  });

  it.each(['0', '15', '99d', '-2', '1.5', '3x', 'abc', '3 days', '3d 4d'])('refuses "%s" with the usage line and changes nothing', async (arg) => {
    expect(await say(TG.amina, `/pause ${arg}`)).toBe('Use /pause for 7 days, or /pause 3d for 1 to 14 days.');
    expect(await pausedUntil()).toBeNull();
    expect(ops()).toEqual([]);
  });

  it('is refused to anyone who is not in people.json', async () => {
    expect(await say(TG.stranger, '/pause')).toBe('This bot is for UzSU Germany executives only.');
    expect(await say(TG.noUsername, '/resume')).toBe('This bot is for UzSU Germany executives only.');
    expect(h.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
  });

  it('posts nothing in the group for a person who is in no department, but still pauses', async () => {
    const financeOnly = await createHarness({
      departments: { ...DEPARTMENTS_CONFIG, departments: DEPARTMENTS_CONFIG.departments.filter((d) => d.key === 'finance') },
    });
    await financeOnly.send(privateText(TG.amina, '/pause'));
    expect(financeOnly.tg.lastTextTo(TG.amina.id)).toContain('Reminders are paused until Wed 4 Nov');
    expect(financeOnly.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId)).toEqual([]);
    expect((await financeOnly.store.findPersonByEmail('amina.karimova@example.org'))?.pausedUntil).toEqual(PAUSE_END);
  });

  it('is listed in /help and in the command menu', async () => {
    await link(h, TG.amina);
    const help = await say(TG.amina, '/help');
    expect(help).toContain('/pause');
    expect(help).toContain('/resume');
    await h.app.syncCommands();
    expect(h.tg.commands.all_private_chats!.map((c) => c.command)).toContain('pause');
    expect(h.tg.commands.all_private_chats!.map((c) => c.command)).toContain('resume');
  });
});

describe('while paused', () => {
  beforeEach(async () => {
    await say(TG.amina, '/pause');
    h.tg.reset();
  });

  it('sends no reminders and no snooze reminders, only to the paused person', async () => {
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Amina task', dueDate: TODAY });
    assign({ id: 'b1', identifier: 'OPS-2', title: 'Bek task', dueDate: TODAY }, LINEAR_IDS.bek);
    const amina = (await h.store.findPersonByEmail('amina.karimova@example.org'))!;
    await h.store.scheduleSnooze(amina.id, 'a1', TODAY);

    const summary = await h.app.reminders.run();

    expect(summary).toMatchObject({ paused: 1, sent: 1 });
    expect(ops()).toHaveLength(1);
    expect(ops()[0]).toContain('OPS-2 Bek task');
    expect(await h.store.listSnoozes(amina.id, '2099-12-31')).toEqual([]);
  });

  it('holds new-task notices and announces them after the pause, leaving boards alone', async () => {
    assign({ id: 'old', identifier: 'OPS-1', title: 'Existing' });
    h.now.value = new Date('2026-10-28T08:01:00.000Z');
    await h.app.poll();
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners' });
    assign({ id: 'new2', identifier: 'OPS-10', title: 'Print flyers' }, LINEAR_IDS.bek);
    h.tg.reset();

    const summary = await h.app.newTasks.run();

    expect(summary).toMatchObject({ paused: 1, announced: 1 });
    expect(ops()).toHaveLength(1);
    expect(ops()[0]).toContain('OPS-10 Print flyers');
    // The board lists the task all the same.
    await h.app.poll();
    const board = h.tg.callsOf('editMessageText').find((c) => String(c.payload.text).startsWith('📋 <b>OPERATIONS</b>'))!;
    expect(plainText(String(board.payload.text))).toContain('Order the banners · Amina');

    // 07:59 Berlin on the end date: still paused. 09:00: over, announced once.
    h.now.value = new Date('2026-11-04T07:59:00.000Z');
    h.tg.reset();
    await h.app.newTasks.run();
    expect(ops()).toEqual([]);
    h.now.value = PAUSE_END;
    await h.app.newTasks.run();
    await h.app.newTasks.run();
    expect(ops()).toEqual(['▶️ Amina\'s reminders are back.', expect.stringContaining('OPS-9 Order the banners')]);
    expect(await pausedUntil()).toBeNull();
  });

  it('keeps new-task notices out of the quiet hours after the pause as well', async () => {
    // A pause that ends at 23:00 would announce at once, but 22:00 to 08:00 holds the notice.
    const late = await createHarness({ reminderHour: 23 });
    late.linear.setIssue(makeIssue({ id: 'old', identifier: 'OPS-1', title: 'Existing', assigneeId: LINEAR_IDS.amina }));
    await late.app.poll();
    await late.send(privateText(TG.amina, '/pause 1'));
    late.linear.setIssue(makeIssue({ id: 'new1', identifier: 'OPS-9', title: 'Order the banners', assigneeId: LINEAR_IDS.amina }));
    late.now.value = new Date('2026-10-29T22:00:00.000Z'); // 23:00 Berlin, end of the pause
    late.tg.reset();
    await late.app.newTasks.run();
    expect(late.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual(["▶️ Amina's reminders are back."]);
    late.now.value = new Date('2026-10-30T07:00:00.000Z'); // 08:00 Berlin
    await late.app.newTasks.run();
    expect(late.tg.textsIn(GROUP.chatId, GROUP.opsTopic)[1]).toContain('OPS-9 Order the banners');
  });
});

describe('the end of a pause', () => {
  beforeEach(async () => {
    await say(TG.amina, '/pause');
    h.tg.reset();
  });

  it('is announced once when the daily run reaches it, and reminders go on in the same run', async () => {
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Amina task', dueDate: '2026-11-04' });
    h.now.value = PAUSE_END;

    await h.app.reminders.run();
    await h.app.poll();
    await h.app.newTasks.run();

    expect(ops().filter((t) => t.includes('reminders are back'))).toEqual(["▶️ Amina's reminders are back."]);
    expect(ops().filter((t) => t.includes('OPS-1 Amina task'))).toHaveLength(1);
    const back = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(back.payload.disable_notification).toBe(true);
    expect(h.tg.message(GROUP.chatId, back.messageId!).html).toContain(`<a href="tg://user?id=${TG.amina.id}">Amina</a>`);
  });

  it('mentions by username, not by a stale stored Telegram id, when the stored id differs from people.json', async () => {
    const person = (await h.store.findPersonByEmail('amina.karimova@example.org'))!;
    await h.store.relinkTelegram(person.id, TG.amina.id, 9999);
    h.now.value = PAUSE_END;

    await h.app.reminders.run();

    const back = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    const html = h.tg.message(GROUP.chatId, back.messageId!).html;
    expect(html).toContain('@AminaK');
    expect(html).not.toContain('tg://user');
    expect(html).not.toContain('9999');
  });

  it('is announced by the new-task poll when that comes first', async () => {
    h.now.value = PAUSE_END;
    await h.app.poll();
    await h.app.reminders.run();
    expect(ops()).toEqual(["▶️ Amina's reminders are back."]);
  });

  it('does not come early: no announcement and no reminders before the end', async () => {
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Amina task', dueDate: TODAY });
    h.now.value = new Date('2026-11-04T07:59:00.000Z');
    await h.app.reminders.run();
    await h.app.poll();
    expect(ops()).toEqual([]);
    expect(await pausedUntil()).toEqual(PAUSE_END);
  });
});

describe('/resume', () => {
  it('ends the pause early, confirms in private, announces in the topic and lets reminders go on', async () => {
    await say(TG.amina, '/pause');
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Amina task', dueDate: TODAY });
    h.tg.reset();

    expect(await say(TG.amina, '/resume')).toBe('Reminders are back on.');

    expect(await pausedUntil()).toBeNull();
    expect(ops()).toEqual(["▶️ Amina's reminders are back."]);
    expect(h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!.payload.disable_notification).toBe(true);
    await h.app.reminders.run();
    expect(ops().filter((t) => t.includes('OPS-1 Amina task'))).toHaveLength(1);
  });

  it('says so when nothing is paused, and posts nothing', async () => {
    await link(h, TG.amina);
    expect(await say(TG.amina, '/resume')).toBe('Reminders are not paused.');
    expect(ops()).toEqual([]);
  });

  it('does not announce twice, and an expired pause is not announced again', async () => {
    await say(TG.amina, '/pause');
    await say(TG.amina, '/resume');
    h.tg.reset();
    await say(TG.amina, '/resume');
    h.now.value = PAUSE_END;
    await h.app.reminders.run();
    expect(ops()).toEqual([]);
  });
});

describe('what the group hears', () => {
  it('every post to the group is silent and carries the mention of the assignee', async () => {
    await link(h, TG.amina);
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Due today', dueDate: TODAY });
    await h.app.poll(); // seeds
    assign({ id: 'new1', identifier: 'OPS-9', title: 'Fresh' });
    await h.app.poll();
    await h.app.reminders.run();
    const reminder = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    await press(h, TG.amina, reminder, 'z:new1');
    await h.send(privateText(TG.amina, '/pause'));
    await h.send(privateText(TG.amina, '/resume'));
    h.now.value = new Date(h.now.value.getTime() + 24 * 60 * 60 * 1000);
    await h.app.reminders.run(); // the snoozed task

    const posts = h.tg
      .callsOf('sendMessage')
      .filter((c) => c.payload.chat_id === GROUP.chatId && !String(c.payload.text).startsWith('📋'));
    expect(posts.length).toBeGreaterThanOrEqual(5);
    for (const post of posts) {
      expect(post.payload.disable_notification).toBe(true);
      expect(String(post.payload.text)).toContain(`<a href="tg://user?id=${TG.amina.id}">Amina</a>`);
    }
  });

  it('mentions an unlinked person by username, silently', async () => {
    assign({ id: 'a1', identifier: 'OPS-1', title: 'Due today', dueDate: TODAY });
    await h.app.reminders.run();
    const post = h.tg.messagesIn(GROUP.chatId, GROUP.opsTopic)[0]!;
    expect(post.payload.disable_notification).toBe(true);
    expect(String(post.payload.text)).toContain('@AminaK');
  });
});

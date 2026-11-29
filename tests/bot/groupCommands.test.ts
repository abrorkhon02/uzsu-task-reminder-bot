import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANSWER_LIFETIME_MS, LIST_LIFETIME_MS } from '../../src/bot/groupCommands';
import { NOTICE_LIFETIME_MS } from '../../src/services/pauses';
import {
  createHarness,
  GROUP,
  LINEAR_IDS,
  makeIssue,
  STATES,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { groupText, plainText, privateText } from '../helpers/telegram';

// Wednesday 28 October 2026, 09:00 in Berlin.
const BOT = 'reminder_test_bot';

let h: Harness;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  h = await createHarness();
  h.tg.reset();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

async function say(who: (typeof TG)[keyof typeof TG], text: string, topic?: number): Promise<{ commandId: number }> {
  const update = groupText(who, GROUP.chatId, text, topic);
  await h.send(update);
  return { commandId: update.message!.message_id };
}

/** Messages the bot sent to the group, boards and lasting lines included. */
function sent() {
  return h.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId);
}

function deleted(): number[] {
  return h.tg.callsOf('deleteMessage').map((c) => c.payload.message_id as number);
}

async function pausedUntil(email: string): Promise<Date | null> {
  return (await h.store.findPersonByEmail(email))?.pausedUntil ?? null;
}

describe('/pause in the group', () => {
  it('from another topic: the line in the sender\'s department and a confirmation in the topic of the command, both removed after 20 seconds', async () => {
    const { commandId } = await say(TG.amina, '/pause', GROUP.financeTopic);

    expect(await pausedUntil('amina.karimova@example.org')).toEqual(new Date('2026-11-04T08:00:00.000Z'));
    expect(await pausedUntil('bekzod@example.org')).toBeNull();
    expect(deleted()).toEqual([commandId]);

    const [line, answer] = sent();
    // The lasting line goes to the sender's department (Operations), though the command came from Finance.
    expect(plainText(String(line!.payload.text))).toBe('⏸ Amina paused reminders until Wed 4 Nov.');
    expect(line!.payload.message_thread_id).toBe(GROUP.opsTopic);
    expect(line!.payload.disable_notification).toBe(true);
    expect(h.tg.message(GROUP.chatId, line!.messageId!).html).toContain(`tg://user?id=${TG.amina.id}`);
    // The answer: the end date, silent, in the topic of the command.
    expect(String(answer!.payload.text)).toContain('Reminders are paused until Wed 4 Nov, 09:00 Berlin time');
    expect(answer!.payload.message_thread_id).toBe(GROUP.financeTopic);
    expect(answer!.payload.disable_notification).toBe(true);

    expect(ANSWER_LIFETIME_MS).toBe(20 * 1000);
    expect(NOTICE_LIFETIME_MS).toBe(20 * 1000);
    await vi.advanceTimersByTimeAsync(20 * 1000 - 1);
    expect(deleted()).toEqual([commandId]);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted().sort()).toEqual([commandId, line!.messageId, answer!.messageId].sort());
  });

  it('in the topic of the sender\'s department: only the line, no second message saying the same', async () => {
    const { commandId } = await say(TG.amina, '/pause 3d', GROUP.opsTopic);

    expect(sent().map((c) => plainText(String(c.payload.text)))).toEqual(['⏸ Amina paused reminders until Sat 31 Oct.']);
    expect(await pausedUntil('amina.karimova@example.org')).toEqual(new Date('2026-10-31T08:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toEqual([commandId, sent()[0]!.messageId]);
  });

  it('for a sender in no department: no line, so the confirmation stays for 20 seconds', async () => {
    const financeOnly = await createHarness({
      departments: { chatId: GROUP.chatId, departments: [{ key: 'finance', name: 'Finance', emoji: 'x', topicId: GROUP.financeTopic, members: ['dilnoza@example.org'] }] },
    });
    await financeOnly.send(groupText(TG.amina, GROUP.chatId, '/pause', GROUP.financeTopic));
    const posts = financeOnly.tg.callsOf('sendMessage').filter((c) => c.payload.chat_id === GROUP.chatId);
    expect(posts.map((c) => String(c.payload.text).slice(0, 26))).toEqual(['Reminders are paused until']);
  });

  it('answers in General without a thread, and takes a length with the bot suffix', async () => {
    await say(TG.amina, `/pause@${BOT} 3d`);
    const [line, answer] = sent();
    expect(await pausedUntil('amina.karimova@example.org')).toEqual(new Date('2026-10-31T08:00:00.000Z'));
    expect(String(line!.payload.text)).toContain('until Sat 31 Oct');
    expect(answer!.payload.message_thread_id).toBeUndefined();
    expect(answer!.payload.disable_notification).toBe(true);
  });

  it('answers a bad length with the usage line, removed after 20 seconds, and changes nothing', async () => {
    const { commandId } = await say(TG.amina, '/pause 15', GROUP.opsTopic);
    expect(sent().map((c) => c.payload.text)).toEqual(['Use /pause for 7 days, or /pause 3d for 1 to 14 days.']);
    expect(await pausedUntil('amina.karimova@example.org')).toBeNull();
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toEqual([commandId, sent()[0]!.messageId]);
  });

  it('is ignored when addressed to another bot', async () => {
    await say(TG.amina, '/pause@some_other_bot 3d', GROUP.opsTopic);
    expect(h.tg.calls).toEqual([]);
    expect(await pausedUntil('amina.karimova@example.org')).toBeNull();
  });

  it('links an executive who never pressed /start, by username', async () => {
    expect(await h.store.findPersonByTelegramId(TG.amina.id)).toBeNull();
    await say(TG.amina, '/pause', GROUP.opsTopic);
    expect((await h.store.findPersonByTelegramId(TG.amina.id))?.email).toBe('amina.karimova@example.org');
  });
});

describe('/resume in the group', () => {
  it('ends only the sender\'s pause; from another topic the line and a confirmation, both removed after 20 seconds', async () => {
    await say(TG.amina, '/pause', GROUP.opsTopic);
    await say(TG.bek, '/pause', GROUP.opsTopic);
    h.tg.reset();

    const { commandId } = await say(TG.amina, '/resume', GROUP.financeTopic);

    expect(await pausedUntil('amina.karimova@example.org')).toBeNull();
    expect(await pausedUntil('bekzod@example.org')).not.toBeNull();
    const [line, answer] = sent();
    expect(plainText(String(line!.payload.text))).toBe("▶️ Amina's reminders are back.");
    expect(line!.payload.message_thread_id).toBe(GROUP.opsTopic);
    expect(line!.payload.disable_notification).toBe(true);
    expect(answer!.payload).toMatchObject({ text: 'Reminders are back on.', message_thread_id: GROUP.financeTopic, disable_notification: true });
    expect(deleted()).toEqual([commandId]);
    h.tg.reset();
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toContain(answer!.messageId);
    expect(deleted()).toContain(line!.messageId);
  });

  it('in the topic of the sender\'s department: only the line', async () => {
    await say(TG.amina, '/pause', GROUP.opsTopic);
    h.tg.reset();
    await say(TG.amina, '/resume', GROUP.opsTopic);
    expect(sent().map((c) => plainText(String(c.payload.text)))).toEqual(["▶️ Amina's reminders are back."]);
  });

  it('says so when nothing is paused, without a line in the topic', async () => {
    const { commandId } = await say(TG.amina, '/resume', GROUP.opsTopic);
    expect(sent().map((c) => c.payload.text)).toEqual(['Reminders are not paused.']);
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toEqual([commandId, sent()[0]!.messageId]);
  });
});

describe('/tasks in the group', () => {
  it('lists the sender\'s own open tasks, silently, in the topic of the command, and removes the list after a minute', async () => {
    h.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-1', title: 'Amina task', dueDate: '2026-10-31', assigneeId: LINEAR_IDS.amina }));
    h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', title: 'Bek task', assigneeId: LINEAR_IDS.bek }));
    h.linear.setIssue(makeIssue({ id: 'a2', identifier: 'OPS-3', title: 'Finished', assigneeId: LINEAR_IDS.amina, state: STATES.done }));

    const { commandId } = await say(TG.amina, '/tasks', GROUP.financeTopic);

    const [list] = sent();
    const text = plainText(String(list!.payload.text));
    expect(text).toContain('Your open tasks');
    expect(text).toContain('OPS-1 Amina task');
    expect(text).not.toContain('Bek task');
    expect(text).not.toContain('Finished');
    expect(list!.payload).toMatchObject({ message_thread_id: GROUP.financeTopic, disable_notification: true });
    expect(deleted()).toEqual([commandId]);
    await vi.advanceTimersByTimeAsync(LIST_LIFETIME_MS - 1);
    expect(deleted()).toEqual([commandId]);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted()).toEqual([commandId, list!.messageId]);
  });

  it('says so when there is nothing open', async () => {
    await say(TG.bek, '/tasks', GROUP.opsTopic);
    expect(sent().map((c) => c.payload.text)).toEqual(['You have no open tasks in Linear.']);
  });
});

describe('/help in the group', () => {
  it('lists the five commands, silently, and removes itself after a minute', async () => {
    const { commandId } = await say(TG.dilnoza, '/help', GROUP.financeTopic);
    const [help] = sent();
    const text = plainText(String(help!.payload.text));
    for (const command of ['/pause', '/resume', '/tasks', '/board', '/help']) expect(text).toContain(command);
    expect(help!.payload).toMatchObject({ message_thread_id: GROUP.financeTopic, disable_notification: true });
    await vi.advanceTimersByTimeAsync(LIST_LIFETIME_MS);
    expect(deleted()).toEqual([commandId, help!.messageId]);
  });
});

describe('the lines of a pause', () => {
  it('sent from a private chat are removed after 20 seconds too, while the private confirmation stays', async () => {
    await h.send(privateText(TG.amina, '/pause'));
    const line = sent()[0]!;
    expect(String(line.payload.text)).toContain('paused reminders until Wed 4 Nov');
    await vi.advanceTimersByTimeAsync(20 * 1000 - 1);
    expect(deleted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted()).toEqual([line.messageId]);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Reminders are paused until Wed 4 Nov');

    h.tg.reset();
    await h.send(privateText(TG.amina, '/resume'));
    const back = sent()[0]!;
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toEqual([back.messageId]);
  });

  it('at the end of a pause are removed after 20 seconds', async () => {
    await h.send(privateText(TG.amina, '/pause 1'));
    await vi.advanceTimersByTimeAsync(20 * 1000);
    h.tg.reset();
    h.now.value = new Date('2026-10-29T08:00:00.000Z');
    await h.app.reminders.run();
    const back = sent()[0]!;
    expect(plainText(String(back.payload.text))).toBe("▶️ Amina's reminders are back.");
    await vi.advanceTimersByTimeAsync(20 * 1000);
    expect(deleted()).toEqual([back.messageId]);
  });
});

describe('/board in the group', () => {
  it('outside a department topic: a hint that is removed after 20 seconds', async () => {
    const { commandId } = await say(TG.amina, '/board', 4711);
    const [hint] = sent();
    expect(hint!.payload).toMatchObject({ text: 'Use /board in a department topic.', message_thread_id: 4711, disable_notification: true });
    await vi.advanceTimersByTimeAsync(20 * 1000 - 1);
    expect(deleted()).toEqual([commandId]);
    await vi.advanceTimersByTimeAsync(1);
    expect(deleted()).toEqual([commandId, hint!.messageId]);
  });

  it('still refreshes the board of its topic and removes the command, with no answer', async () => {
    h.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-1', title: 'Book the hall', assigneeId: LINEAR_IDS.amina, state: STATES.todo }));
    await h.app.poll();
    h.linear.setIssue(makeIssue({ id: 'a1', identifier: 'OPS-1', title: 'Book the hall', assigneeId: LINEAR_IDS.amina, state: STATES.progress }));
    h.tg.reset();
    const { commandId } = await say(TG.amina, `/board@${BOT}`, GROUP.opsTopic);
    expect(h.tg.callsOf('editMessageText')).toHaveLength(1);
    expect(sent()).toEqual([]);
    expect(deleted()).toEqual([commandId]);
  });
});

describe('from anyone who is not in people.json', () => {
  it.each(['/pause', '/pause 3d', '/resume', '/tasks', '/board', '/help', `/help@${BOT}`])(
    '%s is ignored without an answer, and the command message is removed',
    async (text) => {
      const { commandId } = await say(TG.stranger, text, GROUP.opsTopic);
      expect(h.tg.calls.map((c) => c.method)).toEqual(['deleteMessage']);
      expect(deleted()).toEqual([commandId]);
      expect(h.linear.calls).toEqual([]);
      expect(await h.store.listPeople()).toEqual([]);
    },
  );

  it('does not pause anyone, and a sender without a username is a stranger too', async () => {
    await say(TG.stranger, '/pause', GROUP.opsTopic);
    await say(TG.noUsername, '/pause', GROUP.opsTopic);
    expect(sent()).toEqual([]);
    for (const email of ['amina.karimova@example.org', 'bekzod@example.org']) expect(await pausedUntil(email)).toBeNull();
  });

  it('still removes the command when the bot may not delete messages', async () => {
    h.tg.failNext('deleteMessage', 400, "Bad Request: message can't be deleted for everyone");
    await say(TG.stranger, '/help', GROUP.opsTopic);
    expect(sent()).toEqual([]);
  });
});

describe('private chat', () => {
  it('is unchanged: /pause is answered there and not deleted', async () => {
    await h.send(privateText(TG.amina, '/pause'));
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Reminders are paused until Wed 4 Nov');
    expect(h.tg.callsOf('deleteMessage')).toEqual([]);
  });
});

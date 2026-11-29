import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  GROUP,
  LINEAR_IDS,
  link,
  makeIssue,
  press,
  STATES,
  TEAMS,
  testPrisma,
  TG,
  usingPrisma,
  type Harness,
} from '../helpers/harness';
import { botMembership, groupText, privateCallback, privateText, user } from '../helpers/telegram';

const TODAY = '2026-10-28';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

function assign(spec: Parameters<typeof makeIssue>[0], to: string = LINEAR_IDS.amina): void {
  h.linear.setIssue(makeIssue({ assigneeId: to, ...spec }));
}

/**
 * Links Amina, gives her one task due today and runs the daily job; returns
 * her reminder as the Operations topic shows it.
 */
async function remindedAmina(spec: Partial<Parameters<typeof makeIssue>[0]> = {}) {
  await link(h, TG.amina);
  assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: TODAY, ...spec });
  h.tg.reset();
  await h.app.reminders.run();
  return h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
}

describe('/start', () => {
  it('links an executive whose username matches an entry, ignoring case, and greets them by name', async () => {
    await link(h, TG.amina);

    const person = await h.store.findPersonByTelegramId(TG.amina.id);
    expect(person).toMatchObject({ email: 'amina.karimova@example.org', telegramId: TG.amina.id, linearUserId: LINEAR_IDS.amina });
    expect(h.linear.callsOf('findUserByEmail')).toEqual([['Amina.Karimova@example.org']]);
    const greeting = h.tg.lastTextTo(TG.amina.id);
    expect(greeting).toContain('Hello, Amina Karimova.');
    expect(greeting).toContain('(Amina.Karimova@example.org)');
    expect(greeting).toContain('Every day at 09:00 (Berlin time)');
    expect(h.tg.textsTo(TG.amina.id)).toHaveLength(1);
  });

  it('is optional: a person the reminder run already knows is linked without another Linear lookup', async () => {
    await h.app.reminders.run(); // creates everyone in people.json, without a Telegram id
    expect((await h.store.findPersonByEmail('amina.karimova@example.org'))!.telegramId).toBeNull();
    h.linear.calls.length = 0;

    await link(h, TG.amina);

    expect(h.linear.callsOf('findUserByEmail')).toEqual([]);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Hello, Amina Karimova.');
    expect((await h.store.findPersonByTelegramId(TG.amina.id))!.linearUserId).toBe(LINEAR_IDS.amina);
    expect(await h.store.listPeople()).toHaveLength(3);
  });

  it('greets a linked executive again without another Linear lookup or a second link', async () => {
    await link(h, TG.amina);
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Welcome back, Amina Karimova.');
    expect(h.linear.callsOf('findUserByEmail')).toHaveLength(1);
    expect(await h.store.listPeople()).toHaveLength(1);
  });

  it.each([
    ['a stranger', TG.stranger],
    ['someone without a username', TG.noUsername],
  ])('gives %s one polite line and links nobody', async (_label, who) => {
    await link(h, who);
    expect(h.tg.textsTo(who.id)).toEqual(['This bot is for UzSU Germany executives only.']);
    expect(await h.store.listPeople()).toEqual([]);
    expect(h.linear.callsOf('findUserByEmail')).toEqual([]);
  });

  it('gives a stranger the same single line for anything else they type', async () => {
    await h.send(privateText(TG.stranger, '/tasks'));
    await h.send(privateText(TG.stranger, '/help'));
    await h.send(privateText(TG.stranger, 'hello'));
    expect(h.tg.textsTo(TG.stranger.id)).toEqual(Array(3).fill('This bot is for UzSU Germany executives only.'));
  });

  it('does not link when Linear has no account for the email, and says so', async () => {
    h.linear.users.length = 0;
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toBe('No Linear account was found for Amina.Karimova@example.org. Please ask IT to check your entry.');
    expect(await h.store.listPeople()).toEqual([]);
  });

  it('does not link when Linear cannot be reached, and works when /start is sent again', async () => {
    h.linear.failNext('findUserByEmail');
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Linear is not reachable right now');
    expect(await h.store.listPeople()).toEqual([]);
    await link(h, TG.amina);
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Hello, Amina Karimova.');
  });

  it('matches by Telegram id once linked: a changed username keeps working', async () => {
    await link(h, TG.amina);
    const renamed = user(TG.amina.id, 'Amina', 'amina_new_name');
    await h.send(privateText(renamed, '/start'));
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Welcome back');
  });

  it('refuses a different account that now holds the username of a linked entry', async () => {
    await link(h, TG.amina);
    const impostor = user(8123, 'Mallory', 'AMINAK');
    await h.send(privateText(impostor, '/start'));
    expect(h.tg.textsTo(impostor.id)).toEqual(['Your entry is already connected to another Telegram account. Please ask IT to reset it.']);
    expect(await h.store.listPeople()).toHaveLength(1);
    expect((await h.store.findPersonByTelegramId(TG.amina.id))?.telegramId).toBe(TG.amina.id);
  });

  it('treats a linked person whose entry was removed from the config as a stranger', async () => {
    await link(h, TG.amina);
    const trimmed = await createHarness({
      store: h.store,
      linear: h.linear,
      people: [{ name: 'Bekzod Nurov', telegramUsername: 'bekzod_n', linearEmail: 'bekzod@example.org' }],
    });
    await trimmed.send(privateText(TG.amina, '/tasks'));
    expect(trimmed.tg.textsTo(TG.amina.id)).toEqual(['This bot is for UzSU Germany executives only.']);
  });
});

describe('/help and other messages', () => {
  it('explains the buttons and commands to a member', async () => {
    await link(h, TG.amina);
    await h.send(privateText(TG.amina, '/help'));
    const text = h.tg.lastTextTo(TG.amina.id);
    expect(text).toContain('Every day at 09:00 (Berlin time)');
    expect(text).toContain('moves the task to In Review');
    expect(text).toContain('/tasks');
  });

  it('points a member who types something else to the commands', async () => {
    await link(h, TG.amina);
    await h.send(privateText(TG.amina, 'hello there'));
    expect(h.tg.lastTextTo(TG.amina.id)).toBe('Use /tasks to see your open tasks, or /help.');
  });
});

describe('the reminder message', () => {
  it('carries four buttons: Done, Got it, Tomorrow and Stop for this task, and no link button', async () => {
    const message = await remindedAmina({ url: 'https://linear.app/example/issue/OPS-1/pay-the-invoice' });
    expect(message.buttons).toEqual([
      { text: '✅ Done', data: 'd:i1' },
      { text: '👍 Got it', data: 'g:i1' },
      { text: '💤 Tomorrow', data: 'z:i1' },
      { text: '🔕 Stop for this task', data: 'm:i1' },
    ]);
    expect(message.html).toContain('<a href="https://linear.app/example/issue/OPS-1/pay-the-invoice">OPS-1 Pay the invoice</a>');
  });

  it('keeps callback data within Telegram\'s 64 bytes for a real Linear id', async () => {
    const id = '7b1c3a52-94d0-4e1a-8f6b-2d5e9a0c4b17';
    const message = await remindedAmina({ id });
    expect(message.buttons[0]!.data).toBe(`d:${id}`);
    expect(Buffer.byteLength(message.buttons[0]!.data!)).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(message.buttons[1]!.data!)).toBeLessThanOrEqual(64);
  });

  it('escapes Linear text, so a title cannot inject markup', async () => {
    const message = await remindedAmina({ title: 'Fix <b>bold</b> & "quotes" <script>', team: { id: 'team-ops', name: 'R&D <team>' } });
    expect(message.html).toContain('OPS-1 Fix &lt;b&gt;bold&lt;/b&gt; &amp; &quot;quotes&quot; &lt;script&gt;');
    expect(message.html).toContain('Team: R&amp;D &lt;team&gt;');
    expect(message.text).toContain('Fix <b>bold</b> & "quotes" <script>');
  });

  it('keeps a long title on one line and within the message limit', async () => {
    const message = await remindedAmina({ title: `${'word '.repeat(300)}\nsecond line` });
    expect(message.text.split('\n')).toHaveLength(5);
    expect(message.text.length).toBeLessThan(500);
  });
});

describe('Done', () => {
  it('moves the task to the done state of its own team, comments, edits the message and mutes the task', async () => {
    const message = await remindedAmina();

    await press(h, TG.amina, message, 'd:i1');

    expect(h.linear.writes).toEqual([
      { kind: 'state', issueId: 'i1', value: 'In Review' },
      { kind: 'comment', issueId: 'i1', value: 'Marked done from Telegram by Amina Karimova.' },
    ]);
    expect(h.linear.issues.get('i1')!.state.name).toBe('In Review');
    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('✅ Done\nOPS-1 Pay the invoice\nTeam: Operations\nMoved to In Review in Linear. No more reminders for this task.');
    expect(shown.buttons).toEqual([]);
    expect(h.tg.answers).toEqual([{ text: 'Marked as done in Linear.', alert: false }]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['i1']));
  });

  it('sends no further reminder for the task', async () => {
    const message = await remindedAmina();
    await press(h, TG.amina, message, 'd:i1');
    h.tg.reset();
    // The task moves back to In Progress in Linear with the same deadline: the mute still holds.
    assign({ id: 'i1', identifier: 'OPS-1', dueDate: TODAY });
    await h.app.reminders.run();
    h.now.value = new Date('2026-10-29T08:00:00Z');
    await h.app.reminders.run();
    expect(h.tg.textsTo(TG.amina.id)).toEqual([]);
  });

  describe('the mute after Done', () => {
    const NEXT_DAY = new Date('2026-10-29T08:00:00Z');

    /** Done is pressed on the 28th (task due that day), then the next morning's run reads the task as given. */
    async function doneThenNextMorning(back: Partial<Parameters<typeof makeIssue>[0]>): Promise<string[]> {
      const message = await remindedAmina();
      await press(h, TG.amina, message, 'd:i1');
      h.tg.reset();
      assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', ...back });
      h.now.value = NEXT_DAY;
      await h.app.reminders.run();
      return h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
    }

    async function mutedIds(): Promise<Set<string>> {
      const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
      return h.store.mutedIssueIds(person.id);
    }

    it('stores the due date the task had at the press', async () => {
      const message = await remindedAmina();
      await press(h, TG.amina, message, 'd:i1');
      const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
      expect(await h.store.listMutes(person.id)).toEqual([{ issueId: 'i1', reason: 'DONE', dueDate: TODAY }]);
    });

    it('stays muted when the task returns to open work with the same due date', async () => {
      const posts = await doneThenNextMorning({ dueDate: TODAY });
      expect(posts).toEqual([]);
      expect(await mutedIds()).toEqual(new Set(['i1']));
    });

    it('reminds again on the normal schedule when the task returns to open work with a new due date', async () => {
      const posts = await doneThenNextMorning({ dueDate: '2026-10-29' });
      expect(posts).toHaveLength(1);
      expect(posts[0]).toContain('OPS-1');
      expect(posts[0]).toContain('Due today');
      // The mute row is gone for good, so a later date change back to the old one does not restore it.
      expect(await mutedIds()).toEqual(new Set());
    });

    it('stays muted while the task is still in review, even with a new due date', async () => {
      const posts = await doneThenNextMorning({ dueDate: '2026-10-29', state: STATES.review });
      expect(posts).toEqual([]);
      expect(await mutedIds()).toEqual(new Set(['i1']));
      // Back in open work under that new date: the mute ends and the reminder follows.
      h.tg.reset();
      assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: '2026-10-30' });
      h.now.value = new Date('2026-10-30T08:00:00Z');
      await h.app.reminders.run();
      expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
      expect(await mutedIds()).toEqual(new Set());
    });

    it('ends when the task returns to open work without any due date, and sends nothing for it', async () => {
      const posts = await doneThenNextMorning({ dueDate: null });
      expect(posts).toEqual([]);
      expect(await mutedIds()).toEqual(new Set());
    });

    it('treats a Done mute stored without a date as different from any date the task has now', async () => {
      await link(h, TG.amina);
      const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
      await h.store.muteIssue(person.id, 'i1', 'DONE'); // as rows written before the date was stored
      assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: TODAY });
      h.tg.reset();
      await h.app.reminders.run();
      expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
      expect(await mutedIds()).toEqual(new Set());
    });

    it('keeps a Stop mute through any due date change', async () => {
      const message = await remindedAmina();
      await press(h, TG.amina, message, 'm:i1');
      h.tg.reset();
      assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: '2026-10-29' });
      h.now.value = NEXT_DAY;
      await h.app.reminders.run();
      expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toEqual([]);
      expect(await mutedIds()).toEqual(new Set(['i1']));
    });
  });

  it('uses the done state of the issue\'s own team, even when team ids differ', async () => {
    h.linear.teamStates.set('team-x', [STATES.progress, { id: 'x-review', name: 'in review', type: 'started' }]);
    const message = await remindedAmina({ team: { id: 'team-x', name: 'Events' } });
    await press(h, TG.amina, message, 'd:i1');
    expect(h.linear.callsOf('listTeamStates')).toEqual([['team-x']]);
    expect(h.linear.writes[0]).toEqual({ kind: 'state', issueId: 'i1', value: 'in review' });
  });

  it('refuses another member, linked or not, with a short toast, and changes nothing', async () => {
    const message = await remindedAmina();
    await link(h, TG.bek);
    h.tg.reset();

    // Bek (linked) and Dilnoza (never pressed /start) press the button under Amina's reminder.
    await press(h, TG.bek, message, 'd:i1');
    await press(h, TG.dilnoza, message, 'd:i1');

    expect(h.linear.writes).toEqual([]);
    expect(h.linear.issues.get('i1')!.state.name).toBe('In Progress');
    expect(h.tg.answers).toEqual([
      { text: 'Only Amina can do this.', alert: false },
      { text: 'Only Amina can do this.', alert: false },
    ]);
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(amina.id)).toEqual(new Set());
    // Pressing someone else's button links nobody.
    expect((await h.store.findPersonByEmail('dilnoza@example.org'))?.telegramId ?? null).toBeNull();
  });

  it('refuses when the task was reassigned to someone else after the reminder', async () => {
    const message = await remindedAmina();
    assign({ id: 'i1', identifier: 'OPS-1', dueDate: TODAY }, LINEAR_IDS.bek);
    await h.app.reminders.run(); // Bek's person row now exists
    h.tg.reset();

    await press(h, TG.amina, message, 'd:i1');

    expect(h.linear.writes).toEqual([]);
    expect(h.tg.answers[0]!.text).toBe('Only Bekzod can do this.');
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    expect(h.linear.issues.get('i1')!.state.name).toBe('In Progress');
  });

  it('refuses a stranger and an unassigned task\'s presser alike', async () => {
    const message = await remindedAmina();
    h.tg.reset();
    await press(h, TG.stranger, message, 'd:i1');
    await press(h, TG.noUsername, message, 'd:i1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Amina can do this.', 'Only Amina can do this.']);
    expect(h.linear.writes).toEqual([]);

    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', dueDate: TODAY, assigneeId: null }));
    h.tg.reset();
    await press(h, TG.amina, message, 'd:i1');
    expect(h.tg.answers.map((a) => a.text)).toEqual(['Only the assignee can do this.']);
    expect(h.linear.writes).toEqual([]);
  });

  describe('for an assignee who never pressed /start', () => {
    async function remindedBek() {
      h.linear.setIssue(makeIssue({ id: 'b1', identifier: 'OPS-2', title: 'Print flyers', dueDate: TODAY, assigneeId: LINEAR_IDS.bek }));
      h.tg.reset();
      await h.app.reminders.run();
      return h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
    }

    it('Done works when the presser\'s username matches the entry, ignoring case, and links them', async () => {
      const message = await remindedBek();
      expect(message.text.split('\n')[1]).toBe('@bekzod_n');

      await press(h, user(TG.bek.id, 'Bek', 'BekZod_N'), message, 'd:b1');

      expect(h.linear.writes).toEqual([
        { kind: 'state', issueId: 'b1', value: 'In Review' },
        { kind: 'comment', issueId: 'b1', value: 'Marked done from Telegram by Bekzod Nurov.' },
      ]);
      expect(h.tg.message(message.chatId, message.messageId).text).toContain('Moved to In Review');
      expect(h.tg.message(message.chatId, message.messageId).buttons).toEqual([]);
      expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBe(TG.bek.id);
    });

    it('Stop reminding works the same way and links them', async () => {
      const message = await remindedBek();
      await press(h, TG.bek, message, 'm:b1');
      expect(h.tg.message(message.chatId, message.messageId).text).toBe('🔕 Reminders are off for this task.\nOPS-2 Print flyers');
      const bek = (await h.store.findPersonByEmail('bekzod@example.org'))!;
      expect(bek.telegramId).toBe(TG.bek.id);
      expect(await h.store.mutedIssueIds(bek.id)).toEqual(new Set(['b1']));
    });

    it('recognises them by id afterwards, even under a new username', async () => {
      const message = await remindedBek();
      await press(h, TG.bek, message, 'm:b1');
      h.linear.setIssue(makeIssue({ id: 'b2', identifier: 'OPS-3', dueDate: TODAY, assigneeId: LINEAR_IDS.bek }));
      await h.app.reminders.run();
      const second = h.tg.latestIn(GROUP.chatId, GROUP.opsTopic);
      expect(second.html).toContain(`tg://user?id=${TG.bek.id}`);
      await press(h, user(TG.bek.id, 'Bek', 'a_new_name'), second, 'd:b2');
      expect(h.linear.writes.map((w) => w.issueId)).toEqual(['b2', 'b2']);
    });

    it('refuses a different account that merely uses another member\'s name, and a username that does not match', async () => {
      const message = await remindedBek();
      await press(h, TG.stranger, message, 'd:b1');
      await press(h, user(TG.amina.id, 'Amina', 'aminak'), message, 'd:b1');
      expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Bekzod can do this.', 'Only Bekzod can do this.']);
      expect(h.linear.writes).toEqual([]);
      expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBeNull();
    });

    it('refuses an account that is already linked to someone else, even with the right username', async () => {
      const message = await remindedBek();
      await link(h, TG.amina); // Amina's account is linked to Amina
      h.tg.reset();
      // The same Telegram account (Amina's id) now claims Bek's username.
      await press(h, user(TG.amina.id, 'Amina', 'bekzod_n'), message, 'd:b1');
      expect(h.tg.answers.map((a) => a.text)).toEqual(['Only Bekzod can do this.']);
      expect(h.linear.writes).toEqual([]);
      expect((await h.store.findPersonByEmail('bekzod@example.org'))!.telegramId).toBeNull();
    });
  });

  it('changes nothing when the team has no state with the done name', async () => {
    const message = await remindedAmina({ team: TEAMS.design });

    await press(h, TG.amina, message, 'd:i1');

    expect(h.linear.writes).toEqual([]);
    expect(h.linear.issues.get('i1')!.state.name).toBe('In Progress');
    expect(h.tg.answers).toEqual([{ text: 'The team Design has no state named In Review. Nothing was changed.', alert: true }]);
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    expect(h.tg.message(message.chatId, message.messageId).buttons).toHaveLength(4);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set());
  });

  it('changes nothing when Linear fails to move the task, and keeps the buttons', async () => {
    const message = await remindedAmina();
    h.linear.failNext('setIssueState');
    await press(h, TG.amina, message, 'd:i1');
    expect(h.linear.writes).toEqual([]);
    expect(h.tg.answers[0]!.text).toBe('Linear did not answer. Nothing was changed. Please try again later.');
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set());
  });

  it('still finishes when only the comment fails', async () => {
    const message = await remindedAmina();
    h.linear.failNext('addComment');
    await press(h, TG.amina, message, 'd:i1');
    expect(h.linear.writes).toEqual([{ kind: 'state', issueId: 'i1', value: 'In Review' }]);
    expect(h.tg.message(message.chatId, message.messageId).text).toContain('Moved to In Review');
    expect(h.logs.join('')).toContain('done_comment_failed');
  });

  it('says so when the task cannot be found', async () => {
    const message = await remindedAmina();
    h.linear.issues.delete('i1');
    await press(h, TG.amina, message, 'd:i1');
    expect(h.tg.answers[0]!.text).toBe('This task could not be found in Linear. Nothing was changed.');
    expect(h.linear.writes).toEqual([]);
  });

  it('says so when the task was deleted in Linear, which still returns it trashed', async () => {
    const message = await remindedAmina();
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.amina, trashed: true, archivedAt: '2026-10-28T08:30:00.000Z' }));
    await press(h, TG.amina, message, 'd:i1');
    expect(h.tg.answers[0]!.text).toBe('This task could not be found in Linear. Nothing was changed.');
    expect(h.linear.writes).toEqual([]);
    expect(h.tg.message(message.chatId, message.messageId).buttons).not.toEqual([]);
  });

  it('does not write twice when the button is pressed twice', async () => {
    const message = await remindedAmina();
    await Promise.all([press(h, TG.amina, message, 'd:i1'), press(h, TG.amina, message, 'd:i1')]);
    expect(h.linear.writes.filter((w) => w.kind === 'state')).toHaveLength(1);
    expect(h.linear.writes.filter((w) => w.kind === 'comment')).toHaveLength(1);
    expect(h.tg.answers.map((a) => a.text).sort()).toEqual(['Marked as done in Linear.', 'This task is already done in Linear.']);
  });

  it('only closes the message when the task is already finished in Linear', async () => {
    const message = await remindedAmina();
    assign({ id: 'i1', identifier: 'OPS-1', dueDate: TODAY, state: STATES.done });
    await press(h, TG.amina, message, 'd:i1');
    expect(h.linear.writes).toEqual([]);
    expect(h.tg.message(message.chatId, message.messageId).text).toContain('Moved to Done in Linear');
    expect(h.tg.answers[0]!.text).toBe('This task is already done in Linear.');
  });
});

describe('reassignment', () => {
  const ops = () => h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
  const mentioning = (name: string) => ops().filter((t) => t.split('\n')[1] === name);

  it('reminds the new assignee on the same due date, and sends the old assignee nothing new', async () => {
    await link(h, TG.amina);
    await link(h, TG.bek);
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: TODAY });
    h.tg.reset();
    await h.app.reminders.run();
    expect(mentioning('Amina')).toHaveLength(1);
    expect(mentioning('Bekzod')).toEqual([]);

    // The same day the task is reassigned to Bek, who is linked.
    assign({ id: 'i1', identifier: 'OPS-1', title: 'Pay the invoice', dueDate: TODAY }, LINEAR_IDS.bek);
    await h.app.reminders.run();

    expect(mentioning('Bekzod')).toHaveLength(1);
    expect(mentioning('Bekzod')[0]).toContain('HONK. Due today');
    expect(mentioning('Bekzod')[0]).toContain('OPS-1 Pay the invoice');
    expect(mentioning('Amina')).toHaveLength(1);

    // Nothing repeats for either of them.
    await h.app.reminders.run();
    expect(mentioning('Bekzod')).toHaveLength(1);
    expect(mentioning('Amina')).toHaveLength(1);
  });
});

describe('Stop reminding', () => {
  it('mutes the task for that person and edits the message down to the text, with no buttons', async () => {
    const message = await remindedAmina({ url: 'https://linear.app/example/issue/OPS-1' });

    await press(h, TG.amina, message, 'm:i1');

    const shown = h.tg.message(message.chatId, message.messageId);
    expect(shown.text).toBe('🔕 Reminders are off for this task.\nOPS-1 Pay the invoice');
    expect(shown.buttons).toEqual([]);
    expect(h.tg.answers).toEqual([{ text: 'Reminders are off for this task.', alert: false }]);
    expect(h.linear.writes).toEqual([]);
    expect(h.linear.callsOf('getIssue')).toEqual([]);
    const person = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(person.id)).toEqual(new Set(['i1']));
  });

  it('keeps later reminders for that task away, and leaves other tasks alone', async () => {
    const message = await remindedAmina({ dueDate: '2026-10-31' }); // BEFORE reminder on the 28th
    assign({ id: 'i2', identifier: 'OPS-2', dueDate: '2026-10-31' });
    await h.app.reminders.run(); // OPS-2 gets its BEFORE reminder too
    await press(h, TG.amina, message, 'm:i1');
    h.tg.reset();

    h.now.value = new Date('2026-10-31T08:00:00Z'); // the due day
    await h.app.reminders.run();

    const sent = h.tg.textsIn(GROUP.chatId, GROUP.opsTopic);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('OPS-2');
    expect(sent[0]).toContain('Due today');
  });

  it('does not mute the task for other people', async () => {
    const message = await remindedAmina();
    await link(h, TG.bek);
    await press(h, TG.amina, message, 'm:i1');
    const bek = (await h.store.findPersonByTelegramId(TG.bek.id))!;
    expect(await h.store.mutedIssueIds(bek.id)).toEqual(new Set());
  });

  it('refuses another member and a stranger with a short toast, and changes nothing', async () => {
    const message = await remindedAmina();
    await link(h, TG.bek);
    h.tg.reset();
    await press(h, TG.bek, message, 'm:i1');
    await press(h, TG.stranger, message, 'm:i1');
    await press(h, TG.dilnoza, message, 'm:i1'); // in people.json, never pressed /start
    expect(h.tg.answers).toEqual(Array(3).fill({ text: 'Only Amina can do this.', alert: false }));
    expect(h.tg.callsOf('editMessageText')).toEqual([]);
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(amina.id)).toEqual(new Set());
    const bek = (await h.store.findPersonByTelegramId(TG.bek.id))!;
    expect(await h.store.mutedIssueIds(bek.id)).toEqual(new Set());
    expect(h.tg.message(message.chatId, message.messageId).buttons).toHaveLength(4);
  });

  it('says the button is out of date when the bot has no record of the message', async () => {
    const message = await remindedAmina();
    await press(h, TG.amina, { ...message, messageId: 999_999 }, 'm:i1');
    expect(h.tg.answers.at(-1)).toEqual({ text: 'This button is out of date.', alert: false });
  });
});

describe('buttons on other messages', () => {
  it('in a group other than the department group: the bot leaves and changes nothing', async () => {
    const message = await remindedAmina();
    h.tg.reset();
    await press(h, TG.amina, { ...message, chatId: -1001000000099 }, 'd:i1');
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([-1001000000099]);
    expect(h.linear.writes).toEqual([]);
  });

  it('on a private reminder sent before reminders moved to the group still work for its owner', async () => {
    await remindedAmina();
    h.tg.reset();
    await h.send(privateCallback(TG.amina, 'm:i1', 4242));
    expect(h.tg.message(TG.amina.id, 4242).text).toBe('🔕 Reminders are off for this task.\nOPS-1 Pay the invoice');
    const amina = (await h.store.findPersonByTelegramId(TG.amina.id))!;
    expect(await h.store.mutedIssueIds(amina.id)).toEqual(new Set(['i1']));

    await h.send(privateCallback(TG.amina, 'd:i1', 4243));
    expect(h.linear.writes[0]).toEqual({ kind: 'state', issueId: 'i1', value: 'In Review' });
  });

  it('on a private message, refuse a stranger', async () => {
    await remindedAmina();
    h.tg.reset();
    await h.send(privateCallback(TG.stranger, 'm:i1', 4242));
    await h.send(privateCallback(TG.stranger, 'd:i1', 4243));
    expect(h.tg.answers.map((a) => a.text)).toEqual(['This button is out of date.', 'Only Amina can do this.']);
    expect(h.linear.writes).toEqual([]);
  });
});

describe('/tasks', () => {
  it('lists open tasks soonest deadline first, tasks without a deadline last, each linked', async () => {
    await link(h, TG.amina);
    assign({ id: 'a', identifier: 'OPS-10', title: 'No date', dueDate: null });
    assign({ id: 'b', identifier: 'OPS-3', title: 'Later', dueDate: '2026-11-20' });
    assign({ id: 'c', identifier: 'OPS-7', title: 'Overdue one', dueDate: '2026-10-20' });
    assign({ id: 'd', identifier: 'OPS-2', title: 'Soon', dueDate: '2026-10-30' });
    assign({ id: 'e', identifier: 'OPS-5', title: 'Same day, later key', dueDate: '2026-10-30' });
    assign({ id: 'f', identifier: 'OPS-1', title: 'Also no date', dueDate: null });
    assign({ id: 'g', identifier: 'OPS-11', title: 'Finished', dueDate: '2026-10-29', state: STATES.done });
    assign({ id: 'h', identifier: 'OPS-12', title: 'Canceled', dueDate: '2026-10-29', state: STATES.canceled });
    assign({ id: 'i', identifier: 'OPS-13', title: 'In review', dueDate: '2026-10-29', state: STATES.review });
    assign({ id: 'j', identifier: 'OPS-14', title: 'Someone else\'s', dueDate: '2026-10-29' }, LINEAR_IDS.bek);

    await h.send(privateText(TG.amina, '/tasks'));

    expect(h.tg.lastTextTo(TG.amina.id).split('\n')).toEqual([
      'Your open tasks',
      '• Tue 20 Oct (overdue): OPS-7 Overdue one',
      '• Fri 30 Oct: OPS-2 Soon',
      '• Fri 30 Oct: OPS-5 Same day, later key',
      '• Fri 20 Nov: OPS-3 Later',
      '• no deadline: OPS-1 Also no date',
      '• no deadline: OPS-10 No date',
    ]);
    const html = h.tg.latestShown(TG.amina.id).html;
    expect(html).toContain('<a href="https://linear.app/example/issue/OPS-2">OPS-2 Soon</a>');
  });

  it('lists at most 15 and says how many more there are', async () => {
    await link(h, TG.amina);
    for (let n = 1; n <= 18; n += 1) {
      assign({ id: `t${n}`, identifier: `OPS-${n}`, title: `Task ${n}`, dueDate: `2026-11-${String(n).padStart(2, '0')}` });
    }
    await h.send(privateText(TG.amina, '/tasks'));
    const lines = h.tg.lastTextTo(TG.amina.id).split('\n');
    expect(lines).toHaveLength(1 + 15 + 1);
    expect(lines[1]).toContain('OPS-1 ');
    expect(lines[15]).toContain('OPS-15 ');
    expect(lines[16]).toBe('and 3 more in Linear');
  });

  it('says so when there is nothing open', async () => {
    await link(h, TG.amina);
    await h.send(privateText(TG.amina, '/tasks'));
    expect(h.tg.lastTextTo(TG.amina.id)).toBe('You have no open tasks in Linear.');
  });

  it('says so when Linear cannot be reached', async () => {
    await link(h, TG.amina);
    h.linear.failNext('listAssignedOpenIssues');
    await h.send(privateText(TG.amina, '/tasks'));
    expect(h.tg.lastTextTo(TG.amina.id)).toContain('Linear is not reachable right now');
  });
});

describe('groups and channels', () => {
  const group = { id: -1001000000099, type: 'supergroup' as const };

  it('leaves a group it is added to, without a word', async () => {
    await h.send(botMembership(group, 'member', TG.amina));
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([group.id]);
    expect(h.tg.callsOf('sendMessage')).toEqual([]);
  });

  it('leaves a channel it is added to', async () => {
    const channel = { id: -1001000000055, type: 'channel' as const };
    await h.send(botMembership(channel, 'administrator', TG.amina));
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([channel.id]);
  });

  it('leaves a basic group too', async () => {
    await h.send(botMembership({ id: -4242, type: 'group' }, 'member', TG.stranger));
    expect(h.tg.callsOf('leaveChat')).toHaveLength(1);
  });

  it('leaves instead of answering a command sent in a group', async () => {
    await link(h, TG.amina);
    h.tg.reset();
    await h.send(groupText(TG.amina, group.id, '/tasks'));
    expect(h.tg.callsOf('leaveChat').map((c) => c.payload.chat_id)).toEqual([group.id]);
    expect(h.tg.callsOf('sendMessage')).toEqual([]);
    expect(h.linear.callsOf('listAssignedOpenIssues')).toEqual([]);
  });

  it('does not try to leave when it was removed or kicked', async () => {
    await h.send(botMembership(group, 'left', TG.amina));
    await h.send(botMembership(group, 'kicked', TG.amina));
    expect(h.tg.callsOf('leaveChat')).toEqual([]);
  });

  it('logs when leaving fails, by name only', async () => {
    h.tg.failNext('leaveChat', 400, 'Bad Request: chat not found');
    await h.send(botMembership(group, 'member', TG.amina));
    expect(h.logs.join('')).toContain('leave_unknown_chat_failed');
  });
});

describe('command menu', () => {
  it('is written once for every private chat and once for the department group, and not rewritten when current', async () => {
    expect(await h.app.syncCommands()).toBe(true);
    expect(h.tg.commands.all_private_chats!.map((c) => c.command)).toEqual(['tasks', 'help', 'pause', 'resume', 'start']);
    expect(h.tg.commands[`chat:${GROUP.chatId}`]!.map((c) => c.command)).toEqual(['pause', 'resume', 'tasks', 'board', 'help']);
    expect(await h.app.syncCommands()).toBe(false);
    expect(h.tg.callsOf('setMyCommands')).toHaveLength(2);
  });
});

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, GROUP, LINEAR_IDS, link, makeIssue, testPrisma, TG, usingPrisma, type Harness } from '../helpers/harness';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await link(h, TG.amina);
  h.tg.reset();
});
afterAll(async () => {
  if (usingPrisma()) await testPrisma().$disconnect();
});

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('startup', () => {
  it('goes on when the command menu cannot be synced, and still sets the descriptions', async () => {
    h.tg.failNext('getMyCommands', 500, 'Internal Server Error');

    await expect(h.app.syncProfile()).resolves.toBeUndefined();

    expect(h.logs.join('')).toContain('command_sync_failed');
    expect(h.tg.callsOf('setMyShortDescription')).toHaveLength(1);
  });

  it('goes on when the descriptions cannot be synced, and still sets the commands', async () => {
    h.tg.failNext('getMyShortDescription', 500, 'Internal Server Error');

    await expect(h.app.syncProfile()).resolves.toBeUndefined();

    expect(h.logs.join('')).toContain('description_sync_failed');
    expect(h.tg.callsOf('setMyCommands').length).toBeGreaterThan(0);
  });
});

describe('shutdown', () => {
  function gate(): { wait: Promise<void>; open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open };
  }

  it('waits for a reminder run that is in progress', async () => {
    h.linear.setIssue(makeIssue({ id: 'i1', identifier: 'OPS-1', title: 'Book the hall', dueDate: '2026-10-28', assigneeId: LINEAR_IDS.amina }));
    const { wait, open } = gate();
    const original = h.linear.listAssignedOpenIssues.bind(h.linear);
    h.linear.listAssignedOpenIssues = async (userId: string) => {
      await wait;
      return original(userId);
    };
    const run = h.app.reminders.run();
    await settle();

    let stopped = false;
    const shutdown = h.app.shutdown().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);

    open();
    await shutdown;
    expect(stopped).toBe(true);
    // The run finished before the shutdown returned: its message is out.
    expect((await run).sent).toBe(1);
    expect(h.tg.textsIn(GROUP.chatId, GROUP.opsTopic)).toHaveLength(1);
  });

  it('waits for a poll that is in progress', async () => {
    const { wait, open } = gate();
    const original = h.linear.listOpenIssues.bind(h.linear);
    h.linear.listOpenIssues = async () => {
      await wait;
      return original();
    };
    const poll = h.app.poll();
    await settle();

    let stopped = false;
    const shutdown = h.app.shutdown().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);

    open();
    await shutdown;
    await poll;
    expect(stopped).toBe(true);
    expect(h.tg.callsOf('sendMessage').some((c) => c.payload.chat_id === GROUP.chatId)).toBe(true);
  });

  it('returns at once when nothing is running', async () => {
    await expect(h.app.shutdown()).resolves.toBeUndefined();
  });

  it('still waits for the chains when stopping the bot fails', async () => {
    const { wait, open } = gate();
    h.linear.listOpenIssues = async () => {
      await wait;
      return [];
    };
    h.app.bot.stop = () => Promise.reject(new Error('stop failed'));
    void h.app.poll();
    await settle();

    let stopped = false;
    const shutdown = h.app.shutdown().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    open();
    await shutdown;
    expect(h.logs.join('')).toContain('bot_stop_failed');
  });
});

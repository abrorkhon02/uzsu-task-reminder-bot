import { Composer } from 'grammy';
import type { DepartmentsConfig, PeopleDirectory, PersonEntry } from '../config';
import * as copy from '../copy';
import { addDays, berlinDate, type Clock } from '../domain/dates';
import type { IssueSnapshot, PersonRecord } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { isOpen, isRemoved, snapshotOf } from '../services/issues';
import { HANDLED_LIFETIME_MS } from '../services/honks';
import { dismissPing } from '../services/pings';
import { PersonConflictError, type Store } from '../store/types';
import { effectiveTelegramId } from '../services/roster';
import type { BotContext } from './context';
import { DONE_PREFIX, GOT_IT_PREFIX, SNOOZE_PREFIX, STOP_PREFIX } from './keyboards';

export interface ActionOptions {
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
  doneStateName: string;
  clock: Clock;
  /** The department group, where reminders are posted. */
  departments: DepartmentsConfig | null;
}

interface Target {
  chatId: number;
  messageId: number;
  isPrivate: boolean;
}

/** The first name of a full name, or "the assignee" when there is none. */
function firstName(name: string | null | undefined): string {
  return name?.trim().split(/\s+/)[0] || 'the assignee';
}

/**
 * The buttons under a reminder or a new-task message: Done, Got it,
 * Tomorrow and Stop for this task. They sit in the department group (and still work on the
 * private reminders sent before reminders moved there). Only the person the
 * task is assigned to may use them.
 */
export function actionsComposer(options: ActionOptions): Composer<BotContext> {
  const { store, linear, people, logger, doneStateName, departments, clock } = options;
  const composer = new Composer<BotContext>();
  // Two presses of Done on one issue must not both write to Linear.
  const lock = new KeyedLock();

  /** Reminders live in the department group and in private chats; a press anywhere else is stale. */
  async function target(ctx: BotContext): Promise<Target | null> {
    const message = ctx.callbackQuery?.message;
    const isPrivate = message?.chat.type === 'private';
    if (!message || !(isPrivate || message.chat.id === departments?.chatId)) {
      await ctx.answerCallbackQuery({ text: copy.toast.stale });
      return null;
    }
    return { chatId: message.chat.id, messageId: message.message_id, isPrivate };
  }

  /**
   * Whether the presser is `owner`: by stored Telegram id, or, while the
   * owner has none (or a stored id that differs from the entry in
   * people.json), by the Telegram id of that entry, in which case the id is
   * stored (the person is linked). Anyone else is refused with a short toast
   * and nothing changes.
   */
  async function allowOwner(ctx: BotContext, owner: PersonRecord | null, fallbackName?: string | null): Promise<boolean> {
    const entry: PersonEntry | undefined = owner ? people.findByEmail(owner.email) : undefined;
    if (owner && entry && ctx.from) {
      const stored = effectiveTelegramId(owner, entry);
      if (stored === ctx.from.id) return true;
      if (stored === null && entry.telegramId === ctx.from.id) {
        try {
          await store.relinkTelegram(owner.id, owner.telegramId, ctx.from.id);
          logger.info({ event: 'person_linked' }, 'person linked');
          return true;
        } catch (error) {
          if (!(error instanceof PersonConflictError)) throw error;
        }
      }
    }
    await ctx.answerCallbackQuery({ text: copy.toast.only(firstName(entry?.name ?? fallbackName)) });
    return false;
  }

  /** The private ping that belongs to a group message goes when its person has handled the message. */
  async function dismiss(ctx: BotContext, where: Target): Promise<void> {
    if (where.isPrivate) return;
    // The message itself is removed 24 hours from now (see HonkService).
    await store
      .markHonkHandled(where.chatId, where.messageId, new Date(clock().getTime() + HANDLED_LIFETIME_MS))
      .catch((error: unknown) => logError(logger, error, 'honk_handled_failed'));
    await dismissPing({ api: ctx.api, logger, store }, where.chatId, where.messageId);
  }

  async function edit(ctx: BotContext, where: Target, text: string): Promise<void> {
    try {
      // Without reply_markup Telegram removes the inline keyboard.
      await ctx.api.editMessageText(where.chatId, where.messageId, text, {});
    } catch (error) {
      logError(logger, error, 'reminder_edit_failed');
    }
  }

  composer.callbackQuery(new RegExp(`^${DONE_PREFIX}`), async (ctx) => {
    const where = await target(ctx);
    if (!where) return;
    const issueId = ctx.callbackQuery.data.slice(DONE_PREFIX.length);
    await lock.run(issueId, () => markDone(ctx, where, issueId));
  });

  async function markDone(ctx: BotContext, where: Target, issueId: string): Promise<void> {
    let issue: LinearIssue | null;
    try {
      issue = await linear.getIssue(issueId);
    } catch (error) {
      logError(logger, error, 'done_fetch_failed');
      await ctx.answerCallbackQuery({ text: copy.toast.linearFailed });
      return;
    }
    if (!issue || isRemoved(issue)) {
      await ctx.answerCallbackQuery({ text: copy.toast.issueGone });
      return;
    }
    const owner = issue.assigneeId ? await store.findPersonByLinearUserId(issue.assigneeId) : null;
    if (!(await allowOwner(ctx, owner, issue.assigneeName))) return;
    if (!owner) return;

    let stateName = issue.state.name;
    const alreadyDone = !isOpen(issue, doneStateName);
    if (!alreadyDone) {
      let target;
      try {
        const states = await linear.listTeamStates(issue.team.id);
        target = states.find((s) => s.name.trim().toLowerCase() === doneStateName.trim().toLowerCase());
      } catch (error) {
        logError(logger, error, 'done_states_failed');
        await ctx.answerCallbackQuery({ text: copy.toast.linearFailed });
        return;
      }
      if (!target) {
        await ctx.answerCallbackQuery({ text: copy.toast.noDoneState(issue.team.name, doneStateName), show_alert: true });
        return;
      }
      try {
        await linear.setIssueState(issue.id, target.id);
      } catch (error) {
        logError(logger, error, 'done_update_failed');
        await ctx.answerCallbackQuery({ text: copy.toast.linearFailed });
        return;
      }
      stateName = target.name;
      try {
        await linear.addComment(issue.id, copy.doneComment(people.findByEmail(owner.email)?.name ?? owner.email));
      } catch (error) {
        // The task has moved; the missing comment is logged, not undone.
        logError(logger, error, 'done_comment_failed');
      }
    }

    await store.muteIssue(owner.id, issue.id, 'DONE', issue.dueDate).catch((error: unknown) => {
      logError(logger, error, 'done_mute_failed');
    });
    await edit(ctx, where, copy.doneText(snapshotOf(issue), stateName));
    await dismiss(ctx, where);
    await ctx.answerCallbackQuery({ text: alreadyDone ? copy.toast.alreadyDone : copy.toast.done });
  }

  /**
   * What the Got it, Tomorrow and Stop buttons need: the person the message
   * belongs to (in a private chat its owner, in the group the person it
   * mentions), refused to anyone else, and the snapshot the message was
   * built from. Answers the press itself when it cannot go on.
   */
  async function ownedMessage(
    ctx: BotContext,
    where: Target,
    issueId: string,
  ): Promise<{ owner: PersonRecord; snapshot: IssueSnapshot; name: string } | null> {
    const owner = where.isPrivate
      ? await store.findPersonByTelegramId(where.chatId)
      : await store.findMessageOwner(where.chatId, where.messageId);
    if (!owner) {
      await ctx.answerCallbackQuery({ text: copy.toast.stale });
      return null;
    }
    if (!(await allowOwner(ctx, owner))) return null;
    const snapshot = await store.findSnapshot(owner.id, issueId);
    if (!snapshot) {
      await ctx.answerCallbackQuery({ text: copy.toast.stale });
      return null;
    }
    return { owner, snapshot, name: firstName(people.findByEmail(owner.email)?.name) };
  }

  composer.callbackQuery(new RegExp(`^${STOP_PREFIX}`), async (ctx) => {
    const where = await target(ctx);
    if (!where) return;
    const issueId = ctx.callbackQuery.data.slice(STOP_PREFIX.length);
    const found = await ownedMessage(ctx, where, issueId);
    if (!found) return;
    await store.muteIssue(found.owner.id, issueId, 'STOPPED');
    await edit(ctx, where, copy.stoppedText(found.snapshot));
    await dismiss(ctx, where);
    await ctx.answerCallbackQuery({ text: copy.toast.stopped });
  });

  // Got it: the group is told, nothing else changes; the next reminders still come.
  composer.callbackQuery(new RegExp(`^${GOT_IT_PREFIX}`), async (ctx) => {
    const where = await target(ctx);
    if (!where) return;
    const issueId = ctx.callbackQuery.data.slice(GOT_IT_PREFIX.length);
    const found = await ownedMessage(ctx, where, issueId);
    if (!found) return;
    // The due date comes from Linear when it answers; without it the line is shorter.
    let dueDate: string | null | undefined;
    try {
      const issue = await linear.getIssue(issueId);
      dueDate = issue ? issue.dueDate : undefined;
    } catch (error) {
      logError(logger, error, 'got_it_fetch_failed');
    }
    await edit(ctx, where, copy.ackText(found.name, found.snapshot, dueDate));
    await dismiss(ctx, where);
    await ctx.answerCallbackQuery({ text: copy.toast.acknowledged });
  });

  // Tomorrow: a one-off reminder at the next reminder hour (see ReminderService).
  composer.callbackQuery(new RegExp(`^${SNOOZE_PREFIX}`), async (ctx) => {
    const where = await target(ctx);
    if (!where) return;
    const issueId = ctx.callbackQuery.data.slice(SNOOZE_PREFIX.length);
    const found = await ownedMessage(ctx, where, issueId);
    if (!found) return;
    await store.scheduleSnooze(found.owner.id, issueId, addDays(berlinDate(clock()), 1));
    await edit(ctx, where, copy.snoozedText(found.name, found.snapshot));
    await dismiss(ctx, where);
    await ctx.answerCallbackQuery({ text: copy.toast.snoozed });
  });

  return composer;
}

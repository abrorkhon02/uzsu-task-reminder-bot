import { Composer } from 'grammy';
import type { PeopleDirectory } from '../config';
import * as copy from '../copy';
import type { IssueSnapshot } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import type { LinearClient, LinearIssue } from '../linear/types';
import { logError, type Logger } from '../logger';
import { isOpen, snapshotOf } from '../services/issues';
import type { Store } from '../store/types';
import { identify, type BotContext, type Member } from './context';
import { DONE_PREFIX, openKeyboard, STOP_PREFIX } from './keyboards';

export interface ActionOptions {
  store: Store;
  linear: LinearClient;
  people: PeopleDirectory;
  logger: Logger;
  doneStateName: string;
}

/** The buttons under a reminder: Done and Stop reminding. */
export function actionsComposer(options: ActionOptions): Composer<BotContext> {
  const { store, linear, people, logger, doneStateName } = options;
  const composer = new Composer<BotContext>();
  // Two presses of Done on one issue must not both write to Linear.
  const lock = new KeyedLock();

  /** Reminders live in private chats only; a press anywhere else, or on a message the bot cannot edit, is stale. */
  async function authorise(ctx: BotContext): Promise<{ member: Member; chatId: number; messageId: number } | null> {
    const message = ctx.callbackQuery?.message;
    if (!message || message.chat.type !== 'private') {
      await ctx.answerCallbackQuery({ text: copy.toast.stale });
      return null;
    }
    const member = await identify(ctx, store, people);
    if (!member) {
      await ctx.answerCallbackQuery({ text: copy.toast.notForYou, show_alert: true });
      return null;
    }
    return { member, chatId: message.chat.id, messageId: message.message_id };
  }

  async function edit(
    ctx: BotContext,
    target: { chatId: number; messageId: number },
    text: string,
    keyboard: ReturnType<typeof openKeyboard>,
  ): Promise<void> {
    try {
      // Without reply_markup Telegram removes the inline keyboard.
      await ctx.api.editMessageText(target.chatId, target.messageId, text, keyboard ? { reply_markup: keyboard } : {});
    } catch (error) {
      logError(logger, error, 'reminder_edit_failed');
    }
  }

  composer.callbackQuery(new RegExp(`^${DONE_PREFIX}`), async (ctx) => {
    const auth = await authorise(ctx);
    if (!auth) return;
    const issueId = ctx.callbackQuery.data.slice(DONE_PREFIX.length);
    await lock.run(issueId, () => markDone(ctx, auth, issueId));
  });

  async function markDone(
    ctx: BotContext,
    auth: { member: Member; chatId: number; messageId: number },
    issueId: string,
  ): Promise<void> {
    const { member } = auth;
    let issue: LinearIssue | null;
    try {
      issue = await linear.getIssue(issueId);
    } catch (error) {
      logError(logger, error, 'done_fetch_failed');
      await ctx.answerCallbackQuery({ text: copy.toast.linearFailed });
      return;
    }
    if (!issue) {
      await ctx.answerCallbackQuery({ text: copy.toast.issueGone });
      return;
    }
    if (issue.assigneeId !== member.person.linearUserId) {
      await ctx.answerCallbackQuery({ text: copy.toast.notAssignee, show_alert: true });
      return;
    }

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
        await linear.addComment(issue.id, copy.doneComment(member.entry.name));
      } catch (error) {
        // The task has moved; the missing comment is logged, not undone.
        logError(logger, error, 'done_comment_failed');
      }
    }

    await store.muteIssue(member.person.id, issue.id, 'DONE').catch((error: unknown) => {
      logError(logger, error, 'done_mute_failed');
    });
    await edit(ctx, auth, copy.doneText(snapshotOf(issue), stateName), undefined);
    await ctx.answerCallbackQuery({ text: alreadyDone ? copy.toast.alreadyDone : copy.toast.done });
  }

  composer.callbackQuery(new RegExp(`^${STOP_PREFIX}`), async (ctx) => {
    const auth = await authorise(ctx);
    if (!auth) return;
    const issueId = ctx.callbackQuery.data.slice(STOP_PREFIX.length);
    await store.muteIssue(auth.member.person.id, issueId, 'STOPPED');
    const reminder = await store.findLatestReminder(auth.member.person.id, issueId);
    if (reminder) {
      const snapshot: Pick<IssueSnapshot, 'identifier' | 'title' | 'url'> = reminder;
      await edit(ctx, auth, copy.stoppedText(snapshot), openKeyboard(reminder.url));
    }
    await ctx.answerCallbackQuery({ text: copy.toast.stopped });
  });

  return composer;
}

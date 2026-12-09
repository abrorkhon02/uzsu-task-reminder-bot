# UzSU Task Reminder Bot

Telegram bot that reminds UzSU Germany executives about their Linear task deadlines. It posts in the department topics of one Telegram group: each Linear task that is about to be due, and each newly assigned task, appears in the topic of the assignee's department with a mention of the assignee. Nobody needs to press `/start`.

## What it does

- **Who.** Only the executives listed in `config/people.json`. The bot resolves each entry's Linear user by email and keeps a row per person (created on first use, without a Telegram id). A person is identified by Telegram id once linked, and until then by the entry's `telegramId` in `config/people.json`; the first `/start`, command or button press from that account stores the id, so a later username change keeps working. A username alone never links an account: an entry without `telegramId` stays unlinked and its person is treated as a stranger until the operator adds the id or sets the link in the database (`docs/DEPLOY.md`). `/start` in a private chat links the account too, but is optional. The bot leaves any group or channel it is added to, except the one department group named in `config/departments.json`.
- **Where.** Reminders and new-task messages go to the topic of the department whose `members` include the assignee's Linear email (`config/departments.json`), never to a private chat. An assignee who is not in `config/people.json`, or whose email is in no department, gets nothing (only a count is logged).
- **Mention.** Each message has the assignee on a line of its own: a `tg://user?id=` text mention with the person's name once their Telegram id is known (it keeps notifying after a username change), otherwise `@username` from `config/people.json`. Messages are sent silently (`disable_notification`): the group is not pinged, and the mention still lands in the assignee's mentions. Because a silent message notifies nobody, each group post about one person (daily and snoozed reminders, new-task notices) is followed by a private message to that person, with sound: "🪿 Honk. You have a reminder in <Department>: <task>" (or "a new task"), with one button, `Open in group`, that opens the group message (`https://t.me/c/<chat id without -100>/<topic>/<message>`). The actions stay in the group. A person who never pressed `/start` has no Telegram id and gets no ping (only a count is logged); a ping that fails, for example with 403 when the bot is blocked, is logged and not retried, and never affects the group post or its dedup. The ping deletes itself: right away when the assignee handles the group message (`Done`, `Got it`, `Tomorrow` or `Stop for this task`), otherwise at the end of its Berlin day (the first poll after midnight; the five-minute poll and the startup poll both run the cleanup, and the record of each ping is stored, so a restart loses nothing). Telegram lets a bot delete its private messages only within 48 hours; an older ping is only dropped from the table. A failed delete is logged and the record removed. Pause and resume posts and board edits get no ping.
- **Daily run.** Every day at 09:00 Europe/Berlin (daylight saving included; the hour is `REMINDER_HOUR`), the bot reads each person's open Linear tasks and posts one message per task when today (Berlin date) is:
  - 3 days before the due date: "Due in 3 days",
  - the due date: "Due today",
  - 1 day after the due date: "Was this one finished?" with a hint to move the deadline in Linear.
- **Which tasks.** Assigned to the person, with a due date, and neither completed, canceled, nor in the state named by `DONE_STATE_NAME` (default `In Review`).
- **No repeats.** A reminder is identified by (person, Linear issue, kind, due date) and recorded before it is sent. Restarts, repeated runs and retries cannot send it twice. When a due date changes, the new date produces its own reminders.
- **Catch-up.** At startup, if the reminder hour of today has passed and today's run has not completed, the run starts at once. Days missed while the bot was down are not made up. A run with failures (Linear unreachable, Telegram errors) is repeated no sooner than every 10 minutes; reminders already sent are skipped.

- **New tasks.** Every 5 minutes the bot checks every person's Linear tasks. A task newly assigned to a person is posted in their department topic with the mention and the same four buttons as a reminder (see below). Nothing is sent between 22:00 and 08:00 Berlin time; such tasks wait for the first poll after 08:00.
- **Department boards.** When `config/departments.json` exists, the bot keeps one pinned board per department in that department's topic of a Telegram group (see below).

## Buttons under each reminder

Four buttons in two rows, `Done` `Got it` / `Tomorrow` `Stop for this task`. The task title in the text is the link to Linear. The group is shared, so every button works for the assignee only. The bot identifies the person who pressed by stored Telegram id or, while none is stored, by matching their Telegram id to the `telegramId` of the assignee's entry in `config/people.json`; that first match stores the id. Anyone else gets the short notice "Only <first name> can do this." and nothing changes, in Telegram or in Linear.

| Button | Effect |
|---|---|
| `Done` | Re-reads the task from Linear. Refused unless the person who pressed it is the person whose Linear user is still the assignee. Moves the task to the state named `DONE_STATE_NAME` in the task's own team (if the team has no such state, nothing is changed and an error is shown), adds the Linear comment "Marked done from Telegram by <name>.", shows the message as done without buttons, and mutes the task together with its due date at that moment. The mute holds while the task is in `DONE_STATE_NAME` or closed. It ends, and reminders follow the normal schedule again, only when the task is back in open work (not in `DONE_STATE_NAME`, not completed or canceled) with a due date different from the stored one; a task that gains or loses its date counts as different. The same date, or a new date while the task is still in review, keeps the mute. The check runs in the daily reminder run, and an ended mute is deleted. |
| `Got it` | Acknowledgement only. The message becomes one line without buttons: "👍 <Name> saw it: <title> · <due date>". Nothing changes in Linear and the next scheduled reminders still come. |
| `Tomorrow` | Snooze. The message becomes "💤 <Name> snoozed <title> until tomorrow" and a one-off reminder is stored for that task and person on the next Berlin day. The daily run at the reminder hour sends it as "Snoozed from yesterday:" with the usual body, once. When the task has its regular BEFORE, DUE or OVERDUE reminder that day, only that one is sent. When the task is in review, closed, muted (a Done mute that has ended does not count) or reassigned by then, or the person is paused, nothing is sent. |
| `Stop for this task` | Stops reminders for that task for that person (mutes stay per person and task). The mute is permanent: a changed due date or state does not end it. Nothing changes in Linear. The message becomes two lines (reminders are off, the task link) without buttons. |

## New-task messages

- A task counts as new for a person when the bot has not seen it assigned to that person before. A reassignment to a person is new for them; a task that leaves a person (reassigned or closed) is forgotten, so it is new again if it returns.
- A poll that returns no tasks for a person who has been seeded forgets nothing, so tasks that reappear are not announced again.
- A person's first poll only records their current tasks, whether that is the first poll after deployment or the first poll after the person was added to `config/people.json`. Nobody is flooded with their backlog.
- Tasks already in the `DONE_STATE_NAME` state, or completed or canceled, are never announced.
- The buttons on such a message behave exactly as on a reminder, including the assignee-only rule.
- A message the bot may not post (403: removed from the group, or no right to post in the topic) is not retried for the same task.

## Life of a group message

Every message the bot posts in a department topic about one task for one person (reminder, snoozed reminder, new-task notice) is a stored row with a state, so removal survives restarts. The 5-minute poll, which also runs at startup, does the work.

- **Handled.** After `Done`, `Got it`, `Tomorrow` or `Stop for this task` the message becomes its one-line form at once, and is removed 24 hours after the press.
- **Replaced.** When a newer message about the same task for the same person is posted (BEFORE, DUE, OVERDUE, a snoozed reminder, or a reminder after a new-task notice), the earlier live one is removed at once. Handled messages keep their own 24-hour timer. The poll also removes every live message but the newest for one person and task, so a removal that failed or was cut short by a restart is finished at the next poll. The private ping of a replaced or closed message is deleted with it.
- **Unhandled overdue.** It stays for as long as the task is in the person's open work.
- **Closed in Linear.** Every live message whose task is now completed, canceled, in `DONE_STATE_NAME`, deleted (Linear keeps a deleted task in the trash, and the bot treats trashed and archived tasks as closed) or no longer assigned to that person is removed at the next poll. The task is checked on its own before a message is removed, so a task merely missing from a list keeps its message. While Linear cannot be read nothing is removed.
- **How it is removed.** The bot tries `deleteMessage`. When Telegram refuses (for example past 48 hours), the message is cut to one line without buttons instead: "✅ <title> · closed in Linear" or "↪️ <title> · see the newer reminder"; a handled message keeps the one-liner it has and only loses its buttons, if it still has any. A message that is not found counts as gone. The counts (`deleted`, `shrunk`, `gone`, `failed`) are logged as `honk_sweep`. A transient Telegram error (5xx, network, flood control 429) is retried at the next poll; other refusals are not retried.
- Messages posted before this feature existed are not tracked and stay as they are. The private pings keep their own cleanup (see above).

## Department boards

For each department of `config/departments.json` the bot posts one message in the department's topic, pins it silently, and keeps it current. One task is one line: due date in bold, the title as the link, the assignee's first name.

```
📋 OPERATIONS · 3 open

🛠 In progress
⚠️ 27 Oct · Research prices for printing the UzSU… · Timur
31 Oct · Publish and pin approved event brief · Nilufar

👀 In review
5 Nov · Review and prioritise July team feedback · Timur

📝 To do
no date · Book the hall · Timur

Updated 09:05
```

- Tasks come from one workspace-wide query every 5 minutes (and once at startup): Linear state type `unstarted` or `started`. A task belongs to the department of its assignee, matched by email. Unassigned tasks and assignees in no department are ignored (only counts are logged).
- **In progress** is state type started, except the `DONE_STATE_NAME` state; **In review** is the `DONE_STATE_NAME` state; **To do** is state type unstarted. Sections without tasks are left out; a board with none says "Nothing open." The header counts all open tasks of the department.
- Lines are sorted by due date (overdue first, tasks without a date last). The date is day and month, or "today"; an overdue line starts with a warning sign and keeps its date. Titles are cut at 42 characters at a word boundary. The assignee is the first word of the name in `config/people.json`, else of the Linear name, else (when Linear shows an email as the name) the part of the email before any digit or dot; an email is never shown.
- At most 12 lines per section, then "and N more in Linear"; fewer when the message would otherwise exceed Telegram's limit.
- The message is edited only when its content changed (a hash of the text without the footer is stored), so the footer time alone never causes an edit. If the message was deleted, the next poll posts and pins a new one.
- `/board` in a department topic, from a person listed in `config/people.json`, refreshes that department's board at once. In a topic that is not a department topic it answers with a short hint. The group commands are described under Commands.

## Commands

In a private chat, with the bot. Reminders do not depend on the commands, but `/start` is needed once to receive the private pings. The same commands work in the department group, as described below.

| Command | What it does |
|---|---|
| `/start` | Links the Telegram account to the person's entry (also done by the first button press in the group). Executives press it once: without it the bot has no private chat with them and cannot send the ping. |
| `/tasks` | Lists the person's open tasks, soonest deadline first (at most 15, each linking to Linear), then tasks without a deadline. |
| `/pause` | No reminders, no snooze reminders and no new-task messages for 7 days; `/pause 3d` for 1 to 14 days (the `d` is optional). The pause ends at the reminder hour on the end date, Berlin time. The person is linked on use, as with `/start`. The bot posts "⏸ <Name> paused reminders until <date>." in the person's department topic (removed after 20 seconds) and confirms with the end date in private. Boards are unaffected. New tasks assigned during a pause are announced after it, within the quiet hours. |
| `/resume` | Ends the pause early. Also posted in the topic: "▶️ <Name>'s reminders are back." The same line is posted when a pause runs out (by the first of the daily run and the five-minute poll that sees it). |
| `/help` | Explains the reminders, buttons and commands. |

In the department group, in any topic including General: `/pause [Nd]`, `/resume`, `/tasks`, `/board` and `/help`, also in the form `/pause@<bot username> 3d`. They act on the sender only:

- Only people in `config/people.json` may use them (matched by stored Telegram id, else by the `telegramId` of their entry, which links the person as in private chat). From anyone else the command is ignored without an answer.
- The command message is deleted at once (when the bot may; a failure is ignored).
- `/pause` and `/resume` behave as in private chat. The visible "⏸ <Name> paused reminders until <date>." and "▶️ <Name>'s reminders are back." lines are posted in the topic of the sender's department, wherever the command was sent, and are removed after 20 seconds. When the command was sent in that same topic, the line is the only message. When it was sent in another topic (or the sender has no department topic), a silent confirmation with the end date is answered there and removed after 20 seconds as well.
- `/tasks` lists the sender's own open tasks, the same content as in private chat, silently in the topic of the command, and disappears after 60 seconds.
- `/help` is a short list of these commands, silent, gone after 60 seconds. Short answers (the `/board` hint, a bad `/pause` length, "not paused") are removed after 20 seconds. `/board` refreshes the board of the topic it was sent in.
- Every answer is sent with `disable_notification` and in the topic of the command. Answers and the pause and resume lines are removed by an in-memory timer: when the bot restarts within the 20 or 60 seconds, the message stays in the group and has to be deleted by hand.

The group has its own command menu (the five commands above), set at startup with the chat scope of the department group.

The command menus of private chats and of the group, and the bot's profile texts, are set at startup.

## Configuration

### Environment

Copy `.env.example` to `.env` (server only, mode 600). A variable left empty counts as not set. The bot refuses to start when a required variable is missing or malformed.

| Variable | Required | Meaning |
|---|---|---|
| `BOT_TOKEN` | yes | Token from BotFather. |
| `DATABASE_URL` | yes | PostgreSQL connection URL of the bot's own database. |
| `LINEAR_API_KEY` | yes | Linear API key (sent as the `Authorization` header). |
| `DONE_STATE_NAME` | no | State the Done button sets and the state excluded from reminders. Default `In Review`. |
| `REMINDER_HOUR` | no | Hour of the daily run in Berlin time, 0 to 23. Default `9`. |
| `LOG_LEVEL` | no | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Default `info`. |

### Departments

`config/departments.json` is not in the repository and is required: the bot refuses to start without it, because reminders are posted in the department topics. Create it from `config/departments.example.json`:

```json
{
  "chatId": -1001234567890,
  "departments": [
    { "key": "operations", "name": "Operations", "emoji": "🛠", "topicId": 2, "members": ["example.person@example.org"] }
  ]
}
```

`chatId` is the one group that holds a topic per department; `topicId` is the topic's id; `members` are Linear emails. A member may be in one department only; keys and topic ids are unique. The file is validated at startup. The bot must be a member of that group and an administrator with the rights to post, pin and delete messages.

### People

`config/people.json` is not in the repository. Create it from `config/people.example.json`:

```json
[
  { "name": "Example Person", "telegramUsername": "example_person", "linearEmail": "example.person@example.org" }
]
```

`telegramUsername` is written without the `@` and is used for the mention until the person is linked. `telegramId` is optional: the numeric id of the person's Telegram account (the person can read it from a bot such as @userinfobot). Only an account with that id is linked to the entry; without it the entry cannot be linked by the bot. The file is validated at startup; usernames and emails must be unique. Removing an entry switches that person's reminders and buttons off at the next start. A person is linked to one entry only: when an entry is already linked to another Telegram account, `/start` from a different account is refused, and so are Done and Stop from it (see `docs/DEPLOY.md` for resetting a link). For the mention to notify a person, the person must be a member of the group.

## Development

Requires Node 20.19 or later and PostgreSQL.

```sh
npm ci                 # also runs prisma generate
npm run typecheck
npm run lint
npm test               # unit and bot tests, in-memory store, no network
npm run build
```

`npm run test:db` runs the bot tests again on the Prisma store, plus the database tests, against a throwaway local database named by `TEST_DATABASE_URL` (host must be local; the suites truncate its tables):

```sh
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/tr_test npm run test:db
```

Tests use a fake Linear client and an offline Telegram stub; network access is blocked during test runs.

`npm run smoke` checks a deployed setup (see `docs/DEPLOY.md`).

## Run in Docker

The image holds the compiled bot and the Prisma CLI, and runs `node dist/main.js` as the non-root `node` user. It needs no `.env` file inside; configuration comes from an env file passed at runtime (keys as in `.env.example`). It exposes no port: the bot uses Telegram long polling and only makes outbound connections.

```sh
docker build -t uzsu-task-reminder-bot:$(git rev-parse --short HEAD) .
docker run --rm --env-file /path/to/task-reminder-bot.env uzsu-task-reminder-bot:<tag> npx prisma migrate deploy
docker run -d --name task-reminder-bot --env-file /path/to/task-reminder-bot.env uzsu-task-reminder-bot:<tag>
```

Mount `config/people.json` and `config/departments.json` (server-only, never baked into the image) read-only into `/app/config/`.

Run exactly one container per bot token. In Compose, the migration is the one-off `docker compose run --rm <service> npx prisma migrate deploy`; it is never part of the start command.

## Layout

| Path | Contents |
|---|---|
| `src/main.ts`, `src/app.ts` | Startup and wiring. |
| `src/copy.ts` | All bot text. |
| `src/linear/` | The `LinearClient` port and its GraphQL-over-fetch implementation. |
| `src/services/roster.ts` | People from `config/people.json` resolved to Linear users and stored rows. |
| `src/services/reminders.ts` | The daily run: selection, claim-then-send into the department topics, catch-up. |
| `src/services/boards.ts` | Department boards: grouping, rendering, post, pin, edit. |
| `src/services/newTasks.ts` | New-task messages: seeding, quiet hours, claim-then-send. |
| `src/services/honks.ts` | Life of the group messages: recorded, replaced, handled, closed; removed by delete or cut to one line. |
| `src/services/pings.ts` | The private ping after each group post, its removal with the message or at the end of its day. |
| `src/services/pauses.ts` | `/pause` and `/resume`: the pause, its end, the lines posted in the topic. |
| `src/bot/` | Private commands, group commands (`groupCommands.ts`), the commands both share (`memberCommands.ts`), button handlers, group guard. |
| `src/domain/dates.ts` | Berlin dates, reminder-day rules, due-date format. |
| `src/store/` | Persistence port and Prisma implementation. |
| `prisma/` | Schema and migrations. |

## Behaviour notes and limits

- Reminders are sent at most once per (person, issue, kind, due date). A task reassigned to someone else reminds the new assignee on the same schedule. A crash in the instant between recording a reminder and sending it loses that one reminder instead of risking a duplicate.
- The Linear API key acts as one workspace user. Done moves tasks and comments as that user, so the key's user needs access to every team whose tasks are reminded.
- On a restart (`SIGTERM`, `SIGINT`) the bot stops polling, finishes the reminder run or poll in progress, then closes the database. PM2 waits 10 seconds (`kill_timeout`); a run longer than that is cut off, and a reminder claimed but not sent is lost (see the first note).
- A person added to `config/people.json` after the day's run has completed receives their first reminders the next day.
- The group is public to its members: every member sees every reminder. Only the assignee can press any button.
- Boards and new-task messages are polled every 5 minutes, so they trail Linear by up to that long. A board can show a task for a few minutes after it moved on.
- A board that could not be pinned (for example while the bot was not yet an administrator) is stored as unpinned, and every poll retries the pin silently until it works. A message Telegram reports as already pinned counts as pinned.
- Pinning a board posts a service message ("pinned a message") in the topic; Telegram offers no way to hide it.
- There is no in-bot way to resume reminders after `Stop for this task`; an operator removes the mute row (see `docs/DEPLOY.md`).

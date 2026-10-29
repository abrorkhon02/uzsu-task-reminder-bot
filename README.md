# UzSU Task Reminder Bot

Telegram bot that reminds UzSU Germany executives about their Linear task deadlines. It runs as a private-chat bot: each executive connects once with `/start`, then receives a message for every Linear task that is about to be due.

## What it does

- **Who.** Only the executives listed in `config/people.json`. On `/start`, a Telegram user whose username matches an entry (ignoring case) is linked to that entry, and the bot looks up their Linear user by email. From then on the person is recognised by Telegram id, so a changed username keeps working. Anyone else gets one line: "This bot is for UzSU Germany executives only." The bot leaves any group or channel it is added to.
- **Daily run.** Every day at 09:00 Europe/Berlin (daylight saving included; the hour is `REMINDER_HOUR`), the bot reads each linked person's open Linear tasks and sends one private message per task when today (Berlin date) is:
  - 3 days before the due date: "Due in 3 days",
  - the due date: "Due today",
  - 1 day after the due date: "Overdue since yesterday".
- **Which tasks.** Assigned to the person, with a due date, and neither completed, canceled, nor in the state named by `DONE_STATE_NAME` (default `In Review`).
- **No repeats.** A reminder is identified by (person, Linear issue, kind, due date) and recorded before it is sent. Restarts, repeated runs and retries cannot send it twice. When a due date changes, the new date produces its own reminders.
- **Catch-up.** At startup, if the reminder hour of today has passed and today's run has not completed, the run starts at once. Days missed while the bot was down are not made up. A run with failures (Linear unreachable, Telegram errors) is repeated no sooner than every 10 minutes; reminders already sent are skipped.

## Buttons under each reminder

| Button | Effect |
|---|---|
| `Done` | Re-reads the task from Linear. Refused unless the person who pressed it is the linked person whose Linear user is still the assignee. Moves the task to the state named `DONE_STATE_NAME` in the task's own team (if the team has no such state, nothing is changed and an error is shown), adds the Linear comment "Marked done from Telegram by <name>.", shows the message as done without buttons, and stops reminders for the task. |
| `Stop reminding` | Stops reminders for that task for that person. Nothing changes in Linear. The message says reminders are off and keeps an `Open in Linear` button. |
| `Open in Linear` | Opens the task. |

## Commands

Private chat only.

| Command | What it does |
|---|---|
| `/start` | Connects the Telegram account to the Linear account. |
| `/tasks` | Lists the person's open tasks, soonest deadline first (at most 15, each linking to Linear), then tasks without a deadline. |
| `/help` | Explains the reminders and buttons. |

The command menu is set at startup.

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

### People

`config/people.json` is not in the repository. Create it from `config/people.example.json`:

```json
[
  { "name": "Example Person", "telegramUsername": "example_person", "linearEmail": "example.person@example.org" }
]
```

`telegramUsername` is written without the `@`. The file is validated at startup; usernames and emails must be unique. Removing an entry switches that person's reminders and buttons off at the next start. A person is linked to one entry only: when an entry is already linked to another Telegram account, `/start` from a different account with the same username is refused (see `docs/DEPLOY.md` for resetting a link).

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

## Layout

| Path | Contents |
|---|---|
| `src/main.ts`, `src/app.ts` | Startup and wiring. |
| `src/copy.ts` | All bot text. |
| `src/linear/` | The `LinearClient` port and its GraphQL-over-fetch implementation. |
| `src/services/reminders.ts` | The daily run: selection, claim-then-send, catch-up. |
| `src/bot/` | Commands, button handlers, group guard. |
| `src/domain/dates.ts` | Berlin dates, reminder-day rules, due-date format. |
| `src/store/` | Persistence port and Prisma implementation. |
| `prisma/` | Schema and migrations. |

## Behaviour notes and limits

- Reminders are sent at most once per (person, issue, kind, due date). A task reassigned to someone else reminds the new assignee on the same schedule. A crash in the instant between recording a reminder and sending it loses that one reminder instead of risking a duplicate.
- The Linear API key acts as one workspace user. Done moves tasks and comments as that user, so the key's user needs access to every team whose tasks are reminded.
- A person who links after the day's run has completed receives their first reminders the next day.
- There is no in-bot way to resume reminders after `Stop reminding`; an operator removes the mute row (see `docs/DEPLOY.md`).

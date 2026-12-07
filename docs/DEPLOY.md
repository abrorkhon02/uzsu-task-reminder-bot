# Deploying the UzSU Germany task reminder bot

The bot runs on the UzSU Hetzner server under its own Linux user, its own PM2 process and its own PostgreSQL database and role. It shares nothing with the Verify app or the feedback bot. It uses Telegram long polling and the Linear GraphQL API over HTTPS, so it needs no domain, nginx or inbound port.

Placeholders used below:

- `<tag>`: the release tag, for example `v1.0.0`.
- `<host>`: the SSH destination of the server.

## 1. One-time host setup

### Linux user

```sh
sudo adduser --disabled-password --gecos "" taskreminderbot
sudo -u taskreminderbot mkdir -p /home/taskreminderbot/app /home/taskreminderbot/backups
```

Node 20 and PM2 must be on the user's `PATH`:

```sh
sudo -u taskreminderbot -i sh -c 'node -v && pm2 -v'
```

If PM2 is not installed for this user, install it for the user only (`npm install -g pm2` with a user-level npm prefix), not as root.

### Database and role

The role name matches the Linux user, so `scripts/backup.sh` can use peer authentication over the local socket. Generate the password on the server (hex, so it needs no URL encoding) and keep it only in the `.env` file.

```sh
openssl rand -hex 32          # copy the output into the statements below
sudo -u postgres psql
```

```sql
CREATE ROLE taskreminderbot LOGIN PASSWORD '<generated password>';
CREATE DATABASE uzsu_task_reminder OWNER taskreminderbot;
REVOKE ALL ON DATABASE uzsu_task_reminder FROM PUBLIC;
\q
```

The role owns its database and nothing else; it has no rights on any other database.

### Environment file

```sh
sudo -u taskreminderbot -i
cd ~/app
cp .env.example .env          # after the first release is unpacked (step 2)
chmod 600 .env
```

Set in `.env`:

- `BOT_TOKEN`: the token from BotFather (section 5).
- `DATABASE_URL`: `postgresql://taskreminderbot:<generated password>@127.0.0.1:5432/uzsu_task_reminder?schema=public`
- `LINEAR_API_KEY`: the Linear API key (section 5).
- `DONE_STATE_NAME`: optional, default `In Review`.
- `REMINDER_HOUR`: optional, default `9` (Berlin time).
- `LOG_LEVEL`: `info`.

Never set `DEBUG=grammy*` in this environment: grammY's debug output prints update payloads, which contain identities.

### People config

`config/people.json` is not in the repository. Create it on the server from `config/people.example.json` with the real executives (name, Telegram username without `@`, numeric Telegram id, Linear email), then `chmod 600 config/people.json`. The bot validates it at boot and refuses to start on any error.

### Departments config (required)

`config/departments.json` is not in the repository either. Create it from `config/departments.example.json` with the department group's chat id and, per department, a key, a name, an emoji, the topic id and the Linear emails of its members (section 5), then `chmod 600 config/departments.json`. The bot validates it at boot and refuses to start on any error, and refuses to start without the file: reminders and new-task messages are posted in these topics, so the file decides where they go. A person whose email is in no department receives no reminders.

## 2. Release

On the workstation, from the repository, for a tagged commit:

```sh
git fetch --tags
rm -rf /tmp/taskreminderbot-release && mkdir /tmp/taskreminderbot-release
git archive <tag> | tar -x -C /tmp/taskreminderbot-release
git rev-parse <tag>^{commit} > /tmp/taskreminderbot-release/.release-commit
rsync -rlptv --delete \
  --exclude .env \
  --exclude config/people.json \
  --exclude config/departments.json \
  --exclude node_modules \
  --exclude dist \
  /tmp/taskreminderbot-release/ <host>:/home/taskreminderbot/app
```

Notes on the `rsync` call:

- `--delete` removes files that left the repository. The excludes protect the server-only files (`.env`, `config/people.json`, `config/departments.json`) and the build output. Write each exclude without a trailing slash.
- Without the exclude, `--delete` would remove `config/departments.json`, and the bot would then refuse to start.
- rsync from macOS keeps the local uid. Fix ownership afterwards:

```sh
ssh <host> 'sudo chown -R taskreminderbot:taskreminderbot /home/taskreminderbot/app'
```

On the server, as `taskreminderbot`:

```sh
sudo -u taskreminderbot -i
cd ~/app
export CHECKPOINT_DISABLE=1   # no Prisma update check
npm ci                        # also runs prisma generate
npm run build
npx prisma migrate deploy     # applies prisma/migrations; never migrate dev here
```

`npm ci` keeps the dev dependencies, because the build needs TypeScript and `migrate deploy` needs the Prisma CLI.

Migrations are additive after the first deployment: the init migration is never edited once applied, and each later schema change is its own folder under `prisma/migrations`.

`20261030120000_boards_and_new_tasks` adds the `seen_issues` and `department_boards` tables and the nullable `people.seeded_at` column. It changes no existing row: after `migrate deploy` and the restart, the first poll records the current tasks of every person silently (`seeded_at` is empty until then), so nobody receives a message about existing work. Run `npx prisma migrate deploy` before `pm2 restart`.

`20261031120000_group_reminders` moves reminders into the group. It is additive: `people.telegram_id` becomes nullable (a person can exist before pressing Start; existing rows keep their id, and the unique index is unchanged), `sent_reminders.chat_id` stores the chat of the group message, and `seen_issues.chat_id` and `seen_issues.message_id` store where a new-task message was posted, so the buttons know whose message they are under. Existing rows get NULL in the new columns. Reminders already sent in private chats keep working: their buttons are still honoured for the person whose private chat they are in. Deploy order is the same: `migrate deploy`, then `pm2 restart`.

`20261101120000_snooze_pause_pinned` adds the `SNOOZE` value to the `ReminderKind` enum, the `snoozes` table (one-off reminders of the Tomorrow button), the nullable `people.paused_until` (`/pause`) and `department_boards.pinned`. It is additive and changes no existing row. Existing boards get `pinned = false`: the first poll after the restart pins each board once, or hits Telegram's "already pinned" answer, which counts as pinned, and sets the flag. A pause that is stored survives restarts; the expiry is announced by the first run or poll after its time. Deploy order: `migrate deploy`, then `pm2 restart`.

`20261102120000_ping_cleanup` adds the `pings` table: the private ping of each silent group reminder, stored against the group message (group chat id and message id) with the ping's chat id, message id and send time. It lets the ping be deleted when the assignee handles the reminder and at the end of its Berlin day, across restarts. Additive; existing rows are untouched. Pings sent before the deployment are not in the table and stay in the private chats. Deploy order: `migrate deploy`, then `pm2 restart`.

`20261103120000_honk_lifecycle` adds the `honks` table and its two enums (`HonkKind`, `HonkState`): one row for each reminder, snoozed reminder or new-task notice posted in a topic, with its state (live, handled, gone) and, for a handled one, its removal time. Additive; existing rows are untouched. Messages posted before the deployment have no row and stay in the topics. Deploy order: `migrate deploy`, then `pm2 restart`. The bot must be allowed to delete messages in the group for the cleanup to delete rather than cut messages to one line.

Upgrade step for the release that links people by Telegram id: before deploying, every entry in the production `config/people.json` needs a numeric `telegramId`. An entry without one can no longer be linked, so that person is treated as a stranger: `/start`, group commands and buttons are refused for them. A person already linked through an earlier release who has no `telegramId` in the file keeps working until the entry gets one. When an entry has a `telegramId`, a stored link to a different Telegram account is treated as unlinked and is replaced the next time the account listed in the file presses `/start` or one of its buttons.

## 3. Start and update with PM2

First start:

```sh
cd ~/app
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup                   # prints one sudo command; run it once
```

Later releases, after step 2:

```sh
pm2 restart uzsu-task-reminder-bot
```

Run exactly one instance. Two processes polling the same token conflict, and the daily run would be started twice (the stored reminder keys would still stop duplicate messages, but not the doubled Linear traffic).

The bot receives messages, button presses and its own membership changes (`allowed_updates`: `message`, `callback_query`, `my_chat_member`); the last one lets it leave groups and channels it is added to, except the department group.

Every 5 minutes, and once at startup, the bot polls Linear: it brings the department boards up to date and posts the new-task messages in the department topics. Polls never overlap.

Every person in `config/people.json` takes part from the first run on, whether or not they pressed Start. A person added to the file is seeded silently on their first poll (their existing tasks are recorded, not announced) and receives their first reminders from the next daily run.

A restart loses nothing: reminders sent, links, mutes and the date of the last completed run are in the database. After a restart past the reminder hour, the daily run starts at once when today's run has not completed (catch-up); earlier days are not made up.

Logs: `pm2 logs uzsu-task-reminder-bot`. Log lines carry event names, counts, and error names and codes only; no Telegram ids, usernames, task titles or keys. Install `pm2-logrotate` if it is not already active on the host.

Events worth knowing:

| Event | Meaning |
|---|---|
| `reminder_run` | One daily run finished: `date`, `people`, `pinged` (private pings sent), `noPing` (group posts without a ping because the person never pressed Start), `paused`, `noDepartment` (people with no department topic, left out), `unresolved` (emails Linear does not know), `sent`, `duplicates`, `failures`. |
| `roster_unresolved` | `count` entries of `config/people.json` have no Linear account with that email; they get no reminders. |
| `reminder_issue_fetch_failed` | Linear could not be read for one person; the run is repeated after 10 minutes. |
| `reminder_send_failed` | Telegram refused a message; the claim was released and the run is repeated after 10 minutes (code 403, the bot may not post in the topic, is not repeated). |
| `linear_rate_limited` | Linear answered 429 or `RATELIMITED`; the call waited and was repeated once. |
| `board_poll` | One board refresh finished: `departments`, `issues`, `unassigned`, `outsiders`, `posted`, `edited`, `pinned`, `failures` (counts only). |
| `board_sync_failed` | One department's board could not be posted or edited; retried at the next poll. |
| `board_pin_failed` | A board could not be pinned (the bot lacks "Pin messages"). It is stored unpinned and the pin is retried silently at every poll, so this line repeats until the right is granted. |
| `snooze_failed` | A snoozed reminder could not be recorded or sent; it stays scheduled and the run is repeated after 10 minutes. |
| `ping_record_failed` | A sent ping could not be stored, so it will not be deleted automatically. |
| `ping_delete_failed` | A ping could not be deleted (already gone, or older than 48 hours); the record is removed and nothing is retried. |
| `ping_cleanup` | The end-of-day cleanup removed pings: `deleted`, `dropped` (older than Telegram's 48 hours), `failed`. |
| `honk_sweep` | The group-message cleanup removed messages: `deleted`, `shrunk` (Telegram refused the delete, the message was cut to one line), `gone` (not found), `failed`. |
| `honk_delete_failed`, `honk_shrink_failed`, `honk_issue_fetch_failed`, `honk_record_failed` | A cleanup step failed with the error name and code only; a transient failure is retried at the next poll. |
| `ping_failed` | A private ping could not be sent (typically 403: the person blocked the bot or never started it). Logged with the error code only, never retried; the group post and its dedup are unaffected. |
| `pause_post_failed` | The pause or resume line could not be posted in the topic; the pause itself stands. |
| `board_message_gone` | A board message was deleted; a new one is posted. |
| `new_task_poll` | One new-task poll finished: `people`, `pinged`, `noPing`, `paused`, `noDepartment`, `seeded`, `announced`, `held` (kept for the quiet hours), `failures`. |
| `new_task_send_failed` | A new-task message could not be sent; retried at the next poll (code 403, the bot may not post in the topic, is not retried). |
| `group_answer_failed` | A silent answer to a group command could not be sent. |
| `person_linked` | A person's Telegram account was linked, by `/start`, a group command or the first button press from the account whose id is listed in `config/people.json`. |
| `left_unknown_chat` | The bot was added to a group or channel and left it. |
| `done_comment_failed` | A task was moved by Done but the Linear comment failed. |

### Smoke check

A few seconds after the restart, still as `taskreminderbot` in `~/app`:

```sh
npm run smoke
```

The check is read-only (`getMe` and `getChatMember` on the bot itself are its only Telegram calls): it asks Telegram, Linear and the database questions and changes nothing. It sends and edits no message, writes no Linear data and runs no SQL other than `SELECT`. It reads `.env`, `config/people.json` and `config/departments.json` as the bot does, prints one `PASS` or `FAIL` line per check and exits non-zero when any check fails. It never prints the bot token, the Linear key or the database URL, error messages included.

| Check | Passes when |
|---|---|
| `environment` | `BOT_TOKEN`, `DATABASE_URL` and `LINEAR_API_KEY` are set and well-formed; a failure names the variables, never values |
| `people config` | `config/people.json` is present and valid |
| `departments config` | `config/departments.json` is present and valid; a missing file fails, because reminders are posted in the department topics |
| `telegram getMe` | Telegram accepts the token |
| `department group membership` | the bot is an administrator (or the owner) of the group with the right to pin messages; without the right to delete messages the check passes and the detail says old reminders will be cut to one line and `/board` commands will stay in the topic |
| `linear viewer` | Linear accepts the API key |
| `done state in Linear` | a state named `DONE_STATE_NAME` exists in at least one team; the detail names the teams without it, where the Done button refuses |
| `database reachable` | `SELECT 1` answers |
| `database migrations` | every directory of `prisma/migrations` is finished in `_prisma_migrations`; a pending, half-applied or unknown migration fails |

A `FAIL` on the migrations line means `npx prisma migrate deploy` has not run for this release.

## 4. Backups

`scripts/backup.sh` writes `~/backups/uzsu_task_reminder-YYYY-MM-DD.sql.gz` with mode 600, then deletes dumps that `find -mtime +14` matches (`KEEP_DAYS`). Add it to the `taskreminderbot` user's crontab (`crontab -e`):

```cron
15 3 * * * /home/taskreminderbot/app/scripts/backup.sh >> /home/taskreminderbot/backups/backup.log 2>&1
```

It authenticates by peer authentication over the local socket as the `taskreminderbot` role. Check the first run with `ls -l ~/backups`. Rotation runs only after a successful dump, so a run of failures never deletes older dumps.

Restore into an empty database:

```sh
gunzip -c ~/backups/uzsu_task_reminder-YYYY-MM-DD.sql.gz | psql --dbname=uzsu_task_reminder
```

## 5. Telegram and Linear setup

### Telegram bot

1. In BotFather, create the bot (`/newbot`) and copy the token into `.env`.
2. Group use. `/setjoingroups` must stay `Enable`d: the bot has to be added to the department group. It leaves every other group or channel it is added to.
3. Each executive presses Start once. Reminders are posted in the group, silently, and the bot pings the person concerned in a private message with sound; without Start there is no private chat and no ping (the group post still goes out). Start also enables `/tasks` and `/help` there.

An account is linked only when its numeric Telegram id equals the `telegramId` of an entry in `config/people.json`, by `/start`, a group command or a button press on one of that person's messages. The username never links an account. Get the id from the person (for example through @userinfobot) over a channel you trust, and write it into the entry. An entry without `telegramId` is never linked by the bot; its person has no private pings and cannot use the buttons until the id is added or the link is set in the database (section 6).

### Department group

Reminders, new-task messages and the boards all live here.

1. Create a Telegram group, turn on Topics, and create one topic per department. Add the executives: a mention only notifies a member of the group.
2. Add the bot to the group and make it an administrator. The bot must be able to post in every department topic. **Pin messages** is required (the boards are pinned; without it the boards still post, `board_pin_failed` is logged and `npm run smoke` fails). **Delete messages** lets the bot remove the commands typed in the group (`/pause`, `/resume`, `/tasks`, `/board`, `/help`) and its own timed answers; without it they stay in the topic. If the bot cannot post, `reminder_send_failed` or `new_task_send_failed` is logged with code 403 and the message is not retried that day.
3. Find the ids and write them into `config/departments.json`: the group's chat id (a negative number, `-100` followed by the number in a `https://t.me/c/<number>/...` link) and each topic's id. Copy a message link from inside a topic: the topic id is the `<topic>` in `https://t.me/c/<number>/<topic>/<message>`, or the `thread` parameter of the link. The General topic has id 1.
4. Restart the bot (or deploy with the file in place) and run `npm run smoke`. Within a minute of the first poll each topic shows its board.

The bot treats a person as a department member by assignee email, so `members` must match the Linear account emails. Pinning posts a service message "pinned a message" in the topic; Telegram offers no way to avoid it.

Do not remove `config/departments.json`: the bot would refuse to start.

Everyone in the group sees every reminder. Done, Got it, Tomorrow and Stop for this task answer only to the person the task is assigned to; others get "Only <first name> can do this." and nothing changes.

### Linear API key

1. Use a Linear user dedicated to the bot (for example "UzSU Reminder"), a member of every team whose tasks are reminded, with permission to edit issues and add comments.
2. As that user, create a personal API key (Settings, Account, Security and access, Personal API keys) and put it in `.env` as `LINEAR_API_KEY`. The bot sends it as the bare `Authorization` header value.
3. Each team needs a workflow state named like `DONE_STATE_NAME` (default `In Review`). The `done state in Linear` smoke check names the teams that lack it. In those teams the Done button refuses and changes nothing.

Comments added by the Done button appear as written by the key's user, with the executive's name in the text.

## 6. Operating notes

All statements run as the `taskreminderbot` role against `uzsu_task_reminder`.

**Add an executive.** Add the entry to `config/people.json` and add the Linear email to the right department's `members` in `config/departments.json`, then restart the bot. Include the person's `telegramId`. The person is seeded at the next poll and needs no Start; their first button press in the group links their Telegram account.

**Remove an executive.** Delete the entry from `config/people.json` and restart. Their reminders and buttons stop at once. To also delete the stored link, reminders and mutes:

```sql
DELETE FROM people WHERE email = 'person@example.org';
```

**Reset a link** (new Telegram account, or a username that changed hands). Clear the stored Telegram id; the next Start or button press from the account whose id is in `telegramId` links it again (correct `telegramId` in `config/people.json` first when the account changed). The person's mutes and sent reminders stay:

```sql
UPDATE people SET telegram_id = NULL WHERE email = 'person@example.org';
```

**Resume reminders after "Stop for this task".** Remove the mute row:

```sql
DELETE FROM issue_mutes
WHERE issue_id = '<Linear issue id>'
  AND person_id = (SELECT id FROM people WHERE email = 'person@example.org');
```

**Send a missed reminder again.** Delete its key and the stored date of the last completed run. The bot's one-minute check then repeats today's run and sends the reminder, provided today still matches its day:

```sql
DELETE FROM sent_reminders WHERE issue_id = '<Linear issue id>' AND kind = 'DUE' AND due_date = '2026-10-28';
DELETE FROM bot_state WHERE key = 'last_completed_run';
```

**Move or recreate a board.** Delete the board message in the topic; the next poll (within 5 minutes) posts and pins a new one. To force a repost to another topic, change `topicId` in `config/departments.json` and restart.

**Add or move a department member.** Edit `members` in `config/departments.json` and restart. A member may be in only one department.

**Change the reminder hour.** Set `REMINDER_HOUR` in `.env` and restart.

**Rotate the Linear key or the bot token.** Replace the value in `.env`, `pm2 restart uzsu-task-reminder-bot`, run `npm run smoke`.

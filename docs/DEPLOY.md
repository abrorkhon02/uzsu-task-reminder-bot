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

`config/people.json` is not in the repository. Create it on the server from `config/people.example.json` with the real executives (name, Telegram username without `@`, Linear email), then `chmod 600 config/people.json`. The bot validates it at boot and refuses to start on any error.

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
  --exclude node_modules \
  --exclude dist \
  /tmp/taskreminderbot-release/ <host>:/home/taskreminderbot/app
```

Notes on the `rsync` call:

- `--delete` removes files that left the repository. The excludes protect the server-only files (`.env`, `config/people.json`) and the build output. Write each exclude without a trailing slash.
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

The bot receives messages, button presses and its own membership changes (`allowed_updates`: `message`, `callback_query`, `my_chat_member`); the last one lets it leave groups and channels it is added to.

A restart loses nothing: reminders sent, links, mutes and the date of the last completed run are in the database. After a restart past the reminder hour, the daily run starts at once when today's run has not completed (catch-up); earlier days are not made up.

Logs: `pm2 logs uzsu-task-reminder-bot`. Log lines carry event names, counts, and error names and codes only; no Telegram ids, usernames, task titles or keys. Install `pm2-logrotate` if it is not already active on the host.

Events worth knowing:

| Event | Meaning |
|---|---|
| `reminder_run` | One daily run finished: `date`, `people`, `sent`, `duplicates`, `failures`. |
| `reminder_issue_fetch_failed` | Linear could not be read for one person; the run is repeated after 10 minutes. |
| `reminder_send_failed` | Telegram refused a message; the claim was released and the run is repeated after 10 minutes (a blocked bot, code 403, is not repeated). |
| `linear_rate_limited` | Linear answered 429 or `RATELIMITED`; the call waited and was repeated once. |
| `left_unknown_chat` | The bot was added to a group or channel and left it. |
| `done_comment_failed` | A task was moved by Done but the Linear comment failed. |

### Smoke check

A few seconds after the restart, still as `taskreminderbot` in `~/app`:

```sh
npm run smoke
```

The check is read-only: it asks Telegram, Linear and the database questions and changes nothing. It sends and edits no message, writes no Linear data and runs no SQL other than `SELECT`. It reads `.env` and `config/people.json` as the bot does, prints one `PASS` or `FAIL` line per check and exits non-zero when any check fails. It never prints the bot token, the Linear key or the database URL, error messages included.

| Check | Passes when |
|---|---|
| `environment` | `BOT_TOKEN`, `DATABASE_URL` and `LINEAR_API_KEY` are set and well-formed; a failure names the variables, never values |
| `people config` | `config/people.json` is present and valid |
| `telegram getMe` | Telegram accepts the token |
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
2. Turn off group use: `/setjoingroups`, choose the bot, `Disable`. The bot also leaves any group or channel it is added to, but this stops the add at the source.
3. Each executive opens a private chat with the bot and presses Start. The bot cannot message anyone who has not started it.

Being in `config/people.json` is the only authorisation: a Telegram user whose username matches an entry can link to it on `/start`. Link an entry soon after adding it, because a username can change hands.

### Linear API key

1. Use a Linear user dedicated to the bot (for example "UzSU Reminder"), a member of every team whose tasks are reminded, with permission to edit issues and add comments.
2. As that user, create a personal API key (Settings, Account, Security and access, Personal API keys) and put it in `.env` as `LINEAR_API_KEY`. The bot sends it as the bare `Authorization` header value.
3. Each team needs a workflow state named like `DONE_STATE_NAME` (default `In Review`). The `done state in Linear` smoke check names the teams that lack it. In those teams the Done button refuses and changes nothing.

Comments added by the Done button appear as written by the key's user, with the executive's name in the text.

## 6. Operating notes

All statements run as the `taskreminderbot` role against `uzsu_task_reminder`.

**Add an executive.** Add the entry to `config/people.json` and restart the bot. The person then presses Start.

**Remove an executive.** Delete the entry from `config/people.json` and restart. Their reminders and buttons stop at once. To also delete the stored link, reminders and mutes:

```sql
DELETE FROM people WHERE email = 'person@example.org';
```

**Reset a link** (new Telegram account, or a username that changed hands). Delete the person row, then the person presses Start from the right account:

```sql
DELETE FROM people WHERE email = 'person@example.org';
```

**Resume reminders after "Stop reminding".** Remove the mute row:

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

**Change the reminder hour.** Set `REMINDER_HOUR` in `.env` and restart.

**Rotate the Linear key or the bot token.** Replace the value in `.env`, `pm2 restart uzsu-task-reminder-bot`, run `npm run smoke`.

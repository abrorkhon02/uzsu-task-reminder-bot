# Security and code-quality audit: uzsu-task-reminder-bot

- Audited commit: `b4335839e4436d8c1f82640a9771b0503fc73a55` (origin/main).
- Production branch: not stated in the repository. docs/DEPLOY.md section 2 releases "for a tagged commit"; the default branch (`main`) was audited. Other branches (a Docker image branch and the audit brief branch) were not audited.
- Date: 2026-12-07. Scope: all of `src/` (4567 lines), `prisma/` (schema and 7 migrations), `scripts/`, `.github/`, `config/`, `docs/`, README, and the test suites as evidence.
- Method: full read of the application source; secret scan of the current tree and every ref in the repository; `npm audit` against the lockfile; typecheck, lint and test suites executed locally (see Validation run); no request to Telegram, Linear or any production host; the bot was not run.

## Summary

| Severity | Count |
|---|---|
| critical | 0 |
| high | 0 |
| medium | 1 |
| low | 10 |

No committed secret and no injection path were found. Messages are HTML-escaped consistently, callback data is not trusted for identity, claim-then-send keeps reminders from duplicating, and the logger drops message bodies. The one medium finding is the authorization model: a Telegram username alone links an account to an executive until the first link. The low findings concern a shared and broad Linear API key, empty-result handling, delivery after a 403, unbounded retention, abuse resistance of the private chat, a restart gap in timed deletions, dependency advisories, CI, backups, and comment and structure cleanup.

## Secrets (location only)

- `.env`, `config/people.json` and `config/departments.json` are git-ignored (`.gitignore`). None exists in the tree or in any ref (checked with bot-token and Linear-key patterns, database URL patterns and a filename scan over all refs).
- `.env.example` carries empty values for `BOT_TOKEN`, `DATABASE_URL` and `LINEAR_API_KEY`. `config/*.example.json` hold invented names, usernames, emails and a placeholder chat id.
- Test fixtures (tests/unit/config.test.ts:9, tests/unit/smoke.test.ts:19-20) contain obviously fake token, key and database password values for the redaction tests; none is a real secret.
- The bot token is read once from `process.env` (src/main.ts:29), validated by shape (src/config.ts:13-15) and passed to grammY (src/app.ts:90). The Linear key is read at src/main.ts:27 and sent only as the `Authorization` header (src/linear/http.ts:231); it is never logged and never placed in an error (`LinearError` messages are fixed strings, src/linear/http.ts:236-261).
- Logging: `src/logger.ts` redacts a list of paths and serialises errors as name and code only; `src/main.ts:83-87` prints a config error as paths and rules, otherwise only the error name. `src/smoke.ts:68-86` redacts token, key and database URL shapes before printing.
- Real secrets live on the server only (`.env` mode 600, people and departments config mode 600, docs/DEPLOY.md section 1). Not verifiable from the repository.

## Entry points and who may call them

| Entry point | File:line | Caller |
|---|---|---|
| `/start` (private) | src/bot/private.ts:31 | a Telegram user whose id is linked, or whose username matches an entry of `config/people.json` while that entry is unlinked |
| `/pause`, `/resume` (private) | src/bot/private.ts:41, 50 | same as `/start` |
| `/tasks`, `/help` (private) | src/bot/private.ts:59, 67 | linked executives only (by Telegram id, never by username) |
| any other private message | src/bot/private.ts:73 | any user; answers "not for you" to strangers |
| `/pause`, `/resume`, `/tasks`, `/help`, `/board` (group) | src/bot/groupCommands.ts:87-105 | executives in the one department group; strangers are ignored, their command message is deleted |
| Done button `d:<issue>` | src/bot/actions.ts:104-166 | the person who is the current Linear assignee, matched by stored id or by username while unlinked |
| Got it, Tomorrow, Stop buttons `g:`, `z:`, `m:` | src/bot/actions.ts:195-238 | the person the message belongs to (stored owner of the group message), same matching |
| fallback callback | src/app.ts:138 | any callback; answers "out of date" |
| `my_chat_member` and any update from another chat | src/bot/groupGuard.ts:12-26 | Telegram; the bot leaves every chat except the department group |
| daily run, 5-minute poll, honk sweep, ping cleanup | src/main.ts:45-46, src/app.ts:163-173 | in-process timers |
| `npm run smoke` | src/smoke.ts | operator, read-only |

There is no HTTP server, webhook or inbound port. Updates arrive over long polling with `allowed_updates` limited to `message`, `callback_query`, `my_chat_member` (src/main.ts:76).

## User data stored and where

- PostgreSQL, the bot's own database (prisma/schema.prisma). `people`: email, Telegram id (nullable until linked), Linear user id, pause end. `sent_reminders`: issue id, identifier, title, URL, team name per person. `seen_issues` and `honks`: the same task snapshot and the group message ids. `pings`: private message ids. `issue_mutes`, `snoozes`, `department_boards`, `bot_state`.
- Executive names, Telegram usernames and Linear emails are in the server-only `config/people.json`; department members in `config/departments.json`.
- Task titles of every Linear team the key can see appear in the group (boards, reminders) and in private pings for the department members.
- Memory only: timers that delete command answers and pause lines in the group (src/bot/groupCommands.ts:44-47, src/services/pauses.ts:41-44), keyed locks.
- Logs: pino with event names, counts, and error name and code. No update, id, username, title or text is logged.
- Backups: `scripts/backup.sh` writes daily gzip dumps, mode 600, 14 days.

## Input handling

- Every Linear or user value placed into a message goes through `escapeHtml` (src/text.ts:5) or `link()` (src/text.ts:60), which also accepts only `https:` URLs. Spot checks of every function in `src/copy.ts` found no unescaped value. The `tg://user?id=` mention uses a numeric id (src/copy.ts:162); usernames are validated by regex at boot (src/config.ts:37-39).
- Callback data is a fixed prefix plus a Linear issue id used only as a GraphQL variable and database key (src/bot/keyboards.ts:5-24). The issue id cannot be forged into another person's message because Telegram returns only data the bot attached, and the presser is checked against the issue's current assignee.
- `/pause` argument is matched by `^(\d{1,2})d?$` and range-checked (src/bot/memberCommands.ts:92-95).
- GraphQL queries are constants; user and issue data travel as variables (src/linear/http.ts:80-197).
- Database access uses the Prisma client; no raw SQL in `src/` apart from constant checks in the smoke script. No file handling, no outbound HTTP other than Telegram and `https://api.linear.app/graphql`, no `eval`, no child process.
- Config is validated by zod with `.strict()` objects at boot; errors name paths only.

## Findings

### TB-01 · medium · src/bot/memberCommands.ts:55-83, src/bot/actions.ts:67-83 · Any Telegram account with the right username links itself to an executive

- What: an entry of `config/people.json` that has no stored Telegram id is claimed by whoever presses a button or sends `/start`, `/pause` or `/resume` with a matching username. The match is case-insensitive and nothing else is checked (no invite code, no group-membership check for private `/start`). Once linked, the stored Telegram id is what counts.
- Trigger: (a) an executive has not yet pressed Start or a button, and a different Telegram account owns or takes over that username (a username can change hands, or the entry contains a typo that is another real account); (b) the account contacts the bot privately.
- Who: any Telegram user.
- Impact: the claimant receives the executive's private pings (task title, team and department), can list their open Linear tasks with `/tasks`, and can press Done, Stop and Tomorrow on the executive's messages if the claimant also sits in the department group. Done moves the Linear task to the review state and adds a comment, written as the shared API key's user. The executive is then refused (`startAlreadyLinkedElsewhere`) until an operator clears `people.telegram_id` by hand (docs/DEPLOY.md section 6).
- Fix: link only when the account is also a member of the department group (a `getChatMember` check), or require a one-time code sent through a trusted channel; link every executive at deployment so no entry stays unlinked; alert the operator on every `person_linked` event.
- Confidence: proven by reading. docs/DEPLOY.md section 5 documents the risk ("a username can change hands") and leaves it to operator discipline.

### TB-02 · low · src/linear/http.ts:112-123, src/services/boards.ts:104, docs/DEPLOY.md section 5 · One broad Linear key: workspace-wide reads and writes

- What: a single personal API key of a user who sees every team and can edit issues is used for every operation (`viewer`, `issues`, `issueUpdate`, `commentCreate`). Boards read all open issues of the workspace (`listOpenIssues`), including teams unrelated to the departments, before filtering by assignee.
- Trigger: leak of the key (`.env` on the server), or a bug in the presser check.
- Who: whoever obtains the key; no remote actor through the bot.
- Impact: read and write of every Linear team the user can see, not only tasks of the listed executives; Done comments are all attributed to one user.
- Fix: use a Linear user restricted to the teams that are reminded; keep the key rotation procedure (docs/DEPLOY.md section 6) in the runbook; filter by the department members' user ids in the query instead of in memory.
- Confidence: proven by reading.

### TB-03 · low · src/services/newTasks.ts:99-116, src/services/honks.ts:179-199 · A successful but empty Linear answer is treated as the truth

- What: `listAssignedOpenIssues` returns `[]` when Linear answers without error but the key can no longer see the tasks (changed team membership, revoked access). The new-task poll then calls `seedSeen` for an unseeded person with an empty list, or `pruneSeen` with an empty keep list, which forgets every seen issue. When access returns, every task of the person is announced as new. The honk sweep treats an issue that `getIssue` cannot return as closed and removes or shrinks the person's live messages.
- Trigger: a Linear permission change or a transient empty answer.
- Who: no external actor; an operator or Linear-side change.
- Impact: a flood of "new task" messages and pings for the whole backlog; loss of live reminder messages.
- Fix: do not prune or seed on an empty list when the person had seen issues before; require two consecutive empty answers; log a warning when a known person returns zero tasks.
- Confidence: likely (depends on how Linear answers for hidden issues).

### TB-04 · low · src/services/reminders.ts:261, src/services/newTasks.ts:177-178 · A 403 from Telegram permanently drops an announcement and a day's reminders

- What: when sending is refused with 403 (the bot may not post in the topic), a new-task announcement keeps its claim, so the task is never announced after the permission is restored. A refused reminder releases its claim but returns `forbidden` without counting a failure, so the daily run is marked completed and the day's reminders are not retried.
- Trigger: the bot loses the right to post in a topic for any length of time (admin rights changed, topic closed).
- Who: a group admin, or an operational change.
- Impact: missed reminders and permanently unannounced tasks; only a log line (`reminder_send_failed`, `new_task_send_failed`) and the smoke check show it. docs/DEPLOY.md section 5 documents the behaviour.
- Fix: release the claim for new-task announcements on 403 too and count the failure with the 10-minute retry; or alert when a 403 occurs.
- Confidence: proven by reading.

### TB-05 · low · src/store/prismaStore.ts, prisma/schema.prisma · Task and identity rows are never purged

- What: `sent_reminders` (title, URL, team per person and reminder), `issue_mutes`, and `people` rows (Telegram id, email) have no retention rule. Only `honks`, `pings` and `seen_issues` are pruned. Removing an executive from the config leaves the rows; deletion is a manual SQL statement (docs/DEPLOY.md section 6).
- Trigger: time, and every reminder sent.
- Who: operational drift.
- Impact: unbounded retention of Telegram ids and task titles, including those of people who left.
- Fix: purge `sent_reminders` older than a period (for example 90 days after the due date), delete `people` rows of removed entries on start, and document the retention period.
- Confidence: proven by reading.

### TB-06 · low · src/bot/private.ts:73-76, src/bot/memberCommands.ts:52-83 · No throttle on private chat from strangers

- What: every private message from any Telegram user triggers a database lookup and a reply, and a `/start` or `/pause` from a user whose username matches an entry can trigger a Linear user lookup. No per-user limit exists in the bot.
- Trigger: a script or user sending many messages.
- Who: any Telegram user.
- Impact: extra database and Linear calls bounded by Telegram's own limits; replies to the same stranger on every message. Low.
- Fix: ignore repeated messages from unknown users after the first answer, or throttle per Telegram id in memory.
- Confidence: proven by reading.

### TB-07 · low · src/bot/groupCommands.ts:44-47, src/services/pauses.ts:41-44 · Timed deletions are in memory and are lost on restart

- What: command answers and pause or resume lines in the group are deleted by `setTimeout`. A restart within 20 or 60 seconds leaves the message in the topic; no record exists. The README documents it.
- Trigger: a deploy or crash within the window.
- Who: none; operational.
- Impact: stray bot messages in the topic, a pause line stays visible. Low.
- Fix: store the delete time in the honk table and let the existing sweep remove it.
- Confidence: proven by reading.

### TB-08 · low · package.json, package-lock.json · Dependency advisories (npm audit against the lockfile)

- Totals: 16 (1 critical, 6 high, 9 moderate); with `--omit=dev`, 5 high.
- Runtime relevant: `zod` 4.6.5 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized constrained collections; fixed in 4.6.6). The bot parses zod only on its own trusted `.env` and config files, so it is not remotely reachable.
- Prisma CLI chain (`prisma`, `@prisma/config`, `effect`, `deepmerge-ts`: ReDoS and stack exhaustion; the fix needs prisma 7, a major upgrade): used at build and migrate time, not on the request path.
- Dev only: `vitest` and `@vitest/mocker` (fix 4.1.12), `vite`, `cross-spawn` (the critical, Windows-only command injection), `typescript-eslint` and `minimatch`.
- Fix: bump `zod` to 4.6.7 and `vitest` to 4.1.12 now; plan the Prisma 7 migration.
- Confidence: proven by running (`npm audit --package-lock-only`).

### TB-09 · low · .github/workflows/ci.yml:37-38 · CI pins actions by tag and has no dependency scan

- What: `actions/checkout@v4` and `actions/setup-node@v4` are tag-pinned; the workflow has no `npm audit` step, so TB-08 stays invisible until someone runs it.
- Trigger: a moved tag or a new advisory.
- Who: supply chain.
- Impact: low; `permissions: contents: read` limits the blast radius.
- Fix: pin actions to commit SHAs and add `npm audit --omit=dev --audit-level=high`, non-blocking at first.
- Confidence: proven by reading.

### TB-10 · low · scripts/backup.sh:23-37 · Backups are unencrypted and kept on the database host

- What: `pg_dump | gzip` to `$HOME/backups`, mode 600, 14 days, on the same server and Linux user as the database. Dumps contain Telegram ids and task titles.
- Trigger: host loss or compromise of the bot's Linux account.
- Who: an attacker with access to that account; a disk failure.
- Impact: loss of live data and backups together; plaintext personal data at rest.
- Fix: encrypt the dump (age or gpg) and copy it off-host; test a restore.
- Confidence: proven by reading.

### TB-11 · low · quality · Comment policy violations

The rulebook keeps a comment only when it carries what the code cannot show. About 600 of 4567 lines in `src/` are comment lines. Security rationale (for example src/logger.ts:5-7, the claim-then-send reasons) is allowed. The following are narration, behaviour restated, or change description and should be removed or moved into names and types:

- src/services/reminders.ts:21-26, 75-85, 92-98, 117, 122, 185, 195, 201, 205, 226-228, 250, 260, 266, 281: method and class docblocks restating the code; inline notes on each step.
- src/services/honks.ts:67-77, 84-88, 106-110, 145-150, 191: class and method docblocks describing the algorithm.
- src/services/newTasks.ts:49-59, 108, 115, 120, 151, 166, 177: a class docblock describing the flow, step narration.
- src/services/pings.ts:16-20, 29-37, 75-80, 94-100: docblocks restating behaviour.
- src/bot/groupCommands.ts:21-30, 36, 53, 63, 69, 77-81: a 10-line docblock describing the whole composer.
- src/bot/actions.ts:38-43, 61-66, 168-173, 207, 214, 227: docblocks restating handlers.
- src/app.ts:32-42, 52-75, 92, 102, 137: field docs and narration.
- src/store/types.ts:16-122: about 58 comment lines on a 134-line interface; most restate the method names.
- src/main.ts:10, 12, 18, 23-24, 55, 69-75, 83; src/smoke.ts:10-18: banners and step narration.
- Functions that need a comment to be understood (refactor, not comment): `ReminderService.remind` (src/services/reminders.ts:220-291; eight parameters, two of them documented by inline comments), `HonkService.takeDown` (src/services/honks.ts:120-143), and `rateLimitRetry` (src/bot/rateLimitRetry.ts:19-33).
- Fix: strip to the allowed categories (security-check rationale, vendor workaround with link, public API contract).
- Confidence: proven by reading.

### TB-12 · low · quality · Wide Store port, duplicated helpers, one unreachable branch

- `Store` (src/store/types.ts:20-122) has about 45 methods covering people, reminders, honks, pings, snoozes, mutes, snapshots, seen issues, boards and state. Every service depends on the whole interface, and `PrismaStore` (src/store/prismaStore.ts, 436 lines) and the in-memory test store implement all of it. Splitting it into per-aggregate ports (people, reminders, honks, boards) would narrow each service's dependency.
- `isNotModified` is defined twice (src/services/boards.ts:69, src/services/honks.ts:44) and Telegram not-found matching twice (boards.ts:56-62, honks.ts:38-42).
- "Post silently, then delete after a timer" is implemented twice (src/bot/groupCommands.ts:37-51, src/services/pauses.ts:35-50).
- src/bot/actions.ts:126: `if (!owner) return;` cannot be reached, because `allowOwner` returns false for a null owner (line 69-82).
- `ReminderService.remind` takes eight positional parameters (src/services/reminders.ts:220-231); an options object would remove the inline parameter comments.
- Fix: introduce narrow ports, a shared Telegram error classifier, a shared timed-notice helper; remove the dead branch.
- Confidence: proven by reading.

## Checked and found sound (no finding)

- Authorization of buttons: the presser must be the stored owner, or the unlinked entry's username (TB-01); the Done button re-reads the issue from Linear and requires the presser to be its current assignee (src/bot/actions.ts:124-126). A person who is no longer in `config/people.json` is refused everywhere (`identify`, src/bot/context.ts:17-25).
- Done is serialised per issue by `KeyedLock` (src/bot/actions.ts:48, 108), so two presses do not both write to Linear.
- Group isolation: `groupGuard` leaves every chat other than the department group (src/bot/groupGuard.ts:12-26); group commands are filtered to that chat id (src/bot/groupCommands.ts:34).
- Duplicate protection: reminders are claim-then-send under a unique key (person, issue, kind, due date); a crash between claim and send loses one reminder instead of duplicating it (src/services/reminders.ts:235-245).
- Deletion of messages older than the platform window is handled: the sweep shrinks the message to one line when the delete is refused (src/services/honks.ts:120-143).
- Flood control: 429 retries are bounded in count and wait (src/bot/rateLimitRetry.ts); Linear 429 is waited once (src/linear/http.ts:204-216).
- Config is validated strictly at boot and an invalid file stops the start; usernames and emails must be unique, members may be in one department only (src/config.ts:44-110).

## Validation run

- `npm ci`, `npm run typecheck`, `npm run lint`: clean.
- `npm test`: 18 files, 445 passed.
- `npm run test:db` on a throwaway local PostgreSQL 16: 12 files, 347 passed.

## Coverage

Checked: every file in `src/` (4567 lines, all 32 modules) was read in full, with `src/copy.ts` checked function by function for escaping. Prisma schema and all seven migrations (structure and enum changes read; SQL not executed against a shared database), `scripts/backup.sh`, `ecosystem.config.cjs`, the CI workflow, `.gitignore`, `.env.example`, both example configs, README and docs/DEPLOY.md (read in full and cross-checked against code on linking, retention, backups and permissions). The test helper that blocks network access (tests/helpers/no-network.ts) was read; individual tests were treated as evidence of intent, not read line by line.

Command results (audited commit, local sandbox, throwaway PostgreSQL 16 on a localhost port):

- `npm ci`: succeeded.
- `npm run typecheck`: clean (no output).
- `npm run lint`: clean (no output).
- `npm test`: 18 files, 445 passed.
- `npm run test:db` (migrations applied to a throwaway database, bot tests rerun on the Prisma store): 12 files, 347 passed.
- `npm audit --package-lock-only`: 16 advisories (1 critical, 6 high, 9 moderate); `--omit=dev`: 5 high (TB-08).
- Secret scan over the current tree and all refs: no secret; only fake test fixtures.

Not checked, and why:

- The live server (file modes, PM2 setup, firewall, database role grants, the real `people.json` and `departments.json`, group admin rights and topic permissions): outside the repository, no production access permitted.
- Runtime behaviour against Telegram and Linear (delete window, flood control, how Linear answers for issues the key cannot see): no requests permitted; TB-03 rests on reading.
- Branches other than the audited commit (a Docker image branch exists).
- Test files were not reviewed for quality beyond the helper and the setup files.
- Git history was scanned for secret shapes and filenames, not for personal data in test fixtures.

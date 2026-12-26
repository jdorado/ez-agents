# Changelog

## 0.111.0

- A scheduled run that waits for quota now survives an update. It lived only in relay memory, so an update during the wait dropped the occurrence without a trace. A relay that stops in order hands waiting runs to the next one, which queues them again under the same run ID with their attempts and earlier delivery receipts, and rechecks owner, schedule and quota before it runs them. The owner is told once per occurrence. A crash still drops them.

## 0.110.0

- Run and delivery evidence survives updates, starting with the first update after this one. Run records live in relay memory and every update restarts the relay, so an audit after an update could not tell whether earlier runs completed or their messages arrived. A relay that stops in order now saves the rows `ezenciel-agents-schedule evidence` shows for its settled runs (at most 2000; no prompt, message or failure text), and later reads include them. Old runs do not re-enter the ledger, so none can hold a schedule. `coverage.retention.savedRelays` lists the intervals the saved rows cover; a crash still loses the runs since the relay started.

## 0.109.0

- How a schedule's last run ended now survives a relay restart. Run records live in relay memory, so every update or restart erased whether the last occurrence completed or failed. The relay keeps the newest outcome per schedule (run ID, status, time, first line of a failure; no prompt or reply), and `ezenciel-agents-schedule list` and `show` report it as `lastRun`, as `/tasks` does.
- The owner gets one Telegram message when a scheduled run starts waiting for quota. A waiting run has not failed, so nothing said that a task due at a fixed time had not run.

## 0.108.0

- A scheduled Antigravity (`agy`) run refused for quota now waits for quota, as Claude and Codex runs already do. agy reports the refusal inside its stream and types it only on stderr (`AGY_ERROR` with HTTP 429), so Ez took it for work that had already begun: the run failed at once, no fallback setup was tried, and the schedule failed again on every occurrence until the quota returned (one agent's schedule recorded 118 such failures). The run now moves to the next fallback setup, or stays queued and resumes by itself. A chat run tries its fallbacks too, and fails when they run out. Only the typed code is read, never the error's wording. The wait covers the whole `agy` login, so a schedule on another agy model waits too. An agy 401 or 5xx before any work now also tries the next fallback setup.
- `ezenciel-agents-schedule list` and `show` report a quota wait as `quotaWait`, with the run, when it was due and the next check. A waiting run has not failed, so `failures` never listed it, and `list` and `show` did not mention the wait: a stalled schedule looked healthy to an agent that audits schedules with those commands.

## 0.107.0

- A schedule whose preflight keeps failing now says so. The plugin broker used to replace a failing check's error with "Scheduled plugin preflight unavailable" and the relay wrote only that to its log, so a check that failed on every occurrence looked healthy: one schedule ran nothing for hours with no reason recorded. While a check fails, `preflightReceipt` in `ezenciel-agents-schedule show` and `list` now also holds `reason` (a plugin's exit code and the end of its stderr, or the broker's own error such as a timeout; one redacted line of at most 500 characters), `since` (the first failure in a row) and `skipped` (occurrences given up on). Once an occurrence has been skipped, Telegram `/status` lists the schedule under "Needs attention" and `/tasks` shows the failure, including for a one-time task whose only occurrence was skipped. The next successful scheduled check clears it. A failure that recovers on its retry appears in neither; a schedule that runs every minute or faster has no retry, so one failed check there already counts as skipped. When a check runs, how it is retried and what starts a run are unchanged, and `failures` still lists failed runs only.
- A plugin's stderr in an isolated deployment no longer starts with Docker Compose's own container progress and a warning about the obsolete `version` field; agents saw that noise on every plugin call, and it hid the reason of a failing preflight. The isolated broker was still treated as if it bundled Compose v1. Compose's own errors still show. Generated plugin Compose files no longer carry `version`; core rewrites them on each call, so installed plugins need no change.

## 0.106.0

- The relay image moves Claude Code from 2.1.341 to 2.1.354, the first release that knows `claude-opus-5-6` and `claude-sonnet-5-6`. 2.1.354 was published on Dec 21 and ships inside its seven-day hold by owner approval the same day. The exception covers only `@anthropic-ai/claude-code` 2.1.354 and its platform packages on that install step; every other version and package keeps the hold, so the next pin is held again. Host-capable agents that run the host's own Claude Code are not changed by this release.

## 0.105.0

- `ezenciel-agents-schedule edit` changes only the flags it is given and keeps everything else: name, text or script and its arguments, the trigger with its start, end and timezone, AI setup, condition, preflight, overlap and defer setting. Changing only a cadence (`edit ID --expected-revision R --cron '0 */2 * * *'`) was refused unless the instructions and the timezone were restated, and an edit that restated them rebuilt the schedule from `create` defaults: the Stocks `filing-watch` schedule was renamed "Task" (Dec 20), the trigger restarted from the time of the edit, and a saved end or `--when` condition was dropped. An empty `--until=` or `--when=` clears that setting; naming `--script` again without `--arg` clears its arguments; a flag the kept trigger cannot hold, such as `--timezone` on an every-seconds task, is refused. Callers that restate every flag keep working, but a flag they leave out (`--name`, `--start`, `--until`, `--when`) now keeps the saved value instead of resetting or dropping it. An empty `--name=` or `--start=` is refused instead of falling back to a default.
- The isolated plugin broker now stops when it is asked to during startup. Startup checks Docker for each installed plugin, which can take seconds; a stop that arrived in that window (such as `docker stop`'s SIGTERM) was missed, and the broker kept serving until Docker killed it. A broker request whose caller has already disconnected no longer starts its plugin or management command.

## 0.104.0

- After a core update, the isolated executor runs the installed release's spec. The update builds the next executor generation with the outgoing supervisor's code and binding, and the new supervisor adopted it as is, so 0.103.0 installed over 0.102.0 kept the shared `/tmp` and no private `TMPDIR` (the Quarre box, Dec 18). On start, a supervisor now compares the adopted generation's Compose file and binding with the ones it would build and replaces one that differs; the old generation finishes its running work first. An agent already on 0.103.0 gets the new executor layout when it installs this release.

## 0.103.0

- Concurrent runs no longer share a temp directory. Each native run and registered script gets a private `TMPDIR`, removed when the run ends, and the isolated executor keeps `/tmp` and `/var/tmp` unwritable for runs, so a fixed path such as `/tmp/r.json` fails instead of crossing runs. All runs in one executor shared its `/tmp`: on the Quarre box (Dec 16–17), overlapping scheduled runs each staged a review in `/tmp/r.json`, and seven leads saved another lead's review. An agent instruction that names a fixed `/tmp` path must stage in `$TMPDIR` instead. The executor container is recreated with the new layout when the update restarts it.

## 0.102.0

- Core updates work again from 0.101.0. Its updater read npm's full Codex publish-time list (about 400 KB) to pick a mature version, but the updater keeps only the last 16 KB of a command's output, so every later core update failed with "Codex version discovery returned invalid JSON on stdout". The updater again reads only npm's latest Codex version; the image already installs the highest release at least seven days old at or below it. An agent that installed 0.101.0 cannot install this release through its own updater and needs operator recovery.

## 0.101.0

- The seven-day hold on third-party releases now applies to the CLIs in the relay image. `pnpm add --global` never read the copied workspace file, so 0.100.0 shipped Claude Code 2.1.351 the day after its release. The hold now sits in the image's global pnpm settings and an immature pin fails the build; managed installs pick the highest Codex release at least seven days old instead of npm's latest tag, and the image installs the highest mature Codex at or below the requested version, so an update started by an older updater (which requests npm's latest) still builds. The image moves to Claude Code 2.1.341 and Pi 1.9.0 (OpenCode 1.19.6 unchanged), and restricted contact tasks move from audited Codex 0.164.0 to 0.175.0 after the native audit passed.
- Finished runs' per-run Codex homes (`control/cli/**/codex/tasks/<run>`) and plugin receipts (`control/plugin-receipts/<run>`) are removed 14 days after their last change, at relay start and after runs end (at most hourly), never for a queued or running run. They were never removed: Stocks held 35 GB of Codex homes and Quarre 44 GB plus 11 GB of receipts.
- Every state file is written through one atomic writer that removes its temporary file when the write fails. Writers that leaked one per failure left 5,800 empty `.tmp` files in a control folder the day its disk filled.
- Plugin status counts only a plugin's service containers. A one-off call container that never started (its broker stopped between create and start) showed the plugin as `partial`; the broker now removes such containers when it starts.
- A scheduled setup whose model, effort or login the host catalog does not offer is a pre-run rejection, so the occurrence continues to its fallback instead of stopping as uncertain.

## 0.100.0

- The relay image moves to Claude Code 2.1.351 and Pi 1.10.0, the newest releases.

## 0.99.0

- Claude's model list and usage limits come from its own control protocol instead of scraped `--help` and `/usage` text. `haiku` and the full model names are selectable, each with its own effort levels, and `/usage` shows the 5h and weekly limits again on current Claude versions, with the time left to each reset. A read catalog is reused for ten minutes.
- A fallback chain advances when Antigravity refuses a run before any work, when Codex reports a model that no longer exists, and when a Codex API-key, project or organization spend limit is reached. Claude's `keep_alive` lines no longer count as work. Antigravity reports no typed quota reason, so a limit it reaches after work began still stops the chain.
- The relay image moves to Claude Code 2.1.341, Antigravity 1.5.32, OpenCode 1.19.6 and Pi 1.9.0, and arm64 images (an Apple silicon host) now include Antigravity.

## 0.98.0

- The scheduler checks due schedules side by side, up to 8 at a time. Each schedule's preflight calls a plugin and takes seconds; one after another, every schedule waited for all the others, so with 37 schedules each was checked about every 2 minutes whatever its trigger. A task with `--overlap` started one run per pass and never reached its limit. On the Quarre box, Outreach went from 28 to 59 leads an hour, and every call line is checked once a minute. One schedule's dispatch failure no longer ends the tick for the others.

## 0.97.0

- `ezenciel-agents-schedule show` reports which run took the current preflight fingerprint: `preflightReceipt.runId` is set when a tick or manual trigger creates the run and is carried forward while an `on:"changed"` fingerprint stays unchanged; it is absent when no run has taken the fingerprint. Before, the receipt could not tell "already taken by an earlier run" from "admitted but no run created", so a monitoring agent that read `eligible: true` with no new run reported a dropped wake. `schedule --help` describes the field.

## 0.96.0

- `ezenciel-agents-message --help` now says the caller's shell expands `--text` before the tool receives it, so text containing `$` or backticks goes through `--text-file` or single quotes. Agents passed amounts like `$4.5k` in double quotes and the owner received `.5k`: the shell had replaced `$4` with nothing, and the help did not say so.

## 0.95.0

- A plugin update may remove a command. The updater accepted only added command routes, so a release that dropped one (Quarre's plugin removing `quarre-advice`) was refused with "Deployment permissions/layout changed; a separately reviewed migration is required" although a removal only narrows what the plugin can run. Services, volumes, privileges and every kept route must still be unchanged, and the removed alias is deleted from the registry when the update applies (rollback restores it).

## 0.94.0

- A login that completed a run without reporting its weekly reset goes last for a day, then is probed again, like a login found unavailable. In 0.93.0 it went last for good, so a login whose only success predates 0.92.0 (no reset recorded then) was still never used: after the 0.93.0 update Quarre's second login had a 2026-12-05 success and no reset, so every run kept starting on the default login.

## 0.93.0

- A login that has not reported its weekly reset now runs first, so each pooled login reports once and the order then follows the resets. In 0.92.0 an unreported login sorted last, so the first login to report (the default one) always went first and the others never ran, never reported and were never considered. A login that completed a run without reporting a reset (an older client, or a Codex window it does not report), goes last instead, so it cannot hold the first place. A login found unavailable (`setupHealth` `unavailableAt`, cleared by its next success) goes last for a day, then is probed again in case it was signed in again. Quota-blocked logins are still skipped.

## 0.92.0

- Scheduled and task work starts on the pooled login whose weekly window resets soonest, so quota that would expire unused is spent first. Before, a pool rotated round robin, ignoring when each account's seven-day window ends. Each run now records the login's weekly reset from Claude's `rate_limit_event` (`seven_day`) or Codex's 10080-minute rate-limit window into `setupHealth` (`weekResetAt`); candidates sort by the next reset, rolled forward a week at a time once a recorded reset has passed, and a login with no recorded reset goes after those with one, in its pool order. Quota-blocked logins are still skipped. The saved rotation cursor (`accountCursor`) is gone.
- `ezenciel-agents-ai profile rename <name> <new-name>` and `profile remove <name>` name logins after their accounts. Rename moves the login home and every saved reference (presets, fallbacks, sessions, linked entries, setup health). Remove refuses while a saved preset or fallback, or a non-Claude session, uses the login; it moves the login's Claude conversation transcripts into the default home, clears the login from sessions and linked entries, and drops a linked entry that would then repeat the conversation's own engine or another link.

## 0.91.0

- An automatic Library update no longer stalls when the agent is more than one release behind the workspace-mount migration. The reviewed migration `library-workspace-mount-v1` admitted only the exact step beta.23 to beta.24, but the automatic updater always prepares the newest release, so an agent on beta.22 or older retried beta.25 every six hours and logged "Automatic update of library failed" without progress. The migration is now defined by the change it reviews: the `library` service gains `workspace: true`, and every other manifest and deployment field (version aside) is unchanged. An agent on any older Library release takes it in one step; any other layout change in the same jump is still refused, and a workspace mount is still never accepted for another plugin or service.

## 0.90.0

- A schedule can wait for the owner's foreground turn: `ezenciel-agents-schedule create|edit --defer-while-foreground`. Before, a due occurrence started next to a queued or running owner chat or application turn, so a heavy scheduled job competed with the reply the owner was waiting for. Now a deferring task's due occurrence stays due while such a turn is queued or running and starts on the first tick after it ends; nothing is skipped. Other owners' runs, scheduled, external, task and conversation-close runs do not hold it. `--no-defer-while-foreground` turns it off, edit keeps the saved choice otherwise, and a manual `trigger` never waits. Off by default.
- `ezenciel-agents-ai new [--if-idle]` is `/new` from the command line: it starts a fresh owner Telegram conversation (files and memory kept; the old conversation gets its closing turn). The owner operator outside a turn and owner scheduled runs, including script occurrences (a daily pre-open rotation, for example), can call it; application and reply-only runs are refused. It never splits a turn: while an owner chat or application turn is queued or running it changes nothing and fails, or with `--if-idle` prints `{"rotated":false,"reason":"foreground-active",...}` and exits 0. It needs the running relay; a relay connected to an application backend refuses it.

## 0.89.0

- Plugin lifecycle commands (`install`, `catalog-add`, `start`, `stop`, `uninstall`, `folder-bind`, `folder-unbind`, `shared-enable`, `shared-disable`) drain running calls like an update instead of failing. Before, each refused with "Plugin commands are active" whenever any plugin call was running, so on a host with per-minute scheduled calls they never found a gap. Now the change closes admission, waits for running calls to finish and holds new calls until it is done; `install` builds or pulls its image before closing admission. A change whose running calls outlast four minutes gives up and reopens admission, so held calls never time out. An update that meets a lifecycle change waits for it instead of failing.

## 0.88.0

- A plugin connection's call that cannot write the agent workspace no longer takes the workspace writer lease or refuses pending agent work. Before, every `tools.invoke` from a connected plugin (a voice listener's side coach, for example) failed with "Agent has pending or running work" whenever the agent had a turn queued or running. A call still takes the lease, unchanged, when its plugin has a writable operator folder on any service (the only way its containers can write the workspace, a shared or additional workspace or another granted root) or when it saves an `output` artifact; the workspace mount itself is always read-only.

## 0.87.0

- Telegram messages fold quote lines: consecutive lines starting with `>` render as one tap-to-expand blockquote, so a brief can keep supporting detail collapsed. `ezenciel-agents-message --help` now lists the Markdown Telegram renders.

## 0.86.0

- An admin fault channel for isolated agents (#392). `ezenciel-agents-message --admin --receipt <receipt ID>` reports a failed plugin invocation to an operator-configured Telegram chat (`EZ_ADMIN_TELEGRAM_BOT_TOKEN`, `EZ_ADMIN_TELEGRAM_CHAT_ID`, `EZ_ADMIN_AGENT_NAME`, all three or none, in the relay's private env file). The relay renders the message from its own receipt of the invocation, so the agent chooses neither the text nor the recipient; `ez` prints `ez receipt: <id>` when a plugin call fails, or `ez receipt: none (...)` when the relay stored none. One message per receipt; a failed send exits non-zero with "Admin fault NOT delivered" and can be sent again. Unset, the command fails and never falls back to the owner chat. New `docs/event-woken-desk-agent.md` describes an isolated, event-woken agent with a read-only plugin preflight.

## 0.85.0

- The updater accepts Library 0.1.0-beta.24 (#394). Its only deployment change is the `workspace: true` read-only mount, which the additive-routes rule refused on every installation. A named reviewed migration, `library-workspace-mount-v1`, admits exactly beta.23 to beta.24 with that one difference; a workspace mount stays unaccepted for any other update.

## 0.84.0

- Plugin containers learn the workspace root (#390). A service that declares `workspace: true` gets `EZ_AGENT_WORKSPACE` set to the absolute path of its read-only workspace mount, in its Compose service environment, so every command container and long-running service of that service sees the variable exactly when it has the mount. A plugin that accepts a file path can resolve it and refuse anything outside that root. Services without the mount, and plugins that do not declare the key, are unchanged.

## 0.83.0

- Plugin output keeps multibyte characters intact (#386). Child output and broker frames were decoded one chunk at a time, so a character split between two pipe or socket chunks (an en dash, an accented letter, an emoji) came back as U+FFFD: in plugin command output, in plugin stdin sent through the isolated broker, and in the run request a host executor reads. Each stream is now decoded once; byte limits are unchanged.
- Plugin size limits stay as they are (#385, owner decision). Broker stdin and command output remain capped at 1 MiB each; a plugin command that takes a larger file accepts its workspace path and reads it through its `workspace: true` read-only mount.
- Run telemetry reads Antigravity (#387). An `agy` run now records its model, token counts (native total, or per-step sums if the run ends early), tool calls with their durations, and a failed result's category, as Claude and Codex runs do; before, it recorded no telemetry.
- arm64 images build again (#389). Since 0.81.0 the relay image ran Antigravity's linux-x64 CLI during the build, so an image build on an arm64 Docker host (Apple silicon) failed at that step and agents there could not update past 0.80.0. Antigravity publishes no linux-arm64 CLI, so arm64 images now ship without `agy` (not selectable in an arm64 relay); amd64 images are unchanged.

## 0.82.0

- Old update backups are pruned again (#382). Each completed update already kept only the newest completed job's backup per target, but on a long-running agent every cleanup stopped at its first error: an early main update had copied the agent workspace into its backup, the agent had made some of those directories read-only, and removing them failed with `EACCES`, so no later backup was ever removed (one agent had kept about 90 GB of superseded plugin volume backups). Cleanup now restores owner write on a backup's own directories before removing it, and a backup it still cannot remove is reported per job in the update's `cleanup.failed` (and logged by the supervisor at start) instead of stopping the rest. A failed or rolled-back job newer than its target's newest completed job now keeps its backup; job records are never removed.

## 0.81.0

- The agent changes its own AI when asked (#380). Inside a turn, `ezenciel-agents-ai select` switches the AI of that turn's conversation from its next message: the owner's Telegram chat, or the private Slack/application channel or thread the turn came from. Same client and provider keep the conversation's history; another client, login or provider starts a new conversation there (files kept, no closing turn for the old one). Several switches in one turn work; reply-only, external, task and foreign-epoch turns are refused. `ez --help` lists `ai` among the native commands so the agent finds it.
- Telegram is simpler (#380). The menu is New conversation, Work status and Scheduled tasks. The Choose AI card, `/settings`, `/chats`, `/rename`, the conversations list and archive/restore are removed; earlier conversations keep their queued work but are no longer listed. `/ai` only shows the current AI. Slack 0.1.0-beta.9 removes its `!ez ai` controls to match.
- Antigravity (`agy`, alias `antigravity`) is a selectable engine again (#379). It takes the prompt as stream-json on stdin, reports its conversation ID in `init` and resumes with `--conversation`; isolated agents keep its login under `control/cli/agy`, auto-update is off, and the relay image pins `agy` 1.5.16 (linux-x64). Specific models come from the owner-curated `control/ai-models.json`. Mid-turn steering is not wired for `agy`; follow-up input queues.

## 0.80.0

- Tell scheduled preflight checks when their tick began (#377). Each check of a scheduler tick now receives the tick's start as `EZ_PREFLIGHT_SINCE` (ISO 8601) in its command container; a manual `schedule trigger` passes its own request time. A plugin may let the checks of one tick share one provider observation made at or after that instant, never an older one. Core still reads and caches nothing; schedule receipts and the `changed` fingerprint are unchanged. With GitHub plugin `0.1.0-beta.9` the checks of one tick on the same Project read it once (container QA on the Stocks board: six checks went from six reads in 34.7 s to one in 7.5 s). Plugins that ignore the variable behave as before.

## 0.79.0

- Follow-ups from the 0.78.0 reviews. A plugin workspace lease held by a dead plugin call is reclaimed 35 s after its last write instead of 60 s (a plugin call's own timeout plus its kill is about 32 s), so an owner's next message waits less after a killed call; a live holder is still never reclaimed. A tap on a different `/ai` button after a redraw replaced it redraws the card instead of saying the menu expired; a double tap on the same button, unknown buttons and forged buttons still read as expired. A process record stranded by a kill between the two removals of a recovered claim is swept after a day with the other settled run files. The host executor's persistent-failure exit is documented as ending the whole executor, as every throw did before 0.78.0. Tests now cover the "More models" page, a same-run-id claim after a failed cleanup, the late-tap redraw, the lease window boundary and the stranded-record sweep.

## 0.78.0

- Recover from full-disk and killed-process states without a human (#372, #373). On 2026-11-20 a full host disk crashed the host executors and killed an isolated executor container; the restarted supervisor then never relaunched it, because run records bound to the dead container looked like live work, and every run failed for about five hours with "Host CLI executor is offline". Fixed at the owners: a run record whose process record names a container that no longer runs, or whose process record is unreadable, no longer blocks the relaunch. Lock and claim files (`worker.lock`, `supervisor.lock`, `.process.json`) are written whole, and an unreadable one is treated as ownerless, so a write cut by ENOSPC no longer crash-loops the supervisor or executor. A failed event or heartbeat write is logged and no longer exits the host executor and kills every running turn; a failed write ends that run cleanly, and a client whose run has neither a request nor a claim left and no exit event ends its watch after 15 s. A failed Telegram update handler no longer stops polling for good. At relay start, host runs that no relay watches are cancelled (the dead `Scheduler.recover` is removed). A `control-state.lock` left by a killed holder expires after 30 s instead of failing every scheduled run start. A plugin command whose receipt cannot be written returns its real result with `receiptError` instead of reporting an executed command as failed. Day-old result and control files of settled host runs are swept when the executor starts. A container worker that answered its heartbeat survives an unexpected supervisor failure (the successor adopts it, as on reload); a stop, a confirmed exit or an unproven start still stops it. A plugin workspace lease now names its command container, and a dead holder's lease is recovered once Docker no longer has that container. A scheduled preflight that fails transiently keeps its occurrence due and is retried each minute for up to five minutes before the occurrence is skipped. Only a definite "no such container" now reads as gone: a Docker failure keeps a run record live and fails the supervisor instead of letting it remove the lock of a live worker, a plugin workspace lease is reclaimed only 60 s after its last write, about five seconds of consecutive failed claim passes make the host executor exit so the supervisor restarts it, and a failed cleanup removal no longer leaks the foreground lane.
- Make `/ai` one tap (#374). A model or effort tap applies at once and the card shows again on the new choice with a receipt line; the engine and account rows sit behind "Engine and account", and a list of more than eight models shows its first six (plus the one in use) with a "More models (N)" button for the rest. A common switch takes one tap instead of three or four plus Apply. The same-engine-keeps-history and other-engine-starts-fresh rule is unchanged.

## 0.77.0

- Start queued input while schedule preflights run (#367). The relay awaited each due schedule's plugin preflight before starting queued work, so an owner or application-channel message waited behind slow preflights (Stocks, 2026-11-18: four GitHub project preflights of about 38 s each at every quarter hour held a Telegram message for over two minutes). The schedule tick now runs single-flight in the background; queued runs start at once, and runs the tick creates start on the next one-second pass. `stop()` still waits for an in-flight tick.
- Rebind the isolated plugin broker when the host replaces `host-executor.json` (#368). The broker reads that file through a single-file bind mount, so a host writer that replaced it atomically (an installer, a pin approval, an operator script) left the broker on the old copy, refusing every command of a newly pinned plugin until someone recreated it by hand (Quarre, 2026-11-17: all voice calls failed for 2 h 20 min). The host update supervisor now checks the file every 5 seconds; when it changed and the broker still reads an older copy, it recreates only `plugin-broker` on its running image after the full-turn drain and verifies the readback. The pin refusal now says the broker may hold an older copy. Operators no longer need a manual recreate step.
- Keep a schedule occurrence due when its preflight fails during an update pause (#370). An update or broker rebind recreates `plugin-broker` while holding admission; a schedule preflight waiting on it failed as unavailable and its occurrence was skipped until the next trigger. While the pause holds, the tick now leaves it due and a later tick retries it.

## 0.76.0

- Steer Codex chat mid-turn (#365). A follow-up sent while a Codex chat turn is running now reaches that turn, as Claude's has since 0.75.0. Codex chat runs as the native `codex app-server` session that scheduled runs already use, in the conversation's own Codex home, resuming its thread. Steered input reaches the active turn through `turn/steer`, and when no turn is active it queues as before. A chat still ends after its one requested turn, so persistent goals stay with the scheduler. Codex chat login rotation now advances on a usage limit, because the session reports typed quota events. The session also runs the host `codex` resolved by the executor, never the package bin on the job PATH, which closes the same gap for scheduled Codex sessions.
- Record the client's own error text for a failed run (#365). When stderr is empty, a failed Claude run now records Claude's error result (for example a usage limit or authentication failure) in its failure evidence, instead of only `Executor exited with code 1`. The text is redacted like other failure evidence.

## 0.75.0

- Steer a running turn with mid-turn owner input from every channel (#363). Before, a follow-up sent while the agent was still working on the same conversation queued a second turn, which produced a second reply. Now it reaches the running turn, and the agent answers both in one reply. This works in native Telegram and in application scopes (Slack, the Telegram plugin, web apps). Claude runs keep their input open (`--input-format stream-json`) until the turn's result, and Claude Code folds the new input in at its next step. The input steers only when it belongs to the same conversation, session and AI. Otherwise it queues as before. The steered run records `steeredInto`, ends with the turn that absorbed it, and application snapshots expose `steeredInto`. Isolated host executors receive it through a claim-and-acknowledge file request, so input is either steered or queued, never both. Task, scheduled, contact-event and session-close runs are unchanged. Codex chat does not steer yet; its input queues as before.
- Rotate chat turns across an engine's Claude or Codex logins. A chat or application turn whose login hits a usage limit now moves to the engine's next registered login in the same run, after the saved setup and its fallbacks, instead of failing. The host executor accepts any owner-provisioned login of a saved setup for these turns, as it already did for scheduled runs.

## 0.74.0

- Resume the Claude conversation after a login fallback (#361). A chat or application turn that fell back to another Claude login (for example at a usage limit) started a new, empty native session, because Claude transcripts live under each login's home and core kept one native session per login; a Slack thread could lose its history across three logins. Claude logins of one conversation now share its native session: before a resumed Claude launch, core copies the newest transcript of that session (and its session-side files) from the agent's other Claude homes into the current one. Credentials and configuration never move. Codex logins and other clients keep their own linked sessions, since their native formats are not portable. Conversations that already split before this release resume the conversation's original session, not the later linked ones; there is no migration.

## 0.73.0

- Rotate scheduled runs across every registered Claude or Codex login (#356). Each scheduled model step now starts after the last account selected for that client and tries the eligible accounts in round-robin order, skipping any in a known quota cooldown; the rotation is shared by all scheduled tasks and survives relay restarts. Accounts are registered once with `ezenciel-agents-ai profile add --cli claude|codex` and existing credential homes join the pool in place, so a task no longer exhausts one login and stops while others sit idle. Account pins in saved fallbacks collapse into their model step, and run evidence records the login actually used.
- Simplify the owner `/usage` report (#357): email and profile on one line, a blank line between accounts, one plain line per quota window, status beside the affected account, and a small browser label on setup-token rows whose email or quota comes from a browser login.
- Fall back to the agent default in private application chats (#358). A Slack channel or thread that selects an AI other than the agent default now tries the distinct, compatible agent default after the owner's saved chat fallback chain on a supported native rejection, in the same run and reply scope; the channel keeps its own selection. Linked native sessions are bound to their provider, so a provider change starts a fresh session instead of reusing another provider's.
- Trim disposable caches after scheduled Codex runs (#359). Each scheduled Codex run left downloaded plugin catalogs, app tool caches and plugin packages in its private home, about 5 GB a day on a busy agent. Core now removes those cache paths under the bound run home once its native process exits, after checking the resolved paths, and keeps transcripts, native databases and run configuration. Homes created before this release and forcibly killed workers are not cleaned automatically.

## 0.72.0

- Move the relay image's pinned Claude Code client from 2.1.286 to 2.1.322. Claude's model catalog now lists Fable 5.2 with a minimum client of 2.1.290, so the `fable` alias on the old pin cannot reach it. The new pin also handles `/usage` locally, which the 2.1.286 client was not verified to do. Saved `fable`, `opus` and `sonnet` choices are unchanged: aliases follow the installed client.
- Restore the full owner `/tasks` list. The table from #342 cut task names to 14 characters and failure reasons to 80, and moved each task's schedule, engine path and prompt preview out of the list, so the list could no longer be read. `/tasks` is again plain text with one block per task (state, frequency and timezone, next run, last result, engine path, prompt preview); a failed last run now also shows its redacted reason (first line, up to 200 characters). A list longer than one Telegram message is split between tasks, never inside one. `/tasks N` keeps the aligned Telegram HTML detail view. The `/usage` and `/status` changes from #342 are unchanged.
- Register the Slack plugin in the public plugin catalog (docs only), which the shared trusted publisher requires before ez-slack can publish through CI.

## 0.71.0

- First release numbered `0.N.0` (see docs/releasing.md, Release numbering); it supersedes `0.1.0-beta.70`.

- Accept any file a person sends in chat, not only PDF, images and `.txt`/`.md`. Telegram and application channels (Slack, web) only store the file privately for the agent to open with its own tools, so a type allowlist meant every new format (HTML, docx, xlsx, csv, zip) needed new code, and an `.html` file was refused because its name did not end in `.txt`/`.md`. The one limit now is 10 MiB plus a refusal of programs and operating-system scripts (`.exe`, `.sh`, `.bat`, `.ps1`, `.hta`, `.jar`, `.dmg`, `.so` and similar names, checked on the name staging uses, and ELF, Mach-O, PE or `#!` content that is not plain text). Source files such as `.py` or `.js` are accepted as text. Telegram replies with the reason instead of the retry hint. Formats core does not recognise are staged as `type: file` and the agent is told where it is; PDF, image and video handling is unchanged, and any UTF-8 file (`.html`, `.csv`, `.json`) is now staged as `type: text`. Restricted correspondence and task attachment reads, which do parse files, keep the strict list.
- Make the owner `/usage` reply tell the truth about each login. A login the client reports as logged out now shows 🟠 `Logged out · needs a new login` instead of the same grey `no limit data returned` as a healthy setup-token login; a setup-token profile is tagged `token login`, keeps showing its home's saved email in private chats (it used to lose it), and its limits are read with the home's own browser login when it keeps one (a token can only run models, so `/usage` had nothing for it); a default login with no credential file is left out and named in one `Hidden (no login)` line. Rows are shorter (`7d all`, no `resets` word, no per-row `(UTC)`) so a phone no longer wraps them. It reuses the existing auth status, with no new state or setting.
- Make the isolated plugin broker's Docker health probe nearly free. Compose ran a fresh Node process in the `plugin-broker` container every 2 seconds just to check that the broker socket exists, which cost about 0.1 CPU-seconds per probe, roughly 5-8% of a core per isolated agent, so a host with several agents spent a visible share of its CPU on health checks. The probe is now the shell test `test -S "$EZ_PLUGIN_BROKER_SOCKET"`. It still reports unhealthy when the socket is missing or the path is not a socket. The 2 second interval, 30 retries and 5 second start period are unchanged, so broker readiness during updates is as fast as before and no newer Docker or Compose is needed. Only the `plugin-broker` probe in `compose.yaml` changes; the relay probe, plugin service probes and shared worker probes are untouched. This is a `compose.yaml` change, so agents need core 0.1.0-beta.70 or newer to take it automatically: earlier updaters refuse any compose difference, and beta.70's gate ignores healthchecks (#336).

## 0.1.0-beta.70

- Make Choose AI one card that edits itself instead of a chain of messages. It shows the current choice, up to three other recent choices (one tap applies), then engine, account (when a client has several logins), model and reasoning-level rows. The rows only move a draft, and a line says whether Apply keeps the conversation's history or starts a new conversation (the existing rule for a changed client, provider or auth profile). Apply saves through the same validation and the card becomes a receipt; Refresh reloads the catalog. The account and engine prefixes in catalog model names (`claude3 · claude · opus`) now show as their own rows, so switching account is two taps instead of about five. Model lists over nine page in place, and the saved choices, validation and `ezenciel-agents-ai` are unchanged.
- Finish the GitHub release inside the shared npm beta dispatch. After npm readback verified the exact version, `latest` tag and tarball digest, publication still ended by hand: someone had to publish the staged draft, upload `SHA256SUMS` and attach the readback receipt, and finished releases differed (some had `publication-receipt.json`, others did not). A new `finish` job in `.github/workflows/npm-beta-shared.yml` now runs only after the publish job succeeded, with `contents: write` and `actions: read` and no OIDC. Before its first write it checks that the draft is still the dispatched prerelease, that `v<version>` identifies the source commit, that `candidate.tgz` still has the published digest and that the readback receipt is the complete record of this dispatch. It then uploads `SHA256SUMS` (`DIGEST  candidate.tgz`) and `publication-receipt.json`, publishes the draft as a prerelease that is not marked latest and reads the release back. It never repeats the npm publish and never replaces or deletes an asset. Re-running a failed finish job continues from the release's state, and a finished release is a no-op. Plugins pin the shared workflow by commit, so they get this when they bump that pin; the caller needs no permission change.
- The core beta publisher now also requires the `upgrade-from-release` CI job on the release commit, matching main's branch protection.
- Number future releases `0.N.0` and their private candidates `0.N.0-rc.M`, where N is the next integer after the package's last published counter. Under SemVer a legacy `0.1.0-beta.N.rc.M` sorts above its own `0.1.0-beta.N`, which needed a special updater rule; `0.N.0-rc.M` sorts below `0.N.0`, so plain ordering applies. The new scheme is accepted in addition to the old one, which keeps working unchanged: the updater, the shared npm publisher, local QA staging (`scripts/stage-qa.mjs`), RC image labels (`ezenciel-agents-install build --label`) and the upgrade-from-release CI check handle both, any `0.N.0` is newer than any `0.1.0-beta.*`, and the legacy RC rule is unchanged for legacy versions. Because every release now bumps the minor version, automatic updates treat a move between `0.N.0` releases, or between one and a legacy beta, as compatible; other pre-1.0 packages keep the same-minor rule, and a state-breaking release is still refused by the `ezRelease.stateSchema` check. A stable-only update policy excludes legacy betas and `0.N.0-rc.M` candidates but follows `0.N.0` releases, which carry no prerelease tag. Upgrade note: updaters in `0.1.0-beta.69` and older refuse an automatic update to `0.N.0` (their compatibility rule requires the same minor; an explicit `prepare`/`apply` works), so the first release containing this change must be published as `0.1.0-beta.70` (its candidates use `0.1.0-beta.70.rc.M`); `0.71.0` is the first `0.N.0`, published once the agents have taken beta.70. Plugins should adopt `0.N.0` once their agents run core `0.1.0-beta.70` or newer and their publish caller pins a core commit with this change.
- Make the shared npm beta publisher finish in one dispatch. After npm accepts a package, the registry can take minutes to list it, but readback gave up after about 15 seconds with `Publication unresolved`, so the release had to be reconciled by hand. It now polls the registry for just under 10 minutes (5 s growing to 30 s waits), still never repeats the publish, and fails closed if the exact version, `latest` tag and tarball digest are not verified in that window; a tarball with a different digest still fails at once. Validation also stops failing with `HTTP 404 while reading release evidence` because a draft release has no Git tag: after every other check passes it creates `v<version>` at the verified source commit with one POST, never moves or rewrites an existing tag, and fails if one points elsewhere. Plugins pin the shared workflow by commit, so they get this when they bump that pin at their next release (see `docs/releasing.md`).
- Make the owner `/tasks` list a table. It is now Telegram HTML: a title, a **Needs attention** block only when a task's last run failed (with the redacted reason) or it waits for quota, then one fixed-column row per task: number, task with its running (▶), queued (◌) or paused (‖) state, short schedule, time to the next run and the last result (✓ ✕ ⊘). Numbers keep the alphabetical order `/tasks N` resolves, and a list over 40 tasks is split into several messages, each with its own table. The instruction preview, engine path and UTC times moved to `/tasks N`, which is now an aligned block (schedule, next with time remaining, last with age, failure reason, engine then fallbacks) followed by the instructions. The read-only schedule view carries the failure reason and quota wait it already read from the run ledger.
- Make the owner `/status` reply carry details. It is now Telegram HTML: a headline (🟢 idle or running, 🟡 N need attention, 🔴 host transport unavailable), then **Work** with one row per queued or running item (task name, or a short message preview in private chats only, plus engine, age and quota wait), **Needs attention** (failed and unconfirmed deliveries with the oldest age, blocked external runs, unavailable event sources), **Recent failures** from the last 24 hours with the first line of the redacted reason, and **System** as an aligned block with one plugin per line. Stop, cancel and retry buttons show only when the snapshot has something to act on. The "Scheduled limit" and "Controls" lines are gone. Nothing new is stored; `RunStore.deliveryProblems()` exposes the failed and unconfirmed send times that `deliveryStatus()` already counted.
- Make the owner `/usage` reply easier to scan. It is now Telegram HTML: a summary line, then one bold title per login (the email in private chats, else the login name) with a monospace block of windows, sorted worst first with a status icon (🔴 blocked or under 20% left, ⚪ unavailable, 🟡 under 50%, 🟢 ok). Reset times are relative only (the UTC clock is gone); Claude's reset text is still the client's own. A long reply drops whole logins from the end instead of cutting inside a tag.
- Let a main upgrade change Compose healthchecks and comments without a separately reviewed migration. The installed updater compared `compose.yaml` byte for byte (apart from two purpose/isolation bindings), so any probe tweak, even a comment, made every agent refuse the release. It now ignores comments, blank lines and each service's `healthcheck:` block; service, volume, privilege and environment changes (including a new service named `healthcheck`) still require a migration. A probe runs inside its container with that container's privileges; like `docker/healthcheck.mjs`, its strictness is reviewed as code, not gated as deployment. Because the installed updater runs the check, this takes effect for upgrades from this release onward: a compose probe change (such as the plugin broker probe in #330) must ship in a later release.
- CI now upgrades a throwaway agent from the published release to every PR with the published release's own updater (`pnpm upgrade:check`). That updater gates and prepares real upgrades, but tests only exercised the branch's updater, so incompatibilities surfaced on deployed agents. The check runs eligibility (including the compose gate), the candidate install and version probe, and whatever steps that release runs against candidate code, then stops before the image build. Control state is written by the published release, so once a release with the control-state probe (#333) is `latest`, the candidate must read it. Only the `latest` updater is covered; agents still on older releases are not.
- Show the saved Claude sign-in email beside its profile label in private owner `/usage` reports, including when usage is unavailable. Group reports and setup-token bindings keep generic labels; only the validated email is read from existing account metadata (#334).
- Show the Codex account email beside the login name in private owner `/usage` reports, as saved Claude emails already are. The email comes from that home's `codex app-server` (`account/read`), so Ez never opens the credential file; it appears even when limits are unavailable. Group reports, API-key logins and invalid values show the login name alone.
- Stop a main upgrade before anything is stopped when the candidate cannot read the agent's existing control state (#332). Previously the candidate host exited at startup, after services had stopped, and the job rolled back with only `Host transport failed to start`; an agent holding a retired engine in its saved state went through that on every release. The updater now has the candidate read `control-state.json` read-only before the image build and fails the job with `control-state=unsupported` or `control-state=unreadable`, never the state text. The probe runs in the supervisor already installed, so it protects upgrades from the release that ships it. Other startup failures still report the generic message.
- Stop rewriting an agent's `AGENTS.md` during setup and upgrades. Two one-time migrations (the `ez tools` footer retirement run by update binding, and the `ez shared guidance` block strip) wrote the file through a mode-0600 temporary file and a rename. That replaced the file's inode, so its earlier mode and any ACL were lost: after one upgrade the Library container's user could no longer read `AGENTS.md` and Library sync failed on three agents until a read ACL was restored by hand. Both blocks were retired from every deployed agent long ago, so the migrations now do nothing and are removed; `AGENTS.md` is written only as the initial seed. A test pins that activation, rollback and workspace initialization leave an existing `AGENTS.md` byte-identical with the same mode and inode.
- Upgrade note: an agent still running an earlier release runs that release's updater against this package, which no longer contains `src/agent-guidance.ts`. Its guidance step fails once, logs `Workspace guidance replacement failed; upgrade continues`, and the upgrade proceeds.

## 0.1.0-beta.69

- Probe plugin and shared-worker containers every 10 seconds instead of every 2. Each probe starts a process inside the container, and on a VM with 27 containers probing every 2 seconds those starts cost roughly 1.4 CPU cores (about 0.12 CPU-seconds per Node probe, so an idle Library container spent about 6% of a core on its health check alone). Retries drop from 30 to 6, so a failing service is still reported unhealthy after about 60 seconds. A started or updated plugin is reported healthy up to 10 seconds later than before; the updater's 90-second `--wait-timeout` is unchanged. The relay's own 10-second check is unchanged, and the plugin broker keeps its 2-second check. An installed plugin keeps its old probe until it is next started or updated (its Compose file is regenerated then), and an existing shared embeddings worker keeps it until that worker is recreated.

## 0.1.0-beta.68

`0.1.0-beta.67` was prepared and run on one deployed agent. Its CI publish run was cancelled, but npm accepted the package a few minutes later (published 2026-11-06 09:30 UTC, with no git tag or GitHub release); its changes are released here, again, as beta.68 with the fix below.

- Fix the host update supervisor never starting again after a reboot. It treated any live PID in `updates/supervisor.lock` as the lock's owner, but after a reboot that number can belong to an unrelated process, so every start failed with `Supervisor already running` and the service manager restarted it in a loop while the host executor stayed offline. The owner now counts as gone when its PID does not exist, or when the heartbeat written under that PID (every second, in `updates/supervisor.json`) is older than the 10 seconds `requireSupervisor` treats as offline. A live PID without a heartbeat of its own is still the owner. An installed supervisor loads its active package, so a deployment gets this fix with the update to this release and an already-stuck one needs `updates/supervisor.lock` deleted once ([#327](https://github.com/jdorado/ez-agents/pull/327)).

- Let the owner's agent decide what a restricted task worker's report reaches the owner (#324, merged after beta.66 and first released here). A worker `report` or `complete` no longer makes core send a message into the owner's chat. It saves the text on the task record (the latest 20, readable with `ezenciel-agents-task list`), returns `{recorded: true}` instead of `{queued: <outbox id>}`, and queues one wake run in the owner's active chat session, at most one queued wake per task. Customer-facing `send`, any-conversation tasks and application tasks are unchanged. Beta limit: no live relay run with a real worker report was done for this change.
- Fix main and plugin updates failing with `ENOENT ... lstat .../command-invocations/<id>.json` while plugin calls run. When the update drain cleared the lease of a call that had just exited, it removed the file without tolerating that the call's own release had already removed it, so the job failed and the old version kept running. The cleanup now ignores a lease that is already gone. Other lease checks, including a stop that outlasts the drain grace, are unchanged.

## 0.1.0-beta.66

- Keep restricted messaging on a separately audited Codex binary in managed Docker images. Interactive Codex updates can proceed while restricted tasks continue to use the pinned 0.164.0 binary for version checks, model discovery and execution. Host executions still require the audited version on PATH. ([#323](https://github.com/jdorado/ez-agents/pull/323))

## 0.1.0-beta.65

- Add an owner-only `/usage` Telegram command that shows each saved Codex and Claude login's provider limits: percent left and reset time per window, plus quota-block state from setup health. It lists the default logins and every named profile in one reply and starts no agent turn. Codex is read through `codex app-server` (`account/rateLimits/read`) and Claude through the local `claude -p /usage` command, which spends no model tokens. Each client runs with its own bound home and nothing is stored; the reply carries only percentages, clocks, scope names and short status words, never tokens, account identifiers or raw native output.
- Let the host approve the workspace owner's non-root UID and GID for a specific plugin revision and service. The plugin and its one-shot clients can read owner-only files through the existing read-only workspace mount. Docker preserves ownership on migrated private volumes. ([#322](https://github.com/jdorado/ez-agents/pull/322))

Beta limits: the default Codex and Claude logins of a host-capable agent are the host's own login, which the relay container may not be able to read, so those lines can show an error; isolated agents and named profiles are read from their own home. `claude -p /usage` was verified as a local, no-token command on Claude 2.1.293, 2.1.294 and 2.1.296, but not on the 2.1.286 that the relay image pins; on that client the Claude lines may show `usage unavailable` or `no limit data returned`, and a client that does not handle `/usage` locally would send it to the model as a small turn. Claude logins that use a `claude setup-token` token or an API key may not be allowed to read usage and then show `no limit data returned`. Token usage statistics and Codex credit balances are not shown. While the reply is built, up to 20 seconds when a client hangs, the bot answers no other message. The command was run live against the default Codex and Claude logins on a Mac, not against named profiles or an installed relay.

## 0.1.0-beta.64

- Stop copying the agent workspace and native client state into main update backups. Rollback restores code and configuration only, so the copies in `tools/updates/<job>/backup/` were never restored, yet on an agent with heavy scheduled work they reached tens of gigabytes per update. The updater's cleanup could not delete them either: the agent makes finished task folders read-only and the copy kept those modes, so removing the older backups failed with `EACCES` and one host's disk filled up. The backup now keeps only the small deployment files. ([#318](https://github.com/jdorado/ez-agents/pull/318))
- Remove superseded relay images after a main update. Each update builds an `ez-upgrade-<hash>` image that nothing removed. The updater now records the image on its receipt and, after a successful update, removes the images recorded by that agent's other finished updates; an image a container still uses is skipped, and a failure never turns a successful update into a rollback. The tag hash now includes the deployment directory, so agents sharing a Docker daemon never share, or remove, each other's images. ([#319](https://github.com/jdorado/ez-agents/pull/319))
- Keep healthy restored plugin containers during updater recovery. A plugin already restored, running and healthy after a rollback health timeout was stopped and restarted again and could stay in `recovery-required`. Recovery now keeps containers only when every declared service is running, healthy and on the saved revision's image; missing, unhealthy or unverifiable services follow the normal replacement path. ([#312](https://github.com/jdorado/ez-agents/pull/312))
- Show installed plugins in `/status` for isolated executors. A fresh executor heartbeat correctly carries no plugin list, which made `/status` print `Plugins: unknown` even when the broker's generated inventory listed them. Isolated deployments now always read that inventory; host-capable deployments keep the heartbeat. ([#314](https://github.com/jdorado/ez-agents/pull/314))
- Silence Docker Compose progress and warnings on host plugin calls. With Compose v2 on a host executor, every plugin call printed three Compose lines on stderr into the agent's tool output. The call now runs quietly; Compose errors and the plugin's own output and exit code are unchanged. The isolated broker (Compose v1) is untouched. ([#316](https://github.com/jdorado/ez-agents/pull/316))

Beta limits: an agent on beta.63 or earlier still runs its old updater for the update that installs this release, so that one update still makes the old state backup (needs free disk of about the size of the agent's native state). Backups and `ez-upgrade-*` images created by earlier versions are not tracked and are not removed: delete the `backup` directories of finished updates under `tools/updates/` once (as root where task folders are read-only) and remove old images with `docker image rm`. The quieter plugin calls were not run live against Compose v1 or a Compose v2 without `--progress`.

## 0.1.0-beta.63

- Continue to the next saved setup when a Claude login rejects authentication before any work. Claude ends a typed `authentication_failed` (or provider) rejection with a `success` result flagged `is_error:true`. Earlier versions kept only usage-limit rejections through that envelope. They classified the attempt as `uncertain` and stopped the chain, so the run failed with `Native result failed: success` without trying the remaining saved logins or engines. A login or provider rejection after work began, access denial, unknown errors and competing stop reasons still stop the chain. ([#315](https://github.com/jdorado/ez-agents/pull/315))

Beta limits: a logged-out login still counts as available when every other saved setup is at its usage limit. In that case the occurrence fails instead of waiting for a reset. Log the profile back in (`ezenciel-agents-ai profiles` shows its status) or remove it from the fallback chain.

## 0.1.0-beta.62

- Run root administrator commands as the owner of the control directory. `ezenciel-agents-application`, `-owner`, `-source`, `-schedule` and `-ai`, run as root inside the relay container (`docker compose exec relay …`), now switch to the user that owns the control directory before writing, as `-schedule` already did. Before this, they could leave `control-state.json` or `event-sources.json` root-owned and unreadable by the relay, which locked out owner checks or event sources. (`application-bindings.json` was already protected in 0.1.0-beta.61.) The application command reads `--token-file` before switching, so the token file may stay private to root. As root, a missing control directory is now an error instead of a root-owned directory. A file an earlier root run already left root-owned still needs one `chown` to the relay user. ([#308](https://github.com/jdorado/ez-agents/issues/308), [#310](https://github.com/jdorado/ez-agents/pull/310))

## 0.1.0-beta.61

- Add scoped application tasks (version-5 grants) for applications that keep their own conversation records, such as SMS or voice outreach. One owner approval covers a declared batch of up to 1,000 scope IDs on one application channel binding, with owner-set caps within core ceilings (8 outstanding, 60 runs and replies per hour, 1,000 total; the total revokes the grant). Each scope runs as its own restricted task. ([#304](https://github.com/jdorado/ez-agents/issues/304))
- Applications start or resume a scope's task with `POST /v1/task-events` `{eventId, scope}`. Event IDs are idempotent and remembered in the grant; scopes without an active grant are refused and recorded, never routed to the owner. Replies go to that run's application inbox. ([#303](https://github.com/jdorado/ez-agents/issues/303))
- Scoped grants can include installed `taskScope` read and write commands. Core fills the run's `{scope}` and passes a 60-second scope token in `EZ_PLUGIN_CONTEXT`; the application backend verifies it with `POST /v1/task-scope`, and revocation, expiry or the end of the call invalidates it. ([#301](https://github.com/jdorado/ez-agents/issues/301))
- A scoped grant can name a read capability as its context source. Core fetches it fresh before every run, fails the run if the fetch fails, and records the fetch receipt. ([#302](https://github.com/jdorado/ez-agents/issues/302))
- Isolated executors now run restricted task capabilities through the plugin broker, which resolves the run's capability lease with the relay. Existing channel queries therefore also work under isolation; file capabilities remain host-only.
- Run the upgrade's Codex version lookup under the candidate's pinned pnpm. Outside the candidate directory a Corepack shim could fall back to a broken last-known-good pnpm and fail every core upgrade before installation. Agents still on 0.1.0-beta.60 or earlier keep the old updater for this upgrade; if it fails with a missing `pnpm.cjs`, run `corepack install -g pnpm@10.30.3` as the supervisor user and prepare the candidate again. ([#306](https://github.com/jdorado/ez-agents/pull/306))
- Keep `application-bindings.json` readable by the relay when `ezenciel-agents-application` runs as root inside the relay container. Registration, rotation and revocation previously left it root-owned, so every application channel returned 401. A file already left root-owned needs one `chown` to the relay user. Other root-run administration writes are tracked in [#308](https://github.com/jdorado/ez-agents/issues/308). ([#307](https://github.com/jdorado/ez-agents/pull/307))

Beta limits: scoped application tasks were accepted on an isolated agent with a synthetic application plugin and stand-in backend (no real correspondents). Delivery of replies to correspondents and its provider receipts belong to the application. Task runs remain in relay memory, so a restart drops an in-flight run while its event stays recorded; the application continues with a new event ID.

## 0.1.0-beta.60

- Advance the restricted messaging task audit baseline to Codex 0.164.0. Keep the exact-version gate and bounded MCP tool surface; align runtime CI and the host task fixture with the audited baseline.

## 0.1.0-beta.59

- Let a schedule run an installed plugin command directly, with no model and no workspace file: `ezenciel-agents-schedule script register ID --plugin PLUGIN --arg=...` registers `ez PLUGIN ARGS...`, run through the agent's own broker launcher at the plugin's installed revision. Script schedules, timeouts, run records and the no-retry rule apply unchanged. A workspace no longer needs a launcher script to run mechanical plugin work on a timer.
- Make the read-only `evidence` export prove fallback recovery and bound its own history. Each run now lists the ordered setups it tried (latest 50; CLI, provider, login profile, model, effort, quota scope, typed outcome and category, reset time, exit code, clocks, native terminal and opt-in telemetry counts, never prose), and `coverage.retention` states when the relay's memory began, how many terminal runs and outbox items the caps dropped and the oldest retained run, so a gap before the retained cut is bounded by clocks instead of inferred from missing rows.
- Correct `docs/responsive-channels.md`: it still said global managed guidance tells the agent to hand independent work to an immediate scheduled turn, but that guidance left AGENTS.md with the `ez tools` footer in 0.1.0-beta.50. The page now says the delegation hint, and the rule that a scheduled turn runs its work directly, belong to each workspace's own instructions. Documentation only.
- Let a core or plugin update wait briefly for a plugin call that just exited to release its lease, instead of rolling back. A stopped call that outlasts 30 seconds is still reported as stale.
- Reload an isolated supervisor after a core update without holding new turns behind long native work. Executor containers keep running across the reload; the successor adopts the claiming worker and removes retiring generations after their work ends. Host-process workers keep the existing drain.

## 0.1.0-beta.58

Versions 0.1.0-beta.53 through 0.1.0-beta.57 were used only by private QA candidates; this release follows the newest installed candidate (0.1.0-beta.58.rc.1) so it can upgrade in place.

- Add an owner chat/application fallback chain (`ezenciel-agents-ai fallbacks`), captured when work is queued, with the scheduled-fallback safeguards: advance only on typed unavailability, rejection before work or a usage limit, never after cancellation, access denial, revoked authority or an uncertain outcome. Same-CLI logins keep the turn's model and effort, and each login keeps its own native session per conversation.
- Add opt-in per-attempt run telemetry (`ezenciel-agents-ai telemetry on`): reported model, deduplicated token counts, tool counts/durations and error categories with labelled coverage gaps, never prompts, tool data, credentials or costs.
- Make schedule edits safe for queued and running work. `edit` now requires `--expected-revision` and rejects a stale revision. It applies only while the task is idle, or with `--stage` saves the change for future occurrences while queued and running ones finish on their captured settings, including fallbacks and quota retries. Edits, dispatch, trigger, pause, resume and remove serialize on a per-task lock, so a due occurrence cannot land between the check and the write. Edit needs the running relay. A root invocation of the schedule CLI runs as the control directory's owner, so its definitions stay readable by the relay and it cannot follow agent-planted symlinks.
- Hold new native turn admission while a completed or rolled-back core update drains for supervisor reload. Retain queued requests and reopen only after the replacement worker is ready.
- Preserve scheduled fallback handling when a compatible relay upgrade adopts a running native session, including continuation after a terminal usage limit without replaying its work.
- Reuse the last successful same-model native login across scheduled tasks and relay restarts; rotate through configured logins and skip known exhausted scopes until their provider reset.
- Keep scheduled work queued when every saved CLI login reaches its usage limit, instead of failing on each tick. Known resets wake the occurrence; unknown resets back off from 5 minutes to hourly. Codex reports native rate limits, and Claude credits-required responses wait for an explicit retry. `ezenciel-agents-schedule retry [RUN_ID]` and `/retry_quota [RUN_ID]` clear the relevant cooldowns after a manual reset or added credits.
- Add `ezenciel-agents-schedule running [--json]`, a read-only view of queued and running current-owner foreground turns and scheduled runs with their engine, timing and schedule origin. It exports no prompts, messages or native output.
- Restore isolated Codex chat replies: the isolated executor derives the Codex sandbox setting from its trusted deployment environment, never from an incoming job.
- Keep unfinished Claude background work alive in print mode until completion or explicit cancellation, instead of being killed after 10 idle minutes.

Beta limits: live fresh-host/reboot acceptance and live installed-agent QA of the chat fallback chain, run telemetry and safe schedule edits remain pending; they are covered by synthetic relay, CLI and container tests. A Codex chat setup advances only when its CLI is unavailable, so put Codex last in a chat chain. On its first turn, a fallback login's linked session does not see the conversation's earlier native history. Run telemetry and quota-waiting runs live in relay memory and reset on restart; saved-login cooldowns persist. Callers of `ezenciel-agents-schedule edit` must now pass `--expected-revision`, and edit needs the running relay. Publication does not establish an installed-agent upgrade or authorize provider/domain writes.

## 0.1.0-beta.52

- Restore isolated executor startup with existing named volumes and a private, root-owned read-only container binding. Host file ownership and permissions remain unchanged.
- Start a missing isolated executor when native requests are queued, while retaining the live-run drain and single-worker ownership checks.


## 0.1.0-beta.51

- Keep native runs alive during handoff-compatible core upgrades. The retiring executor finishes existing work while its replacement accepts new requests; the relay adopts runs without replay and preserves schedule holds, cancellation and settled delivery receipts. Isolated agents migrate once while idle to a separate, unprivileged executor container; later compatible upgrades preserve its running generation. Older runtimes without the handoff contract retain the full native-work drain.
- Prepare compatible-upgrade workspace and native-client backups before pausing admission or stopping the relay, so large histories do not extend the swap outage. Rollback restores code and configuration without rewinding active native state.
- Make stop requests reach handed-off native work even while its observer is starting. A failed cancellation write leaves the observer active and reports the failed stop request.
- Show paused schedules in `/tasks` and task details with a paused label and no next run. Editing a paused schedule keeps it paused.
- Replace the oldest unused saved AI choice when the saved-choice limit is reached, preserving the selected, default and recently used choices.
- Use the isolated native client's own catalog for AI selection, so available models such as Sonnet appear without relying on a host catalog.

Beta limits: live fresh-host/reboot acceptance and live compatible upgrades during active native work on the VM and Mac remain pending. Synthetic container lifecycle checks and an idle EzStocks OVH private-candidate upgrade passed; these do not establish live active-run or provider acceptance. Publication does not establish an installed-agent upgrade or authorize provider/domain writes.

## 0.1.0-beta.50

- Share memory across engines through the workspace. New workspaces seed a short `## Memory` note (durable facts in `memory/`, one per file, indexed in `memory/MEMORY.md`); every engine loads `AGENTS.md`, so Codex and Claude read the same files. When a chat conversation is replaced (`/new`, the New button, web app new, or an AI/provider switch), its engine gets one silent turn in that native session to save durable facts; nothing is delivered and the engine decides what to write.
- Drop the managed `<!-- ez tools -->` AGENTS.md footer. The install seed writes one static line ("Tools: run `ez tools list --details`; each plugin's `--help` gives usage."); update binding replaces an existing footer with that line once and otherwise never writes instructions. `ez tools list --details` now prints per plugin `aliases`, `purpose`, `skills`, `skillReads` and one `example` call (optional manifest `example`, else `<alias> --help`).
- Stop reporting a live plugin call as a stale lease on isolated agents. Leases record their PID namespace; a lease written in the broker container is judged by its call container's running state, so `ez updates apply` no longer refuses during in-flight calls. Apply and recover only queue the job; main activation now drains in-flight calls before switching instead of failing.
- Keep host-capable native runs alive across a graceful relay restart. The stopping relay hands running host-transport runs to the next relay instead of cancelling them; it adopts and watches each run with its schedule hold, concurrency slot and message delivery, and records its exit status. Nothing is relaunched; a run that cannot be adopted or whose outcome is unknown is recorded failed and interrupted, holding its schedule, and a run that fails adoption is asked to stop. Core upgrades still wait for idle native work; isolated agents, crashes and queued work keep the previous behavior.
- Continue a scheduled occurrence on its next saved login when Claude stops at a usage/session limit after work began. The next setup starts a fresh native session with the saved prompt plus one factual line naming the run, stopped setup, its native session and reset time. Only a typed quota rejection the run ended on continues; work after a limit, access denial, other failures, cancellation and unknown outcomes still stop without replay. Attempts record `quota-after-work-began` and each Ez-assigned session ID.
- Stop isolated plugin calls hanging silently before reaching the broker when the caller leaves a socket stdin open (native engine shells, async Node spawns). Pipes and files are still read to EOF; a socket that sends nothing for one second is treated as no input. Remove a uniquely named call container whenever Compose exits non-zero, so a call that stops between create and start no longer strands it in `Created`.
- Advance scheduled work to its next saved login after a typed authentication rejection before work. Recognize Claude API-error metadata without marking analysis started; account/organization denials, hooks, model/tool work and uncertain outcomes still stop fallback. Preserve the saved chain for the next occurrence.
- Let scheduled fallback setups name an owner-provisioned native login profile per setup, with no fixed list length. A quota rejection skips later setups on the same login profile while other accounts stay eligible; model/tool/hook work, access denial, cancellation and uncertain failures still stop the chain.
- Show each scheduled task's frequency and full primary → fallback path (CLI, login profile, provider, model, effort) in Telegram `/tasks` and `/tasks N`.
- Report the exact AI selection error (missing client models, missing model, unsupported effort) instead of a generic invalid selection, without changing the saved choice.

Beta limits: live fresh-host/reboot acceptance, a live host-capable relay recreate during a running native run, two-real-account channel switching and real exhausted-account/provider rejection remain pending. An adopted scheduled occurrence does not advance to fallback setups, and messages a run sends while no relay is up still fail. The conversation close turn is engine-decided and runs only for owner conversations; existing workspaces do not receive the `## Memory` seed note automatically. Plugin manifests may declare `example`; a plugin that does requires core 0.1.0-beta.50 or newer, and older cores refuse that plugin update (manifest validation) and keep the installed version until core upgrades. Publication does not establish an installed-agent upgrade or authorize provider/domain writes.

## 0.1.0-beta.49

- Upgrade compatible plugins while native work continues, draining in-flight plugin calls for activation and preserving rollback. Core updates still wait for idle.
- Keep separate named Codex and Claude native login homes, with account-bound conversations, profile-aware model selection and fail-closed admission.
- Try ordered saved setups for a scheduled task only after a typed failure before work begins. Hooks, model/tool activity, access denial, cancellation and uncertain transport stop fallback; quota rejection skips the same native CLI/provider scope.
- Preserve each scheduled attempt's captured auth profile and admit only the active setup on the host transport.

Beta limits: live fresh-host/reboot acceptance, two-real-account channel switching and real exhausted-account/provider rejection remain pending. Fallback applies to scheduled agent tasks only; OpenCode/Pi/Grok advance only when their CLI is unavailable. The fallback command does not select named profiles, and different credentials do not establish independent quota allowances. Publication does not establish an installed-agent upgrade or authorize provider/domain writes.

## 0.1.0-beta.48

- Skip empty or unchanged scheduled work through owner-configured installed read-only plugin preflight. Invalid or unavailable reads fail closed; saved execution settings and recurring timing remain intact. The bound plugin broker is required.
- Run explicitly registered workspace scripts through the existing native scheduler without starting a model. Preserve registration revision/hash, cancellation, timeout, isolated environment and run receipts.
- Run Claude Code with an agent-bound configuration and native model/effort discovery. Older Claude sessions need `/new`; host login sharing supports OAuth only, and isolated agents log in separately.
- Keep owner channels responsive with configurable scheduled concurrency, default six.
- Expose bounded, sanitized owner run and delivery evidence through native controls.
- Repair transient plugin admission and isolated broker readiness after atomic binding changes; include isolated executor utilities.
- Keep Codex version discovery JSON separate from stderr notices.
- Validate Docker CI against audited Codex 0.160.1 instead of a moving registry tag; managed native version selection is unchanged.
- Read scoped TXT/PDF and JPEG/PNG/WebP attachments through the shared native MCP path. MP4 attachments supply bounded sampled frames to native vision; speech remains in the provider-sourced incoming transcript.

- Add short-lived browser conversation links for explicitly granted restricted discussions, retaining each task’s context and tool permissions.
- Preserve the existing runtime file owner when an administrator replaces discussion application grants, keeping private mode 0600 and preventing restricted task startup failures.
- Forward only the existing broker and delivery socket paths to the trusted task MCP subprocess, allowing scoped browser launch through the isolated installed launcher without exposing a tool registry.
- Audit restricted native tools on Codex 0.160.1 and retain the exact version gate.
- Extend the existing speech renderer with OpenRouter TTS and Ogg Opus/WAV encoding.
- Allow authorized task replies to use core-rendered voice on supporting channels, with post-synthesis authorization and unchanged uncertain-send protection.

Beta limits: live fresh-host/reboot acceptance remains pending. Claude host OAuth login sharing and human voice/media exchanges retain their documented live-QA limitations. Publication does not establish an installed-agent upgrade or activate new schedule gates.

## 0.1.0-beta.47

- Trigger an existing scheduled task manually with its saved instructions, model,
  reasoning effort and delivery settings in a fresh session. Preserve recurring
  timing and prevent overlapping schedule runs.
- Require explicit saved models for scheduled work; reject missing or mismatched
  models before launch. Legacy definitions remain readable for explicit repair.
- Refresh Codex catalogs through the bound native CLI. Managed builds and upgrades
  resolve latest Codex before cache lookup and supersede stale deployment pins.
  Record the concrete native version; restricted correspondence uses audited
  Codex 0.160.0 and fails closed on unaudited versions.
- Keep owner channels responsive while upgrades wait for active work to finish.
- Standardize dependency installs and runtime builds on pinned pnpm.

Beta limits: live fresh-host/reboot acceptance and the Daily Leverage VM smoke
remain pending. Publication does not establish an installed-agent upgrade.

## 0.1.0-beta.46

- Allow private RC/QA candidates to graduate to their matching published beta
  through the existing updater, without permitting a move to an older beta.

- Refresh the isolated broker after plugin upgrade or rollback so status reports
  the resulting installed versions rather than its startup inventory. Preserve
  the previous registry snapshot independently during plugin activation.
  Preserve stopped plugins as stopped when Docker retains a created container.

- Include the existing Telegram runtime/version summary in authorized private
  channel controls so channel status can show the running relay and host versions.

## 0.1.0-beta.45

- Keep owner chat responsive while a scheduled native turn runs. Foreground
  turns and scheduled turns each stay serial, with separate native sessions.
  Host workspace invocations remain excluded until both streams finish.

- Expose the existing immediate scheduling command in bounded managed guidance;
  scope the owner-requested preference to foreground turns and prevent scheduled
  work from scheduling itself again. Upgrade and rollback render the selected
  package's guidance while preserving agent-owned text.
- Support real external agent workspaces and private control directories without
  deployment convenience symlinks, including plugin grants and updater backups.
- Treat a concurrently released workspace lock as busy without adding retries,
  and allow bounded host initialization beyond the former ten-second window.
- Preserve failed native Codex turn diagnostics for channel delivery instead of
  losing the failure when a native turn completes without response text.

## 0.1.0-beta.44

- Let isolated native agents read declared installed plugin skills through the
  existing authorized broker. Discovery supplies literal skill-read commands,
  so tools such as EzStudy work without copying package instructions into the
  agent workspace or rebuilding native context.
- Keep skill reads bound to the installed revision and active authorized run;
  reject undeclared paths, traversal, symlinks and oversized files.

## 0.1.0-beta.43

- Keep model and reasoning settings with each named conversation and preserve
  native history across supported model changes. Save the selected AI as the
  default for new conversations.
- Keep private application-channel AI choices separate from owner preset slots.
- Honor current-owner-authorized messaging tasks without a second approval;
  retain bounded task authority across restart without replaying uncertain sends.
- Expose installed native controls through Ez help and preserve operator CLI pins,
  isolated credentials, plugin volumes and private broker ownership on Linux.
- Reuse the exact healthy pinned relay during failed-update recovery.
- Legacy deployments need the reviewed installer migration in
  docs/application-channel.md for the trusted broker capability change; ordinary
  updater compatibility guards remain in force.

## 0.1.0-beta.42

- Keep recurring schedule edits at their next pending or future occurrence, so
  an old start date cannot replay historical work. Schedule readback now shows
  the same pending cursor used by dispatch.

## 0.1.0-beta.41

- Run owner-scheduled tasks from the bound agent workspace so native instructions
  and relative context are available, while serializing writes with owner turns.

## 0.1.0-beta.40

- Apply eligible npm releases under each agent's saved automatic update policy
  through the existing guarded updater. Queue one update at a time, preserve
  manual policies, and wait for a newer version after a failed automatic update.

## 0.1.0-beta.39

- Render completed, binding-scoped application replies as WAV speech with
  configurable English and Spanish voices, while retaining Ogg/Opus for Telegram.
  Recheck the original application binding after synthesis and report depleted
  speech credits without provider details.
- Preserve live delivery sockets during upgrade backups and restart Linux host
  services after a successful core replacement.

## 0.1.0-beta.38

- Remove the retired Antigravity CLI integration and its unused engine paths.
- Add scoped application delivery history readback so an authorized application
  can retrieve its own messages and delivery receipts.
- Validate host execution against its advertised model catalog and keep host
  heartbeats responsive during background catalog refresh.

## 0.1.0-beta.37

- List installed OpenCode models with their provider variants as selectable
  efforts in Choose AI, chat and scheduled tasks. The relay spawns the
  installed `opencode` CLI with the whitelisted executor environment, so the
  menu reflects that CLI's reported catalog; variants pass through verbatim as
  `run --variant` on every platform. Restricted messaging tasks stay on the
  audited Codex. The relay image now ships pinned OpenCode 1.18.32 for
  isolated agents; host-capable agents reuse the host installation.
- Provision authenticated OpenCode providers per agent through
  `control/cli/opencode/auth.json`: isolated runs resolve it via an
  agent-bound data home. Paid models may appear in the catalog; execution
  depends on valid provider authorization. Host runs keep the installer login
  and the free tier stays the fallback.
- Scope selectable OpenCode catalog entries with `EZ_OPENCODE_PROVIDERS` (e.g.
  Go only): unlisted providers, including the free tier, leave the menu.
  Isolated relays read it from their environment; host transports take
  `opencodeProviders` on the agent's host binding instead. An existing
  model-less default still follows the native client's provider choice.
  Existing deployments need an installer-owned bootstrap for the new Compose
  environment field before their automatic main updater accepts this release.
- Allow unbound plugins to run through the isolated broker when a different
  installed plugin declares a host network binding; bound plugins still fail
  closed on an isolated deployment.
- Add a Pi native executor with the exact conversation session ID. It offers
  its native default when no provider scope is set. Owner-curated model choices
  require Pi's own provider credentials and are filtered by scope. The relay
  image installs pinned Pi 0.87.1.

## 0.1.0-beta.36

- Move relay run/outbox/inbox bookkeeping into relay memory behind the control
  delivery socket. A restart drops in-flight runs and queued deliveries by
  design; Telegram redelivery is the replay mechanism. The live socket replaces
  the relay flock as the single-relay guard.
- Slim the spawn core to spawn and stream only. Callers authorize admission and
  pass the one trigger suffix; the core no longer reads the run ledger, history
  or workspace.
- Add a dedicated plugin-broker service (isolated profile) that owns Docker
  access with no network access. Isolated plugin commands run over a Unix socket
  with single-use capabilities, pinned revisions and per-invocation receipts.
- Publish installed plugin versions through the broker and report the deployed
  build identity; show the running RC tag, isolation/transport mode and host
  platform in `/status`.
- Add `ezenciel-agents-provision-telegram` to attach a Telegram channel to an
  existing botless deployment using that deployment's installed image.
- Add the Telegram `/tasks` list with numbered detail, attach Telegram identity
  to an existing web owner, and infer Telegram transport from the token instead
  of `EZ_TELEGRAM_ENABLED`.
- Remove PagerDuty and Workforce Watch from core. Authorization, transport,
  scheduling, safety gates and delivery receipts remain.
- Stop waking the agent for software updates. The supervisor no longer writes an
  attention notice and the relay no longer queues a wrapper-owned
  `software_update_attention` run, so nothing outside the managed `ez tools`
  locator is injected into an operating agent. `ez updates` stays owner-invoked.
- Stop injecting a package-owned coding handbook into operating-agent
  `AGENTS.md`. Upgrades strip the old `ez shared guidance` block. Seed only the
  installer purpose. The managed `ez tools` locator binds the agent launcher
  (`ez --help` and `ez tools list --details`); inventory is generated on read.
  Do not create `inbox/`, `work/`, `SOUL.md`, or `USER.md`.
- Generalize compatibility bridge upgrades so `.compat.N` builds hand off to
  their canonical release, and allow reviewed legacy homes without `docker.env`.
- List the agent-bound Codex catalog in `/ai` for local relays, make declared
  provider models authoritative and migrate persisted provider selections.
- Source-checkout RC builds require a clean reviewed commit and an increasing
  `.rc.N` label; the label and commit SHA are baked into the image and shown
  first in `/status`.
- Existing host-capable deployments need one installer-owned migration before
  this release: `ezenciel-agents-install migrate-ledger --deployment <dir>` adds
  the authenticated loopback ledger endpoint. Pre-beta.36 deployments also need
  the installer-owned bootstrap because the new `plugin-broker` service and
  environment changes do not match the previous release's deployment gate.
- Fix plugin application context delivery into the command container, plugin
  status JSON parsing under Compose warnings, and EPERM lease liveness.

## 0.1.0-beta.35

- Harden the beta.34 compatibility upgrade path, including supervisor handoff
  after a completed main upgrade and cleanup of obsolete terminal backups while
  retaining active, queued and rollback state.

- Publish one plugin author standard for local-only installation, exact public
  releases, catalog registration, package boundaries, and executor verification.

## 0.1.0-beta.34

- Correct setup guidance for host-capable custom Codex providers and replace
  stale pinned-beta installation guidance with current release records.

- Retain only the newest completed updater backup per target and reconcile older
  terminal backups after updates and supervisor restarts, without touching
  active, queued or rollback state.

- Let existing agents self-upgrade across the beta.34 runtime compatibility
  migration while retaining fail-closed rejection of structural deployment
  changes.

- Record the reviewed Library beta14 command-contract migration and hand a
  completed main upgrade back to the retained bootstrap so the new updater code
  is loaded without a manual supervisor restart.

- Record an isolation class at agent creation. The default is `isolated`: the
  native CLI runs in the relay (`EZ_EXECUTOR_TRANSPORT=local`). Pass
  `--isolation host-capable` to reuse the installer UID and host CLI login.
  Mismatched class and transport fail closed. Isolated Codex sets
  `EZ_CODEX_SANDBOX=external`. Host transport is not started for isolated
  agents. Unlabeled existing host transports stay host-capable.
- Install pinned Codex CLI `0.153.4` in the relay runtime image so isolated
  agents resolve `codex` on PATH. Isolated jobs keep auth in
  `control/cli/codex` and do not link the operator `~/.codex`.

- Confine macOS host jobs to their bound workspace and prevent cross-agent
  plugin registry access.
- Support agent-scoped OpenRouter models through the native Codex engine and
  start a new native session when the provider or model changes.
- Resolve native CLIs from the host PATH, expose captured presets in application
  run receipts, and seed one purpose-scoped AGENTS.md for new agents.

## 0.1.0-beta.33

- Allow compatible plugin updates to add commands to existing services, registering
  their aliases atomically while retaining collision checks and rejecting changes
  to existing command routes or deployment authority.
- Simplify contribution guidance and bound independent constraint reviews without
  changing the native engine, transport or plugin responsibility boundaries.

## 0.1.0-beta.32

- Add shared authenticated inbound attachment staging for application and
  Telegram channels, preserving literal comments and immutable retries.
- Support separately scoped host-owned writable workspaces.
- Reconcile reused host-lock PIDs using process birth identity while failing
  closed on unknown or matching live-process identity.
- Accept bounded scheduler recovery identifiers and preserve reviewed package
  modes when extracting under a restrictive umask.
- Allow concurrent plugin commands, scoped approved outgoing files, and the
  host CLI configuration needed for restricted read-only plugin commands.
- Clarify domain-agent positioning while preserving native engine ownership.

- Prevent accidental cross-agent plugin access by rejecting relay-bound registry
  calls outside the owning workspace, and restrict its host-folder bindings to
  workspace roots explicitly granted by the host.
- Answer native app-server requests with their current protocol shapes. Scheduled
  `codex-gui` browser work now surfaces approval requests and grants only its
  active turn session-scoped HTTPS browser-origin and Chrome app elicitations,
  while audio, cross-turn, unrelated elicitations and approvals remain declined.
- Restore `codex-gui` tasks when newer Codex Desktop builds do not create the
  legacy control socket at app launch: invoke the native idempotent app-server
  daemon start command and retry the desktop connection once, while retaining
  fail-closed behavior and never falling back to headless execution.
- Add owner-approved, provider-neutral public channel grants so restricted fresh
  agent runs can answer any private chat or mentioned group on one enabled source.
  Grants may expose only fixed, read-only query aliases such as Library search;
  they retain no owner memory, recheck revocation around every operation, and
  enforce persisted concurrency, traffic, receipt and evidence bounds.

## 0.1.0-beta.31

- Make the owner-authorized contribution lifecycle explicit in shipped agent
  guidance: take a coherent change through independent final-head review, CI,
  applicable QA and, when authorized, merge. Release authority includes the
  merge needed for publication, which continues through the reviewed GitHub
  publisher, registry readback and eligible runtime verification. Preserve local
  QA, diagnostics, auth-only work and deployment as separate boundaries.

## 0.1.0-beta.30

- Bind installed native command launchers to the deployment's canonical control
  directory. This makes application registration use the owning agent's state
  and prevents caller environment variables from redirecting that authority.

## 0.1.0-beta.29

- Republish the beta.28 Voice connection and web-serving contract at a monotonic
  version so installations already running private beta.28 QA builds can upgrade
  through the standard verified public-package path. Runtime behavior is unchanged.

## 0.1.0-beta.28

- Hide empty conversation placeholders from history and update the same menu
  when navigating Back, rather than adding another menu message.
- Keep the conversation list to names only; show Archive/Restore for the selected
  conversation. Label older chats from saved owner messages instead of opaque IDs.
- Add named Telegram conversations with switching, renaming, archiving and
  restoring. Preserve native engine bindings and queued work across switches.
- Add the authenticated application channel to the standard runtime, including
  botless deployments, explicit owner sharing, native conversation continuity,
  isolated non-root containers and writable-folder grants.
- Add owner-bound persistent plugin connections with installed-tool discovery,
  native task access and revocation-safe Telegram delivery receipts.
- Add explicit loopback-only `tools serve`, live read-only owner discovery and an
  optional authenticated private-chat Mini App launcher for plugin-owned web UIs.
- Fix packaged application command availability and private-plugin update checks.
- Document agent-owned maintenance for separately deployed applications and add
  owner-bound, on-demand Telegram delivery-history lookup across native sessions.
- Clarify the native-engine, transport and plugin ownership boundaries and the
  proportionate KISS contribution/review standard.

## 0.1.0-beta.27

- Pass literal task input and `/goal` requests to the selected engine; remove
  workflow prompt assembly and transport-owned goal creation.
- Slim shared instructions and discover installed plugin guidance on demand.
- Let engines own concurrent execution instead of reserving shared workspaces
  for entire runs. Preserve authorization, request ownership and cancellation.
- Clarify chat delivery and acknowledgement through the bound message CLI,
  and decode inline newline escapes in messages.
- Show active scheduled-task details and simplify AI selection in Telegram.
- Stop self-feeding maintenance and keep optional transport failures isolated.

## 0.1.0-beta.26

- Start local software-maintenance wakeups in independent ephemeral sessions,
  including after a relay restart, without trying to resume or persist a
  normal owner conversation. This prevents successful upgrades from producing
  false "failed to start" notifications across direct relays.

## 0.1.0-beta.25

- Enable Codex Luna `max` reasoning for durable work, schedules and deferred
  owner handoffs. New durable work defaults to Luna/max while responsive chat
  remains Sol/medium.
- Preserve the strict cap for every other model and expose Luna/max from the
  installed model catalog.
- Persist Luna/max defaults in rollback-readable form; launch-time policy still
  resolves Luna without an explicit effort to `max`.

## 0.1.0-beta.24

- Preserve host-owned private plugin networks across generated Compose services,
  one-shot commands and compatible updates. Bind routes to reviewed plugin
  revisions and retain plugin-local connectivity.
- Support existing deployments on their first upgrade. Network authorization
  remains outside the agent-writable registry. Existing beta acceptance limits remain.

## 0.1.0-beta.23

- Identify failed publisher API reads and missing release tags without exposing
  credentials or signed asset URLs. Document verified tag/artifact staging and
  recovery before a fresh publication attempt.
- Include beta.22 incomplete-update-receipt recovery; the earlier unpublished
  candidate remains preserved. Existing beta acceptance limits remain.

## 0.1.0-beta.22

- Ignore incomplete or malformed update-receipt directories until a valid,
  atomically committed `job.json` exists. They have no activation authority and
  must not take the host executor offline.

## 0.1.0-beta.21

- Initialize fresh Telegram bots before reading their identity. Beta.19 could
  retry forever before polling, causing main upgrades to fail their health gate.
- Restore the unchanged deployment layout required for upgrades from beta.18
  and beta.19; extending health grace does not fix the initialization failure.
- Include beta.20 health diagnostics. Preserve the earlier immutable unpublished
  candidate; existing beta acceptance limits remain.

## 0.1.0-beta.20

- Retain a bounded, content-free health predicate in a failed main-upgrade
  receipt before rollback replaces the candidate relay. This distinguishes relay
  polling and host-executor heartbeat failures without persisting control-state,
  provider, environment, or Docker diagnostic content.

## 0.1.0-beta.19

- Preserve host-backed run completion and delivery evidence while the relay
  finalizes state, rather than treating the host PID as a relay-local worker
  process. Interrupted host transport and deliberate schedule cancellation retain
  their distinct terminal states.
- Include the reviewed scheduled-task status, Workforce Watch, plugin-folder,
  scheduler-model, incident-reopening, and catalog updates merged after beta.18.

## 0.1.0-beta.18.1

- Add explicit read-only existing-folder bindings for plugin services, preserving bindings across compatible updates without copying source files.


## 0.1.0-beta.18

- Await complete relay cleanup after fatal Telegram polling errors and preserve the primary failure.
- Refresh package-owned shared guidance in owner worker prompts, including resumed and scheduled work, while preserving personal workspace instructions and restricted worker boundaries.
- Include the reviewed beta.17 fixes. Earlier immutable unpublished candidates and existing beta acceptance limits remain.

## 0.1.0-beta.17

- Capture executor stderr before asynchronous PID persistence so fast failures retain actionable, redacted diagnostic evidence for agent-owned recovery.
- Wait for executor cleanup and final run-state writes when stopping the relay, so shutdown does not return while its state is still being written.
- Include the reviewed beta.16 runtime and catalog corrections. Earlier unpublished candidates remain preserved; existing beta acceptance limits remain.

## 0.1.0-beta.16

- Correct stale plugin-publication claims and link the catalog to live npm/GitHub release records. Agents must verify available versions instead of treating a dated catalog snapshot as a blocker.
- Include the reviewed beta.15 runtime unchanged. Preserve earlier unpublished candidates and existing beta acceptance limits.

## 0.1.0-beta.15

- Include current reviewed model defaults, reply/status fixes, shared Library services and CPU limits, and the corrected main-CI publisher validation.
- Testing beta; previously documented live-provider and fresh-host acceptance limits remain.

## 0.1.0-beta.14

- Preserve agent-specific scheduled authentication and model catalogs; show native
  Codex defaults in status, and support explicitly approved group ownership.
- Keep owner chat responsive during shared work with restricted reply sessions.
  Capture redacted failure evidence and support quiet, owner-scoped reviews.
- Add opt-in shared Docker plugin workers and agent-owned repair instructions.
- Add optional PagerDuty Stocks monitoring with restart-safe recovery. Activation
  requires the companion Stocks critical-health endpoint and private routing-key
  configuration; real trigger/resolve delivery is not yet verified.
- Publish verified beta artifacts through the shared trusted-publisher workflow.

- Add explicit host-owned shared-workspace access and serialize bindings to the
  same resolved repository path while retaining isolated task transcripts.
- Bound interactive Codex context through native compaction and expose
  content-free launch, execution and delivery timings.
- Support owner-approved Telegram text groups and ongoing incoming-only grants
  through restricted task execution; retain exact conversation/account authority.
- Preserve revocation recovery and uncertain-send receipts. Ongoing WhatsApp
  grants require the companion WhatsApp beta.13 provider.
- Fix graceful container shutdown, isolate CI package sources and await RPC
  fixture cleanup. Make verified release handoff proactive and agent-owned.
- Beta limits: no group media; live group-recipient and final fresh-host/reboot
  acceptance remain pending. No new live-delivery or latency claims.
- Default core and plugin automatic updates to the beta channel; preserve saved
  stable-only and manual policies.

## 0.1.0-beta.13

- Escalate cancelled plugin clients and report container cleanup failures.
- List the GitHub CLI plugin in the public catalog.
- Include standalone CLI, native task runtime and integration discovery updates.

- Support incoming-only reply tasks without an opening message; refresh installed
  guidance for selective setup, implicit follow-up, and quiet account linking.

- Add owner-approved, single-contact messaging tasks, core-bound sends and notes,
  fresh restricted Codex execution, revocation/expiry, and durable uncertain sends.
- Task execution requires audited Codex 0.153.4 and a message-v1 event source.
  Other external events remain blocked; live provider acceptance is pending.


- Add optional per-command exposure declarations and `ez tools exposure` with
  conservative defaults. Declarations do not grant authority.
- Block registered external events before owner-runtime execution; keep durable
  blocked records visible in work status. This disables prior external wakeups
  until an isolated runner exists. Recheck active paired-owner provenance at
  the local and host launch boundaries.

## 0.1.0-beta.12 — self-upgrade beta

- Agent-owned main/plugin upgrades with stable-default policy, queued maintenance,
  pinned package-manager preflight, private backups and code/config rollback.
- Main Telegram onboarding before plugin installation, reusable build/preflight tools,
  executor and private-pause fixes, and installed/running version diagnostics.
- Isolated worktree/PR contribution process and explicit independent review.
- User-reported VM QA passed main beta.3 to beta.4 upgrade and deliberate beta.11
  activation failure with rollback to beta.4 and a post-recovery Telegram reply.
- That VM evidence covers earlier candidates. Final beta.12 fresh-host/reboot and
  live WhatsApp upgrade acceptance remain pending; this is a testing beta.

Private QA versions beta.3 through beta.11 were not public releases; some were
deliberately broken rollback fixtures and must never be published.

## 0.1.0-beta.2 — distribution preparation (not published)

- Publish under `@jc_stack/ez-agents`; GitHub remains `jdorado/ez-agents`.
- Document pinned npm downloads and retain the beta-only distribution channel.
- Runtime behavior and dependencies are unchanged from beta.1. Live account and
  reboot acceptance remain deferred.

## 0.1.0-beta.1 — initial public beta

- Owner-paired Telegram relay using an existing host AI CLI and persistent
  Markdown workspace, with queued execution and explicit messaging tools.
- Docker runtime, private deployment creation and a local hash-pinned plugin
  manager with explicit installation/start/stop and provider-owned onboarding.
- Empty default catalog: no unpublished sibling package required.
- Public contribution, security, packaging and release instructions.

Limits: trusted host administration, not hostile-agent isolation. No hosted
service or remote plugin marketplace. Desktop executor acceptance and optional
voice providers need separate verification; CLI success is not GUI evidence.

Beta acceptance: automated tests, packed installs and Docker fixtures only. Live
provider onboarding and reboot verification are deferred, not marked passed.

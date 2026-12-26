# Scheduling and background work

Ask the agent naturally: “Remind me on September 9 next year at 09:00 Dubai time”
or “Every Tuesday at 09:00, prepare the report.” The agent translates this into a
core CLI request. No plugin, database or operating-system cron setup is required.

```sh
ezenciel-agents-schedule create --name Reminder \
  --at 2027-09-09T09:00:00+04:00 --text 'Remind the owner about the renewal.'
ezenciel-agents-schedule create --name Weekdays \
  --cron '0 9 * * 1-5' --timezone Asia/Dubai --text 'Prepare the daily report.'
ezenciel-agents-schedule create --name Research --now \
  --text '/goal Complete the authorized research objective. Save evidence, verify the outcome, and send the owner the result.'
ezenciel-agents-schedule list
ezenciel-agents-schedule runs
ezenciel-agents-schedule running
ezenciel-agents-schedule running --json
ezenciel-agents-schedule trigger SCHEDULE_ID --key owner-smoke-20261003
ezenciel-agents-schedule pause SCHEDULE_ID
ezenciel-agents-schedule resume SCHEDULE_ID
ezenciel-agents-schedule remove SCHEDULE_ID
ezenciel-agents-schedule cancel RUN_ID
```

Use `--text-file` for longer instructions. `edit ID --expected-revision REVISION`
saves a new revision that changes only the flags given, with the same flags as
`create`. Everything else is kept: name, text or script and its arguments, the
trigger with its start, end and timezone, AI setup, condition, preflight, overlap
and defer setting. `edit ID --expected-revision R --cron '0 */2 * * *'` changes the
cadence alone. Naming `--script` again without `--arg` clears its arguments, and an
empty `--until=` or `--when=` clears that setting. `REVISION` is the `revision` printed by `show`, `list`,
`create` or a previous `edit`. If the schedule changed since that revision, the
edit is rejected and nothing is written: read it again and reapply the change.
It keeps the paused/enabled state: an edited paused task stays paused until `resume`.
An edit keeps a future pending occurrence when its trigger is unchanged;
otherwise the edited rule begins at its next future occurrence. Editing does
not replay missed work from an old start date. Use `--now` to request a new
one-time run explicitly. `show` reports the pending occurrence used by dispatch.

An edit never disrupts an occurrence that is already queued or running:

- Without `--stage`, it applies only while the task is idle. When an occurrence
  is queued (including a quota wait) or running, it is rejected with those run IDs
  and nothing changes. Edit again after they finish, or `cancel RUN_ID` first.
- With `--stage`, the new revision is saved for future occurrences. The queued or
  running occurrences listed in `continuingRunIds` finish with the instructions,
  engine, model, effort, fallbacks, delivery binding and revision they captured,
  including fallback advancement and quota retries. The next occurrence of the new
  revision waits for them, as usual for one task. A continuing occurrence that is
  interrupted (or fails, for a `--when unreviewed-failures` schedule) holds the
  new revision until the next explicit edit.

The compare, idle check and write happen under the task's lock, which dispatch,
`trigger`, `pause`, `resume`, `remove` and quota `retry` also take; a due occurrence therefore
lands either before the edit (and is protected as above) or after it, on the new
revision. Edit needs the running relay to read queued and running occurrences;
an unavailable relay rejects the edit rather than assuming the task is idle.
`list`, `show`, `create`, `pause`, `resume`, `remove` and script registration keep
working with the relay stopped.

Definitions are private files owned by the agent runtime user. A root invocation,
such as `docker compose exec relay ezenciel-agents-schedule ...`, first switches to
the user and group that own the control directory, so saved definitions stay
readable by the relay and root never writes through paths the agent controls.

`running` gives one read-only view of **queued and running current-owner
foreground turns (Telegram/application) and scheduled runs** in the bound relay.
It shows run IDs,
schedule names/IDs/revisions, the saved or latest attempted engine/model, start and
elapsed times, and the last recorded relay activity. `--json` returns the same
sanitized metadata with `schemaVersion`, `observedAt`, `counts`, `coverage` and
`runs`, suitable for asking the agent to summarize what is running. Other commands
keep their existing JSON output. The relay must be reachable; an unavailable
relay is an error, never an empty/idle result.

Activity means a recorded queue/start, setup attempt or delivery enqueue time;
it does not measure native tool progress. An old observation does not change a
run's recorded status. Missing start/model/activity metadata stays unknown, and
finished runs are omitted. Schedule names are available only when the saved
definition still matches that run's revision. For ordered fallbacks, the latest
non-skipped attempt is shown with its recorded outcome. Script runs have no
engine/model.

`origin` and `scheduledChildren` link scheduled work to its recorded originating
request. An origin may already be finished; its status is unknown when its record
is outside retained owner coverage. These links are request provenance, not a
native subagent tree. Native child status and native tool activity are unavailable
on the current adapters, including Codex, Codex desktop, Claude, Grok, OpenCode
and Pi. Native sessions, provider quotas and process lists are not queried.
Prompts, message text, script arguments and raw engine output are not exported.

This view covers one relay's retained memory. Ordinary restarts drop the ledger;
gracefully adopted host runs are the existing exception. Standalone manual
CLI/desktop sessions, other installations and restricted external/isolated tasks
are outside this view. Application request context is omitted. Future schedule
occurrences that have not been queued remain in `list`/`show`.

Intervals use `--every-seconds` (minimum 60), optional `--start`, and optional
`--until`. Cron also supports start/end bounds. All absolute timestamps require
an explicit offset. `--now` starts on the next relay tick, not synchronously.

Cron accepts five numeric fields, comma lists, ranges and steps; Sunday is 0 or 7.
Restricted day-of-month and weekday fields use standard OR semantics. Set just
weekday for “Tuesdays.” Calendar jobs retain their explicit IANA timezone when
the host changes zones. Nonexistent DST wall times are skipped; repeated wall
times fire once, at the earlier instant. Search is bounded to eight years.
Public-holiday calendars and arbitrary RRULE syntax are not implemented.

New tasks capture selected engine settings. Explicit `--cli`, `--model` and
`--effort` override those choices. Edits preserve existing choices.
Core always passes the task's concrete saved model. Creation and edits
require a model in the captured settings or an explicit `--model`; missing models
are rejected. Legacy tasks with no saved model remain inspectable, but dispatch
and executor admission refuse to run them until they are explicitly configured.
Chat changes and native defaults never supply a missing model at run time.
To run an existing task outside its cadence, use `trigger ID --key REQUEST_KEY`: it queues
the task's saved instructions, engine, model, effort and delivery binding in a
fresh session, without changing its definition or next regular occurrence.
Model/text/trigger overrides are rejected. Reuse the same request key after an
uncertain response; it reads back the same run while the relay retains it.
After a relay restart, inspect native history and provider/canonical receipts
before issuing another request: the run ledger remains intentionally in memory.
Paused, stale-owner, overlapping or held tasks and unmet conditions cannot be
triggered. Historical deferred tasks keep their source context
available through `ezenciel-agents-schedule context`.

## Ordered setup fallback

An agent task may list ordered fallback setups after its saved one, for
example `claude · opus → claude · sonnet → codex · gpt-6-sol`:

```sh
ezenciel-agents-schedule create --name Daily --cli claude --model opus \
  --cron '0 9 * * *' --timezone Asia/Dubai --text 'Prepare the daily report.' \
  --fallback cli=claude,model=sonnet,effort=medium --fallback cli=codex,model=gpt-6-sol
```

`edit` keeps the saved fallbacks unless `--fallback` replaces them or
`--clear-fallbacks` removes them. Setups must be distinct and each needs a model.
There is no fixed list-length limit. Each setup captures its own supported CLI,
model, effort and optional provider; the installed native client owns valid model
and effort values. The existing failure rules below apply to every setup.
Register each Claude or Codex account once with
`ezenciel-agents-ai profile add --cli claude` or
`ezenciel-agents-ai profile add --cli codex` and finish the printed native
sign-in. The same pool serves all tasks of that client. Existing credential homes
join the pool in place. A task with only `--cli codex --model MODEL` stays within
Codex's pool. To try Claude before Codex, use:

```sh
ezenciel-agents-schedule create --name Daily --cli claude --model opus \
  --cron '0 9 * * *' --timezone Asia/Dubai --text 'Prepare the daily report.' \
  --fallback cli=codex,model=gpt-6-sol
```

Core advances to the next setup only with typed evidence that nothing ran: the
CLI is not installed or executable, or the provider rejected the turn before any
model output, tool or hook item (quota/rate limit, billing, overload, server
error, unavailable model or bad request), including a missing, expired or revoked
login (typed authentication failure or HTTP401). Native API-error metadata does
not count as model/tool work. It stops, without replay, on access
denial (HTTP403, account or organization restriction), cancellation, relay shutdown,
schedule removal, a policy or unknown error, an interrupted transport, or any
other failure after work began. Evidence comes from structured events only: Codex
native-session `codexErrorInfo` and Claude `stream-json` error fields (scheduled
Claude runs use `--output-format stream-json`; the host forwards only a compact
startup and typed terminal-outcome summary). Antigravity evidence is its
`stream-json` error result plus the HTTP status in its `AGY_ERROR` stderr line; it
reports no typed reset, so its quota waits use the spaced checks below. Other
engines advance only when their CLI is unavailable.

After work begins, only a typed Codex, Claude or Antigravity usage limit, or a
Claude credits-required rejection, permits continuation. The run must have ended on
that rejection, with no subsequent model, tool or hook activity. A native session cannot be resumed
under another login's configuration home, so the next eligible setup starts a fresh
session with the saved prompt plus one factual line naming the run, the stopped
setup, its native session and reset time, and that its work may be partly applied.
The agent reconciles from its own records; core replays nothing else.

A Claude `success` envelope with `is_error:true` remains failed. It preserves the
final typed rejection (usage limit, credits, login or provider) only without a
competing or unknown stop reason; the envelope alone never establishes one.

These same completion and fallback rules apply after a graceful relay upgrade
adopts a running native session. Adoption attaches to that session; only an
eligible terminal failure starts the next saved setup.

Each Claude or Codex step starts on the eligible account whose weekly usage
window resets soonest, so the quota that would expire first is spent first.
Every Claude run reports its login's weekly reset (`rate_limit_event`
`unifiedWindows.seven_day`); core keeps the latest one per login in control state
and rolls a passed reset forward by whole weeks. An account that has not reported
a reset goes first, in registration order, so its first run reports one; an account
that completed a run without reporting, or was found unavailable, goes last for a
day. Codex sessions report their 7-day window's reset from
`account/rateLimits`. The next model step uses its own client's order after the current
step's accounts are exhausted under the same failure rules. Known quota cooldowns skip individual accounts.
Unknown reset times use spaced checks (5, 15, 30, then 60 minutes). A concurrent
older run's success does not erase a future reset. Desktop Codex and explicit
Codex provider bindings retain their own authentication.

Older schedules may contain account pins or duplicate copies of a model for
different logins. At execution Ez uses the pool and keeps the first occurrence
of each distinct client, provider, model and effort combination. Editing the
task saves the simplified chain. `ezenciel-agents-schedule run RUN_ID` shows
the account actually used on each attempt.

A login or quota rejection skips the remaining setups in the same scope: the native
client and login profile (`claude`, `codex` including desktop and custom Codex
providers), `grok`, or the upstream provider for OpenCode/Pi models. A named
profile selects a separate owner-provisioned account and is eligible for its own
attempt; changing only the model in the same profile does not reset its scope.
Do not provision aliases of the same account to obtain more allowance. Ez does
not infer account independence from credentials or promise that a shared
organization's allowance is separate. Each setup runs at most once per availability check; quota waits retain the earlier attempts.

Every attempt keeps the same run ID, occurrence, schedule revision, workspace,
delivery binding, in a fresh native session. Quota waits release the scheduled concurrency slot.
`run RUN_ID` shows `attempts`: each setup, quota scope, outcome, failure category
(`cli-unavailable`, `login-unavailable`, `quota`, `provider-rejected`, `access-denied`,
`quota-after-work-began`, `credits-required`, `credits-required-after-work-began`, `after-work-began`, `uncertain`, or `same-login-scope`/`same-quota-scope`
for a skipped setup), exit code, reported reset time and the session ID Ez assigned.

When all saved logins are quota-blocked, the same occurrence stays `queued` with
`quotaWait`. A known reset schedules its next availability check. If it passed during native
shutdown, one prompt probe precedes ordinary backoff. Unknown resets
back off per login to an hourly maximum. A credits-required rejection waits for
explicit retry. Other unavailable setups still fail with `setups-unavailable`.
Waiting consumes no native process or scheduled execution slot. The scheduler
keeps one pending occurrence per task, so repeated ticks do not accumulate copies.
Waiting occurrences share one probe per login until native work is accepted.
`/status`, the queued/running-work view and `quotaWait` in `ezenciel-agents-schedule list` and `show` report
waiting and the next check. A waiting run has not failed: `failures` and an `unreviewed-failures` condition do not see it.
The owner gets one Telegram message per occurrence when recorded quota first blocks it; a run queued
behind another run's probe, or one that delivers to an application, sends none. A graceful stop,
as in every update, keeps waiting occurrences: the next relay queues them again under the same run ID,
with their attempts, and sends no second message. A crash,
more than 24 hours without a relay, or a downgrade to a version before 0.111.0 still drops them. Without host
transport, so does a stop while the occurrence is being retried.

After adding credits or manually resetting a provider limit, use either:

```sh
ezenciel-agents-schedule retry           # wake current queued quota waits
ezenciel-agents-schedule retry RUN_ID    # retry this waiting or prior quota-failed occurrence
```

Telegram: `/retry_quota` or `/retry_quota RUN_ID` (`/retry-quota` also works).
The command works without an inference turn. It clears the cooldowns for the
occurrence's saved login scopes and requests a new availability check. It never
adds a login, changes the model or buys credits. A specific prior run is eligible
only when its failure was entirely quota-related, its schedule is current and
enabled, and no other occurrence of that task is queued or running. Cancelled,
interrupted, edited, foreign-owner and other failed runs cannot be retried this way.
`/retry` continues to handle failed incoming messages.

Prior attempts and stopped native-session references remain in the same run.
After partial work, the engine receives the existing factual continuation line
and reconciles effects from its own records. Core reconstructs no history.
Cooldowns persist in owner control state; a waiting run record is handed to the next
relay by a graceful stop and lost in a crash. Core never purchases
credits, enables overage or consumes reset credits.

## Registered script schedules

A schedule has one execution type. **Agent** schedules run the saved prompt with
their saved engine, model and effort, as described below. **Script** schedules run
a registered, agent-owned script directly: no model, effort, prompt or native
session is involved.

```sh
ezenciel-agents-schedule script register book-freshness \
  --file scripts/book-freshness.mjs --interpreter node [--arg=VALUE ...] [--timeout-seconds 900]
ezenciel-agents-schedule create actual-book-freshness-guard \
  --script book-freshness [--arg=VALUE ...] --cron '15 * * * *' --timezone Asia/Dubai
ezenciel-agents-schedule script list | show ID | update ID [...] | remove ID
```

The agent writes, tests and maintains the script; core owns registration,
scheduling, authorization, process execution, cancellation and run receipts.
A registration records the owner binding, a workspace-relative entry point, an
installed interpreter (command name on the executor PATH or absolute path),
literal arguments, a timeout and the entry point's SHA-256 under a new revision.
It references the workspace file; core keeps no source copy. Paths outside the
workspace (including symlink escapes) and shell command strings are rejected.
Core invokes `interpreter entry registrationArgs... scheduleArgs...` directly,
without a shell. Missing interpreters fail clearly; nothing is installed.

### Plugin command registrations

Mechanical work that an installed plugin already does needs no workspace file.
Register the plugin command instead:

```sh
ezenciel-agents-schedule script register book-freshness --plugin ezstocks \
  --arg=strategy --arg=account-cut --arg=sync --arg=--if-older-minutes=50
ezenciel-agents-schedule create book-freshness --script book-freshness \
  --cron '15 * * * *' --timezone Asia/Dubai
```

Core runs `ez PLUGIN registrationArgs... scheduleArgs...` through the agent's
own `ez` launcher, so the call goes through the plugin broker exactly as an
agent turn's would, under this run's identity and at the plugin's installed
revision. The registration records the plugin name instead of an entry point
and hash; `update` keeps the kind unless `--file` and `--interpreter` are given.
Everything else below applies unchanged: one occurrence at a time, no automatic
retry or model fallback, run records and `EZ_*` identifiers (no
`EZ_SCRIPT_SHA256`). The effective time limit is the lower of the registration's
timeout and the plugin broker's own call limit. The plugin command owns its own validation and readback.

When an occurrence is queued, the run captures the current registration
revision and hash. Immediately before spawning, the executor requires that
revision to be current and the entry-point bytes to match. Changed bytes fail
the run until the agent explicitly runs `script update`. The hash identifies the
entry-point file only; it does not certify imported modules or other files.

Script runs use the existing scheduler, admission queue, scheduled concurrency
limit, one-occurrence-per-schedule rule, run records, delivery binding, manual
`trigger`, pause/resume/edit/remove and `cancel`. They run in the agent's
isolated environment (relay or host transport) under its normal identity, with
the executor environment allowlist plus `EZ_RUN_ID`, `EZ_SCHEDULE_ID`,
`EZ_SCHEDULE_REVISION`, `EZ_DUE_AT`, `EZ_SCRIPT_ID`, `EZ_SCRIPT_REVISION` and
`EZ_SCRIPT_SHA256`. Use the run/schedule/due identifiers to form a stable
occurrence identity. External operations go through the bound plugin CLI; a
script must not read private databases, call providers directly or acquire
credentials. A script run can read schedule and script state but cannot change
registrations or schedules.

A script runs with the agent's runtime identity and file access, but not inside
a native engine's own sandbox (for example host Codex `workspace-write`); register
only code the agent would be allowed to run itself. An interpreter inside the
workspace is rejected because it would be unhashed code.

Each registration has a bounded timeout (default 900 seconds, maximum 21600)
that does not affect agent runs. Timeout and `cancel` stop the process and its
children. Failed, timed-out or interrupted script runs are not retried, do not
fall back to an LLM and do not start a debugging agent. Inspect them with
`runs`, `run RUN_ID`, `failures` and `evidence`: the run shows the script ID,
revision and hash, queue/start/finish clocks, exit code, cancellation/timeout,
failure reason and a 4 KiB redacted tail of stdout/stderr. Those records follow
the normal relay-memory retention. Stdout is diagnostic only. Process success
means the script exited 0; domain success still requires the owning plugin's
validation, receipt and canonical readback, which the script performs and
records. Notifications use `ezenciel-agents-message` under the normal policy;
routine unchanged runs should stay quiet.

Editing a schedule replaces it completely, so it may switch execution type.
When replacing an agent schedule with a script, move any judgment the prompt
performed to its owning workflow first; the script schedule does not carry it.

## Execution and authority

Due occurrences enter the durable queue with stable IDs and literal task text.
Owner-scheduled runs use fresh native sessions in the bound agent workspace.
No identity files or role instructions are generated. Existing workspace Markdown
provides context, including native `AGENTS.md` discovery and relative links; the
engine chooses what to read. Per-run native state stays under `control/`.

One foreground turn and up to six owner-scheduled turns can run at the same time.
Set `EZ_SCHEDULED_CONCURRENCY` to a positive integer to change the scheduled-job
limit; it defaults to six. For Docker deployments, put this setting in the
existing private relay environment file (`EZ_RELAY_ENV_FILE`); no Compose
layout migration is needed. Owner input (Telegram or an application scope) for the
conversation whose Claude or Codex turn is running steers that turn: the native
client folds it in at its next step, as when typing into the CLI mid-turn. Other foreground inputs
queue behind foreground work;
scheduled turns queue only when their limit is occupied. A long scheduled goal therefore does not block chat. Both streams
use the existing admission and executor path, with separate native sessions.
They share the agent-owned Markdown workspace: the agent coordinates shared file
updates, and plugins enforce canonical record-write guards. The host keeps plugin
invocations that can write agent folders excluded until all native turns finish
([plugin connections](plugin-connection.md)).
The agent decides when to send through the message CLI.
A recurring schedule has at most one pending or active occurrence unless it sets
`--overlap N` (2 to 20): then up to N occurrences may be queued or running at once,
so a task whose runs outlast its interval still starts on each due tick. With a
preflight, another occurrence starts only while the preflight count exceeds the
occurrences already in flight; the plugin's claim keeps them on separate work.
Overlapping occurrences count toward `EZ_SCHEDULED_CONCURRENCY`. Shared
provider resources still need writer coordination. This is admission to the existing native executor, not a second queue or
workflow controller.
`--defer-while-foreground` holds a due occurrence while an owner chat or
application turn is queued or running. The occurrence stays due and starts on the
first tick after that turn ends; nothing is skipped. `--no-defer-while-foreground`
turns it off, and edit keeps the saved choice otherwise. A manual `trigger` does not wait.

Production relay/host execution has no wall-clock timeout. The old
`EZ_EXECUTOR_TIMEOUT_SECONDS` setting is ignored. Individual network/tool waits
still have their own limits; those are not overall task deadlines. Native goals
are an executor capability, configured through instructions. Ez has no goal API,
continuation loop or rule equating a process exit with goal achievement.

Scheduled Codex CLI tasks use a dedicated native app-server session, tested with
CLI 0.153.4. Ez forwards the full task as ordinary input without interpreting
`/goal` or constructing a native goal objective. The engine handles the request,
context and native goal creation. Codex owns continuation; the transport stays
connected while a native goal is active and verifies its terminal state. It sends
no continuation prompts and stores no Ez goal state. Ordinary tasks finish when
the engine completes its turn without an active goal. A blocked, paused or limited
goal is not reported as successful. Native RPC requests have a response deadline;
running tasks do not.
Each scheduled task has its own Codex state under `control/cli/codex/tasks/RUN_ID`,
with a snapshot of the agent's Codex configuration and the existing auth link.
Foreground chat and scheduled tasks do not initialize or migrate one shared
native database concurrently. When the scheduled Codex process exits normally,
Ez removes that run's downloaded plugin catalogs, app tool cache and plugin
packages. Its native transcripts, goals and databases stay on disk until the
run's directory has been untouched for 14 days (see docs/docker-runtime.md).

Foreground Codex chat runs as the same native app-server session (in the
conversation's own Codex home, resuming its thread) so mid-turn input can steer
it, but it ends after its one requested turn even if a goal is active, so delegate
persistent work to the scheduler. Desktop and other executor goal lifecycles need
separate validation.

The CLI binds jobs to the paired owner and the task AI choice. Queued/scheduled
work retains that choice after the chat switches AI. Revoking/re-pairing an
owner invalidates their old schedules, including re-pairing the same Telegram ID.
External event turns cannot use the scheduling CLI. Credentials still pass only
through the existing whitelist and installed host binding.

## Restart, pause and cancellation

Schedule definitions and cursors use protected atomic JSON files. A restart
between queue creation and cursor persistence does not duplicate an occurrence.
An overdue one-time job runs on return. Missed recurring occurrences coalesce into
one pending run; future runs resume at the next eligible time. A paused queued
occurrence waits for resume. Removing a schedule invalidates its queued
occurrence; already-running work continues until explicitly cancelled. An edit
never invalidates queued or running work (see `edit` above).

`/stop` stops all active work; `cancel RUN_ID` stops one background task. `/cancel`
clears queued work. Pause/remove a recurring schedule to prevent future runs.
Stopping the relay also stops its workers, except on host-capable agents: a
graceful relay stop hands running host-transport runs to the next relay, which
adopts them without relaunching (see [Docker runtime](docker-runtime.md)). A
request the host had not yet claimed when the relay stopped is failed by the host
without starting. Occurrences waiting for quota are handed over the same way, on every
transport. Run and delivery records are otherwise relay memory: a process
restart drops in-flight runs and queued deliveries by design, so the next
eligible occurrence dispatches normally and nothing is replayed from disk. How each schedule's
newest settled run ended (run ID, status, time, first line of a failure) is kept in
`schedules/<id>.last-run`, so `list`, `show`, `/tasks` and `lastRun` still answer after a restart. Status labels failed runs as history and shows recent reasons; new failures retain their exit code or interruption cause. Typing indicators stop after 30 seconds even when work continues. A failed run that cannot prove whether an external side effect happened stays visible until the agent inspects the evidence and explicitly edits the schedule. Inspect the task's files, native session and delivery
receipts before deciding whether to resume. A clock cannot reconstruct an
in-flight process or prove whether an external side effect happened.

The host and relay must be online. Paused/completed schedule definitions and task
artifacts are retained. The agent sends through the normal Telegram outbox;
`completed` means executor completion without a known typed native error or
incomplete terminal result; it does not certify domain work. Claude's native
`result` subtype, `is_error` and stop reason override exit zero when they report
failure, truncation or an unknown completion. Each observed result is retained
as an allowlisted `nativeTerminal` on the attempt, even with telemetry off;
`evidence` exports these fields without native sessions or prose. Unknown codes
are labelled `unknown`, and absent result evidence is not backfilled. The host
and relay must both carry this contract; an older host cannot supply fields it
discarded. Provider delivery is recorded separately. The owning agent or plugin
owns the saved complete/incomplete domain receipt, including a no-change result.
A timeout or ambiguous send must not cause blind replay of the whole task.

## Failure-review stop

A schedule using `--when unreviewed-failures` stops dispatching its current
revision after one of its own runs fails. The failed receipt remains available
through `runs`/`run`; no new retry queue or automatic repair task is created.
The paired owner or authorized maintainer diagnoses it and explicitly edits the
schedule to resume. Marking the failure reviewed or pause/resume alone does not
clear the stop. Ordinary recurring tasks retain their existing failure behavior.

## QA

`pnpm verify` covers recurrence/DST, restart deduplication, authority revocation,
corrupt state, paths, cancellation and a chat response while a synthetic worker
is active. Docker tests exercise the packaged host transport and isolation.

For an opt-in real CLI probe (consumes model usage):

```sh
pnpm smoke:scheduler -- 1860 codex
# Native goal must finish a first turn and continue without another prompt:
pnpm smoke:scheduler -- 45 codex goal
```

This uses temporary workspaces and a synthetic Telegram provider, never live
contacts. A real CLI waits 31 minutes while a second invocation answers 17 × 19.
It checks responsiveness again after six minutes and requires the worker's final
message. Evidence is saved in the printed temporary directory. Use `75 codex`
for a shorter iteration; it does not prove the full duration.

Before enabling on a real installation, repeat through its Telegram bot: request
the 31-minute task, ask the arithmetic question and request status after six
minutes. Verify `finished.txt` and exactly one completion in Telegram. Separately
exercise cancellation, downtime catch-up and an explicitly requested native goal
that needs more than one turn. Synthetic provider evidence does not prove real
Telegram delivery, and a sleep test does not prove native goal persistence.

## Optional failure review

Create a normal recurring schedule with `--every-seconds 900 --when unreviewed-failures --text-file templates/failure-review.md`. The condition advances empty occurrences without launching an executor. It considers only failures belonging to the paired owner. No separate monitor or automatic retry is introduced.

`failures [--all] [--limit N]` returns failedAt, reason, exit code, native session, captured error and runtime versions. Capture keeps at most 4 KiB of redacted stderr, including a failed native Codex turn's error message when supplied. A failure without error details remains explicitly unknown; historical failures are not backfilled. `run RUN_ID` reads an owned run. `review RUN_ID --failed-at ISO --status resolved|attention --diagnosis TEXT --recovery TEXT --outcome TEXT` records the investigation without rewriting execution history. A stale timestamp is rejected; a later failure needs a new review. Restricted reply, external and isolated-task callers cannot review failures. An attention review is handed off, not repeatedly relaunched; another new failure wakes the next review.

For a shareable operational projection, use `evidence [RUN_ID] --offset 0 --limit 100`.
This reads the live relay through its existing authenticated socket, under the
bound operator or an active unrestricted Telegram owner run. Application/channel,
external and isolated-task callers cannot use it. It exposes only current-owner
Telegram foreground/scheduled runs, stable IDs, clocks/status/presets, the ordered
setups each run tried (`attempts`: CLI, provider, login profile, model, effort, quota
scope, typed outcome and category, reset time, exit code, clocks, typed native terminal
and, when run telemetry is on, its counts), failure
metadata without prose, and retained run-associated outbox metadata. A skipped setup
appears with its typed reason, so one availability check lists each setup at most once and
a quota wait keeps its earlier rounds. A run lists its latest 50 attempts, numbered by
position in the whole run, with `attemptsTruncated` when more were made. No native
session, prompt, reasoning, tool arguments/results, message text or channel identity
is returned. Failure text is represented by its SHA-256, not copied or diagnosed.

The response carries exact `readStartedAt`/`observedAt`, `snapshotSha256`, and
coverage total/offset/limit/returned/nextOffset. Follow `nextOffset` with the same
`--expected SNAPSHOT_SHA256`; changed retained evidence fails closed and requires
a fresh traversal. Each page recomputes the projection; no snapshot store or
background capture is added. Relay memory is bounded to 2000 terminal
runs and 2000 terminal outbox items. When a relay stops, as every update makes it do,
it saves these same rows for up to 2000 settled runs in `run-history.json` (no prompt,
message or failure text), and later reads include them. Only this view reads them: an
old run never holds a schedule or counts as a new failure. Full historical coverage
cannot be inferred. Unassociated deliveries and excluded scopes remain unknown.

`coverage.retention` states the boundary of that history: `ledgerStartedAt` is when
this relay's memory began, `prunedTerminalRuns` and `prunedTerminalOutbox` count what
the caps dropped since (ledger-wide counts, not only this owner's rows),
`oldestRetainedRunAt` is the oldest retained owner run of any status (an unfinished run
can make it older than every surviving terminal run, so it is a conservative bound) and
`retainedBeforeLedgerStart` counts runs from before that, saved or handed over by an
earlier relay. `savedRelays` lists the latest 50 earlier relays that saved their runs, each
with the interval it covers (`from`, `to`). `complete: false` means its stop was cut
short, so runs and deliveries that ended during the stop may be missing. A crash saves
nothing: any time between those intervals, or between the last `to` and
`ledgerStartedAt`, may hold runs that were lost, so record that gap with its clocks
instead of inferring a cause. `droppedSavedRuns` counts saved runs past the limit; what the live limits above had already
dropped before a relay stopped is not counted. A
saved delivery that was still queued when its relay ended is `not-sent`. A new pairing
or Telegram link starts with no saved history. The owning agent's saved receipts remain the durable record.

Delivery records identify queued/sent/failed/unknown/not-sent state and whether a retained
Telegram receipt contains a valid clock and returned message IDs (only their count
is exported). The submitted UTF-8 text/voice-text hash can be compared to an exact
canonical source. It does not prove rendered or current recipient-side content;
attachments are not exported. Empty receipt lists never prove that no delivery
occurred. The relay does not retain native tool/delegation events, so that coverage
is explicitly unavailable. This command does not mark failures reviewed, send
messages, read private sessions, trigger work or certify owning results.

The prompt controls diagnosis, authorized recovery and quiet notification behavior. Inspect prior effects and receipts before retrying anything. A failed review run itself remains visible as a new failure for the next occurrence.

The Telegram Scheduled tasks menu lists paused schedules alongside enabled schedules
that still have a pending occurrence or a queued/running occurrence. Paused tasks
are labeled Paused and have no next run; an existing queued/running occurrence
keeps its execution state visible. Finished enabled one-time tasks and enabled
revisions stopped for review are hidden. Each list entry shows the
frequency with the cron timezone, the saved primary and fallback setups in order
(CLI, login profile, model and effort), next occurrence in UTC (or queued/running state),
the last result (a failed run adds its redacted reason, first line, up to 200 characters), a [failing preflight](work-preflight.md) with its reason and start,
and the first sentence of its saved invocation prompt, limited to 140 characters.
`/tasks N` shows one task with the next and last run in UTC with time remaining or
elapsed and the full saved instructions. This is a read-only view; history remains
available through the scheduling CLI. Common minute/hourly,
daily and weekday rules have plain-language labels; other calendar rules show
the exact cron expression and timezone. Interval rules show their fixed period,
and one-time tasks show `Once`. This describes the schedule, not a guarantee of
work when admission/preflight conditions are unmet.

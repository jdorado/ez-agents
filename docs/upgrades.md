# Agent-owned software upgrades

Private `beta.N.rc.M` and `beta.N.qa.M` candidates may upgrade to the matching
published `beta.N`, despite SemVer's prerelease ordering. Release-counter versions
(`0.N.0`, candidates `0.N.0-rc.M`) need no such rule: `0.N.0-rc.M` sorts below
`0.N.0`, and every `0.N.0` is above every `0.1.0-beta.*`. Automatic policy treats
moves between counter releases and the legacy beta line as compatible. All
identity, integrity, deployment and owner-policy checks still apply; older
versions remain rejected. Updaters in `0.1.0-beta.69` and older refuse an
automatic update to `0.N.0` (explicit `prepare` and `apply` work), so the first
release with this scheme is `0.1.0-beta.70` (see [releasing](releasing.md#release-numbering)).

For an application's independently deployed frontend, backend or embedded gateway,
see [managed applications](managed-applications.md). They use their existing
deployment tools and a saved maintenance mandate; this package updater inventories
only core and registered plugins.

Available in this beta. Earlier main upgrade/rollback VM QA passed; final-release
fresh-host/reboot and live plugin upgrade acceptance remain pending. npm
publication is not required to test this feature. The beta channel is the default
automatic channel for core and plugins without a saved policy. Existing explicit
stable or manual policies are preserved. The owner may select either per target.
The main target and installed plugins version independently.

Handoff-compatible core upgrades build while native work continues; activation briefly holds new turn admission. The current native executor retires from claiming new work; the replacement claims new requests while the retiring generation finishes its existing runs. The relay adopts those runs without replay, preserving their schedule holds, cancellation and settled delivery receipts. After completion or rollback, an isolated supervisor reloads at once and never holds new turns behind long native work: its executor containers keep running, and the successor adopts the claiming worker and removes each retiring generation after its work ends. A host-process worker exits with its supervisor, so that reload holds new turn admission until existing native work finishes and its successor worker is ready. Queued requests remain in the running relay and file transport; they do not block this supervisor reload. OS service process-group cleanup therefore cannot kill a retiring generation or be starved by newly admitted work. Plugin upgrades build while native work continues. Activation closes the existing registry admission lock, drains in-flight plugin command leases, and replaces the plugin under that lock. New native plugin calls wait for admission; an outdated revision fails before provider execution and must be rediscovered. No admitted provider operation is replayed. The shared broker and native sessions remain running. Older runtimes without the handoff contract retain the full native-work drain. Isolated agents migrate once after live native work finishes to a separate, unprivileged executor container. Pending requests remain queued for that executor; its private binding is copied into the container as root-owned, group-readable and not writable by the configured runtime user. Existing named volumes are attached as external volumes. It uses the same file transport; later relay/runtime upgrades preserve that executor generation. No native CLI or provider credentials move to the host. A plugin update also retains that drain if an operator replaced the broker’s single-file host binding (for example to approve new network pins), because that case still requires broker recreation. Outside updates, the isolated supervisor checks that binding every 5 seconds: when the host file changed and the broker still reads an older copy, it recreates only the broker after the same full-turn drain and verifies its readback (a failed attempt is logged and retried after 60 seconds).

Main upgrades never copy the agent workspace or native client state (auth,
session history, task homes); rollback restores code and configuration, never
state, so those multi-gigabyte copies were never restored. Large native histories
therefore add neither disk use nor delivery outage to the swap. The backup keeps
only the small deployment files, saved before closing admission or stopping the
relay.

The owner chooses the saved update policy. The host supervisor owns
interruption-safe replacement. There is one host service per agent, not a second
agent or an additional updater daemon. Its replaceable child runs the normal CLI
transport. It checks npm every six hours while running and queues one eligible
release at a time when the policy is automatic. Discovery and replacement never
wake the agent or inject wrapper state into a session. Manual policies retain
owner-invoked updates through `ez updates`.

Only one supervisor runs: it holds `updates/supervisor.lock`. A lock left by a dead
supervisor is reclaimed at the next start, also after a reboot when its PID now
belongs to another process. The owner counts as gone when that PID does not exist
or when `updates/supervisor.json`, which the supervisor refreshes every second,
shows a beat for that PID older than 10 seconds. A live PID with no such beat is
still treated as the owner.

Checks use the installed scoped npm identity; failures are
visible in `updates check` and private `tools/updates/available.json`. Plugins marked
`private: true` in their package metadata are reported as local-source updates
only, without querying public npm; this does not mean they are up to date.
Explicit local-file updates retain the existing release-contract checks; plugins
without that contract use their reviewed local-source installation procedure.
Public packages still receive discovery checks under a manual policy.

## Installation and scope

Use normal setup and initialize the registry with this deployment's
`host-executor.json`. This binds `ez updates`, the active package root and the
native registry discovery guidance in AGENTS.md. Start `ezenciel-agents-host` using the
normal OS service template. The host service must use the existing user's Node,
pnpm (or Corepack) and Docker access. Never put tokens in its environment. Keep the original
package directory: its small bootstrap remains the service entry point and loads
the active supervisor on each restart. It must not be moved or garbage-collected.

Older beta installations have no supervisor or release contract. Their initial
migration to this candidate is installer-owned: stop the old host/relay, install
and build this candidate, retain the deployment, and use its tools entry point:

```sh
node /absolute/candidate/package/bin/ezenciel-agents-tools.mjs enable-updates \
  --home /absolute/deployment/tools \
  --host-config /absolute/deployment/host-executor.json
```

Point the host service and relay Compose source/image at the candidate, then
restart and verify. Do not recreate the agent or its registry. Subsequent
compatible upgrades are agent-owned. Noncanonical/multi-agent host configuration
files require migration to one canonical deployment per service first.

## Control-state compatibility check

Before the image build and before any service stops, the supervisor runs the
candidate's own control-state reader against the agent's `control-state.json`,
read-only (no lock, no write). A candidate that cannot read it fails the job as
`failed`, not `rolled-back`, with `control-state=unsupported` (shape rejected,
for example an engine the candidate has retired) or `control-state=unreadable`
(missing permission or invalid JSON); the receipt never contains state text.
Nothing was stopped, so no recovery is needed. Repair the state, then prepare
and apply a new job. Core never rewrites control state. The check runs in the
installed supervisor, so it protects upgrades from the release that ships it.

## Recovering an isolated-executor or supervisor admission defect

The post-update reload requires a live relay status response taken after
in-progress admissions finish. An unavailable or timed-out response keeps
admission closed and leaves active executors running.

If an older supervisor cannot start its isolated executor, or its post-update
reload admits new work indefinitely, it can prevent its own correction from
being installed. Use an exact,
reviewed newer package's `src/updates/supervisor.mjs DEPLOYMENT_DIRECTORY` as the
existing OS service's temporary entry point. First verify that no native run is
active. Keep the same service user, environment, registry, deployment and queued
requests; do not edit published package files or delete claims. This CLI runs the
same supervisor and retains the active package binding until normal upgrade
activation. Let existing queued jobs finish, then prepare and apply the corrected
release through `ez updates`. Restore the retained bootstrap entry point after
the active package and running services verify the corrected version.

## Package-manager preflight and repair

Before installing candidate dependencies or stopping services, the supervisor
checks `pnpm --version` in its own service environment. It requires the exact
`packageManager` version declared by the candidate. If that launcher is missing,
broken or reports another version, it tries `corepack pnpm@<exact-version>`
directly and verifies the result. Corepack may download/cache that pinned version;
it does not need a global pnpm shim. The selected command/version is in the job
receipt. Both routes retain `--frozen-lockfile --ignore-scripts`.

If neither route works, the job fails before dependency installation or service
replacement, with both errors and repair guidance. The agent should inspect the
host service's PATH and existing launchers first, including the Node installation
and any known pnpm installation directory. Reuse them; do not install a second
manager just because the interactive shell sees a different PATH. If provisioning
is actually necessary, install the pinned pnpm version using an available package
manager (npm can provision pnpm). Do not run `npm install` on the Ez candidate:
that would replace the pnpm lockfile contract. Do not source arbitrary shell
profiles or copy secrets into the service environment.

For an existing beta.3 supervisor reporting `spawn pnpm ENOENT`, a newer candidate
cannot repair the updater that must install it. The VM agent must first expose a
real pnpm launcher in that supervisor's PATH. With working Corepack it can use
`corepack enable pnpm --install-directory /absolute/user-owned/bin` and include
that directory in the service PATH. Verify the pinned version under the same user,
PATH and working directory as the service. Schedule any needed service restart
after the requesting turn ends, then verify its fresh heartbeat and Telegram reply.
Keep the deployment, accounts, images and job receipts intact.

Read `ez updates status` after repair. For `failed` or `rolled-back`, prepare the
same candidate again and apply the new job; do not edit the old receipt. Only
`recovery-required` uses `ez updates recover <job-id>` to restore the prior runtime.
Finish the requesting turn after queuing either operation. Verify the main relay
before requesting a separate plugin upgrade.

Codex version discovery parses machine-readable stdout separately from package
manager notices on stderr. Invalid stdout fails with a named discovery error;
it is never repaired by stripping arbitrary lines. A historical generic JSON
parse error alone does not establish which command or output stream caused it.
Reconcile the job's completed stages and installed state before retrying.

## Agent interface

Telegram `/status` shows the relay's loaded version, fresh host version and
installed plugin versions alongside work/queue health. Isolated deployments read
plugin IDs/versions from the broker's generated inventory, even while an executor
heartbeat is fresh. Host-capable deployments use fresh host heartbeat metadata.
The relay gets no plugin registry or Docker access.
Plugin versions in Telegram are explicitly installed versions, not live-provider
verification. Stale or legacy host metadata is shown as unavailable/unknown.

Use `ez status` (also `ez updates status`) for `{main, plugins, jobs}`. Status now
returns an object; the previous bare job array is under `jobs`. It is read-only
and does not contact npm, start services or require an upgrade job to exist.

`main.installedVersion` comes from the active package binding. `runningVersion`
comes from a fresh polling heartbeat written by the running relay; `main.host`
reports the host transport separately. Versions are captured when each process
loads, so an older running process is not relabeled by a newer installation.
Old releases without heartbeat versions, stale/offline services and unreadable
evidence report `runningVersion: null`; never infer a running version from the
installed version alone.

Each plugin includes `installedVersion`, runtime state and service health.
`runningVersion` is the registered plugin version only when all declared services
are running with image IDs matching the registered deployment's expected images.
This is deployment-image evidence, not a provider account/delivery check. Stopped,
partial or mismatched deployments report a null running version; Docker failures
report unknown while keeping installed versions visible. Plugins need not be Node
packages inside their containers: status does not execute commands inside them.
`ez plugins status <id>` also includes its registered `installedVersion`.

Check both installed and running versions after an upgrade before reporting it as
live. A healthy container alone does not prove a Telegram or plugin reply.

```sh
ez updates check
ez updates policy main                 # defaults: automatic, beta
ez updates policy whatsapp stable      # opt into stable-only updates
ez updates policy main manual          # disable unattended upgrades
ez updates prepare main --version 0.1.0-beta.4
# Or a local candidate, independently of npm:
ez updates prepare whatsapp --file /absolute/candidates/whatsapp.tgz
ez updates apply <returned-job-id>       # explicit owner-requested candidate
# Automatic registry release within saved policy:
ez updates apply <returned-job-id> --automatic
ez updates status
```

Examples are candidate version placeholders, not a claim of published versions.
`prepare` downloads from npm or reads a local tarball, checks integrity, rejects
unsafe archive entries, and records identity/version/hash. It does not stop a
service. Local candidates never qualify for `--automatic`; an explicit request
is required. Stable automation excludes prereleases, major changes and 0.x minor
changes, except moves between release-counter `0.N.0` versions. Beta policy permits compatible prereleases. Downgrades are rejected;
rollback is a recovery operation for the previous installation only.

`apply` records one durable queued job. **For a core upgrade from a runtime without the handoff contract, the agent must finish its turn after queuing it** so the supervisor can drain native work. New compatible runtimes can swap while native work continues. A plugin upgrade can complete while that turn continues; only plugin-call admission is held during activation. Calls already executing finish first.
One job at a time; an unresolved recovery blocks new upgrades. The agent processes
multiple requested packages over successive update requests.

The exact archive is reverified and re-extracted before execution; editing a
prepared tree cannot substitute code. Main dependencies install with the frozen
lock and lifecycle scripts disabled. Images build before services stop. The host
pins the previous relay image, saves a private backup and replaces the runtime
and host child. Plugin replacements use the registry lock and canonical project
and volumes. Running plugins restart with a health check; stopped plugins stay
stopped and report `runtimeVerified:false`. Upgrading never links an account.

## Recovery and limits

Job receipts live privately under `tools/updates/<job-id>/`. `status` omits private
rollback configuration. States are prepared, queued, applying, completed, failed,
rolled-back and recovery-required. A service restart recovers an interrupted
applying job before resuming normal work. A failed build leaves the old runtime
running. Failed activation restores the previous code/configuration and checks it.
If recovery itself fails, inspect and fix the reported infrastructure problem,
then use `ez updates recover <job-id>` and finish the turn. This retries only the
saved code/configuration recovery, not provider operations. If the original relay
is already running and healthy with the exact saved immutable image, recovery
keeps it while restoring the host and bindings. This also works when Docker
has removed that image index but retained the original container. Other images
and unhealthy relays still require the normal Compose replacement.
An update never wakes the agent or injects wrapper state into its session; the
owner or agent inspects receipts with `ez updates` when asked.

Backups contain credentials and must stay private. Main backups cover only the
deployment files (`docker.env`, `host-executor.json`, `agent.json`, `purpose.md`,
`relay.env`). Plugins back up existing named
volumes while their services are stopped, using the previous image's `tar` and
read-only volume mounts; archive output is written by the host with mode 0600.
No backup deletes live data or revokes credentials. After a successful update, the
supervisor retains the newest completed backup per target and removes backup
directories from older terminal receipts (`completed`, `failed` or
`rolled-back`). Queued, applying and recovery-required jobs are never pruned. Old
package roots remain available until they are no longer needed for the active or
immediate rollback path; backup cleanup does not remove them. A cleanup
failure is recorded on the completed receipt and does not turn a successful
update into a rollback. The supervisor repeats this reconciliation at startup so
a release restart also cleans backups left by a crash window or by the release
that installed the policy.

Each main update builds one relay image, tagged `ez-upgrade-<hash>` and recorded
on its receipt as `image`. The hash includes the deployment directory, so agents
sharing a Docker daemon never share a tag. After a successful main update, the
updater removes the images recorded by that agent's other `completed`, `failed`
or `rolled-back` receipts, keeping the new one. An unresolved recovery blocks new
updates, so no pending rollback needs them, and Docker refuses to remove an image
a container still uses, which is skipped. Each removal is limited to 30 seconds;
an image that is in use or slow stays recorded and is tried again after the next
update, and the receipt's `imageCleanup.removed` lists what was removed. A failure
to read the receipts is recorded as `imageCleanupError`. Neither turns a successful
update into a rollback. Images built by earlier versions carry no receipt record
and stay until removed manually.

The updater accepts only matching state-schema and protocol contracts and an
unchanged effective deployment layout. The reviewed beta.34 runtime migration
allows the optional empty `EZ_ISOLATION` passthrough and a changed purpose-file
fallback when the deployment already binds `EZ_AGENT_PURPOSE_FILE`; the job
receipt records that migration. Plugins may add command routes to existing
services or remove routes (the removed alias leaves the registry); a kept route
and all services, privileges, volumes and other deployment configuration must
remain unchanged. Incompatible changes fail
before replacement, even for an explicit candidate, and need a separately
reviewed migration rather than an override flag. Release authors must truthfully
declare schema compatibility. Code rollback **does not rewind private state**,
provider cursors or operation receipts; uncertain actions are never replayed.
Docker health is not proof of live provider identity or delivery.

Plugin recovery keeps already-running containers only when every declared
service is healthy and its image matches the saved plugin revision. It restores
the saved registry and Compose bindings without another restart in that case.
Missing, unhealthy, stopped or unverified images follow the normal replacement
path; no private state or provider operation is replayed.

The updater also records the exact Library beta14 command migration: it removes
the retired `library-document` route and changes `library-query` from
`query-context` to `search`, while requiring every other manifest and deployment
field to remain unchanged. A completed main upgrade exits the active supervisor
after publishing its receipt; the retained bootstrap is then restarted by the
host service and loads the new package root.

The updater also records the Library migration `library-workspace-mount-v1` (introduced by beta.24), which accepts only the new `workspace: true` read-only mount on the `library` service with every other manifest and deployment field unchanged; a workspace mount is never accepted otherwise, because it grants a plugin read access to the agent workspace. It is defined by that change rather than by a version pair, because the automatic updater prepares the newest release directly: an agent on any older Library release takes it in one step. Define a new reviewed migration the same way, or an agent more than one release behind it never updates automatically.

## Contributor acceptance

Every main/plugin release must declare `package.json.ezRelease`:

```json
{"protocol":1,"kind":"plugin","stateSchema":1,"mainProtocol":1}
```

Use `kind: "main"` for the main package. `stateSchema` is the compatibility epoch
for persisted state: keep it only when the previous release can safely read state
written by the new one. Increment it for incompatible writes; this updater will
refuse that migration. `mainProtocol` identifies the supported updater/registry
contract, currently 1. Plugin package and manifest versions must match.

Explicit model/effort fields remain stored as selected. Unset values are no longer
filled by router policy; legacy records with omitted effort use native defaults.
Upgrading does not invent an explicit setting for an omitted field.

Verify upgrade from the previous supported artifact, retained identity/state,
failed-health rollback, and rejection of incompatible candidates. Main runtime
changes also need supervisor restart and requesting-process-exit tests. Run
`pnpm verify`, `pnpm run release:check`, packed Docker builds and
`node docker/upgrade-smoke.mjs` with a local `EZ_WHATSAPP_SOURCE` containing the
WhatsApp fixture. The smoke uses synthetic transport only. VM installation,
agent-led upgrades, restart and real account acceptance remain separate QA gates.

Beta policy discovers the newer of npm latest and the legacy beta tag. Stable-only
policy selects non-deprecated versions without a prerelease tag, even when latest
is a prerelease: legacy betas and `0.N.0-rc.M` candidates are excluded, while a
`0.N.0` release is followed.
No eligible version is reported as available:null with newer:false. Older installed
updaters need an exact-version core update to adopt this discovery behavior.

## Operating-agent instructions

Ez writes workspace `AGENTS.md` only as the initial seed. Setup, update binding
(init with a host config, `enable-updates`, upgrade and rollback) and upgrades never
rewrite it afterwards, so its content, mode and ACL stay as the owner and agent left
them. Do not reinsert coding, KISS, contribution or repair loops into operating
minds. Inventory and usage are generated on read.

Codex, Grok, OpenCode and Claude Code discover workspace `AGENTS.md` natively
(Claude Code loads it when the workspace has no `CLAUDE.md`). Fresh and resumed owner input is literal; ez does
not surround it with policies, tool recipes, repair instructions or history.
The native engine owns instruction loading and its context/token overhead.
Already running sessions retain their current context until native reload.

Desktop start/resume configuration binds the current run's sanitized environment;
message commands no longer require a prose environment prefix. Existing
credentials, permissions, queues, busy replies, scheduling and monitoring are
preserved. Restricted contact tasks retain their separate
bounded instruction scopes. For delivered busy replies absent from the native
conversation, the owner engine can call `ezenciel-agents-schedule context`.

Keep identity and purpose in the agent's own `AGENTS.md`. Instructions cannot
grant permissions; explicit owner requests take precedence within existing
execution authority.

Update discovery runs independently of active host work. A discovery failure is
logged locally and retried at the next regular six-hour check; it does not stop
the host or create a repair task. An automatically failed or rolled-back version
is not retried until a newer version appears or the owner explicitly retries.
Inspect `ez updates check` and `ez updates status` for target diagnostics.
Actual update transactions retain their existing admission, drain and rollback rules.

### Isolated broker readiness

Isolated core activation and rollback explicitly recreate only `plugin-broker` with
`--no-deps --force-recreate --no-build --pull never --wait`. Core activation uses the newly built image and rollback uses the recorded old image to refresh the single-file host binding. Plugin-only activation and rollback change directory-mounted registry files, verify the existing broker in place, and refresh its generated plugin-version inventory. They preserve the broker socket, relay and native sessions. Host-capable updates do not
start a broker. Existing update admission and drain remain authoritative.

Socket health is liveness only. Before reporting completion, the updater runs
`docker/broker-readiness.mjs` inside the actual broker, with expected SHA-256
fingerprints of the host binding, registry and registry configuration. This
bounded diagnostic checks socket existence, agent/registry ownership, packaged
source identity, declared command routes, folder grants and reviewed network
pins. It reads state without rewriting Compose files, executing a plugin,
creating authorization or supplying `EZ_RUN_ID`. Fingerprints are checked again
after validation and on the host; a changed binding fails verification.
`brokerReadiness` and `rollbackBrokerReadiness` in update status are structural
readbacks at that transaction, not continuous health or native invocation proof.
A failed refresh or probe enters the existing rollback/recovery path.

A genuine authorized native invocation through the bound launcher, with its real
receipt, remains separate acceptance evidence. Structural readiness and Docker
health cannot prove provider delivery or a successful native command. Do not
invent a run ID for that evidence. The synthetic regression is
`EZ_RELAY_IMAGE=<exact runtime image ID> node docker/broker-update-smoke.mjs`;
it uses disposable Linux state, no credentials or provider calls.

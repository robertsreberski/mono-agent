---
title: "CLI command reference"
description: "Reference every mono-agent command, flag, exit code, environment-loading rule, and lifecycle or observability report."
sidebar:
  order: 3
---

This page documents every `mono-agent` command and its flags, verified against the CLI implementation. It also covers the two cross-cutting behaviors you hit on most invocations: automatic `.env` loading and the per-section reports `validate` and `start` print.

Run `mono-agent help` (or bare `mono-agent`, `--help`, `-h`) for a grouped, one-line-per-command summary under the **Setup / Check / Run / Console / Observe / Maintain** headings, with a `[--json]` marker on the commands that accept it. Drill in with `mono-agent help <command>` for that command's full flags and behavior notes, or `mono-agent help notes` for model references, fallback chains, and env-file rules. `mono-agent help <alias>` resolves the permanent aliases (`doctor` → `validate`, `setup` → `init`), and a removed command (`recipes`, `sessions`, `metrics`, `audit-runs`, or `backfill`) prints its replacement pointer. An unknown command or an unknown flag prints the error plus the grouped summary and exits with code `2`; `help <unknown-topic>` prints a stderr usage error listing the valid topics (without the summary) and also exits `2`.

## Exit codes and `--json`

Every command follows one exit-code contract:

| Code | Meaning |
| --- | --- |
| `0` | Ran and succeeded (the operation completed; a gate passed; `ok` is true). |
| `1` | Ran but failed — a gate reported errors or an operational error occurred (`ok` is false). |
| `2` | Usage error — an unknown command/flag, a missing argument, or a flag on a command that does not support it. |

The read/status commands accept `--json` for scripting: `preflight`, `validate`, `config`, `presets`, `status`, `sandbox status`, `install-skill --project --check`, `runs report`, `runs audit`, `memory`, and `continuations`. In `--json` mode:

- stdout is exactly one JSON object with a top-level `ok: boolean` and the command-specific payload fields flat beside it (no `{ok, data}` wrapper), with no ANSI and no human prose.
- Except for the versioned `preflight` envelope below, when a command fails but can still emit JSON, the object is `{ "ok": false, "error": { "code", "message" } }`.
- Hints, warnings, and deprecation notices go to stderr, never stdout.
- Secrets are redacted exactly as the human view redacts them; a raw secret value never appears in JSON output.

`--json` is rejected with a usage error (`2`) on the lifecycle/interactive commands (`init`, `auth`, `start`, `stop`, `restart`, `logs`, `tui`, `web`) and on `sandbox setup`/`sandbox check` and `install-skill` without `--project --check`, rather than being silently ignored.

## Running build identity

`GET {basePath}/v1/info` can include `build` (package `version`, optional full
Git `commit` and `sourceState`, and optional verified managed runtime `closureId`
and `nodeAbi`). It also returns `startedAt` with build metadata so a console can
match the observation to the registry's process generation. The recognized
build fields are bounded to 512 bytes in total; unrecognized build fields are
ignored within the existing `/v1/info` body limit. Missing or invalid build
metadata does not make the agent unavailable. `mono-agent --version` continues
to print the package version.

## `update`

`mono-agent update` updates the install that runs the CLI to its channel
target and restarts its managed services onto it. `mono-agent update status`
shows which build the install offers and what its channel targets.

```bash
mono-agent update status                    # check the channel (paced), show the status and what an update would do
mono-agent update status --channel stable   # select and remember the channel, then show it
mono-agent update                           # build the target, restart every running agent, then the console
mono-agent update --agent personal --console  # build the target, restart only these services
```

- **Linux.** `mono-agent update status` checks the target and lists the Mono
  systemd user units with their proven ownership and running build.
  `mono-agent update` refuses on Linux with `systemd-apply-unsupported` before
  anything changes: pull and build the checkout by hand, then restart each
  service. See [Linux background services](./linux-services.md#updates).
- **Update.** On a macOS source checkout, `mono-agent update` checks out the
  channel target in place (nightly fast-forwards local `main`; stable checks
  out the release commit detached), installs exactly the lockfile, runs the
  root build and attests it. It then restarts every owned running agent
  (sorted by name) and finally the web console onto that build. A busy agent
  is interrupted by the ordinary graceful stop, as `mono-agent restart` would.
  An agent that is not running is not started; it uses the new build when it
  is next started. `--agent <name>` (repeatable; folder name or full label)
  and `--console` restart only those services; the target is still built. The
  work runs in a one-shot background job that survives the console being
  replaced and the command being interrupted; the command follows it and
  prints each step. Before the first restart, every selected agent is
  validated and the new runtime is staged once; any problem stops the update
  with nothing restarted. Right before each restart, under that service's
  lifecycle lock, the update re-checks that the service is still the one it
  planned (loaded state, definition, owner); a service restarted or stopped
  from elsewhere meanwhile is left untouched and reported as changed. The
  first failed restart stops the sequence: later services keep their old
  build and the console is not touched; nothing already restarted is rolled
  back. A failed agent keeps both of its definitions and its recovery helper
  (it is never left with both unloaded). The previous console is never
  restored once its replacement may have started; if that replacement does
  not come up, the update fails and says so. Running `mono-agent update`
  again builds nothing new and restarts only the services that are not on
  the target yet (including an agent or console a failed update left
  stopped; `mono-agent web restart` also recovers the console); when
  everything already runs it, it says so and starts no job. On target means the target commit with clean source provenance. An
  updater that ended without finishing is reconciled by the next update.
  After a failed in-place build, build the checkout by hand
  (`pnpm install --frozen-lockfile && pnpm run build`) before updating again:
  the updater itself is built from the checkout. The console replacement
  keeps the console's Settings-made appearance. Refusals
  (dirty or diverged checkout, another build running, low disk space, an
  agent whose recovery helper predates the build guard, and others) are all
  listed before the checkout or any service changes (a `--channel` given on
  the same command is saved first). The last operation and each service's state
  appear in `update status`; the updater's private log is
  `~/.mono-agent/updates/apply-runner.log`. A new update or move runs its
  one-shot updater from its own verified copy of the install's CLI under
  `~/.mono-agent/runtimes/update-runner/`, never from the runtimes running
  services are pinned to, so preparing or repairing it cannot invalidate
  their proofs; a move an earlier build started resumes with its recorded
  runner. npm and pnpm output is never
  kept, not even in that log, because it can carry a credential no pattern
  recognizes. For each npm or pnpm step the log records the step, its exit,
  whether it timed out, and only the error codes the tool printed (pnpm's
  `ERR_PNPM_*`, npm's `code E*`). The journal, `update status` and `--json`
  carry fixed failure text, such as `pnpm install exited 1`, never tool
  output.
- **Build tool (pnpm).** The build uses a pnpm compatible with the target's
  `packageManager` pin: the same major version, at or above the pinned
  version. Only three places are checked: next to the Node that runs the
  update, `/opt/homebrew/bin/pnpm` and `/usr/local/bin/pnpm` (never your
  `PATH`, shell profile or `PNPM_HOME`; a Corepack, volta, asdf or mise shim
  in one of those places is ignored without being run, using the fixed list in
  [setup security](../reference/setup-security.md), and a custom wrapper
  outside that list is run once with `--version`). Every `pnpm` call of the
  build, including nested ones, runs the chosen pnpm. The target must pin
  an exact release (`pnpm@X.Y.Z`); a prerelease or range pin is refused.
  Otherwise the
  updater uses its own copy of exactly the pinned version under
  `~/.mono-agent/updates/tools/`, installing it first when needed with the
  npm next to that Node (`npm pack`, your `~/.npmrc` registry and proxy, no
  install scripts) and checking it against the pin's `sha512` hash before
  unpacking it. `mono-agent update` says which pnpm the build will use,
  including "will install"; only the background updater downloads, before
  it touches the checkout or stops anything. A copy installed earlier is
  re-verified and reused without a download. Every nested `pnpm` call of
  the build runs the same pnpm. When no compatible pnpm is found and the pin
  has no `sha512` hash, or no npm sits next to the Node, the update is
  refused before it starts: install a compatible pnpm in one of the three
  places. A download or verification failure ends the update before any
  change, with no fallback registry. An update that only restarts services
  onto an already-built target needs no pnpm.
- **Moving an npm installation to the managed clone.** On an npm
  installation whose channel is nightly
  (`mono-agent update status --channel nightly`), `mono-agent update` (no
  `--agent` or `--console`: the first move is every owned running service)
  moves this host to the managed clone. Prerequisites: macOS, your logged-in
  session, git, a pnpm as described under *Build tool* (the target is known
  only once the updater has cloned it, so a pnpm problem shows up then,
  still before anything stops; `update status` therefore reports the move
  as a candidate, see *Readiness*), about 4 GiB free under your home,
  and a free `~/.mono-agent/updates/source` location. If it contains only
  owner-private `discarded-op-*` directories from earlier moves, the
  confirmed update relocates them; inspect and move aside any other contents
  first. The command pins trusted `main`, the
  installed release's tag `v<installed version>` and the endpoint (the
  built-in HTTPS upstream, or the first `trustedUpstreams` entry), lists
  every refusal and starts a background updater from the npm installation's
  own packaged runner. The updater creates `source` (owner only), fetches
  the full history of `main` and the release tag into one object store
  (10-minute limit; the tips must still be the pinned ones), proves the
  installed release is that tag on trusted `main`, refuses a lower target
  version or a Node outside the target's `engines`, publishes the checkout
  as `repo` without ever replacing anything there, selects (or installs) the
  build's pnpm, installs and builds the clone with it on the updater's Node,
  attests it, and stages the new
  runtime. Only then does it restart each running agent (busy ones are
  interrupted), then the console, onto the clone, which becomes their
  controller; services keep their folders and configuration and from now on
  run on the updater's Node. Agents that are not running and services
  another install controls are left alone. Last, it binds the update policy
  to the clone (keeping your trusted upstreams, registry, `autoCheck` and
  `allowConsoleApply`). The npm installation, your `PATH` and npm's global
  packages are not changed: `mono-agent` on your `PATH` stays the npm CLI,
  and the clone's guard refuses it for the moved services; use
  `node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"`.
  If the move fails or is abandoned before any service stops, the services
  and policy stay unchanged. The updater sets the partial clone aside under
  `~/.mono-agent/updates/discarded/<operation>/repo` so `mono-agent update`
  can retry. If the updater handles a failure itself, it keeps the newest
  discard and prunes older checkouts it can prove it created. A
  confirmed retry also relocates a legacy `source/` containing only private
  `discarded-op-*` directories. Inspect mixed or unrecognized contents on
  the host; the updater leaves them alone. A failure after a stop leaves the
  move *interrupted*: services already moved keep running on the clone, and
  until it is resumed nothing else can start and the update policy cannot
  be changed. Run `mono-agent update` again (no other options) to resume it
  with the same target and services; Settings → Console → Updates offers
  **Resume move**. Stable on an npm installation stays check-only; install
  stable releases with npm.
- **Install.** Detected from the CLI's own package location: a source checkout
  (whose `.mono-agent-build.json` provenance marker names the built commit and
  clean/dirty state), the managed clone (below) or an npm installation. The
  managed runtime closure is not an install; run the install's own CLI.
- **Managed clone.** A clean, built checkout of the trusted upstream at
  exactly `~/.mono-agent/updates/source/repo` can be enrolled as the
  *managed clone*. `source` must be a real directory that only you can access
  (`chmod 700`), `repo` a real directory you own that no one else can write,
  with its own `.git` directory (not a linked worktree or a redirected common
  directory); no part of the path may be a symlink. Any other checkout inside
  `source` is refused. To use it, prepare it yourself (`git clone` the trusted
  upstream into that path, then
  `pnpm install --frozen-lockfile && pnpm run build` in it) and run its CLI:
  `node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js" update status --channel nightly`.
  That enrolls it when no update policy exists or the previous package root
  is provably missing, its layout passes the checks above, and its `origin`
  is a trusted upstream. It cannot replace a live enrollment, and no other CLI
  can replace the clone's enrollment while its package is present. A
  checkout at that path that is already enrolled as an ordinary checkout
  (including an older enrollment that does not name its package yet) stays
  one. Services you start with the clone's CLI are then updated in
  place on either channel, from the clone's CLI or **Settings → Console →
  Updates**, exactly like an ordinary checkout; every update re-checks the
  layout right before it changes the checkout. The clone belongs to the
  updater: running your own git commands in it, or adding worktrees to it,
  is not supported. Only the clone may move from a detached stable release
  to nightly: the update proves the detached commit is that upstream
  release, that local `main` is absent or a plain branch, that the clone has
  no other worktree, that both fast-forward to the nightly target and that
  the target's app version is not lower. Right before the change it checks
  that local `main` has not moved, then attaches the checkout to `main` at
  exactly the target commit in one step (also when the target is the same
  commit). If the update stops after that step, the clone is simply on
  `main` at the target, like any nightly checkout; when its build was not
  finished, updates refuse until you run
  `pnpm install --frozen-lockfile && pnpm run build` in the clone, then
  `update` again with the clone's CLI. An ordinary
  checkout must be on `main` for nightly. While the policy enrolls the clone,
  `update status` (and `detail.controller` in JSON) names the clone as the
  controller and the command to run it with; nothing runs it for you.
  Another mono-agent CLI, such as an npm one on your `PATH`, refuses `start`,
  `restart` (including `--clear-sessions`), `stop` and
  `web start|restart|stop|reset` for a service whose definitions point to the
  clone, even when launchd cannot confirm it: "This service is controlled by
  the managed clone. Use
  `node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"`
  followed by the same command." There is no override. When the service's
  definitions cannot be read, what launchd has loaded contradicts the
  definitions on disk, or a running service records no controller, it
  refuses and asks you to retry. Before
  the clone's CLI stops a service it controls, it reserves the service in
  `~/.mono-agent/updates/managed-clone-stopped.json` (it does not stop it
  when that cannot be saved) until the clone starts it again. When it cannot
  tell who controls the service, the clone's `stop` refuses, reserves
  nothing and asks you to retry; if that persists, restart the service with
  the CLI that should control it, then stop it. If that file
  becomes unreadable, other CLIs are refused on every service not proven
  controlled by another install, and the clone's CLI cannot stop a service
  it controls, until you repair the file or, once every service it reserved
  runs again under the clone, remove it. A service proven controlled by
  another install, or with no definitions and no reservation, is never
  claimed. If the enrolled clone's layout can no longer be verified (for
  example `repo` became a symlink), no CLI is treated as the clone and
  nothing it reserved is released. If `~/.mono-agent/updates/policy.json`
  becomes invalid while `~/.mono-agent/updates/source/repo` exists, every
  CLI refuses these commands until you repair the policy, or remove it and
  re-enroll the clone with its CLI. Status, logs and foreground runs are not
  affected, and nothing changes on hosts whose policy does not enroll the
  clone (with an invalid policy: hosts without that directory). CLIs from
  releases before this version do not have this check.
- **Channels.** `nightly` (default for a checkout) is the trusted
  `origin/main` tip, compared by commit, so a new commit with the same package
  version is still reported. `stable` (default for npm) is the npm `latest`
  release of `@mono-agent/app`; on a checkout its `v<version>` tag must be on
  the trusted main history and must declare that version, and its notes come
  from `CHANGELOG.md` at the tag. A downgrade is never offered. The managed
  clone follows the same rules on both channels. Nightly on an npm
  installation shows trusted `main` as the candidate for the move to the
  managed clone (see above); its history is verified only when the move
  runs.
- **Trust.** The checkout's `origin` must structurally match the trusted
  upstream set, and the check fetches that approved endpoint (never the raw
  origin string) into private `refs/mono-agent-update/*` refs only. HEAD,
  branches, tags, the index, and the worktree stay unchanged. System and
  global git config are ignored for these calls, so put any ssh settings the
  upstream needs in your ssh config. Only the owner-private policy file can
  override the trusted upstreams or the npm registry.
- **Services.** On macOS the roster lists each managed agent and the web
  console as `owned` (controlled by this install's CLI, with the on-disk and
  loaded launchd definitions agreeing), `managed-elsewhere`, or `unknown`. It
  also shows each service's running build as matching or differing from the
  install (a build is only compared by full commit and clean/dirty state when
  the install or target has a commit) and marks owned services whose running
  build differs from the install as needing a restart. `loaded` evidence means
  both the agent and its recovery helper are loaded and agree with the plist on
  disk. Running builds come only from owner-private trace manifests bound to
  the loaded PID. A console started before this version shows `unknown` until
  it is restarted once with `mono-agent web restart`. `update status --json`
  adds `detail.services[].helperSourceGuard` for owned agents: `true` or
  `false` when the loaded helper's runtime is verified, or `null` when it
  cannot be proven.
- **Update hold.** `update status` reports the checkout's update hold, including
  whether the file is unreadable or unsafe. In JSON this is `detail.updateHold`.
  An update holds the checkout while it builds and restarts, so scheduled
  recovery stays on its private runtime; the hold is cleared when the update
  ends.
- **Plan view.** When a target is known, `update status` lists what
  `mono-agent update` would do to each service: will restart, on target, not
  running, or managed elsewhere (`forecast` in JSON). It uses the same
  evidence the update uses, including an agent's own trace registry when it
  does not publish to the machine-wide one, and starts nothing.
- **Readiness.** `update status` also runs the read-only checks that
  `mono-agent update` makes before it starts and lists every blocker at
  once, each with its detail and next step. The checks are: your logged-in
  session, the strict service roster, an earlier update's hold or unfinished
  journal, the build lock, free disk space, git, and the checkout's state and
  layout, with the branch rules (nightly fast-forwards local `main`; stable
  starts from `main` or a detached release). For a checked target that is
  already in the checkout, they also cover whether it fast-forwards the
  checkout, its history, its layout and the pnpm the build would use: a
  compatible host pnpm, the updater's verified private copy, "will install
  pnpm X", or why none can be installed. A host pnpm's version is read from
  its package's `package.json`; a pnpm known only by running it (a custom
  wrapper or a compiled binary) is listed as checked when the update runs,
  not as a blocker. A service whose ownership is unknown is named with its
  reason. An orphaned controller, whose recovery helper records a CLI from a
  removed install or checkout, is reported in those words. Adopt it by
  restarting it once from this install (`mono-agent restart` in its folder)
  or stop it, then check again. An earlier in-place update's hold is not
  listed only when the next update provably clears it: its journal names the
  same operation and launchd proves that updater ended. A first move that
  ended before it stopped any service, whose checkout location the next
  move provably retires, is not reported as still running either. For the
  managed clone's move from a release to nightly, its local layout (a plain
  local `main`, no other worktree) is checked too. The readiness
  assessment itself never fetches, downloads, writes, takes a lock or runs a
  build tool. `update status` otherwise behaves as before: it may still run
  its paced update check (and record its result), and `--channel` saves the
  channel. `--json` adds `detail.readiness`: `state` (`ready`, `candidate`,
  `blocked` or `not-assessed`), `blockers[]` with `code`, `message`,
  `remedy` and `services[]` (`label`, `displayName`, `reason`),
  `buildTool`, `unverified` and `checkedAt`. On an npm installation on nightly the first
  move is a *candidate*: it is offered once these host checks pass, but the
  target's pnpm pin, the pnpm it needs, its history, registry access and the
  build are verified only after the updater has cloned it. If that
  preparation fails, nothing is moved and the clone location is freed for a
  retry. Readiness cannot prove future registry access, build success or a
  change on the host after the check: `mono-agent update` and the updater
  re-check everything under their locks. A refused `mono-agent update`
  lists every refusal the same way; in JSON each refusal adds `remedy` and
  `serviceDetails`.
- **Policy.** `--channel` writes one owner-private policy file under
  `~/.mono-agent/updates/` (the first `mono-agent update` enrolls the install
  with its default channel if there is no policy). Another install is refused
  without a prompt or a policy write. Use the enrolled install; local status
  shows its command or package path when verified. To enroll a replacement
  with `--channel`, the previous package root must be provably missing under
  the account home on the same filesystem as the update state directory. An unreadable path,
  dangling symlink or unknown binding is not absence. A different install
  starts with default update settings rather than the previous install's
  opt-outs, but keeps host upstream and registry overrides. A newer verified
  generation of the same installer can rebind and keep its settings without
  taking over the old generation's services. Rebinding also keeps settings
  if the enrolled generation is provably missing and its path belongs to
  the surviving private installer root. An older generation cannot take
  over a live enrollment. Repair or remove an invalid policy before retrying.
  For a legacy policy without a package binding, use the checkout it names,
  then refresh the binding with `--channel`. If local status cannot verify
  the enrolled path, first confirm that no other install controls services,
  then remove `~/.mono-agent/updates/policy.json` by hand and retry.
  Background checks are on by default; opt out with `"autoCheck": false` in
  the policy file. Eligible managed consoles can also apply from
  **Settings → Console → Updates**; set `"allowConsoleApply": false` to
  disable console-started updates without disabling the CLI. This version
  writes a new policy file version; a console still
  running an older build reports the policy as invalid until it is updated.
- **Background checks.** With `autoCheck` on (the default), the managed
  web console checks shortly after it starts and then about every 6 hours; a
  scheduled check re-reads `autoCheck` under the check lock, so disabling it
  stops a queued check too. What a check contacts depends on the install and
  channel: nightly on a checkout fetches from the trusted git upstream; stable
  on a checkout reads the npm registry and fetches the release tag from the git
  upstream; stable on an npm install reads the npm registry and requests the
  GitHub release notes only when an update is offered; nightly on an npm
  install asks the trusted upstream for exactly `main` and the installed
  release's tag with one `git ls-remote` (30 seconds; nothing is cloned or
  fetched). A failure only marks the last result stale.
- **Pacing.** Before any upstream request, a check records an owner-private
  attempt record under the check lock; within 60 seconds of an outbound
  attempt for the same channel, trust and build inputs, another check (from
  the CLI or any console, successful or failed) does no upstream work, reports
  `recently_checked`, and shows the latest result (or says to retry shortly
  when there is none yet). Switching channel and checks that need no upstream
  request never hold a check back; an attempt time more than a few seconds in
  the future (beyond five seconds of clock skew) is ignored. Fetches never prune, never follow tags, ignore configured refmaps,
  and allow only the approved endpoint's transport (`GIT_ALLOW_PROTOCOL`). Git
  children run in their own process group. While the leader is running, a
  deadline, output overflow, cancellation, or Ctrl-C kills the group. A
  helper process that outlives its leader is not signalled.

`status` exits `0`; a failed check is printed (and returned as `checkError` in
JSON) while the last known result stays visible, marked stale. `update` exits
`0` when the update succeeded or there was nothing to do and `1` when it was
refused or failed; usage errors exit `2`. `status --json` prints the same
snapshot the console shows plus a CLI-only `detail` with local paths.

## Console-initiated supervised agent restart

The browser's selected-agent Restart action and an agent's web-only
`ProposeRestart` card are **not** `mono-agent restart` and do not run a shell
command. They request one supervised worker through its operator HTTP
endpoint; the proposal tool only suggests, and a human confirms the web
request. `GET {basePath}/v1/info` advertises `capabilities.restart` with a
supported flag and short refusal reason; an older/malformed capability is
unsupported. `POST {basePath}/v1/restart` is keyless and requires a verified supervised worker.
The adapter returns `202` only after the supervised CLI host synchronously
commits a single operation id and its nonzero exit disposition; overlapping
requests return `409` with that same id. A `202` is acceptance, not proof that
another process became ready. See [web-console restart](./web-console.md#restart-one-agent)
for the operator-facing stages and two-minute confirmation bound.

**Internal worker exit code `42`** marks an accepted supervised restart. This
is deliberately outside ordinary CLI command result codes `0`/`1`/`2` above:
the worker stops gracefully and releases its lease, then exits nonzero so its
supervisor relaunches it. Exit `0` would retire the worker under launchd's
`KeepAlive.SuccessfulExit=false` and systemd's `Restart=on-failure`.
Verification reads the **loaded** supervisor's ownership of this PID, worker
identity and relaunch policy again when requested. On launchd, `launchctl print`
represents that policy in `semaphores = { successful exit => 0 }`; absence or
`=> 1` is not support. systemd requires an active loaded matching unit with a
nonzero-exit relaunch policy (`Restart=on-failure` or `always`); `Restart=no`
is unsupported. `RestartPreventExitStatus` or `SuccessExitStatus` naming exit
`42` also refuses support: either setting defeats nonzero relaunch. The installed
systemd unit limits restarts with `StartLimitIntervalSec=60` and
`StartLimitBurst=5`; roughly a sixth rapid start within 60 seconds leaves the
unit failed until it is explicitly recovered. A signal before acceptance
prevents it; a signal after acceptance cannot change the committed nonzero
exit to exit 0. A **second external** `SIGTERM` after the shutdown listener is
removed takes the OS default action instead of making an orderly restart
promise. Once accepted teardown has completed, a bounded 10-second fallback
forces exit 42 if an unrelated referenced handle prevents the process from
draining on its own. None of this changes the explicit CLI `restart` lifecycle
command.

## Recovering services pinned to a replaced runtime

On macOS each managed agent, the web console and their recovery helpers
are pinned to one finalized runtime under `~/.mono-agent/runtimes/agent-app/`
by a path-free proof that names its exact install. Services started from the
same CLI build share that runtime. If it is later repaired in place (for
example, another service's start or restart found a metadata change that
its full verification refuses), the running services keep serving from what
they already loaded, but their proofs no longer match what is at that path.
Nothing restarts them automatically, and the set-aside copy is never trusted
again. You may then see:

- the console's agent Restart fails with *The pinned runtime no longer
  matches this agent. It may have been replaced.*; retrying it there fails
  the same way;
- the recovery helpers refuse to run, and `mono-agent update` (or the
  console's Apply) refuses because a loaded recovery helper could not be
  verified (that refusal has other causes too, such as a slow check, so
  retry it once first).

A pinned runtime that is missing or fails integrity checks is reported
separately (*missing or unsafe*, *failed integrity checks*) and is recovered
the same way. Recover from a terminal, using the CLI that controls the
services: `mono-agent`, or on a host whose services run from the managed
clone, `node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"`
in its place (the managed clone refuses another CLI's lifecycle commands on
its services).

1. For each affected agent, one at a time: in the agent's folder run
   `mono-agent restart` and make sure it succeeds, then check that
   `mono-agent status` shows health `running`. The restart verifies (or
   repairs) the runtime once and rewrites the worker and its recovery helper
   from it with fresh proofs.
2. Then the console: `mono-agent web restart`, then `mono-agent web status`
   until it is running. Do this from the terminal, not from the console.
3. Only then retry what failed: check `mono-agent update status` before
   updating again, or use the console's Restart.

New updater runners do not cause this: since this release they are prepared
and repaired in their own namespace, `~/.mono-agent/runtimes/update-runner/`.
A move that an earlier build already started keeps its recorded runner
(possibly inside `agent-app`) when it is resumed. If the install's own build
predates the separate namespace (for example, a rolled-back checkout behind a
newer console), the update or move is refused before anything starts; update
it from a terminal with the install's own CLI. Any other in-place repair of a
shared runtime can still strand the services that share it; recover them the
same way.

## Command summary

| Command | Purpose | Key flags |
| --- | --- | --- |
| `init` | On a TTY with no flags, run the guided readiness path: name the agent, enter its exact `IDENTITY.md` → `## Role`, search the bundled Pi provider catalog and local discovery, configure exact route efforts, verify every selected route, then on macOS start the background agent and print the browser-first handoff (`mono-agent status`, `mono-agent web run --loopback`, open `http://127.0.0.1:5050`). Any flag or non-TTY invocation is scaffold-only; off macOS, configuration is manual. | `--preset`, `--with`, `--yes`, `--dry-run`, `--name`, `--model`, `--effort`, repeated `--fallback`/`--fallback-effort`, `--auth`, `--memory`, background work flags below |
| `setup` | Alias of `init`. | (same as `init`) |
| `presets` | List the built-in setup presets or show a preset's generated config, `.env.example`, and checklist. Replaces the removed `recipes` alias. | `list`, `show <id>`, `--json` |
| `auth login` | Run bundled Pi OAuth for Anthropic/GitHub Copilot/OpenAI Codex, or explicitly choose ChatGPT OAuth or an API key for `openai`; OpenCode-Go retains its API-key flow. OpenCode-Go uses masked TTY input by default; `--api-key-stdin` is the explicit headless input mode. Pi credentials are promoted under an owner-only lock with stale-lock repair only when safely proven. | `<provider>`, `--pi-auth-path <path>`, `--auth-method oauth|api-key` (`openai`), `--api-key-stdin`, `--config <path>` |
| `sandbox` | Inspect, install, or functionally prove the pinned SRT runtime. Managed setup is private-cache and macOS-only. | `status`, `setup`, `check`, `--json` (status only) |
| `preflight` | Check host capabilities without config, credentials, or providers; optional capabilities do not gate success. | `--json`, `--port <n>` |
| `validate` | Load every config section and report what would run, wait, or fail (`doctor` is an alias), including a read-only exact-byte inventory of this config's managed launchd stdout/stderr and retained generations. With `--preset <id>`, also report whether the preset's promised capabilities are live. | `--preset <id>`, `--consumer <path>`, `--config <path>`, `--env-file <path>`, `--json` |
| `config` | Print the resolved config field-by-field with each value's source (`env` / `json` / `default`), including every channel section, plus secret-placement warnings. | `--config <path>`, `--env-file <path>`, `--json` |
| `memory` | Preview, strictly audit, safely maintain, and move the configured memory store and its durable completed-turn intake. | `stats`, `today`, `show`, `search`, `top`, `audit`, `inspect`, `retry`, `resolve`, `rebuild`, `rollback`, `adopt-replay`, `forget`, `export`, `import`; `--strict`, `--limit`, `--bundle`, `--json` |
| `jobs` | Discover one running local agent and inspect or cancel its owner-private background Exec/Bash jobs. | `list`, `get <job-id>`, `cancel <job-id>`; `--agent <label\|sourceId>`, `--json` |
| `start` | Start the agent as a macOS launchd or Linux systemd user service, or as a foreground worker. Managed macOS start also installs fixed-policy recovery and log maintenance. | `--config <path>`, `--env-file <path>`, `--foreground` |
| `restart` | Restart the service for this config (starts it if stopped). macOS also maintains logs while the old writer is proven down and supports `--clear-sessions`; Linux rejects that flag without changing state. | `--config <path>`, `--env-file <path>`, `--clear-sessions` |
| `stop` | Stop the background instance and remove its owned launchd definitions or systemd user unit. | `--config <path>`, `--env-file <path>` |
| `status` | Show this config's service and readiness; macOS also lists other running instances. | `--config <path>`, `--env-file <path>`, `--json` |
| `logs` | Print and optionally follow the macOS log files or Linux user journal. | `--config <path>`, `--env-file <path>`, `--follow` / `-f`, `--lines <n>` |
| `web` | Operate the always-on browser conversation console for every discovered running agent. Bare `web` is read-only status/help; managed macOS start also installs its paired fixed-policy log-maintenance helper. | `start`, `restart`, `stop`, `status [--json]`, `logs`, `run`, `reset`, `compact [--dry-run]`, `time [--date] [--days] [--json]`; `--host <addr>`, `--loopback`, `--port <n>`, `--share-tailnet` |
| `sessions` (removed) | The Session Recorder launcher was removed; it now errors with a pointer and exits `2`. Use `mono-agent runs list` / `mono-agent runs show` (recorded-run diagnostics) or `mono-agent web` (live console). | — |
| `tui` (removed) | The terminal renderer was removed in the published `0.26.0` release; it now errors with migration pointers and exits `2`. | — |
| `harness sync` | Generate a workspace bridge for Google Antigravity. | `--target antigravity`, `--config <path>`, `--force` |
| `bridge` | Connect an external harness to one running mono-agent. | `acp`, `mcp`, `context`; see [Antigravity harness](#antigravity-harness) for `mcp` and `context`. |
| `install-skill` | Copy the authoring composer to coding harnesses and pair its documentation MCP companion, or check/update managed project-local skills. | `--target claude\|codex\|both`, `--force`, `--no-docs-mcp`, `--project`, `--check`, `--update`, `--json` (with `--project --check`) |
| `backfill` (removed) | Fails with migration guidance. Use `runs`, `runs audit`, or `runs report` for retained local artifacts; perform any final legacy export before upgrading with the complete version set you already operate. | — |
| `runs` | Read-only, offline reporting over local run summaries. `report` (default) aggregates status/failure-kind rates, duration percentiles, and cost totals; `audit` reports parse/status/failure-kind/stale-running totals without rewriting anything. | `report`, `audit`; `--artifacts <path>`, `--consumer <path>`, `--since <iso>`, `--until <iso>`, `--by model\|channel\|failureKind`, `--stale-after-ms <n>`, `--include-memory`, `--json`, `--config <path>`, `--env-file <path>` |
| `update` | Build this install's channel target in place and restart its owned running agents, then the web console, onto it; `status` checks the channel and shows the built commit or version, the target, what changed, and each managed service's ownership and running build. | `status`, `--agent <name>`, `--console`, `--channel <stable\|nightly>`, `--json` |
| `help` | Print the grouped command summary, a single command's detail (`help <command>`), or the notes block (`help notes`). | `<command>`, `notes` |

Every command is `cli` coverage. `start`, `restart`, `stop`, `status`, and `logs` are the background service commands; `start --foreground` is the cross-platform fallback. `stop`, `logs`, and `start --foreground` are real commands (they were absent from older feature listings).

## Host preflight

```bash
mono-agent preflight [--json] [--port <n>]
```

Runs in an empty folder without config, `.env`, credentials, provider imports,
configured memory, or trace-store access. The guarded executable dispatches it
before the normal CLI import graph; `doctor` is still the permanent alias of
`validate` with unchanged output and exit semantics. Both executables reject
unsupported Node before dispatch, printing found/required versions and Node
installation commands to stderr (exit `1`, including for `--json`).

`--port` is an integer from 1–65535 (default 5050). No remote endpoint or host
option exists. `--help`/`-h` and `help preflight` print lightweight help.
The versioned stdout object in `--json` mode has this shape:

```json
{
  "schemaVersion": 1,
  "operation": "host-preflight",
  "ok": true,
  "runtime": {
    "nodeVersion": "24.15.0",
    "requiredNode": ">=24.15.0",
    "nodeAbi": "137",
    "platform": "linux",
    "arch": "x64"
  },
  "checks": [
    {
      "id": "runtime.node",
      "status": "ok",
      "code": "node_supported",
      "message": "Node 24.15.0; required >=24.15.0.",
      "observed": {},
      "remediations": []
    }
  ]
}
```

The example abbreviates `checks`; successful collection always returns these
stable IDs, in this order:

| ID | What is actually checked |
| --- | --- |
| `runtime.node` | Running Node against the app manifest's engine floor. |
| `runtime.node-abi` | Running ABI identity, not a universal expected ABI. Actual native loads establish compatibility. |
| `native.memory` | Isolated in-memory better-sqlite3 open, metadata query, sqlite-vec load and version query; no configured store. |
| `native.sharp` | Isolated tiny image encoding; sharp resolves from turn's installed entry, never from the caller's folder. |
| `service.manager` | macOS launchd GUI domain or Linux systemd user manager responds; no service mutation. |
| `models.ollama` | Direct `http://127.0.0.1:11434/api/tags` list response. |
| `models.lmstudio` | Direct `http://127.0.0.1:1234/v1/models` list response. |
| `sandbox.runtime` | Existing status machinery in an isolated process: ready/absent/corrupt/unsupported, including external functional proof. |
| `console.port` | Brief loopback bind/close at the chosen port; a snapshot, not a reservation. |

Statuses are `ok`, `info`, `warning`, `error`. Node/native failures are errors;
missing optional model servers are informational; service manager, sandbox and
port limitations are warnings. Top-level `ok` and exit `0` mean **no errors**,
not that every capability is available. Errors exit `1`; malformed arguments
exit `2` with the same envelope plus `failure: {code: "usage", message}` and an
empty `checks` array. Unexpected collector failures also keep the envelope with
`failure.code: "preflight_failed"`. Human and JSON views use the same report.
Diagnostic text is bounded; raw native error stacks are not exposed.

Each non-ok check has `remediations` entries with `command`, `explanation`, and
optional `prerequisite`. Explicit native ABI errors include the running ABI and
parsed compiled/required ABIs when available. Missing packages, other load
errors, crashes and timeouts are not automatically called ABI mismatches.
Rebuild advice uses the executing source checkout; npm repair alternatives are
explicitly labelled when install ownership cannot be established. Select
supported Node and stop affected agents before any manual repair.

Model HTTP requests are concurrent, literal IPv4 loopback only, bypass proxy
environment variables, never follow redirects, have a 1.5-second wall deadline
and a 64-KiB response limit, and never run inference or download models.
Subprocess output is capped at 64 KiB; native checks have 10-second deadlines,
sandbox status a 20-second deadline (plus up to one second for abort/cleanup),
and service probes a 1.5-second deadline. Sandbox proof temporaries live in a
parent-owned temporary root removed even after worker failure.
There is no service install, restart, listener termination, or automatic repair.
Foreground service alternatives are for use **after scaffolding**. An occupied
port may already belong to a console; the suggested free port is not reserved.
macOS sandbox advice uses `sandbox setup`; Linux advice names the pinned
external SRT and detected prerequisite tools, never macOS-only managed setup.
Unsupported hosts receive a supported-host/Linux-WSL route instead of a fake fix.

## `.env` auto-load

The config-independent `preflight` command never loads dotenv and rejects `--env-file`/`--config`. Ordinary config-aware commands load a dotenv file before dispatch; console commands retain their own environment-loading rules. By default it looks for `.env` in the current working directory; pass `--env-file <path>` to point elsewhere. The file is resolved relative to the current folder. For `validate --consumer <path>`, the default `.env` and any relative `--env-file` path are resolved inside the consumer folder, not the caller's current directory.

Variables already present in the process environment are never overwritten, so **exported shell variables win** over the file. A missing or unreadable file is silently ignored — it is not an error.

```bash
# uses ./.env if present
mono-agent start

# load secrets from a non-default file
mono-agent validate --env-file ./secrets/.env.prod

# exported var beats the file's value
MONO_AGENT_TELEGRAM_BOT_TOKEN=123456:ABC mono-agent start
```

Background commands (`start`, `restart`, `stop`, `status`, `logs`) use launchd on macOS and systemd user services on Linux. Linux needs a running user manager; hosts without either backend can use `mono-agent start --foreground`. See [Linux background services](./linux-services.md) for the Linux lifecycle and [Sessions & concurrency](/runtime/sessions-concurrency/) for how the worker keeps conversations alive.

Each managed macOS instance has active stdout/stderr files plus three retained
generations under `~/.mono-agent/logs/`. Every file is capped at 5 MiB by a
bounded in-worker metadata check immediately after readiness and every five
minutes, so the post-maintenance ceiling is 20 MiB per stream. A healthy
below-threshold check starts no helper and performs no config validation or
snapshot capture. The immediate check is observational and has a five-minute
wake floor. Only a safely inspected oversized or permission-repairable
per-agent log can wake the authenticated one-shot controller; shared-directory
repair and pending lifecycle/journal/preparation artifacts wait for scheduled
recovery. Requests use monotonic 5/10/20/40/60-minute cooldowns and skip an
unloaded or running helper. Rotation runs under the per-config lifecycle lock
and a shared per-account log-chain mutation lock
after launchd unload and PID-death proof; it uses owner-only temporary
files, bounded tails, fsync, destination identity checks, atomic renames, and a
per-agent recovery journal. A distinct per-agent lifecycle intent is atomically
published as `stopping` before bootout, promoted to `stopped` only after unload
plus observed-PID death proof, then changed to `restoring` before bootstrap so
the old proof cannot authorize rotation around a replacement writer. It is
cleared only after exact-plist and live-worker proof. If a pre-proof maintainer dies after launchd loses the PID, recovery fails
closed instead of rotating from an unproven unloaded state.
The one-shot controller owns `/dev/null` output and no `KeepAlive`, so it cannot
create a second unbounded log. Between checks the active writer can temporarily exceed
the cap; `validate` / `doctor` reports exact current active, retained, and total
bytes for safely inspected files without changing the filesystem. Unsafe or
unreadable byte inventory is reported as unavailable.
`validate` / `doctor` also reports the owner-private monitor snapshot: last
inspection, cumulative wake count, last outcome, and cooldown deadline.


Unattended macOS maintenance waits for an idle worker before ordinary log-size
rotation or replacing a healthy worker for snapshot, definition, or runtime
drift. The worker publishes an owner-private, content-free activity snapshot
under `~/.mono-agent/worker-activity/`: in-flight responder invocations across
all channels and wakes, admitted queued/starting/running ProcessJobs work (including background commands,
detached persistent children, and in-flight completion wakes), and pending `AskUser`.
A child waiting only for an `AskParent` reply is idle. Memory curation/capture
model calls and MCP-app or context-import work outside a responder turn are not
counted as busy. The helper checks the
snapshot against launchd's current PID and OS process incarnation immediately
before stopping; missing, unsafe, malformed, or mismatched snapshots are
unknown and receive the same bounded protection as busy workers. A dead or
unready worker still recovers immediately.

For checkout-based installs, scheduled recovery uses the helper's private
runtime when the checkout lacks a valid root build marker, a provenance build
is in progress, or an update hold applies (including unreadable hold state).
It keeps a healthy worker running when the only change would be an upgrade.
A complete dirty development build is still eligible; the helper rechecks
before adopting the staged runtime and does not take the build lock. A controller
at `packages/app/dist/cli.js` in a possible workspace still requires the guard
if the root manifest is nameless or unreadable. The macOS system log records one
reason per skipped checkout tick under the `mono-agent-maintenance` tag.

Busy size checks record `deferred-busy` without waking the helper or increasing
the request cooldown. Retries reuse the five-minute worker monitor and hourly
helper schedule; there is no extra helper retry loop. The helper persists a
per-agent deferral episode in `~/.mono-agent/launchd-maintenance/`. It proceeds
when idle, or forces after four hours or 48 deferrals (the count backstop bounds
clock rollback). Log-size maintenance also forces when an active stream reaches
10 MiB: this is an emergency scheduling threshold, **not** a new log cap. The
monitor reads the helper episode when available and otherwise remembers its
first over-limit observation until restart. Sampling and deferrals can let logs
exceed these thresholds.

Permission repair, authenticated started-transaction recovery/cleanup, explicit
CLI lifecycle commands, and accepted supervised restarts/signals remain
immediate. Ceilings never override unsafe-path refusals, lock contention, or
stopped-writer proof. Snapshot publication and a final re-read reduce but do not
eliminate the residual sub-second race with newly arriving work; there is no
admission reservation and jobs do not survive a forced restart.

`doctor` and `status` (including `status --json`) show the monitor outcome and
helper decision, pending reasons, first deferral, count, probe counts, force-by
time, and retained forced-decision history. A stop decision retains the episode
until successful rotation/reconciliation or a fresh healthy explicit start/restart;
a failed stop or explicit stop does not reset its budget. The files contain no prompts or job
text. Linux systemd workers have no scheduled maintenance helper today; explicit
Linux lifecycle behavior is unchanged.

The managed macOS web console applies the same 5 MiB active-file plus three
retained-generation policy independently under `~/.mono-agent/web/logs/`.
Its foreground worker only performs a bounded wake check; it never renames,
truncates, unlinks, or exits to rotate its own open files. The separate
`com.mono-agent-web-maintenance` one-shot helper is the only rotation authority.
It has `RunAtLoad`, a deterministic hourly minute, the same deterministic
0–119-second pre-import dispersion, no `KeepAlive`, and `/dev/null` output.
It proves the exact launchd-owned PID, cached helper definition, attested runtime
entry, and composite `dev:ino:size:sha256` identity of the main web plist before
and after taking the web lifecycle lock. Web logs are outside the shared agent
log chain, so this helper never takes the agents' per-account shared log lock.
Failures and refusals instead persist in bounded owner-private state shown by
`mono-agent web status`.

## `init`

Scaffolds a new agent in the current folder. Existing `mono-agent.config.json`, `IDENTITY.md`, and `.mono-agent/` scaffold files are kept, not overwritten. The wizard names `IDENTITY.md` → `## Role` as the one Role destination. Its result distinguishes a created Role from a preserved identity; when preserved, the entered Role was not written anywhere and the summary says to add or edit that heading manually. Generated scaffold targets and their parent chain must remain inside the agent directory and cannot be symbolic links; this write-time check also applies to **Save incomplete**, so recovery cannot bypass staging through a linked capability directory. Guided secret setup is the deliberate exception: after masked entry and review, it may harden/update `.env` and `.gitignore` under the transaction below.

On an interactive terminal with **no flags**, `init` launches the readiness-proven wizard. Pick a preset or custom setup, choose the public display name, enter the exact Role text for `IDENTITY.md` → `## Role`, choose model, effort, and fallback routes, answer the optional-capabilities gate (channels and memory — default **No** for the custom journey; a seeded preset opens it at Yes), and confirm the tool/access and sandbox choices before the concrete creation review. Declining the gate at any point still runs the tool framing, the sandbox choice, and the default-No high-risk confirmation. Escape moves back one logical step; Ctrl-C asks before exiting. Primary and fallback pickers are real autocomplete fields over every bundled model for the guided Pi providers (Anthropic, GitHub Copilot, Google AI Studio, OpenAI, OpenAI Codex, OpenCode-Go, and local Ollama/LM Studio). Catalog availability, credential detection, and live verification are separate. The bundled Pi catalog entry leads whenever that catalog is readable; the curated static `openai-codex:gpt-5.6-terra` candidate is the offline fallback. That offline entry exposes no guessed effort metadata, so it offers only **Provider default** until catalog or local discovery supplies the model's real effort levels.

The default **Allow all tools** choice means every built-in shell/file/web tool and every enabled channel's send/ask tool. The wizard states that scope before confirmation and requires a second explicit confirmation when no enforceable sandbox constrains it. Use Pi when exact mono-agent roots, deny-write globs, or network policy must cover every attempt.

Fallback choice is not capped. Canonical `runtime.fallbacks` stores a model plus optional effort per route; omission means provider default. Pi keeps mono-agent tools and optional SRT. Required capabilities are never silently removed.

The wizard separates three states:

- **Catalog available** — the model is selectable; this says nothing about authentication.
- **Credential detected** — Codex/Claude status or the Pi store contains a credential. Setup can skip redundant auth, but readiness is still pending.
- **Verified** — the exact selected route returned non-empty text in its disposable no-tool/no-MCP turn. Every selected route must verify before **Agent ready**.

After provider authentication/setup, the wizard stages the complete selected-capability configuration **before any real or potentially billed model route call**. It checks the effective post-init files (including existing files init preserves), channels, memory, tools, sandbox, observability, and secret-persistence feasibility; only a `waiting` credential that the exact live route can prove is deferred. A configuration failure prints the actionable capability detail and opens seeded repair at the implicated section when it is unambiguous. It does not misroute a cron or other capability error into authentication/model recovery. For cron, the five-field UTC expression is validated inline before `cron/digest.md` is scaffolded, and preflight includes every existing regular `cron/*.md` job that init will preserve.

Once configuration passes, routes run sequentially (90 seconds cloud / 240 seconds local per route). Escape or Ctrl-C interrupts status, sandbox, configuration, final-validation, and route preflights; interactive authentication uses Ctrl-C only so the parent does not compete with the provider child for terminal input. Cancellation waits for staging cleanup and opens the explicit resume/restart/edit/cancel recovery menu: configuration cancellation never advances into a model call, while later cancellation never advances to the next route or scaffold write. Recovery can resume verified routes and incomplete setup only when the non-secret plan fingerprint still matches, restart all checks while keeping completed auth/SRT setup, edit choices, or cancel without writing. Editing unrelated capabilities preserves the route-plan proofs; changing any route or effort invalidates all of them, and credential changes do the same. Ordinary route failures are collected so the final summary shows every result. Auth repair forces the relevant flow even if a credential was detected. An incomplete save never claims readiness or auto-starts.

Before setup, **Creation review** names the agent, labels the exact Role target and text, says whether `IDENTITY.md` will be created or preserved, and lists routes/efforts, safety contracts, provider and SRT actions, exact files/secret destinations, total real model calls, and potentially billed calls. The prompt is `Create “<name>”?`; its primary action says **Run setup and readiness checks, then create agent** only when setup is needed, otherwise **Run readiness checks, then create agent**. **Edit choices** and **Cancel without writing** remain available.

After committed-file validation on macOS, guided init materializes the exact already-resolved executing dependency closure, including configured channel plugins, into a private, versioned runtime under `~/.mono-agent/runtimes/agent-app/`, never an npm-cache path. This path does not invoke npm, re-resolve package ranges, inherit provider secrets into lifecycle scripts, or hand `workspace:` ranges to another installer; the full source-closure digest plus a relative-path/type/mode/content-hash installed manifest are bound to the runtime marker. First installation and fallback verification recheck that content, while warm reuse validates the marker-bound owner-private inode/stat proof described below. The LaunchAgent enters Node through `/usr/bin/env -i`, restoring only the reviewed operational allowlist, so ambient launchd variables such as `NODE_OPTIONS` cannot run before worker sanitization. It creates or fully reloads the canonical per-config LaunchAgent. The worker holds an owner-only lifetime lease for that canonical config across HOME, symlink-parent, filename-case aliases, and PID reuse, preventing a second launchd or manual foreground host, and freezes the attested config, Identity, optional Soul, and external MCP authority file as private read-only startup inputs while continuing to advertise the canonical config path.

Start and restart print progress for durable-runtime verification, worker replacement, and readiness. A matching v5 managed runtime uses an owner-private inode/stat proof; any mismatch falls back to the full content verifier and repair path. The command reports whether it used warm reuse, full verification, installation, or repair and how long that phase took. Launchctl control operations retain their own bounded wait, followed by up to 60 seconds for worker readiness. The worker publishes durable `metadata.lifecycle.startupCompleted: true` only after channels, memory rituals, and final memory-health work complete, alongside content-free total and per-phase startup timings. Later trace refreshes retain that proof while `metadata.reason` remains the latest diagnostic publication reason. A ready result additionally requires the trace PID to be alive and launchd-owned, the committed config/`.env`/Identity/Soul/MCP authority and operational-environment fingerprints to match, configured channels and current memory health not to have failed, and the operator endpoint to be reachable when configuration is requested. Start, restart, and configuration attach reconstruct registry/config values from the same durable dotenv-plus-operational environment as the worker, so shell-only overrides cannot select a different instance. Workers without the durable marker must restart once before configuration can attach.

On success init prints **Agent ready** and the browser-first handoff: confirm the running agent with `status`, run `mono-agent web run --loopback` in a second terminal, and open `http://127.0.0.1:5050` (with the `validate`/`restart` pair for later config edits). A readiness timeout preserves the committed files, then tries to unload both worker and scheduled maintenance and remove both definitions through the ownership-proven stop path. If stopped state cannot be proven, the command explicitly warns that a process may still be running. Either outcome prints exact `start`, `status`, and `logs --follow` commands plus log paths. Off macOS, init makes no process/readiness claim: it prints the manual start handoff (`mono-agent start`, or `--foreground` without a service manager) followed by `mono-agent web run --loopback`, and the terminal console remains an optional extra rather than the handoff.

With `--yes` or any flag, or without a TTY, `init` is scaffold-only: explicitly requested `--auth` and SRT preflight for requested protected background work may run, but the command never executes the all-route readiness proof, starts the agent, or labels the result ready. `mono-agent setup` is an alias of `init`.

Exact background file bytes use keyed commitments under a stable per-config 256-bit key in owner-only `~/.mono-agent/background-snapshot-keys/`. The controller creates the key and managed workers only load it; argv and trace metadata carry no plaintext or offline-testable content digest.

| Flag | Effect |
| --- | --- |
| `--name <display-name>` | Write public `agent.name`; never used for paths, service ids, sessions, or provider identity. |
| `--preset <id>` | Seed a blueprint from a saved preset (see [Presets & capability modules](/reference/presets/)). Skips the wizard. |
| `--with <csv>` | Add channels on top of the preset/default config. Valid values: `telegram`, `slack`, `webhook`, `openaiApi`, `cron`. |
| `--yes` | Write the default/preset scaffold without prompting. |
| `--auth` | Opt in to provider setup before writing files: supported Pi OAuth flows (Anthropic, GitHub Copilot, OpenAI Codex), the Google AI Studio and OpenCode-Go API-key flows, and local-provider preflight. Detected credentials are reused unless repair is forced. Ignored by `--dry-run`. |
| `--dry-run` | Preview the files that would be created without writing or validating. |
| `--model <ref>` | Seed the primary model reference (default `openai-codex:gpt-5.6-terra`). |
| `--fallback <ref>` | Add one canonical fallback route; repeat without a product-imposed count limit. |
| `--fallback-effort <provider-default\|level>` | Configure the immediately preceding `--fallback`. |
| `--effort <level>` | Write primary `runtime.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`. Reasoning-capable models map `ultra` to LOW; models without reasoning use OFF. `max` degrades to `xhigh` unless the resolved model advertises it. `mono-agent doctor` validates effort against the model's advertised levels and warns, naming the nearest supported level, when a configured value is outside that set. Ranking above `max` only prevents keyword downgrade. |
| `--memory lite\|journal\|bujo` | Pick the memory tier to scaffold. Any other value errors. |
| `--background-jobs` | Allow `Bash`/`Exec` to run commands in the background. Enables ProcessJobs and selects native SRT. |
| `--subagents` | Allow one-off delegation through `Agent`, without persistent children. |
| `--background-subagents` | Allow persistent `Agent` children, `AgentManage`, and detached child runs. Enables ProcessJobs and selects native SRT; any allowed `Bash`/`Exec` can also run in the background. |
| `--unsafe-background-without-srt` | Explicit trusted-host opt-in; requires `--background-jobs` or `--background-subagents`. Turns the sandbox off even over a preset. Commands run directly on the host; job state and the operator secret become model-accessible. |

Use these flags with any preset. Background jobs require Pi-native routes and a supported POSIX host. With protected background work, init functionally checks native SRT before writing the config (and installs the pinned managed copy on macOS if needed). On other supported hosts, SRT must already be on `PATH`. `--dry-run` does not install or check SRT. See [the guided background work choices](/getting-started/quickstart/#optional-background-work).

Init model references look like `<provider>:<model>` (e.g. `openai-codex:gpt-6-astra`, `openai-codex:gpt-5.6-terra`, `openai-codex:gpt-5.6-sol`, `anthropic:claude-sonnet-4-6`, `opencode-go:kimi-k2.6`, `ollama:gemma4:31b`, or `lmstudio:<model>`). The wizard's manual Pi path asks separately for provider id and model id. Its supported ids are `anthropic`, `github-copilot`, `google`, `openai`, `openai-codex`, `opencode-go`, `ollama`, and `lmstudio`; other Pi providers require hand-authored configuration. For Gemini 4 Neon, choose provider `google` or `github-copilot` and model `gemini-4-neon`.

```bash
mono-agent init                              # interactive wizard on a TTY
mono-agent init --preset telegram-assistant --yes
mono-agent init --name "Research Companion" \
  --model openai-codex:gpt-5.6-terra --effort high \
  --fallback openai-codex:gpt-5.6-sol --fallback-effort xhigh \
  --fallback ollama:gemma4:31b --fallback-effort provider-default \
  --memory bujo
```

The generated config matches [the config blueprint](/config/blueprint/). See [Provider configuration](/runtime/providers/) for the model reference grammar, [Fallback](/runtime/fallback/) for the chain, [Capture & recall](/memory/capture-and-recall/) for the memory tiers, and [Presets & capability modules](/reference/presets/) for the wizard's tools step and the no-tools guardrail.

The `--recipe <id>` flag and the `--fallback-models <csv>` flag were removed: `--recipe` now errors with a pointer to `--preset <id>`, and `--fallback-models` errors with a pointer to repeated `--fallback <ref>`. See the canonical [deprecation tracker](/reference/deprecations/) and the static [recipe → preset map](/reference/presets/#deprecations).

### Secret persistence

Selected required secrets are entered through masked prompts and values never appear in config JSON, `.env.example`, review output, logs, or file-change summaries. Existing non-empty `.env` assignments and comments are preserved. A shell-only selected secret does not skip the prompt: background start cannot inherit that shell, so the entered value must match every non-empty shell/dotenv copy and is persisted when the dotenv value is missing. Any mismatch blocks readiness and start.

The guided proof does not inherit shell-only provider keys or `MONO_AGENT_*` config overrides. It combines durable `.env` values with entered selected secrets, the resolved Pi auth path, and operational host state (`PATH`, `HOME`, and equivalent platform variables), then reuses that environment for the model check, staged/post-write validation, and managed macOS background preflight. Persisted non-secret `MONO_AGENT_*` overrides are rejected by exact name so they cannot silently replace wizard choices. After validation, the wizard rechecks the exact committed config plus `.env` mode, ignore status, and Git tracking immediately before it can start the process and claim readiness.

Before writing on POSIX, init canonicalizes the target directory and requires it to be current-user-owned and not group/world-writable. Existing `.env` and `.gitignore` paths must be current-user-owned single-link regular files; `.env` must be untracked and neither path may be a symlink. Init adds exact root ignore rules for `.env` and its transaction temp/recovery names, removes group/world write access from the ignore guard, renders each entered value through the same dotenv parser used at runtime, and rejects malformed, conflicting, empty, NUL-containing, or non-round-trippable input. Every non-empty secret-shaped provider value already consumed from durable `.env` also triggers this preflight, `0600` mode tightening, and tracked-file refusal. Updates use an external owner-only transaction lock, an exclusive same-directory temporary file, flush, concurrent-change checks, and pathname no-clobber promotion. A pathname-based competitor remains at the target. The claimed inode is rechecked before installation and cleanup; if a write through an already-open descriptor is detected, both paths are reported and the bytes remain in an owner-only recovery copy. A non-cooperative POSIX writer that starts after the final check cannot be guaranteed. Hard-linked/foreign-owned paths, newly tracked `.env`, stale locks that cannot be proven safe, and unverifiable owner-only permissions fail closed; Windows therefore receives manual instructions and no automatic secret write. Never copy `.env.example` over an existing `.env`.

The result reports each path as created, updated, unchanged, or planned (dry run). Its typed `identityRole` outcome is `created`, `preserved`, or `planned-create`, always paired with the `## Role` destination. `secretsPersisted` is true only after a changed `.env` was committed; a dry run or refusal never reports success.

## `auth login`

```bash
mono-agent auth login openai-codex
mono-agent auth login openai --auth-method oauth # ChatGPT subscription
mono-agent auth login openai --auth-method api-key # OpenAI API key
mono-agent auth login google                     # masked Gemini API-key prompt
mono-agent auth login opencode-go                # masked TTY prompt
printf '%s\n' "$OPENCODE_API_KEY" | mono-agent auth login opencode-go --api-key-stdin
```

Supported Pi login targets are `anthropic`, `github-copilot`, and `openai-codex` through their bundled OAuth flows; `openai` supports both ChatGPT OAuth and API-key login (choose with `--auth-method`); and `google` and `opencode-go` support API-key login. Other Pi runtime refs remain hand-authored configuration and are not implied interactive-login targets. Pi path precedence is:

1. `--pi-auth-path`
2. `providers.piAuthPath`
3. Pi default `~/.pi/agent/auth.json`

`~` expands to the current user's home directory. Relative values from the flag, environment, or config resolve against the agent/invocation working directory before the Pi OAuth flow is staged, so discovery, login, validation, readiness, and runtime all address the same absolute store. A missing config falls through to env/default resolution; a malformed or unreadable config is an error and never silently falls through.

Pi login never runs an unpinned global Pi command. mono-agent launches an app-owned terminal wrapper around the bundled Pi provider OAuth implementation against a private staged `auth.json`, validates the requested credential and unchanged siblings, then promotes under an owner-only identity-bound lock. Anthropic races its localhost callback against an active terminal prompt: a pasted final redirect URL is passed intact to Pi, which requires its authorization code and validates OAuth state before exchange. Google AI Studio and OpenCode-Go use a masked prompt on a TTY; `--api-key-stdin` accepts exactly one explicitly redirected, bounded line for a headless invocation and is rejected for OAuth providers. Ambient `GEMINI_API_KEY` and `OPENCODE_API_KEY` are never copied implicitly. For ChatGPT OAuth, the fixed localhost callback is `127.0.0.1:1455`: a remote browser or occupied port must use the complete final redirect URL pasted at the terminal prompt (not a code alone). `--api-key-stdin` implies `api-key` for `openai`; it conflicts with `--auth-method oauth`. Headless OpenAI OAuth requires `--auth-method oauth` to avoid unintended interactive login. A successful login replaces only the current provider's stored credential. A pre-existing lock is removed only when its secure record remains identity-stable and the recorded PID is proven absent with `ESRCH`; active, permission-denied, malformed, or racing locks are preserved. Automatic credential persistence refuses Windows and Pi auth paths inside Git worktrees.

The web console can expose the same Pi-store authentication boundary in an
agent’s **Settings → Agent → Providers** page. GitHub Copilot and OpenAI Codex use Pi's native
device-code flow, Anthropic uses its authorization URL plus pasted redirect/code
fallback, and API-key providers use masked provider-owned prompts. There is no
`--device-auth` flag. Browser submissions are not CLI stdin, and the console does
not change the syntax or behavior of `auth login`; both paths share only the
owner-only locked/no-clobber Pi credential transaction. See [Providers](/runtime/providers/#provider-authentication-in-agent-settings)
and [Web console](/observability/web-console/#provider-authentication).

Exit codes are `0` for successful login/promotion, `1` for login/validation/persistence failure, `2` for invalid usage or an unavailable auth method, and `130` when masked input is cancelled.

## `sandbox`

```bash
mono-agent sandbox status
mono-agent sandbox setup
mono-agent sandbox check
```

`setup` is macOS-only and installs pinned SRT dependencies into a private per-user cache without changing `PATH`, global npm packages, or system packages. `status` verifies install integrity (or a compatible external command when no managed path exists). `check` runs deterministic filesystem and localhost/domain enforcement probes. A corrupt managed install never falls back to `PATH`; runtime commands revalidate the managed tree and fail closed.

`sandbox status --json` emits `{ ok, sandbox }`, where `sandbox` mirrors the printed status fields (`state`, `source`, `version`, `installRoot`, `message`, and the resolved `nodePath`/`cliPath` when present). A failed status probe emits `{ ok: false, error: { code: "sandbox_status_failed", message } }` and exits `1`. `setup`/`check` are interactive/side-effecting and do not accept `--json`.

## `presets`

Presets are saved wizard answer-sets. `presets list` shows the ids, titles, descriptions, and risk levels; `presets show <id>` prints the generated `mono-agent.config.json`, any `.env.example` placeholders, scaffolded files, and the validation checklist. The old `mono-agent recipes …` alias was removed; use `presets`.

```bash
mono-agent presets list
mono-agent presets show telegram-assistant --json
```

`presets list --json` emits `{ ok, presets }` (each catalog entry's `id`, `title`, `description`, `riskLevel`, and optional `playbook`). `presets show <id> --json` emits `{ ok, preset, configJson, envExample, files, checklist }`, where `configJson` is the generated config as a JSON object (not a string), `files` lists the scaffolded file paths, and `checklist` is the validate-expectation list. An unknown id emits `{ ok: false, error: { code: "unknown-preset", … } }` and exits `1`.

## `validate`

Loads every config section and prints a status report. It exits `0` when the configuration is structurally valid, including non-fatal `waiting` sections, and `1` on errors. A clean report says it is ready to start; this is a config/liveness result, not the guided wizard's real all-route proof or full **Agent ready** claim. A report with `waiting` sections instead says it needs attention before start. The Runtime provenance section names the full content-addressed closure id and sanitized install metadata when the CLI producing the report has a valid managed marker, freshly recomputed installed closure, and coherent current closure manifest; otherwise it reports `dev (unmanaged)`. With `--consumer`, this remains the validator CLI's provenance, not an attestation of a separately running daemon. Duplicate JSON object keys produce an error-level core finding with the exact nested path, including keys inside arrays; `--json` carries it in the core section details. The runtime loader instead warns and keeps the last value to avoid breaking existing starts. `mono-agent doctor` is an alias — same flags, same report. By default it reads `mono-agent.config.json` from the current folder; override with `--config <path>`. Use `--consumer <path>` to run the same report against a downstream agent folder without changing the current directory or creating missing memory roots there. With `--consumer`, a relative `--config` points inside the consumer folder and the consumer `.env` is loaded by default. It also honors `--env-file <path>` for the dotenv load above.

For a parseable file with retired core config keys or values, **Core config**
lists the migration errors together, with the path and repair on each line
(or as separate `details` entries with `--json`). Edit the reported settings
by hand, then re-run `validate`; the migration check does not rewrite the file
or print its authored values. Syntax errors and ordinary validation errors
are separate.

```bash
mono-agent validate
mono-agent validate --preset code-sandbox
mono-agent validate --json
mono-agent validate --config ./agents/support.config.json --env-file ./.env.staging
mono-agent validate --consumer ../local-agent-alpha
```

| Flag | Effect |
| --- | --- |
| `--preset <id>` | Also report whether the preset's promised capabilities are live — each expectation is checked against the doctor report. The old `--recipe <id>` alias was removed; use `--preset`. |
| `--consumer <path>` | Validate another agent folder read-only. Relative `--config` and `--env-file` paths resolve inside that folder. |
| `--config <path>` | Use a non-default config file. With `--consumer`, relative paths are inside the consumer folder. |
| `--env-file <path>` | Load secrets from a non-default dotenv file. With `--consumer`, relative paths are inside the consumer folder. |
| `--json` | Write exactly one top-level JSON object with `ok: boolean` and `sections` (plus `preset` when requested), with no ANSI or human prose on stdout. Exit `0` exactly when `ok` is true. |

Each section prints a status badge, a label, and its details. The statuses are:

| Status | Meaning |
| --- | --- |
| `ok` | The section is configured and ready. |
| `waiting` | Configured but a runtime dependency is not up yet (for example Ollama), or a credential is missing/expired. Runtime-soft — never blocks start. Advisory detail lines are prefixed `[WARN]`. |
| `disabled` | The section is intentionally off — a channel with `enabled: false`, or no models of a kind that needs this check. Never blocks start. |
| `error` | A structural problem that must be fixed; any `error` section fails the run. |

`validate` runs liveness probes, so it can show `waiting` for configured network dependencies. First-party Phoenix/OTLP probing was removed with the bundled exporter.

For built-in memory, Journal and BuJo require a valid managed `.index/manifest.json`; only Lite
may remain unmanaged. A missing/corrupt manifest, configured-versus-active tier/provider/model/dimension
mismatch, or native SQLite module/ABI failure is an `error`, not a provider-liveness `waiting`
state. Fresh init creates an empty managed Journal/BuJo generation provider-free; it never changes
a pre-existing memory root. For an existing or damaged root, stop the agent, run
`mono-agent memory rebuild`, then validate again. Embeddings-provider reachability, missing discovered
models, and missing declared LM Studio credentials remain operational `waiting` conditions.

The **Tools & MCP** section reports the tool policy: allow-all (the default) shows `All tools allowed.` (or `All tools allowed (except: …)` when a `disallowedTools` list is present). An **explicit empty** `tools.allowedTools: []` flags the no-tools trap as `waiting` because the agent could chat but cannot act. For a specific allowlist it also flags an unknown tool name with a "did you mean" hint (pi silently drops unknown names) and cross-checks adapter send tools against enabled channels. Under a native sandbox it additionally checks the enabled send tools' HTTP hosts against `sandbox.network`: Slack, Telegram (including a custom `apiRoot`), and the configured interaction bridge for blocking ask tools. Keep that bridge on its default loopback host; non-loopback values are not rejected. A missing host is `waiting` with the exact allowlist entry to add; an explicitly denied tool creates no endpoint requirement. See [Presets & capability modules](/reference/presets/#the-tools-step-and-the-no-tools-guardrail) for the full contract.

### Provider credentials

`validate` includes a **Provider credentials** section covering the primary `runtime.model`, every canonical `runtime.fallbacks` entry, the `agent-host` `memory.llm` model, and every enabled static webhook/cron model override (the legacy `runtime.fallbackModels` form is retired and rejected at load with the replacement named). Disabled channels/entries are ignored; a dynamic request-body override is checked when the request runs because its value does not exist at validate time. Each Pi runtime ref must resolve through an enabled `providers` entry (a provider-id key, a legacy `providers.local[]` entry, or autodiscovery) or an exact model in Pi's built-in catalog. Built-in Pi credentials resolve against the same effective Pi auth path used by `auth login`; the Pi CLI's ambient sibling `models.json` is not imported by the mono-agent runtime. It never mints tokens or makes a model request. Static validation (`liveness: false`, including start preflight) launches no process. Live validation can detect unprobed credentials from the effective Pi auth store and from declared `apiKeyEnv` variables; detection is not labelled as a verified model turn. During guided init, each exact selected route is promoted to verified only after its own live check succeeds.

- A provider configured through a `providers` map entry needs no OAuth. If it declares `apiKeyEnv`, that variable must resolve to a non-empty key (or a schema-compatible inline fallback must resolve); source configs should still keep the secret in `.env` and store only `apiKeyEnv`. Only providers with no key declaration are reported as intentionally keyless. Disabled provider/model entries are rejected.
- Without a providers entry, the provider/model pair must exist exactly in Pi's built-in catalog. An unknown model is an `error`, even if an ambient `models.json` happens to name its provider.
- A built-in provider absent from the Pi auth store → `waiting`, with a `[WARN]` line and a `mono-agent auth login <provider>` hint.
- An OAuth provider whose access token has **expired** → `waiting`, with a `[WARN]` line noting the expiry and the `mono-agent auth login <provider>` re-auth hint. The credential is not considered ready until a request succeeds.
- If no authenticated model is referenced, the section reports `disabled`. Read-only credential detection (Pi auth store + declared `apiKeyEnv` variables) never labels a credential as `verified`; only the exact guided route call records `verified`.

This catches the class of silent failure where an expired OAuth token quietly breaks fallbacks, crons, or memory capture without a structural config error. Standalone `validate` keeps `waiting` non-fatal for partial operator-managed configurations, but the guided **Agent ready** gate requires every selected expectation to be `ok` and will not offer start otherwise.

### Runs health

`validate` includes a **Runs health** section that reads the configured local run artifact directory only. It prints the exact corpus size as `Recorded runs: <N> total; showing <M> recent (max 50).`, a `Last runs: <runId> <status> <age> ago, ...` line (relative ages render as `Ns/Nm/Nh/Nd ago`, or `age unknown` when the timestamp is missing or unparseable; capped at 5 examples with an `and N more` suffix), reports recent counts by status, warns for stale `running` summaries, surfaces `cancelled` / `interrupted` runs, and prints a compact failure-kind breakdown with explanations and next steps for known kinds such as `context_limit`, `usage_limit`, `process_death`, `cancelled`, `provider_unavailable`, and `provider_unavailable_exhausted`. Unknown kinds use a generic "inspect the artifact summary and logs" explanation. Advisory lines use the `[WARN]` prefix and yield `waiting`, not `error`.

An empty or missing artifact directory prints `No runs recorded yet.`, reports `disabled`, and stays non-fatal. The section does not read event JSONL files, export anything, reconcile stale runs, or add network probes to the `start` / `restart` preflight.

`status` and foreground `start --foreground` use the same local run-summary display for the running instance when the trace-source manifest includes an artifact directory, so operators can see active selected skills, the exact recorded-run count, the most recent run ids with status and age, failure-kind counts with explanations, and any `running` summaries whose owner process is gone without running a separate validation command.

### Session tool history

`validate` includes a read-only **Session tool history** audit for the canonical
managed-tool sidecar. It reports top-level message-history files/bytes separately
from tool calls, records, tombstones, retained payload bytes, and physical tool
database bytes. It checks the owner-only directory/database modes, exact schema,
`DELETE` journal mode, integrity, live/dead writer ownership, surviving journals,
dangling or synthetic pairs, recovered interruptions, fail-soft write and
maintenance incidents, idempotency conflicts, and retention quota pressure.
Lifecycle write/conflict counts represent distinct unresolved tool phases or run
bindings: identical failed retries deduplicate, unrelated success does not clear
them, and the matching phase or canonical binding retry resolves them. A logical
reset or retention pass clears only incidents whose exact durable identity
becomes permanently unretryable in that operation; unrelated live incidents
remain visible. A direct OpenCode or ACP route reports `unsupported_route`:
lifecycle records still persist and cold-project, but that route has no host-tool
seam for the request-scoped `History` tool.

Conversation continuity extends the same database to schema v3, so it gets the
same ownership, mode, journal and integrity checks as v2. A v3 store also adds
two content-free lines: continuity records, tombstones, pins and retained text
bytes, and committed, unresolved (prepared) and abandoned generations.
Continuity text counts toward the shared retained-payload budget shown above. The
section is `waiting` while prepared generations await their conversation's next
owned reconciliation, or when pinned evidence has exhausted the shared budget
(degraded continuity skips retained evidence, not compaction, and keeps existing references
readable). Abandoned generations are permanent, truthful coverage gaps for
history that was never captured; doctor counts them as information only and
does not change the section status. A v3 store
missing any of `continuity_generations`, `continuity_records` or
`continuity_pins` is a hard error. A v2 store prints no continuity lines.

Schema v2 and v3 are both current. An older compatible tool-history schema is
`waiting` and upgrade-pending for the next writer. A schema newer than v3, or a
foreign schema, is a hard error. Downgrade does not try
to interpret or rewrite that state and hard-fails until persisted conversation
state is purged with `mono-agent restart --clear-sessions`. A secure zero-byte
content database with zero application/schema versions is
pristine/recoverable, including a protected crash-stale DELETE journal. Doctor
reports that stale journal as waiting for the next writer's recovery rather than
as a foreign schema. A zero-byte owner database is likewise an initialization
window, not corruption; a published live writer is reported distinctly from
stale state that the next writer can resume. Busy state held by a live writer is
`waiting`, and a dead recorded owner is reaped by the next bounded acquisition.

### Secret placement

`validate` includes a **Secret placement** section that warns when a secret-marked config field is resolved from the committed `mono-agent.config.json` rather than from `.env`. It covers the supported core secret `memory.embeddings.apiKey` and every channel credential — `telegram.botToken`, `slack.botToken` / `slack.appToken`, `webhook.apiKey`, `openaiApi.apiKey`, and the A2A bearer tokens. The section reports `waiting` — it is advisory and never `error`, so it never blocks `start`. Each detail line is prefixed `[WARN]` and names the matching `MONO_AGENT_*` env var to move the secret to, e.g.:

```text
[WARN] telegram.botToken is a secret read from mono-agent.config.json — move it to .env (MONO_AGENT_TELEGRAM_BOT_TOKEN).
```

The warning prints only the stable field id and env-var name — never the secret value. The section is omitted entirely when no secret is JSON-sourced (e.g. when the same secret is supplied via `.env`). The same warnings are printed by [`mono-agent config`](/config/) after the resolved-config view.

## `config`

Prints the resolved configuration read-only: every core section field-by-field, each value tagged with its origin — `[env]`, `[json]`, or `[default]` — followed by a **Channels** block with the same per-field provenance for every built-in and configured plugin channel (composed from each adapter's field registry, so it can never disagree with what the adapter actually reads), any JSON-secret placement warnings, and the channel status summary. Secret fields are shown only as `set` / `unset`, never as values.

If retired core settings prevent the config from loading, `config` prints the
same list of paths and repairs as `validate`, without editing the file. In
`--json` mode the `config-invalid` error also includes an ordered `migrations`
array of `{ path, message }` entries for these errors.

```bash
mono-agent config
mono-agent config --json
mono-agent config --config ./agents/support.config.json --env-file ./.env.staging
```

| Flag | Effect |
| --- | --- |
| `--config <path>` | Use a non-default config file. |
| `--env-file <path>` | Load secrets from a non-default dotenv file. |
| `--json` | Emit `{ ok, config, channels, channelStatus, warnings }` on stdout with no ANSI. `config` is the section-grouped core view, `channels` the per-channel config view, `channelStatus` the liveness-off channel verdicts, and `warnings` the secret-placement/removed-key notes. Secret fields carry `redacted: true` and never the raw value. A missing or malformed config emits `{ ok: false, error: { code: "config-missing" \| "config-invalid", message } }` and exits `1`. |

## `memory`

Previews the configured memory store from an agent folder — the config-aware replacement for the removed standalone `memory-bujo <root>` env workflow. It reads `memory` from `mono-agent.config.json` through the normal app config loader, so relative paths resolve the same way they do for the running agent. Output is human-first by default; pass `--json` for scripts.

```bash
mono-agent memory stats
mono-agent memory today
mono-agent memory show 2026-07-06
mono-agent memory search "deployment notes"
mono-agent memory top --limit 20
mono-agent memory audit --json
mono-agent memory audit --strict --json
mono-agent memory inspect --json
mono-agent memory inspect <64-character-id> --json
mono-agent memory retry --json
mono-agent memory retry <64-character-id> --json
mono-agent memory resolve <64-character-id> <reason-slug> --json
mono-agent memory rebuild --json
mono-agent memory rollback --json
mono-agent memory adopt-replay --json
mono-agent memory forget prepare --ids-file ./forget-ids.txt --reason noise_cleanup --plan ./forget-plan.json --json
mono-agent memory forget apply --plan ./forget-plan.json --json
mono-agent memory forget restore --backup /path/from/apply --json
mono-agent memory export --bundle /path/to/bundle --json
mono-agent memory export --bundle /path/to/bundle --include-extras --allow-pending --json
mono-agent memory import prepare --bundle /path/to/bundle --plan ./import-plan.json --json
mono-agent memory import apply --plan ./import-plan.json --json
mono-agent memory import restore --backup /path/from/apply --json
```

| Subcommand | Effect |
| --- | --- |
| `stats` | Shows backend, configured tier, write mode, recall-tool state, local root, memory/entity counts, store sizes, last capture/access/consolidation signals, and top entities. |
| `today` | Renders today's local BuJo daily log. |
| `show <YYYY-MM-DD>` | Renders one local BuJo daily log by date. Both current `daily/YYYY-MM-DD.md` and older root-level `YYYY-MM-DD.md` layouts are recognized. |
| `search <query>` | Uses the same recall-store construction as `MemoryRecall`. Local BuJo/journal search returns scores plus sources; if configured embeddings are unavailable, it retries FTS-only and prints a warning. |
| `top` | Shows highest-salience local BuJo/journal memories with salience, type/status, and source. |
| `audit` | Without `--strict`, emits detailed local operator telemetry: counts, bytes, duplicate ratio, vector coverage, access concentration, active generation/source accounting, configured paths/source locations, and available runtime queue/backlog/shutdown plus embedding/LLM call counts. With `--strict`, emits the exact provider-free content-free health schema: `schemaVersion`, `backend`, built-in `mode`, `status`, `checkedAt`, closed `issues`, and all eight closed `counts`. |
| `inspect [<id>]` | Reads built-in completed-turn intake metadata. It returns ids, state/timestamps, attempt/revision, due flags, bounded failure categories, and aggregate counts—never run/conversation ids, payload hashes, summary/capture text, paths, or raw errors. The optional id is exactly 64 lowercase hex characters. |
| `retry [<id>]` | With the configured agent stopped, moves selected dead letters back to pending and/or makes delayed pending work due. Omitting the id selects all eligible items. It does not process the work; start the store afterward. Check JSON `changed`/`retried`, because a successful no-op exits `0`. |
| `resolve <id> <reason>` | With the agent stopped, explicitly retires one pending/dead item as `operator_resolved` without claiming capture succeeded. The lowercase 1–64 character slug starts with a letter/digit, then permits letters/digits/underscores/hyphens. Permanent duplicate protection remains, retained semantic plans are refused, and a missing/already-resolved id is a successful `changed: false` no-op. |
| `rebuild` | Built-in Lite/Journal/BuJo only. Refuses a running configured agent, builds and fully validates a side-by-side generation from canonical files, then atomically activates it. BuJo fingerprints and preserves the exact replay sidecar and refuses to infer a nonempty projection from SQLite. It retains the previous generation only when that index has exact canonical-source parity (a Journal vector backlog is recoverable); a source-ahead/stale index is omitted rather than mislabeled as rollback-safe. It uses configured embeddings when the tier requires them and never calls a chat LLM. |
| `rollback` | Built-in Lite/Journal/BuJo only. Atomically swaps to the retained generation after verifying its tier/provider/model/dimension and full source fingerprint, including BuJo replay authority. Restore the prior config identity first when those settings changed. No embedding or chat-model request is made. Replay-source changes retire an advertised BuJo rollback before publication; Lite/Journal rollbacks do not fingerprint that source domain. |
| `adopt-replay` | Explicit SSH-safe one-time trust-on-first-use for a stopped managed generation or legacy unmanaged built-in BuJo `memory.db` whose replay-owned SQLite lifecycle/edges legitimately predate `.replay-projection-v1.json`. It verifies semantic identity, the exact non-replay canonical base, an owner-only (`0600`) SQLite database/WAL family, and a root lease plus SQLite writer fence/logical digest. A bounded set of disjoint capture intents/receipts and at most one migration marker can attest already-applied replay rows. Mutable pending capture and a pending migration are mutually exclusive; immutable completed receipts may coexist with the migration, and retained receipts remain until intake resolves. Unexplained state, overlapping mutable capture plans, malformed state, an existing sidecar, or any live writer fails closed. Replay publication retires only an advertised BuJo rollback. Success is metadata-only with `rebuildRequired: true`; failures are fixed code/message objects with no paths, ids, payloads, DB/marker details, or raw errors. Not available for Lite, Journal, empty roots, or ordinary repair. |
| `forget prepare` | Built-in BuJo with embeddings only. Reads at most 32 newline-delimited explicit ids, validates each against exactly one non-terminal canonical bullet, and writes a new owner-only (`0600`), single-link plan outside the memory root. The plan binds the canonical root and source fingerprints, reason slug, timestamp, ids, and edit-detection checksum; it contains no memory text and does not change the memory root. |
| `forget apply` | Requires the configured agent to be stopped and an unchanged owner-only plan. Under the authoritative root writer lease and a durable sibling transaction fence, it completes prior recovery, revalidates every id, creates and fsync-verifies a complete owner-only sibling backup, applies the existing durable migration-forget protocol, and rebuilds the managed index. Output is metadata-only and includes the deterministic backup path. A failure after transaction publication restores the complete pre-apply tree; a process death leaves startup blocked until that recovery is resumed. |
| `forget restore` | Requires the configured agent to be stopped and the exact backup path returned by apply. Restore is allowed only while the current tree still matches the post-apply fingerprint; every later durable file blocks overwrite. The exact active SQLite coordination files are checkpointed under the writer lease, while arbitrary `*-shm`/`*-wal` files remain durable input. The verified sibling snapshot is atomically renamed into place without a third copy, and the current root remains quarantined until validation plus durable manifest publication commit. |
| `export` | Built-in BuJo with embeddings only. Writes a portable, owner-only (`0700`) bundle directory outside the memory root containing `manifest.json` plus a `source/` tree shaped exactly like a memory root: dated `daily/*.md`, `graph.jsonl`, and `.replay-projection-v1.json`. Managed indexes, capture intake/outbox, and the derived `index.md`/`future-log.md` are never exported. Export is read-only — it takes no writer or maintenance lease and **does not require stopping the agent** — and proves consistency by fingerprinting the store before and after the copy and re-deriving the canonical fingerprint from the copied bytes, retrying a racing write up to three times. Copied file modes and mtimes are preserved to millisecond precision and committed by the tree fingerprint; transport with `cp -a` or `rsync -a`. A tar archive must use a pax-capable pax format because traditional formats lose subsecond mtimes. It refuses unreplayed durable work unless `--allow-pending`, and refuses a destination inside the memory root. Exact `<bundle>.tmp-<pid>-<uuid>` siblings are reserved; later exports reclaim only bounded owner-private staging trees from PIDs proven dead and preserve live or ambiguous paths. `--include-extras` additionally copies `audit/`, `monthly/`, and `legacy/` for the operator; import never reads them. |
| `import prepare` | Read-only for the memory root and safe against a live agent, but it writes the requested plan file. Treat received bundles as untrusted until this step succeeds. It verifies the bundle directory and manifest ownership/mode/identity/size, the strict manifest and digest, its tree fingerprint, its canonical source fingerprint, and rejects CRLF daily sources. It then computes the full merge and writes an owner-only (`0600`) plan outside the memory root binding the destination root/source fingerprints, the bundle digest, and a merge digest committing to the exact ordered write plan. The plan carries counts only — never memory text, memory ids, or entity names. `--on-conflict` (default `fail`) decides what happens when an incoming memory id already exists with different content; `--entity-conflict` (default `target`) decides which side wins an entity-slug collision; `--accept-derived-association-drift` is required when the merge would *remove* derived associations from memories that were not imported. |
| `import apply` | Requires the configured agent to be stopped and an unchanged owner-only plan. Under the maintenance lease, the authoritative root writer lease, and a durable sibling transaction fence, it finishes prior recovery, re-verifies the bundle, recomputes the merge and requires the identical merge digest, then makes an fsync-verified complete sibling backup before the first canonical write. Canonical sources are written daily, then graph, then replay — replay last because a published projection has no shrink path — and a safe managed rebuild re-embeds the whole corpus under **this** agent's embedding provider. Applying therefore changes canonical memory/index state, retains a backup, and may send the complete merged corpus over the network or incur provider cost. A bundle from a different embedding model or dimension is accepted. A failure after transaction publication restores the complete pre-import tree. |
| `import restore` | Requires the configured agent to be stopped and the exact backup path returned by apply. Uses the same durable quarantine-and-activate protocol as `forget restore`. Because import changes canonical sources, the post-import manifest advertises no rollback generation: `import restore --backup` is the undo, not `memory rollback`. A backup written by `forget` is refused here, and vice versa. Completed import and forget backups share one combined three-newest/30-day retention budget; copy a longer-lived backup outside every reserved managed backup or retention-claim name. |

| Flag | Effect |
| --- | --- |
| `--limit <n>` | Limits search hits, top memories, and stats entity preview rows (1-100). |
| `--strict` | Supported only with `memory audit`. `healthy`, `in_progress`, and `not_configured` exit `0`; `degraded`, `unhealthy`, and `unknown` exit `1`; flag/argument misuse exits `2`. |
| `--json` | Prints the machine-readable result instead of the human view. |
| `--config <path>` | Use a non-default config file. |
| `--env-file <path>` | Load secrets from a non-default dotenv file before resolving the config. |

Stop the configured agent before `retry`, `resolve`, `rebuild`, `rollback`, `adopt-replay`, `forget apply`, or `forget restore`; each semantic mutation also acquires the memory writer lease. `forget prepare` is canonical-source-only and can run live, but an intervening source change makes apply reject the stale plan. After adoption, run `memory rebuild` immediately before any restart or other writer. Rebuild finishes mutable attested capture/migration work without repeating paid provider work and removes retireable markers; a retained completed capture receipt remains until its intake item resolves. The replacement semantic generation still uses the configured embeddings provider before activation. `inspect` is read-only and can run live. The strict audit itself makes no embedding/chat/provider request and never emits paths, filenames, ids, payloads, model text, raw errors, or arbitrary extras. Orphaned replay-sidecar publication temps are counted and report `temporary_artifacts`.

If a stopped legacy managed generation or unmanaged BuJo index is specifically diagnosed as having a
missing sidecar beside nonempty replay state, the complete SSH-only flow is:

```bash
mono-agent stop
mono-agent memory adopt-replay --json
mono-agent memory rebuild --json
mono-agent start
mono-agent memory audit --strict --json
```

This is an explicit operator trust decision over existing metadata, not an
automatic migration; never use it merely to make a RED audit green. See the
[strict health and replay-adoption contract](/memory/validation-and-cli/#bujo-replay-projection-and-explicit-legacy-adoption), the [safe generation model](/memory/validation-and-cli/#safe-index-generations-rebuild-and-rollback), and the separate [product-v1 cutover checklist](/memory/validation-and-cli/#enable-v1-on-an-existing-agent).

## `start`

Starts the agent. Without `--foreground`, it registers a launchd service on macOS or a systemd user service on Linux, prints the instance info, and returns. A healthy Linux service is preserved by another `start`; use `restart` to apply changed inputs. Both foreground and background modes refuse to start unless a valid `mono-agent.config.json` is present in the folder.

An unconfirmed Webhook or OpenAI-compatible API bearer write holds `restart`.
While that write is unconfirmed, managed `start` only proceeds if launchd or
systemd confirms a cold service: not loaded and not running. A loaded service with no running worker, or a
service whose state cannot be confirmed, is held with exit code `1`. Reconcile
with [`mono-agent reconcile-credentials`](#reconcile-credentials) or run
`mono-agent stop` first to unload the service. On a cold start, or when starting
in the foreground, the pending bearer write refuses only that listener’s
non-loopback bind; the other channels can still start.

Managed start also installs a no-`KeepAlive` recovery helper with `RunAtLoad`
for login recovery and a recurring hourly `StartCalendarInterval`. Its minute is
the unsigned big-endian first four SHA-256 bytes of the canonical main label,
modulo 60. Login keeps one deliberate fleet burst; recurring runs are
deterministically staggered. Every `RunAtLoad` helper remains eligible: its
lightweight entry waits the same first-four-byte SHA-256 value modulo 120 seconds
before PID inspection, locking, attestation, or heavy import. Thus login heavy
work disperses over 0–119 seconds without an admission lock; a worker-requested
wake has the same maximum added delay. The ready worker separately performs an
overlap-guarded log metadata check immediately and every five minutes, with a
five-minute startup wake floor and monotonic 5/10/20/40/60-minute cooldown.
`RunAtLoad` proves that launchd invoked a job, not that the worker reached
readiness. The approved v2 snapshot keeps same-access device/inode identity
checks while excluding the boot-local device number from its persisted file
proof. Unchanged config, Identity, Soul, dotenv, and MCP authority files survive
macOS volume renumbering; any byte, inode, version metadata, mode, path, or
keyed-proof change still causes fail-closed drift. Existing v1 proofs are
republished once by the recovery controller.
Idle, shared-only, unsafe, and pending-artifact passes start no helper and do no
config validation or snapshot capture. After dispersion, the helper authenticates its
launchd-owned PID and takes the per-agent lock without waiting before attestation
or importing the controller; a same-agent loser exits before expensive work.
The plist runs an attested lightweight sibling entry rather than the public CLI
graph. The winner verifies that entry against the managed-runtime proof and
dynamically imports the heavy controller while retaining the per-agent lock.
An owner reconstructs the durable config environment, captures a fresh snapshot,
and compares the strictly parsed loaded worker plus its path-free managed-runtime
launch proof with the original controller CLI's inert version/digest. A healthy
pass neither runs full structural validation nor traverses the immutable closure.
Only proven drift or inactivity runs full validation and managed-runtime
installation/verification. After installation and read-only rechecks it takes the
per-account shared-chain lock without waiting only for shared/stopped-writer
mutation; automatic contention exits cleanly, and healthy log-only work takes the
same lock separately. The shared lock is released before readiness waiting. It
never executes mutable checkout bytes. Drift or an inactive worker is
reconciled through the managed-runtime installer while an existing healthy
worker keeps serving; shared installers may take up to five minutes before
waiters time out. Recovery stops only the main job, preserves the running
helper, and retains both definitions after failure so the next hourly run can
retry. Worst-case recurring drift and shared-only repair latency is 60 minutes
between logins. `stop` removes the helper and both definitions, preventing
later resurrection. Existing loaded helpers adopt the calendar schedule only
after that agent is explicitly restarted; launchctl's loaded definition, not
the on-disk plist, is authoritative.

| Flag | Effect |
| --- | --- |
| `--config <path>` | Use a non-default config file. |
| `--env-file <path>` | Load secrets from a non-default dotenv file. |
| `--foreground` | Run the blocking foreground worker instead of backgrounding. (`-f` is logs-only and errors on `start`.) |

The start preflight requires the config **file** to exist (a folder with only env vars is not a configured agent → exit `2`) and runs structural validation with network probes skipped (so probes only yield `waiting`, never `error`); any `error` section refuses the start with exit `1`. `waiting` never blocks.

```bash
# background service (macOS launchd or Linux systemd user service)
mono-agent start

# blocking foreground worker (any platform; ends on SIGINT/SIGTERM)
mono-agent start --foreground
```

On start the CLI prints per-section status blocks:

- **instance** — the resolved config path and traceability status (`running (source <id>)`, or `<kind>: <reason>`).
- **channels** — active communication channels keep one line each; disabled channel ids are folded into one compact line while warnings retain their full reason. A channel rendered `degraded: <reason>` carries a warning badge — it is a non-fatal, still-serving state where the live transport dropped but the responder is kept alive and the adapter is self-recovering (e.g. a Telegram poll crash on a network switch). `degraded` counts as an active/serving transport (not idle, not failed) and flips back to `running` once the transport recovers.
- **operator** — the local operator transport is separated from communication channels. The stable `tui` metadata id is shown as `gui` with `TUI + Web` and its discovered `/gui` URL. JSON output keeps the original `tui` id unchanged.
- **runs health** — in foreground mode, the active selected skills, local artifact directory, total recorded summaries, last runs with relative ages, status counts, stale/process-gone `running` summaries, and compact failure-kind counts with explanations.

A channel shown as `disabled` is opted out via its `enabled` flag rather than misconfigured. See [Channels overview](/channels/) and [Artifacts & traces](/observability/artifacts-and-traces/).

## `restore-settings`

```bash
mono-agent restore-settings --config ./mono-agent.config.json
```

Use the interactive macOS owner terminal to restore the exact settings saved
before a failed managed Save & restart. It lists what undoing allows before
asking you to type `restore`, consumes the single Undo slot and never starts
the agent. Scheduled jobs effects name up to three job IDs each, with the rest
counted, and use readable values before and after: a schedule as typed with its
time zone, result destinations as **Off**, **Inherited** or a channel and chat
ID, model routes, and enabled jobs. When Automations' pause state cannot be
read, counts are jobs set to run, a job with a check may run, and schedule,
destination and model changes are what a job is set to do. If Automations
changes a job's pause after the review, the restore is refused with that reason
and nothing is written; review again. A pause or resume set in Automations that stays recorded for a
restored or removed job ID is listed; restoring never clears it. Webhook
endpoints effects likewise name up to three endpoints with their paths before
and after, how each answers (while the caller waits or later), result
destinations, model routes and the number of accepting endpoints, and say when
the built-in `/webhook/invoke` stops or starts accepting requests. Prompts and
check-before-running commands are never printed.

When restoring a folder binding, the review also lists jobs and endpoints
that load or stop loading and whether the built-in endpoint returns. It
checks the Markdown proofs for both bindings again before replacing the config;
it does not run job checks, start a listener, or write any Markdown.

## `reconcile-credentials`

```bash
mono-agent reconcile-credentials --config ./mono-agent.config.json --card slack
```

Use the interactive owner terminal to resolve an unconfirmed Telegram or Slack
token write. The command uses the dotenv destination recorded during the write,
reports only key presence and saved activation, and asks for explicit confirmation.
When config owns activation, **Finish setup** enables the channel only when the
stored tokens and explicit audience are valid; **Keep disabled** saves the channel
off. Neither option rewrites tokens or starts the agent. Run this command from
the same directory used to start the agent, even when `--config` points elsewhere.

Use `--card webhook` or `--card openai-api` for an unconfirmed listener bearer.
**Confirm stored bearer** clears the hold without changing activation. **Keep
disabled** saves the listener off if the config owns activation; if the
environment owns activation, turn it off there first. Reconciliation never
writes a bearer or requests a restart.

When the selected dotenv owns activation:

- **Confirm stored tokens** (`confirm-stored-tokens`) requires every token and
  clears the hold without changing config or dotenv.
- **Keep disabled** (`keep-disabled`, shown as **Clear setup hold** in the console
  if activation is still On) clears only the hold when activation is `false` or no
  token is durable. It never changes `ENABLED`. If activation stays on without
  tokens, the next start fails. After clearing the hold, store the tokens in
  Capabilities or set `ENABLED=false` in the selected dotenv before restarting.
  One durable Slack token is a partial setup, not an empty one.
- To repair an incomplete setup, set `MONO_AGENT_TELEGRAM_ENABLED=false` or
  `MONO_AGENT_SLACK_ENABLED=false` in the selected dotenv and rerun the command
  with `keep-disabled`. To leave activation in the environment and confirm the
  intended tokens, store `MONO_AGENT_TELEGRAM_BOT_TOKEN` for Telegram or both
  `MONO_AGENT_SLACK_BOT_TOKEN` and `MONO_AGENT_SLACK_APP_TOKEN` for Slack in the
  selected dotenv, then rerun the command with `confirm-stored-tokens`. Use a
  valid `true` or `false` for `ENABLED`. Do not paste token values into the command.

For an unreadable fence, the command prints the exact path under
`.mono-agent/credential-setup/`. Stop the agent and any credential writes. In the
owner terminal, inspect the selected dotenv without printing its tokens. Verify
that it contains the intended tokens, or disable the channel in the source that
owns activation if you cannot verify them. Back up the unreadable fence for
inspection, then remove only that `.pending.json` file. Do not remove the dotenv
or change its tokens as part of this repair. Run `mono-agent validate` before
starting again. There is no force option.

## `restart`

Restarts the background instance for this config, starting it if stopped. Like `start`, it gates on a present, valid config before touching launchd or systemd.

| Flag | Effect |
| --- | --- |
| `--config <path>` | Target a non-default config. |
| `--env-file <path>` | Load the same non-default dotenv file used by the managed worker and preserve it in recovery commands. |
| `--clear-sessions` | On macOS, stop, purge persisted sessions, canonical message and tool history, and ACP session authorizations, then start fresh. Linux rejects this flag before changing service or conversation state. |
| `--force` | Deprecated alias of `--clear-sessions` (same effect); every invocation prints a deprecation hint. |

`--clear-sessions` clears all conversation-continuity stores: resumable provider transcripts under `runtime.session.root`, top-level canonical message-history records under `history/` beside `artifacts.dir`, the canonical managed-tool sidecar under `history/tool-history/` (including its v3 conversation-continuity records, generations and pins) with its owner database under `history/.locks/`, and durable ACP session authorizations under `acp-sessions/` beside `artifacts.dir`. The next turn therefore neither resumes, replays, nor searches pre-reset conversation state, and previously issued ACP session ids are rejected. Durable memory under `memory.path`, recorded run artifacts under `artifacts.dir`, and every root in the monotonic process-job registry are untouched. Preflight holds the registry mutation lock while it performs bounded recovery, freezes and re-attests the registry, checks the strict registry and sibling recovery control paths plus the lexical and canonical aliases of every retained root, and refuses equality or containment with any purge path before the first deletion. This remains true after process jobs are disabled, removed, or moved from A to B. Nonterminal process jobs are interrupted by restart independently of this flag. Each missing store is a no-op. Output reports message-history files/bytes and tool-history files/bytes plus call/record/tombstone counts separately. For a v3 sidecar it adds continuity record, tombstone, pin, retained-text-byte and generation counts (unresolved, abandoned, and whether quota had degraded continuity); a v2 sidecar reports no continuity counts. If a corrupt sidecar cannot be counted, it says those record counts are unavailable instead of reporting zero.

```bash
mono-agent restart
mono-agent restart --clear-sessions   # macOS: clear provider, message/tool, and ACP continuity
```

`runtime.session.root` defaults to `.mono-agent/sessions` for continuous sessions; set it to another path, or to `false` to keep sessions in memory. The default store is purged only when it contains nothing but session-store files and the config is one the runtime can load. Other content there stops the reset before the worker is stopped, or before the store is moved aside if it appears later, and nothing is deleted. Setting `false` does not remove an existing store, and `--clear-sessions` then no longer touches it.

:::caution
`--clear-sessions` permanently deletes saved provider transcripts, canonical message and tool history, and ACP session authorizations for this instance. The agent's durable long-term memory, recorded run artifacts, and process-job records/output are preserved, but the current-chat context and retained `History` evidence cannot be recovered after the reset, and previously issued ACP session ids are revoked.
:::

## `stop`, `status`, `logs`

These three commands stay ungated, so a broken or misconfigured instance can still be inspected and torn down.

```bash
mono-agent stop                  # stop and remove the owned service definition
mono-agent status                # service/readiness; macOS also lists other instances
mono-agent status --json         # the same record as machine-readable JSON
mono-agent logs --follow         # stream macOS log files or the Linux user journal
mono-agent logs --lines 500      # print the last 500 lines and exit
```

| Command | Flag | Effect |
| --- | --- | --- |
| `stop` | `--config <path>` | Target a non-default config. |
| `stop` | `--env-file <path>` | Resolve the target with the managed worker's non-default dotenv file. |
| `status` | `--config <path>` | Target a non-default config. |
| `status` | `--env-file <path>` | Resolve the target with the managed worker's non-default dotenv file. |
| `status` | `--json` | Emit the stable `{ ok, instance, others }` envelope. On macOS, `instance` is `null` when no trace exists; otherwise it is the human view's record (`pid`, `health`, `configPath`, `logs`, and persisted observability/runtime metadata). A trace counts as running only when its PID is alive and launchd-owned; inactive cached records lose stale process/endpoint facts. On Linux, an absent unit and definition produce `instance: null`; otherwise the instance includes `pid`, `health`, `status`, `configPath`, and `startedAt`. Linux also adds top-level `backend`, `unit`, `runtime`, raw systemd state, and `ready`, while `others` is empty. `ok` mirrors the exit code on both platforms. |
| `logs` | `--config <path>` | Target a non-default config. |
| `logs` | `--env-file <path>` | Resolve the target with the managed worker's non-default dotenv file. |
| `logs` | `--follow` / `-f` | Keep streaming new output (`tail -F`). |
| `logs` | `--lines <n>` | Number of trailing lines to print (1–100000, default 200). |

For `logs`, `-f` means **follow**; for `start`, use `--foreground` — `-f` is logs-only and errors on `start`. Linux reads journald, while macOS tails the active files. A `--lines` value outside `1`–`100000` (or non-integer) errors.

`status` prints the same compact **runs health** block for the detached instance after the instance, observability, and channel details. Missing or empty artifact directories show `No runs recorded yet.` and do not change the command's existing exit-code semantics.

## `jobs`

Inspects or cancels [background process jobs](/tools/background-process-jobs/)
through the selected running agent's loopback operator endpoint:

```bash
mono-agent jobs list
mono-agent jobs get JOB_ID
mono-agent jobs cancel JOB_ID
mono-agent jobs list --agent personal-agent --json
```

With no `--agent`, discovery prefers the one live source matching the resolved
config, then falls back only when exactly one local agent is running. The flag
accepts a source label or exact `sourceId`. The command refuses non-loopback
operator URLs and uses a process-job-specific bearer derived from the selected
agent's owner-only state secret; it does not reuse the conversational TUI API
key or accept a remote token.

`list` prints retained jobs newest-first. If their projections would exceed the
16 MiB response ceiling, the result keeps every queued, starting, and running
job plus a deterministic newest-terminal prefix. `get` prints one strict
secret-free projection. `cancel` requests cancellation of the owned process
group and returns the resulting projection. JSON output is the same bounded
operator projection (or `{ "jobs": [...] }` for `list`); it never contains raw
argv, environment values, process ids, sandbox paths, or the private normalized
reply-target fields. `origin.conversationId` is intentionally present: it is
the exact bound originating conversation and reply route, including any
host-owned rollover bucket.

Agent discovery, credentials, connection, or response validation failures exit
`1`; an unreachable selection uses `agent_unreachable`, while a remote endpoint
uses `remote_refused`. Invalid subcommands, missing/extra ids, or ids longer
than 256 characters exit `2`.

## Removed terminal renderer

`mono-agent tui`, `mono-agent help tui`, the standalone `mono-agent-tui` binary,
and `@mono-agent/tui` are removed in the published `0.26.0` release. Use
`mono-agent web` for live operation, `mono-agent runs list|show` for bounded
prior-run diagnostics, and
`mono-agent config` for resolved configuration. The `tui` config and wire names
remain compatibility identifiers for the maintained [operator stream endpoint](/channels/tui/).

## `web`

Operates the [always-on browser console](/observability/web-console/) for persistent conversations with every auto-discovered agent. Bare `mono-agent web` prints status, usable URLs, and subcommand help without changing service state.

```bash
mono-agent web
mono-agent web start --theme ocean
mono-agent web restart --port 5051 --theme plum
mono-agent web restart --name "Flockbox"
mono-agent web logs --follow
mono-agent web run --loopback
mono-agent web stop
```

`start`, `restart`, `stop`, `status`, and `logs` manage the dedicated launchd service on macOS or systemd user service on Linux. When Linux has no usable user manager, the read-only bare/status view falls back to foreground-state reporting; mutations still fail and `run` remains available. `run` is the blocking foreground path on every supported platform. A fresh CLI install binds `127.0.0.1:5050`; `--host <addr>` (for example `0.0.0.0`) explicitly widens the bind, `--loopback` selects `127.0.0.1` and conflicts with `--host`, and an existing managed service keeps the bind/port/theme/name it was published with (a stopped install's values are recovered from its LaunchAgent definition or systemd unit; an unreadable definition fails closed before any change). On macOS, `--share-tailnet` explicitly creates a mono-agent-owned Tailscale Serve HTTPS route for managed `start`/`restart`; an existing exact owned route is re-verified or migrated on restart without the flag, a provably absent ownership record is cleared but never turned into a new route, and every explicit sharing failure exits nonzero and reports whether the local console stayed up or the replacement worker was rolled back, never claiming a route was created or absent when cleanup is unproven. `run` never manages a Serve route, Linux HTTPS routes are externally managed, and no mode removes a Serve handler, reverse proxy, or tunnel it does not own. `--theme` accepts `evergreen` (default), `ocean`, `plum`, or `terracotta` on `start`, `restart`, and `run`. `--name` sets the console label used for the installed PWA name/short name, browser title, and rail brand on the same three subcommands; it defaults to the machine hostname. Pass `--name -` to clear a stored override and restore that default. `mono-agent web status --json` prints the listener, service state, and owned Tailscale route as separate fields (other proxies and routes are not inspected).

| Command / flag | Effect |
| --- | --- |
| `start [--host <addr> \| --loopback] [--port <n>] [--theme <name>] [--name <label>] [--share-tailnet]` | Install/start the paired managed macOS worker and maintenance helper or the Linux systemd user unit. A pristine install defaults to `127.0.0.1:5050`, `evergreen`, and the machine hostname; a stopped install recovers its published bind/port/theme/name from the installed definition, or fails closed before any change. `--share-tailnet` is macOS-only and creates the owned Tailscale route. |
| `restart [--host <addr> \| --loopback] [--port <n>] [--theme <name>] [--name <label>] [--share-tailnet]` | Restart with the stored bind/theme/name, replace supplied values, or use `--name -` to return to the hostname default. macOS republishes both plists from one fresh composite main-plist identity and re-verifies/migrates an existing owned Tailscale route; Linux republishes its unit and accepts host-only changes on the owned active port. |
| `stop` | Stop the owned service. macOS unloads the helper before the worker, removes both definitions after PID-death proof, and removes only the Tailscale Serve route it owns; Linux disables and removes its unit while preserving external HTTPS routes. |
| `status [--json]` | Print process health, the listener, and the mono-agent-owned Tailscale route as separate facts (other proxies/routes are not inspected). macOS also reports local/LAN/Tailscale URLs and durable log maintenance. Linux reports systemd state and externally managed HTTPS; without a user manager it falls back to the foreground-state view. `--json` emits the same fields as an object. |
| `logs [--follow\|-f] [--lines <n>]` | Print/follow `web.err.log` and `web.out.log` on macOS or the unit's user journal on Linux. macOS follow uses `tail -F`; retained `.1`–`.3` files have no CLI selector. |
| `run [--host <addr> \| --loopback] [--port <n>] [--theme <name>] [--name <label>]` | Run the service in the foreground; cross-platform. The theme defaults to `evergreen` and the name to the machine hostname. |
| `reset --all --yes` | With both worker and helper stopped and both plist files absent, take the web lifecycle lock and erase the whole web-console store and uploads. Both confirmations are mandatory. |
| `time [--date <YYYY-MM-DD>] [--days <1-90>] [--json]` | Read the opt-in [console time](/observability/web-console/#console-time-tracking) report from the console host’s state read-only: estimated active time by local day, agent, project, conversation and named device (browser profile), in this host’s time zone (`TZ` is honoured). `--date` is the inclusive end date (default today), `--days` counts back (default 1). Takes no lock and needs no running service or service manager, on macOS and Linux. `--json` prints `{ "ok": true, "action": "time", "report": … }` with the same `mono-agent.console-time.v1` report as the browser. |

There is no application authentication. Anyone who can reach the listener can read conversations, upload files, and operate discovered agents, so a fresh install binds `127.0.0.1` and widening is explicit (`--host`). Neither the bind nor the absence of a mono-agent-owned route proves local-only access: other proxies, tunnels, and routes are not inspected. Host/Origin checks and the absence of CORS do not turn an untrusted network into a safe one.

With `--share-tailnet`, managed start creates a conflict-free Tailscale Serve HTTPS endpoint: it uses `:443` only when free, otherwise the first free port in `8443`–`8499`, never resets another handler, records ownership, and removes only its own route. An existing exact owned route is re-verified (and migrated to a changed target) on restart without the flag; a record whose handler is provably absent is cleared but never replaced without `--share-tailnet`. Every failed explicit share exits nonzero with the local console state stated precisely: pre-mutation failures and successful rollbacks keep the healthy console running and report no route changed or the new handler removed, while a migrated-route failure rolls the replacement worker back, and an unproven cleanup reports the attempted port/target for manual inspection instead of claiming absence. If a restart changes the app port but cannot migrate an already-owned route, mono-agent restores the prior worker, service record, plist, and exact Serve route, then exits nonzero instead of leaving a healthy-looking split configuration.

State lives owner-private under `~/.mono-agent/web/`. Conversations must be archived before deletion; configured cron channels may be archived but cannot be deleted, while removed-job tombstones may be deleted after archival. A running turn continues when the browser disconnects; a service restart marks any still-active turn interrupted. See the [web console guide](/observability/web-console/) for attachment limits, thread binding, and the chat-first scope.

Managed stdout/stderr are `logs/web.{out,err}.log`; retained generations are
`.1`, `.2`, and `.3`. Rotation stops and restarts the web service only after the
helper proves the writer down, so it can interrupt in-flight turns and SSE
streams. The helper does not rotate before the fixed policy requires it.

## `sessions`

The `mono-agent sessions` command was removed. Running it now errors with a pointer to its replacements and exits `2`. For operator run inspection use `mono-agent runs list|show` (bounded offline diagnostics) or [`mono-agent web`](#web) (live console).

The `@mono-agent/session-web` package, read-only `live` event relay, and `live.*` config/env surface have also been removed. Existing configs must delete the `live` section before validation. `MONO_AGENT_WEB_AUTH_TOKEN` is no longer read by any code. See the [deprecation tracker](/reference/deprecations/#removed-surfaces).

## Antigravity harness

```sh
mono-agent harness sync --target antigravity [--config <path>] [--force]
mono-agent bridge mcp [--config <path>]
mono-agent bridge context --format antigravity [--config <path>]
```

Run `harness sync` in the agent folder. The config must be directly in that
folder; use `--config` if it is named something other than `mono-agent.config.json`.
Sync refuses symlinks in its destinations and stops before any writes when a
conflict requires `--force`.

The generated files call the other two commands automatically. `bridge mcp`
reserves stdout for MCP stdio. It offers four read-only tools for the running
agent matching this config:

- `MemoryRecall({query, limit?})`: at most 2,048 UTF-8 bytes; limit 1–50 (default 8).
- `SearchConversations({query, limit?})`: search ordinary web chats including
  archives, without date or role filters. Query length 2–512; limit 1–50 (default 20).
- `ListConversations({archived?, projectId?, tagId?, limit?, cursor?})`: active
  chats by default, archived with `archived: true`; limit 1–50 (default 20).
- `ReadConversation({conversationId, anchorMessageId?, limit?})`: settled prose,
  up to 8 KiB per page; limit 1–8 messages (default 4). To continue, pass only
  `conversationId` and the returned cursor as `cursor`.

Chat tools also require a running, up-to-date web console. `tools.disallowedTools`
applies; an explicit `tools.conversationRead.enabled: false` disables the read
but not snippets. Unlike on agent turns, unset and `tools.allowedTools` do not
restrict bridge reads. **Chat contents go to the model provider Antigravity uses.**

`bridge context` ignores stdin and
exits 0 with one JSON object: Antigravity's `injectSteps` for a non-empty BuJo
profile, or `{}` on an empty profile, failure, or timeout (about four seconds).
Neither command opens a memory store; they look up the agent for the exact config
through local operator discovery. These commands do not change `bridge acp`.

See [Use an agent folder from Antigravity](/context/antigravity/) for setup and
privacy details.

## `install-skill`

Copies the bundled `mono-agent-composer` skill into the harness skill folders (`~/.claude/skills` and/or `~/.agents/skills`). In harness mode it also registers the exact matching `@mono-agent/docs-mcp` version as `mono-agent-docs` by default. The skill and managed MCP updates are one transaction: a failure restores the previous managed state. Refuses to overwrite an existing skill copy unless `--force` is passed; an unknown same-name MCP entry is never overwritten.

| Flag | Effect |
| --- | --- |
| `--target claude\|codex\|both` | Where to install (default `both`). Any other value errors. |
| `--force` | Overwrite an existing installed skill. |
| `--no-docs-mcp` | Install only the composer skill. Does not remove or change an existing MCP entry. |
| `--project` | Operate on the [managed project skills](/context/skills/#skills-generated-with-every-agent) and report or retire legacy managed skill state in the current agent folder. |
| `--check` | Report drift by skill without writing. Text output names affected files and reasons. Requires `--project`. |
| `--update` | Repair missing files, back up and replace stale copies, and remove dropped references or retired files only when their recorded hashes match. Migrates single-file ledgers to v2. Refuses modified/colliding copies. Requires `--project`. |
| `--json` | With `--project --check`, emit `{ ok, skills }`, with one `{ name, status, path }` entry per skill (`path` points to `SKILL.md` even for reference drift); retirement adds `retired-managed`, `retired-missing`, `retired-modified`, and `retired-collision`. `ok` is true only when every active managed skill is `ready` and no retired state remains; otherwise the exit code is `1`. Requires `--project --check`. |

```bash
mono-agent install-skill                       # both targets
mono-agent install-skill --target claude --force
mono-agent install-skill --target codex --no-docs-mcp
mono-agent install-skill --project --check
mono-agent install-skill --project --check --json
mono-agent install-skill --project --update
```

Only installed selected harness CLIs are paired. A missing target gets an exact
manual command; if none of the selected CLIs is present, the command fails before
changing the skill. An identical managed entry is idempotent, an older recognized
entry is upgraded, and `npx` must be on `PATH`. Project mode never changes MCP
configuration. Start a new harness session after a successful install.

See [Skills](/context/skills/) for how skills are surfaced to the agent and
[Documentation MCP companion](/tools/documentation-mcp/) for the server contract.

## `runs`

Read-only, offline reporting over recorded run summary artifacts. Never exports, reconciles, or rewrites anything. The mode positional selects the engine — `report` (the default) aggregates operational metrics; `audit` performs a structural integrity audit. By default both report agent runs only, excluding memory-maintenance `mem-*` runs from both the legacy mixed namespace and the `memory/` namespace; pass `--include-memory` to include them.

```bash
mono-agent runs                       # same as `runs report`
mono-agent runs report --by model --since 2026-06-01T00:00:00Z --json
mono-agent runs audit --consumer ~/local-agent-alpha --json
mono-agent runs audit --artifacts ./.mono-agent/artifacts --stale-after-ms 30000
```

The removed `audit-runs` and `metrics` spellings now exit with replacement pointers. Use `runs audit` and `runs report` respectively; the canonical artifact-directory flag is `--artifacts`. See [Deprecations](/reference/deprecations/).

### `runs report`

Aggregates run summaries into latency, cost, and failure-rate numbers over the whole local corpus or a time window. Use it when you need operational totals.

| Flag | Effect |
| --- | --- |
| `--artifacts <path>` | Read this artifact directory directly. Wins over config-based `artifacts.dir` resolution. |
| `--config <path>` | Use a non-default config file when resolving `artifacts.dir`. |
| `--env-file <path>` | Load referenced credentials and adapter-owned settings. |
| `--since <iso>` | Only summaries whose `startedAt` is at or after this ISO instant. |
| `--until <iso>` | Only summaries whose `startedAt` is at or before this ISO instant. |
| `--by model\|channel\|failureKind` | Add grouped buckets after the overall totals. |
| `--include-memory` | Include memory-maintenance summaries in addition to agent runs. |
| `--json` | Print the full machine-readable metrics report as `{ ok: true, …report }`; a read/aggregation error prints `{ ok: false, error: { code: "metrics_failed", message } }` and exits `1`. |

It reports total runs, status counts/rates, failure-kind rates, `durationMs` p50/p90/p99/max, and cost totals. Cost prefers `cost.cumulativeUsd`, then `cost.totalUsd`, then `usage.cost_usd`; malformed or redacted non-numeric values are ignored. The text report also lists runs with an unknown cost and runs without any cost report, and names the run count a priced average divides by; the `--json` report is unchanged. Channel grouping is derived from the `conversationId` prefix before `:`, so treat it as best-effort until summaries persist a first-class channel field. See [Artifacts & traces](/observability/artifacts-and-traces/#artifact-metrics) for the full report contract and window semantics.

### `runs audit`

Audits run summaries for structural integrity. Use it when you need a structural inventory of a consumer's local artifact directory: how many summaries parse, which statuses and production failure kinds are present, whether any values are unrecognized, how many `running` summaries are stale, and the per-failure-kind rates.

| Flag | Effect |
| --- | --- |
| `--artifacts <path>` | Read this artifact directory directly. Wins over config-based resolution. |
| `--consumer <path>` | Resolve `artifacts.dir` and `traceability.staleAfterMs` relative to this consumer folder. |
| `--config <path>` | Use a non-default config file when resolving a consumer. |
| `--env-file <path>` | Load secrets or env overrides from a non-default dotenv file. |
| `--stale-after-ms <n>` | Override the stale-running cutoff interval. |
| `--include-memory` | Include memory-maintenance summaries in addition to agent runs. |
| `--json` | Print the full machine-readable audit report as `{ ok: true, …report }`; a read/audit error prints `{ ok: false, error: { code: "audit_failed", message } }` and exits `1`. |

It only reads `*.summary.json` files. A malformed summary is reported as a parse failure, and a stale `running` summary is reported without being rewritten. Startup reconciliation is still the only path that changes stale `running` summaries to `interrupted`.

## `backfill` (removed)

First-party Phoenix/OTLP export and `mono-agent backfill` were removed. Both
`mono-agent backfill` and `mono-agent help backfill` return migration guidance:
use `mono-agent runs`, `mono-agent runs audit`, or `mono-agent runs report` for
retained local artifacts. If a final export through the legacy path is required,
perform it before upgrading with the complete currently working version set that
the consumer already operates.

An upgrade does not export, rewrite, convert, or delete local artifacts, and it
does not delete remote traces. Active `observability.exporters` or
`MONO_AGENT_OBSERVABILITY_EXPORTERS` values fail config loading rather than being
silently ignored. See [Framework simplification migration](/reference/framework-simplification-migration/#retired-phoenixotlp-export).

## See also

- [Observability overview](/observability/)
- [Config blueprint](/config/blueprint/) and [Environment variables](/config/env-vars/)
- [Programmatic composition](/programmatic/) for embedding the host without the CLI

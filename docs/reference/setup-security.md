---
title: "Setup security and managed runtime"
description: "Review guided setup trust boundaries, durable secret handling, readiness proofs, and managed processes."
sidebar:
  order: 7
---

This is the canonical reference for the low-level trust boundaries behind guided `mono-agent init`, durable secret setup, and the managed macOS background process. The [README Quickstart](https://github.com/robertsreberski/mono-agent#quickstart-an-agent-folder-from-one-config-file) intentionally keeps only the runnable path; this page records the security and operating-system details that path relies on.

## Operator endpoint exposure

The always-on web console deliberately remains a single-owner surface without application authentication. A fresh install binds `127.0.0.1:5050`; `--host <addr>` explicitly widens the listener, and an existing managed service keeps the bind it was published with. Anyone who can reach the listener has owner-equivalent access to retained conversations and discovered agents, so widening is a deliberate operator choice. Neither the bind nor the absence of a mono-agent-owned route proves local-only access: other proxies, tunnels, and routes are not inspected. A managed macOS `start`/`restart` re-verifies an existing owned Tailscale Serve HTTPS route and publishes a new one only with `--share-tailnet`; a failed explicit share is reported with a nonzero exit and the local console stays running (a failed route migration instead rolls the replacement worker back and says so), `web stop` removes only the exact route mono-agent owns, and no mode removes an unowned Serve handler, reverse proxy, or tunnel that already points at the port. Never publish the port directly to the internet. Host/Origin validation is a browser request-integrity guard, not an identity boundary; plain LAN HTTP is also unencrypted. Web Push adds an owner-private VAPID private key, browser endpoint/key material, and an outbox to the same resettable SQLite state. Those secrets never enter bootstrap, status, logs, or notification previews. Subscription registration is exact-origin, and outbound push endpoints are public-DNS/HTTPS validated and address-pinned to prevent the subscription API becoming an SSRF primitive. The [web console guide](/observability/web-console/#security-boundary-trusted-network-no-login) carries the operational details.

Webhook and OpenAI-compatible API listeners stay loopback-only unless explicit non-loopback opt-in is paired with a bearer key. A2A also defaults to loopback; public A2A deployments should require a bearer and terminate TLS at a reverse proxy. The repository-level [security policy](https://github.com/robertsreberski/mono-agent/blob/main/SECURITY.md) records vulnerability reporting and the manual local-secret cleanup checklist.

The managed macOS Console can also recover an eligible agent's last **Save &
restart** if it can prove that exact target is down. This authority applies to
loopback, widened, and shared managed Consoles: anyone who can reach the Console
has the same operator authority. Exact-origin checks protect browser request
integrity; they do not authenticate an owner. Recovery requires a fresh
confirmation, matching config and backup, and supervisor evidence that the
worker is down. Console recovery verifies the loaded runtime; terminal restore
after an unload checks the retained startup inputs instead. Recovery never
retries or rolls back automatically. The terminal fallback is
`mono-agent restore-settings --config <path>`; it requires TTY confirmation and
can restore a verified backup after `mono-agent stop` without starting the
agent. After restoring, the owner can explicitly run `mono-agent start --config
<path>`.

## Readiness is stronger than credential detection

The wizard keeps model discovery, credential detection, and verified readiness separate. After the explicit creation review, it makes one disposable no-tool call for every selected runtime route, in order, with a 90-second cloud or 240-second local deadline per route. A detected Codex or Claude login, or a credential in the Pi auth store, can skip a redundant login prompt but does not make a route ready. Provider failure, timeout, empty output, or any tool action fails that route.

Escape or Ctrl-C interrupts preflight safely. Recovery may resume only route proofs whose non-secret plan fingerprint still matches, restart all checks, edit choices, or cancel without writing. Authentication repair invalidates the previous route proofs because the credential bytes may have changed.

The wizard creates the config only after review and validates that exact snapshot. Any flag or non-TTY invocation is scaffold-only: it does not run the readiness proof, start a process, or label the result ready. Off macOS, guided setup preserves the files and hands control back to the operator for `validate`, `start --foreground`, and then the browser console (`mono-agent web run --loopback`).

## Durable secret persistence

Selected secrets are entered through masked prompts and never appear in config JSON, `.env.example`, review output, logs, or file-change summaries. Existing non-empty `.env` assignments and comments are preserved. A selected secret found only in the current shell does not skip the durable prompt: a later background worker cannot inherit that shell, so the entered value must match every non-empty shell and dotenv copy before a missing dotenv value is persisted. Durable provider keys already present in `.env` receive the same preflight and hardening.

The readiness proof uses only inputs a later worker can reconstruct: durable `.env` values, the resolved Pi credential store, and a narrow operational host environment such as `PATH` and `HOME`. Former core `MONO_AGENT_*` config variables are ignored, so shell-only values cannot make setup pass and then disappear under background execution so the reviewed JSON remains the configuration that is validated and started.

### POSIX file contract

Automatic persistence first canonicalizes the agent directory and requires it to be owned by the current user and not group- or world-writable. Existing `.env` and `.gitignore` paths must be current-user-owned, single-link regular files; neither may be a symlink, and `.env` must be untracked. Values must round-trip through the runtime dotenv parser. Exact root ignore rules cover `.env` and its transaction artifacts.

The update runs under an external owner-only lock. It writes an exclusive same-directory temporary file, applies owner-only mode `0600`, flushes the bytes, checks for concurrent changes, and uses pathname no-clobber promotion. Group/world write permission is removed from the `.gitignore` guard. A pathname competitor stays at the target instead of being overwritten.

The claimed inode is rechecked before installation and cleanup. If a write through an already-open descriptor is detected, the competing paths are reported and the candidate bytes remain at an owner-only recovery path. A non-cooperative POSIX writer that starts after the final check remains outside the guarantee.

Tracked, symlinked, hard-linked, foreign-owned, malformed, conflicting, empty, unrepresentable, stale-lock, or concurrently changed inputs fail closed. Windows receives manual instructions because owner-only permissions cannot be verified; automatic persistence does not replace an existing dotenv file there. Never copy `.env.example` over an already populated `.env`.

### Pi credential promotion

Pi OAuth and API-key setup stages a private `auth.json`, verifies that it is a JSON object containing a valid credential for the requested provider, and preserves sibling-provider entries before promotion. The canonical credential parent and every staged, recovery, or existing credential inode must pass the ownership, permission, and link-count checks.

Promotion uses an identity-bound owner-only lock and installs a `0600` file with exclusive no-clobber semantics on supported POSIX systems. An existing secure lock is removed automatically only when its record remains identity-stable and the recorded process is proven gone with `ESRCH`. Active, permission-denied (`EPERM`), malformed, or racing locks remain untouched. Automatic Pi credential persistence refuses Windows and auth paths inside Git worktrees.

## Managed macOS background runtime

### Exact executing closure

Guided macOS setup materializes the exact already-resolved CLI dependency closure into a private versioned runtime under `~/.mono-agent/runtimes/agent-app/`. The closure includes config-selected channel plugins. Copying it does not run npm, lifecycle scripts, or another dependency resolution, and it never daemonizes a disposable npm-cache path.

A complete source digest plus a relative path/type/mode/content-hash manifest is bound to the runtime marker and rechecked before reuse. Dependency or selected-plugin drift therefore prevents a stale managed closure from being treated as current.

The one-shot updater runner uses the same layout, locks and verification in a separate owner-private namespace, `~/.mono-agent/runtimes/update-runner/`. Agents, the console and recovery helpers launch only from `agent-app`; a closure in `update-runner` is never accepted as their runtime, and only the runner entry is accepted from it.

Each copied package has a relative self-link in its `node_modules` unless an
explicit same-name dependency occupies that slot. This preserves bare-name
imports from unnamed nested package scopes. Integrity manifests record these
links without following directory cycles; source capture excludes `node_modules`.

### Publication barrier and active SRT closure

The controller keeps the current healthy LaunchAgent loaded while a replacement
closure is materialized. Before that work starts it publishes an owner-only,
per-label barrier under `~/.mono-agent/locks/`. A KeepAlive worker checks the
barrier before its lifetime lease or config load, waits while the controller's
PID/incarnation is live, and recovers stale ownership after a crash or PID
reuse. The controller releases the barrier only after the stopped-window plist
commit and immediately before bootstrap; pre-switch failures release it so the
old definition can continue. Successful release and stale-owner recovery remove
their lock/quarantine artifacts; malformed owner state is retained and fails
closed for operator inspection rather than being purged automatically.

Each new worker also requires the plist's path-free finalized-runtime proof. It
checks the canonical private layout, marker and manifest fingerprints, exact CLI
bytes, the sibling lightweight maintenance-entry digest, and whole-second launch
boundary before starting the app. The verified
install root is then an app-owned read-only SRT root. No config entry is needed,
and the implicit grant does not include `~/.mono-agent/runtimes/agent-app/`, a
version/ABI parent, or a historical closure.

### Clean environment and one lifetime lease

The LaunchAgent enters Node through `/usr/bin/env -i` and restores only the reviewed operational allowlist. Ambient launchd variables such as `NODE_OPTIONS` cannot run before worker sanitization, while the durable dotenv and operational inputs used during readiness remain reproducible at restart.

Every worker must acquire one owner-only canonical per-config lifetime lease. Canonicalization covers HOME variants, symlink-parent and filename-case aliases, and PID reuse. An existing launchd worker therefore cannot be duplicated by a second managed start or a manual foreground start of the same config.

### macOS privacy identity for managed services

Managed launchd agents and the console use one signed app at
`~/.mono-agent/launchers/Mono Agent.app`. The app and executable are both named
`Mono Agent`, the name macOS uses in privacy prompts and background notices.
macOS can attribute ordinary Node descendants, including shells and MCP servers,
to the shared app. A descendant that launches a separate application can be
attributed to that application instead. Foreground runs and scheduled helpers
do not use the app.

**Every grant to `Mono Agent` applies to all managed agents and the console.**
The launcher accepts only the managed agent or console worker argument grammar,
a managed runtime CLI under the account's private runtime prefix, and reviewed
environment variables. The Node path must be absolute and end in `/node`,
but it is not restricted to the managed runtime prefix or a trusted Node binary. Unlike the old per-agent bundles, it is not bound to a
particular config: it accepts any canonical absolute config path, including any
config the owner's account can write. It is not a sandbox or a security boundary
against software already running as that user.

Explicit agent start, restart, or install and `mono-agent web restart` move old
jobs to the shared app. The controller verifies the shared identity before
stopping the old writer and restores the previous definition if the replacement
fails. An interrupt waits until the active lifecycle change and its cleanup
settle. If a controller is killed outright, the next lifecycle operation
checks the owner of abandoned rollback state before reclaiming it; unknown
ownership or a changed definition does not authorize restoring old approvals.
The controller removes an old per-service bundle only after successful replacement
and when no loaded account job can be found referencing it. Recovery,
supervised self-restart, and launchd KeepAlive preserve the published launch
form. If an old bundle was retained, try another explicit restart. To remove
it manually, first confirm no loaded job uses it, then remove only that service’s
old `~/.mono-agent/launchers/<label>/<Display Name>.app` and its now-empty
label directory. In System Settings → Privacy & Security, select the stale
per-service entry in each applicable pane and remove it where offered. Do not
remove the shared `Mono Agent.app` or its entries. Existing grants to Node or
per-agent apps do not transfer. Ordinary Node
and managed-runtime upgrades leave the shared bundle and its grants intact.

**Full Disk Access is manual.** Open System Settings → Privacy & Security →
Full Disk Access. Drag in the shared app or use **+**, then **Cmd+Shift+G** and
enter its bundle path. Enable it and retry; restart the affected service if
needed. Grant it only if you intend broad access for all managed agents and the
console. For Reminders, Calendars, Contacts, Automation, Files & Folders and
other prompt-based permissions, check the corresponding Privacy & Security pane
for `Mono Agent`. If there is no entry, macOS has not shown the prompt; report it
as a bug if access keeps failing. The shared app declares stable purpose
strings and the documented Hardened Runtime resource-access entitlements so
macOS can ask for consent. Neither the strings nor the entitlements grant
permission; library validation and loader protections remain enabled.

A verified shared worker can tell you where to grant access, both when you ask
and when a local tool reports `EPERM` or “Operation not permitted.” A permission
error can also come from the tool sandbox. The hint does not override sandbox
policy or enable an agent to grant itself access. The hint is not added to
background process completions or to stderr emitted by an MCP server after
it has connected.

Stop a migrated job with the new CLI before rolling back to a version that
cannot read the shared launch definition. The older CLI can create its own
per-service bundle; keep the shared app for any other jobs using it. To discard
the shared identity, first stop **all** jobs using it. Removing or re-signing
it can require granting permissions again for every managed service.

### Recovery controller and bounded launchd logs

The controller installs a separate one-shot LaunchAgent beside each managed
worker. It retains `RunAtLoad` for login recovery and uses a deterministic
hourly `StartCalendarInterval`: the unsigned big-endian first four bytes of
SHA-256 of the canonical main label, modulo 60. The accepted once-per-login
fleet start remains and every helper retains recovery coverage; recurring recovery
is staggered. Before any PID query, lock, attestation, or dynamic controller import,
the lightweight entry waits SHA-256(canonical main label)[0..3] unsigned-big-endian
modulo 120 seconds. This 0–119-second deterministic dispersion shapes heavy work
without an account-wide admission lock or stale-owner authority. Worker-requested
wakes inherit the same maximum 119-second delay. It has no `KeepAlive`, sends
its own output to `/dev/null`, and shares the worker's per-config lifecycle lock.
Its private arguments retain the original controller CLI path, agent cwd,
absolute config path, optional dotenv path, and the worker's non-secret durable
`PATH`. Its plist targets the attested `dist/launchd-maintenance-entry.js`, not
the eager public CLI graph. The helper itself still executes with the closed `/usr/bin:/bin` path;
the worker path is rehydrated only for validation, snapshotting, and the worker
definition. After dispersion, the helper proves that its current PID is the
exact process launchd owns. It then acquires the per-agent lifecycle
lock without waiting, before attestation or importing the controller; a same-agent
loser exits before expensive work. The winner verifies the entry against the
shared runtime marker/proof and dynamically imports the heavy controller graph
while retaining that per-agent lock.

Each pass reconstructs the same durable dotenv-plus-operational environment,
and captures a fresh keyed snapshot. It strictly parses
the main definition launchd currently owns, verifies that definition's private
path-free launch proof, and compares its package version and CLI digest with the
original controller CLI as inert bytes. This healthy fast path does not traverse
the immutable closure or run the full structural validator. Only proven drift or
inactivity invokes full validation and managed-runtime installation/verification,
still under the per-agent lock. After installation and read-only ownership/snapshot
rechecks, recovery takes the per-account shared-chain lock without waiting only
around shared-directory and stopped-writer mutation. Automatic contention exits
successfully without mutation; healthy log-only maintenance takes the same shared
lock separately. Mutable checkout code is never executed. When
that source path has disappeared, an inactive or snapshot-drifted worker can be
recovered from the helper's already-private closure, but the pass does not claim
an upgrade or downgrade a healthy newer worker.

A stale snapshot, inactive PID, malformed loaded definition, invalid runtime
proof, or available newer/different source closure triggers reconciliation. The
old healthy worker remains loaded while the replacement closure is installed.
Consumers sharing that closure wait up to five minutes on the existing
PID/incarnation-aware install lock, so a slow first installation coalesces rather
than causing the other consumers to fail after 30 seconds. Under the shared
mutation lock, recovery then stops only the main job, repairs the shared chain,
commits refreshed worker and helper plists, and bootstraps the main job. It releases
the shared lock before the normal 60-second readiness proof. The currently
running helper is preserved. A failed install, commit, bootstrap, or readiness
check leaves both definitions and the helper available for the next scheduled
retry; it does not create a `KeepAlive` crash loop. Explicit `mono-agent stop`
still unloads the helper first and removes both definitions only after PID-death
proof, so the controller cannot resurrect an intentionally stopped service.
Recurring exit-0 refusal, runtime/config/snapshot/source drift, and shared-only
repair have a worst-case 60-minute healing latency between logins. Explicit
start/restart remain synchronous.

Once ready, the managed worker checks the fixed log policy immediately and every
five minutes: the active stdout/stderr file and each of three retained generations
may hold at most 5 MiB. This overlap-guarded path only reads the bounded metadata
inventory. A healthy below-threshold result does not reconstruct the environment,
validate config, capture a snapshot, or start another Node process. A concrete
safe per-agent oversized or permission-repairable log may ask launchd to wake
the authenticated controller, but not until the five-minute startup floor.
Shared-directory repair and pending lifecycle, journal, or preparation artifacts
never trigger a worker wake. The process-local monotonic cooldown is 5, 10, 20,
40, then 60 minutes; unloaded/running helpers are skipped and backed off. A
pathological worker crash loop can still request about once per five minutes per
agent because each replacement process starts a fresh floor (11 requests per
five minutes for an 11-agent pathological simultaneous loop).

Every operation that can repair or mutate the shared log directory chain—helper
maintenance, start/restart recovery, and stop—takes one per-account synthetic
PID/incarnation-aware lock in `~/.mono-agent/locks/`, after the per-agent
lifecycle lock. Helper/monitor paths defer immediately. Interactive
start/restart/stop wait at most 18 seconds at 400 ms intervals and then fail
visibly with holder PID, main label, incarnation, and acquisition time.
Unauthenticated, foreign-owned, malformed, or uncreatable lock roots fail closed.

A controller log-maintenance pass first verifies the owner-private main plist and
read-only log inventory; only when maintenance is necessary does
it atomically publish a bounded, owner-only, per-agent `stopping` intent, unload
the main job, and prove every PID observed through launchd bootout dead. Only
then does it atomically promote that intent to `stopped`. A pre-proof crash with
no remaining launchd PID fails closed instead of treating unload as death proof.
It then validates every
directory as a current-user-owned real directory and every log file as a
current-user-owned, non-symlinked, single-link regular file, installs fsynced
owner-only bounded tails by identity-checked atomic rename,
publishes a per-agent fsynced journal before the first target rename, and
requires the exact main-plist identity and content fingerprint to remain
unchanged, changes the intent to `restoring` before bootstrap invalidates the
old stop proof, and clears it only after the replacement worker is live.
Deterministic stages and payload hashes make a partial commit retry the same
transaction exactly once; only a durable `stopped` intent authorizes recovered
rotation, and a missing lifecycle intent never authorizes resurrection.

Start/restart unload the scheduler before the worker and run the same maintenance
inside the stopped window before loading scheduler then worker. Stop unloads the
scheduler first and removes both definitions only after both jobs and observed
PIDs are gone. An unsafe path, stop failure, write/fsync/rename failure, or plist
race returns an error; after the worker has stopped, failure leaves it stopped
instead of claiming success or entering a restart loop. `validate` and `doctor`
only read path metadata and report exact sizes for safely inspected files;
unsafe or unreadable byte inventory is unavailable. They never repair
permissions or rotate.
The monitor writes only an owner-private, bounded informational snapshot for
doctor (last inspection, cumulative wake count, last outcome, cooldown
deadline); monotonic in-process state remains the cooldown authority. Existing
loaded helpers keep their old schedule until each agent is explicitly restarted:
`launchctl print` is authoritative, and no fleet restart is implied by upgrade.

The managed web console uses a parallel, deliberately isolated controller:
`com.mono-agent-web-maintenance`. Its one-shot plist has `RunAtLoad`, a stable
hourly minute, deterministic 0–119-second pre-import dispersion, no `KeepAlive`,
`/dev/null` output, and only the fixed marker plus system `PATH`. It runs from
the same attested managed-runtime closure as the web worker. Before importing
the heavy controller it proves its exact launchd PID and cached private argv;
the controller then verifies the on-disk helper and the main web plist's
composite `dev:ino:size:sha256` identity again after taking the web lifecycle
lock. The main plist is always written first and the helper is regenerated from
that fresh identity after every publication or restoration write. A partial or
stale pair is never bootstrapped.

Web log mutation uses only the web lifecycle lock under
`~/.mono-agent/web/locks/`. The web directory is outside the shared configured-
agent log chain, so the helper never acquires or writes ownership into the
agents' shared log lock. The worker is wake-only; only the helper may rotate.
The same durable `stopping` → `stopped` → `restoring` proof guards the fixed
5 MiB active-plus-three-generations policy. Exact pre-helper
`web.{out,err}.log.{rollover,retiring}-<uuid>` leftovers are removed only after
stopped-writer proof and only when they remain current-user-owned, regular, and
single-link; unsafe or merely similar files are preserved and reported.

Start and restart stop helper before worker, perform any proven stopped-window
maintenance, publish the paired definitions, then bootstrap helper before
worker. Stop proves both PIDs dead before removing both plists. Reset takes the
same lifecycle lock and requires both jobs stopped and both definitions absent.
The helper never resurrects a console without durable restoration authority.
Because an authorized rotation restarts the web service, in-flight turns and
SSE streams can be interrupted; this availability cost is why safe oversize
logs waiting for the next hourly pass are reported as `due` rather than rotated
more eagerly. Missing or stale authority, unsafe inventory, refused legacy
files, and abandoned recovery remain durable nonzero `web status` problems.
Proven stopped/restoring recovery uses `mono-agent web restart`. An unproven
`stopping` intent or a fingerprint tied to an older main plist cannot safely be
promoted by restart; status instead directs `mono-agent web stop` followed by
`mono-agent web start`, and stop clears the stale intent only after both jobs
are proven down.

### Frozen inputs and startup proof

Before app or channel loading, managed startup freezes the attested config, Identity, optional Soul, and external MCP authority file into private read-only runtime inputs. Trace and status records still identify the canonical operator-facing config path.

Managed readiness waits up to 60 seconds for the worker's durable `metadata.lifecycle.startupCompleted: true` proof. The worker publishes it only after channels, memory rituals, and the final memory-health lifecycle refresh complete. Later trace publications retain the proof while `metadata.reason` records their latest diagnostic reason. Readiness also requires the trace PID to be alive and launchd-owned; the committed config, `.env`, Identity, Soul, MCP authority, and operational-environment fingerprints to agree; and configured channels and current memory health not to have failed.

`mono-agent status` applies the same process-ownership direction: a cached trace
is running only when its PID is alive and equals launchd's current PID. Otherwise
the command removes the stale PID and transport facts, reports stopped health,
and rewrites cached `running` channels to `stopped: instance is not running`.
JSON status returns `ok: false` and exit 1 for that inactive state.

After those checks, guided init prints **Agent ready** plus the browser-first handoff (`status`, `mono-agent web run --loopback`, `http://127.0.0.1:5050`, and the `validate`/`restart` pair for later edits). A readiness deadline preserves the committed files, then uses the same ownership-proven stop path to unload the worker and scheduled-maintenance jobs and remove both definitions. If launchd or PID checks cannot prove the stop, the command fails explicitly that a process may still be running and prints exact `start`, `status`, and `logs --follow` recovery commands.

### Keyed background snapshot commitments

Exact background file bytes are committed with a per-config 256-bit HMAC key stored under owner-only `~/.mono-agent/background-snapshot-keys/`. The controller creates the key and managed workers load it. Process arguments and trace metadata contain neither the plaintext files nor an offline-testable unkeyed credential digest.

## Moving an npm install to the managed clone

`mono-agent update` on an npm installation whose update channel is nightly
moves that host's owned running services to the *managed clone*, a private
source checkout at `~/.mono-agent/updates/source/repo`. What changes in the
trust model:

- **Trust and pins.** The move uses exactly one endpoint: the built-in HTTPS
  upstream, or the first `trustedUpstreams` entry of the owner-private
  policy, never a fallback. Status and admission only `ls-remote` trusted
  `main` and the installed release's tag, outside any repository and only
  after proving no git configuration rewrites the URL; the updater fetches them into one
  object store and must find exactly the pinned objects, proves the
  installed release is that tag on trusted `main` and refuses a lower
  target version. The browser never chooses a channel, path or upstream.
- **Private reservation.** The updater, never a request, creates
  `~/.mono-agent/updates/source` and `source/repo` exclusively (owner only)
  and clones in place. Each directory's inode is journaled. If a move fails
  or is reconciled as abandoned before stopping any service, the updater
  re-proves its partial checkout, moves it to `updates/discarded/<operation>/repo`,
  and removes the now-empty `source` without recursion. After a handled
  failure, the updater keeps the newest discard and prunes only older
  checkouts whose private records and directory identities still match. If `source` contains only private
  `discarded-op-*` directories from the older layout, a confirmed move
  relocates them together under `updates/discarded/` without deleting them.
  Unrecorded, replaced, unreadable or mixed contents stay in place for inspection.
- **Runner versus candidate.** The updater that performs the move is the
  npm installation's own packaged runner, launched from a verified closure
  exactly as an in-place update's runner is; the fetched checkout is only
  the candidate. The candidate is installed with `pnpm install
  --frozen-lockfile` and built with `pnpm run build` from trusted `main`, as
  the owner: unlike the guided-setup path above, this runs the target's
  install and build scripts. Its build is attested and must report exactly
  the pinned commit before anything stops, and the closure staged for the
  moved services must declare the managed clone's controls
  (`managed-clone-guard-1`) in its authenticated entry. Every moved service
  is then started on the updater's Node. Every resume relaunches the same
  verified runner closure the first attempt used, so removing or upgrading
  the npm installation mid-move changes neither.
- **Build tool.** The same pnpm rules apply to the move and to in-place
  updates. A host pnpm counts only at three fixed paths (next to the
  updater's real Node, `/opt/homebrew/bin`, `/usr/local/bin`) and only with
  the pinned major version, at or above the pinned version. Corepack and
  version-manager shims there are recognized without being run and ignored,
  because running one can download a pnpm by itself. Recognition is a fixed
  list: a real path through a `corepack`, `.volta`, `.asdf`, `.proto` or
  `shims` directory; a file named `corepack`, `volta`, `volta-shim`, `asdf`,
  `mise`, `rtx` or `proto`; or a `#!` script whose interpreter line, or (for
  a non-Node script) first 4 KiB, names one of those managers. A custom
  wrapper outside that list is probed like any pnpm (run once with
  `--version`). The check errs toward rejection, which only means the
  updater uses its own copy instead. Only an exact release pin (`pnpm@X.Y.Z`) is accepted; a prerelease,
  range or tag is refused before anything stops. The build's environment
  never inherits the owner's `PATH`. Otherwise the updater
  provisions exactly the pin: `npm pack` through the npm beside its Node,
  with the owner's `HOME` and npm configuration (so a configured registry or
  proxy is used), lifecycle scripts disabled, a time limit, and staging under
  `~/.mono-agent/updates/tools/`, never in the checkout. The tarball must
  match the `sha512` in the target commit's `packageManager` field, not
  registry metadata, before anything is unpacked. That hash is the trust
  anchor: a configured mirror may redirect or serve the tarball from another
  origin, and a tarball from anywhere is accepted only if its bytes match the
  pin; the updater itself never retries another registry. Absolute or `..` paths,
  links, devices, duplicate names and anything other than `pnpm` at the
  pinned version with a known entrypoint refuse the whole package. The
  verified tree is published atomically as
  `tools/pnpm-<version>-<sha512>/` and compared with its kept tarball before
  every reuse: each file is opened without following links and without
  blocking (a FIFO or device there is refused, not waited on) and must be an
  owner-only regular file with one link and exactly the tarball's size
  before its bytes are compared. npm's output and debug logs are not kept. The build's `PATH`
  starts with a private directory holding only a `pnpm` launcher for the
  selected tool, named in `MONO_AGENT_PNPM_LAUNCHER`. pnpm prepends its own
  directories before the root build script runs, so that script moves the
  launcher directory back to the front of every build child's `PATH`, ahead
  of Node's directory and anything else holding a `pnpm`: the recursive
  build and every package script's `pnpm` (including the web console's
  `pnpm --dir webapp ...`) run the selected tool. Two kinds of target are
  not a supported path, and the updater neither detects nor refuses them
  at admission: a target whose own `scripts/build-with-provenance.mjs`
  predates this or reverts the launcher handling, and a target whose
  dependencies expose their own `pnpm` binary in a package-local
  `node_modules/.bin` (pnpm puts that directory ahead of the launcher for
  that package's scripts). Update targets are always newer releases of
  this repository, which carry the launcher handling and no such
  dependency. Status and
  admission only report what will happen; the CLI and console never
  download. Under the internal fixture account home, nothing is downloaded:
  only a fixture-local tarball, through the same verifier.
- **Scoped ownership.** Only services the npm installation owns and that
  are running at admission move; ownership is re-proved under each
  service's lifecycle lock, and either recorded controller (npm, or the
  clone for a service an earlier attempt moved) is accepted only for those
  services. Services another install controls are never touched. Until the
  move ends, any CLI but the clone's (including npm's `mono-agent`) is
  refused on a member the move already moved or is moving, under that
  member's lifecycle lock, so it cannot be taken back before the commit.
  The clone's own `stop` of such a member is refused too until the commit,
  because nothing retains it for the clone before then. A guard that finds
  no unfinished move reads the policy again, since the commit binds the
  policy before the move's journal ends.
- **Stop evidence.** Under each member's lifecycle lock, immediately
  before its first launchd change (after staging), the move journals a
  digest of the definitions it stops. It also journals the replacement
  definitions it publishes, before writing them. For the console, the
  definitions are the exact bytes of its service record and both plists.
  A retry compares them under the member's lifecycle lock and starts a
  member that was left stopped only from exactly one of those two. A
  refused bootstrap keeps the replacement, so the retry starts it. Anything
  else (an interrupted write) is left untouched and is named as
  `needs-repair` in status, progress and the CLI. The move stays
  interrupted and never commits around that member; there is no
  automatic rollback.
- **Recovery.** A failure before any stop sets the partial clone aside and
  keeps the policy; the owner removes `~/.mono-agent/updates/source` before
  the next move. After a stop, the move stays interrupted until the owner
  resumes it (same target and services); nothing else may start, and the
  policy cannot change, meanwhile. The policy is bound to the clone only
  after every member moved, under the policy lock; an interrupted commit is
  finished by the next reconciliation. The npm installation, `PATH` and npm's
  global packages are never changed.

## Related references

| Topic | Canonical page |
| --- | --- |
| Install choices and source builds | [Install & Prerequisites](/getting-started/install/) |
| Complete first-agent workflow | [Tutorial: your first agent](/getting-started/tutorial/) and the [setup reference](/getting-started/quickstart/) |
| Dotenv precedence and secret fields | [Environment Variables](/config/env-vars/) |
| Agent-folder ownership and generated paths | [Folder Layout](/config/folder-layout/) |
| Exact command, readiness, and recovery behavior | [CLI Reference](/observability/cli-reference/) |
| Feature-level coverage contracts | [Feature Registry](/reference/feature-registry/) |

---
title: "Linux background services"
description: "Use systemd user services to run agents and the web console on Linux, with explicit unmanaged-runtime provenance."
---

On Linux with a running systemd user manager, the regular lifecycle commands
install user services. No root access is needed to install the units:

```bash
mono-agent start
mono-agent status --json
mono-agent logs --follow --lines 100
mono-agent restart
mono-agent stop
```

Each canonical config path gets a distinct `mono-agent-<hash>.service` in
`$XDG_CONFIG_HOME/systemd/user`, or `~/.config/systemd/user` by default.
`--config` and `--env-file` select the same inputs as foreground mode. The unit
pins the current Node executable, CLI file, working directory, and dotenv path.
Keep that installation available after reboot. Moving or deleting the CLI or
Node installation breaks the service until it is reinstalled with `restart`.

The service directories must belong to the current user and must not be
group/world-writable or symlinks. Unsafe existing paths are reported without
replacing their contents.

The worker runs with a selected operational environment and reads provider
credentials and config overrides from its dotenv file. Export-only secrets and
config overrides are not persisted. The systemd manager's ambient environment
is cleared before starting the CLI. Unit files contain no provider credentials.

`start` waits for a running PID and its matching completed-startup trace. A
healthy active service is left running; changed inputs require `restart`.
Failed starts remove their unit; failed restarts attempt to restore the prior
definition and running state. Failures are reported rather than claimed ready.
`status` reports the supervisor state, PID, start time, boot enablement, and
agent readiness. Its JSON output retains the cross-platform
`{ ok, instance, others }` envelope and adds the systemd backend fields; Linux
does not enumerate other configs. `logs` uses journald, whose retention policy controls disk use.
`stop` disables and removes only a recognized Mono unit, preserving agent data.
Owned marker metadata remains recognizable across unit-template updates, so
`restart` can republish an older unit and `stop` can remove it safely. Concurrent
lifecycle mutations are serialized per unit.

Enable linger to start user services at boot and keep them running after logout:

```bash
loginctl enable-linger
loginctl show-user "$USER" --property=Linger
```

Depending on host policy, enabling linger may require an administrator. Mono
prints a hint when linger cannot be confirmed; it does not change login policy.
A machine without systemd or a usable user bus can still use
`mono-agent start --foreground` and `mono-agent web run`. Bare
`mono-agent web` and `mono-agent web status` fall back to the foreground-state
view when the user manager is unavailable.

Linux currently has no scheduled maintenance helper equivalent to macOS's
hourly launchd controller or busy-aware log rotation. Explicit systemd
start/restart/stop and supervised restart behavior remain synchronous.

## Web console

```bash
mono-agent web start --loopback --theme plum
mono-agent web status
mono-agent web logs --follow
mono-agent web restart
mono-agent web stop
```

The console uses `mono-agent-web.service`. Restart preserves its host, port,
theme, and allowed-host setting unless explicitly overridden. Bare
`mono-agent web` is read-only. The unit uses the existing web state store;
stopping the service does not delete conversations. Stop it before using
`mono-agent web reset --all --yes`.

Linux HTTPS routes are externally managed in this first lifecycle backend.
For Tailscale Serve, start with loopback binding and set
`MONO_AGENT_WEB_ALLOWED_HOSTS` to the full Tailscale DNS hostname when installing
the web service. Then configure Serve to proxy to `http://127.0.0.1:5050`.
Mono preserves external routes during start, restart, stop, and reset; use
`tailscale serve status` to inspect them. The console has no application login:
keep access restricted to trusted devices. See [Web console](./web-console.md).

## Updates

`mono-agent update status` and the console's **Settings → Console → Updates**
view work on Linux: they check the channel target and list the Mono systemd
user units with their ownership and running build. A unit counts as owned by
an install only when every piece of evidence agrees: the unit file is safe and
carries Mono's ownership record, its `ExecStart=` line is exactly what the
lifecycle renders from that record, and the loaded unit is that same file,
needs no `daemon-reload`, and runs exactly that command with that install's
CLI. Drop-in overrides also make ownership unknown, except for the vendor
`service.d` defaults applied to all user services. A unit edited by hand
(for example its CLI path rewritten after a checkout moved)
is listed as unknown ownership until `mono-agent restart` in its folder (or
`mono-agent web restart` for the console) republishes it. Running builds come
from the agent's live trace bound to the unit's main PID. The read-only roster
runs only `systemctl --user show` and `list-units`.

The console shows the Updates view only when it runs as
`mono-agent-web.service` (verified by its cgroup, its unit's main PID, and the
Node and CLI that unit records). A foreground `mono-agent web run` answers
that updates are unavailable. The verified console checks for updates in the
background by default (about every six hours); set `"autoCheck": false` in
`~/.mono-agent/updates/policy.json` to turn those checks off.

Applying an update (`mono-agent update`, **Update** or **Update all**) is not
supported on Linux yet, and refuses before anything changes. These units run
straight from the install's build output, so an in-place build would change
code under running workers, and the background updater cannot yet run,
journal and verify its restarts through systemd. Update by hand instead:

```bash
cd /path/to/mono-agent && git pull --ff-only && pnpm install --frozen-lockfile && pnpm run build
cd /path/to/agent && mono-agent restart   # for each agent
mono-agent web restart
```

## Scope and migration

The runtime is reported as **dev (unmanaged)**. Systemd supervision does not
provide the copied-runtime integrity proofs or managed configuration authority
of the macOS backend. Fleet verification must not treat these as managed
LaunchAgents. Linux `restart --clear-sessions`, automatic guided-init startup,
remain outside this first operator-commands PR.
After guided initialization, use `mono-agent start`, then open the browser console with `mono-agent web run --loopback`.

Existing hand-written services are not adopted or stopped automatically. Stop
and disable the exact old service before installing a Mono-owned replacement;
the foreground singleton lease also prevents duplicate agents. Do not delete
the agent folder or the web state directory during migration. Keep your old
unit available until the new service is proven ready.

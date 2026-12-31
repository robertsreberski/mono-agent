---
title: "Setup reference"
description: "Reference for creating, validating, and starting a mono-agent: every guided init branch, platform start path, validate status, init flag, and generated file."
sidebar:
  order: 5
---

This is the reference for creating and starting an agent: the guided `mono-agent init` wizard and the readiness checks it performs, the start path for each platform, `validate` statuses, init flags, and the files a scaffold writes. A real model reply still requires provider credentials or a configured local provider.

:::tip[New to mono-agent?]
Follow [Tutorial: your first agent](/getting-started/tutorial/) for a guided five-step walkthrough with screenshots, then come back here for details. [Set up with a coding agent](/getting-started/coding-agent-setup/) covers letting Claude Code or Codex do the setup.
:::

Before scaffolding, `mono-agent preflight` checks this host from an empty folder
without config or credentials. Optional capabilities are not required; use
[installation diagnostics](/getting-started/install/#verify-the-install) for
native-load repair advice. `doctor` remains the config-aware `validate` alias.

## The shortest working path

If Node.js and a model provider are already ready, start here:

```bash
npm i -g create-mono-agent
mkdir my-agent && cd my-agent
mono-agent init                    # guided setup: signs in and proves each selected route
mono-agent status                  # macOS guided setup already started the agent
mono-agent web run --loopback      # foreground browser console; keep this terminal open
```

Open `http://127.0.0.1:5050`, pick the agent, and send a message. Guided setup is authentic and not instant: it signs you in to the provider you choose and makes one real model request for every selected route to prove the route answers, which can take several minutes and counts as usage on your account. The [platform table](#how-the-agent-runs-on-your-platform) below says what to run instead of `status` on Linux and on hosts without a service manager; [Setup details](#setup-details-guided-init-flags-and-files) has the deadlines, flags, and generated files.

### Enable optional features later

Open **Settings → Agent → Advanced → Capabilities** in the [web console](/observability/web-console/#discover-optional-capabilities), or search the command palette for “capabilities”.
Supporting agents offer a preview and confirmed Save for Memory Lite, controls
for valid existing cron jobs, and subagent delegation, plus write-only credential
fields and one-level Undo. Older agents, including published 0.26.0, show manual
guidance instead. Lite never migrates existing data; cron Enable never enables
schedules or jobs. Save is pending until a fresh start. Managed agents offer the
existing confirmed Restart flow; foreground/embedded agents require
owner-controlled stop/start. Tools and webhook setup remain manual. There is no
terminal Enable command. [Tutorial step 5](/getting-started/tutorial/#5-turn-on-one-feature-from-the-capabilities-page)
walks one Enable end to end, and the [feature tour](/getting-started/feature-tour/)
marks which features the console can turn on.

### How the agent runs on your platform

| Situation | The agent | The console |
| --- | --- | --- |
| macOS, guided `init` | Already started as a background service; `mono-agent status` confirms it | `mono-agent web run --loopback`, in its own terminal |
| Linux, guided `init` | `init` proves the routes, then asks you to start it: `mono-agent start` with a usable systemd **user** manager, otherwise `mono-agent start --foreground` | the same console command |
| Any other host, or no usable service manager | `mono-agent start --foreground` in terminal 1 | `mono-agent web run --loopback` in terminal 2 |
| Any flag, `--yes`, or non-TTY | `init` wrote the scaffold only: run `mono-agent validate`, then `mono-agent start` (or `--foreground`) | the same console command |

Bare `init` on a TTY is the only init mode that proves readiness. With flags or without a TTY it writes the scaffold only — no readiness proof and no started process — unless you pass `--auth`, which adds provider setup to that automated path. Linux is **not** a scaffold-only case: guided `init` runs the same route and configuration checks as macOS, then stops with a **Manual start required** handoff instead of installing the systemd user service for you.

## 1. Scaffold the folder (`cli`)

Run bare `init` inside an empty folder on a TTY:

```bash
mkdir my-agent
cd my-agent
mono-agent init
```

The wizard starts from a [preset](/reference/presets/) or custom answers, asks what the agent should be called, and labels the next answer as the exact Role text for `IDENTITY.md` → `## Role`. Creation review repeats both the destination and the exact text. If `IDENTITY.md` already exists, the wizard says it will remain unchanged and that the entered Role will not be written. It then asks for the primary and fallback routes, whether to add optional capabilities now — **channels, memory, and observability, default No for the custom journey; seeded presets open that gate at Yes** — and finally the tool/access consent and the managed-sandbox choice before the concrete creation review and the readiness proof. The full walkthrough, the automated flag set, and the files it writes are in [Setup details](#setup-details-guided-init-flags-and-files).

## 2. Validate (`cli`)

Check the config section by section before starting:

```bash
mono-agent validate
```

`validate` (`app.cli-validate`) prints a per-section report — core, runtime, provenance and routes, provider credentials, context, memory, tools, sandbox, observability, runs health, the managed-service `Launchd logs` section (macOS), secret placement, and every channel — each tagged with a status. That logs section reports active, retained, and total bytes for every safely inspected stream, reports unsafe or unreadable inventory as unavailable, and never rotates or changes permissions:

| Status | Meaning | Action |
| --- | --- | --- |
| `[ok]` | Section is healthy. | None. |
| `[waiting]` | Enabled but missing a credential, process, or live dependency. | Resolve it before calling the selected capability ready. |
| `[disabled]` | Capability is off (not enabled in config). | None. |
| `[error]` | A real misconfiguration. | Fix before starting. |

Fix every `[error]` section. Standalone `validate` keeps `waiting` non-fatal for operators intentionally starting partial configurations, so exit `0` means structurally valid, not that every selected capability is live. The guided wizard's **Agent ready** gate is stricter: no selected expectation may be waiting, and every selected runtime route must have succeeded in its exact live check. Read-only credential detection (the Pi auth store and declared `apiKeyEnv` variables) is not a model-turn claim. Hidden memory and static-trigger dependencies are also validated.

Point validate at a non-default config or env file with `mono-agent validate --config ./other.config.json --env-file ./.env`. To check a downstream agent folder from elsewhere, use `mono-agent validate --consumer ../local-agent-alpha`; the consumer `.env` loads by default and relative `--config` / `--env-file` paths resolve inside that folder.

## 3. Start the agent (`cli`)

```bash
mono-agent start
```

Guided macOS init has already started this service before configuration mode. Run `mono-agent status` to inspect it; use `mono-agent start` when continuing from a scaffold, from Linux guided setup, or from a manually recovered setup. This boots the runtime and every enabled channel. The browser console does not need a channel: it discovers the running agent through the operator endpoint. If you enabled the webhook channel (`--with webhook`, the `starter` preset, or `webhook.enabled: true`), it listens on loopback (`127.0.0.1`) and, because its default `port` is `0`, picks a free port; `start` then prints the resolved webhook **invoke URL** — copy it if you want the scriptable smoke test below.

`mono-agent start` installs a service: macOS `launchd`, or a Linux systemd **user** service. Where no usable service manager exists — and on any other platform — run the blocking foreground process in its own terminal instead:

```bash
mono-agent start --foreground
```

Keep that terminal open: closing it stops the agent. The console goes in a second terminal, because it is a separate process.

## 4. Open the browser console (`cli`)

Run the console in the foreground, bound to this computer, and open the URL it prints:

```bash
mono-agent web run --loopback
```

Open `http://127.0.0.1:5050` (unless `--port` changed it), select the running agent, and start typing. The console auto-discovers agents that are running on this machine, keeps conversations and in-flight turns in its own service, and keeps a separate transcript per conversation, so refreshing the page does not abort a turn. Leave this terminal open while you use the console; if the agent is in the foreground too, that is terminal 1 and this is terminal 2.

`web run` is the local-first mode: it binds `127.0.0.1` and never configures or removes a Tailscale Serve route. The managed alternative is `mono-agent web start`, which keeps the console running in the background with the same fresh loopback bind. On macOS, managed startup re-verifies an existing mono-agent-owned Serve HTTPS route and publishes a new one only with `--share-tailnet`, so neither the bind nor the absence of an owned route proves local-only access — other proxies and routes are not inspected — and the console still has **no application login**, so anyone who can reach it can operate every discovered agent. Bare `mono-agent web` prints the effective URLs and lifecycle state without changing anything; read the [web console guide](/observability/web-console/) for the security boundary, attachments, notifications, and service lifecycle, or [Install](/getting-started/install/#run-the-browser-console) for both startup modes.

## 5. Optional: drive it from a script or the terminal

The webhook channel is **opt-in**: the browser-first default scaffold enables no channel. Add it with `mono-agent init --with webhook` (or the `starter` preset, whose whole purpose is the webhook smoke agent), or set `"webhook": { "enabled": true }` in the config. It needs no credentials of its own and is the fastest way to drive the agent from a shell or script. The default endpoint path is `/webhook/invoke` and the default mode is `sync`, so the HTTP response carries the agent's reply directly:

```bash
PORT=3000 # Replace 3000 with the port printed by `mono-agent start`.
curl -s "http://127.0.0.1:${PORT}/webhook/invoke" \
  -H 'content-type: application/json' \
  -d '{"text": "Say hello and tell me what you are."}'
```

Replace `3000` with the port from the `start` output. A response means the runtime, model, identity, and webhook channel are all wired correctly. Without valid provider credentials or a reachable local provider, the webhook request should fail honestly rather than returning a fake model reply. The webhook channel binds to loopback by default; to accept non-loopback requests you must set both `webhook.allowNonLoopback: true` and `MONO_AGENT_WEBHOOK_API_KEY`, and callers send the key as a bearer. For async invocation, status polling, multiple named endpoints, and per-endpoint prompts, see [Webhook](/channels/webhook/).

Need terminal diagnostics? `mono-agent runs list` and `mono-agent runs show <run-id>` inspect bounded, redacted local run evidence without contacting a provider; `mono-agent config` prints the resolved configuration.

:::note
How long this takes depends on provider authentication, network latency, model availability, and whether the CLI has to be installed or built first. Guided setup waits on real sign-in and route probes; the scaffold-only path is local, and `validate` is local config plus bounded live checks for the capabilities you enabled. There is no fixed promise for time-to-first-reply.
:::

## Make it yours

Now that the first reply works, change the agent in the same folder:

1. Edit `mono-agent.config.json` — model routes and fallbacks, context, channels, tools, memory, sandbox, observability. Start from the [Annotated config blueprint](/config/blueprint/).
2. Edit `IDENTITY.md` — the Role, boundaries, and knowledge sections the agent reads each turn. See [Identity & soul](/context/identity-and-soul/).
3. Apply the change and confirm it took effect. The commands depend on how the agent runs: `restart`, `status`, `stop`, and `logs` target the managed background instance, not a foreground process.

For a background service (macOS `launchd` or Linux systemd user service):

```bash
mono-agent validate
mono-agent restart
mono-agent status
```

For a foreground agent, stop it with Ctrl-C in the terminal that owns it, then start it again:

```bash
mono-agent validate
mono-agent start --foreground
```

Watch the new start output for errors. There is no foreground variant of `restart`, and `mono-agent status` does not track a foreground process. `validate` checks the edited configuration; the restart — or the new foreground start — is what actually loads it, and the agent keeps serving the previous config until then, so fix every `[error]` section first. The console is a separate process: leave its terminal open, and it reconnects to the agent once the agent is running again.

Do not put secrets in JSON or identity files: channel and provider credentials belong in an owner-only `.env` or the provider's auth store. `mono-agent auth login` writes that store, and your own manual edits can too — guided setup is one writer, not the only one. For the full config surface, see [Configuration](/config/) and the [CLI reference](/observability/cli-reference/).

## Setup details: guided init, flags, and files

Bare `mono-agent init` on a TTY is the readiness-proven path. It searches every bundled model for the Pi providers — Anthropic, GitHub Copilot, Google AI Studio (Gemini API key), OpenAI (API key or ChatGPT sign-in), OpenAI Codex, and OpenCode-Go — plus discovered local models. Other hand-authored refs remain runtime-compatible but are outside guided cloud-provider setup. The provider-declared Codex default leads when discovery succeeds; curated `openai-codex:gpt-5.6-terra` is the offline fallback. The offline entry does not guess effort support and therefore offers only **Provider default** until live `model/list` metadata is available. The wizard keeps catalog availability, credential detection, and live verification separate. Type to search the primary and fallback catalogs; add as many fallbacks as you need and choose each route's supported effort or **Provider default**. Escape moves back one logical step, and Ctrl-C asks before exiting.

Credentials come from the app-owned Pi OAuth flow: `mono-agent auth login openai-codex` prints an auth URL to open in a browser, waits for the localhost callback, and a remote/headless machine can paste the returned redirect URL or authorization code into the live prompt instead. GPT-6 Astra is available as `openai-codex:gpt-6-astra`; `openai:gpt-6-astra` is the guided OpenAI route with either ChatGPT sign-in (`mono-agent auth login openai --auth-method oauth`) or an OpenAI API key (`--auth-method api-key`). GPT-5.6 Sol remains available as `openai-codex:gpt-5.6-sol`. See [Environment Variables](/config/env-vars/) for other providers, and [Local providers](/runtime/local-providers/) to run entirely on Ollama or LM Studio.

Journal and BuJo add a dedicated local-embeddings step. Choose Ollama or LM Studio,
confirm its service root, select a model from provider-native typed discovery, and let the
wizard prove and record the actual vector dimension. Ollama discovery checks `/api/show`
for the `embedding` capability; LM Studio accepts only `/api/v1/models` entries whose type
is `embedding`. If discovery is unavailable you may enter the model and a positive dimension
manually, but guided readiness still requires a real `/api/embed` or `/v1/embeddings` probe.
The selected provider never falls back to the other one. LM Studio is keyless by default;
when its server uses authentication, name the populated owner-only `.env` variable through
`apiKeyEnv` rather than putting a token in config.

**Allow all tools** is the default and includes shell, file, web, and enabled channel-send tools. A mixed chain requires explicit per-route acceptance after the wizard displays the concrete route matrix. Pi keeps mono-agent tools and optional managed SRT; provider-owned routes use their documented native contract. Unsupported capabilities are never silently dropped.

### Optional background work

Leave **Background work** empty for the default first run, or choose what the agent can do:

| Choice | What it enables | Scaffold flag |
| --- | --- | --- |
| Background process jobs | `Bash` and `Exec` can run commands without waiting for them to finish. | `--background-jobs` |
| Subagents | `Agent` can delegate one-off tasks. It waits for the result, and the child cannot be resumed. | `--subagents` |
| Background / persistent subagents | `Agent` can start a child and continue without waiting; `AgentManage` can revisit the child in the same conversation. This also enables ProcessJobs, so any allowed `Bash` or `Exec` can run in the background. | `--background-subagents` |

Background jobs require Pi-native model routes (including fallbacks) on a supported POSIX host. Init adds the necessary tools and checks native SRT by default to keep job state out of the model's reach. On macOS, it installs the pinned managed copy if needed. On other supported hosts, install SRT and its platform prerequisites yourself and put `srt` on `PATH` before init. For a trusted host without SRT, choose the unsafe option in the wizard and confirm the warning, or add `--unsafe-background-without-srt` alongside a background flag. This turns the sandbox off, even over a sandbox preset. Commands run directly on the host; the model can access ProcessJobs state and the operator secret. There is no automatic unsafe fallback if SRT fails. See [Background process jobs](/tools/background-process-jobs/) for where jobs and wake-ups are available.

### Readiness and starting the agent

After the explicit **Creation review**, the wizard makes one disposable no-tool call for every selected route, sequentially, with timeouts of 90s for each cloud route and 240s for each local route. A detected Pi auth-store entry or declared `apiKeyEnv` credential skips redundant authentication, but it is not called verified until the exact route succeeds. Escape or Ctrl-C interrupts safely. Recovery can resume routes already verified under the same non-secret plan fingerprint, restart all checks, edit choices, or cancel without writing. Choosing authentication repair clears all prior route proofs before the checks rerun. Provider failure, timeout, empty output, or any tool action fails that route. On macOS, **Agent ready** additionally requires the committed config and every selected credential, channel, sandbox, memory, and observability expectation to be ready. The managed background process must then prove its live identity, exact committed snapshot, durable environment, and reachable operator endpoint before the wizard prints its handoff. See [Setup security and managed runtime](/reference/setup-security/) for the closure-integrity, single-instance, frozen-input, and snapshot-commitment contracts behind that proof.

On Linux the wizard completes the same route and configuration checks, then stops with a **Manual start required** handoff instead of installing the systemd user service for you. That handoff starts the agent in one terminal (`mono-agent start`, which needs a usable systemd **user** manager, or `mono-agent start --foreground` without one) and prints `mono-agent web run --loopback` for the browser console in a second terminal.

Passing any flag or running without a TTY skips the wizard and writes a scaffold only. It never runs the model readiness proof, starts the agent, or labels the result ready. If you request protected background work, init runs the SRT enforcement check before writing (except with `--dry-run`). The background work flags can be combined with any preset.

Optional flags:

| Flag | Purpose |
| --- | --- |
| `--name <display-name>` | Public agent name. Display metadata only; never used for paths/service/session ids. |
| `--model <ref>` | Primary runtime model. Format: `<provider>:<model>` (e.g. `openai-codex:gpt-5.6-terra`, `anthropic:claude-sonnet-4-6`, `ollama:gemma4:31b`). Defaults to `openai-codex:gpt-5.6-terra`. |
| `--fallback <ref>` | Repeatable canonical fallback route. Follow immediately with `--fallback-effort <provider-default\|level>` when needed. |
| `--auth` | Opt in to provider setup before writing: the app-owned Pi OAuth flows and local-provider preflight. Detected credentials are reused |
| `--memory lite\|journal\|bujo` | Adds a `memory` section with the chosen tier. Omit it and no memory is configured. See [Capture and Recall](/memory/capture-and-recall/). |
| `--with <channel>` | Adds a channel the browser-first default does not enable, comma-separated: `telegram`, `slack`, `webhook`, `openaiApi`, `cron`. Use `--with webhook` for the zero-credential scriptable smoke channel. |

A fuller example:

```bash
mono-agent init \
  --name "Research Companion" \
  --model openai-codex:gpt-5.6-terra \
  --fallback anthropic:claude-sonnet-5 --fallback-effort xhigh \
  --fallback ollama:gemma4:31b --fallback-effort provider-default \
  --memory bujo
```

### What `init` scaffolds

`init` is non-destructive for scaffold/config files (`app.cli-init`): existing config, identity, and capability files are reported as unchanged. Guided secret setup is the explicit exception and may securely harden/update `.env` plus `.gitignore`. In a clean folder it creates:

- **`mono-agent.config.json`** — the single config file that declares the whole agent. It enables no channel by default: the browser console discovers a running agent through the operator endpoint, and channels are added explicitly (`--with webhook`, a preset, or an edited config). It also wires `artifacts`, `traceability`, and `context.identityPath` to the scaffolded paths; adding `--with webhook` writes `webhook.enabled: true` for the zero-credential smoke channel.
- **`IDENTITY.md`** — the reviewed Role is stored only as the body of `## Role`, alongside boundaries and a Knowledge section that references any `AGENTS.md`, `CLAUDE.md`, `README.md`, or `SOUL.md` already present in the folder. An existing file is preserved byte-for-byte; in that case the entered Role is not written, and you add or edit its `## Role` section later. See [Identity and Soul](/context/identity-and-soul/).
- **`skills/mono-agent-memory`** — the selected memory skill, inlined even with index disclosure.
- **`skills/mono-agent-browser`** — [on-demand browser guidance](/context/skills/#skills-generated-with-every-agent), not permission.
- **`skills/mono-agent-visuals`** — on-demand guidance for [visual replies](/tools/rich-replies/#local-files-inside-a-page). `skills/.mono-agent-managed.json` records the skill hashes for safe drift checks and updates.
- **`.mono-agent/`** — working directories: `.mono-agent/artifacts` (run output) and `.mono-agent/workspace`.

When a fresh init selects built-in Journal or BuJo memory, init also creates one empty managed generation without indexing content. Guided setup has already made its separate fixed, non-user readiness probe; flag/non-TTY scaffolding makes no provider call and no readiness claim. Init never adopts or changes a pre-existing memory root; stop the agent and use the explicit `mono-agent memory rebuild` path for an existing root. Fresh managed init writes memory identity into the generated config. Credentials referenced by `apiKeyEnv` remain environment values.

The generated config (with canonical `--fallback` routes and `--memory bujo`) looks like this — note that `tools.allowedTools` defaults to allow-all (`["*"]`), and the `bujo` tier scaffolds its embeddings, capture LLM, and recall tool:

```json
{
  "agent": { "name": "Research Companion" },
  "runtime": {
    "model": "openai-codex:gpt-5.6-terra",
    "fallbacks": [
      { "model": "anthropic:claude-sonnet-5", "effort": "xhigh" },
      { "model": "ollama:gemma4:31b" }
    ],
    "workspace": "."
  },
  "context": {
    "identityPath": "./IDENTITY.md",
    "skillsRoot": "./skills",
    "selectedSkills": ["mono-agent-memory"],
    "skillDisclosure": "index"
  },
  "tools": {
    "allowedTools": ["*"],
    "disallowedTools": []
  },
  "artifacts": {
    "dir": "./.mono-agent/artifacts"
  },
  "traceability": {
    "registryDir": "./.mono-agent/trace-sources",
    "sourceLabel": "Research Companion"
  },
  "webhook": {
    "enabled": true
  },
  "memory": {
    "mode": "bujo",
    "path": "./.mono-agent/memory",
    "writeMode": "capture",
    "embeddings": {
      "provider": "ollama",
      "model": "nomic-embed-text:v1.5",
      "endpoint": "http://localhost:11434",
      "dim": 768
    },
    "llm": { "provider": "agent-host", "model": "openai-codex:gpt-5.6-terra" },
    "recallTool": { "enabled": true }
  }
}
```

Core fields resolve from JSON, then built-in defaults. The scaffolder also adds an `artifacts.retention` block and a `$schema` reference, omitted here for brevity.

For selected channel secrets, the guided wizard never shows values in config, examples, review output, or logs. Existing non-empty dotenv assignments and comments are preserved, and a shell-only value cannot make a later background start appear durable. Automatic persistence fails closed when the agent folder, dotenv, ignore rules, or a concurrent update cannot be verified safely; unsupported platforms receive manual instructions. The complete ownership, locking, promotion, race-recovery, and provider-auth-store rules live in [Setup security and managed runtime](/reference/setup-security/). Never copy `.env.example` over an already populated `.env`.

:::tip
Source-build validation from a separate clean folder should use the worktree CLI explicitly:

```bash
repo=/absolute/path/to/mono-agent
agent_dir=$(mktemp -d)
cd "$agent_dir"
node "$repo/packages/app/dist/cli.js" init --model openai-codex:gpt-5.6-terra
node "$repo/packages/app/dist/cli.js" validate
```
:::

If you are testing unreleased source from a clone, replace `mono-agent` in every command above with the built CLI entry:

```bash
node /absolute/path/to/mono-agent/packages/app/dist/cli.js
```

## Where to next

- Live in the console: [Always-on web console](/observability/web-console/) — threads, attachments, notifications, service lifecycle, and the trusted-network boundary.
- Turn this into a real assistant: add a credentialed channel like [Telegram](/channels/telegram/) or [Slack](/channels/slack/).
- Understand the moving parts: [Core Concepts](/getting-started/concepts/).
- See the full config surface: [Configuration](/config/) and the [Config Blueprint](/config/blueprint/).
- Build something end to end: the [Playbooks](/playbooks/) — e.g. [Local-only Ollama agent](/playbooks/local-only-ollama-agent/) or [Telegram personal assistant](/playbooks/telegram-personal-assistant-bujo/).
- Embed the agent in your own code instead of the CLI: [Programmatic](/programmatic/).

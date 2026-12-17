---
title: "Feature tour"
description: "See what a mono-agent can do and where each feature is turned on: in the console's Capabilities page, by editing the config, or with a CLI command."
sidebar:
  order: 2
---

This page lists what an agent can do and where you turn each feature on. Some features have a button in the browser console. Most are one block in `mono-agent.config.json`. A few are CLI commands or are always on. For the complete list of every config key, see the [feature matrix](/reference/feature-matrix/).

:::note[Console Enable and credential fields ship in the published release]
The Capabilities page, its Enable actions, credential fields, and Undo are in the published `0.28.0` release. On older versions, use the config route in the table below. See [Release status](/reference/release-status/).
:::

In builds with **Settings → This browser**, **Data & cache** and **Notifications**
control this browser only. They are separate from agent configuration and shared
console appearance.

## Five ways to turn something on

- **Console: Enable.** On a supporting agent, **Settings → Agent → Advanced → Capabilities** offers **Enable Memory Lite…** and **Enable cron controls…**. The Subagents row offers **Turn on delegation…**, which reviews delegation together with the required `Agent` allow entry without changing deny rules.
- **Console: edit Capabilities.** Edit subagent profiles and Approved models, persistent helper limits, peers, built-in tools, file and history access, MCP file binding, desktop control, sandbox policy, web search/fetch, and provider definitions. Review the composed draft once before saving. Background shell job limits are still read-only.
- **Console: credentials.** Some Capabilities rows have write-only fields for a secret such as a bot token or API key. The value goes to the agent's `.env` file and is never shown again. Saving a Telegram, Slack, or OpenAI-compatible API credential also turns that channel on in the config.
- **Config.** Edit `mono-agent.config.json` (and `.env` for secrets), run `mono-agent validate`, then restart the agent. In Capabilities, expand a row marked **Terminal** and open **Manual setup** for a short guide and a link to the relevant documentation.
- **CLI or always on.** A few features are a command (`mono-agent sandbox setup`, `mono-agent auth login`) or need no setup at all.

Every console save changes the config file, not the running agent. The row says **Saved; applies on next start** until you restart: use **Restart to apply…** for a background agent, or stop and start a foreground agent yourself. See the [tutorial's step 5](/getting-started/tutorial/#5-turn-on-one-feature-from-the-capabilities-page) for the full flow.

## Feature by feature

### Conversations and models

| Feature | What the agent gets | How to turn it on | Learn more |
| --- | --- | --- | --- |
| Browser console | Persistent conversations, attachments, projects, tags, notifications, PDF export | Always on. Start it with `mono-agent web run --loopback`. | [Web console](/observability/web-console/) |
| Model routes and fallbacks | A primary model, ordered fallbacks, and per-route effort | **Config:** `runtime.model`, `runtime.fallbacks`. The `init` wizard sets these up. In the console, you choose among configured routes per conversation and in **Settings → Agent → New conversations**. | [Runtime](/runtime/), [Fallback](/runtime/fallback/) |
| Provider sign-in | Subscription or API-key access to cloud models | **CLI:** `mono-agent auth login <provider>`. In the console, **Settings → Agent → Providers** shows sign-in state and usage, and its **Authenticate** action signs in from the browser. **View usage history** opens **Settings → Agent → Usage analytics** for the same agent. | [Install](/getting-started/install/#prerequisites), [Provider authentication](/observability/web-console/#authentication-and-live-checks) |
| Local models | Ollama or LM Studio models, no account needed | **Capabilities → Provider definitions:** add Ollama or LM Studio. Save and restart before choosing a new model route. **Config:** `providers.<id>` and a model ref such as `ollama:<model>`. | [Local providers](/runtime/local-providers/) |
| Custom provider endpoints | Models from OpenAI-compatible servers, local or hosted; remote endpoints may require credentials | **Capabilities → Provider definitions:** add an OpenAI-compatible endpoint, then restart before routing to it. Set custom keys in the owner terminal. **Config:** `providers.<id>` with `type: "openai_compat"` and `baseUrl`. | [Provider definitions](/runtime/providers/) |
| Identity and role | What the agent is for and how it behaves | **Config:** edit `IDENTITY.md` (referenced by `context.identityPath`) | [Identity & soul](/context/identity-and-soul/) |

### Tools and safety

| Feature | What the agent gets | How to turn it on | Learn more |
| --- | --- | --- | --- |
| Built-in tools | Read and edit files, run commands, background jobs | On by default (allow-all). Edit allow and deny lists in **Capabilities → Built-in tools**, or set `tools.allowedTools` / `tools.disallowedTools` in config. | [Tool policy](/tools/policy/) |
| MCP servers | Extra tools from MCP servers you prepare | Bind an existing trusted file and choose supported server selectors in **Capabilities → MCP servers**. Define server commands and connections in `mcp.json` or inline `tools.mcpServers`, both in the owner terminal. | [MCP](/tools/mcp/) |
| Web research | `WebSearch` and `WebFetch` | **Capabilities → Web search / Web fetch:** order providers and configure addresses, quotas and rendering. Separate masked actions for a saved provider: **Parallel search key**, **Parallel fetch key**, **Hosted Ollama search key** (in the **Web search** and **Web fetch** rows). **Config:** `tools.web.*`. | [Web research](/tools/web-research/) |
| Subagents | Delegate focused work to configured subagents | **Turn on delegation…** in **Capabilities → Subagents** opens Review before saving delegation and any required `Agent` allow entry. Existing deny rules stay in force. **Config:** `subagents.enabled` plus `Agent` in a restrictive `tools.allowedTools`. | [Subagents](/runtime/tools-and-guards/#subagents-agent) |
| Sandbox | Commands confined by a filesystem and network policy | Review protection, network, folders, and fallback in **Capabilities → Sandbox**, or edit the `sandbox` block. `mono-agent sandbox setup` installs the runtime on macOS. | [Sandbox](/tools/sandbox/) |
| Skills | Reusable `SKILL.md` instructions loaded into context | **Config:** `context.skillsRoot`, `context.selectedSkills` | [Selected skills](/context/skills/) |

### Memory

| Feature | What the agent gets | How to turn it on | Learn more |
| --- | --- | --- | --- |
| Memory Lite | Local full-text recall across conversations | **Console: Enable Memory Lite…** on the **Memory** row, for an agent with no memory configured. **Config:** `memory.mode: "lite"`, or `mono-agent init --memory lite` on a new folder. | [Memory](/memory/#enable-lite-from-the-console) |
| Memory Journal and BuJo | Semantic recall with embeddings; BuJo adds model-guided capture and consolidation | **Config:** `memory.mode: "journal"` or `"bujo"` with an embeddings block, or `init --memory journal` / `--memory bujo`. **Console: credentials** for a prepared hosted embeddings key (**Journal / BuJo embeddings key**). | [Memory tiers](/memory/#memory-tiers), [Embeddings](/memory/embeddings/) |

### Channels and automation

| Feature | What the agent gets | How to turn it on | Learn more |
| --- | --- | --- | --- |
| Telegram | Chat with the agent through a Telegram bot | **Console: credentials** on the **Telegram** row: bot token plus allowed chat IDs. Saving turns `telegram` on. **Config:** `telegram.enabled` plus the token in `.env`. | [Telegram](/channels/telegram/) |
| Slack | A Socket-Mode Slack bot scoped to allowed channels | **Console: credentials** on the **Slack** row: bot and app tokens plus allowed channel IDs. **Config:** `slack.enabled` plus tokens in `.env`. | [Slack](/channels/slack/) |
| OpenAI-compatible API | An OpenAI-style endpoint other tools can call | **Console: credentials** on the **OpenAI-compatible API** row: the client bearer that callers must send. **Config:** `openaiApi.enabled`. | [OpenAI-compatible API](/channels/openai-api/) |
| Webhook | A loopback HTTP endpoint for scripts | **Config:** `webhook.enabled`, or `mono-agent init --with webhook` | [Webhook](/channels/webhook/) |
| Scheduled jobs (cron) | Run the agent on a schedule | **Config:** a `cron` block with jobs. Then **Console: Enable cron controls…** turns on the console's **Run now** and **Enable/Disable** job actions for existing valid jobs. It never creates or enables jobs or schedules. | [Cron](/channels/cron/#enable-operator-controls-from-the-console) |
| A2A provider | Expose the agent to other agents over A2A | **Config:** install and configure the `@mono-agent/channel-a2a` plugin. **Console: credentials** for the **A2A provider bearer**. Saving never installs or enables the plugin. | [A2A](/channels/a2a/) |
| WhatsApp and Messenger | Plugin channels | **Config:** `channels.plugins[]` | [WhatsApp](/channels/whatsapp/), [Messenger](/channels/messenger/) |

### Observability

| Feature | What the agent gets | How to turn it on | Learn more |
| --- | --- | --- | --- |
| Built-in tracing and run evidence | Local records of every run for diagnostics | Always on. Inspect with `mono-agent runs list` and `mono-agent runs show <run-id>`. | [Run artifacts & traces](/observability/artifacts-and-traces/) |
| Live checks | Provider, embedding, and channel readiness | **CLI:** `mono-agent validate`. The Capabilities page shows local configuration checks only. | [Setup reference](/getting-started/quickstart/#2-validate-cli) |

## Credential fields

![The expanded Telegram row under Channels & automation, showing an empty bot credential field, allowed chat IDs, and Confirm Save credentials.](../assets/getting-started/capabilities-credentials.png)

*Fictional example. The bot credential is not set; the console never fills the field with a saved value.*

Credential fields are write-only. Values are saved only to the agent's owner-only `.env` file and never shown again, and status shows only whether a value is set. A blank field keeps the saved value. **Confirm Save credentials** checks local prerequisites, then writes `.env` and the config. Telegram and Slack need an allowlist (or an explicit allow-all setting you made yourself); the console never sets allow-all. No vendor calls are made, and nothing is active until the next start. Model-provider sign-in is not on these rows: use `mono-agent auth login` or **Settings → Agent → Providers**.

If the `.env` save succeeds but the config write does not, the row shows **Saved; config pending** with **Retry configuration only**, so you do not have to enter the secret again. The [web console guide](/observability/web-console/#discover-optional-capabilities) covers every credential state, environment-name rule, and refusal.

## Undo a console save

![Configuration recovery below the capability groups, with the Undo last console save button available.](../assets/getting-started/capabilities-undo.png)

After a console save, the **Configuration recovery** panel offers **Undo last console save…**. Undo restores the exact previous file, including its formatting, and then restart applies it. There is one level of undo: a second Undo is refused, and any manual edit after the save makes Undo unavailable instead of guessing. Undo never deletes `.env` credentials or memory data, so credential rows can still show "set" afterwards.

## Not in the console

These stay config or CLI only even on a supporting agent: identity and soul files, MCP server definitions and connection details, skills, installing the sandbox engine, webhook, Journal and BuJo memory setup, creating cron jobs, plugin channels, and custom-provider keys and auth store paths. Capabilities can edit tool policy, bind an existing MCP file, and change supported sandbox settings without editing the server definitions or installing an engine. There is no terminal Enable command; the CLI equivalent is editing the config and running `mono-agent validate`. For agents that do not report capabilities (published releases before 0.27.0), every feature uses the config route.

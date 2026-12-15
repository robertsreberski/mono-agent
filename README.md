# mono-agent

**The coworker in a folder**

Write the job down in a few plain files. Mono Agent runs that folder as an AI coworker you can reach from your laptop or your phone.

[Get started](#quickstart-an-agent-folder-from-one-config-file) · [Documentation](https://docs.mono-agent.dev/) · [Tutorial](./docs/getting-started/tutorial.md) · [Safety](#safety-and-privacy)

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./marketing/public/art/folder-console-dark.webp" />
    <img src="./marketing/public/art/folder-console-light.webp" width="520" alt="Mono Agent’s browser console on a laptop, showing a conversation about a failing retry test and a switch to a different model." />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./marketing/public/art/folder-console-phone-dark.webp" />
    <img src="./marketing/public/art/folder-console-phone-light.webp" width="243" alt="The same conversation in the mobile console." />
  </picture>
</p>

*The real Mono Agent console on a laptop and a phone, showing an example conversation.*

## What's in the folder

```text
my-agent/
├── mono-agent.config.json  # Pick models and tools
├── IDENTITY.md             # Write the job in your own words
├── skills/                 # Explain how to do recurring work
├── cron/                   # Run work on a schedule
├── webhook/                # React to events
├── mcp.json                # Connect extra tools
├── .env                    # Local keys
└── .mono-agent/            # Local conversations and memory
```

Share the [agent folder](./docs/config/folder-layout.md) through Git, but keep `.env` and `.mono-agent/` out of the repo.

## What you get

- Mix [models from different providers](./docs/runtime/index.md), including local models, and set fallbacks.
- Open the [browser console](./docs/observability/web-console.md) on a laptop or phone over a trusted network. Add [channels](./docs/channels/index.md) for Telegram, Slack, webhooks, an OpenAI-compatible API, or scheduled work with cron.
- Add [optional memory](./docs/memory/index.md) to carry useful notes between conversations.
- Choose [tools](./docs/tools/policy.md), connect [MCP servers](./docs/tools/mcp.md), and delegate work to [subagents](./docs/runtime/tools-and-guards.md#subagents-agent).
- [Embed the agent](./docs/programmatic/composition.md) in your own Node.js or TypeScript app.

## Keep your tools. Add a coworker.

| Tool | Reach for it when you want… |
| --- | --- |
| Mono Agent | a coworker you set up in files, reach from any device and share with your team. |
| Claude Code | a coding agent you run from the command line in your repository. |
| OpenClaw | an assistant you message from the chat apps you already use. |
| Hermes Agent | a personal agent that picks up new skills as it goes. |
| Mastra | a TypeScript framework for building your own agent apps. |

## Quickstart: An Agent Folder From One Config File

Use macOS or glibc Linux (on Windows, use WSL2). You also need a model: sign in to a provider, add an API key, or run one locally.

Guided setup signs you in to the provider when needed. It makes one real model request per selected route. This can take several minutes and counts as usage. With flags (including `--yes`) or without a TTY, `init` writes the scaffold only. Add `--auth` to set up provider access on that path. See [setup details and deadlines](./docs/getting-started/quickstart.md#setup-details-guided-init-flags-and-files).

### Install and start the agent

```bash
curl -fsSL https://mono-agent.dev/install.sh | sh
```

Follow the printed PATH instructions. To inspect the script first or install with your own Node.js, see [Install & prerequisites](./docs/getting-started/install.md). Then create your agent folder:

```bash
mkdir my-agent
cd my-agent
mono-agent init
mono-agent validate
mono-agent start
mono-agent status
```

If guided setup already started the agent on macOS, skip `start`. If you don't have a service manager, use `mono-agent start --foreground` instead and leave it running.

### Open the console

In a separate shell, run `mono-agent web run --loopback`. Leave it running and open <http://127.0.0.1:5050>. Pick your agent and send a message. [Branch a web conversation](./docs/tools/mcp.md#branch-a-web-conversation) to explore a separate task without changing the parent history.

Prefer a background console? Use `mono-agent web start`. On macOS, it can reuse an existing owned Tailscale route; `--share-tailnet` opts in to a new one. There is no application login. See [Setup security and managed runtime](./docs/reference/setup-security.md).

A fresh console listens on `127.0.0.1`, so your phone won't reach it by default. To open it from a phone, start it with `--host <addr>` on a network you trust, or on macOS publish a Tailscale route with `mono-agent web start --share-tailnet`. Read the [console's security boundary](./docs/observability/web-console.md#security-boundary-trusted-network-no-login) first.

## Safety and privacy

- **The web console has no application login.** Anyone who can reach it can operate your agents. The published 0.28.0 release and current source bind a fresh console to `127.0.0.1:5050`. Proxies or routes can still expose it. Read the [console's security boundary](./docs/observability/web-console.md#security-boundary-trusted-network-no-login) before widening access.
- **Tools are allow-all by default and the sandbox is opt-in.** Review [tool policy](./docs/tools/policy.md), the [sandbox](./docs/tools/sandbox.md), and [how to store secrets](./docs/reference/setup-security.md) before giving the agent access to files or accounts.

## Go deeper

[Docs](https://docs.mono-agent.dev/) · [Tutorial](./docs/getting-started/tutorial.md) · [Make it yours](./docs/getting-started/quickstart.md#make-it-yours) · [Architecture](./ARCHITECTURE.md) · [Packages](./PACKAGES.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md)

The published baseline checked on 2026-12-07 is **`create-mono-agent@0.28.0`**. See [Release status](./docs/reference/release-status.md) before upgrading. License: [GPL-3.0-only](./LICENSE).

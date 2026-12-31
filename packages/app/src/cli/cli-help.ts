import { EFFORT_LEVELS } from "@mono-agent/config";

import { REMOVED_COMMANDS } from "./cli-args.js";
import { appPackageVersion } from "../host/package-version.js";
import { readinessProbeTimeoutDescription } from "../setup/readiness-probe.js";
import * as ui from "./ui.js";

/** The grouped-summary buckets and their display order. */
type HelpGroupId = "Setup" | "Check" | "Run" | "Console" | "Observe" | "Maintain";

interface HelpEntry {
  /** Canonical command key (also the `help <command>` topic). */
  readonly command: string;
  /** Which summary-screen bucket this command belongs to. */
  readonly group: HelpGroupId;
  /**
   * Short summary-screen signature: command name plus its primary subcommand
   * shape only (e.g. `runs [report|audit]`). Full flag signatures live in the
   * detail view, not on the scannable summary.
   */
  readonly short: string;
  /** One-line description shown beside {@link short} on the summary screen. */
  readonly summary: string;
  /** True when a PR3 `--json` surface exists; renders a `[--json]` marker. */
  readonly json?: boolean;
  /** Full signature block for the `help <command>` detail view. */
  readonly signature: string;
  /** Detail lines for the `help <command>` view. */
  readonly lines: readonly string[];
}

export const HELP_COMMANDS: readonly HelpEntry[] = [
  {
    command: "preflight", group: "Check", short: "preflight", json: true,
    summary: "Check host capabilities without config or credentials.",
    signature: "mono-agent preflight [--json] [--port <n>]",
    lines: ["Check Node/ABI, isolated native loads, service manager, local models, sandbox, and console port.",
      "Works in an empty folder; never loads config, .env, credentials, or providers.",
      "Optional capabilities are info/warnings. Exit 0: no errors; 1: errors; 2: invalid arguments.",
      "doctor remains an alias of validate (configured-agent checks)."],
  },
  {
    command: "init",
    group: "Setup",
    short: "init",
    summary: "Scaffold a new agent (guided path runs live probes; --preset/--yes skip).",
    signature: "mono-agent init [--preset <id>] [--with <csv>] [--yes] [--auth] [--dry-run]\n" +
      "                [--name <display-name>] [--model <ref>] [--effort <level>]\n" +
      "                [--fallback <ref> [--fallback-effort <provider-default|level>]]...\n" +
      "                [--memory lite|journal|bujo] [--background-jobs] [--subagents]\n" +
      "                [--background-subagents] [--unsafe-background-without-srt]",
    lines: [
      "Fast scaffold-only path: flags or non-TTY input; without explicit --auth,",
      "it makes no provider call and never claims readiness. Bare init on a TTY runs",
      "a real no-tool model call per selected route before committing the scaffold,",
      `with timeouts of ${readinessProbeTimeoutDescription()}.`,
      "After successful guided readiness, optionally open the no-login browser console",
      "(default: Not now). Capabilities shows setup steps; supported features can be",
      "enabled there with a previewed, confirmed save that applies on the next start.",
      "--preset seeds a blueprint; --with adds channels.",
      "Background work is optional. --background-jobs lets Bash/Exec finish in the background.",
      "--subagents enables one-off Agent tasks. --background-subagents enables persistent Agent",
      "children and AgentManage, plus ProcessJobs for the children and any allowed Bash/Exec tools.",
      "Background jobs need Pi-native routes and a supported POSIX host. Init checks SRT before",
      "writing (except --dry-run): managed on macOS, or on PATH elsewhere.",
      "--unsafe-background-without-srt requires a background flag and disables SRT, even for a",
      "sandbox preset. Trusted hosts only: commands run on the host; job state and the operator",
      "secret become model-accessible.",
      `Effort levels: ${EFFORT_LEVELS.join(", ")}; an omitted fallback effort uses that provider's default.`,
      "Pi forwards the configured effort to the selected provider. Message text never changes effort.",
      "--auth runs supported Pi provider auth/preflight before writing.",
      "--dry-run previews only. Existing scaffold/config files are not overwritten;",
      "guided secret setup may securely update .env and .gitignore after explicit review.",
    ],
  },
  {
    command: "presets",
    group: "Setup",
    short: "presets list|show <id>",
    summary: "List the built-in setup presets, or show one's config.",
    json: true,
    signature: "mono-agent presets list | show <id> [--json]",
    lines: [
      "List the built-in setup presets, or show one's generated config,",
      ".env.example, and follow-up checklist.",
      "Both `list` and `show` accept --json for the machine-readable form.",
    ],
  },
  {
    command: "auth",
    group: "Setup",
    short: "auth login <provider>",
    summary: "Log in to a bundled Pi provider.",
    signature: "mono-agent auth login <provider> [--pi-auth-path <path>] [--auth-method oauth|api-key] [--api-key-stdin] [--config <path>]",
    lines: [
      "Run a supported bundled Pi provider login.",
      "Pi credentials are promoted with owner-only no-clobber checks.",
      "API-key providers prompt securely on a TTY; --api-key-stdin explicitly reads a redirected secret.",
      "Path precedence: --pi-auth-path, providers.piAuthPath, then Pi's default.",
      "OpenAI offers Sign in with ChatGPT or an API key; choose --auth-method when headless (--api-key-stdin implies api-key).",
      "Google AI Studio uses a Gemini API key (stored or GEMINI_API_KEY); no Google OAuth is available.",
      "Supported Pi targets: anthropic, github-copilot, google, openai, openai-codex, and opencode-go.",
    ],
  },
  {
    command: "sandbox",
    group: "Setup",
    short: "sandbox status|setup|check",
    summary: "Inspect, install, or prove the pinned SRT sandbox.",
    json: true,
    signature: "mono-agent sandbox status | setup | check",
    lines: [
      "Inspect, install, or functionally prove the pinned SRT sandbox runtime.",
      "Managed setup is macOS-only and installs into the user's cache; it never changes PATH,",
      "global npm packages, system packages, or another user's files.",
      "Only the read-only `sandbox status` accepts --json.",
    ],
  },
  {
    command: "install-skill",
    group: "Setup",
    short: "install-skill",
    summary: "Install or refresh the composer skill and docs MCP.",
    json: true,
    signature: "mono-agent install-skill [--target claude|codex|both] [--force] [--no-docs-mcp]\n" +
      "                         --project (--check|--update)",
    lines: [
      "Copy the bundled mono-agent-composer skill into ~/.claude/skills and",
      "~/.agents/skills (default: both). Refuses to overwrite without --force.",
      "By default, pair exact-version mono-agent-docs with every available target",
      "CLI. --no-docs-mcp stays file-only; --force never replaces an unmanaged MCP.",
      "Project mode checks or safely updates the two managed skills generated",
      "by init; modified copies are never overwritten, updates retain backups,",
      "and user-level MCP configuration is not changed.",
      "Only the read-only `install-skill --project --check` accepts --json.",
    ],
  },
  {
    command: "validate",
    group: "Check",
    short: "validate",
    summary: "Load every config section; report what runs, waits, or fails.",
    json: true,
    signature: "mono-agent validate [--preset <id>] [--consumer <path>] [--config <path>] [--env-file <path>] [--json]",
    lines: [
      "Load every config section and report what would run, wait, or fail.",
      "--consumer validates another agent folder read-only, including its .env.",
      "With --preset, also report whether the preset's capabilities are live.",
      "`mono-agent doctor` is an alias for this command.",
    ],
  },
  {
    command: "config",
    group: "Check",
    short: "config",
    summary: "Print the resolved config field-by-field with provenance.",
    json: true,
    signature: "mono-agent config [--config <path>] [--env-file <path>] [--json]",
    lines: [
      "Print the resolved config field-by-field, tagging each value with where",
      "it came from (env / json / default), plus the channel summary. Read-only.",
    ],
  },
  {
    command: "start",
    group: "Run",
    short: "start",
    summary: "Start the agent as a background service (launchd or systemd).",
    signature: "mono-agent start [--config <path>] [--env-file <path>] [--foreground]",
    lines: [
      "Start the agent through macOS launchd or Linux systemd user services.",
      "On Linux, start preserves a healthy running instance; use restart to apply changes.",
      "Refuses to start without a valid mono-agent.config.json in the folder.",
      "Use --foreground to run in the blocking foreground instead.",
    ],
  },
  {
    command: "restart",
    group: "Run",
    short: "restart",
    summary: "Restart this config's instance (starts it if stopped).",
    signature: "mono-agent restart [--config <path>] [--clear-sessions]",
    lines: [
      "Restart the background instance for this config (starts it if stopped).",
      "--clear-sessions clears persisted sessions, active conversation history, and ACP authorizations",
      "so the agent starts fresh. Durable memory and run artifacts are untouched.",
      "Linux currently refuses --clear-sessions without changing service or conversation state.",
    ],
  },
  {
    command: "restore-settings",
    group: "Run",
    short: "restore-settings",
    summary: "Recover the exact prior settings of a stopped managed macOS agent.",
    signature: "mono-agent restore-settings --config <path>",
    lines: [
      "Review and confirm a retained settings recovery in the owner terminal.",
      "Works after mono-agent stop if the retained settings and backup still match.",
      "Refuses a running, changed, or unverified worker. Never starts the agent.",
      "After a successful restore, use mono-agent start --config <path>.",
    ],
  },

  {
    command: "reconcile-credentials",
    group: "Run",
    short: "reconcile-credentials",
    summary: "Review and reconcile an unfinished Telegram or Slack credential change without replaying tokens or starting the agent.",
    signature: "mono-agent reconcile-credentials --config <path> --card <telegram|slack|webhook|openai-api>",
    lines: ["Checks saved token presence and reviews activation in an interactive owner terminal."],
  },
  {
    command: "stop",
    group: "Run",
    short: "stop",
    summary: "Stop the instance and remove its service definition.",
    signature: "mono-agent stop [--config <path>]",
    lines: ["Stop the background instance and remove its LaunchAgent or systemd user unit."],
  },
  {
    command: "status",
    group: "Run",
    short: "status",
    summary: "Show this config's service and readiness; macOS also lists other running instances.",
    json: true,
    signature: "mono-agent status [--config <path>] [--json]",
    lines: ["Show this config's service and readiness; macOS also lists other running instances."],
  },
  {
    command: "logs",
    group: "Run",
    short: "logs",
    summary: "Print (and optionally follow) the background log files.",
    signature: "mono-agent logs [--config <path>] [--follow|-f] [--lines <n>]",
    lines: ["Print (and optionally follow) log files on macOS or the user journal on Linux."],
  },
  {
    command: "web",
    group: "Console",
    short: "web [start|stop|status|...]",
    summary: "Always-on assistant-ui console for every local agent.",
    json: true,
    signature: "mono-agent web [start|restart|run] [--host <addr>|--loopback] [--port <n>]\n" +
      "               [--theme <name>] [--name <label>] [--share-tailnet]\n" +
      "               web [stop|status [--json]|logs]\n" +
      "               web reset --all --yes\n" +
      "               web compact [--dry-run]\n" +
      "               web time [--date <YYYY-MM-DD>] [--days <1-90>] [--json]",
    lines: [
      "Operate the always-on assistant-ui console for persistent conversations",
      "with every discovered local agent. Bare `web` prints status and help only.",
      "A fresh install binds 127.0.0.1:5050; --host explicitly widens the bind",
      "(for example 0.0.0.0 for the LAN). There is no app login: network",
      "reachability is the access boundary. On macOS, start/restart publish an",
      "owned Tailscale Serve HTTPS route only with --share-tailnet and re-verify an",
      "existing owned route on restart; Linux HTTPS routes are externally managed.",
      "`web run` stays in the foreground and never manages a Serve route or removes one.",
      "Themes: evergreen (default), ocean, plum, and terracotta. --name sets",
      "the PWA, tab, and rail label; --name - restores the hostname default. A managed start/restart",
      "persists both selections and status reports their effective values.",
      "`web time` reads opt-in console time tracking read-only and offline: estimated",
      "active use by agent, project, conversation and named device over local days (90-day history).",
    ],
  },
  {
    command: "harness",
    group: "Setup",
    short: "harness sync",
    summary: "Use an agent folder from Antigravity without changing permissions.",
    signature: "mono-agent harness sync --target antigravity [--config <path>] [--force]",
    lines: [
      "Write workspace identity, skills, read-only memory and web chat MCP and SessionStart hook files as configured.",
      "Identical files are left alone. Conflicts prevent all writes unless --force is given.",
      "Only the generated .agents files change; no trust or permission settings are changed.",
    ],
  },
  {
    command: "bridge",
    group: "Console",
    short: "bridge acp|mcp|context",
    summary: "Connect an external harness to one running mono-agent instance.",
    signature: "mono-agent bridge acp --source-id <id> [--require-tool-environment]\n" +
      "           bridge acp --discover\n" +
      "           bridge mcp [--config <path>]\n" +
      "           bridge context --format antigravity [--config <path>]",
    lines: [
      "Run the ACP v1 core-session profile for one exact running trace source.",
      "The selected instance keeps its own model, workspace, sandbox, tools, MCP",
      "servers, and durable conversation history. Diagnostics use stderr; stdout",
      "is reserved for newline-delimited ACP JSON-RPC messages.",
      "--discover prints a credential-free JSON compatibility contract for local",
      "ACP clients; it never prints endpoints, API keys, or configuration paths.",
      "MCP stdio offers MemoryRecall, ListConversations, SearchConversations and ReadConversation for the matching running agent. Web chats require a running console.",
      "The Antigravity context hook prints a BuJo owner profile as JSON, or {} if unavailable.",
    ],
  },
  {
    command: "runs",
    group: "Observe",
    short: "runs [report|audit|list|show]",
    summary: "Read-only reporting and inspection over local agent-run artifacts.",
    json: true,
    signature:
      "mono-agent runs [report|audit] [--artifacts <path> | --consumer <path>]\n" +
      "                [--since <iso>] [--until <iso>] [--by model|channel|failureKind]\n" +
      "                [--stale-after-ms <n>] [--include-memory] [--json] [--config <path>] [--env-file <path>]\n" +
      "mono-agent runs list [--artifacts <path>] [--include-memory] [--json]\n" +
      "mono-agent runs show <run-id> [--artifacts <path>] [--include-memory] [--json]",
    lines: [
      "Read-only, offline reporting over trusted local agent-run artifacts.",
      "report (default): status/failure-kind rates, duration percentiles, and",
      "total/per-run cost, optionally windowed (--since/--until) and grouped (--by).",
      "audit: artifact integrity — parse failures, status/failure-kind histograms,",
      "stale running summaries (never rewritten), and per-failure-kind rates.",
      "list returns at most 50 newest summaries; show returns at most 500 first/last",
      "events. Emitted strings are capped at 32 KiB and credential-shaped content is redacted.",
      "--include-memory adds memory-run artifacts; show checks agent scope before memory scope.",
    ],
  },
  {
    command: "memory",
    group: "Maintain",
    short: "memory <subcommand>",
    summary: "Preview and operate the configured memory store.",
    json: true,
    signature:
      "mono-agent memory [stats|today|show <date>|search <query>|top|audit|inspect [id]|retry [id]|resolve <id> <reason>|rebuild|rollback|adopt-replay]\n" +
      "mono-agent memory labels [--kind fact|preference|lesson] [--about entity] [--scope scope] [--limit 1..1000] [--json]\n" +
      "mono-agent memory lessons --propose [--json]\n" +
      "mono-agent memory profile show [--json]\n" +
      "mono-agent memory entities --duplicates [--limit N] [--json]\n" +
      "mono-agent memory curate prepare --plan <file> [--model provider:model] [--limit N] [--select recent,repeated,risky,oldest] [--owner-backfill] [--link-people] [--dry-run]\n" +
      "mono-agent memory curate prepare --plan <file> --semantic-review [--limit <n>] [--dry-run]\n" +
      "mono-agent memory curate prepare --plan <file> --tasks-to-notes [--before <date>] [--capture-only] [--dry-run]\n" +
      "mono-agent memory curate review --plan <file> [--accept drop:generic-advice,label:*] [--reject id:<id>]\n" +
      "                  curate prepare|review also take [--merge <fromId>=<toId>]... [--merge-file <file>] [--allow-cross-type]\n" +
      "mono-agent memory curate apply --plan <file> | curate restore --backup <dir>\n" +
      "mono-agent memory forget prepare --ids-file <file> --reason <slug> --plan <file>\n" +
      "mono-agent memory forget apply --plan <file> | forget restore --backup <dir>\n" +
      "mono-agent memory export --bundle <dir> [--include-extras] [--allow-pending]\n" +
      "mono-agent memory import prepare --bundle <dir> --plan <file> [--on-conflict fail|skip]\n" +
      "                  [--entity-conflict target|source] [--accept-derived-association-drift]\n" +
      "mono-agent memory import apply --plan <file> | import restore --backup <dir>\n" +
      "                  [--limit <n>] [--strict] [--json] [--config <path>] [--env-file <path>]",
    lines: [
      "Preview the configured memory store from an agent folder. Reads the",
      "memory block from mono-agent.config.json, not the standalone memory-bujo",
      "env workflow. Human-first output by default; audit --strict --json is a",
      "metadata-only health gate. Intake inspect/retry/resolve never print payload content.",
      "labels and lessons --propose are read-only with a running agent; proposals",
      "are source-linked snippets for manual copying, never automatic edits.",
      "adopt-replay is an explicit stopped-agent, SSH-safe BuJo trust-on-first-use",
      "operation. It returns metadata only and requires rebuild before restart.",
      "forget uses an explicit, content-free plan plus a full owner-private backup;",
      "curate prepare selects at most 8192 lines (120 by default) across recent, repeated, risky, and oldest buckets; --select oldest preserves chronological selection; apply checks only",
      "accepted source lines against the live store and requires a stopped agent.",
      "entities --duplicates is read-only: names held by several ids, with association",
      "counts. --merge adds pre-accepted operator merges (any name; other types only",
      "with --allow-cross-type); --limit 0 prepares merges without a model pass.",
      "--owner-backfill proposes person:owner links (associate:owner) only for live",
      "lines with structured owner fact labels or user-stated agent preference labels.",
      "Unlabelled prose does not qualify. No model call.",
      "--link-people (with --limit 0) links note/event lines to each person entity",
      "whose full proper name they contain, exactly as written (associate:person-name);",
      "ambiguous names are skipped. Pre-accepted, at most 1024 per pass; prepare again after apply.",
      "--tasks-to-notes proposes each open task line as a history note (retype:none):",
      "id, text, date and labels stay; done, dropped and superseded tasks are untouched.",
      "--before <date> limits it to older tasks (UTC); --capture-only to capture lines. No model call.",
      "apply and restore require the configured agent to be stopped.",
      "export writes a portable canonical bundle and does not require stopping the",
      "agent; import merges one into this store and does require a stopped agent.",
      "Import re-embeds every memory, so a bundle from a different embedding model",
      "or dimension is accepted. Undo an import with import restore --backup, not rollback.",
    ],
  },
  {
    command: "continuations",
    group: "Maintain",
    short: "continuations <subcommand>",
    summary: "Inspect and operate the durable-continuation service.",
    json: true,
    signature:
      "mono-agent continuations [list [--limit <n>] [--cursor <opaque>]|health|retry <id>|cancel <id>|resolve <id> delivered|not-delivered|dead-lettered [delivery-id]] [--json]",
    lines: [
      "Inspect and operate the authenticated durable-continuation service.",
      "Ambiguous delivery cannot be retried until it is explicitly resolved;",
      "no command accepts or changes a channel destination.",
    ],
  },
  {
    command: "jobs",
    group: "Maintain",
    short: "jobs list|get|cancel",
    summary: "Inspect or cancel local background process jobs.",
    json: true,
    signature: "mono-agent jobs [list|get <job-id>|cancel <job-id>] [--agent <label|sourceId>] [--json]",
    lines: [
      "Discover one running local agent and use its owner-authenticated process-job routes.",
      "The command refuses remote endpoints and never reads job records or artifacts directly.",
    ],
  },
  {
    command: "update",
    group: "Maintain",
    short: "update [status]",
    summary: "Update this install to its channel target and restart its agents and web console, or show its update status.",
    json: true,
    signature: "mono-agent update [--agent <name>]... [--console] [--channel <stable|nightly>] [--json]\n" +
      "                  update status [--channel <stable|nightly>] [--json]",
    lines: [
      "update builds the channel target in this source checkout (macOS launchd installs), then restarts",
      "every owned running agent (sorted by name, busy ones are interrupted) and finally the web console;",
      "services already on the target are left alone.",
      "--agent <name> (repeatable) and --console restart only those services; the target is still built.",
      "Agents that are not running are not started (they use the new build when next started), except",
      "one an earlier failed update left stopped: the next update starts it again.",
      "The work runs in a one-shot background job; the first failed restart stops the sequence.",
      "status checks the channel (at most once per interval; fetches only into private refs) and shows",
      "the built commit or version, the target, and each service's running build and whether it needs a restart.",
      "nightly is the trusted origin/main tip; stable is the npm `latest` release and its v<version> tag.",
      "--channel selects and remembers the channel. A downgrade is never offered.",
    ],
  },
  {
    command: "web-control",
    group: "Maintain",
    short: "web-control status|reset",
    summary: "Inspect or reset shared web request budgets and cooldowns.",
    json: true,
    signature: "mono-agent web-control [status|reset] [--json]",
    lines: ["Owner-local operational state only. Reset refuses active request leases; it does not change provider quotas."],
  },
];

const HELP_COMMANDS_BY_KEY = new Map(HELP_COMMANDS.map((entry) => [entry.command, entry]));

/** Display order of the summary-screen groups, with optional heading notes. */
const HELP_GROUPS: readonly { readonly id: HelpGroupId; readonly note?: string }[] = [
  { id: "Setup" },
  { id: "Check" },
  { id: "Run", note: "(macOS launchd or Linux systemd user services; elsewhere use start --foreground)" },
  { id: "Console" },
  { id: "Observe" },
  { id: "Maintain" },
];

/** `help <alias>` resolves to the canonical command's detail view, noting the alias. */
export const HELP_ALIASES = new Map<string, string>([
  ["doctor", "validate"],
  ["setup", "init"],
]);

const HELP_NOTES = `Background mode runs the agent under launchd or Linux systemd user services,
auto-restarting only after a crash until you run stop. Linux requires
loginctl enable-linger for this user to keep the service alive across logins. Secrets are read from the
.env file in the working directory, the same as foreground mode. The background
commands require macOS or Linux with a running systemd user manager; elsewhere use start --foreground.
Edit mono-agent.config.json and the configured identity document directly, then
run mono-agent validate and restart the agent before opening ordinary web chat.

Init model references use <provider>:<model>, for example
openai-codex:gpt-5.6-terra or anthropic:claude-sonnet-4-6. The init wizard
selects the live provider-declared default when available and falls back offline to
openai-codex:gpt-5.6-terra. Guided Pi authentication covers Anthropic,
GitHub Copilot, Google AI Studio, OpenAI, OpenAI Codex, and OpenCode-Go.

Managed SRT and mono-agent tool policy apply consistently to every configured route.

A .env file in the current folder is loaded automatically when present;
already-exported shell variables take precedence.
`;

const HELP_BANNER_SUBTITLE = "config-first agent host";

function helpBanner(): string {
  return `${ui.banner("mono-agent", HELP_BANNER_SUBTITLE)}\n`;
}

/**
 * Build the default grouped help summary: one scannable line per command under
 * its group heading, with `[--json]` markers on the PR3 JSON surfaces. Also used
 * by the error paths (unknown command / parse failure) so those stay short.
 */
export function renderHelp(): string {
  const width = HELP_COMMANDS.reduce((max, entry) => Math.max(max, entry.short.length), 0);
  let out = helpBanner();
  for (const group of HELP_GROUPS) {
    let heading = ui.style.bold(ui.style.cyan(group.id));
    if (group.note !== undefined) {
      heading += ` ${ui.style.dim(group.note)}`;
    }
    out += `${heading}\n`;
    for (const entry of HELP_COMMANDS.filter((candidate) => candidate.group === group.id)) {
      const shortColumn = ui.style.cyan(entry.short.padEnd(width));
      const jsonMarker = entry.json === true ? ui.style.dim("  [--json]") : "";
      out += `  ${shortColumn}  ${entry.summary}${jsonMarker}\n`;
    }
    out += "\n";
  }
  out += `${ui.style.dim("Run `mono-agent help <command>` for full flags and behavior notes.")}\n`;
  out += `${ui.style.dim("Run `mono-agent help notes` for model references, fallback chains, and env-file rules.")}\n`;
  return out;
}

/** The outcome of resolving a `help <topic>` request. */
type HelpTopicResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly message: string };

/**
 * Resolve a `help <topic>` request: `notes` prints the notes block, a command
 * (or its alias) prints that command's detail view, a removed command prints its
 * replacement pointer, and anything else is a usage error listing valid topics.
 */
export function renderMemorySubcommandHelp(positionals: readonly string[]): string | undefined {
  const [subcommand, ...tail] = positionals;
  if (subcommand === undefined) return undefined;
  const operation = tail.find((token) => !token.startsWith("-"));
  const usages: Readonly<Record<string, string>> = {
    stats: "stats [--limit N]", today: "today", show: "show <YYYY-MM-DD>",
    search: "search <query> [--limit N]", top: "top [--limit N]",
    labels: "labels [--kind fact|preference|lesson] [--about entity] [--scope scope] [--limit 1..1000] [--json]",
    entities: "entities --duplicates [--limit N]", lessons: "lessons --propose",
    audit: "audit [--strict]", inspect: "inspect [id]", retry: "retry [id]",
    resolve: "resolve <id> <reason>", rebuild: "rebuild", rollback: "rollback",
    "adopt-replay": "adopt-replay", export: "export --bundle <dir> [--include-extras] [--allow-pending]",
  };
  const nested: Readonly<Record<string, string>> = {
    "profile show": "profile show",
    "curate prepare": "curate prepare --plan <file> [--limit N] [--model provider:model] [--dry-run]",
    "curate review": "curate review --plan <file> [--accept category,...] [--reject category,...]",
    "curate apply": "curate apply --plan <file>", "curate restore": "curate restore --backup <dir>",
    "forget prepare": "forget prepare --ids-file <file> --reason <slug> --plan <file>",
    "forget apply": "forget apply --plan <file>", "forget restore": "forget restore --backup <dir>",
    "import prepare": "import prepare --bundle <dir> --plan <file>",
    "import apply": "import apply --plan <file>", "import restore": "import restore --backup <dir>",
  };
  const parent: Readonly<Record<string, string>> = {
    curate: "curate prepare|review|apply|restore", forget: "forget prepare|apply|restore",
    import: "import prepare|apply|restore",
  };
  const usage = nested[`${subcommand} ${operation ?? ""}`] ?? usages[subcommand] ?? parent[subcommand];
  return usage === undefined ? undefined : `Usage: mono-agent memory ${usage} [--config <path>] [--json]\n`;
}

export function renderHelpTopic(topic: string): HelpTopicResult {
  if (topic === "notes") {
    return { ok: true, text: `${helpBanner()}${ui.style.dim(HELP_NOTES)}` };
  }
  const removed = REMOVED_COMMANDS.get(topic);
  if (removed !== undefined) {
    return { ok: true, text: `${helpBanner()}${ui.style.dim(removed)}\n` };
  }
  const canonical = HELP_ALIASES.get(topic) ?? topic;
  const entry = HELP_COMMANDS_BY_KEY.get(canonical);
  if (entry === undefined) {
    return { ok: false, message: unknownHelpTopicMessage(topic) };
  }
  const aliasNote = canonical === topic ? undefined : `\`${topic}\` is an alias of \`${canonical}\`.`;
  return { ok: true, text: renderHelpEntryDetail(entry, aliasNote) };
}

function unknownHelpTopicMessage(topic: string): string {
  const topics = [...HELP_COMMANDS.map((entry) => entry.command), "notes"].join(", ");
  return `Unknown help topic \`${topic}\`. Valid topics: ${topics}.`;
}

/** Render one command's full signature + behavior notes (the `help <command>` view). */
function renderHelpEntryDetail(entry: HelpEntry, aliasNote: string | undefined): string {
  let out = helpBanner();
  if (aliasNote !== undefined) {
    out += `${ui.style.dim(aliasNote)}\n`;
  }
  const [first, ...rest] = entry.signature.split("\n");
  out += `  ${ui.style.bold(ui.style.cyan(first ?? ""))}\n`;
  for (const cont of rest) {
    out += `  ${ui.style.cyan(cont)}\n`;
  }
  for (const line of entry.lines) {
    out += `      ${ui.style.dim(line)}\n`;
  }
  return out;
}

/**
 * The published CLI version, read from this package's own package.json at
 * runtime. `../package.json` resolves the same from both `src/cli.ts` (tests) and
 * the built `dist/cli.js` (one level below the package root in both layouts), and
 * npm always ships package.json in the tarball. Best-effort: a read failure yields
 * "unknown" rather than crashing `--version`.
 */
export function monoAgentVersion(): string {
  return appPackageVersion() ?? "unknown";
}

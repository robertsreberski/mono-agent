import { parseHostPreflightArgs } from "./host-preflight-args.js";
import process from "node:process";

import {
  EFFORT_LEVELS,
  MAX_AGENT_NAME_LENGTH,
} from "@mono-agent/config";
import type { EffortLevel } from "@mono-agent/config";

import type { InstallSkillTarget } from "../setup/install-skill.js";
import {
  INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  INTERNAL_WEB_LOG_MAINTENANCE_COMMAND,
} from "../service/launchd/launchd.js";
import { parseWebLogMaintenanceArguments } from "../service/web/web-log-maintenance-command.js";

const WEB_CONSOLE_NAME_MAX_CHARACTERS = 80 satisfies typeof import("@mono-agent/web").WEB_CONSOLE_NAME_MAX_CHARACTERS;

export const PUBLIC_COMMANDS = ["preflight", "init", "setup", "validate", "doctor", "auth", "sandbox", "config", "presets", "start", "restart", "restore-settings", "reconcile-credentials", "stop", "status", "logs", "web", "bridge", "harness", "install-skill", "runs", "memory", "continuations", "jobs", "web-control", "update"] as const;
const KNOWN_COMMANDS = [
  ...PUBLIC_COMMANDS,
  INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  INTERNAL_WEB_LOG_MAINTENANCE_COMMAND,
] as const;

// Canonical (post-normalization) commands that emit a `--json` envelope. This is
// an allowlist so future commands fail closed until they opt in explicitly. The
// `install-skill`/`sandbox` entries carry an extra subcommand guard below.
export const JSON_CAPABLE_COMMANDS = [
  "preflight",
  "validate",
  "config",
  "presets",
  "status",
  "sandbox",
  "install-skill",
  "runs",
  "memory",
  "continuations",
  "jobs",
  "web-control",
  "web",
  "update",
] as const;

// Human-facing list for the rejection message: the two subcommand-gated surfaces
// are qualified so the error points at the exact invocation that accepts `--json`.
const JSON_CAPABLE_COMMANDS_DISPLAY =
  "preflight, validate, config, presets, status, sandbox status, install-skill --project --check, runs, memory, continuations, jobs, web-control, web status, update";

// Commands removed outright before the KNOWN_COMMANDS gate. Parsing throws with the
// replacement, and runCli maps that parse error to exit code 2 (usage-error).
// `renderHelpTopic` reuses these so `help <removed>` prints the same pointer.
export const REMOVED_COMMANDS = new Map<string, string>([
  ["recipes", "`recipes` was removed; use `mono-agent presets`."],
  ["sessions", "`sessions` was removed; use `mono-agent runs list|show` for recorded-run diagnostics or `mono-agent web run --loopback` for live conversations."],
  ["tui", "`tui` was removed; use `mono-agent web run --loopback` for live conversations, `mono-agent runs list|show` for bounded recorded-run diagnostics, and `mono-agent config` for resolved configuration."],
  ["metrics", "`metrics` was removed; use `mono-agent runs` (or `mono-agent runs report`)."],
  ["audit-runs", "`audit-runs` was removed; use `mono-agent runs audit`."],
  ["backfill", "`backfill` was removed with first-party Phoenix/OTLP export; use `mono-agent runs`, `mono-agent runs audit`, or `mono-agent runs report` for retained local artifacts. If a final export is required, perform it before upgrading with the known-good version you already operate."],
]);

// `doctor`/`setup` never reach routing: parseCliArgs normalizes them to
// `validate`/`init`. `help`/`version` are synthetic
// commands (not in KNOWN_COMMANDS) produced by the `--help`/`-h` and
// `--version`/`-v` flags before command validation.
type CliCommand =
  | Exclude<(typeof KNOWN_COMMANDS)[number], "doctor" | "setup">
  | "help"
  | "version";

export interface ParsedCliArgs {
  readonly command: CliCommand;
  readonly configPath?: string;
  readonly credentialCard?: "telegram" | "slack" | "webhook" | "openai-api";
  /** init: public agent name; web: console display label. */
  readonly name?: string;
  readonly model?: string;
  readonly fallbacks?: readonly CliFallbackArg[];
  readonly effort?: string;
  readonly memory?: "lite" | "journal" | "bujo";
  readonly backgroundJobs?: boolean;
  readonly subagents?: boolean;
  readonly backgroundSubagents?: boolean;
  readonly unsafeBackgroundWithoutSrt?: boolean;
  /** init/validate: build/check against this preset id. */
  readonly preset?: string;
  /** init: additional channels to enable on top of the preset/default config. */
  readonly withChannels?: readonly string[];
  /** init: skip the interactive wizard and write the default/preset scaffold. */
  readonly yes?: boolean;
  /** init: opt in to running provider auth/preflight commands before writing files. */
  readonly auth?: boolean;
  /** auth: explicit destination for the Pi auth store. */
  readonly piAuthPath?: string;
  /** auth: explicitly read one API key from redirected standard input. */
  readonly apiKeyStdin?: boolean;
  readonly authMethod?: "oauth" | "api-key";
  /** Non-flag arguments (e.g. `presets show <id>`). */
  readonly positionals: readonly string[];
  readonly envFile?: string;
  /** Internal recovery-controller source CLI; never a public option. */
  readonly controllerCliPath?: string;
  /** Internal recovery-controller consumer cwd; never a public option. */
  readonly agentCwd?: string;
  /** Internal recovery-controller worker PATH; never a public option. */
  readonly agentPath?: string;
  /** Internal owner-private launchd transport; never a public start option. */
  readonly expectedBackgroundSnapshot?: string;
  /** Internal finalized-runtime proof; never a public start option. */
  readonly expectedManagedRuntimeLaunch?: string;
  /** Exact composite main web plist identity; private helper only. */
  readonly expectedWebPlistIdentity?: string;
  readonly target?: InstallSkillTarget;
  readonly force: boolean;
  /** restart: canonical spelling that clears sessions + active conversation history. */
  readonly clearSessions?: boolean;
  /** start: run the blocking foreground worker instead of backgrounding. */
  readonly foreground: boolean;
  /** logs: keep streaming new output (tail -F). */
  readonly follow: boolean;
  /** logs: number of trailing lines to print. */
  readonly lines?: number;
  /** web time: inclusive local end date (YYYY-MM-DD). */
  readonly date?: string;
  /** web time: number of local days ending on --date (1-90). */
  readonly days?: number;
  /** web: apply to every managed console. */
  readonly all: boolean;
  /** runs: only runs whose startedAt is >= this ISO instant. */
  readonly since?: string;
  /** runs: only runs whose startedAt is <= this ISO instant. */
  readonly until?: string;
  /** init: preview generated files without writing. */
  readonly dryRun: boolean;
  /** runs: include memory-run artifacts. */
  readonly includeMemory: boolean;
  /** runs: read this artifact directory directly. */
  readonly artifactDir?: string;
  /** runs report: group totals by this summary dimension. */
  readonly groupBy?: "model" | "channel" | "failureKind";
  /** validate/runs audit: resolve config, env, artifacts, and checks relative to this consumer folder. */
  readonly consumerPath?: string;
  /** jobs: connect to this running agent (label or sourceId) directly. */
  readonly agent?: string;
  /** install-skill: operate on the current agent's managed project skills. */
  readonly project?: boolean;
  /** install-skill --project: report drift without writing. */
  readonly check?: boolean;
  /** install-skill --project: safely update unchanged managed copies. */
  readonly update?: boolean;
  /** install-skill: copy the skill without pairing the version-matched documentation MCP. */
  readonly noDocsMcp?: boolean;
  /** runs audit: override the stale-running cutoff interval. */
  readonly staleAfterMs?: number;
  /** runs: print the full machine-readable report. */
  readonly json?: boolean;
  /** memory audit: fail closed on degraded or unknown health. */
  readonly strict?: boolean;
  readonly labelKind?: "fact" | "preference" | "lesson";
  readonly labelAbout?: string;
  readonly labelScope?: string;
  readonly propose?: boolean;
  /** memory: max rows for search/top/entity preview. */
  readonly limit?: number;
  /** continuations list: opaque keyset cursor from the previous page. */
  readonly cursor?: string;
  /** memory forget prepare: newline-delimited explicit memory ids. */
  readonly idsFile?: string;
  /** memory forget prepare: lowercase operator reason slug. */
  readonly reason?: string;
  /** memory forget prepare/apply: owner-private plan artifact. */
  readonly planPath?: string;
  /** memory curate prepare: comma-separated source selection buckets. */
  readonly curateSelect?: string;
  /** memory curate review: comma-separated action:reason category selectors. */
  readonly curateAccept?: string;
  /** memory curate review: comma-separated action:reason category selectors. */
  readonly curateReject?: string;
  /** memory curate prepare/review: operator entity merges as `fromId=toId`. */
  readonly curateMerges?: readonly string[];
  /** memory curate prepare/review: newline-delimited `fromId=toId` operator merge file. */
  readonly curateMergeFile?: string;
  /** memory curate prepare/review: operator merges may join different entity types. */
  readonly allowCrossType?: boolean;
  /** memory curate prepare: propose reviewed `person:owner` associations for owner-subject lines. */
  readonly ownerBackfill?: boolean;
  /** memory curate prepare --limit 0: propose reviewed links from lines to the persons they name. */
  readonly linkPeople?: boolean;
  /** memory curate prepare: propose open task lines as history notes (rule-based). */
  readonly tasksToNotes?: boolean;
  /** Explicit reviewed note/event and label pass before semantic-only enablement. */
  readonly semanticReview?: boolean;
  /** memory curate prepare --tasks-to-notes: only tasks created before this ISO date or instant. */
  readonly tasksBefore?: string;
  /** memory curate prepare --tasks-to-notes: only lines minted by automatic capture. */
  readonly captureOnly?: boolean;
  /** memory entities: list folded names shared by more than one entity id. */
  readonly duplicates?: boolean;
  /** memory forget restore: owner-private backup directory. */
  readonly backupPath?: string;
  /** `mono-agent memory export|import` bundle directory. */
  readonly bundlePath?: string;
  /** `mono-agent memory export`: also copy audit/monthly/legacy companions. */
  readonly includeExtras?: boolean;
  /** `mono-agent memory export`: export over unreplayed durable work. */
  readonly allowPending?: boolean;
  /** `mono-agent memory import prepare`: memory-id collision policy. */
  readonly onConflict?: "fail" | "skip";
  /** `mono-agent memory import prepare`: entity-slug collision policy. */
  readonly entityConflict?: "target" | "source";
  /** `mono-agent memory import prepare`: accept removal of derived associations. */
  readonly acceptDerivedAssociationDrift?: boolean;
  /** web: bind host (fresh default 127.0.0.1; `--host` explicitly widens it). */
  readonly host?: string;
  /** web: bind port (defaults to 5050). */
  readonly port?: number;
  /** web: curated visual theme for this host console. */
  readonly theme?: string;
  /** web: narrow the bind to 127.0.0.1 (the fresh default; kept for explicit scripts). */
  readonly loopback?: boolean;
  /** web: explicitly create/verify the mono-agent-owned Tailscale Serve route (macOS managed start/restart). */
  readonly shareTailnet?: boolean;
  /** bridge acp: exact trace-source id to expose. */
  readonly sourceId?: string;
  /** bridge acp: emit the sanitized machine-readable discovery contract. */
  readonly discover?: boolean;
  /** bridge acp: fail initialization unless request tool env is enabled. */
  readonly requireToolEnvironment?: boolean;
}

interface CliFallbackArg {
  readonly model: string;
  readonly effort?: EffortLevel;
}

// Keep the lightweight pre-parse mode probe aligned with the value-consuming
// rules below. It is used only to preserve a JSON error envelope after parsing
// fails; the real parser remains authoritative for validation and dispatch.
const CLI_VALUE_FLAGS = new Set([
  "--config",
  "--since",
  "--until",
  "--artifacts",
  "--by",
  "--consumer",
  "--agent",
  "--stale-after-ms",
  "--limit",
  "--select",
  "--before",
  "--cursor",
  "--kind",
  "--about",
  "--scope",
  "--ids-file",
  "--reason",
  "--plan",
  "--merge",
  "--merge-file",
  "--accept",
  "--reject",
  "--backup",
  "--bundle",
  "--on-conflict",
  "--entity-conflict",
  "--host",
  "--port",
  "--theme",
  "--source-id",
  "--model",
  "--name",
  "--fallback",
  "--fallback-effort",
  "--effort",
  "--memory",
  "--preset",
  "--pi-auth-path",
  "--auth-method",
  "--with",
  "--env-file",
  "--card",
  "--controller-cli",
  "--agent-cwd",
  "--agent-path",
  "--expected-background-snapshot",
  "--expected-managed-runtime-launch",
  "--expected-web-plist-identity",
  "--target",
  "--format",
  "--lines",
  "--date",
  "--days",
]);

const CLI_BOOLEAN_FLAGS = new Set([
  "--all",
  "--dry-run",
  "--include-memory",
  "--project",
  "--check",
  "--update",
  "--no-docs-mcp",
  "--json",
  "--propose",
  "--strict",
  "--include-extras",
  "--allow-pending",
  "--allow-cross-type",
  "--owner-backfill",
  "--link-people",
  "--tasks-to-notes",
  "--semantic-review",
  "--capture-only",
  "--duplicates",
  "--accept-derived-association-drift",
  "--loopback",
  "--share-tailnet",
  "--discover",
  "--require-tool-environment",
  "--yes",
  "--auth",
  "--api-key-stdin",
  "--force",
  "--clear-sessions",
  "--foreground",
  "--follow",
  "-f",
]);

export function firstCliPositional(tokens: readonly string[]): string | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (CLI_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (CLI_BOOLEAN_FLAGS.has(token)) continue;
    if (/^-./u.test(token)) return undefined;
    return token;
  }
  return undefined;
}

function parseConfigMigration(tokens: readonly string[]): ParsedCliArgs {
  const flags = new Set<string>();
  let configPath: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i]!;
    if (flags.has(flag) || !["--config", "--check", "--dry-run", "--json", "--yes"].includes(flag)) {
      throw new Error("Usage: mono-agent config migrate [--config <path>] [--check | --dry-run] [--json] [--yes]");
    }
    flags.add(flag);
    if (flag === "--config") configPath = requireValue(tokens, ++i, flag);
  }
  if (["--dry-run", "--check", "--yes"].filter((flag) => flags.has(flag)).length > 1) {
    throw new Error("Choose only one of --check, --dry-run and --yes.");
  }
  return {
    command: "config", positionals: ["migrate"], ...(configPath === undefined ? {} : { configPath }),
    dryRun: flags.has("--dry-run"), check: flags.has("--check"), json: flags.has("--json"), yes: flags.has("--yes"),
    force: false, foreground: false, follow: false, all: false, includeMemory: false,
  };
}

function parseHarnessArgs(command: "bridge" | "harness", tokens: readonly string[]): ParsedCliArgs {
  const [action, ...flags] = tokens;
  const usage = command === "harness" ? "mono-agent harness sync --target antigravity [--config <path>] [--force]"
    : action === "mcp" ? "mono-agent bridge mcp [--config <path>]"
      : "mono-agent bridge context --format antigravity [--config <path>]";
  if (command === "harness" && action !== "sync") throw new Error(`Usage: ${usage}`);
  const selector = command === "harness" ? "--target" : action === "context" ? "--format" : undefined;
  let configPath: string | undefined;
  let force = false;
  let selected = false;
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (flag === "--config" && configPath === undefined) {
      configPath = requireValue(flags, ++i, flag);
    } else if (command === "harness" && flag === "--force" && !force) {
      force = true;
    } else if (selector !== undefined && flag === selector && !selected && flags[++i] === "antigravity") {
      selected = true;
    } else {
      throw new Error(`Usage: ${usage}`);
    }
  }
  if (selector !== undefined && !selected) throw new Error(`Usage: ${usage}`);
  return { command, positionals: [action!], ...(configPath === undefined ? {} : { configPath }),
    force, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const [command, ...rest] = argv;
  if ((command === "bridge" || command === "harness") && (rest[0] === "--help" || rest[0] === "-h")) {
    return { command: "help", positionals: [command], force: false, foreground: false, follow: false,
      all: false, dryRun: false, includeMemory: false };
  }
  if (command === "harness" || (command === "bridge" && (rest[0] === "mcp" || rest[0] === "context"))) {
    return parseHarnessArgs(command, rest);
  }
  if (command === "config" && rest[0] === "migrate") return parseConfigMigration(rest.slice(1));
  if (command === "preflight") {
    const parsed = parseHostPreflightArgs(rest);
    return { command: parsed.help ? "help" : "preflight", positionals: parsed.help ? ["preflight"] : [],
      json: parsed.json, port: parsed.port, force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  if (command === "update") {
    // Host-level, config-free command with its own parser (update-command.ts).
    return { command: "update", positionals: [...rest], force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  // `--help`/`-h` and a bare invocation render the plain grouped summary (no topic).
  if (command === undefined || command === "--help" || command === "-h") {
    return { command: "help", positionals: [], force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  // `help <topic>` keeps the remaining tokens as positionals so the command
  // handler can render `help <command>` / `help notes` detail views.
  if (command === "memory" && (rest.includes("--help") || rest.includes("-h"))) {
    const topics: string[] = [];
    for (let index = 0; index < rest.length; index++) {
      const token = rest[index]!;
      if (CLI_VALUE_FLAGS.has(token)) { index++; continue; }
      if (token.startsWith("-")) continue;
      topics.push(token);
    }
    return { command: "help", positionals: ["memory", ...topics],
      force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  if (command === "help") {
    return { command: "help", positionals: [...rest], force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  if (command === "version" || command === "--version" || command === "-v") {
    return { command: "version", positionals: [], force: false, foreground: false, follow: false, all: false, dryRun: false, includeMemory: false };
  }
  const removed = REMOVED_COMMANDS.get(command);
  if (removed !== undefined) {
    throw new Error(removed);
  }
  if (!(KNOWN_COMMANDS as readonly string[]).includes(command)) {
    throw new Error(`Unknown command \`${command}\`. Expected ${PUBLIC_COMMANDS.join(", ")}.`);
  }
  // `doctor`/`setup` are aliases; normalize here so every downstream path
  // (routing, env-file resolution, --consumer) applies unchanged. `doctor` →
  // `validate`, `setup` → `init`. No sunset is set for either.
  const cmd = (
    command === "doctor"
      ? "validate"
      : command === "setup"
        ? "init"
        : command
  ) as CliCommand;
  if (
    cmd === INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND
    && !isInternalLaunchdControllerArguments(rest)
  ) {
    throw new Error(
      "The internal launchd recovery command requires its exact config, controller CLI, agent cwd, worker PATH, and optional env-file arguments.",
    );
  }
  if (cmd === INTERNAL_WEB_LOG_MAINTENANCE_COMMAND) {
    try {
      parseWebLogMaintenanceArguments([cmd, ...rest]);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
  }
  const isLogs = cmd === "logs" || (cmd === "web" && rest[0] === "logs");

  let configPath: string | undefined;
  let credentialCard: ParsedCliArgs["credentialCard"];
  let name: string | undefined;
  let model: string | undefined;
  const fallbacks: CliFallbackArg[] = [];
  let canAssignFallbackEffort = false;
  let effort: string | undefined;
  let memory: "lite" | "journal" | "bujo" | undefined;
  let backgroundJobs = false;
  let subagents = false;
  let backgroundSubagents = false;
  let unsafeBackgroundWithoutSrt = false;
  let preset: string | undefined;
  let withChannels: readonly string[] | undefined;
  let yes = false;
  let auth = false;
  let piAuthPath: string | undefined;
  let apiKeyStdin = false;
  let authMethod: "oauth" | "api-key" | undefined;
  const positionals: string[] = [];
  let envFile: string | undefined;
  let controllerCliPath: string | undefined;
  let agentCwd: string | undefined;
  let agentPath: string | undefined;
  let expectedBackgroundSnapshot: string | undefined;
  let expectedManagedRuntimeLaunch: string | undefined;
  let expectedWebPlistIdentity: string | undefined;
  let target: InstallSkillTarget | undefined;
  let force = false;
  let clearSessions = false;
  let foreground = false;
  let follow = false;
  let lines: number | undefined;
  let date: string | undefined;
  let days: number | undefined;
  let all = false;
  let since: string | undefined;
  let until: string | undefined;
  let dryRun = false;
  let includeMemory = false;
  let artifactDir: string | undefined;
  let groupBy: "model" | "channel" | "failureKind" | undefined;
  let consumerPath: string | undefined;
  let agent: string | undefined;
  let project = false;
  let check = false;
  let update = false;
  let noDocsMcp = false;
  let staleAfterMs: number | undefined;
  let json = false;
  let strict = false;
  let labelKind: "fact" | "preference" | "lesson" | undefined;
  let labelAbout: string | undefined;
  let labelScope: string | undefined;
  let propose = false;
  let limit: number | undefined;
  let cursor: string | undefined;
  let idsFile: string | undefined;
  let reason: string | undefined;
  let planPath: string | undefined;
  let curateSelect: string | undefined;
  let curateAccept: string | undefined;
  let curateReject: string | undefined;
  const curateMerges: string[] = [];
  let curateMergeFile: string | undefined;
  let allowCrossType = false;
  let ownerBackfill = false;
  let linkPeople = false;
  let tasksToNotes = false;
  let semanticReview = false;
  let tasksBefore: string | undefined;
  let captureOnly = false;
  let duplicates = false;
  let backupPath: string | undefined;
  let bundlePath: string | undefined;
  let includeExtras = false;
  let allowPending = false;
  let onConflict: "fail" | "skip" | undefined;
  let entityConflict: "target" | "source" | undefined;
  let acceptDerivedAssociationDrift = false;
  let host: string | undefined;
  let port: number | undefined;
  let theme: string | undefined;
  let loopback = false;
  let shareTailnet = false;
  let sourceId: string | undefined;
  let discover = false;
  let requireToolEnvironment = false;

  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag !== "--fallback-effort") canAssignFallbackEffort = false;
    switch (flag) {
      case "--card": {
        const value = requireValue(rest, ++i, flag);
        if (value !== "telegram" && value !== "slack" && value !== "webhook" && value !== "openai-api") throw new Error("Choose telegram, slack, webhook or openai-api for --card.");
        credentialCard = value;
        break;
      }
      case "--config":
        configPath = requireValue(rest, ++i, flag);
        break;
      case "--all":
        all = true;
        break;
      case "--since":
        since = requireValue(rest, ++i, flag);
        break;
      case "--until":
        until = requireValue(rest, ++i, flag);
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--include-memory":
        includeMemory = true;
        break;
      case "--artifact-dir":
        throw new Error("`--artifact-dir` was removed; use `--artifacts <path>`.");
      case "--artifacts":
        artifactDir = requireValue(rest, ++i, flag);
        break;
      case "--by": {
        const raw = requireValue(rest, ++i, flag);
        if (raw !== "model" && raw !== "channel" && raw !== "failureKind") {
          throw new Error("--by must be model, channel, or failureKind.");
        }
        groupBy = raw;
        break;
      }
      case "--consumer":
        consumerPath = requireValue(rest, ++i, flag);
        break;
      case "--agent":
        agent = requireValue(rest, ++i, flag);
        break;
      case "--project":
        project = true;
        break;
      case "--check":
        check = true;
        break;
      case "--update":
        update = true;
        break;
      case "--no-docs-mcp":
        noDocsMcp = true;
        break;
      case "--stale-after-ms": {
        const raw = requireValue(rest, ++i, flag);
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--stale-after-ms must be a positive integer.");
        }
        staleAfterMs = parsed;
        break;
      }
      case "--json":
        json = true;
        break;
      case "--strict":
        strict = true;
        break;
      case "--propose":
        propose = true;
        break;
      case "--kind": {
        const value = requireValue(rest, ++i, flag);
        if (value !== "fact" && value !== "preference" && value !== "lesson") throw new Error("--kind must be fact, preference, or lesson.");
        labelKind = value;
        break;
      }
      case "--about":
        labelAbout = requireValue(rest, ++i, flag);
        if (labelAbout.length > 160) throw new Error("--about exceeds 160 characters.");
        break;
      case "--scope":
        labelScope = requireValue(rest, ++i, flag);
        if (labelScope.length > 128) throw new Error("--scope exceeds 128 characters.");
        break;
      case "--limit": {
        const raw = requireValue(rest, ++i, flag);
        const parsed = Number(raw);
        const maximum = cmd === "continuations" ? 500 : positionals[0] === "curate" ? 8192 : cmd === "memory" && positionals[0] === "labels" ? 1000 : 100;
        // `curate prepare --limit 0` prepares operator merges or an owner backfill without a model pass.
        const minimum = cmd === "memory" && positionals[0] === "curate" ? 0 : 1;
        if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
          throw new Error(`--limit must be an integer between ${String(minimum)} and ${String(maximum)}.`);
        }
        limit = parsed;
        break;
      }
      case "--select": {
        const value = requireValue(rest, ++i, flag);
        const buckets = value.split(",");
        if (buckets.length > 4 || buckets.some((bucket) => !["recent", "repeated", "risky", "oldest"].includes(bucket))
          || new Set(buckets).size !== buckets.length) throw new Error("--select requires distinct recent,repeated,risky,oldest buckets.");
        curateSelect = value;
        break;
      }
      case "--cursor":
        cursor = requireValue(rest, ++i, flag).trim();
        if (cursor.length === 0 || cursor.length > 512) throw new Error("--cursor must be 1-512 characters.");
        break;
      case "--ids-file":
        idsFile = requireValue(rest, ++i, flag);
        break;
      case "--reason":
        reason = requireValue(rest, ++i, flag);
        break;
      case "--plan":
        planPath = requireValue(rest, ++i, flag);
        break;
      case "--accept":
        curateAccept = requireValue(rest, ++i, flag);
        break;
      case "--reject":
        curateReject = requireValue(rest, ++i, flag);
        break;
      case "--merge":
        curateMerges.push(requireValue(rest, ++i, flag));
        break;
      case "--merge-file":
        curateMergeFile = requireValue(rest, ++i, flag);
        break;
      case "--allow-cross-type":
        allowCrossType = true;
        break;
      case "--owner-backfill":
        ownerBackfill = true;
        break;
      case "--link-people":
        linkPeople = true;
        break;
      case "--semantic-review":
        semanticReview = true;
        break;
      case "--tasks-to-notes":
        tasksToNotes = true;
        break;
      case "--capture-only":
        captureOnly = true;
        break;
      case "--before": {
        const value = requireValue(rest, ++i, flag).trim();
        if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u.test(value)
          || !Number.isFinite(Date.parse(value))
          // Date.parse normalises an impossible calendar day (2026-02-30 → March); round-trip it instead.
          || new Date(`${value.slice(0, 10)}T00:00:00.000Z`).toISOString().slice(0, 10) !== value.slice(0, 10)) {
          throw new Error("--before requires a valid ISO date (YYYY-MM-DD) or instant.");
        }
        tasksBefore = value;
        break;
      }
      case "--duplicates":
        duplicates = true;
        break;
      case "--backup":
        backupPath = requireValue(rest, ++i, flag);
        break;
      case "--bundle":
        bundlePath = requireValue(rest, ++i, flag);
        break;
      case "--include-extras":
        includeExtras = true;
        break;
      case "--allow-pending":
        allowPending = true;
        break;
      case "--on-conflict": {
        const raw = requireValue(rest, ++i, flag).trim();
        if (raw !== "fail" && raw !== "skip") throw new Error("--on-conflict must be fail or skip.");
        onConflict = raw;
        break;
      }
      case "--entity-conflict": {
        const raw = requireValue(rest, ++i, flag).trim();
        if (raw !== "target" && raw !== "source") throw new Error("--entity-conflict must be target or source.");
        entityConflict = raw;
        break;
      }
      case "--accept-derived-association-drift":
        acceptDerivedAssociationDrift = true;
        break;
      case "--host":
        host = requireValue(rest, ++i, flag);
        break;
      case "--port": {
        const raw = requireValue(rest, ++i, flag);
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error("--port must be an integer between 0 and 65535.");
        }
        port = parsed;
        break;
      }
      case "--theme":
        theme = requireValue(rest, ++i, flag).trim();
        if (theme.length === 0) throw new Error("--theme must not be empty.");
        break;
      case "--loopback":
        loopback = true;
        break;
      case "--share-tailnet":
        shareTailnet = true;
        break;
      case "--source-id":
        sourceId = requireValue(rest, ++i, flag).trim();
        if (sourceId.length === 0) throw new Error("--source-id must not be empty.");
        break;
      case "--discover":
        discover = true;
        break;
      case "--require-tool-environment":
        requireToolEnvironment = true;
        break;
      case "--model":
        model = requireValue(rest, ++i, flag);
        break;
      case "--name": {
        name = requireValue(rest, ++i, flag).trim();
        const maxNameLength = cmd === "web"
          ? WEB_CONSOLE_NAME_MAX_CHARACTERS
          : MAX_AGENT_NAME_LENGTH;
        if (
          Array.from(name).length === 0
          || Array.from(name).length > maxNameLength
          || (cmd === "web"
            ? /[\u0000-\u001f\u007f-\u009f\u2028-\u202e]/u.test(name)
            : /[\u0000-\u001f\u007f]/u.test(name))
        ) {
          throw new Error(`--name must be 1-${String(maxNameLength)} characters on one line.`);
        }
        break;
      }
      case "--fallback-models":
        throw new Error("`--fallback-models` was removed; repeat `--fallback <ref>` instead.");
      case "--fallback": {
        const fallbackModel = requireValue(rest, ++i, flag).trim();
        if (fallbacks.some((entry) => entry.model === fallbackModel)) {
          throw new Error(`Duplicate --fallback model \`${fallbackModel}\`.`);
        }
        fallbacks.push({ model: fallbackModel });
        canAssignFallbackEffort = true;
        break;
      }
      case "--fallback-effort": {
        if (!canAssignFallbackEffort || fallbacks.length === 0) {
          throw new Error("--fallback-effort must immediately follow the --fallback it configures.");
        }
        const raw = requireValue(rest, ++i, flag);
        if (raw !== "provider-default" && !(EFFORT_LEVELS as readonly string[]).includes(raw)) {
          throw new Error(`--fallback-effort must be provider-default or ${EFFORT_LEVELS.join(", ")}.`);
        }
        if (raw !== "provider-default") {
          const current = fallbacks[fallbacks.length - 1]!;
          fallbacks[fallbacks.length - 1] = {
            ...current,
            effort: raw as EffortLevel,
          };
        }
        canAssignFallbackEffort = false;
        break;
      }
      case "--effort": {
        const raw = requireValue(rest, ++i, flag);
        if (!(EFFORT_LEVELS as readonly string[]).includes(raw)) {
          throw new Error(`--effort must be ${EFFORT_LEVELS.join(", ")}.`);
        }
        effort = raw;
        break;
      }
      case "--memory": {
        const raw = requireValue(rest, ++i, flag);
        if (raw !== "lite" && raw !== "journal" && raw !== "bujo") {
          throw new Error("--memory must be lite, journal, or bujo.");
        }
        memory = raw;
        break;
      }
      case "--background-jobs":
        backgroundJobs = true;
        break;
      case "--subagents":
        subagents = true;
        break;
      case "--background-subagents":
        backgroundSubagents = true;
        break;
      case "--unsafe-background-without-srt":
        unsafeBackgroundWithoutSrt = true;
        break;
      case "--preset":
        preset = requireValue(rest, ++i, flag);
        break;
      case "--recipe":
        // Removed init/validate alias.
        throw new Error("`--recipe` was removed; use `--preset <id>`.");
      case "--yes":
        yes = true;
        break;
      case "--auth":
        auth = true;
        break;
      case "--pi-auth-path":
        piAuthPath = requireValue(rest, ++i, flag);
        break;
      case "--api-key-stdin":
        apiKeyStdin = true;
        break;
      case "--auth-method": {
        const method = requireValue(rest, ++i, flag);
        if (method !== "oauth" && method !== "api-key") throw new Error("--auth-method must be oauth or api-key.");
        authMethod = method;
        break;
      }
      case "--with":
        withChannels = requireValue(rest, ++i, flag)
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        break;
      case "--env-file":
        envFile = requireValue(rest, ++i, flag);
        break;
      case "--controller-cli":
        controllerCliPath = requireValue(rest, ++i, flag);
        break;
      case "--agent-cwd":
        agentCwd = requireValue(rest, ++i, flag);
        break;
      case "--agent-path":
        agentPath = requireValue(rest, ++i, flag);
        break;
      case "--expected-background-snapshot":
        expectedBackgroundSnapshot = requireValue(rest, ++i, flag);
        break;
      case "--expected-managed-runtime-launch":
        expectedManagedRuntimeLaunch = requireValue(rest, ++i, flag);
        break;
      case "--expected-web-plist-identity":
        expectedWebPlistIdentity = requireValue(rest, ++i, flag);
        break;
      case "--target": {
        const raw = requireValue(rest, ++i, flag);
        if (raw !== "claude" && raw !== "codex" && raw !== "both") {
          throw new Error("--target must be claude, codex, or both.");
        }
        target = raw;
        break;
      }
      case "--force":
        force = true;
        break;
      case "--clear-sessions":
        clearSessions = true;
        break;
      case "--foreground":
        foreground = true;
        break;
      case "--follow":
        follow = true;
        break;
      // `-f` means `--follow` on logs only. Its former `start` meaning
      // (`--foreground`) is gone: `-f` on anything else is a usage error.
      case "-f":
        if (isLogs) {
          follow = true;
        } else {
          throw new Error("`-f` means `--follow` on `logs`; use `--foreground` with `start`.");
        }
        break;
      case "--date": {
        const value = requireValue(rest, ++i, flag);
        const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
        if (!match || new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toISOString().slice(0, 10) !== value) {
          throw new Error("--date must be a calendar date as YYYY-MM-DD.");
        }
        date = value;
        break;
      }
      case "--days": {
        const raw = requireValue(rest, ++i, flag);
        const parsed = Number(raw);
        if (!/^\d+$/u.test(raw) || !Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
          throw new Error("--days must be an integer between 1 and 90.");
        }
        days = parsed;
        break;
      }
      case "--lines": {
        const raw = requireValue(rest, ++i, flag);
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100_000) {
          throw new Error("--lines must be a positive integer between 1 and 100000.");
        }
        lines = parsed;
        break;
      }
      default:
        if (flag === undefined) {
          break;
        }
        if (/^-./u.test(flag)) {
          throw new Error(`Unknown flag \`${flag}\` for \`mono-agent ${command}\`.`);
        }
        // Non-dash tokens are positional arguments (e.g. `presets show <id>`).
        // Keep a lone `-` positional for compatibility; every longer dash-led
        // token must be a recognized option or a value already consumed above.
        positionals.push(flag);
        break;
    }
  }

  if (consumerPath !== undefined && cmd !== "validate" && cmd !== "runs") {
    throw new Error("--consumer is only supported for `mono-agent validate` and `mono-agent runs`.");
  }
  if (project && cmd !== "install-skill") {
    throw new Error("--project is only supported for `mono-agent install-skill`.");
  }
  if (update && cmd !== "install-skill") {
    throw new Error("--update is only supported for `mono-agent install-skill`.");
  }
  if (check && cmd !== "install-skill") {
    throw new Error("--check is only supported for `mono-agent install-skill --project`.");
  }
  if ((check || update) && cmd === "install-skill" && !project) {
    throw new Error("--check and --update require `mono-agent install-skill --project`.");
  }
  if (check && update) {
    throw new Error("Choose either --check or --update for project skills.");
  }
  if (noDocsMcp && cmd !== "install-skill") {
    throw new Error("--no-docs-mcp is only supported for `mono-agent install-skill`.");
  }

  if ((host !== undefined || port !== undefined || theme !== undefined || loopback) && cmd !== "web") {
    throw new Error("--host, --port, --theme, and --loopback are only supported for `mono-agent web`.");
  }
  if (shareTailnet && cmd !== "web") {
    throw new Error("--share-tailnet is only supported for `mono-agent web start` and `mono-agent web restart`.");
  }
  if ((sourceId !== undefined || discover || requireToolEnvironment) && cmd !== "bridge") {
    throw new Error("--source-id, --discover, and --require-tool-environment are only supported for `mono-agent bridge acp`.");
  }
  if (cmd === "bridge") {
    if (positionals.length !== 1 || positionals[0] !== "acp") {
      throw new Error("`mono-agent bridge` requires the exact subcommand `acp`, `mcp`, or `context`.");
    }
    if (discover && (sourceId !== undefined || requireToolEnvironment)) {
      throw new Error("`mono-agent bridge acp --discover` cannot be combined with --source-id or --require-tool-environment.");
    }
    if (sourceId === undefined && !discover) {
      throw new Error("`mono-agent bridge acp` requires --source-id <id>.");
    }
  }
  if (cmd === "web" && (configPath !== undefined || envFile !== undefined)) {
    throw new Error("The machine-wide `mono-agent web` console does not load an agent --config or --env-file.");
  }
  if (includeMemory && cmd !== "runs") {
    throw new Error("--include-memory is only supported for `mono-agent runs`.");
  }
  if (limit !== undefined && cmd !== "memory" && cmd !== "continuations") {
    throw new Error("--limit is only supported for `mono-agent memory` and `mono-agent continuations list`.");
  }
  if ((limit !== undefined || cursor !== undefined) && cmd === "continuations" && (positionals[0] ?? "list") !== "list") {
    throw new Error("--limit and --cursor are only supported for `mono-agent continuations list`.");
  }
  if (curateSelect !== undefined && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "prepare")) {
    throw new Error("--select requires `mono-agent memory curate prepare`.");
  }
  if (cursor !== undefined && cmd !== "continuations") {
    throw new Error("--cursor is only supported for `mono-agent continuations list`.");
  }
  if ((labelKind !== undefined || labelAbout !== undefined || labelScope !== undefined)
    && (cmd !== "memory" || positionals[0] !== "labels")) {
    throw new Error("--kind, --about, and --scope are only supported for `mono-agent memory labels`.");
  }
  if (propose && (cmd !== "memory" || positionals[0] !== "lessons")) {
    throw new Error("--propose is only supported for `mono-agent memory lessons`.");
  }
  if (strict && (cmd !== "memory" || (positionals[0] ?? "stats") !== "audit")) {
    throw new Error("--strict is only supported for `mono-agent memory audit`.");
  }
  if ((idsFile !== undefined || reason !== undefined) && (cmd !== "memory" || positionals[0] !== "forget")) {
    throw new Error("--ids-file and --reason are only supported for `mono-agent memory forget`.");
  }
  if (
    (planPath !== undefined || backupPath !== undefined)
    && (cmd !== "memory" || (positionals[0] !== "forget" && positionals[0] !== "import" && positionals[0] !== "curate"))
  ) {
    throw new Error("--plan and --backup are only supported for `mono-agent memory forget` and `mono-agent memory import`.");
  }
  if (
    (bundlePath !== undefined || includeExtras || allowPending
      || onConflict !== undefined || entityConflict !== undefined || acceptDerivedAssociationDrift)
    && (cmd !== "memory" || (positionals[0] !== "export" && positionals[0] !== "import"))
  ) {
    throw new Error(
      "--bundle, --include-extras, --allow-pending, --on-conflict, --entity-conflict, and "
      + "--accept-derived-association-drift are only supported for `mono-agent memory export` "
      + "and `mono-agent memory import`.",
    );
  }
  if (auth && cmd !== "init") {
    throw new Error("--auth is only supported for `mono-agent init`.");
  }
  if (piAuthPath !== undefined && cmd !== "auth") {
    throw new Error("--pi-auth-path is only supported for `mono-agent auth`.");
  }
  if (authMethod !== undefined && cmd !== "auth") {
    throw new Error("--auth-method is only supported for `mono-agent auth login <provider>`.");
  }
  if (apiKeyStdin && cmd !== "auth") {
    throw new Error("--api-key-stdin is only supported for `mono-agent auth login <provider>`.");
  }
  if (force && cmd === "restart") {
    throw new Error("`restart --force` was removed; use `mono-agent restart --clear-sessions`.");
  }
  if (clearSessions && cmd !== "restart") {
    throw new Error("--clear-sessions is only supported for `mono-agent restart`.");
  }
  // `--json` is uniform on the read/status surfaces only. Reject it on the
  // lifecycle/interactive commands (init, auth, start, stop, restart, logs,
  // web) rather than silently ignoring it. `doctor`/`setup` already
  // normalized to their canonical `cmd` above.
  if (json && !(JSON_CAPABLE_COMMANDS as readonly string[]).includes(cmd)) {
    throw new Error(`--json is not supported for \`mono-agent ${cmd}\`; it is available on ${JSON_CAPABLE_COMMANDS_DISPLAY}.`);
  }
  if ((controllerCliPath !== undefined || agentCwd !== undefined || agentPath !== undefined)
    && cmd !== INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND) {
    throw new Error("--controller-cli, --agent-cwd, and --agent-path are reserved for the managed launchd recovery controller.");
  }
  // `install-skill` exposes JSON only for its read-only drift check.
  if (json && cmd === "install-skill" && !(project && check)) {
    throw new Error("--json is only supported for `mono-agent install-skill --project --check`.");
  }
  // `sandbox setup`/`sandbox check` are interactive/side-effecting; only the
  // read-only `sandbox status` emits JSON.
  if (json && cmd === "sandbox" && (positionals[0] === "setup" || positionals[0] === "check")) {
    throw new Error("--json is only supported for `mono-agent sandbox status`, not setup or check.");
  }
  assertFlagCommand(credentialCard !== undefined, "--card", cmd, ["reconcile-credentials"]);
  assertFlagCommand(configPath !== undefined, "--config", cmd, [
    "init", "validate", "auth", "config", "start", "restart", "restore-settings", "reconcile-credentials", "stop", "status", "logs",
    "runs", "memory", "continuations", "jobs", INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  ]);
  assertFlagCommand(envFile !== undefined, "--env-file", cmd, [
    "init", "validate", "auth", "config", "start", "restart", "stop", "status", "logs",
    "runs", "memory", "continuations", "jobs", INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  ]);
  assertFlagCommand(name !== undefined, "--name", cmd, ["init", "web"]);
  if ((curateAccept !== undefined || curateReject !== undefined)
    && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "review")) {
    throw new Error("--accept and --reject require `mono-agent memory curate review`.");
  }
  if ((curateMerges.length > 0 || curateMergeFile !== undefined || allowCrossType)
    && (cmd !== "memory" || positionals[0] !== "curate" || (positionals[1] !== "prepare" && positionals[1] !== "review"))) {
    throw new Error("--merge, --merge-file and --allow-cross-type require `mono-agent memory curate prepare|review`.");
  }
  if (ownerBackfill && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "prepare")) {
    throw new Error("--owner-backfill requires `mono-agent memory curate prepare`.");
  }
  if (linkPeople && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "prepare" || limit !== 0)) {
    throw new Error("--link-people requires `mono-agent memory curate prepare --limit 0`.");
  }
  if (semanticReview && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "prepare" || tasksToNotes || limit === 0)) {
    throw new Error("memory_semantic_review_requires_model_prepare");
  }
  if (tasksToNotes && (cmd !== "memory" || positionals[0] !== "curate" || positionals[1] !== "prepare")) {
    throw new Error("--tasks-to-notes requires `mono-agent memory curate prepare`.");
  }
  if ((tasksBefore !== undefined || captureOnly) && !tasksToNotes) {
    throw new Error("--before and --capture-only require `mono-agent memory curate prepare --tasks-to-notes`.");
  }
  if (duplicates && (cmd !== "memory" || positionals[0] !== "entities")) {
    throw new Error("--duplicates requires `mono-agent memory entities`.");
  }
  assertFlagCommand(model !== undefined, "--model", cmd, positionals[0] === "curate" && positionals[1] === "prepare" ? ["init", "memory"] : ["init"]);
  assertFlagCommand(fallbacks.length > 0, "--fallback", cmd, ["init"]);
  assertFlagCommand(effort !== undefined, "--effort", cmd, ["init"]);
  assertFlagCommand(memory !== undefined, "--memory", cmd, ["init"]);
  assertFlagCommand(backgroundJobs, "--background-jobs", cmd, ["init"]);
  assertFlagCommand(subagents, "--subagents", cmd, ["init"]);
  assertFlagCommand(backgroundSubagents, "--background-subagents", cmd, ["init"]);
  assertFlagCommand(unsafeBackgroundWithoutSrt, "--unsafe-background-without-srt", cmd, ["init"]);
  assertFlagCommand(preset !== undefined, "--preset", cmd, ["init", "validate"]);
  assertFlagCommand(withChannels !== undefined, "--with", cmd, ["init"]);
  assertFlagCommand(yes, "--yes", cmd, ["init", "web"]);
  assertFlagCommand(dryRun, "--dry-run", cmd, positionals[0] === "curate" && positionals[1] === "prepare"
    ? ["init", "memory"] : positionals[0] === "compact" ? ["init", "web"] : ["init"]);
  assertFlagCommand(all, "--all", cmd, ["web"]);
  assertFlagCommand(since !== undefined, "--since", cmd, ["runs"]);
  assertFlagCommand(until !== undefined, "--until", cmd, ["runs"]);
  assertFlagCommand(artifactDir !== undefined, "--artifacts", cmd, ["runs"]);
  assertFlagCommand(groupBy !== undefined, "--by", cmd, ["runs"]);
  assertFlagCommand(staleAfterMs !== undefined, "--stale-after-ms", cmd, ["runs"]);
  assertFlagCommand(agent !== undefined, "--agent", cmd, ["jobs"]);
  assertFlagCommand(target !== undefined, "--target", cmd, ["install-skill"]);
  assertFlagCommand(force, "--force", cmd, ["install-skill", "restart"]);
  assertFlagCommand(foreground, "--foreground", cmd, ["start"]);
  assertFlagCommand(follow, "--follow", cmd, ["logs", "web"]);
  assertFlagCommand(lines !== undefined, "--lines", cmd, ["logs", "web"]);
  assertFlagCommand(date !== undefined, "--date", cmd, ["web"]);
  assertFlagCommand(days !== undefined, "--days", cmd, ["web"]);
  assertFlagCommand(
    expectedWebPlistIdentity !== undefined,
    "--expected-web-plist-identity",
    cmd,
    [INTERNAL_WEB_LOG_MAINTENANCE_COMMAND],
  );

  if (cmd === "web") {
    const action = positionals[0];
    if ((host !== undefined || port !== undefined || theme !== undefined || name !== undefined || loopback)
      && action !== "start" && action !== "restart" && action !== "run") {
      throw new Error("--host, --port, --theme, --name, and --loopback are only supported for `mono-agent web start`, `web restart`, or `web run`.");
    }
    if (shareTailnet && action !== "start" && action !== "restart") {
      throw new Error("--share-tailnet is only supported for `mono-agent web start` and `mono-agent web restart`; the foreground `web run` never manages a Tailscale route.");
    }
    if (json && action !== "status" && action !== "time") {
      throw new Error("--json is only supported for `mono-agent web status` and `mono-agent web time`.");
    }
    if ((date !== undefined || days !== undefined) && action !== "time") {
      throw new Error("--date and --days are only supported for `mono-agent web time`.");
    }
    if ((follow || lines !== undefined) && action !== "logs") {
      throw new Error("--follow and --lines are only supported for `mono-agent web logs`.");
    }
    if ((all || yes) && action !== "reset") {
      throw new Error("--all and --yes are only supported for `mono-agent web reset`.");
    }
  }
  const selectedFallbackModels = fallbacks.map((fallback) => fallback.model);
  if (model !== undefined && selectedFallbackModels.includes(model)) {
    throw new Error(`Primary --model \`${model}\` cannot also be a fallback.`);
  }

  return {
    command: cmd,
    ...(configPath === undefined ? {} : { configPath }),
    ...(credentialCard === undefined ? {} : { credentialCard }),
    ...(name === undefined ? {} : { name }),
    ...(model === undefined ? {} : { model }),
    ...(fallbacks.length === 0 ? {} : { fallbacks }),
    ...(effort === undefined ? {} : { effort }),
    ...(memory === undefined ? {} : { memory }),
    ...(backgroundJobs ? { backgroundJobs } : {}),
    ...(subagents ? { subagents } : {}),
    ...(backgroundSubagents ? { backgroundSubagents } : {}),
    ...(unsafeBackgroundWithoutSrt ? { unsafeBackgroundWithoutSrt } : {}),
    ...(preset === undefined ? {} : { preset }),
    ...(withChannels === undefined ? {} : { withChannels }),
    ...(yes ? { yes } : {}),
    ...(auth ? { auth } : {}),
    ...(piAuthPath === undefined ? {} : { piAuthPath }),
    ...(apiKeyStdin ? { apiKeyStdin } : {}),
    ...(authMethod === undefined ? {} : { authMethod }),
    positionals,
    ...(envFile === undefined ? {} : { envFile }),
    ...(controllerCliPath === undefined ? {} : { controllerCliPath }),
    ...(agentCwd === undefined ? {} : { agentCwd }),
    ...(agentPath === undefined ? {} : { agentPath }),
    ...(expectedBackgroundSnapshot === undefined ? {} : { expectedBackgroundSnapshot }),
    ...(expectedManagedRuntimeLaunch === undefined ? {} : { expectedManagedRuntimeLaunch }),
    ...(expectedWebPlistIdentity === undefined ? {} : { expectedWebPlistIdentity }),
    ...(target === undefined ? {} : { target }),
    force,
    ...(clearSessions ? { clearSessions } : {}),
    foreground,
    follow,
    ...(lines === undefined ? {} : { lines }),
    ...(date === undefined ? {} : { date }),
    ...(days === undefined ? {} : { days }),
    all,
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    dryRun,
    includeMemory,
    ...(artifactDir === undefined ? {} : { artifactDir }),
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(consumerPath === undefined ? {} : { consumerPath }),
    ...(staleAfterMs === undefined ? {} : { staleAfterMs }),
    ...(json ? { json } : {}),
    ...(strict ? { strict } : {}),
    ...(labelKind === undefined ? {} : { labelKind }),
    ...(labelAbout === undefined ? {} : { labelAbout }),
    ...(labelScope === undefined ? {} : { labelScope }),
    ...(propose ? { propose } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(idsFile === undefined ? {} : { idsFile }),
    ...(reason === undefined ? {} : { reason }),
    ...(planPath === undefined ? {} : { planPath }),
    ...(curateSelect === undefined ? {} : { curateSelect }),
    ...(curateAccept === undefined ? {} : { curateAccept }),
    ...(curateReject === undefined ? {} : { curateReject }),
    ...(curateMerges.length === 0 ? {} : { curateMerges }),
    ...(curateMergeFile === undefined ? {} : { curateMergeFile }),
    ...(allowCrossType ? { allowCrossType } : {}),
    ...(ownerBackfill ? { ownerBackfill } : {}),
    ...(linkPeople ? { linkPeople } : {}),
    ...(tasksToNotes ? { tasksToNotes } : {}),
    ...(semanticReview ? { semanticReview } : {}),
    ...(tasksBefore === undefined ? {} : { tasksBefore }),
    ...(captureOnly ? { captureOnly } : {}),
    ...(duplicates ? { duplicates } : {}),
    ...(backupPath === undefined ? {} : { backupPath }),
    ...(bundlePath === undefined ? {} : { bundlePath }),
    ...(includeExtras ? { includeExtras } : {}),
    ...(allowPending ? { allowPending } : {}),
    ...(onConflict === undefined ? {} : { onConflict }),
    ...(entityConflict === undefined ? {} : { entityConflict }),
    ...(acceptDerivedAssociationDrift ? { acceptDerivedAssociationDrift } : {}),
    ...(agent === undefined ? {} : { agent }),
    ...(project ? { project } : {}),
    ...(check ? { check } : {}),
    ...(update ? { update } : {}),
    ...(noDocsMcp ? { noDocsMcp } : {}),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(theme === undefined ? {} : { theme }),
    ...(shareTailnet ? { shareTailnet } : {}),
    ...(loopback ? { loopback } : {}),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(discover ? { discover } : {}),
    ...(requireToolEnvironment ? { requireToolEnvironment } : {}),
  };
}

function assertFlagCommand(
  present: boolean,
  flag: string,
  command: CliCommand,
  allowed: readonly CliCommand[],
): void {
  if (present && !allowed.includes(command)) {
    const targets = allowed.map((entry) => `\`mono-agent ${entry}\``).join(" or ");
    throw new Error(`${flag} is only supported for ${targets}.`);
  }
}

function isInternalLaunchdControllerArguments(args: readonly string[]): boolean {
  const required = ["--config", "--controller-cli", "--agent-cwd", "--agent-path"] as const;
  let index = 0;
  for (const flag of required) {
    if (args[index] !== flag
      || args[index + 1] === undefined
      || args[index + 1]!.startsWith("--")) return false;
    index += 2;
  }
  if (index === args.length) return true;
  return args[index] === "--env-file"
    && args[index + 1] !== undefined
    && !args[index + 1]!.startsWith("--")
    && index + 2 === args.length;
}

/**
 * Loads env vars from a dotenv file when it exists; already-set variables are
 * never overwritten, so exported shell variables take precedence. Returns
 * false when the file is missing or unreadable.
 */
export function loadCliEnvFile(path: string): boolean {
  try {
    process.loadEnvFile(path);
    return true;
  } catch {
    return false;
  }
}

function requireValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return value;
}

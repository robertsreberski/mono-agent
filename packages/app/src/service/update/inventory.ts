import { createHash } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  deriveLaunchdLabel,
  INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND,
  parseLaunchdManagedWorkerDefinition,
  serviceTarget,
  WEB_LAUNCHD_LABEL,
} from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import { readOwnerPrivateLaunchdPlist } from "../launchd/plist-files.js";
import type { UpdateInventory, UpdateServiceDetail, UpdateServiceEntry, UpdateServiceOwnership } from "./types.js";

/**
 * Read-only launchd roster for the update view. Ownership is proven only by
 * the canonical controller CLI recorded in each agent's private recovery
 * helper: never by version, name or path prefix. The only launchctl verb
 * used is `print`.
 */

export interface UpdateInventoryDeps {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly uid: number;
  readonly launchctl: LaunchctlRunner;
  readonly readPlist?: (path: string) => Promise<{ readonly contents: string }>;
  readonly listDirectory?: (path: string) => Promise<readonly string[]>;
  readonly canonicalPath?: (path: string) => Promise<string>;
  /**
   * The web console's recorded controller CLI. Absent until the console
   * records it in its service record; ownership stays unknown meanwhile.
   */
  readonly webControllerCli?: () => Promise<string | undefined>;
}

const AGENT_LABEL = /^com\.mono-agent\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/u;
const HELPER_LABEL = /^com\.mono-agent-maintenance\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/u;
const MAX_PLISTS = 256;
const WEB_UNKNOWN_REASON = "unknown (restart the console once with the new CLI to record it)";

interface HelperDefinition {
  readonly configPath: string;
  readonly controllerCliPath: string;
  readonly agentCwd: string;
}

export async function collectUpdateInventory(installCliPath: string, deps: UpdateInventoryDeps): Promise<UpdateInventory> {
  if (deps.platform !== "darwin") return { platform: "unsupported", services: [], details: [] };
  const listDirectory = deps.listDirectory ?? (async (path: string) => await readdir(path));
  const readPlist = deps.readPlist ?? readOwnerPrivateLaunchdPlist;
  const canonicalPath = deps.canonicalPath ?? realpath;
  const launchAgentsDir = join(deps.homeDir, "Library", "LaunchAgents");

  let names: readonly string[];
  try {
    names = await listDirectory(launchAgentsDir);
  } catch {
    names = [];
  }
  const labels = names
    .filter((name) => name.endsWith(".plist") && !name.startsWith("."))
    .map((name) => name.slice(0, -".plist".length))
    .slice(0, MAX_PLISTS);
  const agents = new Set<string>();
  for (const label of labels) {
    const agent = AGENT_LABEL.exec(label)?.[1] ?? HELPER_LABEL.exec(label)?.[1];
    if (agent !== undefined) agents.add(agent);
  }
  let ownCli: string;
  try {
    ownCli = await canonicalPath(installCliPath);
  } catch {
    ownCli = installCliPath;
  }

  const services: UpdateServiceEntry[] = [];
  const details: UpdateServiceDetail[] = [];
  for (const suffix of [...agents].sort()) {
    const label = `com.mono-agent.${suffix}`;
    const helperLabel = `com.mono-agent-maintenance.${suffix}`;
    const plistPath = join(launchAgentsDir, `${label}.plist`);
    const helperPath = join(launchAgentsDir, `${helperLabel}.plist`);
    const id = serviceId(label);
    const hasMain = labels.includes(label);
    const hasHelper = labels.includes(helperLabel);
    const loaded = await loadedState(deps, label);

    let ownership: UpdateServiceOwnership = "unknown";
    let reason: string;
    let helper: HelperDefinition | undefined;
    if (!hasHelper) {
      reason = "no recovery helper records this agent's controller CLI";
    } else {
      helper = await readHelper(readPlist, helperPath, helperLabel);
      if (helper === undefined) {
        reason = "the recovery helper plist is unreadable or malformed";
      } else if (deriveLaunchdLabel(helper.configPath) !== label) {
        reason = "the recovery helper does not belong to this agent";
        helper = undefined;
      } else {
        ({ ownership, reason } = await classifyController(helper.controllerCliPath, ownCli, canonicalPath));
        if (loaded.definitionConfigPath !== undefined && loaded.definitionConfigPath !== helper.configPath) {
          ownership = "unknown";
          reason = "the loaded definition differs from the plist on disk; restart the agent once to reconcile";
        }
      }
    }
    if (!hasMain) reason = `${reason}; the agent LaunchAgent plist is missing`;
    services.push({
      id,
      kind: "agent",
      displayName: suffix.replace(/-[0-9a-f]{8}$/u, "") || "agent",
      ownership,
      ownershipReason: reason,
      loaded: loaded.loaded,
      runningBuild: { state: "unknown", reason: "build_identity_unavailable" },
    });
    details.push({
      id,
      label,
      plistPath,
      ...(helper === undefined
        ? {}
        : { controllerCliPath: helper.controllerCliPath, configPath: helper.configPath, cwd: helper.agentCwd }),
    });
  }

  if (labels.includes(WEB_LAUNCHD_LABEL)) {
    const id = serviceId(WEB_LAUNCHD_LABEL);
    const recorded = await deps.webControllerCli?.().catch(() => undefined);
    const classified = recorded === undefined
      ? { ownership: "unknown" as const, reason: WEB_UNKNOWN_REASON }
      : await classifyController(recorded, ownCli, canonicalPath);
    services.push({
      id,
      kind: "web-console",
      displayName: "Web console",
      ownership: classified.ownership,
      ownershipReason: classified.reason,
      loaded: (await loadedState(deps, WEB_LAUNCHD_LABEL)).loaded,
      runningBuild: { state: "unknown", reason: "build_identity_unavailable" },
    });
    details.push({
      id,
      label: WEB_LAUNCHD_LABEL,
      plistPath: join(launchAgentsDir, `${WEB_LAUNCHD_LABEL}.plist`),
      ...(recorded === undefined ? {} : { controllerCliPath: recorded }),
    });
  }
  return { platform: "launchd", services, details };
}

/** Stable, path-free id for HTTP consumers. */
function serviceId(label: string): string {
  return `svc_${createHash("sha256").update(`mono-agent.update-service.v1\0${label}`).digest("hex").slice(0, 16)}`;
}

async function classifyController(
  controllerCliPath: string,
  ownCli: string,
  canonicalPath: (path: string) => Promise<string>,
): Promise<{ readonly ownership: UpdateServiceOwnership; readonly reason: string }> {
  if (!isAbsolute(controllerCliPath)) return { ownership: "unknown", reason: "the recorded controller CLI is not absolute" };
  let canonical: string;
  try {
    canonical = await canonicalPath(controllerCliPath);
  } catch {
    return { ownership: "unknown", reason: "the recorded controller CLI no longer exists" };
  }
  return canonical === ownCli
    ? { ownership: "owned", reason: "controlled by this install's CLI" }
    : { ownership: "managed-elsewhere", reason: "controlled by a different mono-agent install" };
}

async function loadedState(
  deps: UpdateInventoryDeps,
  label: string,
): Promise<{ readonly loaded: boolean | null; readonly definitionConfigPath?: string }> {
  try {
    const printed = await deps.launchctl(["print", serviceTarget(label, deps.uid)]);
    if (printed.code === 0) {
      const definition = parseLaunchdManagedWorkerDefinition(printed.stdout);
      return { loaded: true, ...(definition === undefined ? {} : { definitionConfigPath: definition.configPath }) };
    }
    // launchctl exits 113 for a service that is not bootstrapped.
    return { loaded: printed.code === 113 ? false : null };
  } catch {
    return { loaded: null };
  }
}

async function readHelper(
  readPlist: (path: string) => Promise<{ readonly contents: string }>,
  path: string,
  label: string,
): Promise<HelperDefinition | undefined> {
  let contents: string;
  try {
    contents = (await readPlist(path)).contents;
  } catch {
    return undefined;
  }
  return parseHelperPlist(contents, label);
}

/** Strict parse of the helper plist shape written by buildLaunchdMaintenancePlistXml. */
function parseHelperPlist(contents: string, label: string): HelperDefinition | undefined {
  const plistLabel = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/u.exec(contents)?.[1];
  if (plistLabel === undefined || unescapeXml(plistLabel) !== label) return undefined;
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(contents)?.[1];
  if (block === undefined) return undefined;
  const items = block.trim().length === 0 ? [] : block.trim().split(/\s*\n\s*/u);
  const args: string[] = [];
  for (const item of items) {
    const value = /^<string>([^<]*)<\/string>$/u.exec(item)?.[1];
    if (value === undefined) return undefined;
    args.push(unescapeXml(value));
  }
  const command = args.indexOf(INTERNAL_LAUNCHD_LOG_MAINTENANCE_COMMAND);
  if (command < 0) return undefined;
  const flags = ["--config", "--controller-cli", "--agent-cwd", "--agent-path", "--expected-managed-runtime-launch"];
  const values: string[] = [];
  let index = command + 1;
  for (const flag of flags) {
    if (args[index] !== flag || args[index + 1] === undefined) return undefined;
    values.push(args[index + 1]!);
    index += 2;
  }
  if (args[index] === "--env-file") index += 2;
  if (index !== args.length) return undefined;
  const [configPath, controllerCliPath, agentCwd] = values as [string, string, string];
  if (![configPath, controllerCliPath, agentCwd].every((path) => isAbsolute(path) && !/[\u0000-\u001f\u007f]/u.test(path))) {
    return undefined;
  }
  return { configPath, controllerCliPath, agentCwd };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, "\"")
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

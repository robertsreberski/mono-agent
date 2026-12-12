import { createHmac } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseEnv } from "node:util";

import { readCompactionPreviewCredential, type DiscoveredCompactionPreviewCredential } from "@mono-agent/channel-operator/client";
import { isCompactionOperationId, isLoopbackHost } from "@mono-agent/contracts";
import { listTraceSources, mergeTraceSources, type TraceSourceListItem } from "@mono-agent/observability";

import {
  ACP_BRIDGE_DISCOVERY_SCHEMA,
  ACP_BRIDGE_SOURCE_SCHEMA,
  ACP_BRIDGE_VERSION,
  ACP_PROTOCOL_VERSION,
  type AcpBridgeDiscovery,
  type AcpBridgeSourceDescriptor,
} from "./contracts.js";

const BACKGROUND_SNAPSHOT_SCHEMA = "mono-agent.background-snapshot.v1";
const MAX_LOCAL_CONFIGURATION_BYTES = 1024 * 1024;

export interface DiscoverOperatorAgentsOptions {
  readonly registryDirs?: readonly string[];
  readonly staleAfterMs?: number;
  /** Include stopped manifests for the web console's offline-agent projection. */
  readonly includeStopped?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type DiscoverAcpBridgeAgentsOptions = Omit<DiscoverOperatorAgentsOptions, "includeStopped">;

export interface DiscoveredOperatorAgent {
  readonly source: TraceSourceListItem;
  readonly baseUrl?: string;
  /** @deprecated Legacy forwarding to older agents only; remove after one published release. */
  readonly apiKey?: string;
  readonly processJobsBearer?: string;
  /** For explicitly bound custom hosts; built-in discovery uses the instance proof below. */
  readonly compactionPreviewBearer?: string;
  readonly compactionPreviewCredential?: DiscoveredCompactionPreviewCredential;
}

export function defaultTraceRegistryDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env.MONO_AGENT_TRACE_REGISTRY_DIR?.trim();
  return resolve(override === undefined || override.length === 0
    ? resolve(homedir(), ".mono-agent", "trace-sources")
    : override);
}

export async function discoverOperatorAgents(
  options: DiscoverOperatorAgentsOptions = {},
): Promise<readonly DiscoveredOperatorAgent[]> {
  return await discoverOperators(options, false);
}

/** Browser-console server only; ACP, peer tools and CLI discovery never read this credential. */
export async function discoverWebOperatorAgents(options: DiscoverOperatorAgentsOptions): Promise<readonly DiscoveredOperatorAgent[]> {
  return await discoverOperators(options, true);
}

async function discoverOperators(options: DiscoverOperatorAgentsOptions, includePrivatePreview: boolean): Promise<readonly DiscoveredOperatorAgent[]> {
  const env = options.env ?? process.env;
  const registries = await listDiscoveryRegistries(options, env);
  const sources = mergeTraceSources(...registries.map(registry => registry.sources));
  return Promise.all(sources
    .filter((source) => options.includeStopped === true || source.health !== "stopped")
    .map(async (source): Promise<DiscoveredOperatorAgent> => {
      // A stopped source supplies identity only, never endpoint authority.
      if (source.health === "stopped") return { source };
      const baseUrl = operatorBaseUrlFromMetadata(source.metadata);
      const apiKey = baseUrl === undefined ? undefined : await resolveOperatorApiKey(source, env);
      const processJobsBearer = baseUrl === undefined ? undefined : await resolveOwnerBearer(source, "processJobs");
      const compactionPreviewCredential = !includePrivatePreview || baseUrl === undefined ? undefined : await discoverPreviewCredential(registries, source, baseUrl);
      return {
        source,
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(processJobsBearer === undefined ? {} : { processJobsBearer }),
        ...(compactionPreviewCredential === undefined ? {} : { compactionPreviewCredential }),
      };
    }));
}

function previewInstance(source: TraceSourceListItem): unknown {
  return record(record(source.metadata?.channels)?.tui)?.compactionPreviewInstance;
}

async function discoverPreviewCredential(registries: Awaited<ReturnType<typeof listDiscoveryRegistries>>, source: TraceSourceListItem, baseUrl: string) {
  const instance = previewInstance(source), { pid, startedAt, sourceId } = source;
  if (source.health !== "running" || !isCompactionOperationId(instance) || pid === undefined) return;
  for (const registry of registries) {
    // Never use a location supplied by trace metadata. A mirror is an authority
    // only for exactly the selected live source, instance and endpoint.
    if (!registry.sources.some(candidate => candidate.health === "running" && candidate.sourceId === sourceId
      && candidate.pid === pid && candidate.startedAt === startedAt && previewInstance(candidate) === instance
      && operatorBaseUrlFromMetadata(candidate.metadata) === baseUrl)) continue;
    const proof = await readCompactionPreviewCredential(registry.registryDir, { sourceId, pid, startedAt, baseUrl, instance });
    if (proof) return proof;
  }
}

async function resolveOwnerBearer(source: TraceSourceListItem, kind: "processJobs"): Promise<string | undefined> {
  const channels = record(source.metadata?.channels);
  const tui = record(channels?.tui);
  const owner = record(tui?.[kind]);
  if (tui?.kind !== "running" || typeof owner?.stateDir !== "string" || !isAbsolute(owner.stateDir)) {
    return undefined;
  }
  const secretPath = resolve(owner.stateDir, "process-jobs-secret");
  try {
    const info = await lstat(secretPath);
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size <= 0 || info.size > 256
      || (currentUid !== undefined && info.uid !== currentUid)
      || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) return undefined;
    const handle = await open(
      secretPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    let value: string;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size
        || opened.nlink !== 1 || (currentUid !== undefined && opened.uid !== currentUid)
        || (process.platform !== "win32" && (opened.mode & 0o077) !== 0)) return undefined;
      value = (await handle.readFile({ encoding: "utf8" })).trim();
    } finally {
      await handle.close();
    }
    const secret = Buffer.from(value, "base64url");
    if (secret.byteLength !== 32 || secret.toString("base64url") !== value) return undefined;
    return createHmac("sha256", secret)
      .update("mono-agent-process-job-operator-v1")
      .digest("base64url");
  } catch {
    return undefined;
  }
}

/**
 * Discover local mono-agent ACP targets without exposing operator credentials,
 * endpoint details, configuration paths, or trace metadata.
 */
export async function discoverAcpBridgeAgents(
  options: DiscoverAcpBridgeAgentsOptions = {},
): Promise<AcpBridgeDiscovery> {
  const env = options.env ?? process.env;
  const sources = await discoverTraceSources(options, env);
  return {
    schema: ACP_BRIDGE_DISCOVERY_SCHEMA,
    bridgeVersion: ACP_BRIDGE_VERSION,
    protocolVersion: ACP_PROTOCOL_VERSION,
    sources: await Promise.all(sources
      .filter((source) => source.health !== "stopped")
      .map(async (source) => buildAcpSourceDescriptor(source))),
  };
}

interface PublishedAcpBridgeMetadata {
  readonly bridgeVersion: number;
  readonly protocolVersion: number;
  readonly installedVersion: string;
  readonly workspacePath: string;
}

async function buildAcpSourceDescriptor(
  source: TraceSourceListItem,
): Promise<AcpBridgeSourceDescriptor> {
  const warnings: string[] = [];
  const published = publishedAcpBridgeMetadata(source.metadata);
  const operatorAvailable = operatorBaseUrlFromMetadata(source.metadata) !== undefined;
  const workspacePath = await canonicalPath(
    published?.workspacePath ?? await fallbackWorkspacePath(source),
  );

  if (published === undefined) warnings.push("bridge_metadata_missing_or_invalid");
  if (published !== undefined && published.bridgeVersion !== ACP_BRIDGE_VERSION) {
    warnings.push("bridge_version_unsupported");
  }
  if (published !== undefined && published.protocolVersion !== ACP_PROTOCOL_VERSION) {
    warnings.push("protocol_version_unsupported");
  }
  if (!operatorAvailable) warnings.push("operator_endpoint_unavailable");
  if (published === undefined) warnings.push("workspace_resolved_from_configuration");

  return {
    schema: ACP_BRIDGE_SOURCE_SCHEMA,
    bridgeVersion: published?.bridgeVersion ?? 0,
    protocolVersion: published?.protocolVersion ?? 0,
    installedVersion: published?.installedVersion ?? "unknown",
    sourceId: source.sourceId,
    label: source.label,
    health: source.health,
    compatible: published !== undefined
      && published.bridgeVersion === ACP_BRIDGE_VERSION
      && published.protocolVersion === ACP_PROTOCOL_VERSION
      && operatorAvailable,
    workspace: { path: workspacePath, owner: "agent" },
    ownership: {
      configuration: "agent",
      workspace: "agent",
      mcp: "agent",
    },
    constraints: {
      promptContent: ["text", "resource_link"],
      clientMcp: false,
      clientFilesystem: false,
      clientTerminal: false,
      attachments: false,
      additionalDirectories: false,
    },
    warnings,
  };
}

function publishedAcpBridgeMetadata(
  metadata: Record<string, unknown> | undefined,
): PublishedAcpBridgeMetadata | undefined {
  const channels = record(metadata?.channels);
  const tui = record(channels?.tui);
  const acp = record(tui?.acpBridge);
  if (
    acp?.schema !== ACP_BRIDGE_SOURCE_SCHEMA
    || typeof acp.bridgeVersion !== "number"
    || !Number.isSafeInteger(acp.bridgeVersion)
    || acp.bridgeVersion < 1
    || typeof acp.protocolVersion !== "number"
    || !Number.isSafeInteger(acp.protocolVersion)
    || acp.protocolVersion < 1
    || typeof acp.installedVersion !== "string"
    || acp.installedVersion.trim().length === 0
    || typeof acp.workspacePath !== "string"
    || !isAbsolute(acp.workspacePath)
  ) return undefined;
  return {
    bridgeVersion: acp.bridgeVersion,
    protocolVersion: acp.protocolVersion,
    installedVersion: acp.installedVersion,
    workspacePath: resolve(acp.workspacePath),
  };
}

async function fallbackWorkspacePath(source: TraceSourceListItem): Promise<string> {
  if (source.configPath !== undefined) {
    try {
      const parsed = JSON.parse(await readOwnerRegularFile(source.configPath)) as {
        runtime?: { readonly workspace?: unknown };
      };
      const configured = parsed.runtime?.workspace;
      if (typeof configured === "string" && configured.trim().length > 0) {
        return resolve(dirname(source.configPath), configured);
      }
      return dirname(resolve(source.configPath));
    } catch {
      return dirname(resolve(source.configPath));
    }
  }
  return dirname(resolve(source.artifactDir));
}

async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

async function discoverTraceSources(
  options: DiscoverOperatorAgentsOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly TraceSourceListItem[]> {
  return mergeTraceSources(...(await listDiscoveryRegistries(options, env)).map(registry => registry.sources));
}

async function listDiscoveryRegistries(options: DiscoverOperatorAgentsOptions, env: Readonly<Record<string, string | undefined>>) {
  return await Promise.all(normalizeRegistryDirs(options.registryDirs, env).map(async (registryDir) => listTraceSources({
    registryDir,
    ...(options.staleAfterMs === undefined ? {} : { staleAfterMs: options.staleAfterMs }),
  })));
}

export function operatorBaseUrlFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  const channels = record(metadata?.channels);
  const operator = record(channels?.tui);
  if (operator?.kind !== "running" || typeof operator.baseUrl !== "string") return undefined;
  return isTrustedOperatorBaseUrl(operator.baseUrl) ? operator.baseUrl.replace(/\/+$/u, "") : undefined;
}

/** Only loopback operator endpoints are trusted; manifests are local files but not an SSRF authority. */
export function isTrustedOperatorBaseUrl(value: string): boolean {
  if (value.trim().length === 0) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:")
      && isLoopbackHost(url.hostname)
      && url.username.length === 0
      && url.password.length === 0;
  } catch {
    return false;
  }
}

// One-release compatibility: extract ONLY the legacy operator key, never other dotenv values.
// Remove this extraction and client header forwarding after one published release.
async function resolveOperatorApiKey(
  source: TraceSourceListItem,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  if (source.configPath !== undefined) {
    // Managed workers publish only the path/fingerprint of their selected
    // dotenv. Read the one exact key locally; never copy secret values into the
    // trace registry or browser-facing agent metadata.
    const dotenvPath = dotenvPathFromMetadata(source);
    if (dotenvPath !== undefined) {
      const fromDotenv = await readDotenvOperatorApiKey(dotenvPath);
      if (fromDotenv !== undefined) return fromDotenv;
    }

    try {
      const parsed = JSON.parse(await readOwnerRegularFile(source.configPath)) as { tui?: { apiKey?: unknown } };
      const key = typeof parsed.tui?.apiKey === "string" ? parsed.tui.apiKey.trim() : "";
      if (key.length > 0) return key;
    } catch {
      // A missing or unreadable source key can still use the shared ambient key.
    }
  }
  const fromEnv = env.MONO_AGENT_TUI_API_KEY?.trim();
  return fromEnv === undefined || fromEnv.length === 0 ? undefined : fromEnv;
}

function dotenvPathFromMetadata(source: TraceSourceListItem): string | undefined {
  if (source.configPath === undefined) return undefined;
  const snapshot = record(source.metadata?.backgroundSnapshot);
  if (
    snapshot?.schema !== BACKGROUND_SNAPSHOT_SCHEMA
    || typeof snapshot.configPath !== "string"
    || typeof snapshot.configFingerprint !== "string"
    || typeof snapshot.dotenvPath !== "string"
    || typeof snapshot.dotenvFingerprint !== "string"
    || snapshot.configFingerprint.length === 0
    || snapshot.dotenvFingerprint.length === 0
    || !isAbsolute(snapshot.configPath)
    || !isAbsolute(snapshot.dotenvPath)
    || resolve(snapshot.configPath) !== resolve(source.configPath)
  ) return undefined;
  return resolve(snapshot.dotenvPath);
}

async function readDotenvOperatorApiKey(path: string): Promise<string | undefined> {
  try {
    const parsed = parseEnv(await readOwnerRegularFile(path));
    const key = parsed.MONO_AGENT_TUI_API_KEY?.trim();
    return key === undefined || key.length === 0 ? undefined : key;
  } catch {
    // Discovery is best effort. A keyed agent will surface as unavailable
    // rather than weakening the local-file checks or leaking parser details.
    return undefined;
  }
}

async function readOwnerRegularFile(path: string): Promise<string> {
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const info = await handle.stat();
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (!info.isFile() || (currentUid !== undefined && info.uid !== currentUid)) {
      throw new Error("Local agent configuration is not an owner-owned regular file.");
    }
    if (info.size > MAX_LOCAL_CONFIGURATION_BYTES) {
      throw new Error("Local agent configuration exceeds its size limit.");
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close();
  }
}

function normalizeRegistryDirs(
  values: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const requested = values !== undefined && values.length > 0 ? values : [defaultTraceRegistryDir(env)];
  return [...new Set(requested.map((value) => resolve(value)))];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

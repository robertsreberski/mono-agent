import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import process from "node:process";

import { readBoundedClosureFile, readVerifiedClosureEntrypoint } from "../managed-runtime/managed-runtime-maintenance-entry.js";
import { readBoundedOwnerOnlyFile } from "../../durable-state/private-files.js";
// Constants only: nothing heavy loads before verification.
import { AGENT_RUNTIME_NAMESPACE, UPDATE_RUNNER_RUNTIME_NAMESPACE } from "../managed-runtime/types.js";
// Side-effect free: verification runs before the authenticated closure's graph loads.
import { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "./apply-runner-entry-file.js";
import type { UpdaterRunnerLaunch } from "./apply-updater.js";

/**
 * The updater runner's own launch proof. It is deliberately distinct from the
 * maintenance helper's proof: each entrypoint is authenticated by a proof that
 * names its own bytes, never by another file's proof.
 */
const RUNNER_LAUNCH_SCHEMA = "mono-agent.update-apply-runner-launch.v1";
const MAX_PROOF_BYTES = 1024;
const MAX_MARKER_BYTES = 16 * 1024;
const RUNNER_MANIFEST_PATH = `node_modules/@mono-agent/app/dist/${UPDATE_APPLY_RUNNER_ENTRY_FILE}`;

interface RunnerLaunchProof {
  readonly schema: typeof RUNNER_LAUNCH_SCHEMA;
  readonly markerSha256: string;
  readonly runnerEntrySha256: string;
  readonly installedAt: string;
}

const SHA256 = /^[0-9a-f]{64}$/u;
/** Declared by a runner entry whose own verifier accepts the isolated `update-runner` namespace. */
const ISOLATED_RUNTIME_CAPABILITY = "isolated-runtime-1";

/** Fixed, path-free refusal before admission when the install's runner predates its isolated runtime. */
export const UPDATE_RUNNER_INCOMPATIBLE_DETAIL = "This install's updater does not support an isolated runtime. The update did not start. "
  + "Update it from a terminal on the host with the install's own CLI.";

export class UpdateRunnerIncompatibleError extends Error {
  constructor() {
    super(UPDATE_RUNNER_INCOMPATIBLE_DETAIL);
    this.name = "UpdateRunnerIncompatibleError";
  }
}

/** Capabilities declared in authenticated runner entry bytes (none for an older entry). */
function runnerCapabilities(entry: Buffer): readonly string[] {
  const declarations = [...entry.toString("utf8").matchAll(/^\/\/ mono-agent-update-runner-capabilities: (.*)$/gmu)];
  const list = declarations[0]?.[1];
  if (declarations.length !== 1 || list === undefined || !/^[a-z0-9]+(?:-[a-z0-9]+)+(?: [a-z0-9]+(?:-[a-z0-9]+)+)*$/u.test(list)) return [];
  return list.split(" ");
}

export function encodeRunnerLaunchProof(proof: RunnerLaunchProof): string {
  return Buffer.from(JSON.stringify(proof), "utf8").toString("base64url");
}

export function decodeRunnerLaunchProof(encoded: string): RunnerLaunchProof {
  if (encoded.length === 0 || encoded.length > MAX_PROOF_BYTES * 2 || !/^[0-9A-Za-z_-]+$/u.test(encoded)) {
    throw new Error("The updater runner launch proof is malformed.");
  }
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.length === 0 || bytes.length > MAX_PROOF_BYTES || bytes.toString("base64url") !== encoded) {
    throw new Error("The updater runner launch proof is malformed.");
  }
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")) as unknown; } catch {
    throw new Error("The updater runner launch proof is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("The updater runner launch proof has an invalid schema.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = ["installedAt", "markerSha256", "runnerEntrySha256", "schema"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])
    || record.schema !== RUNNER_LAUNCH_SCHEMA
    || typeof record.markerSha256 !== "string" || !SHA256.test(record.markerSha256)
    || typeof record.runnerEntrySha256 !== "string" || !SHA256.test(record.runnerEntrySha256)
    || typeof record.installedAt !== "string" || !Number.isFinite(Date.parse(record.installedAt))
    || new Date(Date.parse(record.installedAt)).toISOString() !== record.installedAt) {
    throw new Error("The updater runner launch proof has an invalid schema.");
  }
  return record as unknown as RunnerLaunchProof;
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The closure manifest must list the runner entry as a regular file with exactly these bytes. */
function assertManifestListsRunner(manifest: Buffer, runnerSha256: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(manifest.toString("utf8")) as unknown; } catch {
    throw new Error("The managed runtime closure manifest is not valid JSON.");
  }
  const entries = (parsed as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) throw new Error("The managed runtime closure manifest is malformed.");
  const matches = entries.filter((entry: unknown) =>
    typeof entry === "object" && entry !== null && (entry as { path?: unknown }).path === RUNNER_MANIFEST_PATH);
  if (matches.length !== 1 || (matches[0] as { type?: unknown }).type !== "file"
    || (matches[0] as { sha256?: unknown }).sha256 !== runnerSha256) {
    throw new Error("The managed runtime closure does not contain the expected updater runner.");
  }
}

/**
 * Verify the running entry against its proof before any heavy import or
 * launchd/journal access. New runners live only in the dedicated
 * `update-runner` namespace; a runner an earlier build recorded inside
 * `agent-app` (a move's resume relaunches its first attempt's runner) is still
 * accepted under exactly the same proof rules unless `isolatedOnly` is set.
 * `isolatedOnly` (a new runner, before admission) also requires the
 * authenticated entry bytes to declare that the runner itself can verify in
 * `update-runner`; an older entry would refuse its own launch after admission.
 */
export async function verifyRunnerLaunch(input: {
  readonly currentEntrypointPath: string;
  readonly launchProof: string;
  readonly homeDir?: string;
  /** Refuse a legacy `agent-app` runner (set when a new runner is materialized). */
  readonly isolatedOnly?: boolean;
}): Promise<void> {
  const proof = decodeRunnerLaunchProof(input.launchProof);
  const verified = await readVerifiedClosureEntrypoint({
    entryFile: UPDATE_APPLY_RUNNER_ENTRY_FILE,
    entrySha256: proof.runnerEntrySha256,
    markerSha256: proof.markerSha256,
    installedAt: proof.installedAt,
    currentEntrypointPath: input.currentEntrypointPath,
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    label: "updater runner entry",
    namespaces: input.isolatedOnly === true
      ? [UPDATE_RUNNER_RUNTIME_NAMESPACE]
      : [UPDATE_RUNNER_RUNTIME_NAMESPACE, AGENT_RUNTIME_NAMESPACE],
  });
  assertManifestListsRunner(verified.manifest, proof.runnerEntrySha256);
  if (input.isolatedOnly === true && !runnerCapabilities(verified.entry).includes(ISOLATED_RUNTIME_CAPABILITY)) {
    throw new UpdateRunnerIncompatibleError();
  }
}

/**
 * Materialize (or reuse, or repair) the immutable runner closure from the
 * install's currently attested CLI in the dedicated `update-runner` namespace
 * and derive the runner launch from it. Nothing in an already running service
 * needs to carry the runner, and no agent, console or helper pin is touched.
 * Every update and first-move admission (CLI and console) comes here.
 */
export async function materializeRunnerLaunch(input: {
  /** The install's own CLI whose closure the runner runs. */
  readonly currentCliPath: string;
  readonly homeDir?: string;
}): Promise<UpdaterRunnerLaunch> {
  // Loaded only here: the runner entry imports this module before it verifies itself.
  const { ensureUpdateRunnerRuntime } = await import("../managed-runtime/background-runtime.js");
  const runtime = await ensureUpdateRunnerRuntime({
    currentCliPath: input.currentCliPath,
    nodePath: process.execPath,
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
  });
  const entryPath = join(dirname(runtime.cliPath), UPDATE_APPLY_RUNNER_ENTRY_FILE);
  const markerText = await readBoundedOwnerOnlyFile(
    join(runtime.installRoot, ".mono-agent-runtime.json"),
    MAX_MARKER_BYTES,
    "Managed runtime marker",
  );
  const marker = JSON.parse(markerText) as { installedAt?: unknown };
  if (typeof marker.installedAt !== "string") throw new Error("The managed runtime marker has no installation time.");
  // Bounded, no-follow, stable read (the same rule the verification below applies).
  const entry = await readBoundedClosureFile(entryPath);
  const launchProof = encodeRunnerLaunchProof({
    schema: RUNNER_LAUNCH_SCHEMA,
    markerSha256: sha256(markerText),
    runnerEntrySha256: sha256(entry),
    installedAt: marker.installedAt,
  });
  // Prove the result exactly as the runner will before anything is submitted.
  await verifyRunnerLaunch({
    currentEntrypointPath: entryPath,
    launchProof,
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir }),
    isolatedOnly: true,
  });
  return { nodePath: runtime.nodePath, entryPath, launchProof };
}

import { resolve } from "node:path";

import {
  MAX_CRON_OPERATOR_CONVERSATION_ID_BYTES,
  MAX_CRON_OPERATOR_EXPRESSION_BYTES,
  MAX_CRON_OPERATOR_JOB_ID_BYTES,
  MAX_CRON_OPERATOR_JOBS,
  MAX_CRON_OPERATOR_TIMEZONE_BYTES,
  fieldSpecMappings,
  layerJsonOntoEnv,
  normalizeOptionalString,
  readBoolean,
  readInteger,
  readJsonSection,
  readSettingsJson,
} from "@mono-agent/contracts";
import type { JsonEnvFieldSpec, SettingsJson } from "@mono-agent/contracts";

import { validateCronExpression } from "./cron-expression.js";
import { loadCronJobsFromDirectory, parseCronFolderJobs } from "./jobs-dir.js";
import {
  normalizeCronPreflightArgv,
  normalizeCronPreflightTimeoutMs,
  parseCronPreflightArgvJson,
  parseCronPreflightTimeoutMs,
} from "./preflight.js";
import { CronAdapterError, type CronJob } from "./scheduler.js";

export interface CronJobConfig {
  readonly id: string;
  readonly enabled: boolean;
  readonly expression: string;
  readonly timezone: string;
  readonly prompt: string;
  readonly conversationId?: string;
  readonly maxRunMs?: number;
  readonly notify?: boolean;
  readonly notifyConversationId?: string;
  /** Cooldown in hours for provider-exhaustion failure notices on notify jobs. */
  readonly notifyFailureCooldownHours?: number;
  /** Per-job runtime model override (e.g. `claude:claude-opus-4-8`). Validated by the app. */
  readonly model?: string;
  /** Per-job reasoning effort override (e.g. `high`). Validated by the app. */
  readonly effort?: string;
  /**
   * Deterministic argv gate evaluated before the responder. A non-empty array
   * of argument strings (never a shell command line); absent means no gate.
   */
  readonly preflight?: readonly string[];
  /** How long the preflight executor may take before the job fails open. Default 5000, cap 60000. */
  readonly preflightTimeoutMs?: number;
}

export interface CronAdapterConfig {
  readonly jobs: readonly CronJobConfig[];
  /** Administrative operator mutations are opt-in and default off. */
  readonly operatorActionsEnabled?: boolean;
}

export type RedactedCronAdapterConfig = CronAdapterConfig;

/** Host-owned verification hook. Return sorted Markdown names and verified bytes, or throw to refuse the binding. */
export type CronFolderReader = (binding: { readonly path: string; readonly explicit: boolean }) => Promise<
  readonly { readonly name: string; readonly bytes: Uint8Array }[]
>;

export interface LoadCronAdapterConfigInput {
  readonly env: Record<string, string | undefined>;
  readonly json?: SettingsJson;
  readonly jsonPath?: string;
  /** Base directory the cron jobs folder resolves against (usually the app cwd). */
  readonly cwd?: string;
  /** Overrides the cron jobs folder; defaults to `cron.dir` / `MONO_AGENT_CRON_DIR` / `cron`. */
  readonly dir?: string;
  /** When supplied, the adapter parses these bytes and never opens the folder itself. */
  readonly readFolder?: CronFolderReader;
}

const DEFAULT_JOB_ID = "default";
const DEFAULT_TIMEZONE = "UTC";
const DEFAULT_CRON_DIR = "cron";

/** Public cron/operator identities stay bounded so overview pages have a hard wire ceiling. */
export const MAX_CRON_JOBS = MAX_CRON_OPERATOR_JOBS;
export const MAX_CRON_JOB_ID_BYTES = MAX_CRON_OPERATOR_JOB_ID_BYTES;
export const MAX_CRON_EXPRESSION_BYTES = MAX_CRON_OPERATOR_EXPRESSION_BYTES;
export const MAX_CRON_TIMEZONE_BYTES = MAX_CRON_OPERATOR_TIMEZONE_BYTES;
export const MAX_CRON_CONVERSATION_ID_BYTES = MAX_CRON_OPERATOR_CONVERSATION_ID_BYTES;

const invalidConfig = (message: string, details?: Record<string, unknown>): CronAdapterError =>
  new CronAdapterError("invalid_config", message, details);

export async function loadCronAdapterConfig(input: LoadCronAdapterConfigInput): Promise<CronAdapterConfig> {
  const json = input.json ?? (input.jsonPath === undefined ? {} : (await readSettingsJson(input.jsonPath)).json);
  const configJobs = loadConfigJobs(json, input.env);
  const directoryJobs = (await loadDirectoryJobs(json, input)).map(({ job }) => job);
  const layered = layerCronJsonOntoEnv(json, input.env);
  const operatorActionsEnabled = readBoolean(
    layered.MONO_AGENT_CRON_OPERATOR_ACTIONS_ENABLED,
    "MONO_AGENT_CRON_OPERATOR_ACTIONS_ENABLED",
    false,
    invalidConfig,
  );
  try {
    const jobs = mergeJobs(configJobs, directoryJobs);
    assertCronOperatorWireBounds(jobs);
    return { jobs, operatorActionsEnabled };
  } catch (error) {
    if (input.readFolder !== undefined && directoryJobs.length > 0) {
      // Preserve the adapter diagnostic when the inline config already fails
      // on its own. Only the combined/folder error needs folder redaction.
      assertCronOperatorWireBounds(mergeJobs(configJobs, []));
      throw invalidConfig(error instanceof CronAdapterError && error.message.startsWith("Duplicate")
        ? "Duplicate job ID across inline and folder Cron jobs. Choose unique IDs."
        : `Combined Cron jobs exceed an operator limit. Check IDs and schedule fields and keep at most ${MAX_CRON_JOBS} jobs.`,
      { source: "verified-folder" });
    }
    throw error;
  }
}

/** Which inline source supplies the job list; folder jobs always merge in. */
export type CronJobListSource = "environment" | "config" | "legacy" | "none";

/**
 * Resolve the inline precedence without validating job definitions:
 * `MONO_AGENT_CRON_JOBS_JSON`, then a present `cron.jobs` array (even an
 * empty one), then the older single-job fields.
 */
export function cronJobListSource(json: SettingsJson, env: Record<string, string | undefined>): CronJobListSource {
  if (normalizeOptionalString(env.MONO_AGENT_CRON_JOBS_JSON) !== undefined) return "environment";
  if (readJsonSection(json, "cron").jobs !== undefined) return "config";
  let layered: Record<string, string | undefined>;
  try { layered = layerCronJsonOntoEnv(json, env); } catch { return "legacy"; }
  if (normalizeOptionalString(layered.MONO_AGENT_CRON_EXPRESSION) !== undefined
    || normalizeOptionalString(layered.MONO_AGENT_CRON_PROMPT) !== undefined) return "legacy";
  try {
    return readBoolean(layered.MONO_AGENT_CRON_ENABLED, "MONO_AGENT_CRON_ENABLED", false, invalidConfig) ? "legacy" : "none";
  } catch { return "legacy"; }
}

export interface CronJobSources {
  readonly list: CronJobListSource;
  /** Jobs from the winning inline source, in authored order. */
  readonly inline: readonly CronJobConfig[];
  /** Folder jobs with the Markdown file that defines each one (absent for the unverified reader). */
  readonly folder: readonly { readonly file?: string; readonly job: CronJobConfig }[];
}

/** Load each job source separately, before merging, so a host can attribute rows. */
export async function loadCronJobSources(input: LoadCronAdapterConfigInput): Promise<CronJobSources> {
  const json = input.json ?? (input.jsonPath === undefined ? {} : (await readSettingsJson(input.jsonPath)).json);
  return { list: cronJobListSource(json, input.env), inline: loadConfigJobs(json, input.env), folder: await loadDirectoryJobs(json, input) };
}

export type CronJobDefinitionIssue = "id" | "schedule" | "bounds" | "preflight";

/**
 * Check one job the way loading and scheduling would, including disabled
 * jobs: identity, five-field expression in its time zone, wire bounds and
 * preflight syntax. Returns the first failing part, or undefined.
 */
export function checkCronJobDefinition(job: CronJobConfig): CronJobDefinitionIssue | undefined {
  if (normalizeOptionalString(job.id) === undefined || job.id !== job.id.trim()) return "id";
  try { assertCronOperatorWireBounds([job]); } catch { return "bounds"; }
  if (!validateCronExpression(job.expression, { timezone: job.timezone, hashSeed: job.id }).ok) return "schedule";
  try {
    normalizeCronPreflightArgv(job.preflight, "cron.jobs[].preflight");
    normalizeCronPreflightTimeoutMs(job.preflightTimeoutMs, "cron.jobs[].preflightTimeoutMs");
  } catch { return "preflight"; }
  return undefined;
}

/** Normalize one inline `cron.jobs[]` entry with the loader's own rules. */
export function normalizeCronJobConfig(entry: unknown, index = 0): CronJobConfig {
  return normalizeJobConfig(entry, index);
}

/**
 * Jobs defined inline in config: `MONO_AGENT_CRON_JOBS_JSON` (highest), then the
 * `cron.jobs` array, then the single-job `MONO_AGENT_CRON_*` fields. Returns an
 * empty list when nothing is configured (the cron folder may still add jobs).
 */
function loadConfigJobs(
  json: SettingsJson,
  env: Record<string, string | undefined>,
): CronJobConfig[] {
  const jobsJson = normalizeOptionalString(env.MONO_AGENT_CRON_JOBS_JSON);
  if (jobsJson !== undefined) {
    return [...readJobsJson(jobsJson)];
  }
  const section = readJsonSection(json, "cron");
  if (section.jobs !== undefined) {
    if (!Array.isArray(section.jobs)) {
      throw invalidConfig("cron.jobs must be an array of job objects.");
    }
    return section.jobs.map((entry, index) => normalizeJobConfig(entry, index));
  }
  const layered = layerCronJsonOntoEnv(json, env);
  const enabled = readBoolean(layered.MONO_AGENT_CRON_ENABLED, "MONO_AGENT_CRON_ENABLED", false, invalidConfig);
  const expression = normalizeOptionalString(layered.MONO_AGENT_CRON_EXPRESSION);
  const prompt = normalizeOptionalString(layered.MONO_AGENT_CRON_PROMPT);
  if (!enabled && expression === undefined && prompt === undefined) {
    return [];
  }
  if (expression === undefined) {
    throw invalidConfig("Cron expression is required when cron is configured.");
  }
  if (prompt === undefined) {
    throw invalidConfig("Cron prompt is required when cron is configured.");
  }
  const conversationId = normalizeOptionalString(layered.MONO_AGENT_CRON_CONVERSATION_ID);
  const notify = readBoolean(layered.MONO_AGENT_CRON_NOTIFY, "MONO_AGENT_CRON_NOTIFY", false, invalidConfig);
  const notifyConversationId = normalizeOptionalString(layered.MONO_AGENT_CRON_NOTIFY_CONVERSATION_ID);
  const notifyFailureCooldownHours = readOptionalPositiveIntegerEnv(
    layered.MONO_AGENT_CRON_NOTIFY_FAILURE_COOLDOWN_HOURS,
    "MONO_AGENT_CRON_NOTIFY_FAILURE_COOLDOWN_HOURS",
  );
  const model = normalizeOptionalString(layered.MONO_AGENT_CRON_MODEL);
  const effort = normalizeOptionalString(layered.MONO_AGENT_CRON_EFFORT);
  const preflightJson = normalizeOptionalString(layered.MONO_AGENT_CRON_PREFLIGHT_JSON);
  const preflight = preflightJson === undefined
    ? undefined
    : parseCronPreflightArgvJson(preflightJson, "MONO_AGENT_CRON_PREFLIGHT_JSON");
  const preflightTimeoutMs = parseCronPreflightTimeoutMs(
    layered.MONO_AGENT_CRON_PREFLIGHT_TIMEOUT_MS,
    "MONO_AGENT_CRON_PREFLIGHT_TIMEOUT_MS",
  );
  return [{
    id: DEFAULT_JOB_ID,
    enabled,
    expression,
    timezone: normalizeOptionalString(layered.MONO_AGENT_CRON_TIMEZONE) ?? DEFAULT_TIMEZONE,
    prompt,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(notify ? { notify } : {}),
    ...(notifyConversationId === undefined ? {} : { notifyConversationId }),
    ...(notifyFailureCooldownHours === undefined ? {} : { notifyFailureCooldownHours }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(preflight === undefined ? {} : { preflight }),
    ...(preflightTimeoutMs === undefined ? {} : { preflightTimeoutMs }),
  }];
}

/**
 * Jobs authored as `*.md` files in the cron folder. Skipped unless a base
 * directory (`input.cwd`) is known, so a loader called without a host (e.g. a
 * unit test) never scans the process working directory implicitly.
 */
async function loadDirectoryJobs(
  json: SettingsJson,
  input: LoadCronAdapterConfigInput,
): Promise<{ readonly file?: string; readonly job: CronJobConfig }[]> {
  if (input.cwd === undefined) {
    return [];
  }
  const section = readJsonSection(json, "cron");
  if (section.dir !== undefined && typeof section.dir !== "string") {
    throw invalidConfig("cron.dir must be a string.");
  }
  const binding =
    normalizeOptionalString(input.dir) ??
    normalizeOptionalString(input.env.MONO_AGENT_CRON_DIR) ??
    asOptionalString(section.dir);
  const path = resolve(input.cwd, binding ?? DEFAULT_CRON_DIR);
  if (input.readFolder !== undefined) {
    const files = await input.readFolder({ path, explicit: binding !== undefined });
    return parseCronFolderJobs(files.map(({ name, bytes }) => ({ name, content: Buffer.from(bytes).toString("utf8") })));
  }
  return (await loadCronJobsFromDirectory(path)).map((job) => ({ job }));
}

/** Combine inline-config jobs with cron-folder jobs; a duplicate id is a hard error. */
function mergeJobs(configJobs: CronJobConfig[], directoryJobs: CronJobConfig[]): CronJobConfig[] {
  const merged: CronJobConfig[] = [];
  const sourceById = new Map<string, string>();
  const append = (job: CronJobConfig, source: string): void => {
    const prior = sourceById.get(job.id);
    if (prior !== undefined) {
      throw invalidConfig(`Duplicate cron job id "${job.id}" from ${prior} and ${source}.`, { id: job.id });
    }
    sourceById.set(job.id, source);
    merged.push(job);
  };
  for (const job of configJobs) {
    append(job, "config");
  }
  for (const job of directoryJobs) {
    append(job, "cron folder");
  }
  return merged;
}

/**
 * Project the loaded config down to the runtime {@link CronJob} shape consumed
 * by {@link import("./scheduler.js").startCronAdapter}, dropping disabled jobs.
 * Hosts must route config jobs through this rather than spreading them directly,
 * otherwise the `enabled` flag is silently ignored and disabled jobs would run.
 */
export function toCronJobs(config: CronAdapterConfig): CronJob[] {
  return config.jobs
    .filter((job) => job.enabled)
    .map((job) => ({
      id: job.id,
      expression: job.expression,
      timezone: job.timezone,
      prompt: job.prompt,
      ...(job.conversationId === undefined ? {} : { conversationId: job.conversationId }),
      ...(job.maxRunMs === undefined ? {} : { maxRunMs: job.maxRunMs }),
      ...(job.notify === undefined ? {} : { notify: job.notify }),
      ...(job.notifyConversationId === undefined ? {} : { notifyConversationId: job.notifyConversationId }),
      ...(job.model === undefined ? {} : { model: job.model }),
      ...(job.effort === undefined ? {} : { effort: job.effort }),
      ...(job.preflight === undefined ? {} : { preflight: job.preflight }),
      ...(job.preflightTimeoutMs === undefined ? {} : { preflightTimeoutMs: job.preflightTimeoutMs }),
    }));
}

export function redactCronAdapterConfig(config: CronAdapterConfig): RedactedCronAdapterConfig {
  // Cron config holds no secrets (the prompt is not treated as one), so
  // redaction is the identity transform; we only clone to preserve immutability.
  return {
    jobs: config.jobs.map((job) => ({ ...job })),
    ...(config.operatorActionsEnabled === undefined ? {} : { operatorActionsEnabled: config.operatorActionsEnabled }),
  };
}

function readJobsJson(value: string): readonly CronJobConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw invalidConfig("MONO_AGENT_CRON_JOBS_JSON must contain valid JSON.", {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!Array.isArray(parsed)) {
    throw invalidConfig("MONO_AGENT_CRON_JOBS_JSON must be an array.");
  }
  return parsed.map((entry, index) => normalizeJobConfig(entry, index));
}

function normalizeJobConfig(entry: unknown, index: number): CronJobConfig {
  if (!isRecord(entry)) {
    throw invalidConfig("Cron job entries must be objects.", { index });
  }
  const id = asOptionalString(entry.id);
  const expression = asOptionalString(entry.expression);
  const prompt = asOptionalString(entry.prompt);
  if (id === undefined || expression === undefined || prompt === undefined) {
    throw invalidConfig("Cron jobs require id, expression, and prompt.", { index });
  }
  const conversationId = asOptionalString(entry.conversationId);
  const maxRunMs = asOptionalPositiveInteger(entry.maxRunMs, "cron.jobs[].maxRunMs", { index });
  const notify = asOptionalBoolean(entry.notify, "cron.jobs[].notify", { index });
  const notifyConversationId = asOptionalString(entry.notifyConversationId);
  const notifyFailureCooldownHours = asOptionalPositiveInteger(
    entry.notifyFailureCooldownHours,
    "cron.jobs[].notifyFailureCooldownHours",
    { index },
    "hours",
  );
  const model = asOptionalString(entry.model);
  const effort = asOptionalString(entry.effort);
  const preflight = normalizeCronPreflightArgv(entry.preflight, "cron.jobs[].preflight", { index });
  const preflightTimeoutMs = normalizeCronPreflightTimeoutMs(
    entry.preflightTimeoutMs,
    "cron.jobs[].preflightTimeoutMs",
    { index },
  );
  return {
    id,
    enabled: typeof entry.enabled === "boolean" ? entry.enabled : true,
    expression,
    timezone: asOptionalString(entry.timezone) ?? DEFAULT_TIMEZONE,
    prompt,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(maxRunMs === undefined ? {} : { maxRunMs }),
    ...(notify === undefined ? {} : { notify }),
    ...(notifyConversationId === undefined ? {} : { notifyConversationId }),
    ...(notifyFailureCooldownHours === undefined ? {} : { notifyFailureCooldownHours }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(preflight === undefined ? {} : { preflight }),
    ...(preflightTimeoutMs === undefined ? {} : { preflightTimeoutMs }),
  };
}

function assertCronOperatorWireBounds(jobs: readonly CronJobConfig[]): void {
  if (jobs.length > MAX_CRON_JOBS) {
    throw invalidConfig(`Cron supports at most ${String(MAX_CRON_JOBS)} configured jobs.`, {
      count: jobs.length,
    });
  }
  for (const [index, job] of jobs.entries()) {
    assertBoundedUtf8(job.id, MAX_CRON_JOB_ID_BYTES, "cron.jobs[].id", index);
    assertBoundedUtf8(job.expression, MAX_CRON_EXPRESSION_BYTES, "cron.jobs[].expression", index);
    assertBoundedUtf8(job.timezone, MAX_CRON_TIMEZONE_BYTES, "cron.jobs[].timezone", index);
    if (job.conversationId !== undefined) {
      assertBoundedUtf8(
        job.conversationId,
        MAX_CRON_CONVERSATION_ID_BYTES,
        "cron.jobs[].conversationId",
        index,
      );
    }
  }
}

function assertBoundedUtf8(value: string, maxBytes: number, field: string, index: number): void {
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw invalidConfig(`${field} must be at most ${String(maxBytes)} UTF-8 bytes.`, { index });
  }
}

/**
 * The `cron` section's field registry: the single source of truth both the
 * JSON→env layering below and the app's config provenance view derive from.
 * Covers the single-job env form (multi-job `jobs[]` and the `cron/` directory
 * are read straight from JSON / the filesystem).
 */
export const CRON_CONFIG_FIELDS: readonly JsonEnvFieldSpec[] = [
  {
    id: "cron.operatorActions.enabled",
    env: "MONO_AGENT_CRON_OPERATOR_ACTIONS_ENABLED",
    kind: "boolean",
    fromJson: (s) => isRecord(s.operatorActions) ? s.operatorActions.enabled : undefined,
  },
  { id: "cron.enabled", env: "MONO_AGENT_CRON_ENABLED", kind: "boolean", fromJson: (s) => s.enabled },
  { id: "cron.dir", env: "MONO_AGENT_CRON_DIR", fromJson: (s) => s.dir },
  { id: "cron.expression", env: "MONO_AGENT_CRON_EXPRESSION", fromJson: (s) => s.expression },
  { id: "cron.timezone", env: "MONO_AGENT_CRON_TIMEZONE", fromJson: (s) => s.timezone },
  { id: "cron.prompt", env: "MONO_AGENT_CRON_PROMPT", fromJson: (s) => s.prompt },
  { id: "cron.conversationId", env: "MONO_AGENT_CRON_CONVERSATION_ID", fromJson: (s) => s.conversationId },
  { id: "cron.notify", env: "MONO_AGENT_CRON_NOTIFY", kind: "boolean", fromJson: (s) => s.notify },
  { id: "cron.notifyConversationId", env: "MONO_AGENT_CRON_NOTIFY_CONVERSATION_ID", fromJson: (s) => s.notifyConversationId },
  { id: "cron.notifyFailureCooldownHours", env: "MONO_AGENT_CRON_NOTIFY_FAILURE_COOLDOWN_HOURS", kind: "integer", fromJson: (s) => s.notifyFailureCooldownHours },
  { id: "cron.model", env: "MONO_AGENT_CRON_MODEL", fromJson: (s) => s.model },
  { id: "cron.effort", env: "MONO_AGENT_CRON_EFFORT", fromJson: (s) => s.effort },
  {
    id: "cron.preflight",
    env: "MONO_AGENT_CRON_PREFLIGHT_JSON",
    // The single-job JSON form declares the same argv array as `cron.jobs[]`;
    // it is encoded back into the env string the loader parses. A malformed
    // value throws here, so a declared gate is never silently ignored.
    fromJson: (s) => encodeCronPreflightEnv(s.preflight),
  },
  {
    id: "cron.preflightTimeoutMs",
    env: "MONO_AGENT_CRON_PREFLIGHT_TIMEOUT_MS",
    kind: "integer",
    fromJson: (s) => s.preflightTimeoutMs,
  },
];

/** Encode a single-job JSON `preflight` array as the env string the loader reads. */
function encodeCronPreflightEnv(value: unknown): string | undefined {
  const argv = normalizeCronPreflightArgv(value, "cron.preflight");
  return argv === undefined ? undefined : JSON.stringify(argv);
}

function layerCronJsonOntoEnv(
  json: SettingsJson,
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return layerJsonOntoEnv(env, fieldSpecMappings(readJsonSection(json, "cron"), CRON_CONFIG_FIELDS));
}

/** Trim a JSON value to a non-empty string, treating non-strings as absent. */
function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? normalizeOptionalString(value) : undefined;
}

function asOptionalPositiveInteger(
  value: unknown,
  field: string,
  details: Record<string, unknown>,
  unit = "milliseconds",
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw invalidConfig(`${field} must be a positive integer number of ${unit}.`, { ...details, value });
  }
  return value;
}

function readOptionalPositiveIntegerEnv(value: string | undefined, env: string): number | undefined {
  if (normalizeOptionalString(value) === undefined) {
    return undefined;
  }
  return readInteger(value, env, 0, invalidConfig, { min: 1, max: Number.MAX_SAFE_INTEGER });
}

function asOptionalBoolean(
  value: unknown,
  field: string,
  details: Record<string, unknown>,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidConfig(`${field} must be a boolean.`, { ...details, value });
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

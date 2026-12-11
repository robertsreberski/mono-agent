import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsJson } from "@mono-agent/contracts";
import { validateCronExpression } from "@mono-agent/trigger-cron";
import { loadAppCoreConfig } from "../composition/app-config.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import type { ValidateMonoAgentFolderOptions } from "../doctor/options.js";
import type { RuntimeProvenanceSource } from "../provenance/process-runtime-provenance.js";

import { captureSettingsTriggerInputs } from "./settings-trigger-inputs.js";

export class InvalidConfigCandidate extends Error {}

/**
 * One start's trigger inputs for a config, as its own credential-free loaders
 * accept them, with every Cron schedule checked: the trigger gate of candidate
 * validation. Throws when that start would refuse them.
 */
export async function captureCandidateTriggerInputs(cwd: string, env: Readonly<Record<string, string | undefined>>, json: SettingsJson) {
  const triggers = await captureSettingsTriggerInputs({ cwd, env, json });
  if (triggers.configs.cron.jobs.some((job) => !validateCronExpression(job.expression, { timezone: job.timezone, hashSeed: job.id }).ok)) throw new InvalidConfigCandidate();
  return triggers;
}

/** No live drivers, runtime starts or liveness probes. Legacy validation semantics remain opt-in by caller. */
export function configCandidateValidator(input: ValidateMonoAgentFolderOptions, provenance: RuntimeProvenanceSource, builtInChannelsOnly?: true) {
  return async (candidate: SettingsJson, candidatePath: string, hasDiscoveredRuntimeRoute?: ValidateMonoAgentFolderOptions["hasDiscoveredRuntimeRoute"], attested?: ReadonlyMap<string, { readonly evidence: string; readonly bytes?: Buffer }>, retained?: ValidateMonoAgentFolderOptions["retainedSettingsBindings"], triggerEnvironment = input.env) => {
    const triggers = await captureCandidateTriggerInputs(input.cwd, triggerEnvironment, candidate);
    const { drivers: _live, ...options } = input;
    const candidateInput = { ...options, configPath: candidatePath };
    const report = await validateMonoAgentFolder({
      ...candidateInput, triggerConfigs: triggers.configs, allowFilesystemWrites: false, liveness: false, subprocessProbes: false,
      ...(builtInChannelsOnly ? { builtInChannelsOnly, durableConfigPath: input.configPath } : {}),
      ...(hasDiscoveredRuntimeRoute === undefined ? {} : { hasDiscoveredRuntimeRoute }),
      ...(attested === undefined ? {} : { attestedSettingsFiles: attested }),
      ...(retained === undefined ? {} : { retainedSettingsBindings: retained }),
      verifiedRuntimeProvenanceDetail: input.verifiedRuntimeProvenanceDetail ?? await provenance(),
    });
    if (!report.structurallyValid) throw new InvalidConfigCandidate();
    if (!builtInChannelsOnly) return { evidence: "", triggers };
    // Dependencies that can change the candidate's meaning without changing its
    // bytes: effective config/path resolution, job definitions and policy inputs.
    const config = await loadAppCoreConfig(candidateInput, { warnOnDuplicateConfig: false, warnOnDeprecatedConfig: false });
    const hash = createHash("sha256").update(JSON.stringify([config, triggers.evidence]));
    for (const path of [config.context.identityPath, config.context.soulPath, config.tools.mcpConfigPath,
      ...(config.subagents?.definitions?.map((row) => row.promptPath) ?? [])]) {
      if (path === undefined) continue;
      hash.update(JSON.stringify(path));
      const pinned = attested?.get(path);
      if (pinned !== undefined) { hash.update(pinned.evidence); continue; }
      if (path !== config.context.identityPath && path !== config.context.soulPath
        && (retained?.mcp?.path === path || retained?.prompts.has(path))) continue;
      let file;
      try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update(":missing:"); continue; }
        throw new InvalidConfigCandidate();
      }
      try {
        const before = await file.stat();
        if (!before.isFile() || before.size > 4 * 1024 * 1024) throw new InvalidConfigCandidate();
        const digest = createHash("sha256");
        let count = 0;
        const buffer = Buffer.alloc(32768);
        while (count < before.size) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - count), count);
          if (bytesRead === 0) break;
          count += bytesRead;
          digest.update(buffer.subarray(0, bytesRead));
        }
        const after = await file.stat();
        if (count !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new InvalidConfigCandidate();
        hash.update(digest.digest());
      } finally { await file.close(); }
    }
    triggers.assertCurrent();
    return { evidence: hash.digest("hex"), triggers };
  };
}

/** Preview never stages bytes or changes ignore entries in the agent folder. */
export async function withConfigCandidate<T>(bytes: string | Buffer, run: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "mono-agent-settings-"));
  try {
    const path = join(dir, "candidate.json");
    const file = await open(path, "wx", 0o600);
    try { await file.writeFile(bytes); } finally { await file.close(); }
    return await run(path);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

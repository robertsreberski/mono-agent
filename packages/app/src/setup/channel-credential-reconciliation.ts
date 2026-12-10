import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import type { SettingsV2Channel } from "@mono-agent/channel-operator";
import { readSettingsJson, withSettingsJsonLock, writeSettingsJson, type SettingsJson } from "@mono-agent/contracts";
import { clearCredentialPublication, readCredentialFence, withCredentialPublication } from "./channel-credential-fence.js";
import { channelEnvironmentRecovery, channelSettingsPolicy, channelSetup } from "./settings-channel-policy.js";
import { settingsDurableEnvironment } from "./settings-durable-environment.js";
import { configCandidateValidator, withConfigCandidate } from "./config-candidate-validation.js";
import { processRuntimeProvenanceDetail } from "../provenance/process-runtime-provenance.js";
import { record } from "./agent-settings-registry.js";

type CredentialReconciliationChoice = "finish" | "keep-disabled" | "confirm-stored-tokens";
interface CredentialReconciliationInput {
  readonly configPath: string;
  readonly cwd: string;
  readonly dotenvPath?: string | undefined;
  readonly env: Record<string, string | undefined>;
  readonly card: SettingsV2Channel;
  readonly choice: CredentialReconciliationChoice;
}

/** Read-only public-by-construction review data, with private evidence alongside it. */
export async function inspectCredentialReconciliation(input: CredentialReconciliationInput) {
  const fence = await readCredentialFence(input.configPath);
  if (fence?.card !== input.card || input.dotenvPath !== undefined && resolve(input.cwd, input.dotenvPath) !== fence.dotenvPath) throw new Error("Credential setup cannot be verified.");
  const config = await readSettingsJson(input.configPath);
  if (config.missing || config.duplicateKeyPaths.length) throw new Error("Configuration cannot be verified.");
  const read = settingsDurableEnvironment({ ...input, dotenvPath: fence.dotenvPath });
  const durable = await read();
  const old = record(config.json[input.card]);
  const enabled = input.choice === "finish";
  const recovery = channelEnvironmentRecovery(input.card, config.json, durable.env);
  if (recovery !== undefined) {
    if (!(input.choice === "confirm-stored-tokens" && recovery.confirmStoredTokens)
      && !(input.choice === "keep-disabled" && recovery.clearWithoutConfig)) throw new Error("This choice cannot reconcile environment-owned activation.");
    const evidence = createHash("sha256").update(JSON.stringify([fence, config.version, durable.fingerprint, input.choice])).digest("hex");
    return { fence, version: config.version, candidate: config.json, patch: undefined,
      setup: channelSetup(input.card, config.json, durable.env, input.env), enabled: old?.enabled === true, wasEnabled: old?.enabled === true,
      environmentEnabled: recovery.enabled, environmentFingerprint: durable.fingerprint, effects: [], evidence, assertCurrent: durable.assertCurrent, validate: undefined };
  }
  if (input.choice === "confirm-stored-tokens") throw new Error("Channel activation is owned by the config file.");
  const patch = { [input.card]: { enabled } };
  const candidate: SettingsJson = { ...config.json, [input.card]: { ...old, enabled } };
  const setup = channelSetup(input.card, candidate, durable.env, input.env);
  if (enabled && setup.activation !== undefined) throw new Error("Channel cannot be enabled before token and audience setup.");
  const policy = channelSettingsPolicy(config.json, candidate, durable.env, input.env);
  if (policy.issues.length) throw new Error("Channel settings cannot be verified.");
  const validate = configCandidateValidator({ cwd: input.cwd, env: durable.env, configPath: input.configPath }, processRuntimeProvenanceDetail, true);
  const version = config.version;
  const dependency = await withConfigCandidate(JSON.stringify(candidate), (candidatePath) => validate(candidate, candidatePath));
  const evidence = createHash("sha256").update(JSON.stringify([fence, version, durable.fingerprint, dependency.evidence])).digest("hex");
  return { fence, version, candidate, patch, setup, enabled, wasEnabled: old?.enabled === true, environmentFingerprint: durable.fingerprint, effects: policy.effects, evidence, assertCurrent: () => { durable.assertCurrent?.(); dependency.triggers.assertCurrent(); }, validate };
}

/** Only applies reviewed nonsecret settings. This path never opens the credential writer. */
export async function reconcileChannelCredential(input: CredentialReconciliationInput, evidence: string) {
  return await withCredentialPublication(input.configPath, async () => {
    const attest = async () => {
      const value = await inspectCredentialReconciliation(input);
      if (value.evidence !== evidence) throw new Error("Credential review inputs changed.");
      return value;
    };
    const plan = await attest();
    if (plan.patch === undefined) {
      return await withSettingsJsonLock(input.configPath, async () => {
        const latest = await attest();
        await clearCredentialPublication(latest.fence, latest.assertCurrent);
        return { version: latest.version };
      });
    }
    const validate = plan.validate;
    if (validate === undefined) throw new Error("Credential setup cannot be verified.");
    const after = await writeSettingsJson({ path: input.configPath, patch: plan.patch, guarded: { expectedVersion: plan.version,
      assertBeforePublish: () => plan.assertCurrent?.(),
      validate: async (candidate, candidatePath) => {
        await attest();
        await validate(candidate, candidatePath);
        await attest();
      },
    } });
    // Use the newly written config and same dotenv; if anything moved since
    // publication the fence stays and no restart is admitted.
    const verified = await inspectCredentialReconciliation(input);
    if (verified.version !== after.version || verified.environmentFingerprint !== plan.environmentFingerprint || verified.fence.id !== plan.fence.id || verified.wasEnabled !== plan.enabled) throw new Error("Credential setup was not confirmed.");
    await clearCredentialPublication(plan.fence, verified.assertCurrent);
    return after;
  });
}

import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { isSettingsV2Listener, type SettingsV2CredentialChannel, type SettingsV2Listener } from "@mono-agent/channel-operator";
import { readSettingsJson, withSettingsJsonLock, writeSettingsJson, type SettingsJson } from "@mono-agent/contracts";
import { clearCredentialPublication, readCredentialFence, withCredentialPublication } from "./channel-credential-fence.js";
import { channelEnvironmentRecovery, channelSettingsPolicy, channelSetup } from "./settings-channel-policy.js";
import { settingsDurableEnvironment } from "./settings-durable-environment.js";
import { configCandidateValidator, withConfigCandidate } from "./config-candidate-validation.js";
import { processRuntimeProvenanceDetail } from "../provenance/process-runtime-provenance.js";
import { listenerEnabledField, listenerProjection, listenerSection, listenerSettingsPolicy } from "./settings-listener-policy.js";
import { record } from "./agent-settings-registry.js";

type CredentialReconciliationChoice = "finish" | "keep-disabled" | "confirm-stored-tokens";
interface CredentialReconciliationInput {
  readonly configPath: string;
  readonly cwd: string;
  readonly dotenvPath?: string | undefined;
  readonly env: Record<string, string | undefined>;
  readonly card: SettingsV2CredentialChannel;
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
  const card = input.card;
  if (isSettingsV2Listener(card)) return await inspectListener(input, card, fence, config, durable);
  const old = record(config.json[card]);
  const enabled = input.choice === "finish";
  const recovery = channelEnvironmentRecovery(card, config.json, durable.env);
  if (recovery !== undefined) {
    if (!(input.choice === "confirm-stored-tokens" && recovery.confirmStoredTokens)
      && !(input.choice === "keep-disabled" && recovery.clearWithoutConfig)) throw new Error("This choice cannot reconcile environment-owned activation.");
    const evidence = createHash("sha256").update(JSON.stringify([fence, config.version, durable.fingerprint, input.choice])).digest("hex");
    return { fence, version: config.version, candidate: config.json, patch: undefined,
      setup: channelSetup(card, config.json, durable.env, input.env), enabled: old?.enabled === true, wasEnabled: old?.enabled === true,
      environmentEnabled: recovery.enabled, environmentFingerprint: durable.fingerprint, effects: [], evidence, assertCurrent: durable.assertCurrent, validate: undefined };
  }
  if (input.choice === "confirm-stored-tokens") throw new Error("Channel activation is owned by the config file.");
  const patch = { [card]: { enabled } };
  const candidate: SettingsJson = { ...config.json, [card]: { ...old, enabled } };
  const setup = channelSetup(card, candidate, durable.env, input.env);
  if (enabled && setup.activation !== undefined) throw new Error("Channel cannot be enabled before token and audience setup.");
  const policy = channelSettingsPolicy(config.json, candidate, durable.env, input.env);
  if (policy.issues.length) throw new Error("Channel settings cannot be verified.");
  const validate = configCandidateValidator({ cwd: input.cwd, env: durable.env, configPath: input.configPath }, processRuntimeProvenanceDetail, true);
  const version = config.version;
  const dependency = await withConfigCandidate(JSON.stringify(candidate), (candidatePath) => validate(candidate, candidatePath));
  const evidence = createHash("sha256").update(JSON.stringify([fence, version, durable.fingerprint, dependency.evidence])).digest("hex");
  return { fence, version, candidate, patch, setup, enabled, wasEnabled: old?.enabled === true, environmentFingerprint: durable.fingerprint, effects: policy.effects, evidence, assertCurrent: () => { durable.assertCurrent?.(); dependency.triggers.assertCurrent(); }, validate };
}

async function inspectListener(input: CredentialReconciliationInput, card: SettingsV2Listener,
  fence: NonNullable<Awaited<ReturnType<typeof readCredentialFence>>>, config: Awaited<ReturnType<typeof readSettingsJson>>,
  durable: Awaited<ReturnType<ReturnType<typeof settingsDurableEnvironment>>>) {
  const section = listenerSection(card);
  const old = record(config.json[section]);
  const envName = card === "webhook" ? "MONO_AGENT_WEBHOOK_ENABLED" : "MONO_AGENT_OPENAI_API_ENABLED";
  const setup = listenerProjection(card, config.json, durable.env, input.env);
  const effective = setup.saved?.enabled;
  const enabled = false;
  if (input.choice === "finish") throw new Error("Confirm the bearer separately from enabling the listener.");
  let validate: ReturnType<typeof configCandidateValidator> | undefined;
  let dependency: Awaited<ReturnType<ReturnType<typeof configCandidateValidator>>> | undefined;
  let patch: SettingsJson | undefined;
  let candidate = config.json;
  if (input.choice === "confirm-stored-tokens") {
    if (setup.bearer !== "stored") throw new Error("A stored bearer could not be confirmed.");
  } else {
    if ((durable.env[envName]?.trim() || input.env[envName]?.trim()) && effective !== false) throw new Error("Disable the listener in the environment first.");
    if (effective !== false || old?.enabled === true && !durable.env[envName]?.trim()) {
      patch = { [section]: { enabled } };
      candidate = { ...config.json, [section]: { ...old, enabled } };
      const checked = listenerSettingsPolicy(config.json, candidate, durable.env, input.env);
      if (checked.issues.length) throw new Error(`Could not verify ${listenerEnabledField(card)}.`);
      validate = configCandidateValidator({ cwd: input.cwd, env: durable.env, configPath: input.configPath }, processRuntimeProvenanceDetail, true);
      const check = validate;
      dependency = await withConfigCandidate(JSON.stringify(candidate), (candidatePath) => check(candidate, candidatePath));
    }
  }
  const policy = listenerSettingsPolicy(config.json, candidate, durable.env, input.env);
  const evidence = createHash("sha256").update(JSON.stringify([fence, config.version, durable.fingerprint, input.choice, dependency?.evidence])).digest("hex");
  return { fence, version: config.version, candidate, patch, setup: { bot: setup.bearer === "not-confirmed" ? "not-set" as const : setup.bearer, app: undefined },
    enabled, wasEnabled: old?.enabled === true, environmentEnabled: durable.env[envName]?.trim() ? effective : undefined,
    environmentFingerprint: durable.fingerprint, effects: policy.effects, evidence, validate,
    assertCurrent: () => { durable.assertCurrent?.(); dependency?.triggers.assertCurrent(); } };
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

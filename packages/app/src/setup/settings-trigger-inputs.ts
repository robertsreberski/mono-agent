import { createHmac } from "node:crypto";
import { readSettingsJson, type SettingsJson } from "@mono-agent/contracts";
import type { CronAdapterConfig, CronFolderReader } from "@mono-agent/trigger-cron";
import type { WebhookAdapterConfig, WebhookFolderReader } from "@mono-agent/trigger-webhook";
import { settingsPathTrust, UnavailableSettingsFolderBinding, UnsafeSettingsFolder, type SettingsFolderManifest } from "./settings-path-trust.js";

interface TriggerConfigs {
  readonly cron: CronAdapterConfig;
  readonly webhook: WebhookAdapterConfig;
}

/** Folder diagnostics stay local. Keep ordinary adapter config diagnostics visible. */
export class WaitingTriggerInputs extends Error {
  constructor(message: string, readonly fromFolder = true, cause?: Error) { super(message, { cause }); }
}

export type SettingsTriggerConfigs = { readonly [K in keyof TriggerConfigs]: TriggerConfigs[K] | WaitingTriggerInputs };
type TriggerKind = keyof TriggerConfigs;
interface TriggerCapture<C> {
  readonly config: C | WaitingTriggerInputs;
  readonly refusal?: Error;
  readonly evidence: string;
  assertCurrent(): void;
}

/** Private, ephemeral evidence. Only a keyed commitment can leave this boundary. */
export interface SettingsTriggerInputs {
  readonly configs: TriggerConfigs;
  readonly evidence: string;
  readonly fingerprints: Readonly<Record<TriggerKind, string>>;
  assertCurrent(): void;
}

export function captureTriggerInputFingerprint(inputs: Pick<SettingsTriggerInputs, "fingerprints">, proofKey: Uint8Array): string {
  return (["cron", "webhook"] as const).map((kind) => createHmac("sha256", proofKey)
    .update(`mono-agent.trigger-inputs.v2\0${kind}\0`).update(inputs.fingerprints[kind]).digest("hex")).join(":");
}
export const WEBHOOK_MAX_FOLDER_MEMBERS = 64;

export const readCronTriggerFolder: CronFolderReader = async ({ path, explicit }) =>
  (await settingsPathTrust().markdownFolder(path, explicit, (await import("@mono-agent/trigger-cron")).MAX_CRON_JOBS)).files;
/** The Webhook endpoints folder, read only through the same verified, bounded manifest startup uses. */
export const readWebhookTriggerFolder: WebhookFolderReader = async ({ path, explicit }) =>
  (await settingsPathTrust().markdownFolder(path, explicit, WEBHOOK_MAX_FOLDER_MEMBERS)).files;

interface CaptureInput {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly json?: SettingsJson;
  readonly jsonPath?: string;
}

async function captureTrigger<C>(
  label: string,
  maxMembers: number,
  load: (readFolder: CronFolderReader & WebhookFolderReader) => Promise<C>,
  rows: (config: C) => unknown,
  disabled: (config: C) => boolean,
  adapterFolderError: (error: Error) => boolean,
): Promise<TriggerCapture<C>> {
  let manifest: SettingsFolderManifest | undefined;
  let refusedBinding: { readonly error: UnsafeSettingsFolder; readonly explicit: boolean } | undefined;
  const refused = (error: Error, config?: C): TriggerCapture<C> => {
    const fromFolder = error instanceof UnsafeSettingsFolder || adapterFolderError(error);
    return {
      config: config ?? new WaitingTriggerInputs(fromFolder ? `${label}: ${error.message}` : error.message, fromFolder, error),
      refusal: error,
      evidence: JSON.stringify(["trigger inputs refused", manifest?.evidence, error.message]),
      assertCurrent: () => { manifest?.assertCurrent(); },
    };
  };
  try {
    const config = await load(async ({ path, explicit }) => {
      try {
        manifest = await settingsPathTrust().markdownFolder(path, explicit, maxMembers);
        return manifest.files;
      } catch (error) {
        if (!(error instanceof UnsafeSettingsFolder)) throw error;
        refusedBinding = { error, explicit };
        // Determine whether an explicit, unavailable folder belongs to a
        // disabled trigger. Never run a partial set of enabled jobs/endpoints.
        if (explicit && error instanceof UnavailableSettingsFolderBinding) return [];
        throw error;
      }
    });
    if (refusedBinding !== undefined) return refused(refusedBinding.error, refusedBinding.explicit && disabled(config) ? config : undefined);
    manifest?.assertCurrent();
    return { config, evidence: JSON.stringify([manifest?.evidence, rows(config)]), assertCurrent: () => { manifest?.assertCurrent(); } };
  } catch (error) {
    if (refusedBinding !== undefined) return refused(refusedBinding.error);
    if (!(error instanceof Error)) throw error;
    return refused(error);
  }
}

export async function captureCronStartupInput(input: CaptureInput) {
  const adapter = await import("@mono-agent/trigger-cron");
  const json = input.json ?? (input.jsonPath === undefined ? {} : (await readSettingsJson(input.jsonPath)).json);
  return captureTrigger("Cron", adapter.MAX_CRON_JOBS,
    (readFolder) => adapter.loadCronAdapterConfig({ ...input, json, readFolder }), (config) => config.jobs,
    (config) => {
      const cron = json.cron;
      return !config.jobs.some(({ enabled }) => enabled) && (
        input.env.MONO_AGENT_CRON_ENABLED?.trim() === "false"
        || (!input.env.MONO_AGENT_CRON_ENABLED?.trim() && typeof cron === "object" && cron !== null && "enabled" in cron && cron.enabled === false)
      );
    }, (error) => error instanceof adapter.CronAdapterError && error.details?.source === "verified-folder");
}
export async function captureWebhookStartupInput(input: CaptureInput) {
  const adapter = await import("@mono-agent/trigger-webhook");
  return captureTrigger("Webhook", WEBHOOK_MAX_FOLDER_MEMBERS,
    (readFolder) => adapter.loadWebhookAdapterConfig({ ...input, readFolder }), (config) => config.endpoints,
    (config) => !config.enabled,
    (error) => error instanceof adapter.WebhookAdapterError && error.details?.source === "verified-folder");
}

export async function captureStartupTriggerInputs(input: CaptureInput) {
  const [cron, webhook] = await Promise.all([captureCronStartupInput(input), captureWebhookStartupInput(input)]);
  const fingerprints = { cron: cron.evidence, webhook: webhook.evidence };
  return {
    configs: { cron: cron.config, webhook: webhook.config },
    fingerprints,
    refusal: cron.refusal ?? webhook.refusal,
    assertCurrent: () => { cron.assertCurrent(); webhook.assertCurrent(); },
  };
}

/** Settings Review and combined activation never validate a partial folder. */
export async function captureSettingsTriggerInputs(input: CaptureInput): Promise<SettingsTriggerInputs> {
  const captured = await captureStartupTriggerInputs(input);
  if (captured.refusal !== undefined) throw captured.refusal;
  captured.assertCurrent();
  return { ...captured, configs: captured.configs as TriggerConfigs, evidence: JSON.stringify(captured.fingerprints) };
}

import { createHmac } from "node:crypto";
import type { SettingsJson } from "@mono-agent/contracts";
import type { CronAdapterConfig, CronFolderReader } from "@mono-agent/trigger-cron";
import type { WebhookAdapterConfig, WebhookFolderReader } from "@mono-agent/trigger-webhook";
import { settingsPathTrust, type SettingsFolderManifest } from "./settings-path-trust.js";

export interface SettingsTriggerConfigs {
  readonly cron: CronAdapterConfig;
  readonly webhook: WebhookAdapterConfig;
}

/** Private, ephemeral evidence. Only a keyed commitment can leave this boundary. */
export interface SettingsTriggerInputs {
  readonly configs: SettingsTriggerConfigs;
  readonly evidence: string;
  assertCurrent(): void;
}

export function captureTriggerInputFingerprint(inputs: SettingsTriggerInputs, proofKey: Uint8Array): string {
  return createHmac("sha256", proofKey).update("mono-agent.trigger-inputs.v1\0").update(inputs.evidence).digest("hex");
}

export const readSettingsTriggerFolder: CronFolderReader & WebhookFolderReader = async ({ path, explicit }) =>
  (await settingsPathTrust().markdownFolder(path, explicit)).files;

/** One capture feeds validation, receipt evidence and managed worker config. */
export async function captureSettingsTriggerInputs(input: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly json: SettingsJson;
}): Promise<SettingsTriggerInputs> {
  const trust = settingsPathTrust();
  const [cronAdapter, webhookAdapter] = await Promise.all([import("@mono-agent/trigger-cron"), import("@mono-agent/trigger-webhook")]);
  const folders = new Map<string, SettingsFolderManifest>();
  const reader = (kind: keyof SettingsTriggerConfigs): CronFolderReader => async ({ path, explicit }) => {
    const folder = await trust.markdownFolder(path, explicit);
    folders.set(kind, folder);
    return folder.files;
  };
  const cron = await cronAdapter.loadCronAdapterConfig({ ...input, readFolder: reader("cron") });
  const webhook = await webhookAdapter.loadWebhookAdapterConfig({ ...input, readFolder: reader("webhook") });
  const assertCurrent = () => { for (const folder of folders.values()) folder.assertCurrent(); };
  assertCurrent();
  return {
    configs: { cron, webhook },
    // Bind effective rows, not server credentials or unrelated listener flags.
    evidence: JSON.stringify([folders.get("cron")!.evidence, folders.get("webhook")!.evidence, cron.jobs, webhook.endpoints]),
    assertCurrent,
  };
}

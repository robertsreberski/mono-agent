import type { SlackAdapterConfig } from "@mono-agent/channel-slack";
import type { TelegramAdapterConfig } from "@mono-agent/channel-telegram";
import type { SettingsJson } from "@mono-agent/contracts";
import type { ChannelId } from "./types.js";

/** Host-private adapter configs. Never include these in a status or a summary. */
export interface LoadedMessaging {
  readonly telegram?: TelegramAdapterConfig;
  readonly slack?: SlackAdapterConfig;
}
export function messagingConfig(loaded: ReadonlyMap<ChannelId, unknown>): LoadedMessaging {
  const t = loaded.get("telegram") as TelegramAdapterConfig | undefined;
  const s = loaded.get("slack") as SlackAdapterConfig | undefined;
  return {
    ...(t?.enabled && Array.isArray(t.allowedChatIds) && typeof t.botToken === "string" ? { telegram: t } : {}),
    ...(s?.enabled && Array.isArray(s.allowedChannelIds) && typeof s.botToken === "string" && typeof s.appToken === "string" ? { slack: s } : {}),
  };
}

/** Minimal, private snapshot for the existing stdio sender subprocess. */
export function messagingToolConfig(input: LoadedMessaging): SettingsJson {
  const { telegram: t, slack: s } = input;
  return {
    ...(t === undefined ? {} : { telegram: { enabled: true, botToken: t.botToken,
      allowAllChats: t.allowAllChats, allowedChatIds: t.allowedChatIds,
      ...(t.apiRoot === undefined ? {} : { apiRoot: t.apiRoot }),
      ...(t.attachments?.maxUploadBytes === undefined ? {} : { attachments: { maxUploadBytes: t.attachments.maxUploadBytes } }),
      ...(t.sendTools === undefined ? {} : { sendTools: { ...t.sendTools } }),
      ...(t.projects === undefined ? {} : { projects: { ...t.projects } }),
    } }),
    ...(s === undefined ? {} : { slack: { enabled: true, botToken: s.botToken, appToken: s.appToken,
      allowAllChannels: s.allowAllChannels, allowedChannelIds: s.allowedChannelIds,
    } }),
  };
}

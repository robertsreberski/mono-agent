import type { NotifyDestination } from "@mono-agent/contracts";

import type { ChannelId } from "../channels/types.js";
import type { LoadedMessaging } from "../channels/loaded-messaging.js";
import { telegramTargetFromConversation } from "../channels/telegram/telegram-destination.js";
import { channelIdForConversation, isNotifyCapableChannel } from "./proactive-notify.js";
import { listSeenNotifyDestinations } from "./seen-conversations.js";
import type { SeenConversation } from "./seen-conversations.js";

// The destination contract moved to @mono-agent/contracts; keep the
// historical export from this module.
export type { NotifyDestination } from "@mono-agent/contracts";

interface ResolveNotifyDestinationsInput {
  readonly loaded: LoadedMessaging;
  readonly artifactDir: string;
  /** App-lifetime cached sightings; omitted by standalone callers for a direct scan. */
  readonly seenDestinations?: readonly SeenConversation[];
  /** Whether a given channel is currently running (only running channels can deliver). */
  readonly isRunning: (id: ChannelId) => boolean;
}

/**
 * The conversations a native cron/webhook notification may be delivered to, used by
 * the app to infer a destination when a job/endpoint sets no explicit
 * `notifyConversationId`. Combines two id-free sources so the operator never types a conversationId:
 *  - conversations the agent has actually handled (run-artifact summaries), filtered to
 *    notify-capable + running channels, newest-first;
 *  - the adapter allowlist entries (when not allow-all), surfaced as candidates the agent
 *    can reach even before it has conversed there (covers a fresh single-user agent).
 * WhatsApp is excluded (no notify hook yet) so the agent never picks an undeliverable id;
 * Messenger (plugin) conversations the agent has already handled are included.
 */
/** Audience fields a destination check reads; any other channel owns its own checks. */
export interface NotifyAudience {
  readonly telegram?: { readonly allowAllChats: boolean; readonly allowedChatIds: readonly string[] } | undefined;
  readonly slack?: { readonly allowAllChannels: boolean; readonly allowedChannelIds: readonly string[] } | undefined;
}
/** Whether a Telegram chat or Slack channel conversation is inside the allowlist. */
export function notifyAudienceAllows(id: string, channel: ChannelId, { telegram, slack }: NotifyAudience): boolean {
  if (channel === "telegram" && telegram !== undefined) {
    const target = telegramTargetFromConversation(id);
    return target !== undefined && (telegram.allowAllChats || telegram.allowedChatIds.includes(String(target.chatId)));
  }
  if (channel === "slack" && slack !== undefined) {
    const target = id.split(":")[1]?.split("#")[0]?.toLowerCase();
    return target !== undefined && (slack.allowAllChannels || slack.allowedChannelIds.some((channelId) => channelId.toLowerCase() === target));
  }
  return true; // Other drivers own their own conversation namespaces and delivery checks.
}

export async function resolveNotifyDestinations(
  opts: ResolveNotifyDestinationsInput,
): Promise<readonly NotifyDestination[]> {
  const out: NotifyDestination[] = [];
  const present = new Set<string>();

  const { telegram, slack } = opts.loaded;
  const allowed = (id: string, channel: ChannelId) => notifyAudienceAllows(id, channel, { telegram, slack });
  const seen = opts.seenDestinations ?? await listSeenNotifyDestinations(opts.artifactDir);
  for (const sighting of seen) {
    if (!isNotifyCapableChannel(sighting.channelId) || !opts.isRunning(sighting.channelId) || !allowed(sighting.conversationId, sighting.channelId)) {
      continue;
    }
    out.push({
      conversationId: sighting.conversationId,
      channelId: sighting.channelId,
      ...(sighting.lastSeen === undefined ? {} : { lastSeen: sighting.lastSeen }),
    });
    present.add(sighting.conversationId);
  }

  if (opts.isRunning("telegram") && telegram && !telegram.allowAllChats) {
    for (const chatId of telegram.allowedChatIds) {
      addAllowlisted(out, present, `telegram:${chatId}`, "telegram");
    }
  }
  if (opts.isRunning("slack") && slack && !slack.allowAllChannels) {
    for (const channelId of slack.allowedChannelIds) {
      addAllowlisted(out, present, `slack:${channelId}`, "slack");
    }
  }

  return out;
}

/** Whether a run artifact can contribute a native-notify candidate (Telegram, Slack, Messenger). */
export function isNotifyDestinationConversationId(conversationId: string | undefined): boolean {
  const channelId = conversationId === undefined ? undefined : channelIdForConversation(conversationId);
  return isNotifyCapableChannel(channelId);
}

function addAllowlisted(
  out: NotifyDestination[],
  present: Set<string>,
  conversationId: string,
  channelId: ChannelId,
): void {
  if (present.has(conversationId)) {
    return;
  }
  present.add(conversationId);
  out.push({ conversationId, channelId, fromAllowlist: true });
}

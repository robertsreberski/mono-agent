import { notificationThreadTag } from "../../src/notification-format";

export const NOTIFICATION_SHOWN_MESSAGE_TYPE = "mono-agent:notification-shown";
export const isConsoleFocused = (): boolean => document.visibilityState === "visible" && document.hasFocus();

/** Best effort: some browsers don't expose declaratively displayed notifications here. */
export async function dismissThreadNotifications(threadId: string, options: {
  readonly inputOnly?: boolean;
  readonly canDismiss?: () => boolean;
}): Promise<void> {
  if (typeof Notification === "undefined" || Notification.permission !== "granted" || options.canDismiss?.() === false) return;
  try {
    const registration = await navigator.serviceWorker?.getRegistration?.();
    const notifications = await registration?.getNotifications?.();
    if (!notifications || options.canDismiss?.() === false) return;
    const tag = notificationThreadTag(threadId);
    for (const notification of notifications) {
      // data.threadId also matches older event-scoped tags and page fallback
      // notifications shown before the app was updated.
      if (notification.tag !== tag && notification.data?.threadId !== threadId) continue;
      if (options.inputOnly && notification.data?.kind !== "input.required") continue;
      notification.close();
    }
  } catch {
    // A missing/unavailable registration or a browser policy is not a read error.
  }
}

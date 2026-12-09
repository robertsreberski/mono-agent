import { createContext, useContext } from "react";

export type NotificationPreference =
  | "unsupported"
  | "prompt"
  | "disabled"
  | "enabled"
  | "denied"
  | "degraded";

export type NotificationFeedback = (message: string) => void;
export interface NotificationsValue {
  readonly preference: NotificationPreference;
  readonly permission: NotificationPermission | "unsupported";
  readonly optedIn: boolean;
  readonly enabled: boolean;
  readonly canTest: boolean;
  readonly cleanupPending: boolean;
  readonly busy: boolean;
  readonly setEnabled: (enabled: boolean, report?: NotificationFeedback) => Promise<void>;
  readonly reconnect: (report?: NotificationFeedback) => Promise<void>;
  readonly retryCleanup: (report?: NotificationFeedback) => Promise<void>;
  readonly test: (report?: NotificationFeedback) => Promise<void>;
}

export const NotificationsContext = createContext<NotificationsValue | null>(null);

export function useNotifications(): NotificationsValue {
  const value = useContext(NotificationsContext);
  if (!value) throw new Error("Notification controls require NotificationsProvider.");
  return value;
}

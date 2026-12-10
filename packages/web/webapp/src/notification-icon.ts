import { withRequestTimeout } from "./request-timeout";

export const DEFAULT_NOTIFICATION_ICON = "/icon-192.png";

/** Keep URL/response checks aligned with the standalone notification worker. */
export async function notificationAgentIcon(value: unknown): Promise<string> {
  const origin = window.location.origin;
  if (typeof value !== "string" || value.length > 1024) return DEFAULT_NOTIFICATION_ICON;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol) || url.username || url.password
      || url.search || url.hash || !/^\/api\/v1\/agents\/[^/]+\/logo\/[a-f0-9]{64}$/u.test(url.pathname)) return DEFAULT_NOTIFICATION_ICON;
    const response = await withRequestTimeout(1200, (signal) => fetch(url.href, {
      method: "HEAD", cache: "no-store", credentials: "same-origin", redirect: "error", signal,
    }));
    if (response.ok && /^(?:image\/(?:png|jpeg|webp))$/u.test(response.headers.get("content-type") ?? "")) return url.href;
  } catch { /* Notification delivery is independent of the logo. */ }
  return DEFAULT_NOTIFICATION_ICON;
}

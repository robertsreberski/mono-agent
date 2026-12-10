import { afterEach, expect, it, vi } from "vitest";
import { notificationAgentIcon } from "./notification-icon";

const logo = `/api/v1/agents/alpha/logo/${"a".repeat(64)}`;
afterEach(() => vi.unstubAllGlobals());

it("probes only same-origin, versioned logo paths and quietly falls back on a stale or unsafe asset", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  for (const bad of [undefined, `https://elsewhere.example${logo}`, `/icon-192.png`, `${logo}?v=1`, `${logo}#part`, "blob:http://localhost/example"]) {
    expect(await notificationAgentIcon(bad)).toBe("/icon-192.png");
  }
  expect(fetch).not.toHaveBeenCalled();
  const url = new URL(logo, window.location.origin).href;
  expect(await notificationAgentIcon(logo)).toBe(url);
  expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ method: "HEAD", redirect: "error", cache: "no-store" }));
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await notificationAgentIcon(logo)).toBe("/icon-192.png");
  fetch.mockRejectedValueOnce(new Error("blocked redirect"));
  expect(await notificationAgentIcon(logo)).toBe("/icon-192.png");
});

import type { BrowserTurnScope } from "@mono-agent/channel-operator/client";
import { confirmWebBrowserTurn, createWebSharedBrowserClient } from "../notification-client.js";

export const browserInstance = "10101010-1010-4010-8010-101010101010";

/** Scope received only at the synthetic operator, never from the browser receipt. */
export function browserScope(body: Record<string, unknown>): BrowserTurnScope {
  const { threadId, turnId, userMessageId } = (body.metadata as { web: BrowserTurnScope }).web;
  return { ...(body.browserIntent as BrowserTurnScope), threadId, turnId, userMessageId };
}

export async function grantBrowser(scope: BrowserTurnScope, stateDir: string) {
  const options = { stateDir };
  await confirmWebBrowserTurn(scope, "claim", options);
  const commands = await createWebSharedBrowserClient({ ...scope, admission: scope, client: "commands" }, options);
  const tool = await createWebSharedBrowserClient({ ...scope, admission: scope, client: "tool" }, options);
  await confirmWebBrowserTurn(scope, "bind", options);
  if (commands.status !== "connected" || tool.status !== "connected") throw new Error("Expected shared grants");
  return { commands, tool };
}

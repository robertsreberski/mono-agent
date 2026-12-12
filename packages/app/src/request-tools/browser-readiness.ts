import { resolveBrowserCommand } from "./browser-command.js";
import type { BrowserReadiness, BrowserReadinessOperator } from "@mono-agent/channel-operator";
import { networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";
import { BrowserCliSession, type BrowserCliOptions } from "./browser-cli.js";
import { isBrowserPolicyAllowed, isSharedBrowserToolAllowed } from "./shared-browser.js";

interface Options extends BrowserCliOptions {
  readonly sourceId: string;
  readonly policy: Parameters<typeof isBrowserPolicyAllowed>[0];
  /** Attest protected state just as for a request. Held through actual process settlement. */
  readonly acquire: () => Promise<{ releaseAfterSettlement(): void }>;
}

export function createBrowserReadiness(options: Options): BrowserReadinessOperator {
  const allowed = (tool: Parameters<typeof isSharedBrowserToolAllowed>[0]) => isSharedBrowserToolAllowed(tool, options.policy);
  const policy = { browser: isBrowserPolicyAllowed(options.policy), commands: allowed("Bash") || allowed("Exec"),
    status: allowed("BrowserStatus"), handoff: allowed("BrowserHandoff") };
  const native = options.sandboxPolicy?.mode === "native";
  const report = (cli: BrowserReadiness["cli"], state: BrowserReadiness["sandbox"]["state"] = "not_checked"): BrowserReadiness => ({
    version: 1, policy, cli, sandbox: { state,
      sharedLoopback: networkPolicyAllowsUrl(options.sandboxPolicy, "http://127.0.0.1/"),
      isolatedNetwork: !native || (options.sandboxPolicy?.network.mode !== "none" && options.sandboxPolicy?.network.mode !== "localhost") },
  });
  async function run(signal: AbortSignal) {
    const lease = await options.acquire();
    try {
      let command;
      try { command = await resolveBrowserCommand(options, signal); }
      catch { return report({ state: "failed" }); }
      if (!command) return report({ state: "missing" });
      signal.throwIfAborted();
      const cli = await BrowserCliSession.checkVersion(command, signal);
      return report(cli, native ? "native" : "off");
    } finally { lease.releaseAfterSettlement(); }
  }
  let busy = false;
  let next = 0;
  return {
    sourceId: options.sourceId,
    async check(caller) {
      if (!policy.browser || !policy.commands) return report({ state: "not_checked" });
      if (process.platform === "win32") return report({ state: "unsupported" });
      if (busy || performance.now() < next) return report({ state: "busy" });
      if (caller.aborted) return report({ state: "timeout" });
      busy = true;
      next = performance.now() + 1_000;
      const signal = AbortSignal.any([caller, AbortSignal.timeout(5_000)]);
      // Do not free the slot on client disconnect or a slow sandbox prepare.
      // Late preparation must observe cancellation and clean up without launch.
      const work = run(signal).catch(() => report({ state: "not_checked" }, "unavailable"))
        .finally(() => { busy = false; });
      return await Promise.race([work, new Promise<BrowserReadiness>((done) => {
        signal.addEventListener("abort", () => done(report({ state: "timeout" })), { once: true });
      })]);
    },
  };
}

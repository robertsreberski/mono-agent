// Strict recorder for settings, token publication, reconciliation, and CLI refusal.
import * as net from "node:net";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { afterEach, beforeEach, expect, vi } from "vitest";

const probes = vi.hoisted(() => [] as string[]);
export { probes };
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const { basename } = await import("node:path");
  type ProcessFn = (...args: unknown[]) => unknown;
  const forbidden = /(?:^|[\s/])(?:launchctl|systemctl|ps|sysctl|codesign|cua-driver|srt|bwrap|sandbox-exec|chromium|agent-browser)(?:$|\s)/u;
  const invoke = (target: ProcessFn, owner: unknown, args: unknown[]) => {
    const command = String(args[0]);
    if (forbidden.test(command)) {
      probes.push(basename(command)); throw new Error("An actual host probe is forbidden in a settings or token transaction.");
    }
    return Reflect.apply(target, owner, args);
  };
  const guard = <T>(method: T) => {
    const target = method as ProcessFn & { [promisify.custom]?: ProcessFn };
    function wrapped(this: unknown, ...args: unknown[]) { return invoke(target, this, args); }
    const custom = target[promisify.custom];
    if (custom !== undefined) Object.defineProperty(wrapped, promisify.custom, { value: (...args: unknown[]) => {
      // Stub only the lock's own processStartId evidence, including PID/boot
      // evidence for its actual lock owner. No other caller bypasses the guard.
      const stack = new Error().stack ?? "";
      if (stack.includes("settings-json-lock.") && stack.includes("processStartId")) {
        const [file, argv] = args;
        if (file === "/usr/sbin/sysctl" && JSON.stringify(argv) === '["-n","kern.bootsessionuuid"]') {
          return Promise.resolve({ stdout: "11111111-2222-4333-8444-555555555555\n", stderr: "" });
        }
        if (file === "/bin/ps" && JSON.stringify(argv) === JSON.stringify(["-p", String(process.pid), "-o", "lstart="])) {
          return Promise.resolve({ stdout: "Sat Jan 1 01:00:00 2000\n", stderr: "" });
        }
      }
      return invoke(custom, undefined, args);
    } });
    return wrapped as T;
  };
  return { ...actual, execFile: guard(actual.execFile), execFileSync: guard(actual.execFileSync), spawn: guard(actual.spawn), spawnSync: guard(actual.spawnSync),
    exec: guard(actual.exec), execSync: guard(actual.execSync), fork: () => { probes.push("fork"); throw new Error("An actual host probe is forbidden in a settings or token transaction."); } };
});
const uncalled = (surface: string) => () => { probes.push(surface); throw new Error("An actual host probe is forbidden in a settings or token transaction."); };
vi.mock("../channels/channel-plugins.js", async (original) => ({
  ...await original<typeof import("../channels/channel-plugins.js")>(),
  resolveConfiguredChannelPlugins: () => { probes.push("plugin"); throw new Error("plugin import forbidden"); },
}));
vi.mock("@mono-agent/web", async (original) => ({
  ...await original<typeof import("@mono-agent/web")>(),
  deliverWebNotification: () => { probes.push("notify"); throw new Error("notification forbidden"); },
}));
beforeEach(() => {
  vi.spyOn(net.Server.prototype, "listen").mockImplementation(uncalled("listen"));
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(uncalled("connect"));
  vi.spyOn(dns, "lookup").mockImplementation(uncalled("dns"));
  vi.spyOn(dnsPromises, "lookup").mockImplementation(uncalled("dns"));
  for (const resolver of [dns, dnsPromises]) {
    for (const method of ["resolve", "resolve4", "resolve6", "resolveAny"] as const) {
      vi.spyOn(resolver, method).mockImplementation(uncalled("dns"));
      vi.spyOn(resolver.Resolver.prototype, method).mockImplementation(uncalled("dns"));
    }
    vi.spyOn(resolver, "Resolver").mockImplementation(function () { return uncalled("dns")(); });
  }
  vi.stubGlobal("fetch", uncalled("fetch"));
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  expect(probes.splice(0)).toEqual([]);
});

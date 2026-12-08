import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { WebConsoleAppearance, WebConsoleStartupMode } from "@mono-agent/web";

export const WEB_APPEARANCE_STARTUP_ENV = "MONO_AGENT_WEB_APPEARANCE_STARTUP";
const WEB_PACKAGE_NAME = "@mono-agent/web";

export async function inspectConsoleAppearance(stateDir: string): Promise<{ appearance: WebConsoleAppearance; requestId: string | null } | undefined> {
  const web = await import(WEB_PACKAGE_NAME) as typeof import("@mono-agent/web");
  return await web.inspectWebConsoleAppearance({ stateDir });
}

/** Legacy Linux ExecStart used env -i, so its own cgroup is the supervisor signal. */
export async function inLinuxWebServiceCgroup(
  readCgroup = () => readFile("/proc/self/cgroup", "utf8"),
): Promise<boolean> {
  const cgroups = await readCgroup().catch(() => undefined);
  if (cgroups === undefined) return false;
  const { SYSTEMD_WEB_IDENTITY, systemdUnitName } = await import("../systemd/systemd.js");
  const unit = systemdUnitName(SYSTEMD_WEB_IDENTITY);
  return cgroups.split("\n").some((line) => {
    // Use only cgroup v2 or the named v1 systemd hierarchy, not an arbitrary
    // resource controller. Do not equate matching CLI arguments with ownership.
    const path = /^(?:0::|[1-9]\d*:name=systemd:)(\/.*)$/u.exec(line)?.[1];
    return path?.endsWith(`/${unit}`) === true;
  });
}

/** Put only a one-shot intent in the supervisor's environment, not another settings owner. */
export async function managedAppearanceStartup(stateDir: string, options: { theme?: string; name?: string }): Promise<string> {
  if (options.theme === undefined && options.name === undefined) return "seed";
  const prior = await inspectConsoleAppearance(stateDir);
  return JSON.stringify({
    requestId: randomUUID(),
    previousRequestId: prior?.requestId ?? null,
    replaceTheme: options.theme !== undefined,
    replaceName: options.name !== undefined,
  } satisfies WebConsoleStartupMode);
}

export function parseAppearanceStartup(raw: string | undefined, managed: boolean): WebConsoleStartupMode | undefined {
  if (raw === undefined) return managed ? "seed" : undefined;
  if (raw === "seed") return raw;
  const value = JSON.parse(raw) as Record<string, unknown> | null;
  const id = (candidate: unknown): candidate is string => typeof candidate === "string" && /^[a-f0-9-]{36}$/u.test(candidate);
  if (value === null || !id(value.requestId) || (value.previousRequestId !== null && !id(value.previousRequestId))
    || typeof value.replaceTheme !== "boolean" || typeof value.replaceName !== "boolean"
    || value.requestId === value.previousRequestId || (!value.replaceTheme && !value.replaceName)) {
    throw new Error("Invalid managed console appearance startup request.");
  }
  return { requestId: value.requestId, previousRequestId: value.previousRequestId, replaceTheme: value.replaceTheme, replaceName: value.replaceName };
}

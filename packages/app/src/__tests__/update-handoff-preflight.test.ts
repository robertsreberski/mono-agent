import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runUpdatePreflight } from "../service/update/handoff-preflight.js";
import type { UpdatePreflightResult } from "../service/update/handoff-preflight.js";
import { ensurePrivateUpdatesDirectory, updatePaths } from "../service/update/policy.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => { for (const f of created.splice(0)) f.cleanup(); });

async function npmHost(channel: "nightly" | "stable" = "nightly") {
  const f = createUpdateFixture();
  created.push(f);
  f.git(f.work, "tag", "-a", "-m", "release", `v${STARTING_VERSION}`);
  f.git(f.work, "push", "-q", "origin", `v${STARTING_VERSION}`);
  const main = f.publish("feat: nightly");
  const npmRoot = join(f.root, "global", "lib", "node_modules", "@mono-agent", "app");
  mkdirSync(join(npmRoot, "dist"), { recursive: true });
  writeFileSync(join(npmRoot, "package.json"), `${JSON.stringify({ name: "@mono-agent/app", version: STARTING_VERSION })}\n`);
  writeFileSync(join(npmRoot, "dist", "cli.js"), "");
  await ensurePrivateUpdatesDirectory(updatePaths(f.home));
  f.writePolicy({ schema: "mono-agent.update-policy.v2", sourceKind: "npm-install", packageRoot: realpathSync(npmRoot), checkoutPath: undefined, channel, trustedUpstreams: [f.upstream] });
  const env = { ...f.env({ packageRoot: npmRoot }), platform: "darwin" as const,
    launchctl: async () => ({ code: 113, stdout: "", stderr: "Could not find service" }) };
  const preflight = async (overrides: Partial<Parameters<typeof runUpdatePreflight>[0]> = {}): Promise<UpdatePreflightResult> => await runUpdatePreflight({
    env, operationId: "op-0123456789abcdef", guiDomain: async () => true, freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }), ...overrides,
  });
  return { f, main, npmRoot: realpathSync(npmRoot), preflight };
}

const codes = (result: UpdatePreflightResult): string[] => (result.kind === "refused" ? result.refusals.map((refusal) => refusal.code) : []);

describe("first move preflight", () => {
  it("pins the endpoint, release, tag and main, the fixed clone paths and the cohort; never creates the clone", async () => {
    const { f, main, npmRoot, preflight } = await npmHost();
    const result = await preflight();
    expect(result.kind).toBe("handoff");
    if (result.kind !== "handoff") return;
    expect(result.plan).toMatchObject({
      npm: { packageRoot: npmRoot, version: STARTING_VERSION },
      clone: { repo: join(f.home, ".mono-agent", "updates", "source", "repo") },
      pins: { endpoint: f.upstream, installedVersion: STARTING_VERSION, mainCommit: main },
      cohort: [], managedElsewhere: [], notRunning: [],
    });
    expect(() => realpathSync(join(f.home, ".mono-agent", "updates", "source"))).toThrow();
  });

  it("refuses stable, a subset, an occupied path, low disk and a missing release with fixed texts", async () => {
    expect(codes(await (await npmHost("stable")).preflight())).toEqual(["npm-stable-check-only"]);
    const { f, preflight } = await npmHost();
    expect(codes(await preflight({ selection: { agents: ["atlas"], console: false } }))).toEqual(["handoff-requires-all"]);
    mkdirSync(join(f.home, ".mono-agent", "updates", "source"));
    const occupied = await preflight({ freeBytes: async () => ({ device: "1", free: 1024 ** 3 }) });
    expect(codes(occupied)).toEqual(["managed-clone-path-unsafe", "disk-space-low"]);
    expect(occupied).toMatchObject({ kind: "refused", refusals: expect.arrayContaining([
      expect.objectContaining({ code: "disk-space-low", message: expect.stringContaining("~/.mono-agent/updates/discarded") }),
    ]) });
    expect(occupied.kind === "refused" && occupied.refusals[0]!.message).toMatch(/^The managed checkout location cannot be verified\./u);
    const missing = await npmHost();
    missing.f.git(missing.f.upstream, "tag", "-d", `v${STARTING_VERSION}`);
    const unproved = await missing.preflight();
    expect(codes(unproved)).toEqual(["npm-baseline-unproved"]);
    expect(unproved.kind === "refused" && unproved.refusals[0]!.message).toMatch(/^The installed npm release could not be verified on trusted main\./u);
  });
});

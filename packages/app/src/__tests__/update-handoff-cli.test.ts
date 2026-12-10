import { realpathSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runUpdateCommand } from "../cli/commands/update-command.js";
import { APPLY_JOURNAL_SCHEMA, writeApplyJournal } from "../service/update/apply-journal.js";
import type { ApplyJournal } from "../service/update/apply-journal.js";
import { UPDATER_LAUNCHD_LABEL } from "../service/update/apply-updater.js";
import { HANDOFF_PLAN_SCHEMA, handoffRevision } from "../service/update/handoff-plan.js";
import type { HandoffPlan } from "../service/update/handoff-plan.js";
import { managedClonePaths } from "../service/update/managed-clone.js";
import { ensurePrivateUpdatesDirectory, updatePaths } from "../service/update/policy.js";
import { createUpdateFixture, STARTING_VERSION } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const created: UpdateFixture[] = [];
afterEach(() => { for (const f of created.splice(0)) f.cleanup(); });
const at = "2030-01-02T12:00:00.000Z";
const OP = "op-0123456789abcdef";

function setup() {
  const f = createUpdateFixture();
  created.push(f);
  const clone = managedClonePaths(f.home);
  const plan: HandoffPlan = {
    schema: HANDOFF_PLAN_SCHEMA, operationId: OP,
    npm: { packageRoot: "/opt/example/lib/node_modules/@mono-agent/app", cliPath: "/opt/example/lib/node_modules/@mono-agent/app/dist/cli.js", version: STARTING_VERSION },
    clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
    pins: { endpoint: f.upstream, installedVersion: STARTING_VERSION, tagObject: "c".repeat(40), tagCommit: "a".repeat(40), mainCommit: "b".repeat(40) },
    tools: { node: realpathSync(process.execPath), git: realpathSync("/usr/bin/git") },
    cohort: [{ id: "a", kind: "agent", label: "com.mono-agent.atlas-0123abcd", helperSourceGuard: false }, { id: "w", kind: "web-console", label: "com.mono-agent-web", helperSourceGuard: null }],
    managedElsewhere: [], notRunning: [],
  };
  return { f, plan, env: f.env({ platform: "darwin" }) };
}

describe("update CLI — moving an npm host to the managed clone", () => {
  it("states the move, admits it from the npm runner, follows it and names the clone's command", async () => {
    const { plan, env } = setup();
    const output: string[] = [];
    const submitMove = vi.fn(async () => ({ kind: "submitted" as const, reconciled: false }));
    const code = await runUpdateCommand([], env, (text) => { output.push(text); }, {
      reconcile: async () => undefined, probes: () => ({}),
      preflight: async () => ({ kind: "handoff", plan, restart: ["com.mono-agent.atlas-0123abcd", "com.mono-agent-web"], onTarget: [] }),
      submitMove,
      follow: async () => ({ state: "terminal", outcome: { result: "succeeded", at } }) as unknown as ApplyJournal,
    });
    expect(code).toBe(0);
    expect(submitMove).toHaveBeenCalledWith(env, { kind: "new", plan });
    const text = output.join("");
    expect(text).toContain("First move: the updater creates and builds the managed clone at ~/.mono-agent/updates/source/repo");
    expect(text).toContain("each moves to the clone: atlas, web console");
    expect(text).toContain('node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"');
  });

  it("resumes an interrupted move with the plain command and refuses anything else until then", async () => {
    const { f, plan, env } = setup();
    await ensurePrivateUpdatesDirectory(updatePaths(f.home));
    const journal: ApplyJournal = {
      schema: APPLY_JOURNAL_SCHEMA, operationId: OP, checkoutPath: plan.clone.repo, target: { channel: "nightly", commit: plan.pins.mainCommit },
      handoff: { plan, progress: { stage: "transferring", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" },
        build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } } },
      state: "resumable", createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "handoff:resumable", at }],
      services: [], updater: { label: UPDATER_LAUNCHD_LABEL }, outcome: null,
    };
    await writeApplyJournal(updatePaths(f.home), journal);
    const preflight = vi.fn();
    const submitMove = vi.fn(async () => ({ kind: "submitted" as const, reconciled: false }));
    const output: string[] = [];
    expect(await runUpdateCommand(["--agent", "atlas"], env, (text) => { output.push(text); }, { reconcile: async () => undefined, preflight, submitMove })).toBe(1);
    expect(output.join("")).toContain("Resume the interrupted move before starting a different update");
    expect(submitMove).not.toHaveBeenCalled();
    output.length = 0;
    const code = await runUpdateCommand([], env, (text) => { output.push(text); }, {
      reconcile: async () => undefined, preflight, submitMove,
      follow: async () => ({ state: "terminal", outcome: { result: "succeeded", at } }) as unknown as ApplyJournal,
    });
    expect(code).toBe(0);
    expect(preflight).not.toHaveBeenCalled();
    expect(submitMove).toHaveBeenCalledWith(env, { kind: "resume", operationId: OP, revision: handoffRevision(journal), plan });
    expect(output.join("")).toContain(`Resuming the interrupted move ${OP}`);
  });

  it("stops following at once when the move becomes resumable and says how to resume it", async () => {
    const { f, plan, env } = setup();
    const paths = updatePaths(f.home);
    await ensurePrivateUpdatesDirectory(paths);
    const output: string[] = [];
    const started = Date.now();
    const code = await runUpdateCommand([], env, (text) => { output.push(text); }, {
      reconcile: async () => undefined, probes: () => ({}),
      preflight: async () => ({ kind: "handoff", plan, restart: [], onTarget: [] }),
      // The updater runs and is interrupted after a stop: the journal is left resumable.
      submitMove: async () => {
        await writeApplyJournal(paths, {
          schema: APPLY_JOURNAL_SCHEMA, operationId: OP, checkoutPath: plan.clone.repo, target: { channel: "nightly", commit: plan.pins.mainCommit },
          handoff: { plan, progress: { stage: "transferring", attempt: 1, reservation: { source: "1:1", repo: "1:2", gitDir: "1:3" },
            build: { pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", targetVersion: "0.28.0" } } },
          state: "resumable", createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "handoff:resumable", at }],
          services: [], updater: { label: UPDATER_LAUNCHD_LABEL }, outcome: null,
        });
        return { kind: "submitted" as const, reconciled: false };
      },
    });
    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(output.join("")).toContain("Run `mono-agent update` again to resume it");
  });

  it("names a member that needs manual repair and says the move cannot finish until it is repaired", async () => {
    const { plan, env } = setup();
    const output: string[] = [];
    const code = await runUpdateCommand([], env, (text) => { output.push(text); }, {
      reconcile: async () => undefined, probes: () => ({}),
      preflight: async () => ({ kind: "handoff", plan, restart: [], onTarget: [] }),
      submitMove: async () => ({ kind: "submitted" as const, reconciled: false }),
      follow: async () => ({ state: "resumable", outcome: null, services: [
        { id: "a", kind: "agent", label: "com.mono-agent.atlas-0123abcd", state: "needs-repair", updatedAt: at, detail: "its definitions match neither what this update stopped nor the replacement it wrote. Repair it on the host" },
      ] }) as unknown as ApplyJournal,
    });
    expect(code).toBe(1);
    const text = output.join("");
    expect(text).toContain("atlas needs manual repair: its definitions match neither");
    expect(text).toContain("The move cannot finish until the services above are repaired");
  });
});

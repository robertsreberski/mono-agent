import { describe, expect, it } from "vitest";

import { parseHostUpdateOperation, parseHostUpdateView } from "../../host-update-validate";
import type { DisplayUpdateOperation } from "../../host-update-validate";
import { fleetNightly, fleetOperation, stableReleases, view } from "../../test/host-update-fixtures";
import {
  agentStats, AGENT_ANNOUNCE_INTERVAL_MS, behindSummary, cohortText, entryHeadline, nextAnnouncement, operationDuration, overallFraction, restartCohort, segmentShares, stepText,
} from "./host-update-progress";

const NOW = Date.parse("2030-01-02T12:00:00.000Z");
const parsed = (operation: ReturnType<typeof fleetOperation>): DisplayUpdateOperation => parseHostUpdateOperation({ operation })!;

describe("host update progress rules", () => {
  it("weights the bar by fixed segment shares and gives a skipped segment's share to the others", () => {
    const building = parsed(fleetOperation("building", NOW)).progress!;
    // prepare (3) done + build (25) at 3/6, of 3 + 25 + 22 + 40 + 10.
    expect(overallFraction(building)).toBeCloseTo((3 + 25 * 0.5) / 100, 5);
    const noConsole = { segments: building.segments.map((segment) => (segment.id === "console" ? { ...segment, state: "skipped" as const } : segment)) };
    expect(overallFraction(noConsole)).toBeCloseTo((3 + 25 * 0.5) / 90, 5);
    expect(segmentShares(noConsole).map((entry) => entry.segment.id)).toEqual(["prepare", "build", "preflight", "agents"]);
    expect(segmentShares(noConsole).reduce((sum, entry) => sum + entry.share, 0)).toBeCloseTo(1, 5);
    // Indeterminate (no total) counts nothing until it ends; done counts in full.
    const coarse = parsed(fleetOperation("preflight", NOW)).progress!;
    expect(overallFraction(coarse)).toBeCloseTo(28 / 100, 5);
    expect(overallFraction(parsed(fleetOperation("succeeded", NOW)).progress!)).toBe(1);
  });

  it("names each step in fixed text with its count, and an unknown step generically", () => {
    expect(stepText({ code: "installing", since: "x", completed: 3, total: 6 })).toBe("Installing dependencies · step 4 of 6");
    expect(stepText({ code: "inspecting", since: "x", completed: 5, total: 17 })).toBe("Inspecting services · 5 of 17");
    expect(stepText({ code: "restarting-agents", since: "x", completed: 7, total: 14 })).toBe("Restarting agents · 7 of 14 done");
    expect(stepText({ code: "restarting-agents", since: "x", completed: 7, total: 14 }, "kestrel")).toBe("Restarting kestrel · 8 of 14");
    expect(stepText({ code: "staging", since: "x", completed: 0, total: 2 })).toBe("Preparing the new runtime");
    expect(stepText({ code: "unknown", since: "x" })).toBe("Working");
  });

  it("counts agents only: the console is never one of them", () => {
    const stats = agentStats(fleetNightly.services);
    expect(stats).toEqual({ total: 17, running: 16, onTarget: 2, needsRestart: 14, notRunning: 1, unknown: 0 });
    expect(agentStats(fleetNightly.services.filter((row) => row.kind === "web-console")).total).toBe(0);
  });

  it("says how far behind an install is from the host's counts or the commit range, never from the highlight groups", () => {
    // Three groups survive the highlight bound; the host counted four releases.
    expect(stableReleases.highlights?.releases).toHaveLength(3);
    expect(behindSummary(stableReleases)).toEqual({ commits: 142, releases: 4 });
    expect(behindSummary(fleetNightly)).toEqual({ commits: 23, releases: 1 });
    // An older host (no release count): commits only, whatever the highlights hold.
    const { behind: _behind, ...older } = fleetNightly;
    expect(behindSummary(older)).toEqual({ commits: 23 });
    expect(behindSummary({ behind: undefined, changes: null })).toEqual({});
  });

  it("splits an entry into its first sentence and the rest", () => {
    expect(entryHeadline("Refine the question card. Choices are calmer tiles.")).toEqual({ headline: "Refine the question card.", rest: "Choices are calmer tiles." });
    expect(entryHeadline("Fix `mono-agent validate` for e.g. example agents.")).toEqual({ headline: "Fix `mono-agent validate` for e.g. example agents.", rest: "" });
    expect(entryHeadline("Short. Rest")).toEqual({ headline: "Short. Rest", rest: "" });
  });

  it("measures a finished operation from its host stamps, never guessing without a start", () => {
    expect(operationDuration({ startedAt: "2030-01-02T12:00:00.000Z", updatedAt: "2030-01-02T12:06:39.000Z" })).toBe("6m 39s");
    expect(operationDuration({ updatedAt: "2030-01-02T12:06:39.000Z" })).toBeUndefined();
  });

  it("announces phase changes, agent milestones at most every 30 seconds, and the result", () => {
    const agents = parsed(fleetOperation("agents", NOW));
    const first = nextAnnouncement(agents, undefined, NOW)!;
    expect(first.text).toBe("Update: restarting agents.");
    expect(nextAnnouncement(agents, first, NOW + 1_000)).toBeUndefined();
    // The next snapshot: one more agent updated, in its rows and the host's agents segment alike.
    const more = { ...agents, services: agents.services.map((row) => (row.state === "restarting" ? { ...row, state: "new" as const } : row)),
      progress: { ...agents.progress!, segments: agents.progress!.segments.map((segment) => (segment.id === "agents" ? { ...segment, completed: 8 } : segment)) } };
    expect(nextAnnouncement(more, first, NOW + 5_000)).toBeUndefined();
    expect(nextAnnouncement(more, first, NOW + AGENT_ANNOUNCE_INTERVAL_MS)?.text).toBe("8 of 14 agents updated.");
    const done = nextAnnouncement(parsed(fleetOperation("succeeded", NOW)), first, NOW + 1)!;
    expect(done.text).toBe("Update succeeded.");
    expect(nextAnnouncement(parsed(fleetOperation("succeeded", NOW)), done, NOW + 2)).toBeUndefined();
    // An older host: its coarse stage.
    expect(nextAnnouncement(parsed(fleetOperation("older-host", NOW)), undefined, NOW)?.text).toBe("Update: restarting services.");
  });
});

describe("one restart cohort", () => {
  it("counts the heading, the step, the bar and spoken milestones from the host's agents segment, skips apart from updates", () => {
    const wire = fleetOperation("agents", NOW);
    // One agent was left alone during the restarts (it changed since planning): done in the bar, never "updated".
    const skippedId = wire.services.find((row) => row.state === "restarting")!.id;
    const services = wire.services.map((row) => (row.id === skippedId ? { id: row.id, kind: row.kind, displayName: row.displayName, state: "skipped-changed" as const, since: row.since! } : row));
    const operation = parsed({ ...wire, services, progress: { ...wire.progress!, step: { code: "restarting-agents", since: wire.progress!.step!.since, completed: 8, total: 14 },
      segments: wire.progress!.segments.map((segment) => (segment.id === "agents" ? { ...segment, completed: 8 } : segment)) } });
    expect(restartCohort(operation)).toEqual({ total: 14, done: 8, updated: 7, skipped: 1 });
    expect(cohortText(restartCohort(operation))).toBe("7 of 14 updated");
    expect(stepText(operation.progress!.step!, "lumen")).toBe("Restarting lumen · 9 of 14");
    const first = nextAnnouncement(parsed(wire), undefined, NOW)!;
    expect(nextAnnouncement(operation, first, NOW + AGENT_ANNOUNCE_INTERVAL_MS)?.text).toBe("7 of 14 agents updated, 1 skipped.");
    // An older host: its rows, a skipped agent outside the sequence.
    const older = parsed({ ...fleetOperation("older-host", NOW), services: services.map(({ since: _since, ...row }) => row) });
    expect(restartCohort(older)).toEqual({ total: 13, done: 7, updated: 7, skipped: 1 });
  });

  it("announces an interrupted operation once, with nothing in progress", () => {
    const interrupted = parsed(fleetOperation("interrupted", NOW));
    expect(interrupted.progress!.segments.some((segment) => segment.state === "active")).toBe(false);
    const said = nextAnnouncement(interrupted, undefined, NOW)!;
    expect(said.text).toBe("Update interrupted.");
    expect(nextAnnouncement(interrupted, said, NOW + 60_000)).toBeUndefined();
  });
});

describe("host update wire parsing", () => {
  it("keeps the new optional fields and degrades unknown codes locally", () => {
    const wire = fleetOperation("agents", NOW);
    const newer = {
      ...wire,
      progress: { ...wire.progress!, phase: "teleporting", step: { code: "warping", since: wire.progress!.step!.since },
        segments: [...wire.progress!.segments, { id: "verification", state: "active", completed: 0, total: 1 }] },
      services: wire.services.map((row) => (row.state === "restarting" ? { ...row, step: "dancing" } : row)),
    };
    const operation = parseHostUpdateOperation({ operation: newer })!;
    expect(operation.startedAt).toBe(wire.startedAt);
    expect(operation.progress).toMatchObject({ phase: "unknown", step: { code: "unknown" }, detailed: true });
    expect(operation.progress!.segments.map((segment) => segment.id)).toEqual(["prepare", "build", "preflight", "agents", "console"]);
    expect(operation.services.find((row) => row.state === "restarting")).toMatchObject({ step: "unknown", since: expect.any(String) });
  });

  it("drops malformed progress so the coarse view remains, and parses an older host without it", () => {
    const wire = fleetOperation("agents", NOW);
    for (const progress of [{ segments: "no" }, { phase: "agents", segments: [{ id: "agents", completed: -1, total: 3 }] }, { phase: "agents", segments: Array(20).fill({}) }]) {
      const operation = parseHostUpdateOperation({ operation: { ...wire, progress } })!;
      expect(operation).not.toHaveProperty("progress");
      expect(operation.result).toBe("active");
    }
    const older = parseHostUpdateOperation({ operation: fleetOperation("older-host", NOW) })!;
    expect(older).not.toHaveProperty("progress");
    expect(older).not.toHaveProperty("startedAt");
  });

  it("keeps the coarse stage when no segment is usable: none at all, or only ones this console does not know", () => {
    const wire = fleetOperation("building", NOW);
    for (const segments of [[], [{ id: "teleport", state: "active", completed: 1, total: 2 }, { id: "warp", state: "pending", completed: 0, total: null }]]) {
      const operation = parseHostUpdateOperation({ operation: { ...wire, progress: { ...wire.progress!, phase: "agents", segments } } })!;
      expect(operation).not.toHaveProperty("progress");
      expect(operation.stage).toBe("building");
    }
    // One known segment among future ones is still drawn.
    const mixed = parseHostUpdateOperation({ operation: { ...wire, progress: { ...wire.progress!, segments: [...wire.progress!.segments, { id: "teleport", state: "active", completed: 1, total: 2 }] } } })!;
    expect(mixed.progress!.segments).toHaveLength(5);
  });

  it("bounds highlights and the behind count, dropping malformed ones without losing the status", () => {
    const ok = parseHostUpdateView(view(stableReleases))!;
    expect(ok.update.state === "ready" && ok.update.status).toMatchObject({ behind: { commits: 142, releases: 4 }, highlights: { truncated: true } });
    const bad = parseHostUpdateView(view({ ...stableReleases, behind: { commits: -1, releases: "four" }, highlights: { releases: [{ version: "<script>", entries: ["x"] }], truncated: false } } as never))!;
    expect(bad.update.state === "ready" && bad.update.status).not.toHaveProperty("highlights");
    expect(bad.update.state === "ready" && bad.update.status).not.toHaveProperty("behind");
    // A malformed part goes on its own.
    const half = parseHostUpdateView(view({ ...stableReleases, behind: { commits: 142, releases: -2 } } as never))!;
    expect(half.update.state === "ready" && half.update.status.behind).toEqual({ commits: 142 });
    const many = parseHostUpdateView(view({ ...stableReleases, highlights: { truncated: false, releases: [{ version: "unreleased", entries: Array.from({ length: 150 }, (_, index) => `Add example ${String(index)}.`) }] } }))!;
    const highlights = many.update.state === "ready" ? many.update.status.highlights : undefined;
    expect(highlights?.releases[0]!.entries).toHaveLength(100);
    expect(highlights?.truncated).toBe(true);
  });
});

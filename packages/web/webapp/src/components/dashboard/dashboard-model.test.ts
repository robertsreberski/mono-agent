import { describe, expect, it } from "vitest";
import { agent, project, thread } from "../../test/fixtures";
import type { ThreadSummary } from "../../types";
import {
  agentInitials,
  agentShortLabel,
  dashboardKindIcon,
  dashboardThreadKind,
  groupRunningThreads,
  isRecentThread,
  mergeRunningThreads,
  runningCardPending,
  runningCardStatus,
  runningCardStatusParts,
  runningThreadCount,
  threadProjectLabel,
} from "./dashboard-model";

describe("agent initials", () => {
  it.each([
    ["Mono Agent", "MA"],
    ["mono-agent", "MA"],
    ["personal_assistant", "PA"],
    ["Alpha", "AL"],
    ["a", "A"],
    ["Alpha Beta Gamma", "AB"],
  ])("renders %s as %s", (label, expected) => {
    expect(agentInitials(label)).toBe(expected);
  });

  it("captions the square with the label's first word", () => {
    expect(agentShortLabel("Personal Agent")).toBe("Personal");
    expect(agentShortLabel("Mono Maintainer")).toBe("Mono");
    expect(agentShortLabel("mono-agent")).toBe("mono-agent");
    expect(agentShortLabel("   ")).toBe("   ");
  });

  it("never leaves the square empty", () => {
    expect(agentInitials("")).toBe("A");
    expect(agentInitials("   ")).toBe("A");
    expect(agentInitials("-")).toBe("A");
  });
});

describe("conversation kind", () => {
  it("puts trouble ahead of how the conversation started", () => {
    // A cron run that failed is a failure first: the operator has to see it,
    // and the trigger badge on the row still says where it came from.
    const failedCron = thread("failed-cron", "alpha", {
      trigger: { kind: "cron", jobId: "daily" },
      runState: { status: "failed" },
    });
    expect(dashboardThreadKind(failedCron)).toBe("alert");
    expect(dashboardKindIcon("alert")).toBe("alert");
  });

  it("reads the outcome, not the words the status line chose", () => {
    const jobFailure = thread("job", "alpha", {
      runState: { status: "complete", finishedAt: "2026-09-07T10:00:00.000Z" },
      jobActivity: {
        queued: 0,
        starting: 0,
        running: 0,
        latestTerminal: { state: "timed_out", completedAt: "2026-09-07T10:01:00.000Z" },
      },
    });
    expect(dashboardThreadKind(jobFailure)).toBe("alert");
  });

  it("calls a running conversation ordinary, whatever it is retrying", () => {
    expect(dashboardThreadKind(thread("live", "alpha", { runState: { status: "running" } })))
      .toBe("chat");
  });

  it.each([
    [{ kind: "cron" as const, jobId: "daily" }, "cron", "clock"],
    [{ kind: "webhook" as const }, "webhook", "activity"],
  ])("maps %o to %s", (trigger, kind, icon) => {
    const row = thread("triggered", "alpha", { trigger });
    expect(dashboardThreadKind(row)).toBe(kind);
    expect(dashboardKindIcon(dashboardThreadKind(row))).toBe(icon);
  });

  it("falls back to an ordinary conversation", () => {
    expect(dashboardThreadKind(thread("plain", "alpha"))).toBe("chat");
    expect(dashboardKindIcon("chat")).toBe("threads");
  });
});

describe("recent filter", () => {
  const cron = thread("cron", "alpha", { trigger: { kind: "cron", jobId: "daily" } });
  const webhook = thread("hook", "alpha", { trigger: { kind: "webhook" } });
  const plain = thread("plain", "alpha");

  it("keeps a cron channel out of Recent, and nothing else", () => {
    expect(isRecentThread(cron)).toBe(false);
    expect(isRecentThread(webhook)).toBe(true);
    expect(isRecentThread(plain)).toBe(true);
  });

  it("keeps a project's conversations in the list, labelled rather than hidden", () => {
    const member = thread("member", "alpha", { projectId: "p1", projectName: "Console" });
    expect(isRecentThread(member)).toBe(true);
    expect(isRecentThread({ ...member, archivedAt: "2026-07-18T10:00:00.000Z" })).toBe(true);
    // A cron channel is still out of both buckets.
    expect(isRecentThread({ ...cron, archivedAt: "2026-07-18T10:00:00.000Z" })).toBe(false);
  });
});

describe("project label", () => {
  const loaded = { alpha: [project("p1", "alpha", { name: "Console work", color: "blue" })] };

  it("prefers the loaded project, falls back to the name the row carries", () => {
    const member = thread("member", "alpha", { projectId: "p1", projectName: "Stale name" });
    expect(threadProjectLabel(member, loaded)).toEqual({ name: "Console work", color: "blue" });
    // Another agent's card: this console holds no project list for it, so the
    // row's own name labels it, without a colour to claim.
    const foreign = thread("foreign", "beta", { projectId: "p9", projectName: "Their project" });
    expect(threadProjectLabel(foreign, loaded)).toEqual({ name: "Their project", color: "default" });
    // Nothing to say about a conversation that belongs to its agent.
    expect(threadProjectLabel(thread("plain", "alpha"), loaded)).toBeUndefined();
    // A member with neither a loaded project nor a carried name says nothing
    // rather than inventing a label.
    expect(threadProjectLabel(thread("bare", "beta", { projectId: "p9" }), loaded)).toBeUndefined();
  });
});

describe("running groups", () => {
  const agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })];
  const running = [
    thread("beta-new", "beta", { updatedAt: "2026-09-07T12:00:00.000Z" }),
    thread("alpha-old", "alpha", { updatedAt: "2026-09-07T09:00:00.000Z" }),
    thread("alpha-new", "alpha", { updatedAt: "2026-09-07T11:00:00.000Z" }),
  ];

  it("keeps the console's agent order and sorts newest first inside each group", () => {
    const groups = groupRunningThreads(running, agents);

    expect(groups.map((group) => group.agent.sourceId)).toEqual(["alpha", "beta"]);
    expect(groups[0]?.threads.map((item) => item.id)).toEqual(["alpha-new", "alpha-old"]);
    expect(runningThreadCount(groups)).toBe(3);
  });

  it("breaks a tie on the identifier so the order cannot flicker", () => {
    const sameInstant = [
      thread("z-thread", "alpha", { updatedAt: "2026-09-07T11:00:00.000Z" }),
      thread("a-thread", "alpha", { updatedAt: "2026-09-07T11:00:00.000Z" }),
    ];
    expect(groupRunningThreads(sameInstant, agents)[0]?.threads.map((item) => item.id))
      .toEqual(["a-thread", "z-thread"]);
    expect(groupRunningThreads([...sameInstant].reverse(), agents)[0]?.threads.map((item) => item.id))
      .toEqual(["a-thread", "z-thread"]);
  });

  it("drops a conversation whose agent has left discovery", () => {
    // The store's projection is the CACHE's set and knows nothing about
    // discovery; a browser can hold conversations for an agent that is gone.
    const groups = groupRunningThreads(running, [agent("alpha", { label: "Alpha" })]);

    expect(groups.map((group) => group.agent.sourceId)).toEqual(["alpha"]);
    expect(groups.flatMap((group) => group.threads.map((item) => item.id)))
      .not.toContain("beta-new");
  });

  it("names no agent that has nothing running", () => {
    expect(groupRunningThreads([], agents)).toEqual([]);
    expect(groupRunningThreads([running[1]!], agents).map((group) => group.agent.sourceId))
      .toEqual(["alpha"]);
  });
});

describe("mergeRunningThreads", () => {
  const base = (id: string, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
    id, sourceId: "alpha", title: id, archivedAt: null,
    createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
    revision: 1, messageCount: 0, runState: { status: "idle" }, canSend: true, canUpload: true,
    runModel: null, runEffort: null, ...extra,
  } as ThreadSummary);

  it("adds listed conversations that are active, and only those", () => {
    const merged = mergeRunningThreads([], [
      base("idle"),
      base("working", { runState: { status: "running", id: "t" } }),
    ]);
    expect(merged.map((thread) => thread.id)).toEqual(["working"]);
  });

  it("lets the cache's copy win over the listing's", () => {
    const listed = base("shared", { runState: { status: "running", id: "t" }, title: "listed" });
    const cached = { ...listed, title: "cached" };
    expect(mergeRunningThreads([cached], [listed]).map((thread) => thread.title)).toEqual(["cached"]);
  });
});

describe("runningCardStatus", () => {
  const working = (activity?: ThreadSummary["runState"]["activity"]) =>
    thread("card", "alpha", {
      runState: { status: "running", id: "t", ...(activity === undefined ? {} : { activity }) },
    });

  it("counts tool calls, never steps, and never a step it cannot name", () => {
    expect(runningCardStatus(working({ toolCallCount: 11, phase: "working" })))
      .toBe("Working · 11 tool calls");
    expect(runningCardStatus(working({ toolCallCount: 1, phase: "working" })))
      .toBe("Working · 1 tool call");
  });

  it("says a question is waiting rather than counting through it", () => {
    expect(runningCardStatus(working({ toolCallCount: 7, phase: "asking" })))
      .toBe("Asking you a question");
  });

  it("adds a price only when the run was priced", () => {
    expect(runningCardStatus(working({ toolCallCount: 2, phase: "working", cumulativeUsd: 2.44 })))
      .toBe("Working · 2 tool calls · $2.44");
    // Sub-cent turns keep their places: `$0.00` would read as free.
    expect(runningCardStatus(working({ toolCallCount: 2, phase: "working", cumulativeUsd: 0.0042 })))
      .toBe("Working · 2 tool calls · $0.0042");
  });

  it("labels a running turn's incomplete price as a floor so far", () => {
    // Priced part of an unknown total: one compact figure, spoken as "at least".
    const partial = working({ toolCallCount: 9, phase: "working", cumulativeUsd: null, knownCostUsd: 2.48 });
    expect(runningCardStatus(partial)).toBe("Working · 9 tool calls · $2.48+ so far");
    expect(runningCardStatusParts(partial).cost?.spoken).toBe("at least $2.48 so far, some cost unknown");
    // Nothing priced, or a zero priced part, stays unknown.
    expect(runningCardStatus(working({ toolCallCount: 2, phase: "working", cumulativeUsd: null })))
      .toBe("Working · 2 tool calls · cost unknown so far");
    expect(runningCardStatus(working({ toolCallCount: 2, phase: "working", cumulativeUsd: null, knownCostUsd: 0 })))
      .toBe("Working · 2 tool calls · cost unknown so far");
    // The browser wire's explicit marker reads the same as an internal null.
    expect(runningCardStatus(working({ toolCallCount: 2, phase: "working", costUnknown: true, knownCostUsd: 0.5 })))
      .toBe("Working · 2 tool calls · $0.50+ so far");
  });

  it("keeps the shared wording while a turn has reported nothing", () => {
    expect(runningCardStatus(working())).toBe("Working…");
    expect(runningCardPending(working())).toBe(true);
    // Reported, but with nothing done yet: still not "0 tool calls".
    expect(runningCardStatus(working({ toolCallCount: 0, phase: "working" }))).toBe("Working…");
    expect(runningCardPending(working({ toolCallCount: 0, phase: "working" }))).toBe(false);
  });

  it("keeps the background jobs the sidebar names, in its words", () => {
    const withJobs = thread("card", "alpha", {
      runState: { status: "running", id: "t", activity: { toolCallCount: 3, phase: "working" } },
      jobActivity: { running: 1, starting: 0, queued: 2 },
    });
    expect(runningCardStatus(withJobs))
      .toBe("Working · 3 tool calls · 1 background job running · 2 background jobs queued");
  });

  it("falls back to the shared status line for a card with no foreground turn", () => {
    const jobOnly = thread("card", "alpha", {
      jobActivity: { running: 1, starting: 0, queued: 0 },
    });
    expect(runningCardStatus(jobOnly)).toBe("1 background job running");
  });
});

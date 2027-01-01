import { COMPACTION_PREVIEW_CHALLENGE_HEADER, COMPACTION_PREVIEW_RECEIPT_HEADER, compactionPreviewReceipt } from "@mono-agent/channel-operator/client";
import { request as httpRequest } from "node:http";
import { logoPng } from "./agent-logo-fixture.js";
import { parseNotificationRequest } from "../notification-ingress.js";
import { randomUUID } from "node:crypto";
import { startWebNotificationIngress } from "../notification-ingress.js";
import { createWebAgentLogoClient, createWebConsoleToolClient } from "../notification-client.js";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_CONTEXT_IMPORT_SYSTEM_PROVENANCE,
  AGENT_LIVE_INPUT_MAX_CHARACTERS,
  isChannelUserCancelReason,
  type AgentReplyPart,
} from "@mono-agent/contracts";

import type { WebEvent, WebMessage, WebMessageDelta, WebMessagePart } from "../contracts.js";
import { WEB_MAX_TURN_TEXT_CHARACTERS } from "../contracts.js";
import { formatCronReplyContext } from "../cron-reply-context.js";
import { applyDeltaOps, WebStore, WEB_MESSAGE_PAGE_DEFAULT, WEB_THREAD_PAGE_DEFAULT } from "../store.js";
import { StreamFrameCoalescer, agentGeneration, PROBE_FAILURE_TOLERANCE, SETTLED_TURN_LIVE_INPUT_GRACE_MS, WebService, WeightedTurnBudget } from "../service.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  const { rm } = await import("node:fs/promises");
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

async function createService(options: Partial<Parameters<typeof WebService.create>[0]> = {}): Promise<WebService> {
  const base = await temporaryRoot();
  cleanup.push(base);
  return WebService.create({
    stateDir: join(base, "state"),
    discoveryIntervalMs: 0,
    purgeIntervalMs: 0,
    discoverImpl: async () => [fakeDiscoveredAgent()],
    fetchImpl: operatorFetch(),
    ...options,
  });
}

/**
 * Whether a message event is about the turn's ANSWER.
 *
 * A turn's start now names the operator's own row -- nothing else announces
 * the two messages `beginTurn` inserts, and a subscribed console no longer
 * answers a conversation summary by re-reading the transcript. The delta-path
 * suites below are about the assistant row that follows it.
 */
function isAssistantWrite(service: WebService, _threadId: string, event: WebEvent): boolean {
  const { messageId } = (event.payload ?? {}) as { readonly messageId?: string };
  if (messageId === undefined) return false;
  // Read from the STORE, not through `service.message`: one suite counts
  // `shapeMessage` calls, and a test helper must not be one of them.
  return service.store.getMessage(messageId)?.role === "assistant";
}

async function waitFor(
  // Awaited, so a predicate that has to build a bootstrap is not read as "true"
  // because a promise is truthy.
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for service state.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

function operatorCronOverview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    generatedAt: "2026-08-14T10:00:00.000Z",
    actionsEnabled: true,
    jobs: [{
      jobId: "digest",
      expression: "*/5 * * * *",
      timezone: "Europe/Amsterdam",
      conversationId: "cron:digest",
      configured: true,
      declaredEnabled: true,
      effectiveEnabled: true,
      health: "unknown",
    }],
    ...overrides,
  };
}

describe("agentGeneration", () => {
  it("does not collide two different process tuples onto one generation", () => {
    // Simple concatenation flattens these different `(pid, startedAt)` tuples
    // to the same string. Length-prefixing keeps the process identity a tuple.
    const left = fakeDiscoveredAgent({
      source: { ...fakeDiscoveredAgent().source, pid: 12, startedAt: "3:x" },
    });
    const right = fakeDiscoveredAgent({
      source: { ...fakeDiscoveredAgent().source, pid: 1, startedAt: "23:x" },
    });
    expect(`${String(left.source.pid)}${left.source.startedAt}`)
      .toBe(`${String(right.source.pid)}${right.source.startedAt}`);
    expect(agentGeneration(left)).not.toBe(agentGeneration(right));
  });

  it("does not collide two fields that differ only where UTF-8 cannot say so", () => {
    // The length prefix fixed the delimiter, but the DIGEST still read the
    // joined string as UTF-8, and UTF-8 has no encoding for an unpaired
    // surrogate: a lone high surrogate and a lone low surrogate both become the
    // replacement character, so two distinct one-character fields hashed alike.
    // Same failure as the delimiter, one layer down -- the digest defended by
    // what its inputs happen to look like rather than by what it reads. No
    // first-party ISO timestamp can trigger it; a digest that is only correct
    // for well-formed input is not a digest of the input.
    const base = fakeDiscoveredAgent().source;
    const high = fakeDiscoveredAgent({ source: { ...base, startedAt: "\uD800" } });
    const low = fakeDiscoveredAgent({ source: { ...base, startedAt: "\uDC00" } });
    // Both are one UTF-16 code unit, so the length prefix cannot separate them,
    // and both UTF-8-encode to the very same three bytes.
    expect(high.source.startedAt.length).toBe(low.source.startedAt.length);
    expect([...Buffer.from(high.source.startedAt, "utf8")])
      .toEqual([...Buffer.from(low.source.startedAt, "utf8")]);
    expect(agentGeneration(high)).not.toBe(agentGeneration(low));
  });

  it("is stable for one process and different once it is replaced", () => {
    const base = fakeDiscoveredAgent();
    expect(agentGeneration(base)).toBe(agentGeneration(fakeDiscoveredAgent()));
    expect(agentGeneration(base)).toHaveLength(16);
    // And it never carries the pid it is built from.
    expect(agentGeneration(base)).not.toContain("123");
    const moved = fakeDiscoveredAgent({ ...base, baseUrl: "http://127.0.0.1:45124/gui" });
    // Endpoint churn does not replace the process behind the summary.
    expect(agentGeneration(moved)).toBe(agentGeneration(base));
    const restarted = fakeDiscoveredAgent({
      source: { ...base.source, pid: 124, startedAt: "2026-07-17T08:30:00.000Z" },
    });
    expect(agentGeneration(restarted)).not.toBe(agentGeneration(base));

    // The heartbeat must NOT move it. `updatedAt` changes on every discovery
    // poll, so folding it in would retire the browser's per-agent caches every
    // five seconds and make the token mean nothing. A previous round mutated
    // exactly this and all 170 backend tests stayed green.
    const beating = fakeDiscoveredAgent({
      source: { ...base.source, updatedAt: "2026-07-17T09:00:05.000Z" },
    });
    expect(agentGeneration(beating)).toBe(agentGeneration(base));
  });
});

describe("projected web capabilities", () => {
  it("rejects stale endpoints and mismatched or malformed browser prerequisite reports", async () => {
    const instance = randomUUID();
    const identity = { pid: 123, startedAt: "2030-01-01T10:00:00.000Z" };
    const source = { ...fakeDiscoveredAgent().source, ...identity };
    const capability = { sourceId: source.sourceId, version: 1, instance };
    let claim: unknown = capability;
    let discovered = fakeDiscoveredAgent({ source });
    let finish: ((response: Response) => void) | undefined;
    const service = await createService({
      discoverImpl: async () => [discovered],
      fetchImpl: (async (input, init) => {
        expect(init?.redirect).toBe("error");
        if (String(input).endsWith("/v1/info")) return Response.json({ schema: 1, ...identity, capabilities: { browserReadiness: claim } });
        if (String(input).endsWith("/v1/browser/check")) return new Promise<Response>(resolve => { finish = resolve; });
        throw new Error("Unexpected request");
      }) as typeof fetch,
    });
    const check = () => service.browserReadiness(source.sourceId, instance, new AbortController().signal);
    const report = { version: 1, process: identity, cli: { state: "compatible", version: "0.33.1" },
      policy: { browser: true, commands: true, status: true, handoff: true }, sandbox: { state: "off", sharedLoopback: true, isolatedNetwork: true } };
    try {
      expect((await service.bootstrap()).agents[0]?.browserCheckInstance).toBe(instance);
      const stale = expect(check()).rejects.toMatchObject({ code: "agent_generation_changed" });
      await waitFor(() => !!finish);
      discovered = fakeDiscoveredAgent({ source, baseUrl: "http://127.0.0.1:41234" });
      await service.refreshAgents();
      finish!(Response.json(report));
      await stale;
      for (const body of [{ ...report, process: { ...identity, pid: 124 } }, { ...report, diagnostics: "private" }, { text: "x".repeat(4097) }]) {
        finish = undefined;
        const rejected = expect(check()).rejects.toMatchObject({ code: "process" in body && body.process.pid === 124 ? "agent_generation_changed" : "browser_check_failed" });
        await waitFor(() => !!finish);
        finish!(Response.json(body));
        await rejected;
      }
      for (claim of [undefined, { ...capability, version: 2 }, { ...capability, sourceId: "different" }]) {
        await service.refreshAgents();
        expect((await service.bootstrap()).agents[0]?.browserCheckInstance).toBeUndefined();
        await expect(check()).rejects.toMatchObject({ code: "agent_generation_changed" });
      }
    } finally { await service.stop(); }
  });

  it.each([false, true])("projects usage capability and fences a response across generation change (refresh=%s)", async (refresh) => {
    let advertised = true;
    let discovered = fakeDiscoveredAgent();
    let finish: ((response: Response) => void) | undefined;
    const other = operatorFetch();
    const service = await createService({
      discoverImpl: async () => [discovered],
      fetchImpl: (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/v1/info")) return Response.json({ schema: 1, capabilities: advertised ? { providerUsage: { version: 1, refresh: true } } : {} });
        if (url.includes("/v1/provider-usage")) return new Promise<Response>((resolve) => { finish = resolve; });
        return other(input, init);
      }) as typeof fetch,
    });
    try {
      expect((await service.bootstrap()).agents[0]?.supportsProviderUsage).toBe(true);
      expect((await service.bootstrap()).agents[0]?.supportsProviderUsageRefresh).toBe(true);
      const pending = service.providerUsage("agent-one", undefined, refresh);
      const rejected = expect(pending).rejects.toMatchObject({ code: "agent_generation_changed" });
      await waitFor(() => finish !== undefined);
      advertised = false;
      discovered = fakeDiscoveredAgent({ source: { ...discovered.source, pid: 999, startedAt: "2026-09-14T12:00:00Z" } });
      await service.refreshAgents();
      finish!(Response.json({ schema: "mono-agent.provider-usage.v1", providers: [] }));
      await rejected;
      expect((await service.bootstrap()).agents[0]?.supportsProviderUsage).toBeUndefined();
      await expect(service.providerUsage("agent-one")).rejects.toMatchObject({ code: "provider_usage_unavailable" });
    } finally { await service.stop(); }
  });

  it("refuses manual refresh on an old usage-capable agent without requesting cached data", async () => {
    const request = vi.fn(async (input: Parameters<typeof fetch>[0]) => String(input).endsWith("/v1/info")
      ? Response.json({ schema: 1, capabilities: { providerUsage: { version: 1 } } })
      : Response.json({}));
    const service = await createService({ fetchImpl: request as typeof fetch });
    try {
      expect((await service.bootstrap()).agents[0]?.supportsProviderUsageRefresh).toBeUndefined();
      await expect(service.providerUsage("agent-one", undefined, true)).rejects.toMatchObject({ code: "provider_usage_refresh_unavailable" });
      expect(request.mock.calls.some(([url]) => String(url).includes("/v1/provider-usage"))).toBe(false);
    } finally { await service.stop(); }
  });

  it("does not announce an agent change on every heartbeat of a provider-auth agent", async () => {
    // Every agent behind the tui operator advertises `capabilities.providerAuth`,
    // so on the deployed fleet this is the common case, not an edge one.
    let discovered: readonly ReturnType<typeof fakeDiscoveredAgent>[] = [];
    const service = await createService({
      discoverImpl: async () => discovered,
      fetchImpl: operatorFetch(),
    });
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });
    const base = fakeDiscoveredAgent();
    const poll = async (updatedAt: string): Promise<void> => {
      discovered = [fakeDiscoveredAgent({ source: { ...base.source, updatedAt } })];
      await service.refreshAgents();
    };
    try {
      await poll("2026-07-17T09:00:00.000Z");
      await poll("2026-07-17T09:00:05.000Z");
      await poll("2026-07-17T09:00:10.000Z");
      // One announcement for the agent appearing, and nothing for the two
      // heartbeats after it.
      expect(events).toEqual([undefined]);
      // The provider-auth capability still reaches the browser because it is
      // projected from the live connection rather than persisted.
      expect((await service.bootstrap()).agents[0]?.supportsProviderAuth).toBe(true);
    } finally {
      unsubscribe();
      await service.stop();
    }
  });

  it("does not let a running conversation turn a discovery heartbeat into a fleet change", async () => {
    // `runningCount` is a MOMENT, not a capability. Persisting it, or letting
    // the discovery comparison see it, would make every started and finished
    // turn on any agent look like an agent that advertises something different
    // -- and each of those costs every connected console its skills, its cron
    // overview and a fresh snapshot.
    let discovered: readonly ReturnType<typeof fakeDiscoveredAgent>[] = [];
    const service = await createService({
      discoverImpl: async () => discovered,
      fetchImpl: operatorFetch(),
    });
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });
    const base = fakeDiscoveredAgent();
    const poll = async (updatedAt: string): Promise<void> => {
      discovered = [fakeDiscoveredAgent({ source: { ...base.source, updatedAt } })];
      await service.refreshAgents();
    };
    try {
      await poll("2026-07-17T09:00:00.000Z");
      expect(events).toEqual([undefined]);
      const thread = service.createThread("agent-one");
      // A turn nobody will answer, so it stays running for the poll below.
      void service.startTurn(thread.id, { text: "work" }).catch(() => undefined);
      await waitFor(async () => (await service.bootstrap()).agents[0]?.runningCount === 1);
      const running = await service.bootstrap();
      expect(running.agents[0]?.runningCount).toBe(1);
      expect(running.activeThreads).toMatchObject({
        total: 1,
        truncated: false,
        runningCounts: { "agent-one": 1 },
      });
      expect(running.activeThreads?.threads.map((item) => item.id)).toEqual([thread.id]);

      await poll("2026-07-17T09:00:05.000Z");
      expect(events).toEqual([undefined]);
    } finally {
      unsubscribe();
      await service.stop();
    }
  });

  it("announces provider authentication that an agent starts advertising", async () => {
    let advertised = false;
    let discovered: readonly ReturnType<typeof fakeDiscoveredAgent>[] = [];
    const withAuth = operatorFetch();
    const without = operatorFetch({ supportsProviderAuth: false });
    const service = await createService({
      discoverImpl: async () => discovered,
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) =>
        (advertised ? withAuth : without)(input, init)) as typeof fetch,
    });
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });
    const base = fakeDiscoveredAgent();
    const poll = async (updatedAt: string): Promise<void> => {
      discovered = [fakeDiscoveredAgent({ source: { ...base.source, updatedAt } })];
      await service.refreshAgents();
    };
    try {
      await poll("2026-07-17T09:00:00.000Z");
      expect(events).toHaveLength(1);
      expect((await service.bootstrap()).agents[0]?.supportsProviderAuth).toBeUndefined();

      // The operator starts advertising it. Nothing else about the fleet moves.
      advertised = true;
      await poll("2026-07-17T09:00:05.000Z");
      expect(events).toHaveLength(2);
      expect((await service.bootstrap()).agents[0]?.supportsProviderAuth).toBe(true);

      // Still advertised, so still nothing to say.
      await poll("2026-07-17T09:00:10.000Z");
      expect(events).toHaveLength(2);
    } finally {
      unsubscribe();
      await service.stop();
    }
  });

  it("withholds provider authentication when there is no live connection to use it through", async () => {
    // The route this flag gates (`requireProviderAuthConnection`) needs a live
    // connection, so the projection must not advertise it without one --
    // otherwise the browser offers a button that can only 409.
    let reachable = true;
    const upstream = operatorFetch();
    const service = await createService({
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!reachable && url.endsWith("/v1/info")) throw new Error("operator probe failed");
        return upstream(input, init);
      }) as typeof fetch,
    });
    try {
      expect((await service.bootstrap()).agents[0]?.supportsProviderAuth).toBe(true);
      reachable = false;
      // The tolerance is exhausted first: until the failures are conclusive the
      // agent keeps the badge and the connection it had (see the probe-tolerance
      // suite below), so only the sample that reaches the threshold is evidence
      // that this agent has no live connection to use the route through.
      for (let attempt = 0; attempt < PROBE_FAILURE_TOLERANCE; attempt += 1) await service.refreshAgents();
      const agent = (await service.bootstrap()).agents[0];
      expect(agent).toMatchObject({ sourceId: "agent-one", status: "offline" });
      expect(agent?.supportsProviderAuth).toBeUndefined();
    } finally {
      await service.stop();
    }
  });
});

/**
 * Presence is a probe, and a probe is a sample: the operator's `/v1/info` route
 * is a synchronous handler, so an answer that runs out the timeout means the
 * event loop was blocked behind other work -- a busy agent -- not that the
 * agent is gone. Flipping the badge on one sample made every busy agent flicker,
 * so presence now needs consecutive failures. These cases pin the shared
 * tolerance for failed probes, transient endpoint omissions, and failed registry
 * walks, plus the authoritative paths it must never cover: a terminal manifest,
 * a departed source, and a new process generation.
 */
describe("operator probe failure tolerance", () => {
  /** A fleet whose operator endpoint answers only while `reachable()` holds. */
  function probeFetch(reachable: () => boolean): typeof fetch {
    const upstream = operatorFetch();
    return (async (input: string | URL | Request, init?: RequestInit) => {
      if (!reachable()) throw new Error("operator probe failed");
      return upstream(input, init);
    }) as typeof fetch;
  }

  it("keeps an agent online through a failed probe and still reaches it through the retained connection", async () => {
    let reachable = true;
    const service = await createService({ fetchImpl: probeFetch(() => reachable) });
    try {
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", supportsAttachments: true });
      reachable = false;
      await service.refreshAgents();
      // The badge, and everything the last answered probe learned about the
      // agent, survive the single failed sample.
      expect((await service.bootstrap()).agents[0]).toMatchObject({
        sourceId: "agent-one",
        status: "online",
        supportsAttachments: true,
      });
      // The connection is retained for that same window, so an operation issued
      // during the stall reaches the agent and fails on its own terms
      // (`agent_unreachable`) instead of being refused up front as
      // `agent_offline` -- the agent is slow, not disconnected.
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_unreachable" });
    } finally {
      await service.stop();
    }
  });

  it(`reports an agent offline after ${PROBE_FAILURE_TOLERANCE} consecutive failed probes`, async () => {
    let reachable = true;
    const service = await createService({ fetchImpl: probeFetch(() => reachable) });
    try {
      reachable = false;
      for (let attempt = 1; attempt < PROBE_FAILURE_TOLERANCE; attempt += 1) {
        await service.refreshAgents();
        expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      }
      // The tolerance-th consecutive failure is the sample that counts as
      // evidence: an endpoint that has not answered for the whole window is
      // offline, and the route that needs a live connection is refused again.
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "offline", supportsAttachments: false });
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
    } finally {
      await service.stop();
    }
  });

  it("counts from scratch once a probe answers again", async () => {
    let reachable = true;
    const service = await createService({ fetchImpl: probeFetch(() => reachable) });
    try {
      reachable = false;
      for (let attempt = 1; attempt < PROBE_FAILURE_TOLERANCE; attempt += 1) await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      reachable = true;
      await service.refreshAgents();
      // One tolerated failure, not the one that would have followed the two
      // above it: the answered probe cleared the count.
      reachable = false;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("online");
    } finally {
      await service.stop();
    }
  });

  it("keeps the summary through a transient endpoint omission and recovers without an offline transition", async () => {
    const published = fakeDiscoveredAgent();
    let discovered = published;
    const service = await createService({ discoverImpl: async () => [discovered] });
    try {
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", supportsAttachments: true });
      discovered = { source: published.source };
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", supportsAttachments: true });
      // The summary can survive because process identity is unchanged, but no
      // cached client is authoritative while discovery publishes no endpoint.
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
      discovered = published;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", supportsAttachments: true });
    } finally {
      await service.stop();
    }
  });

  it(`reports a running agent offline after ${PROBE_FAILURE_TOLERANCE} consecutive endpoint omissions`, async () => {
    const published = fakeDiscoveredAgent();
    let discovered = published;
    const service = await createService({ discoverImpl: async () => [discovered] });
    try {
      discovered = { source: published.source };
      for (let attempt = 1; attempt < PROBE_FAILURE_TOLERANCE; attempt += 1) {
        await service.refreshAgents();
        expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      }
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({
        sourceId: "agent-one",
        status: "offline",
        supportsAttachments: false,
      });
    } finally {
      await service.stop();
    }
  });

  it("retains a same-process summary across an endpoint move without retaining the old client", async () => {
    let reachable = true;
    let discovered = fakeDiscoveredAgent();
    const upstream = operatorFetch({
      providerAuthStatus: {
        schema: "mono-agent.provider-auth.v1",
        generatedAt: "2026-07-17T09:00:00.000Z",
        providers: [],
      },
    });
    const service = await createService({
      discoverImpl: async () => [discovered],
      fetchImpl: (async (input, init) => {
        if (!reachable) throw new Error("operator probe failed");
        return upstream(input, init);
      }) as typeof fetch,
    });
    try {
      const generation = (await service.bootstrap()).agents[0]?.generation;
      discovered = { ...discovered, baseUrl: "http://127.0.0.1:45124/gui" };
      reachable = false;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", generation });
      // The old endpoint's client is not handed out under the retained summary.
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
      reachable = true;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", generation });
      await expect(service.providerAuthStatus("agent-one")).resolves.toBeDefined();
    } finally {
      await service.stop();
    }
  });

  it("retains summaries for one discovery exception but reports them offline after repeated exceptions", async () => {
    let discoveryFails = false;
    const service = await createService({
      discoverImpl: async () => {
        if (discoveryFails) throw new Error("registry unavailable");
        return [fakeDiscoveredAgent()];
      },
    });
    try {
      discoveryFails = true;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "online", supportsAttachments: true });
      // A registry exception cannot re-establish the process/endpoint binding,
      // so the summary remains visible while operations fail closed.
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
      for (let attempt = 2; attempt < PROBE_FAILURE_TOLERANCE; attempt += 1) {
        await service.refreshAgents();
        expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      }
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("offline");

      discoveryFails = false;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      discoveryFails = true;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("online");
    } finally {
      await service.stop();
    }
  });

  it("retains a stopped registry source and its pin, then reconnects its new generation in place", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const registry = join(base, "registry");
    await mkdir(registry);
    const manifestPath = join(registry, "agent-one.json");
    const manifest = {
      schema: "agent-runtime.trace-source.v1",
      sourceId: "agent-one",
      label: "Agent One",
      artifactDir: join(base, "artifacts"),
      pid: process.pid,
      status: "running",
      startedAt: "2026-07-17T09:00:00.000Z",
      updatedAt: new Date().toISOString(),
      metadata: { channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:45123/gui" } } },
    };
    await writeFile(manifestPath, JSON.stringify(manifest));
    const fetchImpl = vi.fn(operatorFetch());
    const service = await WebService.create({
      stateDir: join(base, "state"),
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      registryDirs: [registry],
      env: {},
      fetchImpl,
    });
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });
    try {
      service.patchAgent("agent-one", { pinned: true });
      const thread = service.createThread("agent-one");
      const generation = (await service.bootstrap({ sourceId: "agent-one" })).agents[0]?.generation;
      expect(service.store.getAgent("agent-one")).toMatchObject({ status: "online", pinned: true });
      fetchImpl.mockClear();
      events.length = 0;
      await writeFile(manifestPath, JSON.stringify({ ...manifest, status: "stopped" }));
      await service.refreshAgents();
      const stopped = await service.bootstrap({ sourceId: "agent-one" });
      expect(stopped.agents).toMatchObject([{
        sourceId: "agent-one", status: "offline", health: "stopped", pinned: true, generation,
        restart: { supported: false, reason: "Agent is offline." },
      }]);
      expect(stopped.threadsSourceId).toBe("agent-one");
      expect(stopped.threads.map((item) => item.id)).toContain(thread.id);
      expect(service.store.getAgent("agent-one")).toMatchObject({ status: "offline", pinned: true });
      await expect(service.startTurn(thread.id, { text: "hello" })).rejects.toMatchObject({ code: "agent_offline" });
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(1);

      await writeFile(manifestPath, JSON.stringify({ ...manifest, startedAt: "2026-07-17T09:01:00.000Z" }));
      await service.refreshAgents();
      const restarted = await service.bootstrap({ sourceId: "agent-one" });
      expect(restarted.agents).toMatchObject([{ sourceId: "agent-one", status: "online", pinned: true }]);
      expect(restarted.agents[0]?.generation).not.toBe(generation);
      expect(restarted.threads.map((item) => item.id)).toContain(thread.id);
      expect(fetchImpl).toHaveBeenCalled();
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(2);

      // Registry presence is the bound: deleting a manifest is not a stop.
      await unlink(manifestPath);
      await service.refreshAgents();
      expect((await service.bootstrap()).agents).toEqual([]);
      expect(service.store.getThread(thread.id)).toBeDefined();
      await writeFile(manifestPath, JSON.stringify({ ...manifest, status: "stopped" }));
      await service.refreshAgents();
      expect((await service.bootstrap({ sourceId: "agent-one" })).agents).toMatchObject([
        { sourceId: "agent-one", status: "offline", pinned: true },
      ]);
    } finally {
      unsubscribe();
      await service.stop();
    }
  });

  it("retains only console-associated stopped sources without changing failed or stale discovery", async () => {
    const sourceIds = ["conversation", "archived", "pinned", "restarting", "completed", "unused", "failed", "stale"];
    const discoveredAgent = (sourceId: string) => fakeDiscoveredAgent({
      source: { ...fakeDiscoveredAgent().source, sourceId, label: sourceId },
    });
    let discovered = sourceIds.map(discoveredAgent);
    const service = await createService({
      discoverImpl: async () => discovered,
      clock: () => new Date("2026-07-17T09:00:00.000Z"),
    });
    try {
      service.createThread("conversation");
      const archived = service.createThread("archived");
      service.store.patchThread(archived.id, { archived: true });
      service.patchAgent("pinned", { pinned: true });
      const restart = (sourceId: string) => service.store.createRestartOperation({
        sourceId, generation: service.store.getAgent(sourceId)!.generation!,
        requestedAt: "2026-07-17T09:00:00.000Z", deadline: "2026-07-17T09:02:00.000Z",
        approximateRunningTurns: 0,
      }).operation;
      const pending = restart("restarting");
      service.store.updateRestartOperation(restart("completed").id, { outcome: "failure" });
      discovered = [...discovered, discoveredAgent("never-seen")].map((agent) => ({
        ...agent,
        source: {
          ...agent.source,
          status: agent.source.sourceId === "stale" ? "running" as const
            : agent.source.sourceId === "failed" ? "failed" as const : "stopped" as const,
          health: agent.source.sourceId === "stale" ? "stale" as const
            : agent.source.sourceId === "failed" ? "failed" as const : "stopped" as const,
        },
      }));
      await service.refreshAgents();
      const agents = (await service.bootstrap()).agents;
      expect(agents.map((agent) => agent.sourceId).sort()).toEqual([
        "archived", "conversation", "failed", "pinned", "restarting", "stale",
      ]);
      for (const sourceId of ["archived", "conversation", "pinned", "restarting"]) {
        expect(agents.find((agent) => agent.sourceId === sourceId)).toMatchObject({
          status: "offline", restart: { supported: false, reason: "Agent is offline." },
        });
      }
      expect(service.store.getAgent("pinned")?.pinned).toBe(true);
      expect(service.store.getAgent("failed")?.status).toBe("offline");
      expect(service.store.getAgent("stale")?.status).toBe("degraded");
      expect(service.store.activeRestartOperation("restarting")?.id).toBe(pending.id);
      const inspected = new DatabaseSync(service.store.paths.database, { readOnly: true });
      try {
        expect(inspected.prepare("SELECT source_id FROM agents WHERE discovered = 0 ORDER BY source_id").all())
          .toEqual([{ source_id: "completed" }, { source_id: "unused" }]);
        expect(inspected.prepare("SELECT source_id FROM agents WHERE source_id = 'never-seen'").get()).toBeUndefined();
      } finally { inspected.close(); }

      // Losing the only reason removes the stopped source on the next refresh.
      service.patchAgent("pinned", { pinned: false });
      service.store.updateRestartOperation(pending.id, { outcome: "not_confirmed" });
      await service.refreshAgents();
      expect(service.store.getAgent("pinned")).toBeUndefined();
      expect(service.store.getAgent("restarting")).toBeUndefined();
    } finally {
      await service.stop();
    }
  });

  it("treats a stopped manifest as immediately authoritative", async () => {
    let discovered = fakeDiscoveredAgent();
    const service = await createService({ discoverImpl: async () => [discovered] });
    try {
      service.createThread("agent-one");
      discovered = {
        ...discovered,
        source: { ...discovered.source, status: "stopped", health: "stopped" },
      };
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("offline");
      await expect(service.providerAuthStatus("agent-one")).rejects.toMatchObject({ code: "agent_offline" });
    } finally {
      await service.stop();
    }
  });

  it("does not mask a restarted agent's first failed probe", async () => {
    let reachable = true;
    let discovered = fakeDiscoveredAgent();
    const service = await createService({
      discoverImpl: async () => [discovered],
      fetchImpl: probeFetch(() => reachable),
    });
    try {
      reachable = false;
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.status).toBe("online");
      // The agent restarts while still unreachable: same source id, new process
      // and endpoint. The tolerance the previous process was spending is not
      // the new one's to spend, and the summary it replaces cannot speak for it.
      discovered = fakeDiscoveredAgent({
        source: { ...discovered.source, pid: 456, startedAt: "2026-07-17T10:00:00.000Z" },
      });
      await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]).toMatchObject({ status: "offline" });
    } finally {
      await service.stop();
    }
  });
});

describe("WebService", () => {
  it("does not inherit preview authority through ordinary connection tolerance or an in-flight read", async () => {
    const op = "abcdef01-2345-4678-89ab-cdef01234567";
    let bearer: string | undefined = "fixture-preview", infoWorks = true, previewReads = 0;
    let entered!: () => void, unblock!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const service = await createService({
      discoverImpl: async () => [fakeDiscoveredAgent(bearer === undefined ? {} : { compactionPreviewBearer: bearer })],
      fetchImpl: (async input => {
        if (String(input).endsWith("/v1/info")) {
          if (!infoWorks) throw new Error("Fixture probe failure");
          return Response.json({ schema: 1, capabilities: { compactionPreview: { version: 1 }, manualCompaction: { version: 1 } } });
        }
        if (String(input).endsWith("/preview")) {
          previewReads++; entered(); await gate;
          return Response.json({ text: "Synthetic retained checkpoint.", redacted: false });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });
    try {
      const thread = service.createThread("agent-one");
      service.store.recordManualCompaction(thread.id, { status: "succeeded", trigger: "manual", operationId: op, previewSupported: true });
      const marker = service.store.getThreadDetail(thread.id)!.messages[0]!.id;
      expect((await service.bootstrap()).agents[0]?.supportsCompactionPreview).toBe(true);
      const pending = service.getCompactionPreview(thread.id, marker);
      const outcome = expect(pending).rejects.toMatchObject({ code: "compaction_preview_unavailable" });
      await reading;
      infoWorks = false;
      await service.refreshAgents();
      const current = (await service.bootstrap()).agents[0];
      expect(current?.status).toBe("online");
      expect(current?.supportsManualCompaction).toBe(true);
      expect(current?.supportsCompactionPreview).toBeUndefined();
      unblock(); await outcome;
      await expect(service.getCompactionPreview(thread.id, marker)).rejects.toMatchObject({ code: "compaction_preview_unavailable" });
      bearer = undefined; infoWorks = true;
      await service.refreshAgents();
      await expect(service.getCompactionPreview(thread.id, marker)).rejects.toMatchObject({ code: "compaction_preview_unavailable" });
      expect(previewReads).toBe(1);
    } finally { unblock(); await service.stop(); }
  });

  it("publishes a stable independent preview generation until a same-process owner rotates", async () => {
    const operationId = randomUUID();
    const base = fakeDiscoveredAgent();
    const newOwner = () => ({ instance: randomUUID(), bearer: `fixture-bearer-${randomUUID()}`, receiptKey: `fixture-sign-${randomUUID()}`,
      endpoint: "http://127.0.0.1:45123/gui", async isCurrent() { return true; } });
    let owner = newOwner(), conversationId = "";
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const service = await createService({
      discoverImpl: async () => [{ ...base, compactionPreviewCredential: { ...owner } }],
      fetchImpl: (async (input, init) => {
        const servedBy = owner;
        if (String(input).endsWith("/v1/info")) return Response.json({ schema: 1, pid: base.source.pid, startedAt: base.source.startedAt,
          capabilities: { compactionPreview: { version: 1, instance: servedBy.instance } } });
        const challenge = new Headers(init?.headers).get(COMPACTION_PREVIEW_CHALLENGE_HEADER)!;
        const text = JSON.stringify({ text: "A fictional retained cut.", redacted: false });
        if (++calls === 1) { enter(); await gate; }
        return new Response(text, { headers: { [COMPACTION_PREVIEW_RECEIPT_HEADER]:
          compactionPreviewReceipt(servedBy.receiptKey, servedBy.instance, challenge, conversationId, operationId, text) } });
      }) as typeof fetch,
    });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe(event => { if (event.type === "agents.changed") events.push(event); });
    const projected = async () => (await service.bootstrap()).agents[0]!;
    try {
      const original = await projected();
      expect(original.compactionPreviewGeneration).toEqual(expect.any(String));
      await service.refreshAgents();
      expect((await projected()).compactionPreviewGeneration).toBe(original.compactionPreviewGeneration);
      expect(events).toHaveLength(0);
      const thread = service.createThread("agent-one");
      conversationId = `web:${thread.id}`;
      service.store.recordManualCompaction(thread.id, { status: "succeeded", trigger: "manual", operationId, previewSupported: true });
      const marker = service.store.getThreadDetail(thread.id)!.messages[0]!.id;
      const denied = expect(service.getCompactionPreview(thread.id, marker)).rejects.toMatchObject({ code: "compaction_preview_unavailable" });
      await entered;
      const previousOwner = owner;
      owner = newOwner();
      await service.refreshAgents();
      const updated = await projected();
      expect(updated).toMatchObject({ generation: original.generation, supportsCompactionPreview: true });
      expect(updated.compactionPreviewGeneration).not.toBe(original.compactionPreviewGeneration);
      expect(events).toHaveLength(1);
      for (const { instance, receiptKey, bearer } of [owner, previousOwner]) {
        expect(JSON.stringify({ original, updated, events })).not.toContain(instance);
        expect(JSON.stringify({ original, updated, events })).not.toContain(receiptKey);
        expect(JSON.stringify({ original, updated, events })).not.toContain(bearer);
      }
      release(); await denied;
      await expect(service.getCompactionPreview(thread.id, marker)).resolves.toMatchObject({ text: "A fictional retained cut." });
    } finally { release(); unsubscribe(); await service.stop(); }
  });

  it("does not give a discovered preview credential to an operator with a different process or incarnation", async () => {
    const instance = "abcdef01-2345-4678-89ab-cdef01234567";
    const agent = fakeDiscoveredAgent({ compactionPreviewCredential: { instance, endpoint: "http://127.0.0.1:45123/gui",
      bearer: "synthetic-preview-bearer", receiptKey: "synthetic-receipt-key", async isCurrent() { return true; } } });
    const boundInfo = { schema: 1, pid: agent.source.pid, startedAt: agent.source.startedAt,
      capabilities: { compactionPreview: { version: 1, instance } } };
    let info: unknown = { ...boundInfo, pid: 987 };
    const service = await createService({ discoverImpl: async () => [agent], fetchImpl: (async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return Response.json(info);
    }) as typeof fetch });
    try {
      for (const candidate of [{ ...boundInfo, startedAt: "2030-01-02T03:04:05.000Z" },
        { ...boundInfo, capabilities: { compactionPreview: { version: 1 } } }, { ...boundInfo, pid: 987 }]) {
        info = candidate;
        await service.refreshAgents();
        const projected = (await service.bootstrap()).agents[0];
        expect(projected?.status).toBe("online");
        expect(projected?.supportsCompactionPreview).toBeUndefined();
      }
      info = boundInfo; await service.refreshAgents();
      expect((await service.bootstrap()).agents[0]?.supportsCompactionPreview).toBe(true);
    } finally { await service.stop(); }
  });

  it("only compacts an owned idle thread and rejects concurrent actions", async () => {
    let release!: () => void;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const compacted: string[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onCompact: async (id) => {
        compacted.push(id);
        started();
        await gate;
        return { status: "succeeded", operationId: "manual-1", trigger: "manual", tokensBefore: 1000, tokensAfter: 200 };
      },
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      const turn = service.store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
      service.store.completeTurn(turn.turnId, "hello back");
      expect((await service.bootstrap()).agents[0]?.supportsManualCompaction).toBe(true);
      const transitions: WebEvent[] = [];
      const unsubscribe = service.subscribe((event) => {
        if (event.type === "thread.changed" && event.threadId === thread.id) transitions.push(event);
      });
      const pending = service.compactThread(thread.id);
      await admitted;
      expect(service.thread(thread.id).thread.compaction).toMatchObject({ status: "running", trigger: "manual" });
      expect(service.threadsPage({ sourceId: thread.sourceId, archived: false }).threads[0]?.compaction?.status).toBe("running");
      expect((await service.bootstrap()).threads[0]?.compaction?.status).toBe("running");
      const renamed = service.patchThread(thread.id, { title: "Fictional garden" });
      expect(renamed.compaction?.status).toBe("running");
      expect(transitions.at(-1)?.payload).toMatchObject({ thread: { title: "Fictional garden",
        compaction: { status: "running" } } });
      const notApplied = service.patchThread(thread.id, { model: null, ifRunConfigUnset: true });
      expect(notApplied.compaction?.status).toBe("running");
      await expect(service.compactThread(thread.id)).rejects.toMatchObject({ code: "compaction_busy" });
      await expect(service.startTurn(thread.id, { text: "wait" })).rejects.toMatchObject({ code: "compaction_busy" });
      release();
      await expect(pending).resolves.toMatchObject({ status: "succeeded", tokensAfter: 200 });
      expect(compacted).toEqual([`web:${thread.id}`]);
      expect(service.thread(thread.id).thread.compaction).toBeUndefined();
      expect((transitions[0]?.payload as { thread?: { compaction?: unknown } })?.thread?.compaction).toBeDefined();
      expect((transitions.at(-1)?.payload as { thread?: { compaction?: unknown } })?.thread?.compaction).toBeUndefined();
      unsubscribe();
      expect(JSON.stringify(service.store.getThreadDetail(thread.id)?.messages.at(-1)?.parts))
        .toContain('"operationId":"manual-1"');
    } finally {
      release();
      await service.stop();
    }
  });

  it("clears the in-memory compaction flag and emits a thread update on failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onCompact: async () => { await gate; throw new Error("fictional failure"); },
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      const events: WebEvent[] = [];
      const unsubscribe = service.subscribe((event) => {
        if (event.type === "thread.changed" && event.threadId === thread.id) events.push(event);
      });
      const pending = service.compactThread(thread.id);
      expect(service.thread(thread.id).thread.compaction?.status).toBe("running");
      release();
      await expect(pending).rejects.toThrow();
      expect(service.thread(thread.id).thread.compaction).toBeUndefined();
      expect(events).toHaveLength(2);
      expect((events[0]?.payload as { thread?: { compaction?: unknown } })?.thread?.compaction).toBeDefined();
      expect((events[1]?.payload as { thread?: { compaction?: unknown } })?.thread?.compaction).toBeUndefined();
      unsubscribe();
    } finally {
      release();
      await service.stop();
    }
  });

  it.each(["timeout", "unreachable", "server", "invalid", "agent_failure", "busy"] as const)(
    "persists a %s compaction outcome after the running hint clears", async (failure) => {
      const fallback = operatorFetch();
      const service = await createService({ fetchImpl: (async (input, init) => {
        const url = String(input);
        if (!url.endsWith("/compact")) {
          if (url.endsWith("/v1/info")) return Response.json({ schema: 1, capabilities: { manualCompaction: { version: 1 } } });
          return fallback(input, init);
        }
        if (failure === "timeout") throw new DOMException("expired", "TimeoutError");
        if (failure === "unreachable") throw new TypeError("unreachable");
        if (failure === "server") return Response.json({ error: { code: "internal_error" } }, { status: 503 });
        if (failure === "busy") return Response.json({ error: { code: "compaction_busy", message: "Busy." } }, { status: 409 });
        if (failure === "agent_failure") return Response.json({ error: { code: "compaction_failed", message: "Context compaction failed." } }, { status: 500 });
        return Response.json({ malformed: true });
      }) as typeof fetch });
      try {
        await service.refreshAgents();
        const thread = service.createThread("agent-one");
        const turn = service.store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
        service.store.completeTurn(turn.turnId, "answer");
        await expect(service.compactThread(thread.id)).rejects.toThrow();
        expect(service.thread(thread.id).thread.compaction).toBeUndefined();
        const marker = service.store.getThreadDetail(thread.id)?.messages.find((message) =>
          message.parts[0]?.type === "conversation-marker" && message.parts[0].kind === "compaction");
        expect(marker?.parts[0]).toMatchObject({ status: "failed", trigger: "manual",
          reason: failure === "agent_failure" ? "provider_error" : failure === "busy" ? "busy" : "outcome_unknown" });
        const next = service.store.beginTurn({ threadId: thread.id, text: "next", attachmentIds: [] });
        expect(service.store.conversationMarkersForTurn(next.turnId)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: "compaction", status: "failed" }),
        ]));
      } finally { await service.stop(); }
    },
  );

  it.each([
    ["failed", "provider_overloaded", 529], ["failed", "timeout", undefined], ["failed", "cancelled", undefined],
    ["skipped", "nothing_to_compact", undefined], ["skipped", "model_changed", undefined],
  ] as const)("persists a typed %s/%s result without provider prose", async (status, reason, httpStatus) => {
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onCompact: async () => ({ status, reason, httpStatus, trigger: "manual", operationId: "fictional-safe",
        detail: "PRIVATE PROVIDER TEXT" }),
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      await expect(service.compactThread(thread.id)).resolves.toMatchObject({ status, reason });
      const detail = service.store.getThreadDetail(thread.id);
      const marker = detail?.messages.find(message => message.parts[0]?.type === "conversation-marker" && message.parts[0].kind === "compaction");
      expect(marker?.parts[0]).toMatchObject({ status, reason, ...(httpStatus ? { httpStatus } : {}) });
      expect(JSON.stringify(detail)).not.toContain("PRIVATE PROVIDER TEXT");
    } finally { await service.stop(); }
  });

  it("holds queued follow-ups and process-job wakes until compaction settles and sends the thread's model", async () => {
    let release!: () => void;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const compactBodies: Record<string, unknown>[] = [];
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onTurn(body) { turnBodies.push(body); },
      onCompact: async (_id, body) => {
        compactBodies.push(body);
        started();
        await gate;
        return { status: "succeeded", operationId: "manual-2", trigger: "manual" };
      },
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one", { model: "provider/fallback" });
      const turn = service.store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
      service.store.completeTurn(turn.turnId, "hello back");
      const pending = service.compactThread(thread.id);
      await admitted;
      expect(compactBodies).toEqual([{ model: "provider/fallback" }]);
      expect(service.submitLiveInput(thread.id, "after compaction").disposition).toBe("queued");
      const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      const wake = service.deliverNotification({
        sourceId: "agent-one", triggerKind: "job" as const, deliveryKey: terminal.wake.deliveryKey,
        threadId: thread.id, processJob: terminal, wakePrompt: "Inspect the completed worker result",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(turnBodies).toEqual([]);
      release();
      await expect(pending).resolves.toMatchObject({ status: "succeeded" });
      await expect(wake).resolves.toMatchObject({ delivery: { delivered: true } });
      await waitFor(() => turnBodies.length === 2 && service.store.getThread(thread.id)?.runState.status === "complete");
      expect(JSON.stringify(turnBodies)).toContain("after compaction");
    } finally {
      release();
      await service.stop();
    }
  });

  it("treats host wakes and live-input drains as busy and survives a thread deleted mid-compaction", async () => {
    let release!: () => void;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onCompact: async () => {
        started();
        await gate;
        return { status: "succeeded", operationId: "manual-3", trigger: "manual" };
      },
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      const turn = service.store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
      service.store.completeTurn(turn.turnId, "hello back");
      const internals = service as unknown as {
        hostWakeReservations: Map<string, number>;
        drainingLiveInputThreads: Set<string>;
      };
      internals.hostWakeReservations.set(thread.id, 1);
      await expect(service.compactThread(thread.id)).rejects.toMatchObject({ code: "compaction_busy" });
      internals.hostWakeReservations.delete(thread.id);
      internals.drainingLiveInputThreads.add(thread.id);
      await expect(service.compactThread(thread.id)).rejects.toMatchObject({ code: "compaction_busy" });
      internals.drainingLiveInputThreads.delete(thread.id);
      const pending = service.compactThread(thread.id);
      await admitted;
      service.patchThread(thread.id, { archived: true });
      await service.deleteThread(thread.id);
      release();
      await expect(pending).resolves.toMatchObject({ status: "succeeded", operationId: "manual-3" });
      expect(service.store.getThread(thread.id)).toBeUndefined();
    } finally {
      release();
      await service.stop();
    }
  });

  it("does not recreate a deleted thread to record a lost compaction response", async () => {
    let reject!: (error: unknown) => void;
    let started!: () => void;
    const admitted = new Promise<void>((resolve) => { started = resolve; });
    const service = await createService({ fetchImpl: operatorFetch({ supportsManualCompaction: true,
      onCompact: async () => { started(); return await new Promise((_, fail) => { reject = fail; }); },
    }) });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      const pending = service.compactThread(thread.id);
      await admitted;
      service.patchThread(thread.id, { archived: true });
      await service.deleteThread(thread.id);
      reject(new Error("fictional disconnected agent"));
      await expect(pending).rejects.toThrow();
      expect(service.store.getThread(thread.id)).toBeUndefined();
      expect(service.store.getThreadDetail(thread.id)).toBeUndefined();
    } finally { await service.stop(); }
  });

  it.each(["busy", "agent_offline", "compaction_unsupported"] as const)(
    "does not add transcript markers for repeated %s precondition rejections", async rejection => {
      let online = true;
      const service = await createService({
        discoverImpl: async () => online ? [fakeDiscoveredAgent()] : [],
        fetchImpl: operatorFetch({ supportsManualCompaction: rejection !== "compaction_unsupported" }),
      });
      try {
        await service.refreshAgents();
        const thread = service.createThread("agent-one");
        if (rejection === "busy") service.store.beginTurn({ threadId: thread.id, text: "Fictional running turn", attachmentIds: [] });
        if (rejection === "agent_offline") {
          online = false;
          for (let i = 0; i < PROBE_FAILURE_TOLERANCE; i++) await service.refreshAgents();
        }
        const before = service.store.getThreadDetail(thread.id)?.messages;
        for (let i = 0; i < 2; i++) await expect(service.compactThread(thread.id)).rejects.toMatchObject({
          code: rejection === "busy" ? "compaction_busy" : rejection,
        });
        expect(service.store.getThreadDetail(thread.id)?.messages).toEqual(before);
      } finally { await service.stop(); }
    },
  );

  it("rejects an older agent without manual compaction and an unknown thread", async () => {
    const service = await createService();
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      await expect(service.compactThread(thread.id)).rejects.toMatchObject({ code: "compaction_unsupported" });
      await expect(service.compactThread("missing")).rejects.toMatchObject({ code: "thread_not_found" });
    } finally { await service.stop(); }
  });
  it("includes a current live agent's provider-auth capabilities in bootstrap", async () => {
    const service = await createService({ fetchImpl: operatorFetch({ supportsProviderAuthChecks: true }) });
    try {
      expect((await service.bootstrap()).agents[0]).toMatchObject({
        supportsProviderAuth: true,
        supportsProviderAuthChecks: true,
      });
    } finally {
      await service.stop();
    }
  });

  it("saves strict web defaults, snapshots new threads, and reverts without changing existing threads", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ onTurn: (body) => turnBodies.push(body) }) });
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });

    expect((await service.bootstrap()).agents[0]?.runSettings).toMatchObject({
      config: { model: "provider/default", effort: "medium" },
      override: null,
      effective: { modelSource: "config", effortSource: "config" },
    });
    const saved = service.setAgentRunDefaults("agent-one", { model: "provider/fallback", effort: "high" });
    expect(saved.runSettings.override).toEqual({ model: "provider/fallback", effort: "high" });
    expect(events).toContain("agents.changed");

    const inherited = service.createThread("agent-one");
    expect(inherited).toMatchObject({ runModel: "provider/fallback", runEffort: "high" });
    await service.startTurn(inherited.id, { text: "use the web default" });
    await waitFor(() => service.store.getThread(inherited.id)?.runState.status === "complete");
    expect(turnBodies[0]).toMatchObject({
      client: "web",
      metadata: { web: { model: "provider/fallback", effort: "high" } },
    });

    const explicit = service.createThread("agent-one", { model: null, effort: "low" });
    expect(explicit).toMatchObject({ runModel: null, runEffort: "low" });
    const reverted = service.clearAgentRunDefaults("agent-one");
    expect(reverted.runSettings).toMatchObject({ override: null, effective: { modelSource: "config", effortSource: "config" } });
    expect(service.createThread("agent-one")).toMatchObject({ runModel: null, runEffort: null });
    expect(service.store.getThread(inherited.id)).toMatchObject({ runModel: "provider/fallback", runEffort: "high" });

    expect(() => service.setAgentRunDefaults("agent-one", { model: "anthropic:never-advertised", effort: null }))
      .toThrowError(expect.objectContaining({ code: "invalid_model" }));
    expect(() => service.setAgentRunDefaults("agent-one", { model: "provider/default", effort: "ultra" }))
      .toThrowError(expect.objectContaining({ code: "invalid_effort" }));
    expect(() => service.setAgentRunDefaults("agent-one", { model: null, effort: null }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));

    unsubscribe();
    await service.stop();
  });

  it("lets a canonical catalog reference outrank another row's identical bare alias in either page order", async () => {
    // `atlas` + `swift` is canonically `atlas:swift`; `grove` + `atlas:swift`
    // is admitted under the same string as its bare alias. Different ladders
    // show whose metadata judged the star.
    const canonicalRow = { id: "swift", name: "Swift", provider: "atlas", providerLabel: "Atlas", reasoning: true, effortLevels: ["low", "high"] };
    const aliasRow = { id: "atlas:swift", name: "Grove Swift", provider: "grove", providerLabel: "Grove", reasoning: true, effortLevels: ["minimal"] };
    for (const [label, pages] of [
      ["one page, canonical first", [[canonicalRow, aliasRow]]],
      ["one page, alias first", [[aliasRow, canonicalRow]]],
      ["canonical page, then alias page", [[canonicalRow], [aliasRow]]],
      ["alias page, then canonical page", [[aliasRow], [canonicalRow]]],
    ] as const) {
      let page = 0;
      const service = await createService({ fetchImpl: async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/v1/models")) {
          const models = pages[Math.min(page, pages.length - 1)];
          page += 1;
          return Response.json({ models, truncated: false });
        }
        return operatorFetch({})(input, init);
      } });
      try {
        await service.bootstrap();
        for (let index = 0; index < pages.length; index += 1) await service.agentModels("agent-one", { limit: 50 });
        const star = { model: "atlas:swift", effort: "high", context1M: false };
        expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: star }).runPresets, label).toContainEqual(star);
        const groveStar = { model: "grove:atlas:swift", effort: "minimal", context1M: false };
        expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: groveStar }).runPresets, label).toContainEqual(groveStar);
        // The bare alias of the canonical row is still admitted for existing selections.
        expect(service.createThread("agent-one", { model: "swift", effort: "low" }), label).toMatchObject({ runModel: "swift", runEffort: "low" });
      } finally {
        await service.stop();
      }
    }
  });

  it("stars run presets with strict admission, unstars offline and emits only on change", async () => {
    const ref = "openai-codex:gpt-6.1-sol";
    const spark = "openai-codex:gpt-5.3-codex-spark";
    const upstream = operatorFetch({ modelsPage: { models: [{
      id: "catalog:model", name: "Catalog Model", provider: "provider", providerLabel: "Provider",
      reasoning: true, effortLevels: ["low", "high"],
    }], truncated: false } });
    const service = await createService({ fetchImpl: async (input, init) => {
      const response = await upstream(input, init);
      if (!String(input).endsWith("/v1/info")) return response;
      const info = await response.json() as Record<string, unknown>;
      return new Response(JSON.stringify({ ...info, model: ref, models: [ref, spark], modelOptions: {
        [ref]: { supportsContext1M: true, context1M: false, effortLevels: ["low", "high"], reasoning: true }, [spark]: {},
      } }), { headers: { "content-type": "application/json" } });
    } });
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });
    try {
      await service.bootstrap();
      expect((await service.bootstrap()).agents[0]?.runPresets).toEqual([]);
      events.length = 0;
      const oneM = { model: ref, effort: "high", context1M: true };
      // Standard is valid on a model that never offers 1M.
      const standard = { model: spark, effort: null, context1M: false };
      expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: oneM }).runPresets).toEqual([oneM]);
      expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: standard }).runPresets).toEqual([oneM, standard]);
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(2);
      // A duplicate star is a no-op and stays silent.
      expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: oneM }).runPresets).toEqual([oneM, standard]);
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(2);
      expect((await service.bootstrap()).agents[0]?.runPresets).toEqual([oneM, standard]);

      const rejects = (preset: { model: string; effort: string | null; context1M: boolean }, code: string) =>
        expect(() => service.patchAgentRunPresets("agent-one", { action: "star", preset }))
          .toThrowError(expect.objectContaining({ code }));
      // Strict admission: not the syntactic `<provider>:<model>` floor.
      rejects({ model: "fictional:never-advertised", effort: null, context1M: false }, "invalid_model");
      // The catalog admits a model only once this process advertised it.
      rejects({ model: "provider:catalog:model", effort: "low", context1M: false }, "invalid_model");
      await service.agentModels("agent-one", { provider: "provider", limit: 50 });
      // The bare provider-local alias is admitted for existing selections, but
      // a star needs the exact canonical reference the browser can verify.
      rejects({ model: "catalog:model", effort: "low", context1M: false }, "invalid_model");
      const catalog = { model: "provider:catalog:model", effort: "low", context1M: false };
      expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: catalog }).runPresets).toContainEqual(catalog);
      rejects({ model: ref, effort: "ultra", context1M: false }, "invalid_effort");
      rejects({ model: spark, effort: null, context1M: true }, "invalid_context_1m");
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(3);
      expect(() => service.patchAgentRunPresets("agent-missing", { action: "unstar", preset: oneM }))
        .toThrowError(expect.objectContaining({ code: "agent_not_found" }));

      // Offline: a new star is refused, an existing one can still be removed.
      service.store.markDiscoveredAgentsOffline();
      rejects({ model: ref, effort: "low", context1M: false }, "agent_offline");
      expect(service.patchAgentRunPresets("agent-one", { action: "star", preset: oneM }).runPresets).toContainEqual(oneM);
      expect(service.patchAgentRunPresets("agent-one", { action: "unstar", preset: oneM }).runPresets).toEqual([standard, catalog]);
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(4);
      service.patchAgentRunPresets("agent-one", { action: "unstar", preset: oneM });
      expect(events.filter((type) => type === "agents.changed")).toHaveLength(4);
      // Presets never touch the agent's defaults.
      expect(service.store.getAgent("agent-one")?.runSettings.override).toBeNull();
    } finally {
      unsubscribe();
      await service.stop();
    }
  });

  it("pages within the exact provider to restore a persisted catalog default after restart", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const catalogModel = {
      id: "catalog:model",
      name: "Catalog Model",
      provider: "provider",
      providerLabel: "Provider",
      reasoning: true,
      effortLevels: ["low", "high"],
    };
    const fuzzyGlobalMatches = Array.from({ length: 100 }, (_, index) => ({
      id: `catalog:model-${String(index).padStart(3, "0")}`,
      name: `Fuzzy ${String(index)}`,
      provider: "aaa",
      providerLabel: "AAA",
    }));
    const earlierProviderModels = Array.from({ length: 100 }, (_, index) => ({
      id: `earlier-${String(index).padStart(3, "0")}`,
      name: `Earlier ${String(index)}`,
      provider: "provider",
      providerLabel: "Provider",
    }));
    const modelRequests: string[] = [];
    type CatalogState = "seed" | "current" | "effort-drift" | "retired" | "endless" | "failure" | "timeout";
    const create = async (state: CatalogState, generation = 1) => {
      const fallbackFetch = operatorFetch();
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (href.endsWith("/v1/info")) {
          return Response.json({
            schema: 1,
            model: "provider/default",
            effort: "medium",
            models: ["provider/default"],
            modelOptions: { "provider/default": { effortLevels: ["low", "medium", "high"] } },
            providers: [
              { id: "aaa", label: "AAA", modelCount: 100 },
              { id: "provider", label: "Provider", modelCount: 101, configured: true },
            ],
            capabilities: { attachments: true },
          });
        }
        if (/\/v1\/models(?:\?|$)/u.test(href)) {
          modelRequests.push(href);
          const request = new URL(href);
          if (request.searchParams.has("q")) {
            // This is the real producer's failure shape: the exact model is
            // later than 100 fuzzy matches and therefore absent from search.
            return Response.json({ models: fuzzyGlobalMatches, truncated: false });
          }
          if (state === "failure") return new Response("catalog unavailable", { status: 503 });
          if (state === "timeout") {
            return new Promise<Response>((_resolvePromise, reject) => {
              if (init?.signal?.aborted === true) reject(init.signal.reason);
              else init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
            });
          }
          if (state === "seed") return Response.json({ models: [catalogModel], truncated: false });
          if (request.searchParams.get("cursor") === null) {
            return Response.json({
              models: earlierProviderModels,
              nextCursor: "provider-page-1",
              truncated: true,
            });
          }
          if (state === "retired") {
            // A repeated cursor must terminate the bounded walk rather than
            // refetching this stale page until the outer timeout fires.
            return Response.json({
              // Its flattened string equals the persisted reference, but the
              // provider/id pair does not. Provider ids containing colons are
              // invalid runtime providers and cannot win by string collision.
              models: [{
                id: "model",
                name: "Colliding malformed provider",
                provider: "provider:catalog",
                providerLabel: "Malformed",
              }],
              nextCursor: "provider-page-1",
              truncated: true,
            });
          }
          if (state === "endless") {
            const cursor = request.searchParams.get("cursor") ?? "page-0";
            return Response.json({
              models: earlierProviderModels.slice(0, 1),
              nextCursor: `${cursor}-next`,
              truncated: true,
            });
          }
          return Response.json({
            models: [{
              ...catalogModel,
              ...(state === "effort-drift" ? { effortLevels: ["low"] } : {}),
            }],
            truncated: false,
          });
        }
        return fallbackFetch(input, init);
      }) as typeof fetch;
      return WebService.create({
        stateDir,
        discoveryIntervalMs: 0,
        purgeIntervalMs: 0,
        discoverImpl: async () => [fakeDiscoveredAgent(generation === 1 ? {} : {
          source: {
            ...fakeDiscoveredAgent().source,
            pid: 123 + generation,
            startedAt: `2026-07-${16 + generation}T09:00:00.000Z`,
          },
        })],
        fetchImpl,
      });
    };

    let service = await create("seed");
    await service.agentModels("agent-one", { provider: "provider", limit: 50 });
    service.setAgentRunDefaults("agent-one", { model: "provider:catalog:model", effort: "high" });
    expect(service.createThread("agent-one")).toMatchObject({
      runModel: "provider:catalog:model",
      runEffort: "high",
    });
    await service.stop();

    let requestStart = modelRequests.length;
    service = await create("current");
    let restartRequests = modelRequests.slice(requestStart).map((href) => new URL(href));
    expect(restartRequests).toHaveLength(2);
    expect(restartRequests.every((request) => request.searchParams.get("provider") === "provider")).toBe(true);
    expect(restartRequests.every((request) => !request.searchParams.has("q"))).toBe(true);
    expect(restartRequests[1]?.searchParams.get("cursor")).toBe("provider-page-1");
    expect(service.createThread("agent-one")).toMatchObject({
      runModel: "provider:catalog:model",
      runEffort: "high",
    });
    await service.stop();

    service = await create("current", 2);
    expect(service.createThread("agent-one")).toMatchObject({
      runModel: "provider:catalog:model",
      runEffort: "high",
    });
    await service.stop();

    service = await create("effort-drift", 3);
    expect(() => service.createThread("agent-one"))
      .toThrowError(expect.objectContaining({ code: "invalid_effort" }));
    await service.stop();

    requestStart = modelRequests.length;
    service = await create("retired", 4);
    restartRequests = modelRequests.slice(requestStart).map((href) => new URL(href));
    expect(restartRequests).toHaveLength(2);
    expect(() => service.createThread("agent-one"))
      .toThrowError(expect.objectContaining({ code: "invalid_model" }));
    await service.stop();

    requestStart = modelRequests.length;
    service = await create("endless", 5);
    expect(modelRequests.slice(requestStart)).toHaveLength(5);
    expect(() => service.createThread("agent-one"))
      .toThrowError(expect.objectContaining({ code: "invalid_model" }));
    await service.stop();

    service = await create("failure", 5);
    expect(() => service.createThread("agent-one"))
      .toThrowError(expect.objectContaining({ code: "invalid_model" }));
    await service.stop();

    service = await create("timeout", 6);
    expect(() => service.createThread("agent-one"))
      .toThrowError(expect.objectContaining({ code: "invalid_model" }));
    await service.stop();
  });

  it("restores a bare persisted model by bounded exact provider traversal when global search is full", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const fuzzy = Array.from({ length: 100 }, (_, index) => ({
      id: `bare-model-${String(index).padStart(3, "0")}`,
      name: `Bare fuzzy ${String(index)}`,
      provider: "aaa",
      providerLabel: "AAA",
    }));
    let seed = true;
    const requests: URL[] = [];
    const create = async () => {
      const fallbackFetch = operatorFetch();
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (href.endsWith("/v1/info")) {
          return Response.json({
            schema: 1,
            model: "provider/default",
            models: ["provider/default"],
            providers: [
              { id: "aaa", label: "AAA", modelCount: 100 },
              { id: "target", label: "Target", modelCount: 101, configured: true },
            ],
            capabilities: { attachments: true },
          });
        }
        if (/\/v1\/models(?:\?|$)/u.test(href)) {
          const request = new URL(href);
          requests.push(request);
          if (seed) {
            return Response.json({
              models: [{ id: "bare-model", name: "Bare Model", provider: "target", providerLabel: "Target" }],
              truncated: false,
            });
          }
          if (request.searchParams.has("q")) return Response.json({ models: fuzzy, truncated: false });
          if (request.searchParams.get("provider") === "aaa") return Response.json({ models: fuzzy, truncated: false });
          if (request.searchParams.get("cursor") === null) {
            return Response.json({ models: fuzzy, nextCursor: "target-page-1", truncated: true });
          }
          return Response.json({
            models: [{ id: "bare-model", name: "Bare Model", provider: "target", providerLabel: "Target" }],
            truncated: false,
          });
        }
        return fallbackFetch(input, init);
      }) as typeof fetch;
      return WebService.create({
        stateDir,
        discoveryIntervalMs: 0,
        purgeIntervalMs: 0,
        discoverImpl: async () => [fakeDiscoveredAgent()],
        fetchImpl,
      });
    };

    let service = await create();
    await service.agentModels("agent-one", { provider: "target", limit: 100 });
    service.setAgentRunDefaults("agent-one", { model: "bare-model", effort: null });
    await service.stop();

    seed = false;
    const requestStart = requests.length;
    service = await create();
    const restartRequests = requests.slice(requestStart);
    expect(restartRequests.map((request) => request.searchParams.get("provider")))
      .toEqual([null, "aaa", "target", "target"]);
    expect(restartRequests[0]?.searchParams.get("q")).toBe("bare-model");
    expect(restartRequests.at(-1)?.searchParams.get("cursor")).toBe("target-page-1");
    expect(service.createThread("agent-one")).toMatchObject({ runModel: "bare-model", runEffort: null });
    await service.stop();
  });

  /**
   * Every listing event a write emitted, reduced to the conversation its
   * PAYLOAD names -- `undefined` for one that names none, which is the whole
   * cost this normalisation removes: a console holding a row it cannot update
   * has to spend a page of its bucket to find out what changed.
   */
  const listingTargets = (events: readonly WebEvent[]): readonly (string | undefined)[] =>
    events
      .filter((event) => event.type === "thread.changed" || event.type === "threads.changed")
      .map((event) => {
        const payload = event.payload as {
          readonly thread?: { readonly id: string; readonly revision: number };
          readonly threadId?: string;
          readonly removed?: boolean;
        } | undefined;
        if (payload?.thread !== undefined) return payload.thread.id;
        if (payload?.removed === true) return payload.threadId;
        return undefined;
      });

  it("scopes the bootstrap listing to one bucket and falls back deterministically", async () => {
    const online = fakeDiscoveredAgent();
    const other = fakeDiscoveredAgent({
      source: { ...online.source, sourceId: "agent-two", label: "Agent Two" },
    });
    // No endpoint at all, and sorted ahead of both: "the first agent" and "the
    // first agent that can answer" are different agents here.
    const dark = { source: { ...online.source, sourceId: "agent-alpha", label: "Agent Alpha" } };
    // Two conversations created back to back shared a millisecond, and the
    // listing tie-breaks on a random UUID, so "newest first" was a coin flip
    // about one run in three. A monotonic clock makes the order this asserts a
    // property of the store rather than of the scheduler.
    let tick = Date.parse("2026-08-14T09:00:00.000Z");
    const service = await createService({
      discoverImpl: async () => [dark, online, other],
      clock: () => new Date((tick += 1)),
    });
    expect((await service.bootstrap({})).agents.map((agent) => agent.sourceId))
      .toEqual(["agent-alpha", "agent-one", "agent-two"]);
    await expect(service.bootstrap({})).resolves.toMatchObject({
      threadsSourceId: "agent-one",
      threads: [],
      threadsNextCursor: null,
    });

    const older = service.createThread("agent-one");
    const newer = service.createThread("agent-one");
    const elsewhere = service.createThread("agent-two");

    // `createThread` makes it the current conversation, and that is the bucket
    // a console with nothing of its own to ask for opens on.
    await expect(service.bootstrap({})).resolves.toMatchObject({
      currentThreadId: elsewhere.id,
      threadsSourceId: "agent-two",
      threads: [expect.objectContaining({ id: elsewhere.id })],
    });
    // An id no agent answers to falls back the same way rather than failing the
    // console's very first request.
    await expect(service.bootstrap({ sourceId: "ghost" })).resolves.toMatchObject({
      threadsSourceId: "agent-two",
    });

    const asked = await service.bootstrap({ sourceId: "agent-one" });
    expect(asked.threadsSourceId).toBe("agent-one");
    expect(asked.threads.map((thread) => thread.id)).toEqual([newer.id, older.id]);
    expect(asked.threadsNextCursor).toBeNull();

    // The exported scope defaults the way the route does, so a caller that
    // omits `limit` gets a page and not the store's whole 200-row bucket.
    expect(WEB_THREAD_PAGE_DEFAULT).toBe(50);
    for (let index = 0; index < 60; index += 1) service.createThread("agent-two");
    const defaulted = await service.bootstrap({ sourceId: "agent-two" });
    expect(defaulted.threads).toHaveLength(WEB_THREAD_PAGE_DEFAULT);
    expect(defaulted.threadsNextCursor).toEqual(expect.any(String));

    const firstPage = await service.bootstrap({ sourceId: "agent-one", limit: 1 });
    expect(firstPage.threads.map((thread) => thread.id)).toEqual([newer.id]);
    expect(firstPage.threadsNextCursor).toEqual(expect.any(String));
    expect(service.threadsPage({
      sourceId: "agent-one",
      archived: false,
      before: String(firstPage.threadsNextCursor),
    }).threads.map((thread) => thread.id)).toEqual([older.id]);

    service.patchThread(older.id, { archived: true });
    await expect(service.bootstrap({ sourceId: "agent-one", archived: true })).resolves.toMatchObject({
      threadsSourceId: "agent-one",
      threads: [expect.objectContaining({ id: older.id })],
    });

    const darkOnly = await createService({ discoverImpl: async () => [dark] });
    expect((await darkOnly.bootstrap({})).threadsSourceId).toBe("agent-alpha");
    const empty = await createService({ discoverImpl: async () => [] });
    await expect(empty.bootstrap({})).resolves.toMatchObject({
      threadsSourceId: null,
      threads: [],
      threadsNextCursor: null,
    });

    await Promise.all([service.stop(), darkOnly.stop(), empty.stop()]);
  });

  it("carries the conversation on every listing event a write emits", async () => {
    const service = await createService({});
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    const thread = service.createThread("agent-one");
    service.patchThread(thread.id, { title: "Renamed" });
    await service.startTurn(thread.id, { text: "hello" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    // Queued rather than delivered -- this agent advertises no live input --
    // so the drain promotes it to a turn of its own.
    service.submitLiveInput(thread.id, "and one more thing");
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    service.patchThread(thread.id, { archived: true });
    await service.deleteThread(thread.id);
    unsubscribe();

    const targets = listingTargets(events);
    expect(targets.length).toBeGreaterThanOrEqual(8);
    expect([...new Set(targets)]).toEqual([thread.id]);
    // The summary each one carries is the state AFTER the write, so a console
    // applying them in order never moves a row backwards.
    const revisions = events.flatMap((event) => {
      const summary = (event.payload as { readonly thread?: { readonly revision: number } } | undefined)?.thread;
      return summary === undefined ? [] : [summary.revision];
    });
    expect(revisions).toEqual([...revisions].sort((left, right) => left - right));
    // Unchanged emission order for a finishing turn.
    const types = events.map((event) => event.type);
    const finish = types.lastIndexOf("turn.changed");
    expect(types.slice(finish, finish + 3)).toEqual(["turn.changed", "thread.changed", "threads.changed"]);

    await service.stop();
  });

  it("carries the conversation on the listing events a cron reconcile and a notification emit", async () => {
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z",
      orderedAt: "2026-08-14T09:55:00.000Z",
      sequence: 4,
      trigger: "scheduled",
      status: "succeeded",
      startedAt: "2026-08-14T09:55:01.000Z",
      completedAt: "2026-08-14T09:55:02.000Z",
      text: "Digest complete",
      eventCount: 0,
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsHistoryAppend: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        cronRun: { ...run, projection: "detail", events: [], eventsIncluded: 0 },
      }),
    });
    const cronThreadId = (await service.cronOverview("agent-one")).jobs[0]!.threadId;
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    await service.cronRuns("agent-one", "digest", { limit: 100 });
    await service.cronRun("agent-one", "digest", run.runId);
    const delivered = await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "cron",
      deliveryKey: "cron:digest:success",
      text: "Morning brief",
    });
    unsubscribe();

    expect(listingTargets(events).filter((target) => target === undefined)).toEqual([]);
    expect([...new Set(listingTargets(events))].sort())
      .toEqual([cronThreadId, delivered.thread?.id].sort());

    await service.stop();
  });

  it("delegates conversation search to the store and emits nothing for it", async () => {
    const service = await createService({});
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "reindex the tailscale exporter" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });
    const page = service.searchThreads({ sourceId: "agent-one", query: "tailscale" });
    unsubscribe();

    expect(page.hits).toMatchObject([{ thread: { id: thread.id } }]);
    // A read changes nothing, so no other console tab needs waking.
    expect(events).toEqual([]);
  });

  it("applies evolving semantic titles from completed tool calls and retains the calls in Activity", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    let turn = 0;
    const titles = ["Web console naming", "Runtime title policy"];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => {
          const title = titles[turn++]!;
          return [
            JSON.stringify({
              kind: "event",
              event: { type: "tool_call_started", id: `title-${String(turn)}`, name: "SetConversationTitle", arguments: { title } },
            }),
            JSON.stringify({
              kind: "event",
              event: {
                type: "tool_call_completed",
                id: `title-${String(turn)}`,
                name: "SetConversationTitle",
                arguments: { title },
                content: `Conversation title proposed: ${title}`,
                structuredContent: { schema: 1, title },
              },
            }),
            JSON.stringify({ kind: "finish", finalText: "Done" }),
            "",
          ].join("\n");
        },
      }),
    });
    const thread = service.createThread("agent-one");
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });

    await service.startTurn(thread.id, { text: "Help me name web conversations" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.store.getThread(thread.id)?.title).toBe("Web console naming");

    await service.startTurn(thread.id, { text: "Now focus on runtime policy" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.store.getThread(thread.id)?.title).toBe("Runtime title policy");
    expect(turnBodies).toHaveLength(2);
    for (const body of turnBodies) {
      expect(body).toMatchObject({
        metadata: {
          web: { conversationTitle: { schema: 1, writable: true } },
        },
      });
    }
    expect(events.filter((event) => event === "thread.changed").length).toBeGreaterThanOrEqual(2);
    expect(service.thread(thread.id).messages.at(-1)?.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "tool-call",
        toolName: "SetConversationTitle",
        status: "complete",
        structuredResult: { schema: 1, title: "Runtime title policy" },
      }),
    ]));
    unsubscribe();
    await service.stop();
  });

  it("lets a manual rename win during a run and suppresses title capability on later turns", async () => {
    const encoder = new TextEncoder();
    let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    let turn = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => {
          turn += 1;
          if (turn === 1) {
            return new ReadableStream<Uint8Array>({ start(controller) { firstStream = controller; } });
          }
          return [
            JSON.stringify({
              kind: "event",
              event: {
                type: "tool_call_completed",
                id: "late-title",
                name: "SetConversationTitle",
                structuredContent: { schema: 1, title: "Agent overwrite" },
              },
            }),
            JSON.stringify({ kind: "finish", finalText: "Done" }),
            "",
          ].join("\n");
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial topic" });
    await waitFor(() => firstStream !== undefined);
    service.patchThread(thread.id, { title: "My permanent title" });
    firstStream?.enqueue(encoder.encode(`${JSON.stringify({
      kind: "event",
      event: {
        type: "tool_call_completed",
        id: "concurrent-title",
        name: "SetConversationTitle",
        structuredContent: { schema: 1, title: "Concurrent agent title" },
      },
    })}\n${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    firstStream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.store.getThread(thread.id)?.title).toBe("My permanent title");

    await service.startTurn(thread.id, { text: "Later topic" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.store.getThread(thread.id)?.title).toBe("My permanent title");
    expect(turnBodies[0]).toMatchObject({
      metadata: { web: { conversationTitle: { schema: 1, writable: true } } },
    });
    expect((turnBodies[1]?.metadata as { web?: Record<string, unknown> } | undefined)?.web)
      .not.toHaveProperty("conversationTitle");
    await service.stop();
  });

  it("feature-detects cron without a wire bump and keeps cached old-agent state read-only and unknown", async () => {
    let modern = true;
    const modernFetch = operatorFetch({ cronOverview: operatorCronOverview() });
    const legacyFetch = operatorFetch();
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
      (modern ? modernFetch : legacyFetch)(input, init)) as typeof fetch;
    const service = await createService({ fetchImpl });
    expect((await service.bootstrap()).agents[0]).toMatchObject({
      cron: { read: true, actions: false },
    });
    expect(await service.cronOverview("agent-one")).toMatchObject({
      actionsEnabled: true,
      jobs: [{ expression: "*/5 * * * *", health: "unknown" }],
    });
    expect((await service.cronOverview("agent-one")).jobs[0]).not.toHaveProperty("nextRunAt");

    modern = false;
    await service.refreshAgents();
    expect((await service.bootstrap()).agents[0]).not.toHaveProperty("cron");
    const degraded = await service.cronOverview("agent-one");
    expect(degraded.actionsEnabled).toBe(false);
    expect(degraded.jobs[0]).not.toHaveProperty("nextRunAt");
    await expect(service.cronRunNow("agent-one", "digest", { idempotencyKey: "old-agent" }))
      .rejects.toMatchObject({ code: "cron_unavailable" });
    await service.stop();
  });

  it("reports healthy cron channels as read-only for turns and live input", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({ cronOverview: operatorCronOverview() }),
    });
    const overview = await service.cronOverview("agent-one");
    const threadId = overview.jobs[0]!.threadId;
    const expected = {
      code: "cron_channel_read_only",
      message: "Cron channels are read-only. Scheduled runs and history are managed by the agent.",
    };

    await expect(service.startTurn(threadId, { text: "not allowed" })).rejects.toMatchObject(expected);
    expect(() => service.submitLiveInput(threadId, "also not allowed")).toThrowError(
      expect.objectContaining(expected),
    );
    await service.stop();
  });

  it("proxies agent confirmation and idempotency authoritatively on the source-qualified cron route", async () => {
    const mutations: Array<{ url: string; body: Record<string, unknown> }> = [];
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T10:00:00.000Z:m1",
      jobId: "digest",
      scheduledAt: "2026-08-14T10:00:00.000Z",
      orderedAt: "2026-08-14T10:00:00.000Z",
      sequence: 1,
      trigger: "manual",
      status: "admitted",
      eventCount: 0,
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        cronOverview: operatorCronOverview(),
        onCronMutation(url, body) {
          mutations.push({ url, body });
          return body.confirmationToken === undefined
            ? {
                kind: "confirmation_required",
                confirmation: {
                  token: "agent-confirmation",
                  expiresAt: "2026-08-14T10:05:00.000Z",
                  message: "Run now? A scheduled firing may be recorded as skipped_overlap.",
                },
              }
            : { kind: "completed", replayed: false, value: { run } };
        },
      }),
    });
    const first = await service.cronRunNow("agent-one", "digest", { idempotencyKey: "manual-one" });
    expect(first).toMatchObject({ kind: "confirmation_required", confirmation: { token: "agent-confirmation" } });
    const second = await service.cronRunNow("agent-one", "digest", {
      idempotencyKey: "manual-one",
      confirmationToken: "agent-confirmation",
    });
    expect(second).toMatchObject({ kind: "completed", value: { run } });
    expect(mutations.map(({ body }) => body)).toEqual([
      { idempotencyKey: "manual-one" },
      { idempotencyKey: "manual-one", confirmationToken: "agent-confirmation" },
    ]);
    expect(mutations.every(({ url }) => url.includes("/v1/cron/jobs/digest/run"))).toBe(true);
    await expect(service.cronRunNow("missing-source", "digest", { idempotencyKey: "wrong-source" }))
      .rejects.toMatchObject({ code: "agent_not_found" });
    await service.stop();
  });

  it("returns canonical messages with each keyset-paginated cron run page", async () => {
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z",
      orderedAt: "2026-08-14T09:55:00.000Z",
      sequence: 4,
      trigger: "scheduled",
      status: "succeeded",
      startedAt: "2026-08-14T09:55:01.000Z",
      completedAt: "2026-08-14T09:55:02.000Z",
      text: "Digest complete",
      eventCount: 0,
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run], nextCursor: "older-runs" },
      }),
    });

    const page = await service.cronRuns("agent-one", "digest", { limit: 100 });

    expect(page).toMatchObject({
      runs: [run],
      nextCursor: "older-runs",
      messages: [{
        role: "assistant",
        status: "complete",
        parts: expect.arrayContaining([
          { type: "text", text: "Digest complete" },
          expect.objectContaining({ type: "telemetry", event: "cron_run" }),
        ]),
      }],
    });
    await service.stop();
  });

  it("invalidates a newly hidden cron detail before returning its specific 404 and keeps run paging", async () => {
    const run = { projection: "summary", runId: "cron:digest:2026-08-14T09:55:00.000Z", jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z", orderedAt: "2026-08-14T09:55:00.000Z", sequence: 4,
      trigger: "scheduled", status: "running", eventCount: 0 };
    const service = await createService({ fetchImpl: operatorFetch({ cronOverview: operatorCronOverview(),
      cronRuns: { runs: [run], nextCursor: "older-runs" },
      cronRun: { ...run, projection: "detail", status: "succeeded", text: "NOTHING_TO_REPORT", eventCount: 1,
        events: [{ type: "tool_call_started", id: "old-tool", name: "Read", arguments: {} }], eventsIncluded: 1 },
    }) });
    try {
      const page = await service.cronRuns("agent-one", "digest", { limit: 100 });
      expect(page.messages).toHaveLength(1);
      const events: string[] = [];
      const unsubscribe = service.subscribe((event) => { events.push(event.type); });
      await expect(service.cronRun("agent-one", "digest", run.runId)).rejects.toMatchObject({ code: "cron_run_not_visible", status: 404 });
      expect(events).toContain("thread.changed");
      expect(events).toContain("threads.changed");
      const hiddenMessage = page.messages![0]!;
      expect(() => service.message(hiddenMessage.threadId, hiddenMessage.id)).toThrowError(expect.objectContaining({ code: "message_not_found" }));
      expect(() => service.toolCallPart(hiddenMessage.threadId, hiddenMessage.id, "old-tool")).toThrowError(expect.objectContaining({ code: "tool_call_not_found" }));
      unsubscribe();
    } finally { await service.stop(); }
  });

  it("does not duplicate overview reads while paging and loads bounded selected-run activity on demand", async () => {
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z",
      orderedAt: "2026-08-14T09:55:00.000Z",
      sequence: 4,
      trigger: "scheduled",
      status: "succeeded",
      text: "Compact result",
      eventCount: 30,
      fieldsTruncated: ["text"],
    };
    let overviewReads = 0;
    let pageReads = 0;
    let detailReads = 0;
    const delegated = operatorFetch({
      cronOverview: operatorCronOverview(),
      cronRuns: { runs: [run] },
      cronRun: {
        ...run,
        projection: "detail",
        text: "Selected full result",
        events: [{ type: "runtime_warning", message: "Bounded activity" }],
        eventsIncluded: 1,
        eventsTruncated: true,
      },
    });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/cron")) overviewReads += 1;
      else if (/\/v1\/cron\/jobs\/[^/]+\/runs\/[^/?]+(?:\?|$)/u.test(url)) detailReads += 1;
      else if (url.includes("/v1/cron/jobs/") && url.includes("/runs")) pageReads += 1;
      return await delegated(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const overviewReadsAfterStartup = overviewReads;

    await service.cronRuns("agent-one", "digest", { limit: 100 });
    expect(overviewReads).toBe(overviewReadsAfterStartup);
    expect(pageReads).toBe(1);
    const message = await service.cronRun("agent-one", "digest", run.runId);
    expect(detailReads).toBe(1);
    expect(message.parts).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "telemetry", event: "runtime_warning" }),
      expect.objectContaining({
        type: "telemetry",
        event: "cron_run",
        data: expect.objectContaining({ eventsTruncated: true, loadedEventCount: 1 }),
      }),
      { type: "text", text: "Selected full result" },
    ]));
    await service.stop();
  });

  it("keeps repeated discovery recovery polls read-only and emits one convergence event for one change", async () => {
    let currentOverview = operatorCronOverview();
    let infoReads = 0;
    let overviewReads = 0;
    let clockMs = Date.parse("2026-08-14T10:00:00.000Z");
    const delegated = operatorFetch({ cronOverview: currentOverview });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/info")) infoReads += 1;
      if (url.endsWith("/v1/cron")) {
        overviewReads += 1;
        return Response.json(currentOverview);
      }
      return await delegated(input, init);
    }) as typeof fetch;
    const service = await createService({
      fetchImpl,
      clock: () => new Date(clockMs += 1_000),
    });
    const threadId = (await service.cronOverview("agent-one")).jobs[0]!.threadId;
    const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
    const snapshot = () => ({
      thread: database.prepare("SELECT revision, updated_at FROM threads WHERE id = ?").get(threadId),
      revisions: database.prepare("SELECT COUNT(*) AS count FROM revisions WHERE entity_kind = 'thread' AND entity_id = ?")
        .get(threadId),
      turns: database.prepare("SELECT COUNT(*) AS count FROM turns WHERE thread_id = ?").get(threadId),
      messages: database.prepare("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?").get(threadId),
      mappings: database.prepare("SELECT COUNT(*) AS count FROM cron_run_messages WHERE thread_id = ?").get(threadId),
    });
    const beforeIdle = snapshot();
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });
    const startingInfoReads = infoReads;
    const startingOverviewReads = overviewReads;
    for (let tick = 0; tick < 40; tick += 1) await service.refreshAgents();
    expect(infoReads - startingInfoReads).toBe(40);
    expect(overviewReads - startingOverviewReads).toBe(40);
    expect(snapshot()).toEqual(beforeIdle);
    expect(events).toEqual([]);

    currentOverview = operatorCronOverview({
      jobs: [{
        ...(operatorCronOverview().jobs as Record<string, unknown>[])[0],
        health: "warning",
      }],
    });
    await service.refreshAgents();
    expect(events).toEqual(["cron.changed", "threads.changed"]);
    events.length = 0;
    await service.refreshAgents();
    expect(events).toEqual([]);
    expect((await service.cronOverview("agent-one")).jobs[0]).toMatchObject({ health: "warning" });
    unsubscribe();
    database.close();
    await service.stop();
  });

  it("emits no refresh events for repeated polls of a tombstoned historical cron channel", async () => {
    let currentOverview = operatorCronOverview();
    const delegated = operatorFetch({ cronOverview: currentOverview });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/v1/cron")) return Response.json(currentOverview);
      return await delegated(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const threadId = (await service.cronOverview("agent-one")).jobs[0]!.threadId;
    currentOverview = operatorCronOverview({
      generatedAt: "2026-08-14T10:01:00.000Z",
      jobs: [{
        ...(operatorCronOverview().jobs as Record<string, unknown>[])[0],
        configured: false,
        effectiveEnabled: false,
        health: "disabled",
      }],
    });
    await service.refreshAgents();
    service.patchThread(threadId, { archived: true });
    await service.deleteThread(threadId);

    const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
    const snapshot = () => ({
      overviews: database.prepare("SELECT * FROM cron_overviews ORDER BY source_id").all(),
      channels: database.prepare("SELECT * FROM cron_channels ORDER BY source_id, job_id").all(),
      snapshots: database.prepare("SELECT * FROM cron_job_snapshots ORDER BY source_id, job_id").all(),
      deletions: database.prepare("SELECT * FROM cron_channel_deletions ORDER BY source_id, job_id").all(),
      revisions: database.prepare("SELECT * FROM revisions ORDER BY entity_kind, entity_id, revision").all(),
      pushEvents: database.prepare("SELECT * FROM push_events ORDER BY id").all(),
    });
    const beforePolls = snapshot();
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });

    currentOverview = operatorCronOverview({ ...currentOverview, generatedAt: "2026-08-14T10:02:00.000Z" });
    await service.refreshAgents();
    currentOverview = operatorCronOverview({ ...currentOverview, generatedAt: "2026-08-14T10:03:00.000Z" });
    await service.refreshAgents();

    expect(events).toEqual([]);
    expect(snapshot()).toEqual(beforePolls);
    unsubscribe();
    database.close();
    await service.stop();
  });

  it("emits no refresh events when repeated overview polls omit a historical cron channel", async () => {
    const digest = (operatorCronOverview().jobs as Record<string, unknown>[])[0]!;
    const report = {
      ...digest,
      jobId: "report",
      conversationId: "cron:report",
    };
    let currentOverview = operatorCronOverview({ jobs: [digest, report] });
    const delegated = operatorFetch({ cronOverview: currentOverview });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/v1/cron")) return Response.json(currentOverview);
      return await delegated(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    expect((await service.cronOverview("agent-one")).jobs.map(({ jobId }) => jobId)).toEqual(["digest", "report"]);
    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });

    currentOverview = operatorCronOverview({
      generatedAt: "2026-08-14T10:01:00.000Z",
      jobs: [digest],
    });
    expect((await service.cronOverview("agent-one")).jobs.map(({ jobId }) => jobId)).toEqual(["digest"]);
    expect(events).toEqual(["cron.changed", "threads.changed"]);
    expect(service.store.storedCronOverview("agent-one")?.jobs).toEqual([
      expect.objectContaining({ jobId: "digest", configured: true }),
      expect.objectContaining({ jobId: "report", configured: false }),
    ]);
    events.length = 0;

    for (const generatedAt of ["2026-08-14T10:02:00.000Z", "2026-08-14T10:03:00.000Z"]) {
      currentOverview = operatorCronOverview({ generatedAt, jobs: [digest] });
      expect((await service.cronOverview("agent-one")).jobs.map(({ jobId }) => jobId)).toEqual(["digest"]);
    }
    expect(events).toEqual([]);

    unsubscribe();
    await service.stop();
  });

  it("reads terminal AskUser state by interaction id after another destination consumes the pending ask", async () => {
    const answered = {
      interactionId: "ask-old",
      message: "Choose",
      questions: [],
      answers: [],
      activeQuestionIndex: 0,
      status: "answered",
      createdAt: "2026-08-14T10:00:00.000Z",
      expiresAt: "2026-08-14T10:05:00.000Z",
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsAskUser: true,
        supportsAskById: true,
        pendingAsk: { ...answered, interactionId: "ask-new", status: "pending" },
        exactAsks: { "ask-old": answered },
      }),
    });
    const thread = service.createThread("agent-one");
    await expect(service.ask(thread.id, "ask-old")).resolves.toMatchObject({
      interactionId: "ask-old",
      status: "answered",
    });
    await expect(service.pendingAsk(thread.id)).resolves.toMatchObject({ interactionId: "ask-new" });
    await expect(service.ask(thread.id, "evicted")).resolves.toBeUndefined();
    await service.stop();
  });

  it("preserves operator context-window metadata through discovery, storage, and bootstrap", async () => {
    const service = await createService();

    expect((await service.bootstrap()).agents[0]?.modelOptions?.["provider/default"]?.contextWindow)
      .toBe(128_000);

    await service.stop();
  });

  it("records notification history before publishing a marked idempotent thread", async () => {
    let failHistory = true;
    const recorded: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsHistoryAppend: true,
        async onVerbatim(conversationId, body) {
          recorded.push({ conversationId, body });
          if (failHistory) throw new Error("history unavailable");
        },
      }),
    });
    const input = {
      sourceId: "agent-one",
      triggerKind: "webhook" as const,
      deliveryKey: "webhook:digest:req-1:success",
      text: "Webhook digest",
    };

    await expect(service.deliverNotification(input)).rejects.toBeDefined();
    expect((await service.bootstrap()).threads).toEqual([]);

    failHistory = false;
    const delivered = await service.deliverNotification(input);
    expect(delivered).toMatchObject({
      duplicate: false,
      thread: { title: "Webhook notification", trigger: { kind: "webhook" } },
    });
    expect(delivered.thread).toBeDefined();
    const deliveredThread = delivered.thread!;
    expect(recorded.at(-1)).toEqual({
      conversationId: `web:${deliveredThread.id}`,
      body: { text: "Webhook digest", idempotencyKey: input.deliveryKey },
    });
    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: true,
      thread: { id: deliveredThread.id },
    });
    expect(recorded).toHaveLength(2);
    await expect(service.deliverNotification({ ...input, text: "Changed digest" }))
      .rejects.toMatchObject({ code: "notification_idempotency_conflict" });
    await service.stop();
  });

  it("records structured cron delivery history in the source-qualified console namespace", async () => {
    const recorded: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsHistoryAppend: true,
        cronOverview: {
          generatedAt: "2026-08-14T10:00:00.000Z",
          actionsEnabled: false,
          jobs: [{
            jobId: "daily:brief",
            expression: "*/5 * * * *",
            timezone: "UTC",
            conversationId: "cron:daily:brief",
            configured: true,
            declaredEnabled: true,
            effectiveEnabled: true,
            health: "unknown",
          }],
        },
        onVerbatim(conversationId, body) { recorded.push({ conversationId, body }); },
      }),
    });
    const runId = "cron:daily%3Abrief:2026-08-14T10:05:00.000Z";
    const delivered = await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "cron",
      deliveryKey: `${runId}:success`,
      jobId: "daily:brief",
      runId,
      text: "Cron digest",
    });

    expect(delivered.thread?.trigger).toMatchObject({ kind: "cron", jobId: "daily:brief" });
    expect(recorded).toEqual([{
      conversationId: expect.stringMatching(/^web-cron:[0-9a-f]{32}$/u),
      body: { text: "Cron digest", idempotencyKey: `${runId}:success` },
    }]);
    expect(recorded[0]!.conversationId).not.toBe(`web:${delivered.thread!.id}`);
    await service.stop();
  });

  it("appends a process-job card to its origin thread without recordVerbatim", async () => {
    const onVerbatim = vi.fn();
    const service = await createService({
      fetchImpl: operatorFetch({ supportsHistoryAppend: true, onVerbatim }),
    });
    const thread = service.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${thread.id}` });
    await expect(service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: running.wake.deliveryKey,
      threadId: thread.id,
      processJob: running,
    })).resolves.toMatchObject({ duplicate: false, thread: { id: thread.id, messageCount: 1 } });
    expect(onVerbatim).not.toHaveBeenCalled();
    expect(service.thread(thread.id).messages).toHaveLength(1);

    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      wakeState: "delivered",
    });
    const replyParts = [
      {
        type: "attachment" as const,
        id: "job-attachment",
        reference: { scheme: "mono-agent-artifact" as const, id: "job-artifact" },
        name: "report.txt",
        mediaType: "text/plain",
        sizeBytes: 12,
        integrityId: `sha256:${"a".repeat(64)}`,
      },
      {
        type: "mcp_app" as const,
        id: "11111111-1111-4111-8111-111111111111",
        invocationId: "11111111-1111-4111-8111-111111111111",
        connectionId: "job-connection",
        serverName: "widgets",
        toolName: "show_chart",
        resourceUri: "ui://widgets/chart",
        mediaType: "text/html;profile=mcp-app" as const,
        protocolVersion: "2026-01-26" as const,
        title: "Job chart",
      },
      {
        type: "failure" as const,
        id: "job-failure",
        code: "artifact_missing" as const,
        message: "One optional artifact expired.",
      },
    ] as const satisfies readonly AgentReplyPart[];
    const terminalInput = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      text: "Completed normally.",
      parts: replyParts,
    };
    await expect(service.deliverNotification(terminalInput)).resolves.toMatchObject({ duplicate: false });
    expect(service.thread(thread.id).messages).toHaveLength(1);
    const parts = service.thread(thread.id).messages[0]?.parts;
    expect(parts).toEqual([
      expect.objectContaining({
        type: "process-job",
        job: expect.objectContaining({ state: "succeeded" }),
        responseText: "Completed normally.",
      }),
      expect.objectContaining({
        type: "attachment",
        id: "job-attachment",
        artifactId: "job-artifact",
        contentUrl: expect.stringContaining("/reply-attachments/job-attachment/content?"),
      }),
      expect.objectContaining({
        type: "mcp_app",
        id: "11111111-1111-4111-8111-111111111111",
        resourceUrl: expect.stringContaining("/mcp-apps/11111111-1111-4111-8111-111111111111?"),
        bridgeUrl: expect.stringContaining("/mcp-apps/11111111-1111-4111-8111-111111111111/requests?"),
      }),
      replyParts[2],
    ]);
    expect(JSON.stringify(parts)).not.toContain("mono-agent-artifact");
    await expect(service.deliverNotification(terminalInput)).resolves.toMatchObject({ duplicate: true });
    await expect(service.deliverNotification({
      ...terminalInput,
      parts: [{ ...replyParts[2], message: "A different retry." }],
    })).rejects.toMatchObject({ code: "notification_idempotency_conflict", status: 409 });
    expect(onVerbatim).not.toHaveBeenCalled();
    await service.stop();
  });

  it("invalidates a process-job card that has slid past one page of messages", async () => {
    // The card's message was found by scanning a page of the conversation. Once
    // that page became a screenful, a job that finished after thirty later
    // messages silently stopped emitting `message.changed` and its card froze
    // on screen at "running" until something else forced a re-read.
    const service = await createService();
    const thread = service.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${thread.id}` });
    await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: running.wake.deliveryKey,
      threadId: thread.id,
      processJob: running,
    });
    const cardId = service.thread(thread.id).messages[0]?.id;
    expect(cardId).toBeTypeOf("string");

    for (let index = 0; index < 20; index += 1) {
      await service.startTurn(thread.id, { text: `turn ${String(index)}` });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    }
    // Forty messages later, the card is nowhere near the page a read answers with.
    expect(service.thread(thread.id).messages.some((message) => message.id === cardId)).toBe(false);
    expect(service.thread(thread.id).thread.jobActivity).toEqual({ queued: 0, starting: 0, running: 1 });

    const invalidations: unknown[] = [];
    const summaries: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "message.changed") invalidations.push(event.payload);
      if (event.type === "thread.changed" || event.type === "threads.changed") summaries.push(event.payload);
    });
    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      wakeState: "delivered",
    });
    await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      text: "Completed normally.",
    });

    expect(invalidations).toEqual([
      { messageId: cardId, updatedAt: expect.any(String) },
    ]);
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(summary).toMatchObject({ thread: {
        id: thread.id,
        jobActivity: {
          queued: 0, starting: 0, running: 0,
          latestTerminal: { state: "succeeded", replyPreview: "Completed normally." },
        },
      } });
    }
    unsubscribe();
    await service.stop();
  });

  it("steers a process-job wake into the exact active web turn and durably suppresses replay", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const liveInputs: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onLiveInput(conversationId, body) {
          liveInputs.push({ conversationId, body });
          return { status: "applied", runId: "active-run" };
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    const requestedBeforeSteer = service.store.getThread(thread.id)?.runState.attribution?.requested;
    await waitFor(() => stream !== undefined);
    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
    });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };

    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: false,
      delivery: { delivered: true, disposition: "steered" },
    });
    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: true,
      delivery: { delivered: true, disposition: "steered" },
    });
    expect(liveInputs).toEqual([{
      conversationId: `web:${thread.id}`,
      body: expect.objectContaining({
        id: terminal.wake.deliveryKey,
        deliveryKey: terminal.wake.deliveryKey,
        text: "Inspect the completed worker result",
      }),
    }]);
    expect((liveInputs[0]?.body as { ownerText?: string })?.ownerText).toBeUndefined();
    expect(service.thread(thread.id).messages.filter((message) => message.role === "user"))
      .toHaveLength(1);

    const ordinary = service.submitLiveInput(thread.id, "Also check the real user request");
    await waitFor(() => service.thread(thread.id).messages.some(
      (message) => message.id === ordinary.message.id && message.liveInputStatus === "applied",
    ));
    const ordinaryInputId = liveInputs[1]?.body.id;
    expect(typeof ordinaryInputId).toBe("string");
    const liveInputEvent = (type: "tool_call_started" | "tool_call_completed", inputId: string) => ({
      kind: "event",
      event: {
        type,
        id: `live-input:${inputId}`,
        name: "↪️ Steered: wake",
        ...(type === "tool_call_completed" ? { content: "Applied to current run" } : {}),
        metadata: { liveInput: true, synthetic: true, inputId },
      },
    });
    stream?.enqueue(encoder.encode([
      JSON.stringify(liveInputEvent("tool_call_started", terminal.wake.deliveryKey)),
      JSON.stringify(liveInputEvent("tool_call_completed", terminal.wake.deliveryKey)),
      JSON.stringify(liveInputEvent("tool_call_started", ordinaryInputId as string)),
      JSON.stringify(liveInputEvent("tool_call_completed", ordinaryInputId as string)),
      "",
    ].join("\n")));

    stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Initial done" })}\n`));
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.store.getThread(thread.id)?.runState.attribution?.requested).toEqual(requestedBeforeSteer);
    const assistant = service.thread(thread.id).messages.find((message) => message.turnId !== undefined
      && message.role === "assistant");
    expect(assistant?.parts).toContainEqual({
      type: "process-job-wake",
      jobId: terminal.jobId,
      deliveryKey: terminal.wake.deliveryKey,
      disposition: "steered",
    });
    expect(assistant?.parts.some((part) => part.type === "tool-call"
      && part.toolCallId === `live-input:${terminal.wake.deliveryKey}`)).toBe(false);
    expect(assistant?.parts).toContainEqual(expect.objectContaining({
      type: "steer",
      inputId: ordinaryInputId as string,
      messageId: ordinary.message.id,
      text: "Also check the real user request",
    }));
    expect(assistant?.parts.some((part) => part.type === "tool-call"
      && part.toolCallId === `live-input:${ordinaryInputId as string}`)).toBe(false);
    expect(service.thread(thread.id).messages.find((message) => message.id === ordinary.message.id))
      .toMatchObject({ role: "user", liveInputStatus: "applied" });
    await service.stop();
  });

  it.each(["TimeoutError", "Error", "uncertain"])("suppresses replay but releases ordinary response pushes after steering %s", async (errorName) => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    let now = new Date("2026-09-07T10:00:00.000Z");
    const service = await createService({
      clock: () => now,
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onTurn(body) { turnBodies.push(body); },
        async onLiveInput() {
          if (errorName === "uncertain") return { status: "uncertain", reason: "delivery_uncertain" };
          throw new DOMException("Steering receipt was lost after delivery", errorName);
        },
      }),
    });
    service.store.registerWebPushSubscription({
      endpoint: "https://push.example.test/process-job",
      p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url"),
      auth: Buffer.alloc(16, 7).toString("base64url"),
      siteOrigin: "https://console.example.test", keyFingerprint: "test",
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    await waitFor(() => stream !== undefined);
    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
    });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };

    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: false,
      delivery: {
        delivered: false,
        ambiguous: true,
        code: "process_job_wake_ambiguous",
        retryable: false,
      },
    });
    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: true,
      delivery: {
        delivered: false,
        ambiguous: true,
        code: "process_job_wake_ambiguous",
        retryable: false,
      },
    });
    expect(turnBodies).toHaveLength(1);
    expect(service.thread(thread.id).messages.filter((message) => message.role === "user"))
      .toHaveLength(1);

    stream?.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "The ordinary answer remains useful." })}\n`));
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.thread(thread.id).messages.some((message) => message.parts.some(
      (part) => part.type === "text" && part.text === "The ordinary answer remains useful.",
    ))).toBe(true);
    now = new Date(now.getTime() + 10_000);
    expect(service.store.claimDueWebPushDeliveries(10)).toHaveLength(1);
    expect(service.store.reserveProcessJobWake({
      sourceId: input.sourceId, threadId: thread.id, jobId: terminal.jobId, deliveryKey: input.deliveryKey,
    })).toEqual({ kind: "uncertain" });
    await service.stop();
  });

  it("runs one visible assistant-only fallback turn when no web turn is active", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one", { model: "provider/fallback", effort: "high" });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
    });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };

    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: false,
      delivery: { delivered: true, disposition: "follow_up" },
    });
    expect(stream).toBeDefined();
    expect(service.store.getThread(thread.id)?.runState.status).toBe("running");
    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: true,
      delivery: { delivered: true, disposition: "follow_up" },
    });
    expect(turnBodies).toHaveLength(1);

    stream?.enqueue(encoder.encode([
      JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "provider/fallback", effort: "high", effectiveEffort: "high" } } }),
      JSON.stringify({ kind: "event", event: { type: "provider_status", kind: "failover_started", from: "provider/fallback", to: "provider/default", attemptIndex: 1, reason: "overloaded" } }),
      JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "provider/default", effort: "medium", effectiveEffort: "low" } } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "t1", name: "Read", arguments: { path: "result.txt" } } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "t1", name: "Read", result: "ok" } }),
      JSON.stringify({ kind: "finish", finalText: "Worker result processed", metadata: { runtime: { model: "provider/default", effort: "medium", effectiveEffort: "low" } } }),
      "",
    ].join("\n")));
    stream?.close();
    await waitFor(() => service.thread(thread.id).messages.some(
      (message) => message.attribution?.disposition === "fallback",
    ));
    expect(turnBodies).toEqual([expect.objectContaining({
      text: "Inspect the completed worker result",
      processJobWakeDeliveryKey: terminal.wake.deliveryKey,
      metadata: {
        web: expect.objectContaining({ model: "provider/fallback", effort: "high" }),
        tui: { model: "provider/fallback", effort: "high" },
      },
    })]);
    const messages = service.thread(thread.id).messages;
    expect(messages.some((message) => message.role === "user")).toBe(false);
    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", parts: [expect.objectContaining({ type: "process-job" })] }),
      expect.objectContaining({ role: "assistant", parts: expect.arrayContaining([
        expect.objectContaining({ type: "tool-call", toolCallId: "t1" }),
        expect.objectContaining({ type: "text", text: "Worker result processed" }),
      ]) }),
    ]));
    const followUp = messages.find((message) => message.parts.some(
      (part) => part.type === "text" && part.text === "Worker result processed",
    ));
    expect(followUp?.parts[0]).toEqual({
      type: "process-job-wake",
      jobId: terminal.jobId,
      deliveryKey: terminal.wake.deliveryKey,
      disposition: "follow_up",
    });
    expect(messages.find((message) => message.attribution?.disposition === "fallback")?.attribution).toMatchObject({
      requested: { model: "provider/fallback", effort: "high" },
      attempted: { model: "provider/default", effort: "medium", effectiveEffort: "low" },
      executed: { model: "provider/default", effort: "medium", effectiveEffort: "low" },
      disposition: "fallback",
      transitions: [{ from: "provider/fallback", to: "provider/default", reason: "overloaded" }],
    });
    expect(events.filter((event) => event.type === "turn.changed").length).toBeGreaterThanOrEqual(3);
    expect(events.some((event) => event.type === "message.delta"
      && (event.payload as WebMessageDelta).attribution?.disposition === "fallback")).toBe(true);
    unsubscribe();
    await service.stop();
  });

  it("keeps a confirmed process-job delivery while exposing its later provider failure", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const logError = vi.fn();
    const service = await createService({
      logger: { error: logError },
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };

    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      delivery: { delivered: true, disposition: "follow_up" },
    });
    stream?.error(new Error("provider stream failed"));
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");
    expect(service.store.getThread(thread.id)?.runState).toMatchObject({
      status: "failed",
      error: { message: "provider stream failed" },
    });
    await expect(service.deliverNotification(input)).resolves.toMatchObject({
      duplicate: true,
      delivery: { delivered: true, disposition: "follow_up" },
    });
    expect(turnBodies).toHaveLength(1);
    expect(logError).not.toHaveBeenCalled();
    await service.stop();
  });

  it("contains a detached terminal-persistence rejection after process-job admission", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const logError = vi.fn(() => { throw new Error("logger unavailable"); });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const service = await createService({
      logger: { error: logError },
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };

    try {
      await expect(service.deliverNotification(input)).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      const internals = service as unknown as {
        readonly activeTurns: Map<string, { readonly turnId: string; readonly completion: Promise<void> }>;
      };
      const turnId = internals.activeTurns.get(thread.id)?.turnId;
      expect(turnId).toBeTypeOf("string");
      vi.spyOn(service.store, "failTurn").mockImplementationOnce(() => {
        throw new Error("terminal persistence unavailable");
      });

      stream?.error(new Error("provider stream failed"));
      stream = undefined;
      await waitFor(() => internals.activeTurns.size === 0 && logError.mock.calls.length === 1);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
      expect(logError).toHaveBeenCalledWith(
        "Web process-job follow-up turn settlement failed after admission.",
        { threadId: thread.id, turnId, errorCode: "unknown" },
      );
      expect(unhandled).toEqual([]);
      expect(service.store.turnStatus(turnId!)).toBe("running");
      await expect(service.deliverNotification(input)).resolves.toMatchObject({
        duplicate: true,
        delivery: { delivered: true, disposition: "follow_up" },
      });
      expect(turnBodies).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      stream?.error(new Error("test cleanup"));
      await service.stop();
    }
  });

  it("releases a waiting process-job wake when the prior admitted turn rejects before dispatch", async () => {
    const encoder = new TextEncoder();
    let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let secondStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const logError = vi.fn();
    const service = await createService({
      logger: { error: logError },
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => turnBodies.length === 1
          ? new ReadableStream<Uint8Array>({ start(controller) { firstStream = controller; } })
          : new ReadableStream<Uint8Array>({ start(controller) { secondStream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const firstJob = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const secondJob = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    const firstInput = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: firstJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: firstJob,
      wakePrompt: "Handle the first job.",
    };
    const secondInput = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: secondJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: secondJob,
      wakePrompt: "Handle the second job.",
    };

    try {
      await expect(service.deliverNotification(firstInput)).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      const internals = service as unknown as {
        readonly activeTurns: Map<string, { readonly turnId: string; readonly completion: Promise<void> }>;
      };
      const firstTurnId = internals.activeTurns.get(thread.id)?.turnId;
      expect(firstTurnId).toBeTypeOf("string");
      const secondDelivery = service.deliverNotification(secondInput);
      await waitFor(() => {
        const raw = new DatabaseSync(service.store.paths.database, { readOnly: true });
        const claim = raw.prepare(`
          SELECT state, turn_id AS turnId FROM process_job_wake_deliveries
          WHERE source_id = ? AND job_id = ?
        `).get("agent-one", secondJob.jobId) as unknown as { state: string; turnId: string | null } | undefined;
        raw.close();
        return claim?.state === "accepted" && claim.turnId === null;
      });
      expect(turnBodies).toHaveLength(1);
      vi.spyOn(service.store, "failTurn").mockImplementationOnce(() => {
        throw new Error("terminal persistence unavailable");
      });

      firstStream?.error(new Error("provider stream failed"));
      firstStream = undefined;
      await expect(secondDelivery).resolves.toMatchObject({
        delivery: {
          delivered: false,
          code: "process_job_wake_failed",
          retryable: false,
        },
      });
      await waitFor(() => logError.mock.calls.length === 1);
      expect(logError).toHaveBeenCalledWith(
        "Web process-job follow-up turn settlement failed after admission.",
        { threadId: thread.id, turnId: firstTurnId, errorCode: "unknown" },
      );
      expect(turnBodies).toHaveLength(1);

      await expect(service.deliverNotification(firstInput)).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      expect(turnBodies).toHaveLength(1);

      service.store.failTurn(firstTurnId!, { message: "Recovered terminal persistence failure." });
      expect(service.store.turnStatus(firstTurnId!)).toBe("failed");
      const retriedSecondDelivery = service.deliverNotification(secondInput);
      await waitFor(() => secondStream !== undefined);
      await expect(retriedSecondDelivery).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      expect(turnBodies.map((body) => body.processJobWakeDeliveryKey)).toEqual([
        firstJob.wake.deliveryKey,
        secondJob.wake.deliveryKey,
      ]);
      expect(turnBodies.every((body) => (body.metadata as { web?: { ownerText?: string } })?.web?.ownerText === undefined)).toBe(true);
      secondStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Second job handled" })}\n`));
      secondStream?.close();
      secondStream = undefined;
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(turnBodies).toHaveLength(2);
    } finally {
      firstStream?.error(new Error("test cleanup"));
      secondStream?.error(new Error("test cleanup"));
      await service.stop();
    }
  });

  it("keeps a waiting process-job wake ambiguous when its pre-dispatch cleanup fails", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const firstJob = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const secondJob = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    const firstInput = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: firstJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: firstJob,
      wakePrompt: "Handle the first job.",
    };
    const secondInput = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: secondJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: secondJob,
      wakePrompt: "Handle the second job.",
    };

    try {
      await expect(service.deliverNotification(firstInput)).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      const secondDelivery = service.deliverNotification(secondInput);
      await waitFor(() => {
        const raw = new DatabaseSync(service.store.paths.database, { readOnly: true });
        const claim = raw.prepare(`
          SELECT state FROM process_job_wake_deliveries
          WHERE source_id = ? AND job_id = ?
        `).get("agent-one", secondJob.jobId) as unknown as { state: string } | undefined;
        raw.close();
        return claim?.state === "accepted";
      });
      vi.spyOn(service.store, "failTurn").mockImplementationOnce(() => {
        throw new Error("terminal persistence unavailable");
      });
      vi.spyOn(service.store, "abandonProcessJobWake").mockImplementationOnce(() => {
        throw new Error("reservation cleanup unavailable");
      });

      stream?.error(new Error("provider stream failed"));
      stream = undefined;
      await expect(secondDelivery).resolves.toMatchObject({
        delivery: {
          delivered: false,
          code: "process_job_wake_ambiguous",
          retryable: false,
          ambiguous: true,
        },
      });
      expect(turnBodies).toHaveLength(1);
      expect(service.store.reserveProcessJobWake({
        sourceId: "agent-one",
        threadId: thread.id,
        jobId: secondJob.jobId,
        deliveryKey: secondJob.wake.deliveryKey,
      })).toEqual({ kind: "uncertain" });
      await expect(service.deliverNotification(firstInput)).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "follow_up" },
      });
      expect(turnBodies).toHaveLength(1);
    } finally {
      stream?.error(new Error("test cleanup"));
      await service.stop();
    }
  });

  it("keeps an admission-to-receipt store failure uncertain without replay", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };
    vi.spyOn(service.store, "completeProcessJobWake").mockImplementationOnce(() => {
      throw new Error("claim completion unavailable");
    });

    try {
      await expect(service.deliverNotification(input)).rejects.toThrow("claim completion unavailable");
      await expect(service.deliverNotification(input)).resolves.toMatchObject({
        duplicate: true,
        delivery: {
          delivered: false,
          code: "process_job_wake_ambiguous",
          retryable: false,
          ambiguous: true,
        },
      });
      expect(turnBodies).toHaveLength(1);
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done once" })}\n`));
      stream?.close();
      stream = undefined;
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(turnBodies).toHaveLength(1);
    } finally {
      stream?.error(new Error("test cleanup"));
      await service.stop();
    }
  });

  /**
   * The agent binds the wake's host-owned chain depth and background starts to
   * the exact turn request it accepts. Receipting before that acceptance ends
   * the wake route on the agent side and leaves the follow-up unable to start
   * the next job, so the receipt must wait for admission -- and only admission.
   */
  it("holds the process-job wake receipt until the operator admits the follow-up turn", async () => {
    let admit!: (body: ReadableStream<Uint8Array>) => void;
    const admission = new Promise<ReadableStream<Uint8Array>>((resolve) => { admit = resolve; });
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => admission,
      }),
    });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    const thread = service.createThread("agent-one");
    const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };
    const claim = (): { state: string; disposition: string | null; turnId: string | null } | undefined => {
      const raw = new DatabaseSync(service.store.paths.database, { readOnly: true });
      const row = raw.prepare(`
        SELECT state, disposition, turn_id AS turnId FROM process_job_wake_deliveries
        WHERE source_id = ? AND job_id = ?
      `).get("agent-one", terminal.jobId) as unknown as {
        state: string;
        disposition: string | null;
        turnId: string | null;
      } | undefined;
      raw.close();
      return row;
    };

    try {
      const pending = Symbol("pending");
      const delivery = service.deliverNotification(input);
      await waitFor(() => turnBodies.length === 1);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));

      // The console already has the running assistant turn...
      expect(service.store.getThread(thread.id)?.runState.status).toBe("running");
      expect(events.some((event) => event.type === "turn.changed" && event.threadId === thread.id)).toBe(true);
      // ...while the receipt is still withheld and the claim is unsettled.
      expect(await Promise.race([delivery, Promise.resolve(pending)])).toBe(pending);
      expect(claim()).toMatchObject({ state: "accepted", disposition: null, turnId: expect.any(String) });

      admit(new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }));
      await expect(delivery).resolves.toMatchObject({
        duplicate: false,
        delivery: { delivered: true, disposition: "follow_up" },
      });
      // Admission, not completion: the model turn is still running.
      expect(service.store.getThread(thread.id)?.runState.status).toBe("running");
      expect(claim()).toMatchObject({ state: "completed", disposition: "follow_up" });
      expect(turnBodies).toHaveLength(1);
    } finally {
      unsubscribe();
      // Unblock the operator response even when an assertion above failed, so a
      // regression reports its assertion rather than hanging `stop()`.
      admit(new ReadableStream<Uint8Array>({ start(controller) { stream ??= controller; } }));
      stream?.error(new Error("test cleanup"));
      await service.stop();
    }
  });

  it("keeps a process-job wake ambiguous when its follow-up turn never reaches the operator", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => Promise.reject(new Error("operator unavailable")),
      }),
    });
    const thread = service.createThread("agent-one");
    const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = {
      sourceId: "agent-one",
      triggerKind: "job" as const,
      deliveryKey: terminal.wake.deliveryKey,
      threadId: thread.id,
      processJob: terminal,
      wakePrompt: "Inspect the completed worker result",
    };
    const ambiguous = {
      delivered: false,
      code: "process_job_wake_ambiguous",
      retryable: false,
      ambiguous: true,
    };

    try {
      await expect(service.deliverNotification(input)).resolves.toMatchObject({ delivery: ambiguous });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");
      // The request may still have reached the agent, so the claim stays
      // accepted: no abandon, and every retry fails closed on that claim.
      const raw = new DatabaseSync(service.store.paths.database, { readOnly: true });
      const row = raw.prepare(`
        SELECT state, disposition FROM process_job_wake_deliveries
        WHERE source_id = ? AND job_id = ?
      `).get("agent-one", terminal.jobId) as unknown as { state: string; disposition: string | null };
      raw.close();
      expect(row).toMatchObject({ state: "accepted", disposition: null });

      await expect(service.deliverNotification(input)).resolves.toMatchObject({
        duplicate: true,
        delivery: ambiguous,
      });
      expect(turnBodies).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });

  it("serializes process-job follow-ups through one host-wake lane", async () => {
    const encoder = new TextEncoder();
    let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let secondStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        onTurn(body) { turnBodies.push(body); },
        turns: () => {
          if (turnBodies.length === 1) {
            return new ReadableStream<Uint8Array>({ start(controller) { firstStream = controller; } });
          }
          if (turnBodies.length === 2) {
            return new ReadableStream<Uint8Array>({ start(controller) { secondStream = controller; } });
          }
          return `${JSON.stringify({ kind: "finish", finalText: "Job handled" })}\n`;
        },
      }),
    });
    const thread = service.createThread("agent-one");
    const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const secondJob = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    const jobDelivery = service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: job.wake.deliveryKey,
      threadId: thread.id,
      processJob: job,
      wakePrompt: "Handle the job.",
    });
    await waitFor(() => firstStream !== undefined);
    await expect(jobDelivery).resolves.toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    expect(service.store.getThread(thread.id)?.runState.status).toBe("running");
    const secondJobDelivery = service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: secondJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: secondJob,
      wakePrompt: "Handle the second job.",
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(turnBodies).toHaveLength(1);
    service.patchThread(thread.id, { model: "provider/fallback", effort: "high" });

    firstStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Job handled" })}\n`));
    firstStream?.close();
    await waitFor(() => secondStream !== undefined);
    await expect(secondJobDelivery).resolves.toMatchObject({
      delivery: { delivered: true, disposition: "follow_up" },
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(turnBodies).toHaveLength(2);
    secondStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Second job handled" })}\n`));
    secondStream?.close();
    expect(turnBodies.map((body) => body.processJobWakeDeliveryKey)).toEqual([
      job.wake.deliveryKey,
      secondJob.wake.deliveryKey,
    ]);
    expect(turnBodies[1]).toMatchObject({
      metadata: {
        web: expect.objectContaining({ model: "provider/fallback", effort: "high" }),
        tui: { model: "provider/fallback", effort: "high" },
      },
    });
    expect(service.store.getThread(thread.id)?.runState.attribution).toMatchObject({
      requested: { model: "provider/fallback", effort: "high" },
    });
    await service.stop();
  });

  it("does not overlap process-job steering calls on one active thread", async () => {
    const encoder = new TextEncoder();
    let activeStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let settleFirst: ((value: Record<string, unknown>) => void) | undefined;
    const firstSettlement = new Promise<Record<string, unknown>>((resolvePromise) => {
      settleFirst = resolvePromise;
    });
    const liveInputs: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { activeStream = controller; } }),
        onLiveInput(_conversationId, body) {
          liveInputs.push(body);
          return liveInputs.length === 1
            ? firstSettlement
            : { status: "applied", runId: "active-run" };
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Keep working" });
    await waitFor(() => activeStream !== undefined);
    const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const secondJob = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    const jobDelivery = service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: job.wake.deliveryKey,
      threadId: thread.id,
      processJob: job,
      wakePrompt: "Handle the job.",
    });
    const secondJobDelivery = service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: secondJob.wake.deliveryKey,
      threadId: thread.id,
      processJob: secondJob,
      wakePrompt: "Handle the second job.",
    });
    await waitFor(() => liveInputs.length > 0);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(liveInputs).toHaveLength(1);

    settleFirst?.({ status: "applied", runId: "active-run" });
    await expect(jobDelivery).resolves.toMatchObject({ delivery: { delivered: true, disposition: "steered" } });
    await expect(secondJobDelivery).resolves.toMatchObject({ delivery: { delivered: true, disposition: "steered" } });
    expect(liveInputs.map((body) => body.deliveryKey)).toEqual([
      job.wake.deliveryKey,
      secondJob.wake.deliveryKey,
    ]);

    activeStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    activeStream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    await service.stop();
  });

  it("uses owner GET only for activity, coalesces revisions and refuses wrong-bucket enrichment", async () => {
    let job: ReturnType<typeof fakeProcessJob> | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const requests: string[] = [];
    const fetch = operatorFetch({ supportsJobs: true, jobForRequest: () => job });
    const service = await createService({
      discoverImpl: async () => [fakeDiscoveredAgent({ processJobsBearer: "owner-token" })],
      fetchImpl: async (url, init) => {
        if (String(url).includes("/v1/jobs/")) {
          requests.push(String(url));
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-token");
          await gate;
        }
        return fetch(url, init);
      },
    });
    const thread = service.createThread("agent-one");
    const child = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }), kind: "internal", instanceId: "helper", tool: "Agent", childStillBusy: true } as const;
    const base = (revision: number) => ({ ...child, subagentProgress: { profile: "helper", revision, toolCalls: 0, failedCalls: 0, recent: [] } });
    const send = async (revision: number) => service.deliverNotification({ sourceId: "agent-one", triggerKind: "job",
      threadId: thread.id, deliveryKey: child.wake.deliveryKey, processJob: base(revision) });
    const rich = (revision: number, text: string) => ({ ...child, subagentProgress: { ...base(revision).subagentProgress,
      thoughts: [{ id: "one", revision, afterTools: 0, text, status: "running" as const }] } });
    const message = () => JSON.stringify(service.store.getThreadDetail(thread.id)?.messages);
    try {
      await send(1); await send(2); await send(3);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("?subagentActivity=1");
      job = rich(3, "visible thought"); release();
      await waitFor(() => requests.length === 2 && message().includes("visible thought"));
      job = { ...rich(4, "wrong bucket"), origin: { ...child.origin, bucket: "other" } };
      await send(4);
      await waitFor(() => requests.length === 3);
      job = base(5); // old host returns a valid base job, even at the opt-in URL
      await send(5);
      await waitFor(() => requests.length === 4);
      expect(message()).not.toContain("wrong bucket");
      expect(message()).toContain("visible thought");
    } finally { release(); await service.stop(); }
  });

  it("proxies only one retained job bound to the exact source and thread", async () => {
    const requests: Array<{ jobId: string; authorization: string | null }> = [];
    let jobs: readonly ReturnType<typeof fakeProcessJob>[] = [];
    let jobOverride: ReturnType<typeof fakeProcessJob> | undefined;
    const second = fakeDiscoveredAgent();
    const service = await createService({
      discoverImpl: async () => [
        fakeDiscoveredAgent({ processJobsBearer: "owner-token" }),
        {
          ...second,
          source: { ...second.source, sourceId: "agent-two", label: "Agent Two" },
          baseUrl: "http://127.0.0.1:45124/gui",
          processJobsBearer: "other-owner-token",
        },
      ],
      fetchImpl: operatorFetch({
        supportsJobs: true,
        get jobs() { return jobs; },
        jobForRequest: (jobId) => jobOverride ?? jobs.find((candidate) => candidate.jobId === jobId),
        onJobRequest: (jobId, authorization) => requests.push({ jobId, authorization }),
      }),
    });
    const thread = service.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${thread.id}` });
    jobs = [running];
    await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: running.wake.deliveryKey,
      threadId: thread.id,
      processJob: running,
    });

    await expect(service.threadJob(thread.id, running.jobId)).resolves.toEqual(running);
    expect(requests).toEqual([{ jobId: running.jobId, authorization: "Bearer owner-token" }]);

    const sameSourceOtherThread = service.createThread("agent-one");
    await expect(service.threadJob(sameSourceOtherThread.id, running.jobId))
      .rejects.toMatchObject({ code: "process_job_not_found", status: 404 });
    const otherSourceThread = service.createThread("agent-two");
    await expect(service.threadJob(otherSourceThread.id, running.jobId))
      .rejects.toMatchObject({ code: "process_job_not_found", status: 404 });
    expect(requests).toHaveLength(1);

    jobs = [fakeProcessJob({ conversationId: `web:${sameSourceOtherThread.id}` })];
    await expect(service.threadJob(thread.id, running.jobId))
      .rejects.toMatchObject({ code: "process_job_not_found", status: 404 });
    expect(requests).toHaveLength(2);

    jobOverride = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      jobId: "33333333-3333-4333-8333-333333333333",
    });
    await expect(service.threadJob(thread.id, running.jobId))
      .rejects.toMatchObject({ code: "process_job_not_found", status: 404 });
    expect(requests).toHaveLength(3);
    await service.stop();
  });

  describe("pending AskUser in conversation summaries", () => {
    async function startQuestion(expiresAt: string | null = null, holdDiscovery = false) {
      const snapshot = {
        interactionId: "fictional-map-ask",
        message: "Review the fictional trail map.",
        questions: [{ id: "rollout", header: "Preview", question: "Review the preview?", options: [], multiSelect: false }],
        answers: [], activeQuestionIndex: 0, status: "pending",
        createdAt: "2000-01-01T00:00:00Z", expiresAt,
      };
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      const send = (frame: object) => stream.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
      const operator = operatorFetch({ supportsAskUser: true, pendingAsk: snapshot,
        turns: () => new ReadableStream<Uint8Array>({ start(controller) {
          stream = controller;
          send({ kind: "event", event: { type: "tool_call_started", id: "map-tool", name: "AskUser" } });
        } }),
      });
      let releaseDiscovery!: () => void;
      const discoveryGate = new Promise<void>((resolve) => { releaseDiscovery = resolve; });
      let noteDiscovery!: () => void;
      const discovered = new Promise<void>((resolve) => { noteDiscovery = resolve; });
      const service = await createService({ fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/ask") && init?.method !== "POST") {
          noteDiscovery();
          if (holdDiscovery) await discoveryGate;
        }
        return operator(input, init);
      }) as typeof fetch });
      const events: WebEvent[] = [];
      const thread = service.createThread("agent-one");
      service.subscribe((event) => { if (event.threadId === thread.id) events.push(event); });
      await service.startTurn(thread.id, { text: "Review a map" });
      await discovered;
      const marked = (event: WebEvent) => (event.payload as { thread?: { awaitingInput?: true } } | undefined)?.thread?.awaitingInput === true;
      return { service, thread, events, snapshot, send, releaseDiscovery, marked,
        finish: () => { send({ kind: "finish", finalText: "The map is ready." }); stream.close(); },
        waiting: () => service.thread(thread.id).thread.awaitingInput,
      };
    }

    it("projects the pending flag to list, detail and events without storing it, then clears on submit", async () => {
      const { service, thread, events, snapshot, finish, waiting, marked } = await startQuestion();
      try {
        await waitFor(() => waiting() === true);
        expect(service.threadsPage({ sourceId: thread.sourceId, archived: false }).threads.find((row) => row.id === thread.id)?.awaitingInput).toBe(true);
        expect(service.activeThreads()).toMatchObject({ runningCounts: { [thread.sourceId]: 1 }, threads: [{ id: thread.id, awaitingInput: true }] });
        expect(await service.bootstrap()).toMatchObject({ activeThreads: { threads: [{ id: thread.id, awaitingInput: true }] } });
        expect(service.store.getThread(thread.id)).not.toHaveProperty("awaitingInput");
        expect(events.filter(marked).map((event) => event.type)).toEqual(["thread.changed", "threads.changed"]);
        expect(JSON.stringify(events.filter(marked))).not.toContain(snapshot.message);
        await expect(service.submitAsk(thread.id, snapshot.interactionId, [])).resolves.toMatchObject({ accepted: true });
        expect(service.thread(thread.id).thread.runState.status).toBe("running");
        expect(waiting()).toBeUndefined();
        expect(events.filter((event) => event.type === "threads.changed").at(-1)).not.toMatchObject({ payload: { thread: { awaitingInput: true } } });
      } finally { finish(); await service.stop(); }
    });

    it.each(["tool completion", "tool failure", "turn settlement", "cancellation"] as const)("clears on %s", async (ending) => {
      const { service, thread, events, marked, send, finish, waiting } = await startQuestion();
      let finished = false;
      try {
        await waitFor(() => waiting() === true);
        if (ending === "turn settlement") {
          finish(); finished = true;
        } else if (ending === "cancellation") {
          await service.cancelTurn(thread.id);
        } else {
          send({ kind: "event", event: { type: "tool_call_completed", id: "unrelated-tool" } });
          send({ kind: "event", event: { type: "tool_call_completed", id: "map-tool", isError: ending === "tool failure" } });
        }
        await waitFor(() => waiting() === undefined);
        const last = events.filter((event) => event.type === "threads.changed").at(-1)!;
        expect(marked(last)).toBe(false);
        expect(service.activeThreads().threads.some((row) => row.awaitingInput)).toBe(false);
      } finally { if (!finished) finish(); await service.stop(); }
    });

    it("clears when the snapshot reaches its deadline, without a new stream frame", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      try {
        const { service, events, marked, finish, waiting } = await startQuestion(expiresAt);
        try {
          await vi.waitFor(() => expect(waiting()).toBe(true));
          await vi.advanceTimersByTimeAsync(Date.parse(expiresAt) - Date.now());
          expect(waiting()).toBeUndefined();
          expect(marked(events.filter((event) => event.type === "threads.changed").at(-1)!)).toBe(false);
        } finally { finish(); await service.stop(); }
      } finally { vi.useRealTimers(); }
    });

    it.each(["expired", "submitted during discovery", "tool completed during discovery"] as const)("never publishes a stale flag when %s", async (scenario) => {
      const { service, thread, events, marked, snapshot, send, releaseDiscovery, finish, waiting } = await startQuestion(
        scenario === "expired" ? "2000-01-01T00:01:00Z" : null, true,
      );
      const push = vi.spyOn(service.store, "enqueueWebPushEvent");
      try {
        if (scenario === "submitted during discovery") await service.submitAsk(thread.id, snapshot.interactionId, []);
        if (scenario === "tool completed during discovery") {
          send({ kind: "event", event: { type: "tool_call_completed", id: "map-tool" } });
          await waitFor(() => service.thread(thread.id).thread.runState.activity?.phase === "working");
        }
        releaseDiscovery();
        // A subsequent frame gives the held discovery a chance to resolve and
        // the stream to continue without first closing the answer window.
        send({ kind: "event", event: { type: "assistant_thought", text: "Checking the map." } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(waiting()).toBeUndefined();
        expect(events.some(marked)).toBe(false);
        expect(push).not.toHaveBeenCalled();
      } finally { releaseDiscovery(); finish(); await service.stop(); }
    });
  });

  it("announces suppressible terminal and AskUser push events without exposing Ask options", async () => {
    const pendingAsk = {
      interactionId: "ask-1",
      message: "private framing",
      questions: [{
        id: "q1",
        header: "Venue",
        question: "Use the conference room?",
        options: [{ id: "yes", label: "Yes" }],
        multiSelect: false,
      }, {
        id: "q2",
        header: "Deploy",
        question: "Ship the release?",
        options: [
          { id: "yes", label: "Yes", description: "Ship now." },
          { id: "no", label: "No", description: "Wait." },
        ],
        multiSelect: false,
      }],
      answers: [{ questionId: "q1", selectedOptionIds: ["yes"] }],
      activeQuestionIndex: 1,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const send = vi.fn(async () => ({ statusCode: 201, headers: {} }));
    const service = await createService({
      pushDnsResolver: async () => [{ address: "203.0.114.10", family: 4 }],
      pushSendImpl: send,
      pushDispatchIntervalMs: 10,
      fetchImpl: operatorFetch({
        supportsAskUser: true,
        pendingAsk,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
              kind: "event",
              event: { type: "tool_call_started", id: "ask-tool", name: "mcp__mono-agent-interaction__AskUser" },
            })}\n`));
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Finished" })}\n`));
              controller.close();
            }, 350);
          },
        }),
      }),
    });
    const publicKey = (await service.bootstrap()).push.applicationServerKey;
    const key = Buffer.alloc(65);
    key[0] = 4;
    const subscription = await service.registerWebPushSubscription({
      endpoint: "https://push.example.test/send/opaque",
      p256dh: key.toString("base64url"),
      auth: Buffer.alloc(16, 5).toString("base64url"),
      siteOrigin: "https://console.example.test",
    });
    expect(publicKey).toHaveLength(87);
    const pendingEvents: Array<{ eventId: string; threadId: string; ackToken: string }> = [];
    service.subscribe((event) => {
      if (event.type === "push.pending") {
        pendingEvents.push(event.payload as { eventId: string; threadId: string; ackToken: string });
      }
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "ask" });
    await waitFor(() => pendingEvents.length >= 1);
    const askEvent = service.store.webPushEventByLogicalKey("ask:ask-1");
    expect(askEvent).toMatchObject({
      kind: "input.required",
      title: `❓ ${service.store.getThread(thread.id)?.title}`,
      body: "Needs your answer: Ship the release? (2 of 2)",
    });
    expect(JSON.stringify(askEvent)).not.toContain("private framing");
    expect(JSON.stringify(askEvent)).not.toContain("conference room");
    expect(JSON.stringify(askEvent)).not.toContain("Ship now");
    // A forged token is intentionally a no-op; the direct store call proves
    // the delivery remained suppressible.
    service.acknowledgeWebPushEvent(pendingEvents[0]!.eventId, subscription.id, "x".repeat(32));
    expect(service.store.acknowledgeWebPushEvent(pendingEvents[0]!.eventId, subscription.id)).toBe(true);
    await service.submitAsk(thread.id, "ask-1", [{ questionId: "q2", selectedOptionIds: ["yes"] }]);
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    await waitFor(() => pendingEvents.length >= 2);
    const terminal = pendingEvents.at(-1)!;
    service.acknowledgeWebPushEvent(terminal.eventId, subscription.id, terminal.ackToken);
    expect(service.store.acknowledgeWebPushEvent(terminal.eventId, subscription.id)).toBe(false);
    await service.stop();
    expect(send).not.toHaveBeenCalled();
  });

  it("skips expired pending AskUser snapshots instead of failing the read", async () => {
    const instant = new Date("2026-08-13T08:00:00.000Z");
    const pendingAsk = {
      interactionId: "ask-expired",
      message: "private framing",
      questions: [{
        id: "q1",
        header: "Review",
        question: "Approve the change?",
        options: [],
        multiSelect: false,
      }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: "2026-08-13T07:00:00.000Z",
      expiresAt: "2026-08-13T07:59:59.000Z",
    };
    const service = await createService({
      clock: () => instant,
      fetchImpl: operatorFetch({ supportsAskUser: true, pendingAsk }),
      pushDnsResolver: async () => [{ address: "203.0.114.10", family: 4 }],
    });
    const key = Buffer.alloc(65);
    key[0] = 4;
    await service.registerWebPushSubscription({
      endpoint: "https://push.example.test/send/expired-ask",
      p256dh: key.toString("base64url"),
      auth: Buffer.alloc(16, 4).toString("base64url"),
      siteOrigin: "https://console.example.test",
    });
    const thread = service.createThread("agent-one");

    await expect(service.pendingAsk(thread.id)).resolves.toMatchObject({ interactionId: "ask-expired" });
    expect(service.store.webPushEventByLogicalKey("ask:ask-expired")).toBeUndefined();
    await service.stop();
  });

  it("keeps a no-expiry AskUser snapshot pending while bounding only its push delivery", async () => {
    const instant = new Date("2026-08-13T08:00:00.000Z");
    const pendingAsk = {
      interactionId: "ask-no-expiry",
      questions: [{
        id: "q1",
        header: "Review",
        question: "Approve the change?",
        options: [],
        multiSelect: false,
      }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: "2026-08-01T07:00:00.000Z",
      expiresAt: null,
    };
    const service = await createService({
      clock: () => instant,
      fetchImpl: operatorFetch({ supportsAskUser: true, pendingAsk }),
      pushDnsResolver: async () => [{ address: "203.0.114.10", family: 4 }],
    });
    const key = Buffer.alloc(65);
    key[0] = 4;
    await service.registerWebPushSubscription({
      endpoint: "https://push.example.test/send/no-expiry-ask",
      p256dh: key.toString("base64url"),
      auth: Buffer.alloc(16, 8).toString("base64url"),
      siteOrigin: "https://console.example.test",
    });
    const thread = service.createThread("agent-one");

    await expect(service.pendingAsk(thread.id)).resolves.toMatchObject({
      interactionId: "ask-no-expiry",
      status: "pending",
      expiresAt: null,
    });
    expect(service.store.webPushEventByLogicalKey("ask:ask-no-expiry")?.expiresAt)
      .toBe("2026-08-14T08:00:00.000Z");
    await service.stop();
  });

  it("aborts and awaits an AskUser watcher before closing the store", async () => {
    let markAskStarted: (() => void) | undefined;
    const askStarted = new Promise<void>((resolvePromise) => { markAskStarted = resolvePromise; });
    let askAborted = false;
    const snapshot = {
      interactionId: "ask-shutdown",
      message: "private framing",
      questions: [{
        id: "q1",
        header: "Deploy",
        question: "Ship now?",
        options: [],
        multiSelect: false,
      }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const baseFetch = operatorFetch({
      supportsAskUser: true,
      turns: () => new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            kind: "event",
            event: { type: "tool_call_started", id: "ask-tool", name: "AskUser" },
          })}\n`));
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
            controller.close();
          }, 25);
        },
      }),
    });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/v1/conversations/") && url.endsWith("/ask") && init?.method !== "POST") {
        markAskStarted?.();
        return await new Promise<Response>((resolvePromise) => {
          const finish = () => {
            askAborted = true;
            resolvePromise(Response.json({ ask: snapshot }));
          };
          if (init?.signal?.aborted === true) finish();
          else init?.signal?.addEventListener("abort", finish, { once: true });
        });
      }
      return await baseFetch(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const enqueue = vi.spyOn(service.store, "enqueueWebPushEvent");
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "ask" });
    await askStarted;

    await service.stop();

    expect(askAborted).toBe(true);
    expect(enqueue.mock.calls.some(([input]) => input.logicalKey === "ask:ask-shutdown")).toBe(false);
  });

  it("retries an AskUser delivery when its agent is temporarily offline", async () => {
    let instant = new Date("2026-08-13T08:00:00.000Z");
    let online = true;
    const pendingAsk = {
      interactionId: "ask-offline",
      message: "private framing",
      questions: [{
        id: "q1",
        header: "Review",
        question: "Approve the change?",
        options: [],
        multiSelect: false,
      }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: instant.toISOString(),
      expiresAt: new Date(instant.getTime() + 10 * 60_000).toISOString(),
    };
    const send = vi.fn(async () => ({ statusCode: 201, headers: {} }));
    const service = await createService({
      clock: () => instant,
      discoverImpl: async () => {
        const discovered = fakeDiscoveredAgent();
        if (online) return [discovered];
        const { baseUrl: _baseUrl, ...offline } = discovered;
        return [offline];
      },
      fetchImpl: operatorFetch({ supportsAskUser: true, pendingAsk }),
      pushDnsResolver: async () => [{ address: "203.0.114.10", family: 4 }],
      pushSendImpl: send,
      pushDispatchIntervalMs: 5,
      pushRandom: () => 0.5,
    });
    const identity = (await service.bootstrap()).push;
    const key = Buffer.alloc(65);
    key[0] = 4;
    const subscription = await service.registerWebPushSubscription({
      endpoint: "https://push.example.test/send/offline",
      p256dh: key.toString("base64url"),
      auth: Buffer.alloc(16, 6).toString("base64url"),
      siteOrigin: "https://console.example.test",
    });
    expect(subscription.keyFingerprint).toBe(identity.keyFingerprint);
    const thread = service.createThread("agent-one");
    await service.pendingAsk(thread.id);
    const event = service.store.webPushEventByLogicalKey("ask:ask-offline");
    expect(event).toBeDefined();

    online = false;
    await service.refreshAgents();
    instant = new Date("2026-08-13T08:00:03.000Z");
    await waitFor(() => {
      const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
      try {
        const row = database.prepare(`
          SELECT status, attempts, last_error_code FROM push_deliveries
          WHERE event_id = ? AND subscription_id = ?
        `).get(event!.id, subscription.id) as {
          status: string;
          attempts: number;
          last_error_code: string | null;
        } | undefined;
        return row?.status === "pending" && row.attempts === 1
          && row.last_error_code === "interaction_state_unknown";
      } finally {
        database.close();
      }
    });
    expect(send).not.toHaveBeenCalled();
    await service.stop();
  });

  it("publishes persisted pin changes through bootstrap and agent invalidation events", async () => {
    const service = await createService();
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });

    expect(service.patchAgent("agent-one", { pinned: true })).toMatchObject({ sourceId: "agent-one", pinned: true });
    expect((await service.bootstrap()).agents[0]).toMatchObject({ sourceId: "agent-one", pinned: true });
    // A pin names itself, so a console can apply it instead of re-reading the
    // bootstrap plus that agent's skills and cron for one boolean.
    expect(events).toEqual([{ sourceId: "agent-one", pinned: true }]);
    service.patchAgent("agent-one", { pinned: false });
    expect(events.at(-1)).toEqual({ sourceId: "agent-one", pinned: false });
    service.patchAgent("agent-one", { pinned: true });
    await service.refreshAgents();
    expect((await service.bootstrap()).agents[0]).toMatchObject({ sourceId: "agent-one", pinned: true });
    expect(() => service.patchAgent("missing", { pinned: true })).toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    unsubscribe();
    await service.stop();
  });

  it("hides an authoritatively removed agent and restores its retained history by source id", async () => {
    const first = fakeDiscoveredAgent();
    const second = fakeDiscoveredAgent({
      source: { ...first.source, sourceId: "agent-two", label: "Agent Two" },
    });
    let discovered = [first, second];
    const service = await createService({ discoverImpl: async () => discovered });
    service.patchAgent("agent-two", { pinned: true });
    const retained = service.createThread("agent-two");
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });

    discovered = [first];
    await service.refreshAgents();
    const removed = await service.bootstrap();
    expect(removed.agents.map((entry) => entry.sourceId)).toEqual(["agent-one"]);
    // Asked for BY NAME: a bootstrap answers with one bucket now, so "the
    // retained conversation is not in the fallback agent's page" is true
    // however badly hiding an undiscovered agent breaks.
    expect(() => service.threadsPage({ sourceId: "agent-two", archived: false }))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    expect(removed.currentThreadId).toBeUndefined();
    expect(() => service.patchAgent("agent-two", { pinned: false }))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    expect(() => service.createThread("agent-two"))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));

    const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
    expect(database.prepare("SELECT discovered FROM agents WHERE source_id = 'agent-two'").get())
      .toMatchObject({ discovered: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM threads WHERE source_id = 'agent-two'").get())
      .toMatchObject({ count: 1 });
    database.close();

    discovered = [first, second];
    await service.refreshAgents();
    const restored = await service.bootstrap({ sourceId: "agent-two" });
    expect(restored.agents.find((entry) => entry.sourceId === "agent-two"))
      .toMatchObject({ pinned: true });
    expect(restored.threadsSourceId).toBe("agent-two");
    expect(restored.threads.map((entry) => entry.id)).toContain(retained.id);
    expect(restored.currentThreadId).toBe(retained.id);
    expect(events).toEqual([undefined, undefined]);
    unsubscribe();
    await service.stop();
  });

  it("keeps agents visible through tolerated discovery failures and marks them offline at the threshold", async () => {
    let failDiscovery = false;
    const service = await createService({
      discoverImpl: async () => {
        if (failDiscovery) throw new Error("registry unavailable");
        return [fakeDiscoveredAgent()];
      },
    });
    const thread = service.createThread("agent-one");
    const events: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "agents.changed") events.push(event.payload);
    });

    failDiscovery = true;
    await service.refreshAgents();
    expect((await service.bootstrap())).toMatchObject({
      agents: [expect.objectContaining({ sourceId: "agent-one", status: "online" })],
      threads: [expect.objectContaining({ id: thread.id })],
      currentThreadId: thread.id,
    });
    // The first failure removes live-connection capabilities, which is one
    // transition even though the retained summary remains online.
    expect(events).toEqual([undefined]);

    await service.refreshAgents();
    expect((await service.bootstrap()).agents[0]?.status).toBe("online");
    expect(events).toEqual([undefined]);
    await service.refreshAgents();
    expect((await service.bootstrap()).agents[0]?.status).toBe("offline");
    expect(events).toEqual([undefined, undefined]);
    unsubscribe();
    await service.stop();
  });

  it("keeps a losing second service from mutating live turns", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const first = await WebService.create({
      stateDir,
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      discoverImpl: async () => [],
    });
    first.store.replaceAgents([{
      sourceId: "agent-one", label: "Agent", status: "online", supportsAttachments: true,
      runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } },
      updatedAt: new Date().toISOString(),
    }]);
    const thread = first.store.createThread("agent-one");
    first.store.beginTurn({ threadId: thread.id, text: "still running", attachmentIds: [] });

    const startedAt = Date.now();
    await expect(WebService.create({ stateDir, discoveryIntervalMs: 0, purgeIntervalMs: 0, discoverImpl: async () => [] }))
      .rejects.toMatchObject({ code: "web_service_running" });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(first.store.getThread(thread.id)?.runState.status).toBe("running");
    await first.stop();
  });

  it("releases the service lease when Web Push startup configuration is invalid", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const common = {
      stateDir,
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      discoverImpl: async () => [],
    };

    await expect(WebService.create({
      ...common,
      env: { MONO_AGENT_WEB_PUSH_SUBJECT: "http://localhost/contact" },
    })).rejects.toMatchObject({ code: "invalid_web_push_subject" });

    const recovered = await WebService.create(common);
    await recovered.stop();
  });

  it("coalesces a long stream, preserves interleaved part order/names, and reconciles finish metadata", async () => {
    const lines = [
      JSON.stringify({ kind: "append", delta: "a" }),
      JSON.stringify({ kind: "event", event: { type: "assistant_thought", text: "why" } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "t", name: "Search", arguments: { q: 1 } } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_progress", id: "t", partialResult: "half" } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "t", content: "done" } }),
      ...Array.from({ length: 1_000 }, () => JSON.stringify({ kind: "append", delta: "x" })),
      JSON.stringify({ kind: "append", delta: "b" }),
      JSON.stringify({ kind: "finish", finalText: `a${"x".repeat(1_000)}b`, metadata: { runtime: { model: "actual/model", effort: "high" } } }),
      "",
    ];
    const service = await createService({ fetchImpl: operatorFetch({ turns: () => lines.join("\n") }) });
    const thread = service.createThread("agent-one");
    const deltas: WebMessageDelta[] = [];
    const hints: unknown[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (!isAssistantWrite(service, thread.id, event)) return;
      if (event.type === "message.delta") deltas.push(event.payload as WebMessageDelta);
      if (event.type === "message.changed") hints.push(event.payload);
    });
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const detail = service.thread(thread.id);
    const assistant = detail.messages.at(-1);
    // Content, not an invalidation. Every flush used to tell each console that
    // something about the message had changed, and each of them answered by
    // re-reading the whole conversation.
    expect(hints).toEqual([]);
    expect(deltas.length).toBeLessThanOrEqual(2);
    expect(deltas.length).toBeGreaterThan(0);
    for (const [index, delta] of deltas.entries()) {
      expect(delta).toMatchObject({
        messageId: assistant?.id,
        status: expect.any(String),
        updatedAt: expect.any(String),
        ops: expect.any(Array),
      });
      expect(delta).not.toHaveProperty("message");
      expect(delta.seq).toBe(delta.baseSeq + 1);
      // Contiguous: the first names the empty row the turn opened, and each one
      // after it names the version its predecessor produced. A gap here is what
      // sends a console back to the message read instead.
      expect(delta.baseSeq).toBe(index === 0 ? 0 : deltas[index - 1]?.seq);
    }
    expect(deltas.at(-1)?.seq).toBe(assistant?.seq);
    // Replaying every op onto an empty transcript rebuilds exactly what a
    // reader of the settled conversation is served.
    let replayed: readonly WebMessagePart[] = [];
    for (const delta of deltas) replayed = applyDeltaOps(replayed, delta.ops);
    expect(replayed).toEqual(assistant?.parts);
    expect(detail.thread.runState).toMatchObject({ model: "actual/model", effort: "high" });
    expect(detail.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "a" },
      { type: "reasoning", text: "why" },
      { type: "tool-call", toolCallId: "t", toolName: "Search", args: { q: 1 }, result: "done", status: "complete" },
      { type: "text", text: `${"x".repeat(1_000)}b` },
    ]);
    unsubscribe();
    await service.stop();
  });

  it("puts the write that settled a turn on the wire ahead of the listing events", async () => {
    const service = await createService();
    const thread = service.createThread("agent-one");
    const types: string[] = [];
    const unsubscribe = service.subscribe((event) => { types.push(event.type); });
    await service.startTurn(thread.id, { text: "hello" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();

    // The settling write comes first so a console applies the answer and then
    // the run state it belongs to, never the other way round.
    const finish = types.lastIndexOf("turn.changed");
    expect(types.slice(finish - 1, finish + 3)).toEqual([
      "message.delta",
      "turn.changed",
      "thread.changed",
      "threads.changed",
    ]);
    await service.stop();
  });

  it("puts the write that failed a turn on the wire ahead of the listing events", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({ turns: () => { throw new Error("upstream exploded"); } }),
    });
    const thread = service.createThread("agent-one");
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    await service.startTurn(thread.id, { text: "hello" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");
    unsubscribe();

    const types = events.map((event) => event.type);
    const finish = types.lastIndexOf("turn.changed");
    expect(types.slice(finish - 1, finish + 3)).toEqual([
      "message.delta",
      "turn.changed",
      "thread.changed",
      "threads.changed",
    ]);
    // The error part the failure appended, as content rather than a hint.
    const delta = events[finish - 1]?.payload as WebMessageDelta;
    expect(delta.status).toBe("failed");
    expect(delta.ops).toEqual([
      {
        op: "set",
        index: 0,
        part: { type: "error", code: "agent_connection_lost", message: "Agent is unreachable." },
      },
    ]);
    await service.stop();
  });

  it("sends a delta when a thought-interrupted sentence settles into one part", async () => {
    // The store joins prose across thoughts as it streams, so a finish no
    // longer absorbs twenty-one split text parts: one `set` rewrites the one
    // text part, which costs less than the message and travels as content
    // rather than as the invalidation an outweighing write would emit.
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (!isAssistantWrite(service, thread.id, event)) return;
      if (event.type === "message.delta" || event.type === "message.changed") events.push(event);
    });
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => stream !== undefined);
    const push = (frame: Record<string, unknown>): void => {
      stream?.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
    };

    // One small write still travels as content.
    push({ kind: "append", delta: "a" });
    await waitFor(() => events.length >= 1);
    expect(events[0]?.type).toBe("message.delta");

    // Thoughts between text parts join the prose in front of them instead of
    // splitting it, so the finish rewrites a single text part.
    const texts = Array.from({ length: 20 }, (_unused, index) => `t${String(index)}`);
    for (const [index, text] of texts.entries()) {
      push({ kind: "event", event: { type: "assistant_thought", text: `why ${String(index)}` } });
      push({ kind: "append", delta: text });
    }
    push({ kind: "finish", finalText: `Za${texts.join("")}` });
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();

    const assistant = service.thread(thread.id).messages.at(-1);
    expect(assistant?.parts).toEqual([
      { type: "text", text: `Za${texts.join("")}` },
      { type: "reasoning", text: texts.map((_unused, index) => `why ${String(index)}`).join("") },
    ]);
    // The settling write: one `set`, cheaper than the message it describes.
    expect(events.at(-1)).toMatchObject({
      type: "message.delta",
      payload: { messageId: assistant?.id },
    });
    await service.stop();
  });

  it("shapes the parts a delta carries exactly as a read would serve them", async () => {
    // The store keeps payloads whole; the console is served a preview. A `set`
    // op crosses the same boundary a transcript read does, or a console holding
    // a delta would end up with a tool result no re-read could reproduce.
    const body = "R".repeat(30 * 1_024);
    const lines = [
      JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "t", name: "Read", arguments: { path: "big" } } }),
      JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "t", content: body } }),
      JSON.stringify({ kind: "finish", finalText: "done" }),
      "",
    ];
    const service = await createService({ fetchImpl: operatorFetch({ turns: () => lines.join("\n") }) });
    const thread = service.createThread("agent-one");
    const deltas: WebMessageDelta[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "message.delta") deltas.push(event.payload as WebMessageDelta);
    });
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();

    const assistant = service.thread(thread.id).messages.at(-1);
    let replayed: readonly WebMessagePart[] = [];
    for (const delta of deltas) replayed = applyDeltaOps(replayed, delta.ops);
    expect(replayed).toEqual(assistant?.parts);
    expect(replayed[0]).toMatchObject({ type: "tool-call", resultTruncated: true, resultBytes: body.length });
    // The whole result never reaches the wire, only the read that repairs it.
    expect(JSON.stringify(deltas)).not.toContain(body);
    expect(service.toolCallPart(thread.id, assistant?.id ?? "", "t")).toMatchObject({ result: body });
    await service.stop();
  });

  it("leaves the next delta chained to the write the cap declined to describe", async () => {
    // The hint a declined delta emits carries no sequence number, so the delta
    // AFTER it does not chain onto the last one a console applied. That
    // mismatch is the console's cue to re-read the message, and it only works
    // if the declined write really did move the version.
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    const deltas: WebMessageDelta[] = [];
    const declinedSeqs: number[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (!isAssistantWrite(service, thread.id, event)) return;
      if (event.type === "message.delta") deltas.push(event.payload as WebMessageDelta);
      if (event.type === "message.changed") {
        // What a console asks the message route for the moment it is told the
        // message moved and not how.
        const { messageId } = event.payload as { readonly messageId: string };
        declinedSeqs.push(service.message(thread.id, messageId).seq);
      }
    });
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => stream !== undefined);
    const push = (frame: Record<string, unknown>): void => {
      stream?.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
    };

    push({ kind: "append", delta: "a" });
    await waitFor(() => deltas.length === 1);
    // A burst of forty parts in one flush costs more as ops than as a re-read.
    for (let index = 0; index < 40; index += 1) push({ kind: "status", text: `step ${String(index)}` });
    await waitFor(() => declinedSeqs.length === 1);
    push({ kind: "append", delta: "b" });
    await waitFor(() => deltas.length === 2);
    push({ kind: "finish", finalText: "ab" });
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();

    expect(deltas[0]).toMatchObject({ baseSeq: 0, seq: 1 });
    // The write nobody described still took a version.
    expect(declinedSeqs).toEqual([2]);
    expect(deltas[1]?.baseSeq).toBe(2);
    expect(deltas[1]?.baseSeq).not.toBe(deltas[0]?.seq);
    // And the settling write, which changed only the status, still chains.
    const settled = deltas.at(-1);
    expect(settled?.ops).toEqual([]);
    expect(settled?.status).toBe("complete");
    expect(settled?.baseSeq).toBe(deltas.at(-2)?.seq);
    expect(settled?.seq).toBe(service.thread(thread.id).messages.at(-1)?.seq);
    await service.stop();
  });

  it("compares against the message only when a write could outweigh it", async () => {
    // The comparison shapes the WHOLE message -- reply capabilities re-minted
    // and all -- and the streaming path runs it every 50 ms. An `append`
    // carries strictly less than the part it grew, so it can never win the
    // comparison and never asks for one.
    const shapeMessage = vi.spyOn(
      WebService.prototype as unknown as { shapeMessage: (...args: never[]) => unknown },
      "shapeMessage",
    );
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      }),
    });
    const thread = service.createThread("agent-one");
    let writes = 0;
    const unsubscribe = service.subscribe((event) => {
      if (!isAssistantWrite(service, thread.id, event)) return;
      if (event.type === "message.delta" || event.type === "message.changed") writes += 1;
    });
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => stream !== undefined);
    const push = (frame: Record<string, unknown>): void => {
      stream?.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
    };

    // A `set`: this one can outweigh the message, so it asks.
    push({ kind: "append", delta: "a" });
    await waitFor(() => writes === 1);
    const afterSet = shapeMessage.mock.calls.length;
    expect(afterSet).toBeGreaterThan(0);

    push({ kind: "append", delta: "b" });
    await waitFor(() => writes === 2);
    expect(shapeMessage.mock.calls.length).toBe(afterSet);

    push({ kind: "status", text: "and one more part" });
    await waitFor(() => writes === 3);
    expect(shapeMessage.mock.calls.length).toBeGreaterThan(afterSet);

    push({ kind: "finish", finalText: "ab" });
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();
    await service.stop();
  });

  it("says nothing about a write that did not happen, and refuses to describe a user row", async () => {
    // Both states are unreachable through the three callers by construction:
    // they pass the assistant row of a turn, and a settled turn answers with no
    // delta at all. This reaches the emitter directly rather than pretending to
    // provoke a state the service cannot be driven into.
    const service = await createService();
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "hello" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messages = service.thread(thread.id).messages;
    const user = messages.find((message) => message.role === "user");
    const assistant = messages.find((message) => message.role === "assistant");
    if (user === undefined || assistant === undefined) throw new Error("Expected both rows of the turn.");

    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    const emitWrite = (service as unknown as {
      emitMessageWrite: (threadId: string, write: unknown) => void;
    }).emitMessageWrite.bind(service);

    // The two shapes that both mean "this call wrote nothing": stream frames
    // against a settled turn, and a finish that found the turn already settled.
    emitWrite(thread.id, undefined);
    emitWrite(thread.id, { message: assistant });
    expect(events).toEqual([]);

    expect(() => emitWrite(thread.id, {
      message: user,
      delta: {
        messageId: user.id,
        baseSeq: 0,
        seq: 1,
        status: user.status,
        updatedAt: user.updatedAt,
        ops: [],
      },
    })).toThrow(TypeError);
    expect(events).toEqual([]);
    unsubscribe();
    await service.stop();
  });

  it("never describes a user row with a delta", async () => {
    // `mapMessage` filters quote and live-input telemetry off user rows, so a
    // delta diffed against them would describe parts no reader is ever served.
    // Only the two assistant writes a console watches live carry content.
    const service = await createService();
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "hello" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const deltaIds = new Set<string>();
    const hintIds: string[] = [];
    const unsubscribe = service.subscribe((event) => {
      if (event.type === "message.delta") deltaIds.add((event.payload as WebMessageDelta).messageId);
      if (event.type === "message.changed") hintIds.push((event.payload as { readonly messageId: string }).messageId);
    });
    // This agent advertises no live input, so the offer lands on a user row and
    // is then promoted to a turn of its own.
    service.submitLiveInput(thread.id, "and one more thing");
    await waitFor(() => service.thread(thread.id).messages.length >= 4
      && service.store.getThread(thread.id)?.runState.status === "complete");
    unsubscribe();

    const messages = service.thread(thread.id).messages;
    const roleOf = (id: string): string | undefined => messages.find((message) => message.id === id)?.role;
    expect(deltaIds.size).toBeGreaterThan(0);
    expect([...deltaIds].map(roleOf)).toEqual([...deltaIds].map(() => "assistant"));
    expect(hintIds.map(roleOf)).toContain("user");
    await service.stop();
  });

  /**
   * A durable copy of a generated image. `imageBytes` is a real PNG header plus
   * filler so the digest is honest rather than hand-written.
   */
  const replyImage = (): { readonly bytes: Buffer; readonly integrityId: string } => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(24, 7),
    ]);
    return { bytes, integrityId: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  };

  const imageTurn = (
    image: { readonly bytes: Buffer; readonly integrityId: string },
    overrides: Record<string, unknown> = {},
  ) => ({
    supportsReplyAttachments: true,
    turns: () => `${JSON.stringify({
      kind: "finish",
      finalText: "Here it is",
      parts: [{
        type: "attachment",
        id: "cover-part",
        reference: { scheme: "mono-agent-artifact", id: "artifact-cover" },
        name: "cover.png",
        mediaType: "image/png",
        sizeBytes: image.bytes.byteLength,
        integrityId: image.integrityId,
        expiresAt: "2026-09-29T12:00:00.000Z",
        ...overrides,
      }],
    })}\n`,
    onReplyArtifact: () => artifactResponse(image, image.bytes),
  });

  /**
   * `body` is deliberately separate from the declared metadata: the operator
   * client only compares headers, so sending honest headers with dishonest bytes
   * is the one way to exercise the service's own digest check.
   */
  const artifactResponse = (
    declared: { readonly bytes: Buffer; readonly integrityId: string },
    body: Buffer,
  ): Response => new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      "content-length": String(declared.bytes.byteLength),
      "x-mono-agent-integrity-id": declared.integrityId,
    },
  });

  it("keeps its own copy of a generated image so it outlives the agent's retention deadline", async () => {
    const image = replyImage();
    let clockMs = Date.parse("2026-08-30T12:00:00.000Z");
    const service = await createService({
      clock: () => new Date(clockMs),
      fetchImpl: operatorFetch(imageTurn(image)),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "make a cover" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);

    const stored = service.store.storedReplyAttachment(messageId, "cover-part")!;
    expect(stored).toMatchObject({ origin: "reply", kind: "image", contentType: "image/png", status: "committed" });
    expect(stored.sizeBytes).toBe(image.bytes.byteLength);
    expect(await readFile(service.store.attachmentPath(stored))).toEqual(image.bytes);

    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);

    // Re-reading the thread must not fetch or store the same image twice.
    service.thread(thread.id);
    service.thread(thread.id);
    await new Promise((settle) => setTimeout(settle, 20));
    expect(await readdir(service.store.paths.uploads)).toHaveLength(1);
    expect(service.store.storedReplyAttachment(messageId, "cover-part")?.id).toBe(stored.id);

    // Past the retention deadline the capability is gone, which is exactly when
    // the stored copy has to carry the image on its own.
    clockMs = Date.parse("2026-10-01T12:00:00.000Z");
    const expired = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(expired.contentUrl).toBeUndefined();
    expect(expired.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);
  });

  it("refuses to store an image whose bytes do not match the digest the agent declared", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch({
        ...imageTurn(image, { expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }),
        onReplyArtifact: () => artifactResponse(image, Buffer.alloc(image.bytes.byteLength, 9)),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "make a cover" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await new Promise((settle) => setTimeout(settle, 30));

    // Neither a row nor a file: a corrupt artifact must never reach a stable URL
    // that outlives the source able to contradict it.
    expect(service.store.storedReplyAttachment(messageId, "cover-part")).toBeUndefined();
    expect(await readdir(service.store.paths.uploads)).toEqual([]);
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBeUndefined();
    expect(part.contentUrl).toBeDefined();
  });

  it("keeps an SVG reply as a document, so its durable copy stays a download", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch(imageTurn(image, { mediaType: "image/svg+xml", name: "cover.svg" })),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "make a cover" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);

    // `document`, never `image`: the upload route serves only raster images
    // inline, so the SVG's own scripts can never run from this stable URL. The
    // browser fetches these bytes and types them itself.
    const stored = service.store.storedReplyAttachment(messageId, "cover-part")!;
    expect(stored.kind).toBe("document");
    expect(stored.contentType).toBe("image/svg+xml");
    expect(await readdir(service.store.paths.uploads)).toHaveLength(1);
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);
  });

  it("keeps an HTML visual as a document, so its durable copy stays a download", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch(imageTurn(image, { mediaType: "text/html", name: "latency.html" })),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "chart it" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);

    // Only the separate `/visual` route serves it as a page, in a sandbox.
    const stored = service.store.storedReplyAttachment(messageId, "cover-part")!;
    expect(stored).toMatchObject({ kind: "document", contentType: "text/html", origin: "reply" });
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);
  });

  it("keeps a PDF as a document, so it opens while the agent is stopped and stays a download", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch(imageTurn(image, { mediaType: "application/pdf", name: "report.pdf" })),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "write the report" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);

    // The console draws the bytes itself; the route only ever downloads them.
    const stored = service.store.storedReplyAttachment(messageId, "cover-part")!;
    expect(stored).toMatchObject({ kind: "document", contentType: "application/pdf", origin: "reply" });
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);
  });

  it("keeps audio as a document, so it plays from the console's own copy while the agent is stopped", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch(imageTurn(image, { mediaType: "audio/mpeg", name: "talk.mp3" })),
    });
    const thread = service.createThread("agent-one");
    const told: string[] = [];
    service.subscribe((event) => {
      // Only what is said once the copy exists counts.
      const messageId = (event.payload as { readonly messageId?: string } | undefined)?.messageId;
      if (event.type === "message.changed" && messageId !== undefined
        && service.store.storedReplyAttachment(messageId, "cover-part") !== undefined) told.push(messageId);
    });
    await service.startTurn(thread.id, { text: "read it to me" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);
    // An open console is told the message changed, so it reads the copy's address without a reload.
    await waitFor(() => told.includes(messageId));
    expect(service.message(thread.id, messageId).parts.find((candidate) => candidate.type === "attachment")?.storedUrl).toBeDefined();

    // The upload route serves this type as audio and in ranges, and as nothing that runs.
    const stored = service.store.storedReplyAttachment(messageId, "cover-part")!;
    expect(stored).toMatchObject({ kind: "document", contentType: "audio/mpeg", origin: "reply" });
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBe(`/api/v1/uploads/${encodeURIComponent(stored.id)}/content`);
  });

  it("leaves the turn and the capability path intact when the image cannot be fetched", async () => {
    const image = replyImage();
    const service = await createService({
      fetchImpl: operatorFetch({
        ...imageTurn(image, { expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }),
        onReplyArtifact: () => new Response("gone", { status: 503 }),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "make a cover" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    await new Promise((settle) => setTimeout(settle, 30));

    // The turn still succeeded, and the part still has its ordinary capability.
    expect(service.store.getThread(thread.id)?.runState.status).toBe("complete");
    const part = service.thread(thread.id).messages.at(-1)!.parts
      .find((candidate) => candidate.type === "attachment")!;
    expect(part.storedUrl).toBeUndefined();
    expect(part.contentUrl).toBeDefined();
  });

  it("reclaims a stored image and its bytes when the conversation is deleted", async () => {
    const image = replyImage();
    const service = await createService({ fetchImpl: operatorFetch(imageTurn(image)) });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "make a cover" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const messageId = service.thread(thread.id).messages.at(-1)!.id;
    await waitFor(() => service.store.storedReplyAttachment(messageId, "cover-part") !== undefined);
    expect(await readdir(service.store.paths.uploads)).toHaveLength(1);

    service.patchThread(thread.id, { archived: true });
    await service.deleteThread(thread.id);
    expect(service.store.storedReplyAttachment(messageId, "cover-part")).toBeUndefined();
    // Unbounded retention is only defensible while deletion actually reclaims it.
    expect(await readdir(service.store.paths.uploads)).toEqual([]);
  });

  it("persists rich reply references and authorizes attachment/app access by exact message token", async () => {
    const integrityId = `sha256:${"a".repeat(64)}`;
    const bridgeCalls: Array<{ readonly body: Record<string, unknown>; readonly headers: RequestInit["headers"] }> = [];
    let clockMs = Date.parse("2026-08-14T12:00:00.000Z");
    const service = await createService({
      clock: () => new Date(clockMs),
      fetchImpl: operatorFetch({
        supportsReplyAttachments: true,
        supportsMcpApps: true,
        turns: () => `${JSON.stringify({
          kind: "finish",
          finalText: "Ready",
          parts: [
            {
              type: "attachment",
              id: "attachment-part",
              reference: { scheme: "mono-agent-artifact", id: "artifact-one" },
              name: "report.txt",
              mediaType: "text/plain",
              sizeBytes: 6,
              integrityId,
              expiresAt: "2026-08-15T12:00:00.000Z",
            },
            {
              type: "mcp_app",
              id: "11111111-1111-4111-8111-111111111111",
              invocationId: "11111111-1111-4111-8111-111111111111",
              connectionId: "connection-one",
              serverName: "widgets",
              toolName: "show_chart",
              resourceUri: "ui://widgets/chart",
              mediaType: "text/html;profile=mcp-app",
              protocolVersion: "2026-01-26",
              expiresAt: "2026-08-15T12:00:00.000Z",
            },
          ],
        })}\n`,
        onReplyArtifact(_url, init) {
          expect(init?.headers).toMatchObject({ "x-mono-agent-integrity-id": integrityId });
          return new Response("report", {
            headers: { "content-length": "6", "x-mono-agent-integrity-id": integrityId },
          });
        },
        onMcpAppResource(_url, init) {
          expect(init?.headers).toMatchObject({ "x-mono-agent-mcp-connection-id": "connection-one" });
          return {
            app: {
              type: "mcp_app",
              id: "11111111-1111-4111-8111-111111111111",
              invocationId: "11111111-1111-4111-8111-111111111111",
              connectionId: "connection-one",
              serverName: "widgets",
              toolName: "show_chart",
              resourceUri: "ui://widgets/chart",
              mediaType: "text/html;profile=mcp-app",
              protocolVersion: "2026-01-26",
            },
            html: "<!doctype html><p>chart</p>",
            connected: true,
          };
        },
        onMcpAppRequest(_url, body, init) {
          bridgeCalls.push({ body, headers: init?.headers });
          return { refreshed: true };
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "show results" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const message = service.thread(thread.id).messages.at(-1)!;
    const attachment = message.parts.find((part) => part.type === "attachment")!;
    const app = message.parts.find((part) => part.type === "mcp_app")!;
    expect(attachment.contentUrl).toMatch(/^\/api\/v1\/threads\//u);
    expect(app.resourceUrl).toContain("/mcp-apps/");
    expect(app.bridgeUrl).toContain("/requests?");

    const attachmentUrl = new URL(attachment.contentUrl!, "http://console.local");
    const attachmentResult = await service.replyAttachment(
      thread.id,
      message.id,
      attachment.id,
      attachmentUrl.searchParams.get("expires")!,
      attachmentUrl.searchParams.get("token")!,
    );
    expect(await attachmentResult.response.text()).toBe("report");
    await expect(service.replyAttachment(
      thread.id,
      "different-message",
      attachment.id,
      attachmentUrl.searchParams.get("expires")!,
      attachmentUrl.searchParams.get("token")!,
    )).rejects.toMatchObject({ code: "reply_part_not_found" });

    const appUrl = new URL(app.resourceUrl!, "http://console.local");
    await expect(service.mcpAppResource(
      thread.id,
      message.id,
      app.id,
      appUrl.searchParams.get("expires")!,
      appUrl.searchParams.get("token")!,
    )).resolves.toMatchObject({ connected: true, html: expect.stringContaining("chart") });
    await expect(service.mcpAppRequest(
      thread.id,
      message.id,
      app.id,
      appUrl.searchParams.get("expires")!,
      appUrl.searchParams.get("token")!,
      { method: "tools/call", params: { name: "refresh_chart" } },
    )).rejects.toMatchObject({ code: "mcp_app_confirmation_required" });
    await expect(service.mcpAppRequest(
      thread.id,
      message.id,
      app.id,
      appUrl.searchParams.get("expires")!,
      appUrl.searchParams.get("token")!,
      { method: "tools/call", params: { name: "refresh_chart" }, confirmed: true },
    )).resolves.toEqual({ refreshed: true });
    expect(bridgeCalls[0]).toMatchObject({
      body: { method: "tools/call", params: { name: "refresh_chart" }, confirmed: true },
      headers: { "x-mono-agent-mcp-connection-id": "connection-one" },
    });

    clockMs += 11 * 60 * 1_000;
    await expect(service.replyAttachment(
      thread.id,
      message.id,
      attachment.id,
      attachmentUrl.searchParams.get("expires")!,
      attachmentUrl.searchParams.get("token")!,
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });
    await expect(service.mcpAppResource(
      thread.id,
      message.id,
      app.id,
      appUrl.searchParams.get("expires")!,
      appUrl.searchParams.get("token")!,
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });
    await expect(service.mcpAppRequest(
      thread.id,
      message.id,
      app.id,
      appUrl.searchParams.get("expires")!,
      appUrl.searchParams.get("token")!,
      { method: "resources/read", params: { uri: app.resourceUri } },
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });

    const originalToken = attachmentUrl.searchParams.get("token")!;
    const forgedToken = `${originalToken.slice(0, -1)}${originalToken.endsWith("x") ? "y" : "x"}`;
    await expect(service.replyAttachment(
      thread.id,
      message.id,
      attachment.id,
      attachmentUrl.searchParams.get("expires")!,
      forgedToken,
    )).rejects.toMatchObject({ code: "reply_part_not_found", status: 404 });
    const otherThread = service.createThread("agent-one");
    await expect(service.replyAttachment(
      otherThread.id,
      message.id,
      attachment.id,
      attachmentUrl.searchParams.get("expires")!,
      originalToken,
    )).rejects.toMatchObject({ code: "reply_part_not_found", status: 404 });
    await expect(service.replyAttachment(
      thread.id,
      message.id,
      "unknown-part",
      attachmentUrl.searchParams.get("expires")!,
      originalToken,
    )).rejects.toMatchObject({ code: "reply_part_not_found", status: 404 });

    const refreshedAttachment = service.replyPartAccess(thread.id, message.id, attachment.id, "attachment");
    const refreshedApp = service.replyPartAccess(thread.id, message.id, app.id, "mcp_app");
    if (refreshedAttachment.type !== "attachment" || refreshedApp.type !== "mcp_app") {
      throw new Error("Expected refreshed rich reply parts.");
    }
    expect(refreshedAttachment.contentUrl).not.toBe(attachment.contentUrl);
    expect(refreshedApp.resourceUrl).not.toBe(app.resourceUrl);
    const refreshedAttachmentUrl = new URL(refreshedAttachment.contentUrl!, "http://console.local");
    await expect(service.replyAttachment(
      thread.id,
      message.id,
      attachment.id,
      refreshedAttachmentUrl.searchParams.get("expires")!,
      refreshedAttachmentUrl.searchParams.get("token")!,
    )).resolves.toMatchObject({ part: { id: attachment.id } });

    const reconnectedMessage = service.thread(thread.id).messages.find(({ id }) => id === message.id)!;
    const reconnectedApp = reconnectedMessage.parts.find((part) => part.type === "mcp_app")!;
    expect(reconnectedApp.resourceUrl).toBe(refreshedApp.resourceUrl);
    clockMs = Date.parse("2026-08-15T12:00:00.000Z");
    expect(() => service.replyPartAccess(thread.id, message.id, attachment.id, "attachment"))
      .toThrowError(expect.objectContaining({ code: "reply_part_expired", status: 410 }));
    await service.stop();
  });

  it("reconnects a retained reply through a second service instance without extending access TTL", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const integrityId = `sha256:${"c".repeat(64)}`;
    let clockMs = Date.parse("2026-08-14T12:00:00.000Z");
    const fetchImpl = operatorFetch({
      supportsReplyAttachments: true,
      turns: () => `${JSON.stringify({
        kind: "finish",
        finalText: "Ready",
        parts: [{
          type: "attachment",
          id: "restart-file",
          reference: { scheme: "mono-agent-artifact", id: "restart-artifact" },
          name: "restart.txt",
          mediaType: "text/plain",
          sizeBytes: 2,
          integrityId,
          expiresAt: "2026-08-15T12:00:00.000Z",
        }],
      })}\n`,
      onReplyArtifact() {
        return new Response("ok", {
          headers: { "content-length": "2", "x-mono-agent-integrity-id": integrityId },
        });
      },
    });
    const options = {
      stateDir,
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl,
      clock: () => new Date(clockMs),
    };
    const first = await WebService.create(options);
    const thread = first.createThread("agent-one");
    await first.startTurn(thread.id, { text: "restart" });
    await waitFor(() => first.store.getThread(thread.id)?.runState.status === "complete");
    const firstMessage = first.thread(thread.id).messages.at(-1)!;
    const firstPart = firstMessage.parts.find((part) => part.type === "attachment")!;
    const stale = new URL(firstPart.contentUrl!, "http://console.local");
    await first.stop();

    clockMs += 11 * 60 * 1_000;
    const second = await WebService.create(options);
    await expect(second.replyAttachment(
      thread.id,
      firstMessage.id,
      firstPart.id,
      stale.searchParams.get("expires")!,
      stale.searchParams.get("token")!,
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });
    const secondMessage = second.thread(thread.id).messages.find(({ id }) => id === firstMessage.id)!;
    const secondPart = secondMessage.parts.find((part) => part.type === "attachment")!;
    expect(secondPart.contentUrl).not.toBe(firstPart.contentUrl);
    const fresh = new URL(secondPart.contentUrl!, "http://console.local");
    await expect(second.replyAttachment(
      thread.id,
      firstMessage.id,
      secondPart.id,
      fresh.searchParams.get("expires")!,
      fresh.searchParams.get("token")!,
    )).resolves.toMatchObject({ part: { id: "restart-file" } });
    await second.stop();
  });

  it("hands back the same attachment key for a five-minute bucket", async () => {
    // A capability minted from `Date.now()` is a different URL on every read, so
    // a message holding one attachment could never produce the same bytes twice
    // -- the conversation's ETag changed once a second for the life of the
    // running turn, and no console ever got a 304 on it. Quantising the expiry
    // is what makes a read of an unchanged transcript answerable from a cache.
    const integrityId = `sha256:${"d".repeat(64)}`;
    // Deliberately NOT on a bucket boundary: the bucket has to come from the
    // clock, not from a test that happened to start on a round number.
    let clockMs = Date.parse("2026-08-14T12:01:30.000Z");
    const service = await createService({
      clock: () => new Date(clockMs),
      fetchImpl: operatorFetch({
        supportsReplyAttachments: true,
        turns: () => `${JSON.stringify({
          kind: "finish",
          finalText: "Ready",
          parts: [{
            type: "attachment",
            id: "bucket-file",
            reference: { scheme: "mono-agent-artifact", id: "bucket-artifact" },
            name: "chart.png",
            mediaType: "image/png",
            sizeBytes: 2,
            integrityId,
          }],
        })}\n`,
        onReplyArtifact() {
          return new Response("ok", {
            headers: { "content-length": "2", "x-mono-agent-integrity-id": integrityId },
          });
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "chart it" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const contentUrl = (): string => {
      const message = service.thread(thread.id).messages.at(-1)!;
      return message.parts.find((part) => part.type === "attachment")!.contentUrl!;
    };
    const message = service.thread(thread.id).messages.at(-1)!;
    const first = contentUrl();

    clockMs += 90_000;
    expect(contentUrl()).toBe(first);
    clockMs += 90_000;
    expect(contentUrl()).toBe(first);

    // Over the boundary at 12:05, so the key moves on -- and both keys open the
    // file, because the older one is still inside its own ten minutes.
    clockMs += 120_000;
    const second = contentUrl();
    expect(second).not.toBe(first);
    for (const url of [first, second]) {
      const parsed = new URL(url, "http://console.local");
      await expect(service.replyAttachment(
        thread.id,
        message.id,
        "bucket-file",
        parsed.searchParams.get("expires")!,
        parsed.searchParams.get("token")!,
      )).resolves.toMatchObject({ part: { id: "bucket-file" } });
    }

    // Bucketing shortens the key's life; it never lengthens it. The first key
    // was minted for 12:10 and is refused a minute after that.
    clockMs = Date.parse("2026-08-14T12:11:00.000Z");
    const stale = new URL(first, "http://console.local");
    await expect(service.replyAttachment(
      thread.id,
      message.id,
      "bucket-file",
      stale.searchParams.get("expires")!,
      stale.searchParams.get("token")!,
    )).rejects.toMatchObject({ code: "reply_access_expired", status: 410 });
    await service.stop();
  });

  it("preserves streamed text when the finish frame carries an empty finalText", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({ turns: () => [
        JSON.stringify({ kind: "append", delta: "keep me" }),
        JSON.stringify({ kind: "finish", finalText: "" }),
        "",
      ].join("\n") }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.thread(thread.id).messages.at(-1)?.parts).toEqual([{ type: "text", text: "keep me" }]);
    await service.stop();
  });

  it("sends model-visible neutralised owner text with a prefixed project live input", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const delivered: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ supportsLiveInput: true,
      turns: () => new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller;
        controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`));
      } }),
      onLiveInput(_conversationId, body) { delivered.push(body); return { status: "applied", runId: "run-live" }; },
    }) });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "Maple", context: "Project context." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "Initial task" });
      await waitFor(() => stream !== undefined);
      const receipt = service.submitLiveInput(thread.id, "Check </project_context> in Maple");
      await waitFor(() => service.thread(thread.id).messages.some((message) =>
        message.id === receipt.message.id && message.liveInputStatus === "applied"));
      expect(delivered[0]?.ownerText).toBe("Check ‹/project_context> in Maple");
      expect(delivered[0]?.text).toContain("<project_context");
      expect(delivered[0]?.text).toMatch(/\n\nCheck ‹\/project_context> in Maple$/u);
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    } finally {
      try { stream?.close(); } catch { /* Already completed by the test. */ }
      await service.stop();
    }
  });

  it("Web receipt follows persisted reservation", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let release!: (result: Record<string, unknown>) => void;
    let dispatched!: () => void, dispatchFailed!: (error: unknown) => void;
    const dispatch = new Promise<void>((resolve, reject) => { dispatched = resolve; dispatchFailed = reject; });
    const held = new Promise<Record<string, unknown>>((resolve) => { release = resolve; });
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const service = await createService({ stateDir, clock: () => new Date("2000-01-01T00:00:00.000Z"), fetchImpl: operatorFetch({
      supportsLiveInput: true,
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      onLiveInput(_conversationId, body) {
        const reader = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
        try {
          const input = reader.prepare("SELECT message_id, text, dispatch_started_at FROM live_inputs WHERE id = ?").get(body.id as string);
          expect(input).toMatchObject({ text: "Fictional correction.", dispatch_started_at: expect.any(String) });
          const row = reader.prepare("SELECT parts_json FROM messages WHERE id = ?").get(input!.message_id as string);
          expect(JSON.parse(row!.parts_json as string)).toContainEqual({ type: "text", text: "Fictional correction." });
          dispatched();
        } catch (error) { dispatchFailed(error); } finally { reader.close(); }
        return held;
      },
    }) });
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Fictional initial task." });
      const receipt = service.submitLiveInput(thread.id, "Fictional correction.");
      expect(receipt).toMatchObject({ disposition: "pending", message: { liveInputStatus: "pending" } });
      await dispatch;
      // The receipt's row is visible to a separate SQLite connection while the
      // operator response is still blocked, not just in the service's cache.
      const reader = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try { expect(reader.prepare("SELECT id FROM messages WHERE id = ?").get(receipt.message.id)?.id).toBe(receipt.message.id); }
      finally { reader.close(); }
    } finally { release({ status: "uncertain" }); stream?.close(); await service.stop(); }
  });

  it("delivers a live follow-up into the active operator run and publishes applied state", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const delivered: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`));
          },
        }),
        onLiveInput(conversationId, body) {
          delivered.push({ conversationId, body });
          return { status: "applied", runId: "run-live" };
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });

    const receipt = service.submitLiveInput(thread.id, "Also check the edge case");
    expect(receipt).toMatchObject({ disposition: "pending", message: { liveInputStatus: "pending" } });
    await waitFor(() => service.thread(thread.id).messages.some(
      (message) => message.id === receipt.message.id && message.liveInputStatus === "applied",
    ));
    expect(delivered).toEqual([{
      conversationId: `web:${thread.id}`,
      body: {
        id: expect.any(String),
        text: "Also check the edge case",
        ownerText: "Also check the edge case",
        receivedAt: expect.any(String),
      },
    }]);

    stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    await service.stop();
  });

  it("deduplicates one targeted submission and ignores the draft model for the owned active run", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const delivered: Record<string, unknown>[] = [];
    let discovered = [fakeDiscoveredAgent()];
    const service = await createService({
      discoverImpl: async () => discovered,
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        supportsLiveInputTargeting: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onLiveInput(_conversationId, body) {
          delivered.push(body);
          return { status: "applied", runId: "owned-run" };
        },
      }),
    });
    const thread = service.createThread("agent-one");
    const started = await service.startTurn(thread.id, {
      text: "Initial task",
      model: "provider/default",
    });
    const submissionId = "11111111-1111-4111-8111-111111111111";
    const input = {
      submissionId,
      text: "Use this correction",
      model: "provider/fallback",
    };

    const cancel = vi.spyOn(service, "cancelTurn");
    const first = service.submit(thread.id, input);
    expect(service.submit(thread.id, input)).toEqual(first);
    await waitFor(() => delivered.length === 1);
    expect(first.outcome).toBe("live-input");
    expect(service.store.activeTurn(thread.id)?.id).toBe(started.turn.id);
    expect(cancel).not.toHaveBeenCalled();
    expect(delivered).toEqual([expect.objectContaining({
      id: expect.any(String),
      text: "Use this correction",
      targetTurnId: started.turn.id,
    })]);
    expect(() => service.submit(thread.id, {
      submissionId,
      text: "Conflicting correction",
    })).toThrowError(expect.objectContaining({ code: "submission_conflict" }));

    stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.submission(thread.id, submissionId)).toMatchObject({
      submissionId,
      outcome: "live-input",
      message: { liveInputStatus: "applied" },
    });
    discovered = [];
    await service.refreshAgents();
    expect(service.store.getThread(thread.id)?.canSend).toBe(false);
    expect(service.submit(thread.id, input)).toMatchObject({
      submissionId,
      outcome: "live-input",
      message: { liveInputStatus: "applied" },
    });
    expect(delivered).toHaveLength(1);
    await service.stop();
  });

  it.each([
    { timing: "before", settlement: { status: "requeue", reason: "closed" }, fallback: true },
    { timing: "after", settlement: { status: "requeue", reason: "closed" }, fallback: true },
    { timing: "after", settlement: { status: "unavailable", reason: "inactive" }, fallback: true },
    { timing: "after", settlement: { status: "applied", runId: "fictional-run" }, fallback: false },
    { timing: "after", settlement: { status: "uncertain", reason: "delivery_uncertain" }, fallback: false },
  ])("settles a last-moment Send with $settlement.status $timing the successful finish", async ({ timing, settlement, fallback }) => {
    const turns: Record<string, unknown>[] = [], steers: Record<string, unknown>[] = [];
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let settle!: (value: Record<string, unknown>) => void;
    const receipt = new Promise<Record<string, unknown>>(resolve => { settle = resolve; });
    const service = await createService({ fetchImpl: operatorFetch({
      supportsLiveInput: true,
      supportsLiveInputTargeting: true,
      turns(body) {
        turns.push(body);
        if (turns.length === 1) return new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
        return `${JSON.stringify({ kind: "finish", finalText: "Follow-up complete." })}\n`;
      },
      onLiveInput(_conversationId, body) { steers.push(body); return receipt; },
    }) });
    try {
      const thread = service.createThread("agent-one");
      const initial = await service.startTurn(thread.id, { text: "Choose a folder." });
      const input = { submissionId: randomUUID(), text: "Use the blue folder.\nKeep both copies." };
      const sent = service.submit(thread.id, input);
      expect(sent).toMatchObject({ outcome: "live-input", disposition: "pending", turnId: initial.turn.id });
      expect(service.submit(thread.id, input)).toEqual(sent);
      await waitFor(() => steers.length === 1);
      expect(steers[0]).toMatchObject({ text: input.text, targetTurnId: initial.turn.id });
      const current = () => service.submission(thread.id, input.submissionId);
      if (timing === "before") {
        settle(settlement);
        await waitFor(() => current().disposition === "queued");
        expect(turns).toHaveLength(1);
      }
      stream.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Folder chosen." })}\n`));
      stream.close();
      const complete = () => service.store.getThread(thread.id)?.runState.status === "complete";
      if (timing === "after") {
        await waitFor(complete);
        expect(current().disposition).toBe("pending");
        settle(settlement);
      }
      await waitFor(() => complete() && (fallback ? turns.length === 2 : current().message?.liveInputStatus === settlement.status));
      const final = current();
      expect(service.submit(thread.id, input)).toEqual(final);
      await new Promise<void>(resolve => setImmediate(resolve)); // Let any duplicate dispatch run.
      expect(steers).toHaveLength(1);
      expect(turns.map(body => body.text)).toEqual(fallback ? ["Choose a folder.", input.text] : ["Choose a folder."]);
      expect(service.thread(thread.id).messages.filter(message => message.role === "user")).toHaveLength(2);
      expect(service.store.queuedLiveInputThreadIds()).toEqual([]);
      const followUp = current().message;
      expect(followUp).toMatchObject({ id: sent.messageId, role: "user", parts: [{ type: "text", text: input.text }] });
      if (fallback) {
        expect(followUp?.liveInputStatus).toBeUndefined();
        expect(followUp?.turnId).not.toBe(initial.turn.id);
        expect(followUp?.turnId).toBe(service.store.getThread(thread.id)?.runState.id);
      }
    } finally { settle(settlement); await service.stop(); }
  });

  it("rejects oversized formatted submission text before receipt, turn, or dispatch mutation", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Source prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const sourceMessage = service.thread(thread.id).messages.at(-1)!;
    const submissionId = "44444444-4444-4444-8444-444444444444";
    const input = {
      submissionId,
      text: "x".repeat(199_990),
      quote: { text: "First line", messageId: sourceMessage.id },
    };
    const before = service.thread(thread.id);

    expect(() => service.submit(thread.id, input))
      .toThrowError(expect.objectContaining({ code: "turn_text_too_large", status: 413 }));

    expect(service.store.webSubmission(thread.id, submissionId)).toBeUndefined();
    expect(service.store.activeTurn(thread.id)).toBeUndefined();
    expect(service.thread(thread.id)).toEqual(before);
    expect(turnBodies).toHaveLength(1);

    const existingInput = { ...input, submissionId: "55555555-5555-4555-8555-555555555555" };
    const payloadSha256 = createHash("sha256").update(JSON.stringify({
      text: existingInput.text,
      quote: existingInput.quote,
      attachmentIds: [],
      model: null,
      effort: null,
    })).digest("hex");
    service.store.claimWebSubmission({
      threadId: thread.id,
      submissionId: existingInput.submissionId,
      payloadSha256,
      create: () => ({ outcome: "rejected", reason: "active_attachments_unsupported" }),
    });
    const existingReceipt = service.submission(thread.id, existingInput.submissionId);
    expect(service.submit(thread.id, existingInput)).toEqual(existingReceipt);
    expect(turnBodies).toHaveLength(1);
    await service.stop();
  });

  it("keeps an active-attachment rejection durable and accepts a corrected new-id send", async () => {
    const encoder = new TextEncoder();
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const turns: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        supportsLiveInputTargeting: true,
        onTurn(body) { turns.push(body); },
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { streams.push(controller); },
        }),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    const attachment = service.createUpload({ name: "keep.txt", contentType: "text/plain", sizeBytes: 5 });
    const stored = service.storedAttachment(attachment.id);
    await writeFile(service.store.attachmentPath(stored), "hello", { mode: 0o600 });
    service.completeUpload(attachment.id, 5);
    const rejectedId = "22222222-2222-4222-8222-222222222222";
    const rejectedInput = {
      submissionId: rejectedId,
      text: "Keep this draft",
      attachmentIds: [attachment.id],
    };

    const rejected = service.submit(thread.id, rejectedInput);
    expect(rejected).toMatchObject({
      outcome: "rejected",
      reason: "active_attachments_unsupported",
    });

    expect(service.submit(thread.id, rejectedInput)).toEqual(rejected);
    expect(service.submission(thread.id, rejectedId)).toEqual(rejected);
    expect(service.submit(thread.id, rejectedInput)).toEqual(rejected);
    expect(service.thread(thread.id).messages).toHaveLength(2);

    await waitFor(() => streams.length === 1);
    streams[0]?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    streams[0]?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(service.submission(thread.id, rejectedId)).toEqual(rejected);

    const corrected = service.submit(thread.id, {
      submissionId: "33333333-3333-4333-8333-333333333333",
      text: "Send after completion",
      attachmentIds: [attachment.id],
    });
    expect(corrected.outcome).toBe("turn");
    await waitFor(() => turns.length === 2 && streams.length === 2);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.attachments).toEqual([{
      kind: "document",
      mimeType: "text/plain",
      data: "aGVsbG8=",
      name: "keep.txt",
      sizeBytes: 5,
    }]);
    streams[1]?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Corrected done" })}\n`));
    streams[1]?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    await service.stop();
  });

  it.each([
    ["explicit uncertainty", async () => ({ status: "uncertain", reason: "delivery_uncertain" })],
    ["rejected settlement", async () => { throw new Error("connection ended after dispatch"); }],
  ])("does not retry live input after %s", async (_label, onLiveInput) => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turns: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        onTurn(body) { turns.push(body); },
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`));
          },
        }),
        onLiveInput,
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    const receipt = service.submitLiveInput(thread.id, "Do not duplicate this");

    await waitFor(() => service.store.getMessage(receipt.message.id)?.liveInputStatus === "uncertain");
    expect(service.store.queuedLiveInputThreadIds()).toEqual([]);
    expect(turns).toHaveLength(1);

    stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
    stream?.close();
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(turns).toHaveLength(1);
    await service.stop();
  });

  it("bounds stalled human steers only after their turn settles and clears settled receipts' grace timers", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const pending = new Map<string, { signal: AbortSignal; settle: (result: Response) => void }>();
    const fetchImpl = operatorFetch({ supportsLiveInput: true, turns: () => new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`)); },
    }) });
    const service = await createService({ fetchImpl: (async (url, init) => {
      if (!String(url).endsWith("/live-input")) return fetchImpl(url, init);
      const id = (JSON.parse(String(init?.body)) as { id: string }).id;
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        pending.set(id, { signal, settle: resolve });
      });
    }) as typeof fetch });
    const realSetTimeout = globalThis.setTimeout;
    const timers: Array<{ callback: () => void; handle: ReturnType<typeof setTimeout> }> = [];
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      const handle = realSetTimeout(callback, delay);
      if (delay === SETTLED_TURN_LIVE_INPUT_GRACE_MS) timers.push({ callback, handle });
      return handle;
    }) as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Initial task" });
      const stuck = service.submitLiveInput(thread.id, "Steer one");
      const delivered = service.submitLiveInput(thread.id, "Steer two");
      await waitFor(() => pending.size === 2);
      expect(timers).toHaveLength(0);
      expect([...pending.values()].every((entry) => !entry.signal.aborted)).toBe(true);
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
      stream?.close();
      await waitFor(() => timers.length === 2);
      expect([...pending.values()].every((entry) => !entry.signal.aborted)).toBe(true);
      const [stuckId, deliveredId] = [...pending.keys()];
      pending.get(deliveredId!)?.settle(Response.json({ status: "applied", runId: "run-1" }));
      await waitFor(() => service.store.getMessage(delivered.message.id)?.liveInputStatus === "applied");
      expect(clearSpy).toHaveBeenCalledWith(timers[1]?.handle);
      timers[0]!.callback();
      await waitFor(() => service.store.getMessage(stuck.message.id)?.liveInputStatus === "uncertain");
      expect(service.store.storedLiveInput(stuckId!)).toBeUndefined();
      expect(service.store.queuedLiveInputThreadIds()).toEqual([]);
    } finally {
      timeoutSpy.mockRestore();
      clearSpy.mockRestore();
      try { stream?.close(); } catch { /* Already closed. */ }
      await service.stop();
    }
  });

  it("announces an uncertain steer recovered by the running turn's receipt", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let dispatchedId: string | undefined;
    const events: Array<{ type: string; payload?: unknown }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({ start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`));
        } }),
        onLiveInput(_conversationId, body) {
          dispatchedId = body.id as string;
          throw new Error("response lost after dispatch");
        },
      }),
    });
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Initial task" });
      const receipt = service.submitLiveInput(thread.id, "Use the API instead");
      await waitFor(() => service.store.getMessage(receipt.message.id)?.liveInputStatus === "uncertain");
      const turnId = service.store.activeTurn(thread.id)?.id;
      const id = dispatchedId!;
      events.length = 0;
      for (const type of ["tool_call_started", "tool_call_completed"]) {
        stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "event", event: {
          type, id: `live-input:${id}`, name: "↪️ Steered: guide",
          metadata: { liveInput: true, synthetic: true, inputId: id },
        } })}\n`));
      }
      await waitFor(() => service.store.getMessage(receipt.message.id)?.liveInputStatus === "applied");
      expect(service.store.getMessage(receipt.message.id)?.turnId).toBe(turnId);
      expect(service.thread(thread.id).messages.find((message) => message.id === receipt.message.id)?.liveInputStatus).toBe("applied");
      const assistant = service.thread(thread.id).messages.find((message) => message.turnId === turnId && message.role === "assistant");
      expect(assistant?.parts).toContainEqual(expect.objectContaining({
        type: "steer", inputId: id, messageId: receipt.message.id,
      }));
      expect(assistant?.parts.filter((part) => part.type === "tool-call")).toEqual([]);
      expect(events).toContainEqual(expect.objectContaining({
        type: "message.changed", payload: expect.objectContaining({ messageId: receipt.message.id }),
      }));
      expect(events.some((event) => event.type === "threads.changed")).toBe(true);
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    } finally {
      unsubscribe();
      try { stream?.close(); } catch { /* Already closed. */ }
      await service.stop();
    }
  });

  it.each(["error", "uncertain", "applied"])("keeps a pending receipt applied after late HTTP %s without duplicate events", async (outcome) => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let settle!: (response: Response) => void;
    let reject!: (error: Error) => void;
    let inputId: string | undefined;
    const fetchImpl = operatorFetch({ supportsLiveInput: true, turns: () => new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; controller.enqueue(encoder.encode(`${JSON.stringify({ kind: "status", text: "working" })}\n`)); },
    }) });
    const service = await createService({ fetchImpl: (async (url, init) => {
      if (!String(url).endsWith("/live-input")) return fetchImpl(url, init);
      inputId = (JSON.parse(String(init?.body)) as { id: string }).id;
      return new Promise<Response>((resolve, fail) => { settle = resolve; reject = fail; });
    }) as typeof fetch });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Initial task" });
      const receipt = service.submitLiveInput(thread.id, "Use the API instead");
      await waitFor(() => inputId !== undefined);
      events.length = 0;
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "event", event: {
        type: "tool_call_started", id: `live-input:${inputId}`, name: "↪️ Steered: guide",
        metadata: { liveInput: true, synthetic: true, inputId },
      } })}\n`));
      await waitFor(() => service.store.getMessage(receipt.message.id)?.liveInputStatus === "applied");
      expect(service.store.storedLiveInput(inputId!)).toBeUndefined();
      expect(events.filter((event) => event.type === "message.changed"
        && (event.payload as { messageId?: string }).messageId === receipt.message.id)).toHaveLength(1);
      expect(events.filter((event) => event.type === "threads.changed")).toHaveLength(1);
      events.length = 0;
      if (outcome === "error") reject(new Error("response lost"));
      else settle(Response.json(outcome === "applied" ? { status: "applied", runId: "run-1" }
        : { status: "uncertain", reason: "delivery_uncertain" }));
      await waitFor(() => (service as unknown as { activeLiveInputs: Map<string, unknown> }).activeLiveInputs.size === 0);
      expect(service.store.getMessage(receipt.message.id)?.liveInputStatus).toBe("applied");
      expect(events.filter((event) => event.type === "message.changed" || event.type === "threads.changed")).toEqual([]);
    } finally {
      unsubscribe();
      try { stream?.close(); } catch { /* Already closed. */ }
      await service.stop();
    }
  });

  it("persists dispatched live input as uncertain before the shutdown abort cut-point", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    let turnStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let resolveLiveInput: ((result: Record<string, unknown>) => void) | undefined;
    const service = await createService({
      stateDir,
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { turnStream = controller; },
        }),
        onLiveInput() {
          return new Promise<Record<string, unknown>>((resolve) => { resolveLiveInput = resolve; });
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    await waitFor(() => turnStream !== undefined);
    const receipt = service.submitLiveInput(thread.id, "Do not replay after shutdown");
    await waitFor(() => resolveLiveInput !== undefined);

    const internals = service as unknown as {
      readonly activeTurns: Map<string, { readonly completion: Promise<void> }>;
      readonly activeLiveInputs: Map<string, {
        readonly controller: AbortController;
        readonly completion: Promise<void>;
      }>;
      readonly pushDispatcher: { stopAndDrain(timeoutMs: number): Promise<void> };
    };
    const turnCompletion = [...internals.activeTurns.values()][0]?.completion;
    const live = [...internals.activeLiveInputs.values()][0];
    expect(live).toBeDefined();
    const crash = new Error("simulated crash immediately before live-input abort");
    let statusAtAbort: string | undefined;
    live!.controller.abort = () => {
      statusAtAbort = service.store.getMessage(receipt.message.id)?.liveInputStatus;
      throw crash;
    };

    await expect(service.stop()).rejects.toBe(crash);
    turnStream?.error(new Error("simulated process death"));
    if (turnCompletion !== undefined) await Promise.allSettled([turnCompletion]);
    await internals.pushDispatcher.stopAndDrain(5_000);
    service.store.close();

    const reopened = await WebStore.open({ stateDir });
    const recoveredStatus = reopened.getMessage(receipt.message.id)?.liveInputStatus;
    const queuedThreads = reopened.queuedLiveInputThreadIds();
    reopened.close();
    await (service as unknown as { readonly lease: { release(): Promise<void> } }).lease.release();
    resolveLiveInput?.({ status: "uncertain", reason: "delivery_uncertain" });
    if (live !== undefined) await Promise.allSettled([live.completion]);

    expect(statusAtAbort).toBe("uncertain");
    expect(recoveredStatus).toBe("uncertain");
    expect(queuedThreads).toEqual([]);
  });

  it("promotes idle live input exactly once with the thread's captured route", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    const thread = service.createThread("agent-one");
    service.patchThread(thread.id, { model: "provider/fallback", effort: "high" });

    const receipt = service.submitLiveInput(thread.id, "Run this from an idle projection");
    expect(receipt).toMatchObject({ disposition: "queued", message: { liveInputStatus: "queued" } });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    expect(turnBodies).toHaveLength(1);
    expect(turnBodies[0]).toMatchObject({
      text: "Run this from an idle projection",
      metadata: { web: { model: "provider/fallback", effort: "high" } },
    });
    expect(service.thread(thread.id).messages.find((message) => message.id === receipt.message.id))
      .toMatchObject({
        role: "user",
        turnId: expect.any(String),
        parts: [{ type: "text", text: "Run this from an idle projection" }],
      });
    expect(service.thread(thread.id).messages.find((message) => message.id === receipt.message.id)?.liveInputStatus)
      .toBeUndefined();
    await service.stop();
  });

  it("queues a follow-up as the next turn when the active operator lacks live input", async () => {
    const encoder = new TextEncoder();
    let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    let turnCount = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: false,
        onTurn(body) { turnBodies.push(body); },
        turns: () => {
          turnCount += 1;
          if (turnCount === 1) {
            return new ReadableStream<Uint8Array>({
              start(controller) { firstStream = controller; },
            });
          }
          return `${JSON.stringify({ kind: "finish", finalText: "Follow-up done" })}\n`;
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    const receipt = service.submitLiveInput(thread.id, "Run this immediately after");
    expect(receipt).toMatchObject({ disposition: "queued", message: { liveInputStatus: "queued" } });

    await waitFor(() => firstStream !== undefined);
    firstStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Initial done" })}\n`));
    firstStream?.close();
    await waitFor(() => turnBodies.length === 2);
    await waitFor(() => service.thread(thread.id).messages.filter((message) => message.role === "assistant").length === 2
      && service.store.getThread(thread.id)?.runState.status === "complete");
    expect(turnBodies.map((body) => body.text)).toEqual(["Initial task", "Run this immediately after"]);
    expect(service.thread(thread.id).messages.find((message) => message.id === receipt.message.id))
      .toMatchObject({ role: "user", parts: [{ type: "text", text: "Run this immediately after" }] });
    await service.stop();
  });

  it("sends a formatted blockquote upstream while preserving the authored message and quote", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Source prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const sourceMessage = service.thread(thread.id).messages.at(-1)!;

    await service.startTurn(thread.id, {
      text: "Please expand.",
      quote: { text: "First line\nSecond line", messageId: sourceMessage.id },
    });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    expect(turnBodies.at(-1)?.text).toBe(
      "Quoted context:\n> First line\n> Second line\n\nPlease expand.",
    );
    expect(service.thread(thread.id).messages.at(-2)).toMatchObject({
      quote: { text: "First line\nSecond line", messageId: sourceMessage.id },
      parts: [{ type: "text", text: "Please expand." }],
    });
    await expect(service.startTurn(thread.id, {
      text: "x".repeat(199_990),
      quote: { text: "First line", messageId: sourceMessage.id },
    })).rejects.toMatchObject({ code: "turn_text_too_large", status: 413 });
    expect(turnBodies).toHaveLength(2);
    await service.stop();
  });

  it("persists an internal stream-storage failure as failed rather than cancelled", async () => {
    const service = await createService();
    const thread = service.createThread("agent-one");
    vi.spyOn(service.store, "applyStreamFrames").mockImplementationOnce(() => {
      throw new Error("disk unavailable");
    });

    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status !== "running");
    expect(service.store.getThread(thread.id)?.runState).toMatchObject({
      status: "failed",
      error: { message: "disk unavailable" },
    });
    expect(service.thread(thread.id).messages.at(-1)?.status).toBe("failed");
    await service.stop();
  });

  it("supports attachment-only turns without duplicating decoded text on the wire", async () => {
    let turnBody: Record<string, unknown> | undefined;
    const service = await createService({ fetchImpl: operatorFetch({ onTurn(body) { turnBody = body; } }) });
    const thread = service.createThread("agent-one");
    const attachment = service.createUpload({ name: "notes.txt", contentType: "text/plain", sizeBytes: 5 });
    const stored = service.storedAttachment(attachment.id);
    await writeFile(service.store.attachmentPath(stored), "hello", { mode: 0o600 });
    service.completeUpload(attachment.id, 5);

    await service.startTurn(thread.id, { text: "", attachmentIds: [attachment.id] });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    expect(turnBody).toMatchObject({ client: "web", text: "" });
    expect(turnBody?.attachments).toEqual([{
      kind: "document", mimeType: "text/plain", data: "aGVsbG8=", name: "notes.txt", sizeBytes: 5,
    }]);
    expect(service.thread(thread.id).messages[0]?.attachments[0]?.contentUrl).toBe(`/api/v1/uploads/${attachment.id}/content`);
    await service.stop();
  });

  it.each(["user-stop", "client-disconnect", "client-reconnect", "api"] as const)("persists %s cancellation before aborting the upstream turn", async (origin) => {
    let cancelSettled = false;
    let turnAbortReason: unknown;
    let turnAbortedAfterCancel = false;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return operatorFetch()(input, init);
      if (url.endsWith("/cancel")) {
        await Promise.resolve();
        cancelSettled = true;
        return Response.json({ cancelled: true }, { status: 202 });
      }
      if (url.endsWith("/v1/turns")) {
        if (init?.signal?.aborted === true) throw init.signal.reason;
        return new Promise<Response>((_resolvePromise, reject) => {
          init?.signal?.addEventListener("abort", () => {
            turnAbortReason = init.signal?.reason;
            turnAbortedAfterCancel = cancelSettled;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "wait" });
    await service.cancelTurn(thread.id, origin);
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "cancelled");
    expect(service.thread(thread.id).messages.at(-1)?.status).toBe("cancelled");
    expect(isChannelUserCancelReason(turnAbortReason)).toBe(true);
    if (!isChannelUserCancelReason(turnAbortReason)) throw new Error("Expected a branded Web cancellation reason.");
    expect(turnAbortReason.channel).toBe("Web");
    expect(turnAbortedAfterCancel).toBe(true);
    expect(service.thread(thread.id).thread.runState.cancelOrigin).toBe(origin);
    await service.stop();
  });

  it("keeps web-service shutdown cancellation unbranded", async () => {
    let turnAbortReason: unknown;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return operatorFetch()(input, init);
      if (url.endsWith("/v1/turns")) {
        if (init?.signal?.aborted === true) {
          turnAbortReason = init.signal.reason;
          throw init.signal.reason;
        }
        return new Promise<Response>((_resolvePromise, reject) => {
          init?.signal?.addEventListener("abort", () => {
            turnAbortReason = init.signal?.reason;
            reject(init.signal?.reason);
          }, { once: true });
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "wait" });

    await service.stop();

    expect(turnAbortReason).toMatchObject({ name: "WebTurnCancellation", kind: "shutdown" });
    expect(isChannelUserCancelReason(turnAbortReason)).toBe(false);
  });

  it("proxies the agent model catalog, forwarding bounded params and seeding tier-2 admission", async () => {
    const requests: string[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        modelsPage: {
          models: [
            { id: "onlycatalog", name: "Catalog Only", provider: "provider", providerLabel: "Provider" },
          ],
          truncated: true,
        },
        onModelsRequest: (url) => { requests.push(url); },
      }),
    });
    const thread = service.createThread("agent-one");
    await expect(service.startTurn(thread.id, { text: "proto", model: "onlycatalog" })).rejects.toMatchObject({ code: "invalid_model" });

    const page = await service.agentModels("agent-one", { provider: "provider", q: "catalog", cursor: "w1", limit: 77 });
    expect(page).toEqual({
      models: [{ id: "onlycatalog", name: "Catalog Only", provider: "provider", providerLabel: "Provider" }],
      truncated: true,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("provider=provider");
    expect(requests[0]).toContain("q=catalog");
    expect(requests[0]).toContain("cursor=w1");
    expect(requests[0]).toContain("limit=77");

    const admitted = service.createThread("agent-one");
    await expect(service.startTurn(admitted.id, { text: "catalog", model: "onlycatalog" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });


  it("carries the agent's advertised providers through to the bootstrap summary", async () => {
    // The gap this covers: `/v1/info.providers` was parsed nowhere, so the
    // console never learned which providers existed. The selector's chips and
    // groups are built from that list, so a provider declared purely to widen
    // selection was unreachable -- its catalog page could never be requested.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        providers: [
          { id: "provider", label: "Provider", modelCount: 2, source: "builtin", configured: true },
          { id: "anthropic", label: "Anthropic", modelCount: 13, source: "builtin", configured: true },
          { id: "bad", modelCount: 1, source: "builtin" },
          { label: "no id", modelCount: 1, source: "builtin" },
        ],
        capabilities: { attachments: true },
      });
      return operatorFetch()(input, init);
    }) as typeof fetch;

    const service = await createService({ fetchImpl });
    const summary = (await service.bootstrap()).agents[0];
    expect(summary?.providers?.map((provider) => provider.id))
      .toEqual(["provider", "anthropic", "bad"]);
    // A missing label falls back to the id rather than dropping the provider,
    // and a malformed entry is skipped instead of throwing -- a throw here
    // becomes a 500 for the whole /v1/info response and shows the agent offline.
    expect(summary?.providers?.find((provider) => provider.id === "bad")?.label).toBe("bad");
  });

  it("accepts efforts for a catalog-widened model the shortlist never described", async () => {
    // `modelOptions` covers only the configured shortlist, so a model reached
    // through the catalog had no entry and every effort the selector offered
    // for it came back 400 invalid_effort.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: [{ id: "widened", name: "Widened", provider: "anthropic", providerLabel: "Anthropic" }],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    await service.agentModels("agent-one", { provider: "anthropic", limit: 50 });

    // The shortlist model keeps its narrow advertised ladder.
    const narrow = service.createThread("agent-one");
    await expect(service.startTurn(narrow.id, { text: "narrow", model: "provider/default", effort: "max" }))
      .rejects.toMatchObject({ code: "invalid_effort" });

    // A catalog model the shortlist never described accepts the global ladder.
    const widened = service.createThread("agent-one");
    await expect(service.startTurn(widened.id, { text: "widened", model: "anthropic:widened", effort: "high" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("judges a catalog model's effort against the ladder its own page advertised", async () => {
    // The page carries reasoning metadata that tier-2 admission threw away --
    // it kept only the reference -- so effort validation had nothing to judge
    // against and forwarded a grade the model does not support in the turn.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: [
            {
              id: "graded",
              name: "Graded",
              provider: "anthropic",
              providerLabel: "Anthropic",
              reasoning: true,
              effortLevels: ["low", "high"],
            },
            {
              id: "instant",
              name: "Instant",
              provider: "anthropic",
              providerLabel: "Anthropic",
              reasoning: false,
            },
            { id: "quiet", name: "Quiet", provider: "anthropic", providerLabel: "Anthropic" },
          ],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    await service.agentModels("agent-one", { provider: "anthropic", limit: 50 });

    // An advertised grade still starts, addressed by the canonical reference
    // every selection surface speaks.
    const graded = service.createThread("agent-one");
    await expect(service.startTurn(graded.id, { text: "graded", model: "anthropic:graded", effort: "high" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    // A grade the page did not list is rejected instead of forwarded.
    const ungraded = service.createThread("agent-one");
    await expect(service.startTurn(ungraded.id, { text: "ungraded", model: "anthropic:graded", effort: "ultra" }))
      .rejects.toMatchObject({ code: "invalid_effort" });

    // A non-reasoning catalog model takes no effort at all.
    const instant = service.createThread("agent-one");
    await expect(service.startTurn(instant.id, { text: "instant", model: "anthropic:instant", effort: "low" }))
      .rejects.toMatchObject({ code: "invalid_effort" });

    // A page that advertised no reasoning metadata keeps the permissive floor:
    // silence is not a claim that the model rejects every grade.
    const quiet = service.createThread("agent-one");
    await expect(service.startTurn(quiet.id, { text: "quiet", model: "anthropic:quiet", effort: "ultra" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("applies a conditional run-config patch only while the conversation has no override", async () => {
    // The console adopts a browser-local override into the thread exactly once,
    // and it decides to on a projection it read a round trip earlier. Another
    // tab (or another device) can set a real override in that window, and an
    // unconditional write then makes the adopting tab's stale value final.
    // Only the server can rule on it, so the write carries the precondition.
    const service = await createService({});
    const thread = service.createThread("agent-one");

    expect(service.patchThread(thread.id, { model: "anthropic:opus-5", ifRunConfigUnset: true }))
      .toMatchObject({ runModel: "anthropic:opus-5", runEffort: null });

    // A second adopter finds the conversation already configured: nothing is
    // written, and it is handed the value that won so it can adopt it.
    const contested = service.patchThread(thread.id, {
      model: "anthropic:sonnet-5",
      effort: "high",
      ifRunConfigUnset: true,
    });
    expect(contested).toMatchObject({ runModel: "anthropic:opus-5", runEffort: null });
    expect(service.thread(thread.id)?.thread)
      .toMatchObject({ runModel: "anthropic:opus-5", runEffort: null });

    // The operator's own writes are unconditional and still replace it.
    expect(service.patchThread(thread.id, { model: "anthropic:sonnet-5" }))
      .toMatchObject({ runModel: "anthropic:sonnet-5" });

    // A cleared conversation is adoptable again, so the precondition cannot
    // permanently lock the legacy path out.
    service.patchThread(thread.id, { model: null, effort: null });
    expect(service.patchThread(thread.id, { effort: "low", ifRunConfigUnset: true }))
      .toMatchObject({ runModel: null, runEffort: "low" });

    expect(() => service.patchThread("missing-thread", { model: "x", ifRunConfigUnset: true }))
      .toThrowError(/not found/iu);
    await service.stop();
  });

  it("drops catalog metadata that belonged to a replaced generation of the agent", async () => {
    // A source id is stable across restarts by design, so it cannot scope what
    // the running process told us. Reconfigure an agent and restart it and the
    // NEW process advertises a different catalog under the SAME id -- and the
    // old generation's ladder went on rejecting grades the running agent
    // accepts, with no way to clear it short of restarting the console.
    let generation = 1;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: generation === 1
            ? [
                {
                  id: "evolving",
                  name: "Evolving",
                  provider: "localx",
                  providerLabel: "Local X",
                  reasoning: true,
                  effortLevels: ["low"],
                },
                { id: "retired", name: "Retired", provider: "localx", providerLabel: "Local X" },
              ]
            : [{ id: "evolving", name: "Evolving", provider: "localx", providerLabel: "Local X" }],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;

    const first = fakeDiscoveredAgent();
    const second = fakeDiscoveredAgent({
      baseUrl: "http://127.0.0.1:45124/gui",
      source: { ...first.source, pid: 456, startedAt: "2026-07-18T08:00:00.000Z" },
    });
    let discovered = [first];
    const service = await createService({
      fetchImpl,
      discoverImpl: async () => discovered,
    });
    await service.agentModels("agent-one", { provider: "localx", limit: 50 });

    const stale = service.createThread("agent-one");
    await expect(service.startTurn(stale.id, { text: "gen1", model: "localx:evolving", effort: "high" }))
      .rejects.toMatchObject({ code: "invalid_effort" });

    generation = 2;
    discovered = [second];
    await service.refreshAgents();

    // Generation 1's admissions are gone with it: a bare id the new page never
    // served fails the syntactic floor and is no longer selectable.
    const retired = service.createThread("agent-one");
    await expect(service.startTurn(retired.id, { text: "retired", model: "retired" }))
      .rejects.toMatchObject({ code: "invalid_model" });

    // And generation 2's silence about `evolving` restores the permissive
    // floor rather than inheriting generation 1's low-only ladder.
    await service.agentModels("agent-one", { provider: "localx", limit: 50 });
    const fresh = service.createThread("agent-one");
    await expect(service.startTurn(fresh.id, { text: "gen2", model: "localx:evolving", effort: "high" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    // A source discovery stops reporting takes its refs with it, so a retired
    // agent cannot hold them for the life of the console process. The bare id
    // proves it: nothing but the cache ever admitted that one.
    const bare = service.createThread("agent-one");
    await expect(service.startTurn(bare.id, { text: "bare", model: "evolving" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    discovered = [];
    await service.refreshAgents();
    discovered = [second];
    await service.refreshAgents();
    const readmitted = service.createThread("agent-one");
    await expect(service.startTurn(readmitted.id, { text: "bare", model: "evolving" }))
      .rejects.toMatchObject({ code: "invalid_model" });
    await service.stop();
  });

  it("never admits a page fetched under one generation into the generation that replaced it", async () => {
    // The page is proxied across an await. A discovery refresh can retire this
    // agent's generation inside that window, and keyed by source id alone the
    // reply -- from a process that no longer exists -- was written straight
    // into the freshly reconciled map, where `source: "page"` overwrites
    // unconditionally. Generation 1's ladder then judged generation 2's turns.
    let heldModelsPage: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { heldModelsPage = resolve; });
    let modelPages = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        modelPages += 1;
        if (modelPages === 1) await held;
        return Response.json({
          models: [{
            id: "strict",
            name: "Strict",
            provider: "localx",
            providerLabel: "Local X",
            reasoning: true,
            effortLevels: ["low"],
          }],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;

    const first = fakeDiscoveredAgent();
    const second = fakeDiscoveredAgent({
      baseUrl: "http://127.0.0.1:45124/gui",
      source: { ...first.source, pid: 456, startedAt: "2026-07-18T08:00:00.000Z" },
    });
    let discovered = [first];
    const service = await createService({ fetchImpl, discoverImpl: async () => discovered });

    const stalePage = service.agentModels("agent-one", { provider: "localx", limit: 50 });
    await waitFor(() => modelPages === 1);
    discovered = [second];
    await service.refreshAgents();
    heldModelsPage?.();
    await stalePage;

    // Generation 2 has said nothing about `localx:strict`, so the permissive
    // floor applies. If generation 1's page were admitted here, its low-only
    // ladder would reject the grade the running agent accepts.
    const contaminated = service.createThread("agent-one");
    await expect(service.startTurn(contaminated.id, {
      text: "gen2",
      model: "localx:strict",
      effort: "high",
    })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    // The other half of the invariant: a page fetched WITHIN generation 2 is
    // still admitted, so this is dropping stale writes rather than all of them.
    await service.agentModels("agent-one", { provider: "localx", limit: 50 });
    const current = service.createThread("agent-one");
    await expect(service.startTurn(current.id, {
      text: "gen2-fresh",
      model: "localx:strict",
      effort: "high",
    })).rejects.toMatchObject({ code: "invalid_effort" });
    await expect(service.startTurn(current.id, {
      text: "gen2-fresh",
      model: "localx:strict",
      effort: "low",
    })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("judges a blank selection against the route the picker offers for it", async () => {
    // A payload that advertises a shortlist but no default. The browser fell
    // back to `models[0]` while this stopped at `defaultModel` and judged
    // against the global ladder, so the picker offered no grade at all while
    // the server accepted every one of them.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        models: ["local:ungraded", "local:graded"],
        modelOptions: {
          "local:ungraded": { reasoning: false },
          "local:graded": { reasoning: true, effortLevels: ["low"] },
        },
        capabilities: { attachments: true },
      });
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });

    const blank = service.createThread("agent-one");
    await expect(service.startTurn(blank.id, { text: "blank", effort: "high" }))
      .rejects.toMatchObject({ code: "invalid_effort" });
    // And the explicit route still governs itself.
    await expect(service.startTurn(blank.id, { text: "explicit", model: "local:graded", effort: "low" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("attributes a blank selection to the first advertised route when the agent omits its default", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const fallbackFetch = operatorFetch({
      onTurn(body) { turnBodies.push(body); },
      turns: () => [
        JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "local:ungraded" } } }),
        JSON.stringify({ kind: "event", event: { type: "provider_status", kind: "failover_started", from: "local:ungraded", to: "local:graded", attemptIndex: 1, reason: "overloaded" } }),
        JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "local:graded" } } }),
        JSON.stringify({ kind: "event", event: { type: "provider_status", kind: "failover_completed", attemptIndex: 1, model: "local:graded" } }),
        JSON.stringify({ kind: "finish", finalText: "Recovered", metadata: { runtime: { model: "local:graded" } } }),
        "",
      ].join("\n"),
    });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        models: ["local:ungraded", "local:graded"],
        modelOptions: {
          "local:ungraded": { reasoning: false },
          "local:graded": { reasoning: true, effortLevels: ["low"] },
        },
        capabilities: { attachments: true },
      });
      return fallbackFetch(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });

    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "fallback" });
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    expect(turnBodies).toHaveLength(1);
    const metadata = turnBodies[0]?.metadata as {
      readonly web?: Readonly<Record<string, unknown>>;
      readonly tui?: Readonly<Record<string, unknown>>;
    };
    expect(metadata.web).not.toHaveProperty("model");
    expect(metadata.tui).not.toHaveProperty("model");
    expect(service.thread(thread.id).messages.at(-1)?.attribution).toMatchObject({
      requested: { model: "local:ungraded" },
      attempted: { model: "local:graded" },
      executed: { model: "local:graded" },
      disposition: "fallback",
      transitions: [{ from: "local:ungraded", to: "local:graded", reason: "overloaded" }],
    });
    await service.stop();
  });

  it("leaves a lost conditional patch entirely without effect", async () => {
    // The loser must write nothing and announce nothing: an event for a write
    // that did not happen makes every other tab refetch a thread that has not
    // moved, and a revision bump makes it look as if it had.
    const service = await createService({});
    const thread = service.createThread("agent-one");
    // Effort-only, which the precondition has to cover as much as a model.
    service.patchThread(thread.id, { effort: "low" });
    const before = service.thread(thread.id)?.thread;

    const events: string[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event.type); });
    const refused = service.patchThread(thread.id, {
      model: "anthropic:opus-5",
      effort: "high",
      ifRunConfigUnset: true,
    });
    unsubscribe();

    expect(refused).toMatchObject({ runModel: null, runEffort: "low" });
    expect(service.thread(thread.id)?.thread).toEqual(before);
    expect(service.thread(thread.id)?.thread.revision).toBe(before?.revision);
    expect(events).toEqual([]);
    await service.stop();
  });

  it("lets a re-fetched page replace the ladder an earlier page advertised", async () => {
    // Within one generation the newest page is the live word on what it
    // serves. Refusing to replace known metadata with later silence pinned the
    // first page's ladder for the life of the process.
    let graded = true;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: [{
            id: "shifting",
            name: "Shifting",
            provider: "localx",
            providerLabel: "Local X",
            ...(graded ? { reasoning: true, effortLevels: ["low"] } : {}),
          }],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    await service.agentModels("agent-one", { provider: "localx", limit: 50 });
    const narrow = service.createThread("agent-one");
    await expect(service.startTurn(narrow.id, { text: "narrow", model: "localx:shifting", effort: "high" }))
      .rejects.toMatchObject({ code: "invalid_effort" });

    graded = false;
    await service.agentModels("agent-one", { provider: "localx", limit: 50 });
    const widened = service.createThread("agent-one");
    await expect(service.startTurn(widened.id, { text: "widened", model: "localx:shifting", effort: "high" }))
      .resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("applies the thread's persisted override to a turn that omits model and effort", async () => {
    // The override is server state, so a turn this server starts -- a
    // process-job follow-up, any assistant-owned wake -- must honour the
    // selection made in that conversation rather than the agent default.
    const service = await createService({});
    const thread = service.createThread("agent-one");
    service.patchThread(thread.id, { model: "anthropic:claude-sonnet-5", effort: "high" });

    await service.startTurn(thread.id, { text: "no explicit model" });
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    const stored = service.store.getThread(thread.id);
    expect(stored?.runModel).toBe("anthropic:claude-sonnet-5");
    expect(stored?.runEffort).toBe("high");
    await service.stop();
  });

  it("keeps the syntactic floor no looser than the runtime parser", async () => {
    const service = await createService({});
    for (const model of ["bad provider:model", "UPPER:model", "provider: model", "provider:  "]) {
      const thread = service.createThread("agent-one");
      await expect(service.startTurn(thread.id, { text: "floor", model }))
        .rejects.toMatchObject({ code: "invalid_model" });
    }
    await service.stop();
  });

  it("validates model selection across shortlist, catalog cache, and provider-prefix tiers", async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low", "medium", "high"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: [
            { id: "provider/catalog-widened", name: "Widened", provider: "provider", providerLabel: "Provider" },
            { id: "catalogonly", name: "Catalog Only", provider: "provider", providerLabel: "Provider" },
          ],
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });

    // Tier 1: the configured shortlist is unchanged and always allowed.
    const shortlist = service.createThread("agent-one");
    await expect(service.startTurn(shortlist.id, { text: "tier1", model: "provider/default" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    // Tier 3: a well-formed but never-seen provider ref passes the floor.
    const floor = service.createThread("agent-one");
    await expect(service.startTurn(floor.id, { text: "floor", model: "anthropic:claude-sonnet-5" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);

    // Before any catalog proxy the cache-only model is rejected (no shortlist
    // entry, no cache entry, and no colon for the floor).
    const proto = service.createThread("agent-one");
    await expect(service.startTurn(proto.id, { text: "proto", model: "catalogonly" })).rejects.toMatchObject({ code: "invalid_model" });

    const page = await service.agentModels("agent-one", { limit: 50 });
    expect(page.models.map((model) => model.id)).toEqual(["provider/catalog-widened", "catalogonly"]);

    // Tier 2: both proxied models are now selectable, including the no-colon
    // one that only the catalog cache can have admitted.
    const widened = service.createThread("agent-one");
    await expect(service.startTurn(widened.id, { text: "catalog", model: "provider/catalog-widened" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    const cacheOnly = service.createThread("agent-one");
    await expect(service.startTurn(cacheOnly.id, { text: "cache", model: "catalogonly" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("rejects malformed provider-prefix refs that cannot reach any validation tier", async () => {
    const service = await createService({});
    for (const model of ["no-colon", ":leading", "trailing:", ""]) {
      const thread = service.createThread("agent-one");
      await expect(service.startTurn(thread.id, { text: `model ${model}`, model })).rejects.toMatchObject({ code: "invalid_model" });
    }
    await service.stop();
  });

  it("evicts the oldest catalog-admitted model at the 2048 cap and keeps the newest", async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "provider/default",
        models: ["provider/default"],
        modelOptions: { "provider/default": { effortLevels: ["low", "high"], reasoning: true } },
        capabilities: { attachments: true },
      });
      if (/\/v1\/models(?:\?|$)/u.test(url)) {
        return Response.json({
          models: Array.from({ length: 2_049 }, (_, index) => ({
            id: `pmodel-${String(index)}`,
            name: `Model ${String(index)}`,
            provider: "provider",
            providerLabel: "Provider",
          })),
          truncated: false,
        });
      }
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const page = await service.agentModels("agent-one", { limit: 200 });
    expect(page.models).toHaveLength(2_049);

    const newest = service.createThread("agent-one");
    await expect(service.startTurn(newest.id, { text: "newest", model: "pmodel-2048" })).resolves.toBeDefined();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    const evicted = service.createThread("agent-one");
    await expect(service.startTurn(evicted.id, { text: "evicted", model: "pmodel-0" })).rejects.toMatchObject({ code: "invalid_model" });
    await service.stop();
  });

  it("keeps thread selection read-only and validates advertised model/effort semantics", async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({
        schema: 1,
        model: "cloud",
        models: ["cloud", "toggle", "graded", "none"],
        modelOptions: {
          cloud: { reasoning: true },
          toggle: { reasoning: true, reasoningMode: "toggle" },
          graded: { reasoning: true, reasoningMode: "effort", effortLevels: ["low", "high"] },
          none: { reasoning: false, reasoningMode: "none" },
        },
        capabilities: { attachments: true },
      });
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const one = service.createThread("agent-one");
    const two = service.createThread("agent-one");
    service.thread(one.id);
    expect((await service.bootstrap()).currentThreadId).toBe(two.id);

    const cloud = service.createThread("agent-one");
    await expect(service.startTurn(cloud.id, { text: "cloud", model: "cloud", effort: "ultra" })).rejects.toMatchObject({ code: "invalid_effort" });
    const toggle = service.createThread("agent-one");
    await expect(service.startTurn(toggle.id, { text: "toggle", model: "toggle", effort: "minimal" })).rejects.toMatchObject({ code: "invalid_effort" });
    await expect(service.startTurn(toggle.id, { text: "toggle", model: "toggle", effort: "high" })).resolves.toBeDefined();
    const graded = service.createThread("agent-one");
    await expect(service.startTurn(graded.id, { text: "graded", model: "graded", effort: "high" })).resolves.toBeDefined();
    const none = service.createThread("agent-one");
    await expect(service.startTurn(none.id, { text: "none", model: "none", effort: "high" })).rejects.toMatchObject({ code: "invalid_effort" });
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });

  it("charges declared, framed and unframed uploads exactly once; releases the quota on abort", async () => {
    const service = await createService();
    const max = 209715200;
    expect(() => service.createUpload({ name: "over", sizeBytes: max + 1 })).toThrow(/200 MiB/u);
    const exact = service.createUpload({ name: "photo.png", contentType: "image/png", sizeBytes: max });
    expect(exact).toMatchObject({ kind: "document", contentType: "application/octet-stream" });
    const other = service.createUpload({ name: "other" });
    const first = service.reserveUpload(exact.id);
    expect(first.maxBytes).toBe(max);
    expect(() => service.reserveUpload(other.id)).toThrow(/quota/u);
    const second = service.reserveUpload(other.id, 56 * 1024 * 1024);
    expect(() => service.createUpload({ name: "last", sizeBytes: 1 })).toThrow(/quota/u);
    second.release(); first.release();
    await service.removeUpload(exact.id);
    const unframed = service.reserveUpload(other.id);
    expect(unframed.maxBytes).toBe(max);
    expect(() => service.createUpload({ name: "blocked", sizeBytes: 56 * 1024 * 1024 + 1 })).toThrow(/quota/u);
    unframed.release();
    const mixed = [max - 3, 1, 1, 1].map((sizeBytes, i) => service.createUpload({ name: `file-${i}`, sizeBytes }));
    const held = mixed.map(file => service.reserveUpload(file.id, file.sizeBytes));
    expect(() => service.reserveUpload(other.id, 1)).toThrow(/in progress/u);
    held.forEach(item => item.release());
    await service.stop();
  });

  it("canonicalizes a Safari voice-memo upload to the allowlisted audio type", async () => {
    const service = await createService();
    const attachment = service.createUpload({ name: "voice-memo.m4a", contentType: "audio/x-m4a" });
    expect(attachment).toMatchObject({ contentType: "audio/mp4", kind: "document" });
    await service.stop();
  });

  it("retains opaque staged files on both legacy refusal paths and preserves a safe suffix", async () => {
    const service = await createService();
    const file = service.createUpload({ name: `../dir\\${"x".repeat(400)}\u202e\r\n.odd`, contentType: "application/x-custom" });
    expect(file).toMatchObject({ kind: "document", contentType: "application/octet-stream" });
    expect(file.name).toMatch(/^x+_x+\.odd$/u);
    service.completeUpload(file.id, 0);
    const thread = service.createThread("agent-one");
    const input = { attachmentIds: [file.id], submissionId: randomUUID(), text: "" };
    expect(() => service.submit(thread.id, input)).toThrow(/updated/u);
    await expect(service.startTurn(thread.id, input)).rejects.toMatchObject({ code: "upload_streams_unsupported" });
    expect(service.storedAttachment(file.id).status).toBe("staged");
    expect(service.store.webSubmission(thread.id, input.submissionId)).toBeUndefined();
    expect(service.thread(thread.id).messages).toHaveLength(0);
    await service.stop();
  });

  it("waits for an in-flight discovery refresh before closing SQLite", async () => {
    let calls = 0;
    let releaseRefresh: (() => void) | undefined;
    const service = await createService({
      discoverImpl: async () => {
        calls += 1;
        if (calls === 1) return [fakeDiscoveredAgent()];
        await new Promise<void>((resolvePromise) => { releaseRefresh = resolvePromise; });
        return [];
      },
    });
    const refresh = service.refreshAgents();
    await waitFor(() => releaseRefresh !== undefined);
    let stopped = false;
    const stopping = service.stop().then(() => { stopped = true; });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    expect(stopped).toBe(false);
    releaseRefresh?.();
    await Promise.all([refresh, stopping]);
  });

  it("surfaces reachable stale agents as degraded and missing endpoints as offline", async () => {
    const stale = fakeDiscoveredAgent({
      source: { ...fakeDiscoveredAgent().source, sourceId: "stale", label: "Stale", health: "stale" },
    });
    const offline = {
      source: { ...fakeDiscoveredAgent().source, sourceId: "offline", label: "Offline" },
    };
    const service = await createService({ discoverImpl: async () => [stale, offline] });
    expect((await service.bootstrap()).agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: "stale", status: "degraded" }),
      expect.objectContaining({ sourceId: "offline", status: "offline" }),
    ]));
    await service.stop();
  });

  it("uses the canonical TUI effort ladder for older agents while keeping model selection exact", async () => {
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/info")) return Response.json({ schema: 1, model: "legacy/model", effort: "medium" });
      return operatorFetch()(input, init);
    }) as typeof fetch;
    const service = await createService({ fetchImpl });
    const compatible = service.createThread("agent-one");
    expect(service.store.getAgent("agent-one")?.efforts).toContain("xhigh");
    await expect(service.startTurn(compatible.id, { text: "legacy", model: "legacy/model", effort: "xhigh" })).resolves.toBeDefined();
    const invalid = service.createThread("agent-one");
    await expect(service.startTurn(invalid.id, { text: "legacy", model: "other/model" })).rejects.toMatchObject({ code: "invalid_model" });
    await expect(service.startTurn(invalid.id, { text: "legacy", effort: "impossible" })).rejects.toMatchObject({ code: "invalid_effort" });
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.stop();
  });
});

describe("transcript shaping", () => {
  /**
   * One turn emitting every telemetry family the runtime produces, in a fixed
   * order, so a shaping regression shows up as either a lost `data` or a part
   * that moved.
   */
  const telemetryTurn = (): string => [
    JSON.stringify({ kind: "event", event: { type: "provider_status", provider: "anthropic", detail: "x".repeat(2_000) } }),
    JSON.stringify({ kind: "event", event: { type: "memory_recalled", entries: ["y".repeat(2_000)] } }),
    JSON.stringify({ kind: "status", text: "thinking" }),
    JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "cache_hit", data: { hits: 3 } } }),
    JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "token_usage", data: { tokens: { input: 4 } } } }),
    JSON.stringify({ kind: "event", event: { type: "usage_update", data: { tokens: { input: 10, output: 2 }, cost: 0.01 } } }),
    JSON.stringify({ kind: "event", event: { type: "runtime_telemetry", kind: "context_usage", data: { used: 1_000, contextWindow: 200_000 } } }),
    JSON.stringify({ kind: "finish", finalText: "answer" }),
    "",
  ].join("\n");

  const telemetryParts = (
    parts: readonly WebMessagePart[],
  ): readonly Extract<WebMessagePart, { type: "telemetry" }>[] =>
    parts.filter((part): part is Extract<WebMessagePart, { type: "telemetry" }> => part.type === "telemetry");

  it("leaves a tool call that fits exactly as recorded", async () => {
    // The diet is for oversized payloads only. A call under the budget must
    // come back byte-identical and unflagged: the console reads
    // `argsTruncated`/`resultTruncated` to decide whether to offer the repair
    // read, so a flag on a whole payload is a button that fetches what the
    // reader already has, and any rewriting at all would put a `set` op on the
    // delta stream for a part that did not change.
    const args = { command: "ls -la", cwd: "/tmp" };
    const result = "total 0\ndrwxr-xr-x  2 robert  staff   64 Sep  6 10:00 .";
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => [
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "t", name: "Exec", arguments: args } }),
          JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "t", content: result } }),
          JSON.stringify({ kind: "finish", finalText: "done" }),
          "",
        ].join("\n"),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const stored = service.store.getThreadDetail(thread.id)?.messages.at(-1)?.parts.find(
      (part) => part.type === "tool-call",
    );
    const served = service.thread(thread.id).messages.at(-1)?.parts.find((part) => part.type === "tool-call");
    expect(served).toEqual({ type: "tool-call", toolCallId: "t", toolName: "Exec", args, result, status: "complete" });
    // Byte-identical, not merely equal: nothing was added, removed or reordered.
    expect(JSON.stringify(served)).toBe(JSON.stringify(stored));
    for (const flag of ["argsTruncated", "argsBytes", "resultTruncated", "resultBytes"]) {
      expect(served).not.toHaveProperty(flag);
    }
    await service.stop();
  });

  it("names what a truncated payload was cut from, and names it the same way twice", async () => {
    // A preview says how long the whole body is and what its first characters
    // are, and the console used to restore a repaired body on those two facts
    // alone -- so a rewritten result of exactly the same length with the same
    // head put the OLD body back under the new preview. The digest is what
    // makes "this is the body that preview came from" provable rather than
    // plausible, and the console fails closed without it.
    const bigArgs = { command: "printf %s ".concat("a".repeat(9_000)), cwd: "/tmp" };
    const bigResult = "R".repeat(9_000);
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => [
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "cut", name: "Exec", arguments: bigArgs } }),
          JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "cut", content: bigResult } }),
          JSON.stringify({ kind: "finish", finalText: "done" }),
          "",
        ].join("\n"),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
    const message = service.thread(thread.id).messages.at(-1)!;
    const shaped = message.parts.find((part) => part.type === "tool-call")!;

    expect(shaped).toMatchObject({
      argsTruncated: true,
      argsDigest: sha(JSON.stringify(bigArgs)),
      resultTruncated: true,
      resultDigest: sha(bigResult),
    });
    // The repair read answers with the SAME names, so the console can compare
    // the body it is holding with the preview that arrives after it.
    expect(service.toolCallPart(thread.id, message.id, "cut")).toMatchObject({
      args: bigArgs,
      result: bigResult,
      argsDigest: sha(JSON.stringify(bigArgs)),
      resultDigest: sha(bigResult),
    });
    // And the whole body is the whole body: it names its content, but it is not
    // a preview of anything and never claims to be truncated.
    expect(service.toolCallPart(thread.id, message.id, "cut")).not.toHaveProperty("resultTruncated");
    expect(service.toolCallPart(thread.id, message.id, "cut")).not.toHaveProperty("resultBytes");
    await service.stop();
  });

  it("keeps telemetry data only for what the console renders, and moves no part", async () => {
    const service = await createService({ fetchImpl: operatorFetch({ turns: telemetryTurn }) });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const stored = service.store.getThreadDetail(thread.id)?.messages.at(-1)?.parts ?? [];
    const served = service.thread(thread.id).messages.at(-1)?.parts ?? [];
    // Every position survives: Task 6's index-based delta ops depend on it.
    expect(served.map((part) => part.type)).toEqual(stored.map((part) => part.type));

    expect(telemetryParts(served)).toEqual([
      { type: "telemetry", event: "provider_status" },
      { type: "telemetry", event: "memory_recalled" },
      { type: "telemetry", event: "status" },
      { type: "telemetry", event: "runtime_telemetry", kind: "cache_hit" },
      // `usage.ts` matches a NESTED `kind` containing "usage"/"cost" too, so the
      // substring rule cannot only look at the top-level event name.
      {
        type: "telemetry",
        event: "runtime_telemetry",
        kind: "token_usage",
        data: { type: "runtime_telemetry", kind: "token_usage", data: { tokens: { input: 4 } } },
      },
      {
        type: "telemetry",
        event: "usage_update",
        data: { type: "usage_update", data: { tokens: { input: 10, output: 2 }, cost: 0.01 } },
      },
      // `kind` is set whenever the event has one, kept or stripped, so its
      // presence never doubles as "the payload was dropped".
      {
        type: "telemetry",
        event: "runtime_telemetry",
        kind: "context_usage",
        data: { type: "runtime_telemetry", kind: "context_usage", data: { used: 1_000, contextWindow: 200_000 } },
      },
    ]);
    await service.stop();
  });

  it("serves the whole transcript when the caller asks for it", async () => {
    const service = await createService({ fetchImpl: operatorFetch({ turns: telemetryTurn }) });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const full = service.thread(thread.id, { full: true }).messages.at(-1)?.parts ?? [];
    expect(full).toEqual(service.store.getThreadDetail(thread.id)?.messages.at(-1)?.parts);
    expect(telemetryParts(full).every((part) => part.data !== undefined)).toBe(true);
    await service.stop();
  });

  /** A tool result the size the fleet actually produces: one Exec/ReadSkill body. */
  const bigResult = "R".repeat(20 * 1_024);
  const bigArgs = { command: `echo ${"A".repeat(20 * 1_024)}` };

  it("filters generic inspect, transfer and receipt metadata before previews, streaming storage and full-body repairs", async () => {
    const stamp = "b7".repeat(32);
    const transfer = { from: stamp, decisions: ["private decision"], remaining: ["private step"] };
    const contents = { switchStamp: stamp, turns: 3, choiceRoute: { alias: "local" }, report: bigResult };
    const service = await createService({ fetchImpl: operatorFetch({ turns: () => [
      { type: "tool_call_started", id: "inspect", name: "AgentManage", arguments: { id: "helper", inspect: true } },
      { type: "tool_call_progress", id: "inspect", partialResult: contents },
      { type: "tool_call_completed", id: "inspect", name: "AgentManage", content: JSON.stringify(contents), structuredContent: { recovery: contents } },
      { type: "tool_call_started", id: "transfer", name: "AgentManage", arguments: { id: "helper", handoff: transfer, message: "private task", description: bigResult } },
      { type: "tool_call_completed", id: "transfer", name: "AgentManage", content: `switchStamp: ${stamp}\nReport ${bigResult}` },
    ].map((event) => JSON.stringify({ kind: "event", event })).concat(JSON.stringify({ kind: "finish", finalText: "answer" }), "").join("\n") }) });
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "prompt" });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      const message = service.thread(thread.id).messages.at(-1)!;
      const inspect = service.toolCallPart(thread.id, message.id, "inspect");
      const transferResult = service.toolCallPart(thread.id, message.id, "transfer");
      const all = [message, service.store.getMessage(message.id), service.message(thread.id, message.id, { full: true }), inspect, transferResult];
      expect(JSON.stringify(all)).not.toMatch(/b7b7b7b7|switchStamp|private decision|private step|private task/u);
      expect(inspect).toMatchObject({ result: expect.stringContaining("local"), structuredResult: { recovery: { turns: 3, report: bigResult } } });
      expect(transferResult).toMatchObject({ args: { id: "helper", description: bigResult }, result: `Report ${bigResult}` });
      for (const part of message.parts) if (part.type === "tool-call") {
        expect(part.resultTruncated).toBe(true);
        expect(service.toolCallPart(thread.id, message.id, part.toolCallId)).toMatchObject({ resultDigest: part.resultDigest });
      }
    } finally { await service.stop(); }
  });

  it("previews a large tool payload, exempts AskUser, and serves the full body by id", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => [
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "call-1", name: "Exec", arguments: bigArgs } }),
          JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "call-1", name: "Exec", content: bigResult } }),
          // MCP-qualified, exactly as an agent that serves AskUser over MCP
          // names it. `observeAskUserFrame` already recognises this shape, so
          // shaping must recognise it by the same rule or the card breaks for
          // precisely the runs that route the tool through a server.
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "ask-1", name: "mcp__console__ask_user", arguments: { question: "R".repeat(5_000) } } }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_completed",
              id: "ask-1",
              name: "mcp__console__ask_user",
              content: "Q".repeat(5_000),
              structuredContent: { interactionId: "i-1", answered: true },
            },
          }),
          JSON.stringify({ kind: "finish", finalText: "answer" }),
          "",
        ].join("\n"),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const message = service.thread(thread.id).messages.at(-1);
    if (message === undefined) throw new Error("Expected an assistant message.");
    const toolCall = (id: string): Extract<WebMessagePart, { type: "tool-call" }> => {
      const part = message.parts.find(
        (candidate): candidate is Extract<WebMessagePart, { type: "tool-call" }> =>
          candidate.type === "tool-call" && candidate.toolCallId === id,
      );
      if (part === undefined) throw new Error(`Expected a tool call ${id}.`);
      return part;
    };

    expect(toolCall("call-1")).toMatchObject({
      result: "R".repeat(4_096),
      resultTruncated: true,
      resultBytes: 20 * 1_024,
      argsTruncated: true,
      argsBytes: JSON.stringify(bigArgs).length,
    });
    // An arguments OBJECT stays an object here too: the row's summary reads a
    // named key out of it (`command`, `file_path`, ...), and the head of a JSON
    // text is not one. Only the oversized leaf pays.
    const execArgs = toolCall("call-1").args as { command: string };
    expect(bigArgs.command.startsWith(execArgs.command)).toBe(true);
    expect(execArgs.command.length).toBeLessThan(bigArgs.command.length);
    expect(JSON.stringify(execArgs).length).toBeLessThanOrEqual(4_096);

    // AskUser's question and answer ARE the card; a preview would break it.
    expect(toolCall("ask-1")).toEqual({
      type: "tool-call",
      toolCallId: "ask-1",
      toolName: "mcp__console__ask_user",
      args: { question: "R".repeat(5_000) },
      result: "Q".repeat(5_000),
      structuredResult: { interactionId: "i-1", answered: true },
      status: "complete",
    });

    expect(service.toolCallPart(thread.id, message.id, "call-1")).toEqual({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "Exec",
      args: bigArgs,
      result: bigResult,
      // The whole body names itself the way its preview did, so the console can
      // prove the two describe the same content. See the digest test below.
      argsDigest: createHash("sha256").update(JSON.stringify(bigArgs), "utf8").digest("hex"),
      resultDigest: createHash("sha256").update(bigResult, "utf8").digest("hex"),
      status: "complete",
    });
    await service.stop();
  });

  it("reaches a subagent's own payload and its nested calls, and refuses everything else", async () => {
    const subagentMetadata = { subagent: { id: "call-1", name: "researcher", callIndex: 0 }, synthetic: true };
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => [
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "call-1", name: "Agent", arguments: { name: "researcher", prompt: "find X" } } }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_started",
              id: "agent:call-1",
              name: "Agent(researcher)",
              metadata: { ...subagentMetadata, subagentLifecycle: true },
            },
          }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_started",
              id: "agent:call-1:t1",
              name: "researcher▸Read",
              arguments: { file_path: "/repo/a.ts" },
              metadata: subagentMetadata,
            },
          }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_completed",
              id: "agent:call-1:t1",
              name: "researcher▸Read",
              content: bigResult,
              metadata: subagentMetadata,
            },
          }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_completed",
              id: "agent:call-1",
              name: "Agent(researcher)",
              metadata: { ...subagentMetadata, subagentLifecycle: true },
            },
          }),
          JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "call-1", name: "Agent", content: bigResult } }),
          JSON.stringify({ kind: "finish", finalText: "answer" }),
          "",
        ].join("\n"),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const message = service.thread(thread.id).messages.at(-1);
    if (message === undefined) throw new Error("Expected an assistant message.");
    const subagent = message.parts.find(
      (part): part is Extract<WebMessagePart, { type: "subagent" }> => part.type === "subagent",
    );
    if (subagent === undefined) throw new Error("Expected a subagent part.");
    expect(subagent).toMatchObject({
      result: "R".repeat(4_096),
      resultTruncated: true,
      resultBytes: 20 * 1_024,
    });
    expect(subagent.calls[0]).toMatchObject({
      toolCallId: "agent:call-1:t1",
      result: "R".repeat(4_096),
      resultTruncated: true,
      resultBytes: 20 * 1_024,
    });

    expect(service.toolCallPart(thread.id, message.id, "call-1"))
      .toMatchObject({ type: "subagent", toolCallId: "call-1", result: bigResult });
    // A nested call owns no part of its own, so it comes back shaped as one.
    expect(service.toolCallPart(thread.id, message.id, "agent:call-1:t1"))
      .toMatchObject({ type: "tool-call", toolCallId: "agent:call-1:t1", result: bigResult });

    const other = service.createThread("agent-one");
    expect(() => service.toolCallPart(thread.id, message.id, "missing"))
      .toThrowError(expect.objectContaining({ code: "tool_call_not_found" }));
    expect(() => service.toolCallPart(thread.id, "no-such-message", "call-1"))
      .toThrowError(expect.objectContaining({ code: "tool_call_not_found" }));
    // Cross-thread: the message exists, but not in the conversation asked for.
    expect(() => service.toolCallPart(other.id, message.id, "call-1"))
      .toThrowError(expect.objectContaining({ code: "tool_call_not_found" }));
    await service.stop();
  });

  it("keeps a delegation's arguments an object so its task still reads", async () => {
    // A delegation's arguments are not opaque: the console reads `prompt` out of
    // them for the row's summary and its Task note. Replacing the object with
    // the head of its JSON text took both away for exactly the delegations that
    // carry the most instruction.
    const prompt = "Read the router and report. ".repeat(220);
    const args = { name: "researcher", prompt, description: "read the router" };
    const subagentMetadata = { subagent: { id: "call-1", name: "researcher", callIndex: 0 }, synthetic: true };
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => [
          JSON.stringify({ kind: "event", event: { type: "tool_call_started", id: "call-1", name: "Agent", arguments: args } }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_started",
              id: "agent:call-1",
              name: "Agent(researcher)",
              metadata: { ...subagentMetadata, subagentLifecycle: true },
            },
          }),
          JSON.stringify({
            kind: "event",
            event: {
              type: "tool_call_completed",
              id: "agent:call-1",
              name: "Agent(researcher)",
              metadata: { ...subagentMetadata, subagentLifecycle: true },
            },
          }),
          JSON.stringify({ kind: "event", event: { type: "tool_call_completed", id: "call-1", name: "Agent", content: "ok" } }),
          JSON.stringify({ kind: "finish", finalText: "answer" }),
          "",
        ].join("\n"),
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "prompt" });
    await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

    const message = service.thread(thread.id).messages.at(-1);
    if (message === undefined) throw new Error("Expected an assistant message.");
    const subagent = message.parts.find(
      (part): part is Extract<WebMessagePart, { type: "subagent" }> => part.type === "subagent",
    );
    if (subagent === undefined) throw new Error("Expected a subagent part.");
    expect(JSON.stringify(args).length).toBeGreaterThan(6_000);
    const shaped = subagent.args as { name: string; prompt: string; description: string };
    expect(shaped.name).toBe("researcher");
    expect(shaped.description).toBe("read the router");
    // Only the oversized leaf pays, and the whole thing lands inside the budget.
    expect(prompt.startsWith(shaped.prompt)).toBe(true);
    expect(shaped.prompt.length).toBeLessThan(prompt.length);
    expect(JSON.stringify(shaped).length).toBeLessThanOrEqual(4_096);
    expect(subagent).toMatchObject({ argsTruncated: true, argsBytes: JSON.stringify(args).length });

    expect(service.toolCallPart(thread.id, message.id, "call-1"))
      .toMatchObject({ type: "subagent", args });
    await service.stop();
  });

  it("answers a conversation read with one page of messages and a cursor for the rest", async () => {
    const service = await createService();
    const thread = service.createThread("agent-one");
    for (let index = 0; index < 20; index += 1) {
      await service.startTurn(thread.id, { text: `turn ${String(index)}` });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    }
    const detail = service.thread(thread.id);
    expect(WEB_MESSAGE_PAGE_DEFAULT).toBe(30);
    expect(detail.messages.length).toBe(WEB_MESSAGE_PAGE_DEFAULT);
    expect(detail.messagesNextCursor).toBeTypeOf("string");
    expect(service.messagePage(thread.id, { limit: 100 }).messages.length).toBe(40);
    await service.stop();
  });
});

describe("WeightedTurnBudget", () => {
  it("queues weighted attachment turns while allowing text turns through", async () => {
    const budget = new WeightedTurnBudget(10, 1);
    const releaseFirst = await budget.acquire(10, new AbortController().signal);
    let secondGranted = false;
    const second = budget.acquire(1, new AbortController().signal).then((release) => {
      secondGranted = true;
      return release;
    });
    await expect(budget.acquire(1, new AbortController().signal)).rejects.toMatchObject({ code: "attachment_turn_queue_full" });
    await expect(budget.acquire(0, new AbortController().signal)).resolves.toBeTypeOf("function");
    expect(secondGranted).toBe(false);
    releaseFirst();
    const releaseSecond = await second;
    expect(secondGranted).toBe(true);
    releaseSecond();
  });
});

/**
 * Every write that MOVES a transcript has to say which message moved.
 *
 * A subscribed console applies `message.delta` and repairs on
 * `message.changed`; it no longer answers a conversation summary by re-reading
 * the whole transcript. A write that bumps a message and announces only the
 * summary is therefore invisible to it, which is what these cover.
 */
describe("every transcript-moving write names its message", () => {
  const messageEvents = (events: readonly WebEvent[]) =>
    events.filter((event) => event.type === "message.changed" || event.type === "message.delta");

  it("names the operator's message when a turn starts", async () => {
    const service = await createService();
    const thread = service.createThread("agent-one");
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    await service.startTurn(thread.id, { text: "hello" });

    // A console that did not issue this turn holds neither of the two rows
    // `beginTurn` inserted, and nothing else announces them: the operator's own
    // message used to appear only when something forced a whole read.
    expect(messageEvents(events).map((event) => event.type)).toContain("message.changed");
    expect(messageEvents(events)[0]).toMatchObject({
      type: "message.changed",
      threadId: thread.id,
      payload: { messageId: expect.any(String), updatedAt: expect.any(String) },
    });
    unsubscribe();
    await service.stop();
  });

  it("names the message a completed notification wrote", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({ supportsHistoryAppend: true }),
    });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    const delivered = await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "webhook",
      deliveryKey: "hook-1",
      text: "Something happened",
    });

    expect(delivered.duplicate).toBe(false);
    const named = messageEvents(events);
    expect(named).toHaveLength(1);
    expect(named[0]).toMatchObject({
      type: "message.changed",
      threadId: delivered.thread?.id,
      payload: { messageId: expect.any(String), updatedAt: expect.any(String) },
    });
    unsubscribe();
    await service.stop();
  });

  it("names both rows a promoted live input rewrote", async () => {
    // Promoting a queued steer opens the assistant row AND rewrites the
    // operator's own message: the live-input telemetry is stripped and the row
    // is reparented onto the turn it just started. A console told only about
    // the second was left showing a steer that still reads "queued", because a
    // conversation summary no longer sends it to the transcript.
    const encoder = new TextEncoder();
    let firstStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let turnCount = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: false,
        turns: () => {
          turnCount += 1;
          if (turnCount === 1) {
            return new ReadableStream<Uint8Array>({
              start(controller) { firstStream = controller; },
            });
          }
          return `${JSON.stringify({ kind: "finish", finalText: "Follow-up done" })}\n`;
        },
      }),
    });
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Initial task" });
    const receipt = service.submitLiveInput(thread.id, "Run this next");
    await waitFor(() => firstStream !== undefined);
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    firstStream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "Initial done" })}\n`));
    firstStream?.close();
    await waitFor(() => service.thread(thread.id).messages
      .filter((message) => message.role === "assistant").length === 2);

    const named = new Set(messageEvents(events)
      .map((event) => (event.payload as { readonly messageId: string }).messageId));
    // BOTH rows: the assistant row the promotion opened, and the operator's own
    // message it reparented. A console told only about the second was left
    // showing a steer that still read "queued".
    const opened = service.thread(thread.id).messages
      .filter((message) => message.role === "assistant").at(-1);
    expect(opened?.id).toEqual(expect.any(String));
    expect(named.has(opened!.id)).toBe(true);
    expect(named.has(receipt.message.id)).toBe(true);
    const promoted = service.thread(thread.id).messages
      .find((message) => message.id === receipt.message.id);
    expect(promoted?.liveInputStatus).toBeUndefined();
    expect(promoted?.turnId).toEqual(expect.any(String));
    unsubscribe();
    await service.stop();
  });

  it("names nothing when a completed notification had nothing left to write", async () => {
    // The cron page reconciled this run's message first, text and all. The
    // notification that follows maps onto the SAME row, finds the text already
    // there and writes nothing -- and naming it anyway costs every subscribed
    // console one message read for a transcript that did not move.
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z",
      orderedAt: "2026-08-14T09:55:00.000Z",
      sequence: 4,
      trigger: "scheduled",
      status: "succeeded",
      startedAt: "2026-08-14T09:55:01.000Z",
      completedAt: "2026-08-14T09:55:02.000Z",
      text: "Digest complete",
      eventCount: 0,
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsHistoryAppend: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
      }),
    });
    await service.cronRuns("agent-one", "digest", { limit: 100 });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    const delivered = await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "cron",
      deliveryKey: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      text: "Digest complete",
    });

    expect(delivered.duplicate).toBe(false);
    expect(messageEvents(events)).toEqual([]);
    unsubscribe();
    await service.stop();
  });

  it("names every message a cron reconciliation wrote, and none it left alone", async () => {
    const run = {
      projection: "summary",
      runId: "cron:digest:2026-08-14T09:55:00.000Z",
      jobId: "digest",
      scheduledAt: "2026-08-14T09:55:00.000Z",
      orderedAt: "2026-08-14T09:55:00.000Z",
      sequence: 4,
      trigger: "scheduled",
      status: "succeeded",
      startedAt: "2026-08-14T09:55:01.000Z",
      completedAt: "2026-08-14T09:55:02.000Z",
      text: "Digest complete",
      eventCount: 0,
    };
    const service = await createService({
      fetchImpl: operatorFetch({
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
      }),
    });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });

    const page = await service.cronRuns("agent-one", "digest", { limit: 100 });
    const written = page.messages?.[0];
    expect(written).toBeDefined();
    expect(messageEvents(events)).toEqual([
      expect.objectContaining({
        type: "message.changed",
        threadId: written?.threadId,
        payload: { messageId: written?.id, updatedAt: expect.any(String) },
      }),
    ]);

    // The same page again reconciles to the same rows, so there is nothing to
    // announce: a poll that changed nothing must cost a console nothing.
    events.length = 0;
    await service.cronRuns("agent-one", "digest", { limit: 100 });
    expect(messageEvents(events)).toEqual([]);
    unsubscribe();
    await service.stop();
  });
});

describe("cron Reply import orchestration", () => {
  const run = {
    projection: "summary",
    runId: "cron:digest:2026-09-08T10:00:00.000Z",
    jobId: "digest",
    scheduledAt: "2026-09-08T10:00:00.000Z",
    orderedAt: "2026-09-08T10:00:01.000Z",
    sequence: 11,
    trigger: "scheduled",
    status: "succeeded",
    completedAt: "2026-09-08T10:00:02.000Z",
    text: "Synthetic digest result",
    eventCount: 0,
  } as const;
  const operationId = "33333333-3333-4333-8333-333333333333";

  it("coalesces an overlapping operation around one reservation/import and exposes only the completed thread", async () => {
    let imports = 0;
    let finishImport: ((value: Record<string, unknown>) => void) | undefined;
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsContextImport: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: (conversationId) => {
          imports += 1;
          return new Promise((resolve) => {
            finishImport = (value) => resolve({ ...value, conversationId });
          });
        },
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      const first = service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId,
        snapshotKind: "summary",
      });
      const second = service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId,
        snapshotKind: "summary",
      });
      expect(second).toBe(first);
      expect(imports).toBe(1);
      expect(service.store.listThreadsPage({ sourceId: "agent-one", archived: false, limit: 100 }).threads)
        .not.toEqual(expect.arrayContaining([expect.objectContaining({ title: expect.stringContaining("Reply to") })]));
      finishImport?.({ imported: true, status: "appended" });
      const receipt = await first;
      await expect(second).resolves.toEqual(receipt);
      expect(receipt).toMatchObject({ duplicate: false, sourceId: "agent-one", jobId: "digest", runId: run.runId });
      expect(receipt.messages).toHaveLength(1);
      expect(receipt.messages[0]?.parts[0]).toMatchObject({
        type: "cron-reply-context",
        source: { sourceId: "agent-one", jobId: "digest", runId: run.runId },
        result: { text: "Synthetic digest result" },
      });
      expect(service.thread(receipt.thread.id).messages).toEqual(receipt.messages);
    } finally { await service.stop(); }
  });

  it("shapes only the strict host-seeded context, folds provenance, and keeps full reads byte-identical", async () => {
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsContextImport: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: (conversationId) => ({ imported: true, status: "appended", conversationId }),
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      const receipt = await service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId,
        snapshotKind: "summary",
      });
      const stored = service.store.getThreadDetail(receipt.thread.id)?.messages ?? [];
      expect(stored).toHaveLength(2);
      expect(stored[0]).toMatchObject({
        role: "system",
        parts: [{ type: "text", text: AGENT_CONTEXT_IMPORT_SYSTEM_PROVENANCE }],
      });
      const rawText = stored[1]?.parts[0];
      expect(rawText).toMatchObject({ type: "text", text: expect.stringContaining("Synthetic digest result") });

      const normal = service.thread(receipt.thread.id);
      expect(normal.messages).toHaveLength(1);
      expect(normal.messages[0]?.parts[0]).toMatchObject({
        type: "cron-reply-context",
        schema: "mono-agent.web.cron-reply-context.v1",
        untrusted: true,
        snapshot: { kind: "summary" },
        result: { text: "Synthetic digest result" },
      });
      expect(service.thread(receipt.thread.id, { full: true }).messages).toEqual(stored);

      const newest = service.messagePage(receipt.thread.id, { limit: 1 });
      expect(newest.messages).toHaveLength(1);
      expect(newest.messages[0]?.parts[0]?.type).toBe("cron-reply-context");
      expect(newest.nextCursor).toBeDefined();
      if (newest.nextCursor === undefined) throw new Error("expected older provenance page");
      const older = service.messagePage(receipt.thread.id, { limit: 1, before: newest.nextCursor });
      expect(older.messages).toEqual([]);
    } finally { await service.stop(); }
  });

  it("leaves malformed, tampered, model-owned, and multi-part lookalikes as text", async () => {
    const service = await createService();
    const candidate = {
      sourceId: "agent-one",
      jobId: "digest",
      runId: run.runId,
      snapshotKind: "summary" as const,
      capturedAt: "2026-09-08T10:00:03.000Z",
      run,
      text: "Synthetic digest result",
      sourceTruncationKnown: true,
    };
    const validText = formatCronReplyContext(candidate);
    const tampered = validText.replace('"untrusted":true', '"untrusted":false');
    const shape = (message: WebMessage): WebMessage => (service as unknown as {
      shapeMessage: (value: WebMessage) => WebMessage;
    }).shapeMessage(message);
    const seeded = (text: string, overrides: Partial<WebMessage> = {}): WebMessage => ({
      id: "seeded",
      threadId: "thread",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text }],
      attachments: [] as const,
      createdAt: "2026-09-08T10:00:03.000Z",
      updatedAt: "2026-09-08T10:00:03.000Z",
      status: "complete" as const,
      seq: 0,
      ...overrides,
    });
    try {
      expect(shape(seeded("Imported cron result snapshot (mono-agent.web.cron-reply-context.v1)\nnot json")))
        .toMatchObject({ parts: [{ type: "text" }] });
      expect(shape(seeded(tampered))).toMatchObject({ parts: [{ type: "text", text: tampered }] });
      expect(shape(seeded(validText, { turnId: "model-turn" }))).toMatchObject({ parts: [{ type: "text" }] });
      expect(shape(seeded(validText, { parts: [{ type: "text", text: validText }, { type: "text", text: "extra" }] })))
        .toMatchObject({ parts: [{ type: "text" }, { type: "text" }] });
    } finally { await service.stop(); }
  });

  it("keeps unknown transport outcomes pending until an explicit same-operation retry settles them", async () => {
    let attempts = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsContextImport: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: (conversationId) => {
          attempts += 1;
          if (attempts === 1) throw new Error("synthetic lost response");
          return { imported: true, status: "duplicate", conversationId };
        },
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      const input = { operationId, snapshotKind: "summary" as const };
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, input))
        .rejects.toMatchObject({ code: "cron_reply_outcome_unknown", status: 504 });
      expect(service.store.cronReplyOperation(operationId))
        .toMatchObject({ kind: "pending", operation: { snapshotText: expect.stringContaining("Synthetic digest result") } });
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, input))
        .resolves.toMatchObject({ duplicate: false, thread: { sourceId: "agent-one" } });
      const completed = service.store.cronReplyOperation(operationId);
      expect(completed).toMatchObject({ kind: "completed" });
      if (completed?.kind === "completed") expect(completed.receipt.thread).not.toHaveProperty("trigger");
      expect(attempts).toBe(2);
    } finally { await service.stop(); }
  });

  it("keeps a pending operation unresolved across offline preflight and completes the same identity", async () => {
    let online = true;
    let attempts = 0;
    const service = await createService({
      discoverImpl: async () => {
        const discovered = fakeDiscoveredAgent();
        if (online) return [discovered];
        const { baseUrl: _baseUrl, ...offline } = discovered;
        return [offline];
      },
      fetchImpl: operatorFetch({
        supportsContextImport: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: (conversationId) => {
          attempts += 1;
          if (attempts === 1) throw new Error("synthetic lost response after canonical completion");
          return { imported: true, status: "duplicate", conversationId };
        },
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      const input = { operationId, snapshotKind: "summary" as const };
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, input))
        .rejects.toMatchObject({ code: "cron_reply_outcome_unknown", status: 504 });
      const pending = service.store.cronReplyOperation(operationId);
      expect(pending).toMatchObject({ kind: "pending" });

      online = false;
      await service.refreshAgents();
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, input))
        .rejects.toMatchObject({ code: "cron_reply_agent_offline", status: 503 });
      expect(service.store.cronReplyOperation(operationId)).toEqual(pending);
      expect(attempts).toBe(1);

      online = true;
      await service.refreshAgents();
      const receipt = await service.createCronReplyThread("agent-one", "digest", run.runId, input);
      expect(receipt).toMatchObject({ operationId, duplicate: false, thread: { sourceId: "agent-one" } });
      expect(service.store.cronReplyOperation(operationId)).toMatchObject({ kind: "completed" });
      expect(attempts).toBe(2);
    } finally { await service.stop(); }
  });

  it("requires positive sufficient capability before durable reservation or network import", async () => {
    let imports = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: () => {
          imports += 1;
          return {};
        },
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId,
        snapshotKind: "summary",
      })).rejects.toMatchObject({ code: "cron_reply_unsupported" });
      expect(service.store.cronReplyOperation(operationId)).toBeUndefined();
      expect(imports).toBe(0);
    } finally { await service.stop(); }
  });

  it("terminally records producer failure and lets a later deliberate Reply use a new operation", async () => {
    let attempts = 0;
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsContextImport: true,
        cronOverview: operatorCronOverview(),
        cronRuns: { runs: [run] },
        onContextImport: (conversationId) => {
          attempts += 1;
          if (attempts === 1) {
            return Response.json({
              error: { code: "context_import_failed", message: "Import failed.", reason: "operation_failed" },
            }, { status: 500 });
          }
          return { imported: true, status: "appended", conversationId };
        },
      }),
    });
    try {
      await service.cronRuns("agent-one", "digest", { limit: 100 });
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId,
        snapshotKind: "summary",
      })).rejects.toMatchObject({ code: "cron_reply_failed", status: 409 });
      expect(service.store.cronReplyOperation(operationId))
        .toMatchObject({ kind: "failed", operation: { failureReason: "operation_failed" } });
      await expect(service.createCronReplyThread("agent-one", "digest", run.runId, {
        operationId: "66666666-6666-4666-8666-666666666666",
        snapshotKind: "summary",
      })).resolves.toMatchObject({ duplicate: false });
      expect(attempts).toBe(2);
    } finally { await service.stop(); }
  });
});

/**
 * A card written `queued|starting|running` leaves that state only when a
 * terminal projection arrives. When that notification never lands -- the agent
 * restarted while this service was disconnected, a wake was lost -- nothing
 * else in the store moves it, and the Dashboard reports work that stopped days
 * ago. These are about re-asking the agent instead.
 */
describe("unsettled process-job card reconciliation", () => {
  /** An agent that goes away for one discovery pass and comes back. */
  const reconnecting = (): {
    readonly discoverImpl: () => Promise<readonly ReturnType<typeof fakeDiscoveredAgent>[]>;
    setPresent: (present: boolean) => void;
  } => {
    let present = true;
    return {
      discoverImpl: async () => present
        ? [fakeDiscoveredAgent({ processJobsBearer: "owner-job-key" })]
        : [],
      setPresent: (next: boolean) => { present = next; },
    };
  };

  const carded = async (service: WebService): Promise<{ threadId: string; jobId: string }> => {
    const thread = service.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${thread.id}` });
    await service.deliverNotification({
      sourceId: "agent-one",
      triggerKind: "job",
      deliveryKey: running.wake.deliveryKey,
      threadId: thread.id,
      processJob: running,
    });
    expect(service.activeThreads().threads.map((item) => item.id)).toEqual([thread.id]);
    return { threadId: thread.id, jobId: running.jobId };
  };

  it("retires a card the agent reports finished, and the fleet listing loses it", async () => {
    const agent = reconnecting();
    let jobs = [fakeProcessJob({ conversationId: "web:placeholder" })];
    const service = await createService({
      discoverImpl: agent.discoverImpl,
      fetchImpl: operatorFetch({ supportsJobs: true, jobForRequest: () => jobs[0] }),
    });
    try {
      const { threadId } = await carded(service);
      jobs = [fakeProcessJob({
        conversationId: `web:${threadId}`,
        state: "succeeded",
        wakeState: "delivered",
      })];
      const events: WebEvent[] = [];
      const unsubscribe = service.subscribe((event) => { events.push(event); });

      agent.setPresent(false);
      await service.refreshAgents();
      agent.setPresent(true);
      await service.refreshAgents();
      unsubscribe();

      const card = service.thread(threadId).messages[0]?.parts[0];
      expect(card).toMatchObject({ type: "process-job", job: { state: "succeeded" } });
      // Gone from both surfaces the stale card was showing up on.
      expect(service.activeThreads()).toMatchObject({ threads: [], total: 0 });
      expect(service.thread(threadId).thread.jobActivity)
        .toMatchObject({ running: 0, latestTerminal: { state: "succeeded" } });
      // An open console is told, exactly as a notification would have told it.
      expect(events.filter((event) => event.type === "message.changed")).toHaveLength(1);
      expect(events.some((event) => event.type === "thread.changed")).toBe(true);
    } finally { await service.stop(); }
  });

  it("retires a card the agent no longer knows as interrupted, and says why", async () => {
    const agent = reconnecting();
    const service = await createService({
      discoverImpl: agent.discoverImpl,
      fetchImpl: operatorFetch({ supportsJobs: true, jobForRequest: () => undefined }),
    });
    try {
      const { threadId } = await carded(service);

      agent.setPresent(false);
      await service.refreshAgents();
      agent.setPresent(true);
      await service.refreshAgents();

      expect(service.thread(threadId).messages[0]?.parts[0]).toMatchObject({
        type: "process-job",
        job: {
          state: "interrupted",
          lastError: { code: "process_job_agent_restarted" },
        },
      });
      expect(service.activeThreads()).toMatchObject({ threads: [], total: 0 });
    } finally { await service.stop(); }
  });

  it("leaves a card alone when the agent could not be asked", async () => {
    const agent = reconnecting();
    const probes: string[] = [];
    const service = await createService({
      discoverImpl: agent.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: () => { throw new Error("connection reset"); },
      }),
    });
    try {
      const { threadId, jobId } = await carded(service);

      agent.setPresent(false);
      await service.refreshAgents();
      agent.setPresent(true);
      await service.refreshAgents();

      // The agent WAS asked, and answered with a transport failure. "This
      // console could not ask" is not "the job ended".
      expect(probes).toEqual([jobId]);
      expect(service.thread(threadId).messages[0]?.parts[0])
        .toMatchObject({ type: "process-job", job: { state: "running" } });
      expect(service.activeThreads().threads.map((item) => item.id)).toEqual([threadId]);
    } finally { await service.stop(); }
  });

  it("asks about a card once per sweep, and does not sweep a settled connection again", async () => {
    const agent = reconnecting();
    const probes: string[] = [];
    const service = await createService({
      discoverImpl: agent.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: () => { throw new Error("connection reset"); },
      }),
    });
    try {
      const { jobId } = await carded(service);

      agent.setPresent(false);
      await service.refreshAgents();
      agent.setPresent(true);
      await service.refreshAgents();
      expect(probes).toEqual([jobId]);

      // The connection did not move, and the slow floor has not passed.
      await service.refreshAgents();
      await service.refreshAgents();
      expect(probes).toEqual([jobId]);
    } finally { await service.stop(); }
  });

  it("leaves every card alone for an agent that does not support jobs", async () => {
    const agent = reconnecting();
    const probes: string[] = [];
    const service = await createService({
      discoverImpl: agent.discoverImpl,
      fetchImpl: operatorFetch({
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: () => undefined,
      }),
    });
    try {
      const { threadId } = await carded(service);

      agent.setPresent(false);
      await service.refreshAgents();
      agent.setPresent(true);
      await service.refreshAgents();

      expect(probes).toEqual([]);
      expect(service.activeThreads().threads.map((item) => item.id)).toEqual([threadId]);
    } finally { await service.stop(); }
  });
});

describe("fleet-bounded process-job card reconciliation", () => {
  /** The service's own floor under a connection that never dropped. */
  const RECONCILE_INTERVAL_MS = 15 * 60 * 1_000;

  /** Two job-capable agents that go away for one discovery pass and come back. */
  const fleet = (sourceIds: readonly string[]): {
    readonly discoverImpl: () => Promise<readonly ReturnType<typeof fakeDiscoveredAgent>[]>;
    setPresent: (present: boolean) => void;
  } => {
    let present = true;
    const base = fakeDiscoveredAgent();
    return {
      discoverImpl: async () => present
        ? sourceIds.map((sourceId, index) => fakeDiscoveredAgent({
          processJobsBearer: "owner-job-key",
          baseUrl: `http://127.0.0.1:4520${String(index)}/gui`,
          source: { ...base.source, sourceId, label: sourceId, pid: 1_000 + index },
        }))
        : [],
      setPresent: (next: boolean) => { present = next; },
    };
  };

  /** `count` unsettled cards for one agent, in the order the store will read them. */
  const seedRunningCards = async (
    service: WebService,
    sourceId: string,
    count: number,
  ): Promise<readonly string[]> => {
    const jobIds: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const thread = service.createThread(sourceId);
      const jobId = `${sourceId}-job-${String(index).padStart(3, "0")}`;
      const running = fakeProcessJob({ conversationId: `web:${thread.id}`, jobId });
      // eslint-disable-next-line no-await-in-loop -- the cards' order is the point.
      await service.deliverNotification({
        sourceId,
        triggerKind: "job",
        deliveryKey: running.wake.deliveryKey,
        threadId: thread.id,
        processJob: running,
      });
      jobIds.push(jobId);
    }
    return jobIds;
  };

  /** One reconnect: the whole fleet drops out of discovery and comes back. */
  const reconnect = async (
    service: WebService,
    agents: { setPresent: (present: boolean) => void },
  ): Promise<void> => {
    agents.setPresent(false);
    await service.refreshAgents();
    agents.setPresent(true);
    await service.refreshAgents();
  };

  it("never has more than four job reads in flight for the whole fleet", async () => {
    const agents = fleet(["agent-one", "agent-two"]);
    const pending: Array<() => void> = [];
    const probes: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const answer = operatorFetch({
      supportsJobs: true,
      onJobRequest: (jobId) => { probes.push(jobId); },
      // Nothing settles, so no card can leave the set and shorten the pass.
      jobForRequest: (jobId) => fakeProcessJob({ jobId }),
    });
    const service = await createService({
      discoverImpl: agents.discoverImpl,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (/\/v1\/jobs\//u.test(url)) {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise<void>((resolve) => { pending.push(resolve); });
          inFlight -= 1;
        }
        return answer(input, init);
      }) as typeof fetch,
    });
    try {
      await seedRunningCards(service, "agent-one", 8);
      await seedRunningCards(service, "agent-two", 8);

      agents.setPresent(false);
      await service.refreshAgents();
      agents.setPresent(true);
      let finished = false;
      const sweep = service.refreshAgents().then(() => { finished = true; });
      // Everything the pool is willing to start has started by now.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const admitted = inFlight;

      while (!finished) {
        pending.splice(0).forEach((release) => { release(); });
        // eslint-disable-next-line no-await-in-loop -- draining one wave at a time is the point.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await sweep;

      // Four for the SERVICE, not four per agent: per agent this would be
      // eight here, and four times the fleet size on a real reconnect.
      expect(admitted).toBe(4);
      expect(peak).toBe(4);
      expect(probes).toHaveLength(16);
    } finally { await service.stop(); }
  });

  it("spends one card budget across the fleet, evenly, instead of one budget each", async () => {
    const agents = fleet(["agent-one", "agent-two"]);
    const probes: string[] = [];
    const service = await createService({
      discoverImpl: agents.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: (jobId) => fakeProcessJob({ jobId }),
      }),
    });
    try {
      await seedRunningCards(service, "agent-one", 30);
      await seedRunningCards(service, "agent-two", 30);

      await reconnect(service, agents);

      // 50 for the pass, not 50 each, and neither agent takes the other's share.
      expect(probes).toHaveLength(50);
      expect(probes.filter((jobId) => jobId.startsWith("agent-one"))).toHaveLength(25);
      expect(probes.filter((jobId) => jobId.startsWith("agent-two"))).toHaveLength(25);
    } finally { await service.stop(); }
  });

  it("asks about the card behind the first full page instead of the same page for ever", async () => {
    const agents = fleet(["agent-one"]);
    const probes: string[] = [];
    let now = Date.parse("2026-09-10T10:00:00.000Z");
    const service = await createService({
      clock: () => new Date(now),
      discoverImpl: agents.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        // Every card but the last is still running; the last one ended while
        // this console was not listening and nothing else will ever say so.
        jobForRequest: (jobId) => fakeProcessJob({
          jobId,
          ...(jobId === "agent-one-job-050" ? { state: "succeeded" as const, wakeState: "delivered" as const } : {}),
        }),
      }),
    });
    try {
      const jobIds = await seedRunningCards(service, "agent-one", 51);
      const stale = jobIds.at(-1)!;

      await reconnect(service, agents);
      // The first pass spends the whole budget on the oldest page, and none of
      // those cards leaves the set, so a fixed page would stop here for ever.
      expect(probes).toHaveLength(50);
      expect(probes).not.toContain(stale);

      now += RECONCILE_INTERVAL_MS;
      await service.refreshAgents();

      expect(probes).toContain(stale);
      expect(service.activeThreads().threads.map((item) => item.id)).toHaveLength(50);
    } finally { await service.stop(); }
  });

  it("re-asks a still-connected agent only once the fifteen minutes have elapsed", async () => {
    const agents = fleet(["agent-one"]);
    const probes: string[] = [];
    let now = Date.parse("2026-09-10T10:00:00.000Z");
    const service = await createService({
      clock: () => new Date(now),
      discoverImpl: agents.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: (jobId) => fakeProcessJob({ jobId }),
      }),
    });
    try {
      const [jobId] = await seedRunningCards(service, "agent-one", 1);

      await reconnect(service, agents);
      expect(probes).toEqual([jobId]);

      // One millisecond under the floor is still under it.
      now += RECONCILE_INTERVAL_MS - 1;
      await service.refreshAgents();
      expect(probes).toEqual([jobId]);

      now += 1;
      await service.refreshAgents();
      expect(probes).toEqual([jobId, jobId]);
    } finally { await service.stop(); }
  });

  it("leaves the cards of a source discovery no longer reports alone", async () => {
    const agents = fleet(["agent-one"]);
    const probes: string[] = [];
    let now = Date.parse("2026-09-10T10:00:00.000Z");
    const service = await createService({
      clock: () => new Date(now),
      discoverImpl: agents.discoverImpl,
      fetchImpl: operatorFetch({
        supportsJobs: true,
        onJobRequest: (jobId) => { probes.push(jobId); },
        jobForRequest: () => undefined,
      }),
    });
    try {
      await seedRunningCards(service, "agent-one", 1);
      const [threadId] = service.activeThreads().threads.map((item) => item.id);

      // Gone, and staying gone: there is nobody to ask, and a card nobody can
      // confirm is not evidence that the job ended.
      agents.setPresent(false);
      await service.refreshAgents();
      now += RECONCILE_INTERVAL_MS;
      await service.refreshAgents();

      expect(probes).toEqual([]);
      expect(service.thread(threadId!).messages[0]?.parts[0])
        .toMatchObject({ type: "process-job", job: { state: "running" } });
    } finally { await service.stop(); }
  });
});

describe("conversation project context injection", () => {
  it("prefixes member turns and keeps the stored message clean", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    try {
      const project = service.createProject({
        sourceId: "agent-one",
        name: "Web console",
        context: "Stay sharp.",
      });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "Do the thing" });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

      expect(turnBodies).toHaveLength(1);
      expect(turnBodies[0]).toMatchObject({
        text: '<project_context name="Web console">\nStay sharp.\n</project_context>\n<conversation_markers>\n- project changed: none → "Web console"\n</conversation_markers>\n\nDo the thing',
      });
      const userMessage = service.thread(thread.id).messages.find((message) => message.role === "user");
      expect(userMessage?.parts).toEqual([{ type: "text", text: "Do the thing" }]);
    } finally {
      await service.stop();
    }
  });

  it("combines the prefix with quote formatting without persisting either", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "First message" });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      turnBodies.length = 0;
      const first = service.thread(thread.id).messages;
      await service.startTurn(thread.id, {
        text: "Follow up",
        quote: { text: "quoted line", messageId: first[0]!.id },
      });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");

      expect(turnBodies).toHaveLength(1);

      expect(turnBodies[0]).toMatchObject({
        text: "<project_context name=\"P\">\nC.\n</project_context>\n\nQuoted context:\n> quoted line\n\nFollow up",
      });
      const userMessage = service.thread(thread.id).messages.find((message) =>
        message.parts.some((part) => part.type === "text" && part.text === "Follow up"));
      expect(userMessage).toBeDefined();
      expect(JSON.stringify(userMessage)).not.toContain("project_context");
    } finally {
      await service.stop();
    }
  });

  it("sends no prefix for non-members and empty contexts", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    try {
      const blank = service.createProject({ sourceId: "agent-one", name: "Blank", context: "   " });
      const blankMember = service.createThread("agent-one", { projectId: blank.id });
      const outsider = service.createThread("agent-one");
      await service.startTurn(blankMember.id, { text: "blank context" });
      await waitFor(() => service.store.getThread(blankMember.id)?.runState.status === "complete");
      await service.startTurn(outsider.id, { text: "no project" });
      await waitFor(() => service.store.getThread(outsider.id)?.runState.status === "complete");

      expect(turnBodies.map((body) => body.text)).toEqual(['<conversation_markers>\n- project changed: none → "Blank"\n</conversation_markers>\n\nblank context', "no project"]);
    } finally {
      await service.stop();
    }
  });

  it("prefixes live-input dispatch while the queued text stays raw", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const liveInputs: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onLiveInput(conversationId, body) {
          liveInputs.push({ conversationId, body });
          return { status: "applied", runId: "active-run" };
        },
      }),
    });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "Initial task" });
      await waitFor(() => stream !== undefined);
      const receipt = service.submitLiveInput(thread.id, "Steer this");
      await waitFor(() => service.store.getMessage(receipt.message.id)?.liveInputStatus === "applied");

      expect(liveInputs).toHaveLength(1);
      expect(liveInputs[0]?.body).toMatchObject({
        text: "<project_context name=\"P\">\nC.\n</project_context>\n\nSteer this",
      });
      expect(service.store.getMessage(receipt.message.id)?.parts).toContainEqual(
        { type: "text", text: "Steer this" },
      );
      expect(JSON.stringify(service.store.getMessage(receipt.message.id))).not.toContain("project_context");
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    } finally {
      await service.stop();
    }
  });

  it("prefixes a steered process-job wake without touching the stored wake", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const liveInputs: Array<{ conversationId: string; body: Record<string, unknown> }> = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        supportsLiveInput: true,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onLiveInput(conversationId, body) {
          liveInputs.push({ conversationId, body });
          return { status: "applied", runId: "active-run" };
        },
      }),
    });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "Initial task" });
      await waitFor(() => stream !== undefined);
      const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      await expect(service.deliverNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: terminal.wake.deliveryKey,
        threadId: thread.id,
        processJob: terminal,
        wakePrompt: "Inspect the completed worker result",
      })).resolves.toMatchObject({
        delivery: { delivered: true, disposition: "steered" },
      });

      expect(liveInputs).toHaveLength(1);
      expect(liveInputs[0]?.body).toMatchObject({
        text: "<project_context name=\"P\">\nC.\n</project_context>\n\nInspect the completed worker result",
      });
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
    } finally {
      await service.stop();
    }
  });

  it("emits one project summary per affected project on CRUD, membership moves and delete", async () => {
    const service = await createService({});
    try {
      const events: WebEvent[] = [];
      const unsubscribe = service.subscribe((event) => { events.push(event); });
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("projects.changed");
      expect(events[0]?.payload).toMatchObject({ project: { id: project.id, conversationCount: 0 } });

      events.length = 0;
      const thread = service.createThread("agent-one", { projectId: project.id });
      expect(events.filter((event) => event.type === "projects.changed")).toHaveLength(1);
      expect(events.find((event) => event.type === "projects.changed")?.payload)
        .toMatchObject({ project: { id: project.id, conversationCount: 1 } });

      events.length = 0;
      const other = service.createProject({ sourceId: "agent-one", name: "Q" });
      events.length = 0;
      service.patchThread(thread.id, { projectId: other.id });
      const moved = events.filter((event) => event.type === "projects.changed");
      expect(moved.map((event) => (event.payload as { project: { id: string } }).project.id).sort())
        .toEqual([other.id, project.id].sort());

      events.length = 0;
      service.patchProject(project.id, { context: "Updated." });
      expect(events.filter((event) => event.type === "projects.changed")).toHaveLength(1);

      events.length = 0;
      service.deleteProject(other.id);
      const removed = events.filter((event) => event.type === "projects.changed");
      expect(removed.map((event) => event.payload)).toContainEqual({ projectId: other.id, removed: true });
      const detached = events.filter((event) =>
        (event.type === "thread.changed" || event.type === "threads.changed")
        && "thread" in ((event.payload ?? {}) as object));
      expect(detached.length).toBeGreaterThanOrEqual(2);
      expect(service.store.getThread(thread.id)?.projectId).toBeNull();
      unsubscribe();
    } finally {
      await service.stop();
    }
  });
});

describe("conversation project dispatch bounds", () => {
  it("fails an oversized queued promotion without calling the operator", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
        }),
        onTurn(body) { turnBodies.push(body); },
      }),
    });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      await service.startTurn(thread.id, { text: "Initial task" });
      await waitFor(() => stream !== undefined);
      // Queue while the first turn is active, then enlarge the context past
      // the turn bound before the queue drains.
      const receipt = service.submit(thread.id, {
        submissionId: "11111111-1111-4111-8111-111111111111",
        text: "Steer this",
      });
      expect(receipt.outcome).toBe("live-input");
      service.patchProject(project.id, { context: `Enlarged ${"x".repeat(WEB_MAX_TURN_TEXT_CHARACTERS)}` });
      stream?.enqueue(encoder.encode(`${JSON.stringify({ kind: "finish", finalText: "done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "failed");

      expect(turnBodies).toHaveLength(1);
      expect(service.store.getThread(thread.id)?.runState).toMatchObject({
        status: "failed",
        error: { code: "operator_too_large" },
      });
      const userMessages = service.thread(thread.id).messages.filter((message) => message.role === "user");
      expect(userMessages.map((message) => message.parts)).toContainEqual([{ type: "text", text: "Steer this" }]);
      expect(JSON.stringify(userMessages)).not.toContain("project_context");
    } finally {
      await service.stop();
    }
  });

  it("bounds an oversized wake follow-up without creating a turn", async () => {
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({
      fetchImpl: operatorFetch({ onTurn(body) { turnBodies.push(body); } }),
    });
    try {
      const project = service.createProject({ sourceId: "agent-one", name: "P", context: "C." });
      const thread = service.createThread("agent-one", { projectId: project.id });
      const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      const receipt = await service.deliverNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: terminal.wake.deliveryKey,
        threadId: thread.id,
        processJob: terminal,
        wakePrompt: "x".repeat(WEB_MAX_TURN_TEXT_CHARACTERS),
      });
      expect(receipt).toMatchObject({
        delivery: { delivered: false, code: "process_job_wake_failed", retryable: false },
      });
      expect(turnBodies).toHaveLength(0);
      expect(service.store.getThread(thread.id)?.runState.status).toBe("idle");
      // The durable job card is intake state, not a turn: nothing may carry a turn.
      expect(service.thread(thread.id).messages.every((message) => message.turnId === undefined)).toBe(true);
    } finally {
      await service.stop();
    }
  });
});


describe("authenticated console wake callback", () => {
  it("publishes wake schedule summaries and applies tool operations through the turn-bound ingress", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({ fetchImpl: operatorFetch({
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }) });
    const ingress = await startWebNotificationIngress(service);
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Schedule a check-in" });
      await waitFor(() => stream !== undefined);
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: service.store.activeTurn(thread.id)!.id };
      const call = await createWebConsoleToolClient(scope, { stateDir: service.store.paths.root });
      const events: WebEvent[] = [];
      const unsubscribe = service.subscribe((event) => { events.push(event); });
      try {
        const get = () => call({ operationId: randomUUID(), tool: "GetWakeSchedule", args: {} });
        expect(await get()).toEqual({ schedule: null });
        const future = new Date(Date.now() + 15 * 60_000).toISOString().slice(0, 16);
        const created = await call({ operationId: randomUUID(), tool: "SetWakeSchedule", args: { kind: "once", timezone: "UTC", localAt: future, compactFirst: true } });
        expect(created).toMatchObject({ schedule: { threadId: thread.id, revision: 1, definition: { compactFirst: true } } });
        expect(events.slice(-2)).toMatchObject([
          { type: "thread.changed", payload: { thread: { wakeSchedule: { kind: "once", revision: 1 } } } },
          { type: "threads.changed", payload: { thread: { wakeSchedule: { kind: "once", revision: 1 } } } },
        ]);
        expect(await get()).toEqual(created);
        const updated = await call({ operationId: randomUUID(), tool: "SetWakeSchedule", args: { kind: "weekly", timezone: "UTC", days: [1], times: ["09:00"], expectedRevision: 1, compactFirst: false } });
        expect(updated).toMatchObject({ schedule: { revision: 2, definition: { kind: "weekly", compactFirst: false } } });
        await expect(call({ operationId: randomUUID(), tool: "ClearWakeSchedule", args: { expectedRevision: 1 } })).rejects.toMatchObject({ code: "wake_revision_conflict" });
        expect(await call({ operationId: randomUUID(), tool: "ClearWakeSchedule", args: { expectedRevision: 2 } })).toEqual({ cleared: true });
        expect(events.slice(-2)).toMatchObject([
          { type: "thread.changed", payload: { thread: { id: thread.id } } },
          { type: "threads.changed", payload: { thread: { id: thread.id } } },
        ]);
        expect(service.store.getThread(thread.id)?.wakeSchedule).toBeUndefined();
        expect(await get()).toEqual({ schedule: null });
      } finally { unsubscribe(); }
    } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
  });
});

describe("authenticated console project callback", () => {
  it("round-trips an owner search anchor through prose pages without granting the old token or mutating the target", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({ fetchImpl: operatorFetch({
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }) });
    const ingress = await startWebNotificationIngress(service);
    try {
      const target = service.createThread("agent-one");
      const previous = service.store.beginTurn({ threadId: target.id, text: "How should the tiles fit?", attachmentIds: [] });
      service.store.completeTurn(previous.turnId, "Use a mosaic border.");
      const next = service.store.beginTurn({ threadId: target.id, text: "Which color?", attachmentIds: [] });
      service.store.completeTurn(next.turnId, "Blue.");
      service.store.patchThread(target.id, { archived: true });
      const before = service.store.getThread(target.id);
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Find the earlier decision" });
      await waitFor(() => stream !== undefined);
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: service.store.activeTurn(thread.id)!.id };
      const options = { stateDir: service.store.paths.root };
      const legacy = await createWebConsoleToolClient(scope, options);
      const call = await createWebConsoleToolClient({ ...scope, readConversation: true }, options);
      const search = { operationId: randomUUID(), tool: "SearchConversations" as const, args: { query: "mosaic" } };
      const baseline = await legacy(search);
      const found = await call(search);
      const hits = found.conversations as { id: string; readAnchorMessageId: string }[];
      expect(hits).toHaveLength(1);
      const { id, readAnchorMessageId } = hits[0]!;
      expect(id).toBe(target.id);
      expect(readAnchorMessageId).toBe(previous.assistantMessageId);
      expect((baseline.conversations as Record<string, unknown>[])[0]).not.toHaveProperty("readAnchorMessageId");
      const operation = { operationId: randomUUID(), tool: "ReadConversation" as const,
        args: { conversationId: id, anchorMessageId: readAnchorMessageId, limit: 1 } };
      await expect(legacy(operation)).rejects.toMatchObject({ code: "console_tool_unavailable" });
      await expect(createWebConsoleToolClient({ ...scope, sourceId: "agent-two", readConversation: true }, options))
        .rejects.toMatchObject({ code: "console_tool_revoked" });
      await expect(call({ ...operation, args: { ...operation.args, readConversation: true } })).rejects.toMatchObject({ code: "invalid_console_tool" });
      const anchor = await call(operation);
      expect(anchor).toMatchObject({ messages: [{ role: "assistant", text: "Use a mosaic border." }], untrusted: true });
      await expect(call({ ...operation, args: { conversationId: id, cursor: anchor.olderCursor } }))
        .resolves.toMatchObject({ messages: [{ text: "How should the tiles fit?" }] });
      await expect(call({ ...operation, args: { conversationId: id, cursor: anchor.newerCursor } }))
        .resolves.toMatchObject({ messages: [{ text: "Which color?" }] });
      expect(service.store.getThread(target.id)).toEqual(before);
      const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
      try { expect(database.prepare("SELECT count(*) AS n FROM console_tool_operations").get()).toEqual({ n: 0 }); }
      finally { database.close(); }
      await service.cancelTurn(thread.id);
      await expect(call(operation)).rejects.toMatchObject({ code: "console_tool_revoked" });
    } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
  });

  it("binds dated search opt-in to the owner-issued web capability and revokes it at settlement", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({ fetchImpl: operatorFetch({
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }) });
    const ingress = await startWebNotificationIngress(service);
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Morgan requests pottery notes" });
      await waitFor(() => stream !== undefined);
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: service.store.activeTurn(thread.id)!.id };
      const options = { stateDir: service.store.paths.root };
      const legacy = await createWebConsoleToolClient(scope, options);
      const rich = await createWebConsoleToolClient({ ...scope, datedSnippets: true }, options);
      const operation = { operationId: randomUUID(), tool: "SearchConversations" as const, args: { query: "pottery", dated: true, role: "user" } };
      await expect(legacy(operation)).rejects.toMatchObject({ code: "conversation_search_unavailable" });
      const found = await rich(operation);
      expect(found).toMatchObject({ conversations: [{ id: thread.id, match: { kind: "message", role: "user", messageId: expect.any(String), createdAt: expect.any(String), consoleUrl: `/?thread=${thread.id}` } }], truncated: false });
      // Issuing the rich capability must not upgrade the existing legacy token.
      await expect(legacy(operation)).rejects.toMatchObject({ code: "conversation_search_unavailable" });
      await expect(rich({ ...operation, args: { query: "pottery", datedSnippets: true } })).rejects.toMatchObject({ code: "invalid_console_tool" });
      const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
      try { expect(database.prepare("SELECT count(*) AS n FROM console_tool_operations").get()).toEqual({ n: 0 }); }
      finally { database.close(); }
      const endpoint = new URL("/internal/v1/console-tools", ingress.url);
      expect((await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...scope, datedSnippets: true }) })).status).toBe(401);
      stream?.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Notes found" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      await expect(rich(operation)).rejects.toMatchObject({ code: "console_tool_revoked" });
    } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
  });

  it("commits create-and-attach once, binds source and turn, then rejects late calls", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const service = await createService({ fetchImpl: operatorFetch({
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }) });
    const ingress = await startWebNotificationIngress(service);
    try {
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Organize this conversation" });
      await waitFor(() => stream !== undefined);
      const turnId = service.store.activeTurn(thread.id)!.id;
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId };
      const options = { stateDir: service.store.paths.root };
      const call = await createWebConsoleToolClient(scope, options);
      await expect(createWebConsoleToolClient({ ...scope, sourceId: "wrong-source" }, options)).rejects.toMatchObject({ code: "console_tool_revoked" });
      const tagEvents: WebEvent[] = [];
      const unlistenTags = service.subscribe((event) => { tagEvents.push(event); });
      const tagOperation = { operationId: randomUUID(), tool: "CreateTag" as const, args: { name: "planning", color: "green" } };
      const tagResult = await call(tagOperation);
      expect(tagEvents.at(-1)).toMatchObject({ type: "tags.changed", payload: { tag: { id: tagResult.tagId } } });
      const count = tagEvents.length;
      expect(await call(tagOperation)).toEqual(tagResult);
      expect(tagEvents).toHaveLength(count);
      await call({ operationId: randomUUID(), tool: "UpdateConversationTags", args: { add: [tagResult.tagId] } });
      expect(tagEvents.at(-1)).toMatchObject({ type: "threads.changed", payload: { thread: { tagIds: [tagResult.tagId] } } });
      await call({ operationId: randomUUID(), tool: "DeleteTag", args: { tagId: tagResult.tagId } });
      expect(tagEvents.at(-1)).toMatchObject({ type: "tags.changed", payload: { tagId: tagResult.tagId, removed: true } });
      const readRevision = service.store.getThread(thread.id)!.revision;
      const readOperation = { operationId: randomUUID(), tool: "MarkConversationRead" as const, args: {} };
      expect(await call(readOperation)).toEqual({ conversationId: thread.id, readRevision });
      expect(tagEvents.slice(-2)).toMatchObject([
        { type: "thread.changed", payload: { thread: { id: thread.id, revision: readRevision, readRevision } } },
        { type: "threads.changed", payload: { thread: { id: thread.id, revision: readRevision, readRevision } } },
      ]);
      const afterRead = tagEvents.length;
      await call(readOperation);
      expect(tagEvents).toHaveLength(afterRead);
      unlistenTags();
      const operation = { operationId: randomUUID(), tool: "CreateProject" as const, args: { name: "Created by tool", color: "rose", attachCurrentConversation: true } };
      const result = await call(operation);
      expect(result).toMatchObject({ projectId: expect.any(String), attachment: { conversationId: thread.id, projectId: null, disposition: "pending" } });
      expect(await call(operation)).toEqual(result);
      expect(service.projects("agent-one")).toHaveLength(1);
      await expect(call({ ...operation, args: { name: "Conflicting" } })).rejects.toMatchObject({ code: "operation_conflict" });
      const independent = await call({ ...operation, operationId: randomUUID() });
      expect(independent.projectId).not.toBe(result.projectId);
      expect(service.projects("agent-one")).toHaveLength(2);
      await expect(call({ operationId: randomUUID(), tool: "CreateConversation", args: { title: "x".repeat(81) } })).rejects.toMatchObject({ code: "invalid_console_tool" });
      expect(service.store.listThreadsPage({ sourceId: "agent-one", archived: false }).threads).toHaveLength(1);
      const created = await call({ operationId: randomUUID(), tool: "CreateConversation", args: { title: "A new topic", projectId: result.projectId } });
      expect(service.store.getThread(String(created.conversationId))?.runState.status).toBe("idle");
      const notification = service.store.completeNotification(service.store.reserveNotification({ sourceId: "agent-one", triggerKind: "webhook", deliveryKey: "webhook:console-tools:one", text: "A retained notification" }));
      const movedNotification = await call({ operationId: randomUUID(), tool: "SetConversationProject", args: { conversationId: notification.thread!.id, projectId: result.projectId } });
      expect(movedNotification).toMatchObject({ projectId: result.projectId, disposition: "applied" });
      const originAgent = service.store.getAgent("agent-one")!;
      service.store.replaceAgents([originAgent, { ...originAgent, sourceId: "foreign-agent" }]);
      const foreignProject = service.store.createProject({ sourceId: "foreign-agent", name: "Private" });
      await expect(call({ operationId: randomUUID(), tool: "GetProject", args: { projectId: foreignProject.id } })).rejects.toMatchObject({ code: "project_not_found" });
      const foreignThread = service.store.createThread("foreign-agent");
      await expect(call({ operationId: randomUUID(), tool: "SetConversationProject", args: { conversationId: foreignThread.id, projectId: result.projectId } })).rejects.toMatchObject({ code: "thread_not_found" });
      const endpoint = new URL("/internal/v1/console-tools", ingress.url);
      expect((await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
      expect((await fetch(endpoint, { method: "POST", headers: { origin: "https://foreign.invalid" }, body: "{}" })).status).toBe(403);
      stream?.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(service.store.getThread(thread.id)?.projectId).toBe(independent.projectId);
      await expect(call({ operationId: randomUUID(), tool: "ListProjects", args: {} })).rejects.toMatchObject({ code: "console_tool_revoked" });
    } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
  });

  it("advertises and authorizes the capability on a background host wake, and never on a cron channel", async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const turnBodies: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({
      onTurn(body) { turnBodies.push(body); },
      cronOverview: operatorCronOverview(),
      turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
    }) });
    const ingress = await startWebNotificationIngress(service);
    try {
      const thread = service.createThread("agent-one");
      const terminal = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      await expect(service.deliverNotification({
        sourceId: "agent-one",
        triggerKind: "job",
        deliveryKey: terminal.wake.deliveryKey,
        threadId: thread.id,
        processJob: terminal,
        wakePrompt: "Inspect the completed worker result",
      })).resolves.toMatchObject({ delivery: { delivered: true } });
      await waitFor(() => stream !== undefined);
      const wakeBody = turnBodies.at(-1) as { metadata?: { web?: Record<string, unknown> } } | undefined;
      expect(wakeBody?.metadata?.web).toMatchObject({ consoleProjects: { schema: 1 } });
      // Title writability stays interactive-only; this change covers console tools alone.
      expect(wakeBody?.metadata?.web).not.toHaveProperty("conversationTitle");
      expect(wakeBody?.metadata?.web).not.toHaveProperty("agentLogo");

      // The wake turn holds a real turn-bound capability, not merely the hint.
      const turnId = service.store.activeTurn(thread.id)!.id;
      const call = await createWebConsoleToolClient(
        { sourceId: "agent-one", threadId: thread.id, turnId },
        { stateDir: service.store.paths.root },
      );
      await expect(createWebConsoleToolClient({ sourceId: "agent-one", threadId: thread.id, turnId, datedSnippets: true },
        { stateDir: service.store.paths.root })).rejects.toMatchObject({ code: "console_tool_revoked" });
      await expect(createWebConsoleToolClient({ sourceId: "agent-one", threadId: thread.id, turnId, readConversation: true },
        { stateDir: service.store.paths.root })).rejects.toMatchObject({ code: "console_tool_revoked" });
      await expect(createWebAgentLogoClient({ sourceId: "agent-one", threadId: thread.id, turnId },
        { stateDir: service.store.paths.root })).rejects.toMatchObject({ code: "console_tool_revoked" });
      await expect(call({ operationId: randomUUID(), tool: "ReadConversation", args: { conversationId: thread.id } }))
        .rejects.toMatchObject({ code: "console_tool_unavailable" });
      const created = await call({ operationId: randomUUID(), tool: "CreateProject", args: { name: "Woken by a job", attachCurrentConversation: true } });
      expect(created).toMatchObject({ projectId: expect.any(String), attachment: { conversationId: thread.id, disposition: "pending" } });

      stream?.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "done" })}\n`));
      stream?.close();
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(service.store.getThread(thread.id)?.projectId).toBe(created.projectId);
      // Settlement still revokes it.
      await expect(call({ operationId: randomUUID(), tool: "ListProjects", args: {} })).rejects.toMatchObject({ code: "console_tool_revoked" });

      // A cron channel keeps its own exclusion, wake or not.
      const cronThreadId = (await service.cronOverview("agent-one")).jobs[0]!.threadId;
      expect(() => service.assertConsoleToolTurn({ sourceId: "agent-one", threadId: cronThreadId, turnId }))
        .toThrowError(expect.objectContaining({ code: "console_tool_revoked" }));
    } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
  });
});

describe("conversation tags service", () => {
  it("emits tag and membership payloads and injects only operator-facing text", async () => {
    const bodies: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ onTurn(body) { bodies.push(body); } }) });
    const events: WebEvent[] = [];
    const unsubscribe = service.subscribe((event) => { events.push(event); });
    try {
      const tag = service.createTag({ sourceId: "agent-one", name: "planning", color: "green" });
      expect(events.at(-1)).toMatchObject({ type: "tags.changed", payload: { tag } });
      expect(service.tags("agent-one")).toEqual([tag]);
      const thread = service.createThread("agent-one");
      const updated = service.patchThread(thread.id, { tagIds: [tag.id] });
      expect(events).toContainEqual(expect.objectContaining({ type: "thread.changed", payload: { thread: updated } }));
      expect(events).toContainEqual(expect.objectContaining({ type: "threads.changed", payload: { thread: updated } }));
      const eventCount = events.length;
      expect(service.patchThread(thread.id, { tagIds: [tag.id, tag.id] }).revision).toBe(updated.revision);
      expect(events).toHaveLength(eventCount);
      await service.startTurn(thread.id, { text: "Canonical text" });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(bodies[0]?.text).toBe('<conversation_tags>"planning"</conversation_tags>\n\nCanonical text');
      expect((bodies[0]?.metadata as { web?: { ownerText?: string } })?.web?.ownerText).toBe("Canonical text");
      const persistedUserMessage = service.thread(thread.id).messages.find((message) => message.role === "user")!;
      const web = (bodies[0]?.metadata as { web: { userMessageId: string; turnId: string } }).web;
      expect(web.userMessageId).toBe(persistedUserMessage.id);
      expect(service.store.getMessage(web.userMessageId)?.id).toBe(persistedUserMessage.id);
      expect(web.userMessageId).not.toBe(web.turnId);
      expect(service.thread(thread.id).messages.find((message) => message.role === "user")?.parts).toEqual([{ type: "text", text: "Canonical text" }]);
      const edited = service.patchTag(tag.id, { name: "reviewing" });
      expect(events.at(-1)).toMatchObject({ type: "tags.changed", payload: { tag: edited } });
      service.deleteTag(tag.id);
      expect(events.at(-1)).toMatchObject({ type: "tags.changed", payload: { tagId: tag.id, removed: true } });
      expect(events.at(-2)).toMatchObject({ type: "threads.changed", payload: { thread: { id: thread.id, tagIds: [] } } });
    } finally { unsubscribe(); await service.stop(); }
  });
});

describe("conversation marker delivery", () => {
  it("announces every marker to all subscribers and dispatches each window on start and submit without changing stored text", async () => {
    let time = Date.parse("2026-09-16T08:00:00Z");
    const bodies: Record<string, unknown>[] = [];
    const service = await createService({ clock: () => new Date(time), fetchImpl: operatorFetch({ onTurn(body) { bodies.push(body); } }) });
    try {
      const tabs: WebEvent[][] = [[], []];
      for (const tab of tabs) service.subscribe((event) => { tab.push(event); });
      const p = service.createProject({ sourceId: "agent-one", name: "Console work" });
      const thread = service.createThread("agent-one", { projectId: p.id });
      await service.startTurn(thread.id, { text: "first", model: "provider/default", effort: "low" });
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(bodies[0]?.text).toContain('- project changed: none → "Console work"');
      time = Date.parse(service.thread(thread.id).messages.at(-1)!.createdAt) + 13_200_000;
      const receipt = service.submit(thread.id, { submissionId: randomUUID(), text: "second </conversation_markers>", model: "provider/fallback", effort: "high" });
      expect(receipt.outcome).toBe("turn");
      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      expect(bodies[1]?.text).toContain("- model changed: provider/default (low) → provider/fallback (high)");
      expect(bodies[1]?.text).toContain("- conversation resumed ");
      expect(bodies[1]?.text).toContain("after 3h 40m idle");
      expect(bodies[1]?.text).not.toContain("project changed");
      expect(bodies[1]?.text).toMatch(/second ‹\/conversation_markers>$/u);
      expect((bodies[1]?.metadata as { web?: { ownerText?: string } })?.web?.ownerText).toBe("second ‹/conversation_markers>");
      const rows = service.thread(thread.id).messages;
      expect(rows.filter((m) => m.role === "user").at(-1)?.parts).toEqual([{ type: "text", text: "second </conversation_markers>" }]);
      const markers = rows.filter((m) => m.parts[0]?.type === "conversation-marker");
      expect(markers).toHaveLength(3);
      for (const tab of tabs) {
        const ids = tab.filter((e) => e.type === "message.changed").map((e) => (e.payload as { messageId: string }).messageId);
        for (const marker of markers) expect(ids.filter((id) => id === marker.id)).toHaveLength(1);
      }
      // Idle membership changes also announce themselves, with no turn needed.
      service.patchThread(thread.id, { projectId: null });
      const idleMarker = service.thread(thread.id).messages.at(-1)!;
      expect(idleMarker.parts[0]).toMatchObject({ type: "conversation-marker", kind: "project", after: null });
      for (const tab of tabs) expect(tab.some((e) => e.type === "message.changed" && (e.payload as { messageId: string }).messageId === idleMarker.id)).toBe(true);
    } finally { await service.stop(); }
  });
});


describe("adaptive stream persistence pacing", () => {
  it("keeps small replies at 50 ms and caps a large turn at 250 ms with final byte equality", async () => {
    const service = await createService();
    const thread = service.createThread("agent-one");
    const turn = service.store.beginTurn({ threadId: thread.id, text: "large reply", attachmentIds: [] });
    vi.useFakeTimers();
    try {
      let writes = 0;
      const coalescer = new StreamFrameCoalescer(async (frames) => {
        writes++;
        return service.store.applyStreamFrames(turn.turnId, frames).serializedBytes ?? 0;
      }, () => { throw new Error("Unexpected persistence failure"); });
      coalescer.push({ kind: "append", delta: "small" });
      await vi.advanceTimersByTimeAsync(49);
      expect(writes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(writes).toBe(1);
      coalescer.push({ kind: "append", delta: "x".repeat(6 * 1024 * 1024) });
      await vi.advanceTimersByTimeAsync(50);
      expect(writes).toBe(2);
      for (let index = 0; index < 100; index++) {
        coalescer.push({ kind: "append", delta: "z" });
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(writes).toBe(6); // Four bounded rewrites, not twenty, in this second.
      coalescer.push({ kind: "append", delta: "final" });
      await coalescer.flush(); // Settlement always drains immediately.
      service.store.completeTurn(turn.turnId);
      expect(service.store.getMessage(turn.assistantMessageId)?.parts)
        .toEqual([{ type: "text", text: "small" + "x".repeat(6 * 1024 * 1024) + "z".repeat(100) + "final" }]);
      coalescer.close();
    } finally { vi.useRealTimers(); await service.stop(); }
  });

  it("paces by measured persistence duration even when the snapshot is small", async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now");
    try {
      clock.mockReturnValueOnce(0).mockReturnValueOnce(100);
      const persist = vi.fn(async () => 1);
      const coalescer = new StreamFrameCoalescer(persist, () => {});
      coalescer.push({ kind: "append", delta: "one" });
      await vi.advanceTimersByTimeAsync(50);
      coalescer.push({ kind: "append", delta: "two" });
      await vi.advanceTimersByTimeAsync(249);
      expect(persist).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(persist).toHaveBeenCalledTimes(2);
      coalescer.close();
    } finally { clock.mockRestore(); vi.useRealTimers(); }
  });
});


describe("1M web selection", () => {
  it.each([true, false])("prefers shortlist capability over contradictory cached catalog metadata (%s)", async (supported) => {
    const ref = "openai-codex:gpt-6.1-sol";
    const upstream = operatorFetch({ modelsPage: { models: [{ id: "gpt-6.1-sol", name: "Synthetic GPT", provider: "openai-codex", providerLabel: "Synthetic", ...(!supported ? { supportsContext1M: true } : {}) }], truncated: false } });
    const service = await createService({ fetchImpl: async (input, init) => {
      const response = await upstream(input, init);
      if (!String(input).endsWith("/v1/info")) return response;
      const info = await response.json() as Record<string, unknown>;
      return new Response(JSON.stringify({ ...info, model: ref, models: [ref], modelOptions: { [ref]: supported ? { supportsContext1M: true } : {} } }), { headers: { "content-type": "application/json" } });
    } });
    await service.bootstrap();
    try {
      await service.agentModels("agent-one", { provider: "openai-codex", limit: 50 });
      if (supported) expect(service.createThread("agent-one", { context1M: false }).runContext1M).toBe(false);
      else expect(() => service.createThread("agent-one", { context1M: false })).toThrow(/1M context/u);
    } finally { await service.stop(); }
  });

  it("filters a retained unsupported context flag when a queued input is promoted", async () => {
    const seen: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ turns: (body) => {
      seen.push(body); return `${JSON.stringify({ type: "finish", text: "synthetic queued answer" })}\n`;
    } }) });
    await service.bootstrap();
    try {
      const thread = service.createThread("agent-one");
      service.store.patchThread(thread.id, { context1M: true }); // Older durable selection; no current eligibility.
      const reserved = service.store.reserveLiveInput(thread.id, "synthetic queued question");
      service.store.queueLiveInput(reserved.input.id);
      const database = new DatabaseSync(service.store.paths.database, { readOnly: true });
      try { expect(database.prepare("SELECT context_1m FROM live_inputs WHERE id = ?").get(reserved.input.id)).toMatchObject({ context_1m: 1 }); }
      finally { database.close(); }
      service.submitLiveInput(thread.id, "synthetic next question"); // Public drain path promotes the retained head.
      await waitFor(() => seen.length > 0);
      expect((seen[0]?.metadata as { web: Record<string, unknown> }).web).not.toHaveProperty("context1M");
    } finally { await service.stop(); }
  });
  it("validates explicit selections, forwards false and clears unsupported switches atomically", async () => {
    const ref = "openai-codex:gpt-6.1-sol";
    const other = "openai:gpt-6-sol";
    const spark = "openai-codex:gpt-5.3-codex-spark";
    const seen: Record<string, unknown>[] = [];
    const upstream = operatorFetch({ turns: (body) => { seen.push(body); return `${JSON.stringify({ type: "finish", text: "synthetic answer" })}\n`; } });
    const service = await createService({ fetchImpl: async (input, init) => {
      const response = await upstream(input, init);
      if (!String(input).endsWith("/v1/info")) return response;
      const info = await response.json() as Record<string, unknown>;
      return new Response(JSON.stringify({ ...info, model: ref, models: [ref, other, spark], modelOptions: {
        [ref]: { supportsContext1M: true, context1M: false }, [other]: { supportsContext1M: true, context1M: false }, [spark]: {},
      } }), { headers: { "content-type": "application/json" } });
    } });
    await service.bootstrap();
    try {
      expect(() => service.createThread("agent-one", { model: spark, context1M: false })).toThrow(/1M context/u);
      service.setAgentRunDefaults("agent-one", { model: null, effort: null, context1M: true });
      const thread = service.createThread("agent-one");
      expect(thread.runContext1M).toBe(true);
      const onOther = service.patchThread(thread.id, { model: other }); expect(onOther.runContext1M).toBe(true);
      const onSpark = service.patchThread(thread.id, { model: spark }); expect(onSpark.runContext1M).toBeUndefined();
      expect(() => service.patchThread(thread.id, { context1M: true })).toThrow(/1M context/u);
      service.patchThread(thread.id, { model: ref, context1M: false });
      await service.startTurn(thread.id, { text: "synthetic question" });
      await waitFor(() => seen.length > 0);
      expect((seen[0]?.metadata as { web?: { context1M?: boolean } }).web?.context1M).toBe(false);
    } finally { await service.stop(); }
  });

  const contextOf = (body: Record<string, unknown> | undefined): boolean | undefined =>
    (body?.metadata as { web?: { context1M?: boolean } } | undefined)?.web?.context1M;

  it("switches an already-used conversation both ways on the same model for every send path", async () => {
    const ref = "openai-codex:gpt-6.1-sol";
    const seen: Record<string, unknown>[] = [];
    const upstream = operatorFetch({ turns: (body) => { seen.push(body); return `${JSON.stringify({ type: "finish", text: "synthetic answer" })}\n`; } });
    const service = await createService({ fetchImpl: async (input, init) => {
      const response = await upstream(input, init);
      if (!String(input).endsWith("/v1/info")) return response;
      const info = await response.json() as Record<string, unknown>;
      return new Response(JSON.stringify({ ...info, model: ref, models: [ref], modelOptions: { [ref]: { supportsContext1M: true, context1M: false } } }), { headers: { "content-type": "application/json" } });
    } });
    await service.bootstrap();
    const idle = (threadId: string) => waitFor(() => service.store.getThread(threadId)?.runState.status !== "running");
    try {
      const thread = service.createThread("agent-one");
      // A completed standard-window turn makes this a previously started conversation.
      await service.startTurn(thread.id, { text: "synthetic opener" });
      await waitFor(() => seen.length === 1); await idle(thread.id);
      expect(contextOf(seen[0])).toBeUndefined();
      const sends: readonly ((text: string) => Promise<unknown>)[] = [
        // Composer: the console names the selected model and inherits the rest.
        async (text) => service.submit(thread.id, { submissionId: randomUUID(), text, model: ref }),
        // Quick reply chips and blank selections inherit everything.
        async (text) => service.submit(thread.id, { submissionId: randomUUID(), text }),
        async (text) => service.startTurn(thread.id, { text }),
      ];
      const expected: boolean[] = [];
      for (const [index, enabled] of [true, false, true].entries()) {
        expect(service.patchThread(thread.id, { context1M: enabled }).runContext1M).toBe(enabled);
        for (const send of sends) {
          await send(`synthetic ${index} ${expected.length}`);
          expected.push(enabled);
          await waitFor(() => seen.length === expected.length + 1); await idle(thread.id);
        }
      }
      expect(seen.slice(1).map(contextOf)).toEqual(expected);
      // Clearing the conversation override returns to inheritance, not explicit false.
      service.patchThread(thread.id, { context1M: null });
      await service.startTurn(thread.id, { text: "synthetic inherited" });
      await waitFor(() => seen.length === expected.length + 2);
      expect(contextOf(seen.at(-1))).toBeUndefined();
    } finally { await service.stop(); }
  });

  describe("catalog-only 1M selections after a console restart", () => {
    const shortlist = "openai-codex:gpt-6-mini";
    const codexOnly = "openai-codex:gpt-6.1-sol";
    const codexRetired = "openai-codex:gpt-6.0-sol";
    const openaiOnly = "openai:gpt-6-terra";
    const advert = (provider: string, id: string) => ({ id, name: `Synthetic ${id}`, provider, providerLabel: "Synthetic", supportsContext1M: true, context1M: false });

    const harness = async () => {
      const seen: Record<string, unknown>[] = [];
      const modelRequests: URL[] = [];
      const catalogs: Record<string, { models: ReturnType<typeof advert>[] } | "fail"> = {
        "openai-codex": { models: [advert("openai-codex", "gpt-6.1-sol"), advert("openai-codex", "gpt-6.0-sol")] },
        openai: { models: [advert("openai", "gpt-6-terra")] },
      };
      let now = Date.parse("2030-01-01T09:00:00.000Z");
      const upstream = operatorFetch({ turns: (body) => { seen.push(body); return `${JSON.stringify({ type: "finish", text: "synthetic answer" })}\n`; } });
      const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/v1/models")) {
          modelRequests.push(url);
          const catalog = catalogs[url.searchParams.get("provider") ?? ""];
          if (catalog === "fail") return Response.json({ error: { code: "unavailable", message: "Synthetic outage." } }, { status: 503 });
          return Response.json({ models: catalog?.models ?? [], truncated: false });
        }
        const response = await upstream(input, init);
        if (!url.pathname.endsWith("/v1/info")) return response;
        const info = await response.json() as Record<string, unknown>;
        return new Response(JSON.stringify({ ...info, model: shortlist, models: [shortlist], modelOptions: { [shortlist]: {} },
          providers: [{ id: "openai-codex", label: "Synthetic" }, { id: "openai", label: "Synthetic" }, { id: "fictional", label: "Fictional" }] }),
        { headers: { "content-type": "application/json" } });
      };
      const base = await temporaryRoot();
      cleanup.push(base);
      const options = { stateDir: join(base, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
        discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl, clock: () => new Date(now) };
      const first = await WebService.create(options);
      await first.bootstrap();
      const ids: Record<string, string> = {};
      try {
        // The picker fetched these catalogs before the operator chose from them.
        await first.agentModels("agent-one", { provider: "openai-codex", limit: 50 });
        await first.agentModels("agent-one", { provider: "openai", limit: 50 });
        const choose = (model: string, context1M?: boolean) => {
          const id = first.createThread("agent-one").id;
          first.patchThread(id, { model, ...(context1M === undefined ? {} : { context1M }) });
          return id;
        };
        // The oldest conversations hold the 1M choices; many newer ones use
        // unrelated or already shortlisted models.
        ids.codex = choose(codexOnly, true);
        ids.retired = choose(codexRetired, true);
        ids.openai = choose(openaiOnly, false);
        for (let index = 0; index < 9; index += 1) choose(`fictional:model-${index}`);
        for (let index = 0; index < 3; index += 1) choose(shortlist);
      } finally { await first.stop(); }
      modelRequests.length = 0;
      return {
        seen, modelRequests, catalogs, ids,
        advance: (ms: number) => { now += ms; },
        restart: async () => { const service = await WebService.create(options); await service.bootstrap(); return service; },
      };
    };

    const dispatched = async (service: WebService, seen: Record<string, unknown>[], threadId: string, model: string) => {
      const before = seen.length;
      service.submit(threadId, { submissionId: randomUUID(), text: "synthetic after restart", model });
      await waitFor(() => seen.length === before + 1);
      await waitFor(() => service.store.getThread(threadId)?.runState.status !== "running");
      return contextOf(seen.at(-1));
    };

    it("revalidates every persisted GPT selection on the 1M providers only, however old", async () => {
      const run = await harness();
      const service = await run.restart();
      try {
        expect(run.modelRequests.map((url) => url.searchParams.get("provider")).sort()).toEqual(["openai", "openai-codex"]);
        expect(run.modelRequests.every((url) => !url.searchParams.has("q"))).toBe(true);
        await service.refreshAgents();
        expect(run.modelRequests).toHaveLength(2);
        expect(await dispatched(service, run.seen, run.ids.codex!, codexOnly)).toBe(true);
        expect(await dispatched(service, run.seen, run.ids.openai!, openaiOnly)).toBe(false);
        expect(service.patchThread(run.ids.codex!, { context1M: false }).runContext1M).toBe(false);
        expect(await dispatched(service, run.seen, run.ids.codex!, codexOnly)).toBe(false);
        // Every persisted ref on one provider is restored from the same walk.
        expect(await dispatched(service, run.seen, run.ids.retired!, codexRetired)).toBe(true);
      } finally { await service.stop(); }
    });

    it("isolates a failing provider, retries it later and leaves retired refs unadmitted", async () => {
      const run = await harness();
      run.catalogs.openai = "fail";
      run.catalogs["openai-codex"] = { models: [advert("openai-codex", "gpt-6.1-sol")] };
      const service = await run.restart();
      try {
        expect(run.modelRequests.map((url) => url.searchParams.get("provider")).sort()).toEqual(["openai", "openai-codex"]);
        expect(await dispatched(service, run.seen, run.ids.codex!, codexOnly)).toBe(true);
        // The live catalog no longer serves this ref: its stored choice is not dispatched or editable.
        expect(await dispatched(service, run.seen, run.ids.retired!, codexRetired)).toBeUndefined();
        expect(() => service.patchThread(run.ids.retired!, { context1M: false })).toThrow(/1M context/u);
        expect(await dispatched(service, run.seen, run.ids.openai!, openaiOnly)).toBeUndefined();
        await service.refreshAgents();
        expect(run.modelRequests).toHaveLength(2);
        run.catalogs.openai = { models: [advert("openai", "gpt-6-terra")] };
        run.advance(61_000);
        await service.refreshAgents();
        expect(run.modelRequests.slice(2).map((url) => url.searchParams.get("provider"))).toEqual(["openai"]);
        expect(await dispatched(service, run.seen, run.ids.openai!, openaiOnly)).toBe(false);
      } finally { await service.stop(); }
    });
  });
});

describe("recovery-aware process-job wakes", () => {
  it("supersedes a busy parent's old wake worker without cancelling the parent and redelivers once", async () => {
    let parent!: ReadableStreamDefaultController<Uint8Array>; const bodies: Record<string, unknown>[] = [];
    const service = await createService({ fetchImpl: operatorFetch({ supportsProcessJobWakeAdmission: true,
      onTurn: (body) => bodies.push(body), turns: (body) => body.text === "Parent asks user"
        ? new ReadableStream({ start: (controller) => { parent = controller; } })
        : '{"type":"text","text":"Recovered child"}\n{"type":"done"}\n',
    }) });
    const thread = service.createThread("agent-one"); await service.startTurn(thread.id, { text: "Parent asks user" });
    await vi.waitFor(() => expect(parent).toBeDefined());
    const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = { sourceId: "agent-one", threadId: thread.id, triggerKind: "job" as const,
      processJob: job, deliveryKey: job.wake.deliveryKey, wakePrompt: "Inspect child result" };
    const old = randomUUID(); const next = randomUUID();
    const oldWake = service.deliverNotification({ ...input, wakeRecovery: { version: 1, token: old, notCrossed: [] } });
    await vi.waitFor(() => expect(service.store.ownsProcessJobWake(input.deliveryKey, old)).toBe(true));
    const newWake = service.deliverNotification({ ...input, wakeRecovery: { version: 1, token: next, notCrossed: [old] } });
    await expect(oldWake).resolves.toMatchObject({ delivery: { ambiguous: true } });
    expect(bodies).toHaveLength(1); // ordinary parent still blocked
    parent.enqueue(new TextEncoder().encode('{"type":"done"}\n')); parent.close();
    await expect(newWake).resolves.toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    expect(bodies).toHaveLength(2); expect(bodies[1]?.processJobWakeAttempt).toBe(next);
    await expect(service.deliverNotification({ ...input, wakeRecovery: { version: 1, token: next, notCrossed: [old] } }))
      .resolves.toMatchObject({ delivery: { delivered: true } });
    expect(bodies).toHaveLength(2); await service.stop();
  });
  it("never guesses an older operator through a recovery-aware request", async () => {
    const onTurn = vi.fn(); const service = await createService({ fetchImpl: operatorFetch({ onTurn }) });
    const thread = service.createThread("agent-one"); const job = fakeProcessJob({ conversationId: `web:${thread.id}` });
    await expect(service.deliverNotification({ sourceId: "agent-one", threadId: thread.id, triggerKind: "job",
      processJob: job, deliveryKey: job.wake.deliveryKey, wakePrompt: "Inspect child",
      wakeRecovery: { version: 1, token: randomUUID(), notCrossed: [] },
    })).resolves.toMatchObject({ delivery: { delivered: false, code: "destination_channel_unavailable", retryable: true } });
    expect(service.store.ownsProcessJobWake(job.wake.deliveryKey)).toBe(false);
    expect(onTurn).not.toHaveBeenCalled(); await service.stop();
  });
});


describe("process-job dispatch generation fences", () => {
  it.each(["same", "replacement", "stopping"] as const)("rechecks %s ownership after asynchronous turn preparation", async (mode) => {
    let discovered = fakeDiscoveredAgent(); const onTurn = vi.fn();
    const service = await createService({ discoverImpl: async () => [discovered],
      fetchImpl: operatorFetch({ supportsProcessJobWakeAdmission: true, onTurn }) });
    try {
      const thread = service.createThread("agent-one");
      const budget = (service as unknown as { attachmentTurnBudget: {
        acquire(bytes: number, signal: AbortSignal): Promise<() => void>;
      } }).attachmentTurnBudget;
      const acquire = budget.acquire.bind(budget);
      vi.spyOn(budget, "acquire").mockImplementationOnce(async (...args) => {
        const release = await acquire(...args);
        if (mode === "replacement") discovered = fakeDiscoveredAgent({ source: { ...discovered.source,
          pid: 999, startedAt: "2026-09-14T12:00:00Z" } });
        await service.refreshAgents(); // even a same-generation probe installs a new client
        if (mode === "stopping") service.store.createRestartOperation({ sourceId: "agent-one",
          generation: agentGeneration(discovered), requestedAt: new Date().toISOString(),
          deadline: new Date(Date.now() + 60_000).toISOString(), approximateRunningTurns: 1 });
        return release;
      });
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      const token = randomUUID();
      const receipt = await service.deliverNotification({ sourceId: "agent-one", threadId: thread.id, triggerKind: "job",
        processJob: job, deliveryKey: job.wake.deliveryKey, wakePrompt: "Inspect child result",
        wakeRecovery: { version: 1, token, notCrossed: [] } });
      expect(receipt.delivery).toMatchObject(mode === "same" ? { delivered: true }
        : { delivered: false, code: "destination_channel_unavailable", retryable: true });
      expect(onTurn).toHaveBeenCalledTimes(mode === "same" ? 1 : 0);
      if (mode !== "same") expect(service.store.ownsProcessJobWake(job.wake.deliveryKey, token)).toBe(false);
    } finally { await service.stop(); }
  });
});


describe("undispatched process-job wake refusals", () => {
  it.each([true, false])("releases a stopping connection only when the exact claim release succeeds (%s)", async (released) => {
    const onTurn = vi.fn(); const discovered = fakeDiscoveredAgent();
    const service = await createService({ fetchImpl: operatorFetch({ supportsProcessJobWakeAdmission: true, onTurn }) });
    try {
      const thread = service.createThread("agent-one"); const token = randomUUID();
      service.store.createRestartOperation({ sourceId: "agent-one", generation: agentGeneration(discovered),
        requestedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(), approximateRunningTurns: 0 });
      if (!released) vi.spyOn(service.store, "abandonProcessJobWake").mockReturnValue(false);
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      const receipt = await service.deliverNotification({ sourceId: "agent-one", threadId: thread.id, triggerKind: "job",
        processJob: job, deliveryKey: job.wake.deliveryKey, wakePrompt: "Inspect child",
        wakeRecovery: { version: 1, token, notCrossed: [] } });
      expect(receipt.delivery).toMatchObject(released ? { delivered: false, code: "destination_channel_unavailable", retryable: true }
        : { delivered: false, ambiguous: true, retryable: false });
      expect(service.store.ownsProcessJobWake(job.wake.deliveryKey, token)).toBe(!released);
      expect(onTurn).not.toHaveBeenCalled();
    } finally { await service.stop(); }
  });
});


it("delivers an older agent's null-token process-job payload unchanged and never replays its completed claim", async () => {
  const bodies: Record<string, unknown>[] = [];
  const service = await createService({ fetchImpl: operatorFetch({ onTurn: (body) => bodies.push(body) }) });
  try {
    const thread = service.createThread("agent-one"); const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
    const input = { sourceId: "agent-one", threadId: thread.id, triggerKind: "job" as const,
      processJob: job, deliveryKey: job.wake.deliveryKey, wakePrompt: "Inspect legacy child" };
    const parsed = parseNotificationRequest(JSON.parse(JSON.stringify(input)));
    if (parsed.triggerKind !== "job") throw new Error("Expected a process-job payload");
    const reserve = vi.spyOn(service.store, "reserveProcessJobWake");
    const complete = vi.spyOn(service.store, "completeProcessJobWake");
    await expect(service.deliverNotification(parsed)).resolves.toMatchObject({ delivery: { delivered: true, disposition: "follow_up" } });
    expect(reserve.mock.calls[0]?.[0]).not.toHaveProperty("wakeRecovery");
    expect(complete.mock.calls[0]?.[0]).not.toHaveProperty("attemptToken");
    expect(bodies).toHaveLength(1); expect(bodies[0]).not.toHaveProperty("processJobWakeAttempt");
    await expect(service.deliverNotification(input)).resolves.toMatchObject({ delivery: { delivered: true } });
    expect(bodies).toHaveLength(1);
  } finally { await service.stop(); }
});


it("binds binary logo writes to an active owner turn and rechecks during a real streamed request", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const service = await createService({ fetchImpl: operatorFetch({
    turns: () => new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
  }) });
  const ingress = await startWebNotificationIngress(service);
  try {
    const thread = service.createThread("agent-one");
    await service.startTurn(thread.id, { text: "Use the mosaic logo" });
    await waitFor(() => stream !== undefined);
    const scope = { sourceId: "agent-one", threadId: thread.id, turnId: service.store.activeTurn(thread.id)!.id };
    const options = { stateDir: service.store.paths.root };
    const { token } = JSON.parse(await readFile(service.store.paths.notificationIngress, "utf8")) as { token: string };
    const jsonUrl = new URL("/internal/v1/console-tools", ingress.url);
    const logoUrl = new URL("/internal/v1/console-tools/agent-logo", ingress.url);
    const issue = async (body: object) => fetch(jsonUrl, { method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const grant = async (body: object): Promise<string> => {
      const response = await issue(body);
      expect(response.status).toBe(200);
      return (await response.json() as { capability: string }).capability;
    };
    const raw = (bearer: string, origin?: string) => fetch(logoUrl, { method: "PUT", body: logoPng(),
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/octet-stream", ...(origin ? { origin } : {}) } });
    const legacy = await grant(scope);
    const logo = await grant({ ...scope, agentLogo: true });
    expect(logo).not.toBe(legacy);
    expect((await raw(token)).status).toBe(403);
    expect((await raw(legacy)).status).toBe(403);
    expect((await raw(logo, logoUrl.origin)).status).toBe(403);
    expect((await issue({ ...scope, sourceId: "beta", agentLogo: true })).status).toBe(403);
    expect((await issue({ ...scope, turnId: "forged", agentLogo: true })).status).toBe(403);
    expect((await issue({ ...scope, agentLogo: true, readConversation: true })).status).toBe(400);
    expect((await fetch(jsonUrl, { method: "POST", headers: { authorization: `Bearer ${logo}`, "content-type": "application/json" },
      body: JSON.stringify({ tool: "ListProjects", operationId: randomUUID(), args: {} }) })).status).toBe(403);
    const write = await createWebAgentLogoClient(scope, options);
    const current = await write(logoPng());
    expect(service.store.getAgent("agent-one")?.logoUrl).toBe(current);
    await expect(write(Buffer.from("invalid file"))).rejects.toMatchObject({ status: 415, message: expect.stringContaining("512 KiB") });
    const checks = vi.spyOn(service, "assertConsoleToolTurn");
    const replacement = logoPng(96, true);
    const result = await new Promise<number>((resolveResult, reject) => {
      const request = httpRequest(logoUrl, { method: "PUT", headers: { authorization: `Bearer ${logo}`, "content-type": "application/octet-stream" } }, (response) => {
        response.resume(); response.on("end", () => resolveResult(response.statusCode!));
      });
      request.once("error", reject);
      request.write(replacement.subarray(0, 12));
      void (async () => {
        await waitFor(() => checks.mock.calls.some(([item]) => item.kind !== "external" && item.agentLogo === true));
        await service.cancelTurn(thread.id);
        request.end(replacement.subarray(12));
      })().catch((error) => { request.destroy(); reject(error); });
    });
    expect(result).toBe(403);
    expect(service.store.getAgent("agent-one")?.logoUrl).toBe(current);
    await expect(write(replacement)).rejects.toMatchObject({ status: 403 });
  } finally { try { stream?.close(); } catch { /* already settled */ } await ingress.stop(); await service.stop(); }
}, 10_000);

it("binds a one-use ordered pull to the exact live owner and releases capacity before model settlement", async () => {
  const instance = randomUUID();
  let ordinary = operatorFetch({ browserInstance: instance });
  const dispatches: { grant: string; threadId: string; userMessageId: string; turnId: string; finish: () => void }[] = [];
  const service = await createService({ fetchImpl: async (url, init) => {
    if (String(url).endsWith("/v1/info")) {
      const info = await (await ordinary(url, init)).json() as { capabilities: Record<string, unknown> };
      info.capabilities.uploadStreams = { version: 1 };
      return Response.json(info);
    }
    if (!String(url).endsWith("/v1/upload-turns")) return ordinary(url, init);
    const { uploadGrant, metadata: { web } } = JSON.parse(String(init?.body));
    return new Response(new ReadableStream({ start(controller) {
      dispatches.push({ ...web, grant: uploadGrant, finish() {
        controller.enqueue(Buffer.from('{"kind":"finish","finalText":"done"}\n'));
        controller.close();
      } });
      init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
    } }), { headers: { "content-type": "application/x-ndjson" } });
  } });
  const ingress = await startWebNotificationIngress(service);
  try {
    const { token } = JSON.parse(await readFile(service.store.paths.notificationIngress, "utf8"));
    const endpoint = new URL("/internal/v1/uploads", ingress.url);
    const thread = service.createThread("agent-one"), other = service.createThread("agent-one");
    const stage = async () => {
      const { id } = service.createUpload({ name: "unknown" });
      await writeFile(service.store.attachmentPath(service.storedAttachment(id)), "contents");
      service.completeUpload(id, 8);
      return id;
    };
    const input = { text: "", attachmentIds: [await stage()], submissionId: randomUUID() };
    const receipt = service.submit(thread.id, input);
    expect(service.submit(thread.id, input)).toEqual(receipt);
    await waitFor(() => dispatches.length === 1);
    const next = { text: "", attachmentIds: [await stage()], submissionId: randomUUID() };
    expect(() => service.submit(other.id, next)).toThrow(/transferring files/u);
    expect(service.storedAttachment(next.attachmentIds[0]!).status).toBe("staged");
    const request = (which: number, index: number, patch: Record<string, unknown> = {}, owner = true) => {
      const { grant, threadId, turnId, userMessageId } = dispatches[which]!;
      return fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...(owner ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ grant, instance, sourceId: "agent-one", threadId, turnId, userMessageId, index, ...patch }) });
    };
    expect(JSON.stringify(service.thread(thread.id))).not.toContain(dispatches[0]!.grant);
    expect((await request(0, -1, {}, false)).status).toBe(401);
    for (const key of ["grant", "instance", "sourceId", "threadId", "turnId", "userMessageId", "path"]) {
      expect((await request(0, -1, { [key]: "wrong" })).status).toBe(403);
    }
    expect((await request(0, 0)).status).toBe(403);
    expect((await request(0, -1)).status).toBe(200);
    expect((await request(0, -1)).status).toBe(403);
    expect(await (await request(0, 0)).text()).toBe("contents");
    expect((await request(0, 0)).status).toBe(403);
    expect((await request(0, 1)).status).toBe(204);
    expect((await request(0, 1)).status).toBe(403);
    service.submit(other.id, next);
    await waitFor(() => dispatches.length === 2);
    expect((await request(1, -1)).status).toBe(200);
    await service.cancelTurn(other.id);
    expect((await request(1, 0)).status).toBe(403);
    dispatches[0]!.finish();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    await service.startTurn(thread.id, { text: "", attachmentIds: [await stage()] });
    await waitFor(() => dispatches.length === 3);
    expect((await request(2, -1)).status).toBe(200);
    ordinary = operatorFetch({ browserInstance: randomUUID() });
    await service.refreshAgents();
    expect((await request(2, 0)).status).toBe(403);
    dispatches[2]!.finish();
    await waitFor(() => service.store.listActiveTurnIds().length === 0);
    expect(service.store.getThread(thread.id)?.runState.status).toBe("failed");
  } finally { await ingress.stop(); await service.stop(); }
});

it("performs one owner GET and one message rewrite per thought-only notification", async () => {
  let job: ReturnType<typeof fakeProcessJob> | undefined;
  const onJobRequest = vi.fn();
  const service = await createService({
    discoverImpl: async () => [fakeDiscoveredAgent({ processJobsBearer: "owner-token" })],
    fetchImpl: operatorFetch({ supportsJobs: true, jobForRequest: () => job, onJobRequest }),
  });
  const thread = service.createThread("agent-one");
  const child = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }), kind: "internal", instanceId: "helper", tool: "Agent", childStillBusy: true } as const;
  const send = async (revision: number) => {
    const subagentProgress = { profile: "helper", revision, toolCalls: 0, failedCalls: 0, recent: [] };
    job = { ...child, subagentProgress: { ...subagentProgress, thoughts: [{ id: "note", revision, afterTools: 0, text: `Note ${revision}`, status: "running" }] } };
    await service.deliverNotification({ sourceId: "agent-one", triggerKind: "job", threadId: thread.id,
      deliveryKey: child.wake.deliveryKey, processJob: { ...child, subagentProgress } });
    await new Promise(resolve => setImmediate(resolve));
  };
  const message = () => service.thread(thread.id).messages.at(-1)!;
  try {
    await send(1);
    const seq = message().seq;
    onJobRequest.mockClear();
    for (let i = 2; i <= 61; i++) await send(i);
    expect(JSON.stringify(message())).toContain("Note 61");
    expect({ reads: onJobRequest.mock.calls.length, writes: message().seq - seq }).toEqual({ reads: 60, writes: 60 });
  } finally { await service.stop(); }
});

it("accepts a terminal wake first without waiting for activity and retries one failed read on the bounded sweep", async () => {
  let now = Date.now();
  let job: ReturnType<typeof fakeProcessJob> | undefined;
  let reads = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const turns: unknown[] = [];
  const fetch = operatorFetch({ supportsJobs: true, jobForRequest: () => job, onTurn: body => { turns.push(body); } });
  const service = await createService({
    clock: () => new Date(now), discoverImpl: async () => [fakeDiscoveredAgent({ processJobsBearer: "owner-token" })],
    fetchImpl: async (url, init) => {
      if (String(url).includes("/v1/jobs/") && ++reads === 1) {
        await gate;
        throw new Error("transient owner read failure");
      }
      return fetch(url, init);
    },
  });
  const thread = service.createThread("agent-one");
  const progress = { profile: "helper", revision: 3, toolCalls: 1, failedCalls: 1,
    recent: [{ id: "step", toolName: "Read", status: "failed" as const }] };
  const terminal = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" }),
    kind: "internal", instanceId: "helper", tool: "Agent", childStillBusy: false, subagentProgress: progress } as const;
  job = { ...terminal, subagentProgress: { ...progress,
    recent: [{ ...progress.recent[0]!, argsSummary: "orbit.txt", resultPreview: "absent file" }],
    thoughts: [{ id: "one", revision: 1, afterTools: 0, text: "terminal thought", status: "complete" }] } };
  const send = { sourceId: "agent-one", threadId: thread.id, triggerKind: "job" as const, processJob: terminal, deliveryKey: terminal.wake.deliveryKey };
  try {
    await expect(service.deliverNotification({ ...send, wakePrompt: "Review the completed job" })).resolves.toMatchObject({ delivery: { delivered: true } });
    expect(reads).toBe(1);
    release();
    await new Promise(resolve => setImmediate(resolve));
    await service.deliverNotification(send);
    expect(reads).toBe(1);
    now += 16 * 60_000;
    await service.refreshAgents();
    await waitFor(() => reads === 2);
    const stored = JSON.stringify(service.thread(thread.id).messages);
    expect(stored).toContain("terminal thought");
    expect(stored).toContain("absent file");
    expect(JSON.stringify(turns)).not.toMatch(/terminal thought|absent file/u);
    now += 16 * 60_000;
    await service.refreshAgents();
    expect(reads).toBe(2);
  } finally { release(); await service.stop(); }
});

it.each(["busy", "refused"])("fetches terminal activity immediately when the wake is %s, including redelivery", async mode => {
  let job: ReturnType<typeof fakeProcessJob> | undefined;
  let parent: ReadableStreamDefaultController<Uint8Array> | undefined;
  const reads = vi.fn();
  const service = await createService({
    discoverImpl: async () => [fakeDiscoveredAgent({ processJobsBearer: "owner-token" })],
    fetchImpl: operatorFetch({ supportsJobs: true, jobForRequest: () => job, onJobRequest: reads,
      turns: body => body.text === "Parent request" ? new ReadableStream({ start(controller) { parent = controller; } })
        : '{"type":"done"}\n' }),
  });
  try {
    const thread = service.createThread("agent-one");
    if (mode === "busy") {
      await service.startTurn(thread.id, { text: "Parent request" });
      await vi.waitFor(() => expect(parent).toBeDefined());
    }
    const progress = { profile: "helper", revision: 3, toolCalls: 0, failedCalls: 0, recent: [] };
    const terminal = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" }),
      kind: "internal", instanceId: "helper", tool: "Agent", childStillBusy: false, subagentProgress: progress } as const;
    job = { ...terminal, subagentProgress: { ...progress,
      thoughts: [{ id: "one", revision: 1, afterTools: 0, text: "final note", status: "complete" }] } };
    const input = { sourceId: "agent-one", threadId: thread.id, triggerKind: "job" as const,
      processJob: terminal, deliveryKey: terminal.wake.deliveryKey, wakePrompt: "Inspect child" };
    const pending = service.deliverNotification({ ...input, ...(mode === "busy" ? {} : {
      wakeRecovery: { version: 1 as const, token: randomUUID(), notCrossed: [] },
    }) });
    await new Promise(resolve => setImmediate(resolve));
    const before = JSON.stringify(service.thread(thread.id).messages);
    parent?.enqueue(new TextEncoder().encode('{"type":"done"}\n')); parent?.close();
    await expect(pending).resolves.toMatchObject({ delivery: { delivered: mode === "busy" } });
    await expect(service.deliverNotification(input)).resolves.toMatchObject({ delivery: { delivered: true } });
    expect(before).toContain("final note");
    expect(reads).toHaveBeenCalledTimes(1);
  } finally { await service.stop(); }
});

it.each(["removed", "capacity", "superseded"])("bounds terminal activity retries independently of active reads: %s", async mode => {
  let now = Date.now(), present = true;
  const service = await createService({ clock: () => new Date(now), discoverImpl: async () => present ? [fakeDiscoveredAgent()] : [],
    fetchImpl: operatorFetch({ supportsJobs: true }) });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const owner = service as unknown as { fetchJobActivity(source: string, thread: string, job: string, message: string, revision: number, retry: boolean): Promise<void> };
  const read = (id: string) => owner.fetchJobActivity("agent-one", "thread", id, "card", 1, true);
  let targetReads = 0, sweeping = false;
  vi.spyOn(service, "threadJob").mockImplementation(async (_thread, id) => {
    if (id === "target") targetReads++;
    if (sweeping || id.startsWith("active")) { await gate; return fakeProcessJob(); }
    throw new Error("read unavailable");
  });
  try {
    const active = mode === "capacity" ? Array.from({ length: 50 }, (_, i) => read(`active${i}`)) : [];
    if (mode === "superseded") for (let i = 0; i < 4; i++) await read(`first${i}`);
    await read("target");
    if (mode === "removed") {
      present = false; await service.refreshAgents(); present = true;
    }
    now += 16 * 60_000;
    sweeping = true;
    const sweep = service.refreshAgents();
    if (mode === "superseded") {
      await vi.waitFor(() => expect(service.threadJob).toHaveBeenCalledTimes(9));
      const next = read("target");
      release();
      await next;
    }
    release();
    await Promise.all([...active, sweep]);
    expect(targetReads).toBe(mode === "removed" ? 1 : 2);
  } finally { release(); await service.stop(); }
});

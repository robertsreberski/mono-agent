import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, thread, uploadLimits } from "./test/fixtures";
import type { MessagePart, ThreadDetail } from "./types";
import "./styles.css";

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const apiMock = vi.hoisted(() => ({ threadUsage: vi.fn() }));

vi.mock("./console-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("./console-store")>(),
  useConsoleStore: () => storeMock.current,
  useUploadLimits: () => uploadLimits,
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, api: { ...actual.api, ...apiMock, createUpload: vi.fn(), deleteUpload: vi.fn() } };
});

import { Composer } from "./components/Composer";
import { ModelChangeNotice, RunSettings } from "./components/Chat";
import { WebRuntimeProvider } from "./runtime";

/**
 * Screenshot evidence is opt-in: `VITE_CONTEXT_1M_SWITCH_SHOTS=<absolute dir>`.
 * The same assertions run without it. Everything shown is fictional.
 */
const shots = import.meta.env.VITE_CONTEXT_1M_SWITCH_SHOTS as string | undefined;
const shot = async (name: string) => {
  if (!shots) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shots}/${name}.png` });
};

const ref = "openai-codex:gpt-6.1-sol";
const other = "synthetic:standard";
const synthAgent = agent("synthetic-1m", {
  label: "Synthetic agent",
  defaultModel: ref,
  models: [ref, other],
  modelOptions: {
    [ref]: { label: "Synthetic GPT", supportsContext1M: true, context1M: false, contextWindow: 272_000, reasoning: true, effortLevels: ["low", "high"] },
    [other]: { label: "Synthetic standard model", contextWindow: 128_000 },
  },
  defaultEffort: "high",
});
const used = thread("synthetic-used", synthAgent.sourceId, { title: "Synthetic planning notes", runModel: ref, messageCount: 2 });

const measured = (contextWindow: number, context1M?: boolean): MessagePart => ({
  type: "telemetry",
  event: "runtime_telemetry",
  data: { type: "runtime_telemetry", kind: "context_usage", data: {
    model: ref, timestamp: 1_000, contextWindow, ...(context1M === undefined ? {} : { context1M }),
    tokens: { input: 40_000, cacheRead: 150_000, output: 6_000, total: 196_000 }, costUsd: 0.21,
  } },
});

/** Conversation-wide totals as the server would aggregate them (fictional). */
const totals = {
  total: { tokens: { input: 40_000, cacheWrite: 0, cacheRead: 150_000, output: 6_000 }, costUsd: 0.21 },
  byModel: [{ model: ref, tokens: { input: 40_000, cacheWrite: 0, cacheRead: 150_000, output: 6_000 }, costUsd: 0.21 }],
  computedAt: "2026-09-23T10:00:02.000Z",
  settledAssistantTurns: 1,
};

const usedDetail = (part: MessagePart): ThreadDetail => ({
  thread: used,
  messages: [{
    id: "synthetic-answer", threadId: used.id, turnId: "synthetic-turn", role: "assistant", status: "complete",
    createdAt: "2026-09-23T10:00:00.000Z", updatedAt: "2026-09-23T10:00:01.000Z", finishedAt: "2026-09-23T10:00:01.000Z",
    attachments: [], parts: [{ type: "text", text: "Fictional answer." }, part],
    attribution: { requested: { model: ref, effort: "high" }, executed: { model: ref, effort: "high" },
      disposition: "requested", transitions: [], retries: [] },
  }],
});

function baseStore(detail: ThreadDetail): Record<string, unknown> {
  return {
    bootstrap: null, agents: [synthAgent], threads: [used], visibleThreads: [used],
    selectedAgent: synthAgent, selectedThread: used, detail,
    selectedAgentId: synthAgent.sourceId, selectedThreadId: used.id,
    loading: false, detailLoading: false, selectionLoading: false, selectionError: null, error: null, actionError: null,
    connection: "live", showArchived: false,
    model: ref, effort: "", effectiveModel: ref, effectiveEffort: "high",
    modelOptions: [ref, other], effortOptions: ["low", "high"],
    hasRunOverride: true, resetRunOverride: vi.fn(),
    catalogByProvider: {}, ensureProviderCatalog: vi.fn(),
    skillRegistry: { status: "ready", items: [], total: 0 },
    selectAgent: vi.fn(), selectThread: vi.fn(), createThread: vi.fn(), renameThread: vi.fn(), archiveThread: vi.fn(),
    unarchiveThread: vi.fn(), sendTurn: vi.fn(), sendSubmission: vi.fn(), sendLiveInput: vi.fn(),
    cancelTurn: vi.fn().mockResolvedValue(undefined), setShowArchived: vi.fn(), setEffort: vi.fn(),
    retry: vi.fn(), clearActionError: vi.fn(),
  };
}

/** The store's next-turn selection, without any measurement of its own. */
function Harness({ detail, initial, presets }: {
  readonly detail: ThreadDetail; readonly initial: boolean;
  readonly presets?: { readonly apply: ReturnType<typeof vi.fn>; readonly runPresets: NonNullable<typeof synthAgent.runPresets> };
}) {
  const [context1M, setContext1M] = useState(initial);
  const [model, setModel] = useState(ref);
  const [revision, setRevision] = useState(0);
  const selectedAgent = presets ? { ...synthAgent, runPresets: presets.runPresets } : synthAgent;
  storeMock.current = {
    ...baseStore(detail), model, effectiveModel: model, setModel,
    context1M: model === ref ? context1M : undefined, setContext1M,
    ...(presets ? {
      selectedAgent, agents: [selectedAgent], runOverride: { model }, runOverrideRevision: revision, restoreRunOverride: vi.fn(),
      setAgentRunPreset: vi.fn().mockResolvedValue(undefined),
      applyRunPreset: (application: { readonly context1M: boolean | null }) => {
        presets.apply(application);
        if (application.context1M !== null) setContext1M(application.context1M);
        setRevision((value) => value + 1);
        return true;
      },
    } : {}),
  };
  return <WebRuntimeProvider><div style={{ width: "100vw", minHeight: "200px", paddingTop: 480 }}>
    <Composer runSettings={RunSettings} notice={<ModelChangeNotice />} />
  </div></WebRuntimeProvider>;
}

const contextTrigger = () => document.querySelector<HTMLElement>("[data-slot=context-display-trigger]")!;
const runTrigger = () => screen.getByRole("button", { name: "Model and reasoning effort" });

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.style.margin = "0";
  await commands.emulateReducedMotion("reduce");
});
afterEach(async () => { cleanup(); await commands.emulateReducedMotion(null); });

for (const [label, width, height] of [["desktop", 1280, 820], ["phone", 390, 844]] as const) {
  describe(`1M switch on a used conversation at the ${label} viewport`, () => {
    it("shows the next-turn choice compactly and never reads the old measurement as current", async () => {
      await page.viewport(width, height);
      const detail = usedDetail(measured(272_000));
      apiMock.threadUsage.mockResolvedValue(totals);
      render(<Harness detail={detail} initial={false} />);

      expect(contextTrigger()).toHaveAttribute("data-state", "current");
      expect(document.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();

      await userEvent.click(runTrigger());
      const extended = await screen.findByRole("radio", { name: "1M" });
      expect(screen.getByRole("radio", { name: "272K" })).toBeChecked();
      expect(screen.getByText("Changing the model rebuilds context on the next reply. Effort and context window changes don't.")).toBeVisible();
      await userEvent.click(extended);
      expect(extended).toBeChecked();
      await shot(`context-1m-switch-${label}-selector`);
      await userEvent.click(screen.getByRole("button", { name: "Close" }));

      // Compact trigger feedback: a request for the next reply, described as such.
      const badge = document.querySelector<HTMLElement>("[data-slot=model-selector-context-badge]");
      expect(badge).toHaveTextContent("1M");
      expect(badge).toBeVisible();
      expect(runTrigger()).toHaveAccessibleDescription("1M context window requested for the next reply");
      expect(runTrigger().getBoundingClientRect().right).toBeLessThanOrEqual(width);
      await shot(`context-1m-switch-${label}-trigger`);

      // The standard-window measurement is the last one, not the current window.
      expect(contextTrigger()).toHaveAttribute("data-state", "last_measured");
      expect(contextTrigger()).toHaveAttribute("data-muted", "");
      expect(contextTrigger().getAttribute("aria-label")).toMatch(/^Context usage: last measured 196,000 of 272,000 tokens/u);
      await userEvent.click(contextTrigger());
      expect(await screen.findByText("Measured with a 272k window. The next turn requests 1M.")).toBeVisible();
      expect(screen.getByText("Last measured")).toBeVisible();
      await waitFor(() => expect(apiMock.threadUsage).toHaveBeenCalled());
      await shot(`context-1m-switch-${label}-context`);
      await userEvent.keyboard("{Escape}");

      // And back: the measurement describes the next turn again.
      await userEvent.click(runTrigger());
      await userEvent.click(await screen.findByRole("radio", { name: "272K" }));
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(document.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();
      expect(contextTrigger()).toHaveAttribute("data-state", "current");
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    });

    it("applies a Standard star over an inherited 1M as one explicit change", async () => {
      await page.viewport(width, height);
      apiMock.threadUsage.mockResolvedValue(totals);
      const apply = vi.fn();
      render(<Harness detail={usedDetail(measured(272_000))} initial presets={{ apply, runPresets: [
        { model: ref, effort: "high", context1M: false },
        { model: other, effort: null, context1M: true },
      ] }} />);
      expect(document.querySelector("[data-slot=model-selector-context-badge]")).toHaveTextContent("1M");
      await userEvent.click(runTrigger());
      const starred = await screen.findByRole("region", { name: "Starred" });
      // A 1M star on a model without 1M support stays listed, with its reason.
      const stale = screen.getByRole("button", { name: "Apply Synthetic standard model · Default effort · 1M" });
      expect(stale).toHaveAttribute("aria-disabled", "true");
      expect(stale).toHaveAccessibleDescription("1M no longer available");
      await shot(`context-1m-switch-${label}-starred-synthetic`);
      await userEvent.click(screen.getByRole("button", { name: "Apply Synthetic GPT · High · Standard" }));
      // Explicit Standard (false), not "clear the override" (null).
      expect(apply).toHaveBeenCalledExactlyOnceWith({ model: ref, effort: "high", context1M: false });
      await waitFor(() => expect(starred).not.toBeInTheDocument());
      expect(document.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();
      expect(screen.getByRole("status")).toHaveTextContent("Starred: Synthetic GPT · High · Standard");
    });

    it("keeps a capped 1M result truthful and drops the choice on an unsupported model", async () => {
      await page.viewport(width, height);
      const detail = usedDetail(measured(200_000, true));
      apiMock.threadUsage.mockResolvedValue(totals);
      render(<Harness detail={detail} initial />);

      expect(contextTrigger()).toHaveAttribute("data-state", "current");
      expect(contextTrigger().getAttribute("aria-label")).toMatch(/196,000 of 200,000 tokens/u);
      await userEvent.click(contextTrigger());
      expect(await screen.findByText("1M was requested; this run used a 200k window.")).toBeVisible();
      await shot(`context-1m-switch-${label}-capped`);
      await userEvent.keyboard("{Escape}");

      await userEvent.click(runTrigger());
      await userEvent.click(await screen.findByText("Synthetic standard model"));
      await waitFor(() => expect(screen.queryByRole("radiogroup", { name: "Context window" })).toBeNull());
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(document.querySelector("[data-slot=model-selector-context-badge]")).toBeNull();
      // A model change is reported as such, not as a window change.
      expect(contextTrigger()).toHaveAttribute("data-state", "last_measured");
    });
  });
}

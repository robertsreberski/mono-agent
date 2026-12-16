import { act, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { agent } from "../test/fixtures";
import "../styles.css";

const storeMock = vi.hoisted(() => ({
  selectedAgent: null as ReturnType<typeof agent> | null,
  catalogByProvider: {},
  ensureProviderCatalog: vi.fn(),
  setAgentRunDefaults: vi.fn(),
  clearAgentRunDefaults: vi.fn(),
}));
const apiMock = vi.hoisted(() => ({
  providerAuthStatus: vi.fn(),
  beginProviderAuth: vi.fn(),
  providerAuthSession: vi.fn(),
  submitProviderAuth: vi.fn(),
  cancelProviderAuth: vi.fn(),
  beginProviderAuthCheck: vi.fn(),
  providerAuthCheck: vi.fn(),
  cancelProviderAuthCheck: vi.fn(),
  latestAgentRestart: vi.fn(),
  requestAgentRestart: vi.fn(),
  restartStatus: vi.fn(),
}));

vi.mock("../console-store", () => ({ useConsoleStore: () => storeMock }));
vi.mock("../api", async (importOriginal) => ({ ...await importOriginal<typeof import("../api")>(), api: apiMock }));
vi.mock("./assistant-ui/ModelSelector", () => ({ ModelSelector: () => null }));

import { AgentSettingsScreen } from "./agent-settings/AgentSettingsScreen";
function SettingsHarness({ open }: { readonly open: boolean; readonly onClose?: () => void; readonly dialogRef?: ReturnType<typeof createRef<HTMLElement>> }) {
  return open ? <AgentSettingsScreen layout={window.matchMedia("(max-width: 900px)").matches ? "stacked" : "split"} section="providers" onClose={() => undefined} onNotice={() => undefined} /> : null;
}

const providers = [
  { providerId: "fixture-pass", label: "Fixture pass", model: "fixture-pass:cheap" },
  { providerId: "fixture-auth", label: "Fixture auth", model: "fixture-auth:cheap" },
  { providerId: "fixture-quota", label: "Fixture quota", model: "fixture-quota:cheap" },
];

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.latestAgentRestart.mockResolvedValue(null);
  storeMock.selectedAgent = agent("alpha", {
    label: "Alpha",
    supportsProviderAuth: true,
    supportsProviderAuthChecks: true,
  });
  apiMock.providerAuthStatus.mockResolvedValue({
    schema: "mono-agent.provider-auth.v1",
    generatedAt: "2026-09-06T12:00:00.000Z",
    providers: providers.map((provider) => ({
      providerId: provider.providerId,
      label: provider.label,
      usages: [{ kind: "primary", model: provider.model, label: "Model" }],
      state: "present",
      source: "stored",
      verification: "not_verified",
      methods: [{ authType: "api_key", strategy: "api_key_prompt", label: "API key", recommended: true }],
    })),
  });
  apiMock.beginProviderAuthCheck.mockResolvedValue({
    schema: "mono-agent.provider-auth-check.v1",
    id: "check-one",
    state: "completed",
    createdAt: "2026-09-06T12:00:00.000Z",
    updatedAt: "2026-09-06T12:00:01.000Z",
    expiresAt: "2026-09-06T12:10:01.000Z",
    results: [
      { providerId: "fixture-pass", label: "Fixture pass", state: "passed", model: "fixture-pass:cheap", selectionBasis: "catalog_pricing", checkedAt: "2026-09-06T12:00:01.000Z", code: "passed", message: "Provider request succeeded." },
      { providerId: "fixture-auth", label: "Fixture auth", state: "auth_failed", model: "fixture-auth:cheap", selectionBasis: "catalog_pricing", checkedAt: "2026-09-06T12:00:01.000Z", code: "credential_rejected", message: "Provider rejected the configured credential." },
      { providerId: "fixture-quota", label: "Fixture quota", state: "quota_limited", model: "fixture-quota:cheap", selectionBasis: "catalog_pricing", checkedAt: "2026-09-06T12:00:01.000Z", code: "quota_limited", message: "Provider quota or rate limit prevented the check." },
    ],
  });
  apiMock.cancelProviderAuth.mockResolvedValue(undefined);
  apiMock.cancelProviderAuthCheck.mockResolvedValue(undefined);
});

/** A Settings type role resolves from the design system's tokens (settings-system.css). */
const settingsType = (element: Element, role: "page" | "title" | "body" | "help" | "meta" | "code") => getComputedStyle(element).getPropertyValue(`--settings-type-${role}`).trim();
function expectCompactProviderActions() {
  const buttons = document.querySelectorAll(".settings-screen .settings-button.is-compact");
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) {
    // Compact provider actions: 28px drawn at a fine pointer, labelled at the help step (never below 12px).
    expect(getComputedStyle(button).fontSize).toBe(settingsType(button, "help"));
    expect(parseFloat(getComputedStyle(button).fontSize)).toBeGreaterThanOrEqual(12);
    expect(button.getBoundingClientRect().height).toBe(28);
  }
}

describe("provider authentication controls in Chromium", () => {
  it.each([
    { width: 1_440, height: 900, kind: "auth" },
    { width: 390, height: 844, kind: "auth" },
    { width: 1_440, height: 900, kind: "check" },
    { width: 390, height: 844, kind: "check" },
  ])("cancels only the closed owner's late $kind admission at width $width", async ({ width, height, kind }) => {
    await page.viewport(width, height);
    const pending = deferred<Record<string, unknown>>();
    const begin = kind === "auth" ? apiMock.beginProviderAuth : apiMock.beginProviderAuthCheck;
    const cancel = kind === "auth" ? apiMock.cancelProviderAuth : apiMock.cancelProviderAuthCheck;
    begin.mockReturnValueOnce(pending.promise);
    const props = { onClose: () => undefined, dialogRef: createRef<HTMLElement>() };
    const view = render(<SettingsHarness open {...props} />);
    const name = kind === "auth" ? /^Re-authenticate/u : "Check access";
    await userEvent.click((await screen.findAllByRole("button", { name }))[0]!);
    view.rerender(<SettingsHarness open={false} {...props} />);
    view.rerender(<SettingsHarness open {...props} />);
    expect(await screen.findAllByText("Not verified")).toHaveLength(3);
    await act(async () => pending.resolve(kind === "auth" ? {
      schema: "mono-agent.provider-auth-session.v1", id: "late-closed-auth", providerId: "fixture-pass",
      authType: "api_key", strategy: "api_key_prompt", state: "pending", progress: "STALE CLOSED FLOW",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:00.000Z", expiresAt: "2026-09-06T12:20:00.000Z",
    } : {
      schema: "mono-agent.provider-auth-check.v1", id: "late-closed-check", state: "running", results: [],
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:00.000Z", expiresAt: "2026-09-06T12:10:00.000Z",
    }));
    expect(cancel).toHaveBeenCalledExactlyOnceWith("alpha", `late-closed-${kind}`, expect.any(AbortSignal));
    expect(screen.queryByText("STALE CLOSED FLOW")).not.toBeInTheDocument();
    const run = screen.getByRole("button", { name: "Check access" });
    expect(run).toBeEnabled();
    expectCompactProviderActions();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  });

  it("keeps recovery compact and neutral while one explicit faux batch reports distinct outcomes", async () => {
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);

    expect(await screen.findAllByText("Not verified")).toHaveLength(3);
    expect(screen.queryByText("OK")).not.toBeInTheDocument();
    const recovery = screen.getAllByRole("button", { name: /^Re-authenticate/u });
    expect(recovery).toHaveLength(3);
    expect(recovery.every((button) => button.classList.contains("is-ghost"))).toBe(true);
    expect(recovery.every((button) => button.getBoundingClientRect().height >= 28)).toBe(true);

    const run = screen.getByRole("button", { name: "Check access" });
    expect(run.classList.contains("is-compact")).toBe(true);
    expectCompactProviderActions();
    await userEvent.click(run);

    await waitFor(() => expect(apiMock.beginProviderAuthCheck).toHaveBeenCalledOnce());
    expect(await screen.findByText("Check passed")).toBeVisible();
    expect(screen.getByText("Auth failed")).toBeVisible();
    expect(screen.getByText("Quota blocked")).toBeVisible();
    expect(screen.getByText("Checks complete: 1 of 3 passed.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Check access" })).toHaveTextContent("Check access");
    expect(screen.queryByText(/Run again|Run check/)).toBeNull();
    expect(apiMock.providerAuthCheck).not.toHaveBeenCalled();
  });

  it.each([
    { width: 1_440, height: 900, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("restarts a long-running flow compactly at the $label viewport", async ({ width, height }) => {
    await page.viewport(width, height);
    const methods = [
      { authType: "oauth", strategy: "paste_back", label: "OAuth paste-back", recommended: true },
      { authType: "api_key", strategy: "api_key_prompt", label: "API key", recommended: false },
    ] as const;
    apiMock.providerAuthStatus.mockResolvedValue({
      schema: "mono-agent.provider-auth.v1",
      generatedAt: "2026-09-06T12:00:00.000Z",
      providers: [{
        providerId: "fixture-auth", label: "Fixture auth",
        usages: [{ kind: "primary", model: "fixture-auth:cheap", label: "Model" }],
        state: "present", source: "stored", verification: "not_verified", methods,
      }],
    });
    const active = {
      schema: "mono-agent.provider-auth-session.v1", id: "old-session", providerId: "fixture-auth",
      authType: "oauth", strategy: "paste_back", state: "awaiting_user",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:00.000Z",
      expiresAt: "2026-09-06T12:20:00.000Z", progress: "OLD FLOW ACTIVE",
    } as const;
    const replacement = deferred<Record<string, unknown>>();
    apiMock.beginProviderAuth.mockResolvedValueOnce(active).mockImplementationOnce(async () => await replacement.promise);
    let replacementPolls = 0;
    apiMock.providerAuthSession.mockImplementation(async (_sourceId: string, sessionId: string) => {
      if (sessionId === active.id) return active;
      replacementPolls += 1;
      return replacementPolls < 2
        ? { ...active, id: "new-session", authType: "api_key", strategy: "api_key_prompt", state: "pending", progress: "NEW FLOW ACTIVE" }
        : { ...active, id: "new-session", authType: "api_key", strategy: "api_key_prompt", state: "succeeded", progress: "NEW FLOW COMPLETE" };
    });
    const rendered = render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);

    await userEvent.click(await screen.findByRole("button", { name: /^Re-authenticate/u }));
    await userEvent.click(screen.getByRole("button", { name: "OAuth paste-back" }));
    expect(await screen.findByText("OLD FLOW ACTIVE")).toBeVisible();
    const restart = screen.getByRole("button", { name: /^Re-authenticate/u });
    expectCompactProviderActions();
    expect(restart.classList.contains("is-ghost")).toBe(true);

    await userEvent.click(restart);
    expect(screen.getByRole("button", { name: "OAuth paste-back" })).toBeVisible();
    expectCompactProviderActions();
    await userEvent.click(screen.getByRole("button", { name: "API key" }));
    expect(screen.getByText("Restarting authentication…")).toBeVisible();
    expect(screen.getByText("OLD FLOW ACTIVE")).toBeVisible();
    replacement.resolve({ ...active, id: "new-session", authType: "api_key", strategy: "api_key_prompt", state: "pending", progress: "NEW FLOW ACTIVE" });
    expect(await screen.findByText("NEW FLOW ACTIVE")).toBeVisible();
    expect(screen.queryByText("OLD FLOW ACTIVE")).not.toBeInTheDocument();
    expect(await screen.findByText("NEW FLOW COMPLETE", {}, { timeout: 3_000 })).toBeVisible();
    expect(replacementPolls).toBe(2);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    rendered.unmount();
  }, 5_000);

  it.each([
    { width: 1_440, height: 900, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("releases an expired live check at the $label viewport", async ({ width, height }) => {
    await page.viewport(width, height);
    const running = {
      schema: "mono-agent.provider-auth-check.v1", id: "expired-check", state: "running",
      createdAt: "2026-09-06T12:00:00.000Z", updatedAt: "2026-09-06T12:00:00.000Z",
      expiresAt: "2026-09-06T12:10:00.000Z",
      results: [{
        providerId: "fixture-pass", label: "Fixture pass", state: "running",
        model: "fixture-pass:cheap", selectionBasis: "catalog_pricing",
      }],
    } as const;
    apiMock.beginProviderAuthCheck.mockResolvedValue(running);
    apiMock.providerAuthCheck.mockRejectedValue(Object.assign(new Error("expired"), {
      status: 404, code: "provider_auth_not_found",
    }));
    const rendered = render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Check access" }));
    expect(await screen.findByRole("button", { name: "Cancel live provider checks" })).toBeVisible();
    expectCompactProviderActions();
    expect(await screen.findByRole("button", { name: "Check access" }, { timeout: 2_000 })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(apiMock.providerAuthCheck).toHaveBeenCalledOnce();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    rendered.unmount();
  }, 4_000);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from "@assistant-ui/react";
import { render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
import { setSidePanelEmbedForTests } from "../extension-bridge";
import { convertWebMessage } from "../runtime";
import { BROWSER_CHANGED_EVENT } from "../shared-chrome";
import type { WebMessage } from "../types";
import { AskReconciliationProvider, AssistantMessage, UserMessage } from "./Messages";
import "../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

type BrowserStatus = import("../../../src/contracts.js").WebBrowserStatus;
type ThreadDetail = import("../../../src/contracts.js").WebBrowserThreadDetail;

const threadId = "fictional-shop-thread";
const consoleStore = { selectedThread: { id: threadId }, selectedAgent: { status: "online" }, connection: "live" };
vi.mock("../console-store", () => ({
  useConsoleStore: () => consoleStore,
  useUploadLimits: () => ({ maxFileBytes: 20, maxFilesPerTurn: 10, maxTurnBytes: 100, accept: [] }),
}));

const shotDirectory = import.meta.env.VITE_BROWSER_ACTIVITY_SHOTS as string | undefined;
const capture = async (name: string) => {
  if (!shotDirectory) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

const TYPED = "morgan-private@example.com";
const REASON = "Sign in to the Example Shop in Chrome on your Mac, then press Done. The agent will continue with the delivery step after that, and won't type your password.";

const step = (action: string, summary: string, extra: Record<string, unknown> = {}) => ({
  schema: 1, browser: "shared", action, kind: action === "snapshot" ? "read" : action === "open" ? "nav" : "act", ok: true, summary,
  tab: { targetId: "TARGET-CHECKOUT", title: "Example Shop checkout", host: "shop.example" }, tabCount: 2, platform: "mac", ...extra,
});
const browserCall = (id: string, args: Record<string, unknown>, structuredResult: unknown, status: "complete" | "running" | "failed" = "complete") => ({
  type: "tool-call" as const, toolCallId: id, toolName: "mcp__mono-agent-shared-browser__Browser", args, status,
  ...(structuredResult === undefined ? {} : { structuredResult }), executionMs: 900,
});

function turn(status: "running" | "complete", options: { readonly handoff?: boolean; readonly isolated?: boolean } = {}): WebMessage {
  const startedAt = new Date(Date.now() - 42_000).toISOString();
  return {
    id: `fictional-${status}`, threadId, role: "assistant", status,
    createdAt: startedAt, updatedAt: startedAt, ...(status === "complete" ? { finishedAt: new Date().toISOString() } : {}), attachments: [],
    parts: [
      { type: "text", text: "I'll check out at the Example Shop." },
      { type: "tool-call", toolCallId: "fictional-read", toolName: "Read", args: { path: "notes/order.md" }, status: "complete" },
      browserCall("b-open", { action: "open", url: "https://shop.example/checkout?session=fictional-token" }, step("open", "Opened “Example Shop checkout”")),
      browserCall("b-snap", { action: "snapshot" }, step("snapshot", "Read the page")),
      { type: "tool-call", toolCallId: "fictional-bash", toolName: "Bash", args: { command: "ls" }, status: "complete" },
      browserCall("b-fill", { action: "fill", ref: "@e1", text: TYPED }, step("fill", "Filled “Email”")),
      browserCall("b-select", { action: "select", ref: "@e4", values: ["Express"] }, step("select", "Selected an option in “Delivery”")),
      browserCall("b-pass", { action: "fill", ref: "@e3", text: "not-a-real-password" }, { ...step("fill", "Fill a field"), ok: false, error: { code: "password_field_requires_user" } }, "failed"),
      ...(options.isolated === true ? [browserCall("b-iso", { action: "open", url: "https://docs.example/delivery", browser: "isolated" },
        step("open", "Opened “Delivery options”", { browser: "isolated", tab: { title: "Delivery options", host: "docs.example" }, tabCount: undefined, platform: undefined }))] : []),
      ...(options.handoff === true ? [{ type: "tool-call" as const, toolCallId: "b-handoff", toolName: "mcp__mono-agent-shared-browser__BrowserHandoff", args: { reason: REASON },
        status: status === "running" ? "running" as const : "complete" as const,
        ...(status === "complete" ? { result: [{ type: "text", text: "{\"outcome\":\"done\"}" }] } : {}) }] : []),
      ...(status === "complete" ? [{ type: "text" as const, text: "Done: the order is ready for you to confirm." }] : []),
    ],
  } as WebMessage;
}

function Transcript({ messages }: { readonly messages: readonly WebMessage[] }) {
  const runtime = useExternalStoreRuntime({ messages: [...messages], convertMessage: (message) => convertWebMessage(message), onNew: async () => undefined });
  return (
    <AskReconciliationProvider>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="thread-root" style={{ height: "100dvh" }}>
          <ThreadPrimitive.Viewport className="thread-viewport" autoScroll={false}>
            <div className="message-column">
              <ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage }} />
            </div>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </AskReconciliationProvider>
  );
}

const status = (patch: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true,
  extension: { version: "0.0.0-test", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z", platform: "mac", features: ["focus"] },
  groups: [{ threadId, tabCount: 2, sharedTabCount: 1, agentConnected: true, driver: "agent" }],
  handoffs: [{ handoffId: "handoff-fictional", threadId, reason: REASON, expiresAt: "2030-01-02T12:10:00.000Z" }],
  ...patch,
});

const detail: ThreadDetail = {
  connected: true, sessionOpen: true, platform: "mac", features: ["focus"], group: { title: "mono · Example Shop" }, driver: "agent", handoff: null,
  tabs: [
    { targetId: "TARGET-CHECKOUT", title: "Example Shop checkout", host: "shop.example", origin: "agent", active: true, userDriving: false },
    { targetId: "TARGET-RECEIPT", title: "Example Mail · receipts", host: "mail.example", origin: "user", active: false, userDriving: false },
  ],
};

/** A synthetic page image drawn here: never a real screenshot. */
async function syntheticJpeg(): Promise<Blob> {
  const canvas = new OffscreenCanvas(640, 400);
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#f4f1ea";
  context.fillRect(0, 0, 640, 400);
  context.fillStyle = "#24725f";
  context.fillRect(0, 0, 640, 56);
  context.fillStyle = "#ffffff";
  context.font = "bold 24px sans-serif";
  context.fillText("Example Shop · Checkout (synthetic)", 20, 36);
  context.fillStyle = "#191d1a";
  context.font = "18px sans-serif";
  context.fillText("Delivery: Express", 20, 110);
  context.strokeStyle = "#cfd4cc";
  context.strokeRect(20, 140, 360, 44);
  return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
}

function mockConsole(current: BrowserStatus = status()) {
  vi.spyOn(api, "browserStatus").mockResolvedValue(current);
  const thread = vi.spyOn(api, "browserThread").mockResolvedValue(detail);
  const focus = vi.spyOn(api, "focusBrowserTab").mockResolvedValue({ active: true, windowFocused: true });
  const shot = vi.spyOn(api, "browserScreenshot").mockImplementation(async () => await syntheticJpeg());
  const answer = vi.spyOn(api, "answerBrowserHandoff").mockResolvedValue(status({ handoffs: [] }));
  return { thread, focus, shot, answer };
}

let themed = false;
afterEach(async () => {
  vi.restoreAllMocks();
  setSidePanelEmbedForTests(false);
  if (themed) await commands.emulateColorScheme(null);
  themed = false;
});

const noTypedText = () => {
  expect(document.body.textContent).not.toContain(TYPED);
  expect(document.body.textContent).not.toContain("not-a-real-password");
  expect(document.body.textContent).not.toContain("fictional-token");
};

describe("Browser activity card in Chromium", () => {
  it.each([["light"], ["dark"]] as const)("desktop: one live card says where, what and that the agent needs you; Show tab and live view are exact (%s)", async (scheme) => {
    await page.viewport(1280, 860);
    await commands.emulateColorScheme(scheme);
    themed = true;
    const calls = mockConsole();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    render(<Transcript messages={[turn("running", { handoff: true })]} />);

    const card = await screen.findByRole("region", { name: "Chrome on Mac" });
    expect(screen.getAllByRole("region", { name: "Chrome on Mac" })).toHaveLength(1);
    // Live: outside the collapsible Activity band, so it stays in view.
    expect(card.closest(".activity-content")).toBeNull();
    await within(card).findByText("2 tabs");
    expect(within(card).getByRole("status")).toHaveTextContent("Needs you");
    const chain = within(card).getByRole("list", { name: "Latest steps" });
    expect([...chain.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "Selected an option in “Delivery”", "Left a password or code field for you", "Waiting for you",
    ]);
    expect(within(card).getByText(REASON)).toBeVisible();
    noTypedText();
    // Unrelated steps keep their own rows in Activity.
    // The live card splits Activity into bands; the unrelated steps keep their own rows.
    expect(screen.getAllByRole("button", { name: /Activity/u }).length).toBeGreaterThanOrEqual(2);
    await waitFor(() => expect([...document.querySelectorAll(".activity-row-label")].map((label) => label.textContent)).toEqual(expect.arrayContaining(["Read", "Bash"])));
    await capture(`browser-card-desktop-needs-you-${scheme}`);

    await userEvent.click(within(card).getByRole("button", { name: "Show tab" }));
    await within(card).findByText("Shown in Chrome.");
    expect(calls.focus).toHaveBeenCalledWith(threadId, "TARGET-CHECKOUT");

    await userEvent.click(within(card).getByRole("button", { name: "View latest screenshot" }));
    const image = await within(card).findByRole("img", { name: "Live view of “Example Shop checkout”" });
    expect(image.getAttribute("src")).toMatch(/^blob:/u);
    expect(calls.shot).toHaveBeenCalledWith(threadId, "TARGET-CHECKOUT");
    expect(within(card).getByText(/not saved/u)).toBeVisible();

    await userEvent.click(within(card).getByRole("button", { name: "Details" }));
    const tabs = await within(card).findByRole("list", { name: "Tabs in this conversation's group" });
    expect(within(tabs).getByText("Shared by you")).toBeVisible();
    expect(within(tabs).getByText("mail.example")).toBeVisible();
    await capture(`browser-card-desktop-details-${scheme}`);
    const url = image.getAttribute("src");
    await userEvent.click(within(card).getAllByRole("button", { name: "Close" })[0]!);
    expect(revoke).toHaveBeenCalledWith(url);

    await userEvent.click(within(card).getByRole("button", { name: "Done" }));
    expect(calls.answer).toHaveBeenCalledWith("handoff-fictional", "done");
  });

  it("phone: the compact card keeps Done and Cancel in reach and a sheet carries the full reason, tabs, steps and a live view", async () => {
    await page.viewport(390, 844);
    const calls = mockConsole();
    render(<Transcript messages={[turn("running", { handoff: true })]} />);
    const card = await screen.findByRole("region", { name: "Chrome on Mac" });
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
    // No exact-tab focus from a phone: Chrome is on the computer.
    expect(within(card).queryByRole("button", { name: "Show tab" })).toBeNull();
    for (const name of ["Done", "Cancel"]) expect(within(card).getByRole("button", { name }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await capture("browser-card-phone-390");
    await userEvent.click(within(card).getByRole("button", { name: "Details" }));
    const sheet = await screen.findByRole("dialog", { name: "Chrome on Mac: details" });
    const reason = within(sheet).getByText(REASON);
    expect(reason.scrollHeight).toBeLessThanOrEqual(reason.clientHeight + 1);
    await within(sheet).findByText("Example Mail · receipts");
    expect(within(sheet).getByText("Filled “Email”")).toBeVisible();
    await userEvent.click(within(sheet).getAllByRole("button", { name: "View" })[0]!);
    await within(sheet).findByRole("img", { name: "Live view of “Example Shop checkout”" });
    expect(calls.shot).toHaveBeenCalledWith(threadId, "TARGET-CHECKOUT");
    noTypedText();
    await capture("browser-card-phone-390-sheet");
    await page.viewport(360, 740);
    await waitFor(() => expect(within(sheet).getByText(REASON)).toBeVisible());
    await capture("browser-card-phone-360-sheet");
  });

  it("side panel: narrow, but Chrome is right there, so Show tab stays", async () => {
    await page.viewport(360, 720);
    setSidePanelEmbedForTests(true);
    const calls = mockConsole(status({ handoffs: [] }));
    render(<Transcript messages={[turn("running", { isolated: true })]} />);
    const card = await screen.findByRole("region", { name: "Chrome on Mac + isolated browser" });
    expect(within(card).getByText(/Isolated browser: no logins/u)).toBeVisible();
    await userEvent.click(await within(card).findByRole("button", { name: "Show tab" }));
    expect(calls.focus).toHaveBeenCalledWith(threadId, "TARGET-CHECKOUT");
    await capture("browser-card-sidepanel-360");
  });

  it("states disconnects and takeovers plainly, and refreshes live detail only while it is open", async () => {
    await page.viewport(1280, 860);
    const disconnected = mockConsole(status({ connected: false, extension: null, groups: [], handoffs: [] }));
    const { unmount } = render(<Transcript messages={[turn("running")]} />);
    const card = await screen.findByRole("region", { name: "Chrome on Mac" });
    await within(card).findByText("Chrome disconnected");
    expect(within(card).queryByRole("button", { name: "View latest screenshot" })).toBeNull();
    expect(disconnected.thread).not.toHaveBeenCalled();
    unmount();
    vi.restoreAllMocks();

    const driving = mockConsole(status({ groups: [{ threadId, tabCount: 2, sharedTabCount: 1, agentConnected: true, driver: "user" }], handoffs: [] }));
    render(<Transcript messages={[turn("running")]} />);
    const next = await screen.findByRole("region", { name: "Chrome on Mac" });
    await within(next).findByText("You're driving");
    await userEvent.click(within(next).getByRole("button", { name: "Details" }));
    await waitFor(() => expect(driving.thread).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status() }));
    await waitFor(() => expect(driving.thread).toHaveBeenCalledTimes(2));
  });

  it("settled: one quiet Activity row with the whole history, and nothing is read until it is opened", async () => {
    await page.viewport(1280, 860);
    const calls = mockConsole(status({ handoffs: [] }));
    render(<Transcript messages={[turn("complete", { handoff: true })]} />);
    for (const band of await screen.findAllByRole("button", { name: /Activity/u })) await userEvent.click(band);
    const row = await screen.findByRole("group", { name: "Browser: Chrome on Mac" });
    expect(row.textContent).toContain("You finished");
    expect(calls.thread).not.toHaveBeenCalled();
    await userEvent.click(row.querySelector("summary")!);
    await within(row).findByText("Example Mail · receipts");
    expect(calls.thread).toHaveBeenCalledWith(threadId, expect.any(AbortSignal));
    noTypedText();
    await capture("browser-row-settled-desktop");
  });
});

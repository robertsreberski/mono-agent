import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";
import { App } from "./App";
import { ConsoleStoreProvider, SELECTED_AGENT_STORAGE_KEY, SELECTED_THREADS_STORAGE_KEY, useConsoleStore } from "./console-store";
import { WebRuntimeProvider } from "./runtime";
import { agent, bootstrap, project, thread } from "./test/fixtures";
import { createThreadPersistence } from "./thread-persistence";
import { composerEditor, composerValue } from "./test/composer-input";
import { resetComposerDraft } from "./composer-draft";
import type { Branch } from "./branches";
import type { ProjectSummary, ThreadSummary, WebMessage } from "./types";
import "./styles.css";

vi.mock("./api", async importOriginal => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, api: Object.fromEntries(Object.keys(actual.api).map(name => [name, vi.fn()])) };
});
vi.mock("./notifications", async importOriginal => ({
  ...await importOriginal<typeof import("./notifications")>(), NotificationBell: () => null,
}));

const persistence = createThreadPersistence();
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const parent = thread("trip", "sage", { title: "Trip planning", messageCount: 2, updatedAt: at(30), runState: { status: "complete" } });
const other = thread("list", "sage", { title: "Reading list", updatedAt: at(2) });
function child(id: string, title: string, branch: Partial<Branch> = {}, overrides: Partial<ThreadSummary> = {}) {
  return thread(id, "sage", {
    title, parentThreadId: parent.id, messageCount: 1, updatedAt: at(6),
    branch: { anchorMessageId: "fork", anchorTurnId: "turn", origin: "agent", forkedAt: at(21), state: "ready", mode: "transcript", task: { state: "none" }, ...branch },
    ...overrides,
  });
}
const gardens = child("a", "Garden walking route", { origin: "user" }, {
  runState: { status: "complete" }, messageCount: 6,
  lastMessagePreview: "The north gate is a short walk from the station. Follow the lake path past the roses and turn west at the fountain to reach the glasshouse.",
});
const running = child("b", "Train connections", {}, { runState: { status: "running" }, lastMessagePreview: "I’ll compare the direct trains and the scenic route." });
const preparing = child("c", "Rainy day ideas", { state: "dispatched", mode: "summary", progress: { stage: "summarize", part: "history", sequence: 2, attempt: 1, operationId: "summary" } });
const failed = child("d", "Museum tickets", { mode: "summary", state: "failed" });
const held = child("e", "Explore nearby trails", { task: { state: "held" } });
const taskText = "Find a quiet walking trail near the station, with a shorter option in case of rain.";
// The same request as an agent tends to write it: a sentence, then Markdown.
const taskMarkdown = [taskText, "", "- **Under an hour**, and flat if possible", "- Starts within ten minutes of the `north gate`", "",
  "The [park map](https://example.test/park-map \"covered paths in green\") marks the covered paths.", "",
  "```text route notes", "north gate, lake path, arcade", "```"].join("\n");
const message = (id: string, text: string, extra: Partial<WebMessage> = {}): WebMessage => ({
  id, threadId: parent.id, turnId: "turn", role: "assistant", status: "complete", attachments: [],
  parts: [{ type: "text", text }], createdAt: at(30), updatedAt: at(30), ...extra,
});
const transcript = [message("question", "Can we fit in a garden walk on our day trip?", { role: "user" }),
  message("fork", "Yes — take the morning train and start at the north gate. That leaves the afternoon open for a museum or a walk along the lake.")];
const origin = (row: ThreadSummary, text = taskMarkdown) => message(`origin-${row.id}`, "", {
  threadId: row.id, role: "system", parts: [{ type: "branch-origin", parentThreadId: row.parentThreadId!,
    anchorMessageId: row.branch!.anchorMessageId, forkedAt: row.branch!.forkedAt, origin: row.branch!.origin,
    ...(row.branch!.task.state !== "none" ? { initialMessage: text } : {}) }],
});
class Events extends EventTarget {
  static current: Events;
  onerror?: (event: Event) => void;
  onopen?: (event: Event) => void;
  constructor() { super(); Events.current = this; }
  close() { /* fixture */ }
  static update(row: ThreadSummary) {
    act(() => Events.current.dispatchEvent(new MessageEvent("thread.changed", { data: JSON.stringify({
      version: 1, type: "thread.changed", threadId: row.id, at: row.updatedAt, payload: { thread: row },
    }) })));
  }
}
let store: ReturnType<typeof useConsoleStore>;
function Probe() { store = useConsoleStore(); return null; }
function mount(children: ThreadSummary[], selected = parent, messages = transcript, extra: WebMessage[] = [],
  more: ThreadSummary[] = [], projects: ProjectSummary[] = []) {
  const rows = [other, ...children, selected.id === parent.id ? selected : parent, ...more];
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "sage");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ sage: selected.id }));
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("sage", { label: "Sage" })], rows, selected.id, { projects }));
  vi.mocked(api.thread).mockImplementation(async id => {
    const row = rows.find(row => row.id === id)!;
    return { thread: row, messages: row.branch ? [origin(row), ...extra] : messages };
  });
  vi.mocked(api.branches).mockResolvedValue({ threads: children });
  vi.mocked(api.threads).mockResolvedValue({ threads: rows });
  render(<ConsoleStoreProvider><WebRuntimeProvider><Probe /><App /></WebRuntimeProvider></ConsoleStoreProvider>);
}
beforeEach(async () => {
  // Drafts live in module memory as well as storage: a draft typed in one
  // test must not be restored, inert, into the next test's conversation.
  resetComposerDraft();
  await persistence.clearAll();
  vi.resetAllMocks();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("EventSource", Events);
  await page.viewport(1440, 960);
  vi.mocked(api.activeThreads).mockResolvedValue({ threads: [], total: 0, truncated: false, runningCounts: {} });
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.projects).mockResolvedValue([]);
  vi.mocked(api.projectThreads).mockResolvedValue({ threads: [] });
  vi.mocked(api.listTags).mockResolvedValue([]);
  vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
  vi.mocked(api.searchThreads).mockResolvedValue({ hits: [], truncated: false });
  vi.mocked(api.latestAgentRestart).mockResolvedValue(null);
  vi.mocked(api.branchContext).mockResolvedValue({ text: "You: Can we fit in a garden walk on our day trip?\n\nAssistant: Yes — take the morning train and start at the north gate.", bytes: 120, mode: "transcript", sha256: "digest" });
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
  await persistence.clearAll();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const composer = () => within(document.querySelector<HTMLElement>(".thread-viewport")!).getByRole("combobox", { name: "Message" });
// Both names end with the title: what the console counted or knows comes first.
const FACTS = "(?:, [^,]+)*";
const disclosure = () => screen.getByRole("button", { name: new RegExp(`^\\d+ branch(?:es)?${FACTS} in Trip planning$`) });
const card = (row: ThreadSummary) => screen.findByRole("link", { name: new RegExp(`^Open branch, .*: ${row.title}$`) });
const byName = (name: string) => screen.findByRole("button", { name });

it("groups one fork, summarizes all states and applies child SSE without moving or marking its parent", async () => {
  const children = [gardens, running, preparing, failed, held, child("f", "Lunch", { task: { state: "pending" } }),
    child("g", "Tickets", {}, { runState: { status: "running" }, awaitingInput: true }),
    child("h", "Bike rental", {}, { archivedAt: at(4) }), child("i", "Map", { task: { state: "expired" } }),
    child("j", "Galleries", { task: { state: "uncertain" } })];
  mount(children);
  const fork = await screen.findByRole("region", { name: "Branches from this message" });
  expect(fork.previousElementSibling).toHaveAttribute("data-fork-message", "fork");
  expect(within(fork).getAllByRole("link")).toHaveLength(3);
  await userEvent.click(await byName("+7 more (1 archived)"));
  const links = within(fork).getAllByRole("link");
  // Every state is named for assistive technology. On screen an idle branch
  // says nothing and a preparing one shows its stage instead of a status.
  ["Idle", "Working", "Preparing context", "Context failed", "Waiting for you", "Queued", "Input required", "Waiting for you", "Start unconfirmed", "Archived"].forEach((label, index) => {
    expect(links[index].getAttribute("aria-label")).toContain(`, ${label}, `);
    const status = links[index].querySelector(".branch-status");
    if (index === 0 || index === 2) expect(status).toBeNull();
    else expect(status).toHaveTextContent(label);
  });
  expect(links[2].querySelector(".branch-progress")).toHaveTextContent("Writing summary");
  const dot = (index: number) => getComputedStyle(links[index].querySelector(".branch-status")!, "::before").content;
  expect([1, 3, 4, 6].map(dot)).toEqual(['""', '""', '""', '""']);
  expect([5, 9].map(dot)).toEqual(["none", "none"]);
  expect(fork.querySelector(".branch-card svg")).toBeNull();
  expect(links.at(-1)).toHaveClass("is-archived");
  expect(links[0]).toHaveAccessibleName(/^Open branch, by you, Idle, 6 messages, \S+: Garden walking route$/);
  expect(links[1]).toHaveAccessibleName(/^Open branch, by the agent, Working, 1 message, \S+: Train connections$/);
  expect(links[0].querySelector(".branch-meta")).toHaveTextContent(/^\S+ · 6 messages$/);
  expect(links[1].querySelector(".branch-meta")).toHaveTextContent(/^by the agent · \S+ · 1 message$/);
  expect(fork.querySelector(".route-badge")).toBeNull();
  expect(fork.querySelector("[aria-live]")).toBeNull();
  expect(disclosure()).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(disclosure());
  expect(screen.queryByRole("button", { name: `Open ${gardens.title}` })).toBeNull();
  Events.update({ ...gardens, revision: 2, updatedAt: at(0), lastMessagePreview: "A new path" });
  expect(await within(fork).findByText("A new path")).toBeVisible();
  await waitFor(() => expect(disclosure()).toHaveAccessibleName("9 branches, 2 working, 5 need attention, unread in Trip planning"));
  const summary = disclosure().closest(".thread-item")!;
  expect(summary.querySelector(".thread-kind")).toBeVisible();
  expect(summary.querySelector(".branch-summary")).toHaveTextContent("9 branches · 2 working · 5 need attention");
  expect(summary.querySelector('.branch-toggle .thread-unread[title="Unread"]')).toBeVisible();
  expect(await byName("Show branches (9)")).toBeVisible();
  expect(store.unreadThreadIds.has(parent.id)).toBe(false);
  expect(store.visibleThreads.filter(row => !row.parentThreadId).map(row => row.id)).toEqual([other.id, parent.id]);
  expect(store.selectedThread?.revision).toBe(parent.revision);
  links[0].focus();
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText("Branched from Trip planning")).toBeVisible();
  expect(disclosure()).toHaveAttribute("aria-expanded", "true");
  expect(api.branchContext).not.toHaveBeenCalled();
  const context = screen.getByRole("button", { name: "Carried a recent transcript" });
  expect(context).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(context);
  expect(context).toHaveAttribute("aria-expanded", "true");
  await screen.findByText(/You: Can we fit/);
  expect(api.branchContext).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("link", { name: "Jump to fork point" }));
  await waitFor(() => expect(document.activeElement).toHaveAttribute("data-fork-message", "fork"));
});

it("shows safe agent Markdown only on expansion, with a scrollable summary and a quiet receipt", async () => {
  if (touch) await page.viewport(390, 844);
  const row = child("summary", "Garden route", { mode: "summary", origin: "user" });
  const summaryText = ["Meet at the **north gate**.", "<script>window.alert(1)</script>",
    '<img src="/not-loaded" onerror="window.alert(1)">', "![Remote image](/not-loaded)", "- Take the lake path\n- Turn west",
    "x".repeat(900),
    // Enough paragraphs to overflow the capped area with any platform font metrics.
    ...Array.from({ length: 24 }, (_, i) => `Stop ${i + 1}: a short bench by the water.`), "Last stop: the glasshouse."].join("\n\n");
  const receipt = { bytes: 1230, sha256: "c204cf0f".repeat(8) };
  vi.mocked(api.branchContext).mockResolvedValue({ text: "<branch-evidence>quoted</branch-evidence>", mode: "summary",
    bytes: 1500, sha256: "b".repeat(64), summaryText, receipt });
  mount([row], row);
  if (touch) await userEvent.click(await byName(`Open ${row.title}`));
  const button = await byName("Summary in branch history");
  expect(api.branchContext).not.toHaveBeenCalled();
  await userEvent.click(button);
  const body = await screen.findByRole("region", { name: "Agent-written summary" });
  expect(body.querySelector("strong")).toHaveTextContent("north gate");
  expect(body.querySelectorAll("li")).toHaveLength(2);
  expect(body.querySelector("script, img")).toBeNull();
  expect(body).not.toHaveTextContent(/branch-evidence|window.alert/);
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
  const digest = screen.getByText("SHA-256 c204cf0f…");
  expect(digest).toHaveAttribute("title", receipt.sha256);
  expect(digest.parentElement).toHaveTextContent("Receipt · 1.2 KB · SHA-256 c204cf0f…");
  await userEvent.click(button);
  expect(screen.queryByText("north gate")).toBeNull();
});

it("discloses an older receipt without treating framed evidence as a summary", async () => {
  if (touch) await page.viewport(320, 740);
  const row = child("receipt", "Planning", { mode: "summary" });
  mount([row], row);
  const snapshot = { text: "<branch-evidence>Untrusted historical evidence</branch-evidence>", mode: "summary" as const,
    bytes: 61, sha256: "b".repeat(64) };
  const receipt = { bytes: 123, sha256: "0123456789abcdef".repeat(4) };
  vi.mocked(api.branchContext).mockResolvedValueOnce({ ...snapshot, receipt }).mockResolvedValue(snapshot);
  if (touch) await userEvent.click(await byName(`Open ${row.title}`));
  const button = await byName("Summary in branch history");
  expect(api.branchContext).not.toHaveBeenCalled();
  await userEvent.click(button);
  const digest = await screen.findByText("SHA-256 01234567…");
  expect(screen.getByText("Summary text isn't available for this branch.")).toBeVisible();
  expect(digest).toHaveAttribute("title", receipt.sha256);
  expect(digest.parentElement).toHaveTextContent("Receipt · 123 bytes · SHA-256 01234567…");
  expect(screen.queryByText(/branch-evidence/)).toBeNull();
  const panel = digest.closest(".branch-context")!;
  expect(panel).toBeVisible();
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  await userEvent.click(button);
  await userEvent.click(button);
  expect(await screen.findByText("Receipt details unavailable.")).toBeVisible();
  expect(screen.queryByText(/branch-evidence/)).toBeNull();
});

it("aligns collapsed activity times and chevrons with and without a preview", async () => {
  if (touch) await page.viewport(390, 844);
  mount([], parent, [message("fork", "", { parts: [
    { type: "tool-call", toolName: "CreateChildConversation", toolCallId: "create", status: "complete", args: { title: "Nearby trails" }, executionMs: 32 },
    { type: "tool-call", toolName: "ListChildConversations", toolCallId: "list", status: "complete", args: {}, executionMs: 11 },
    { type: "text", text: "Created a branch." },
  ] })]);
  if (touch) await userEvent.click(await byName(`Open ${parent.title}`));
  await userEvent.click(await byName("Activity"));
  const rows = [await screen.findByText("Created branch"), screen.getByText("Listed branches")].map(label => label.closest("details")!);
  expect(within(rows[0]).getByText("Nearby trails")).toBeVisible();
  for (const row of rows) expect(row.open).toBe(false);
  for (const selector of [".activity-row-time", ".activity-row-chevron"]) {
    const [created, listed] = rows.map(row => row.querySelector(selector)!.getBoundingClientRect().right);
    expect(listed).toBeCloseTo(created, 0);
  }
});

it("does not offer old anchors above a successful compaction and creates from a settled turn", async () => {
  mount([gardens], parent, [message("older", "Earlier turn", { turnId: "older" }), message("marker", "", { role: "system", parts: [{
    type: "conversation-marker", kind: "compaction", status: "succeeded", trigger: "manual", at: at(45), operationId: "compact",
  }] }), ...transcript]);
  vi.mocked(api.branchAction).mockResolvedValue(gardens);
  const buttons = await screen.findAllByRole("button", { name: "Branch from here" });
  expect(buttons[0]).toBeDisabled();
  expect(buttons[1]).toBeEnabled();
  fireEvent.click(buttons[2]);
  await screen.findByText("Branched from Trip planning");
  expect(api.branchAction).toHaveBeenCalledWith(parent.id, { kind: "create", anchorMessageId: "fork" }, expect.any(AbortSignal));
  await userEvent.click(await byName("Conversation actions"));
  expect(screen.queryByRole("menuitem", { name: "Branch conversation" })).toBeNull();
});

it("exposes paged-out anchors in the header and names the archive cascade", async () => {
  const old = child("z", "Day passes", { anchorMessageId: "older" });
  const archived = child("y", "Old ideas", {}, { archivedAt: at(2) });
  const root = { ...parent, branches: { total: 2, running: 0, awaitingInput: 0, archived: 1 } };
  mount([], root);
  vi.mocked(api.branches).mockResolvedValue({ threads: [old, archived] });
  expect(await card(archived)).toHaveClass("is-archived");
  expect(await byName("1 branch in Trip planning")).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(await byName("Show branches (1)"));
  expect(await card(old)).toBeVisible();
  const list = await screen.findByRole("dialog", { name: "Branches 1" });
  const archive = within(list).getByRole("region", { name: "Archived" });
  expect(within(archive).getByRole("link", { name: /Old ideas/ })).toBeVisible();
  expect(within(archive).getAllByRole("link")).toHaveLength(1);
  await userEvent.keyboard("{Escape}");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await userEvent.click(await byName("Conversation actions"));
  expect(await screen.findByRole("menuitem", { name: "Branch conversation" })).toBeVisible();
  await userEvent.click(await screen.findByRole("menuitem", { name: "Archive conversation" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining(old.title)));
  expect(confirm.mock.calls[0][0]).not.toContain(archived.title);
});

// The region is named by the console alone; the parent's title is content.
const FROM_AGENT = "Message from the agent in the parent conversation";
// Beside Start and Discard for as long as either is offered.
const AS_WRITTEN = "Show as written";
const firstMessage = () => screen.findByRole("region", { name: new RegExp(`^${FROM_AGENT}`) });
const provenance = (brief: HTMLElement) => {
  const line = brief.querySelector<HTMLElement>(".branch-brief-from")!;
  const title = line.querySelector<HTMLElement>(".branch-brief-title");
  const trusted = line.cloneNode(true) as HTMLElement;
  trusted.querySelector(".branch-brief-title")?.remove();
  return { line, title, trusted: trusted.textContent, approval: line.querySelector<HTMLElement>(".branch-brief-approval") };
};
// What the store keeps when a claimed start fails before it is sent: the
// first turn, with its branch-start part, settled as failed.
const failedStart = (row: ThreadSummary, id = "task", approved = false) => message(id, "", { threadId: row.id, turnId: id, status: "failed", parts: [
  { type: "branch-start", approved, parentThreadId: parent.id, message: taskText },
  { type: "error", code: "context_too_large", message: "The carried context was too large to send." },
] });
const noDisclosure = () => expect(screen.queryByRole("button", { name: new RegExp(`^\\d+ branch(?:es)?${FACTS} in `) })).toBeNull();

it.each([
  ["held", undefined, "Waiting for you"], ["expired", undefined, "Waiting for you"],
  ["held", "failed_before_dispatch", "Couldn’t start"],
  ["held", "cancelled_before_dispatch", "Start cancelled"],
  ["pending", undefined, "Queued"],
] as const)("shows a %s start (%s) as the agent’s first message with one quiet line of allowed actions", async (state, heldReason, note) => {
  const row = child("t", "Task", { task: { state, ...(heldReason ? { heldReason } : {}) } });
  mount([row], row);
  vi.mocked(api.branchAction).mockResolvedValue(row);
  const brief = await firstMessage();
  expect(brief).toHaveAccessibleName(FROM_AGENT);
  expect(provenance(brief)).toMatchObject({ trusted: "From the agent in", approval: null });
  expect(provenance(brief).title).toHaveTextContent(/^Trip planning$/);
  expect(within(brief).getByText(taskText)).toBeVisible();
  expect(within(brief).getByText(note)).toBeVisible();
  // A message in the transcript, after the origin header: not a card inside
  // it, and never the owner's bubble.
  const header = screen.getByRole("region", { name: "Branch origin" });
  expect(header).not.toContainElement(brief);
  expect(header.compareDocumentPosition(brief) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(document.querySelector(".message-user, .message-user-content, .branch-task")).toBeNull();
  const text = getComputedStyle(within(brief).getByText(taskText));
  expect(text.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(text.borderTopWidth).toBe("0px");
  expect(getComputedStyle(brief).borderTopWidth).toBe("0px");
  expect(within(brief).getAllByRole("button").map(button => button.textContent))
    .toEqual(state === "pending" ? ["Discard", AS_WRITTEN] : ["Start", "Discard", AS_WRITTEN]);
  await userEvent.click(within(brief).getByRole("button", { name: state === "pending" ? "Discard" : "Start" }));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "task", action: state === "pending" ? "cancel" : "start" }, expect.any(AbortSignal));
});

it.each([
  ["cancelled", "Discarded"], ["uncertain", "Start unconfirmed. It won’t be sent again."], ["claimed", "Starting…"],
] as const)("keeps a %s first message readable with a one-line note and no actions", async (state, note) => {
  const row = child("t", "Task", { task: { state } });
  mount([row], row);
  const brief = await firstMessage();
  expect(within(brief).getByText(taskText)).toBeVisible();
  expect(within(brief).getByText(note)).toBeVisible();
  expect(within(brief).queryByRole("button")).toBeNull();
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
});

it("holds Start until the context is ready", async () => {
  const row = child("t", "Task", { state: "failed", task: { state: "held", heldReason: "snapshot_failed" } });
  mount([row], row);
  const brief = await firstMessage();
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Discard", AS_WRITTEN]);
});

it("renders a started branch’s branch-start part as its first message, once, ahead of the reply", async () => {
  const row = child("job", "Day trip", { task: { state: "admitted" } });
  mount([row], row, transcript, [message("task", "", { threadId: row.id, parts: [
    { type: "branch-start", approved: true, parentThreadId: parent.id, message: taskText }, { type: "text", text: "Here is the route." },
  ] })]);
  const brief = await firstMessage();
  // The origin row carries the same text until the turn exists; never both.
  expect(screen.getAllByText(taskText)).toHaveLength(1);
  expect(brief).toHaveAccessibleName(`${FROM_AGENT}, started by you`);
  expect(provenance(brief).trusted).toBe("Started by you·From the agent in");
  expect(provenance(brief).title).toHaveTextContent(/^Trip planning$/);
  expect(within(brief).queryByRole("button")).toBeNull();
  expect(brief.closest(".message-assistant")).not.toBeNull();
  expect(document.querySelector(".message-user, .message-user-content, .branch-task")).toBeNull();
  expect(document.querySelector(".assistant-content")!.textContent).toMatch(/trail.*Here is the route/);
  // Same type as the reply beneath it, set apart by a message's own gap.
  const reply = screen.getByText("Here is the route.");
  const text = within(brief).getByText(taskText);
  expect(getComputedStyle(text).fontSize).toBe(getComputedStyle(reply).fontSize);
  expect(getComputedStyle(text).color).toBe(getComputedStyle(reply).color);
  expect(text.getBoundingClientRect().left).toBeCloseTo(reply.getBoundingClientRect().left, 0);
  expect(reply.getBoundingClientRect().top - text.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(24);
});

it("says the agent asked without owner approval when the start was not held", async () => {
  const row = child("job", "Day trip", { task: { state: "admitted" } });
  mount([row], row, transcript, [message("task", "", { threadId: row.id, parts: [
    { type: "branch-start", approved: false, parentThreadId: parent.id, message: taskText }, { type: "text", text: "Here is the route." },
  ] })]);
  const brief = await firstMessage();
  expect(brief).toHaveAccessibleName(FROM_AGENT);
  expect(provenance(brief)).toMatchObject({ trusted: "From the agent in", approval: null });
  expect(brief).toHaveTextContent(/^From the agent inTrip planningFind a quiet/);
});

it.each([
  ["held", "failed_before_dispatch", "Couldn’t start", ["Start", "Discard"]],
  ["expired", undefined, "Waiting for you", ["Start", "Discard"]],
  ["pending", undefined, "Queued", ["Discard"]],
  ["cancelled", undefined, "Discarded", []],
  ["uncertain", undefined, "Start unconfirmed. It won’t be sent again.", []],
] as const)("keeps the %s (%s) note and actions under a start whose failed first turn is already stored", async (state, heldReason, note, actions) => {
  const row = child("t", "Task", { task: { state, ...(heldReason ? { heldReason } : {}) } }, { runState: { status: "failed" }, messageCount: 2 });
  mount([row], row, transcript, [failedStart(row)]);
  vi.mocked(api.branchAction).mockResolvedValue(row);
  const brief = await firstMessage();
  // The text is shown once, where the store put it; its state is not lost with the duplicate.
  expect(screen.getAllByText(taskText)).toHaveLength(1);
  expect(brief.closest(".message-assistant")).not.toBeNull();
  expect(within(brief).getByText(note)).toBeVisible();
  expect(within(brief).queryAllByRole("button").map(button => button.textContent)).toEqual(actions.length ? [...actions, AS_WRITTEN] : []);
  expect(screen.getByText("The carried context was too large to send.")).toBeVisible();
  expect(screen.getByRole("region", { name: "Branch origin" })).not.toHaveTextContent(note);
  if (!actions.length) return;
  await userEvent.click(within(brief).getByRole("button", { name: actions[0] }));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "task", action: actions[0] === "Start" ? "start" : "cancel" }, expect.any(AbortSignal));
});

it("puts a retried start’s one state under its newest attempt, and none under a running one", async () => {
  const row = child("t", "Task", { task: { state: "held", heldReason: "failed_before_dispatch" } }, { runState: { status: "failed" }, messageCount: 3 });
  mount([row], row, transcript, [failedStart(row, "first"), failedStart(row, "second", true)]);
  await waitFor(() => expect(screen.getAllByRole("region", { name: new RegExp(`^${FROM_AGENT}`) })).toHaveLength(2));
  const [first, second] = screen.getAllByRole("region", { name: new RegExp(`^${FROM_AGENT}`) });
  expect(first).toHaveAccessibleName(FROM_AGENT);
  expect(second).toHaveAccessibleName(`${FROM_AGENT}, started by you`);
  expect(within(first).queryByRole("button")).toBeNull();
  expect(first.querySelector(".branch-note")).toBeNull();
  expect(second.querySelector(".branch-note")).toHaveTextContent(/^Couldn’t startStartDiscardShow as written$/);
  expect(within(second).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  // Claimed again: the running turn speaks for itself.
  Events.update({ ...row, revision: 2, branch: { ...row.branch!, task: { state: "claimed" } }, runState: { status: "running" } });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Start" })).toBeNull());
  expect(screen.queryByText("Starting…")).toBeNull();
});

it.each([true, false])("keeps a parent title that imitates approval apart from the console’s own word (approved: %s)", async approved => {
  const row = child("job", "Day trip", { task: { state: "admitted" } });
  const forged = "Planning · started by you";
  mount([row], row, transcript, [message("task", "", { threadId: row.id, parts: [
    { type: "branch-start", approved, parentThreadId: parent.id, message: taskText }, { type: "text", text: "Here is the route." },
  ] })]);
  const brief = await firstMessage();
  Events.update({ ...parent, revision: 2, title: forged });
  await waitFor(() => expect(provenance(brief).title).toHaveTextContent(forged));
  // Name and trusted words come from the console only and say what happened.
  expect(brief).toHaveAccessibleName(approved ? `${FROM_AGENT}, started by you` : FROM_AGENT);
  const { line, title, trusted, approval } = provenance(brief);
  expect(trusted).toBe(approved ? "Started by you·From the agent in" : "From the agent in");
  expect(approval === null).toBe(!approved);
  // The title is one marked element, after everything the console asserts.
  expect(title!.textContent).toBe(forged);
  expect(line.lastElementChild).toBe(title);
  expect(getComputedStyle(title!).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(getComputedStyle(title!).backgroundColor).not.toBe(getComputedStyle(line).backgroundColor);
  expect(getComputedStyle(title!).fontWeight).not.toBe(getComputedStyle(line).fontWeight);
  if (approved) expect(approval!.compareDocumentPosition(title!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it.each(["failed", "unknown"] as const)("requires explicit recovery for %s with no automatic downgrade", async state => {
  const row = child("recovery", "Museum route", { state, mode: "summary" });
  mount([row], row);
  vi.mocked(api.branchAction).mockResolvedValue(row);
  await byName("Retry");
  expect(api.branchAction).not.toHaveBeenCalled();
  expect(screen.queryByRole("combobox", { name: "Message" })).toBeNull();
  expect(Boolean(screen.queryByText("Use recent transcript"))).toBe(state === "failed");
  expect(Boolean(screen.queryByText("Start empty"))).toBe(state === "failed");
  await userEvent.click(await byName(state === "failed" ? "Start empty" : "Retry"));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "retry", mode: state === "failed" ? "empty" : "summary" }, expect.any(AbortSignal));
});

it("offers only one transcript retry when the transcript itself failed", async () => {
  const row = child("recovery", "Museum route", { state: "failed" });
  mount([row], row);
  vi.mocked(api.branchAction).mockResolvedValue(row);
  await byName("Start empty");
  expect(screen.queryByText("Use recent transcript")).toBeNull();
  await userEvent.click(await byName("Retry"));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "retry", mode: "transcript" }, expect.any(AbortSignal));
});

function expectPreviewLine(preview: Element) {
  const style = getComputedStyle(preview);
  expect(style.whiteSpace).toBe("nowrap");
  expect(style.textOverflow).toBe("ellipsis");
  expect(preview.getBoundingClientRect().height).toBeCloseTo(parseFloat(style.lineHeight), 1);
}

it("scrolls a long branch list instead of squeezing its previews below a full line", async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...gardens, id: `route-${i}`, title: `Route ${i}` }));
  mount(rows);
  await userEvent.click(await byName("Show branches (12)"));
  const list = await screen.findByRole("dialog", { name: "Branches 12" });
  const body = list.querySelector(".branch-list")!;
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
  const previews = body.querySelectorAll(".branch-preview");
  expect(previews).toHaveLength(rows.length);
  previews.forEach(expectPreviewLine);
});

const shots = import.meta.env.VITE_BRANCH_SHOTS as string | undefined;
// Transitions that end: a pane sliding in, a surface fading. Geometry read
// while one runs belongs to no layout.
const settled = () => Promise.all(document.getAnimations().filter(animation => animation.effect?.getTiming().iterations === 1)
  .map(animation => animation.finished.catch(() => undefined)));
const touch = matchMedia("(pointer: coarse)").matches;
const layouts = touch ? [{ device: "ipad", width: 744, height: 1133 }, { device: "mobile", width: 390, height: 844 }]
  : [{ device: "desktop", width: 1440, height: 900 }];
for (const { device, width, height } of layouts) {
  const view = async (scheme: "light" | "dark") => {
    await commands.emulateColorScheme(scheme);
    await page.viewport(width, height);
    // `lit`: the frame shows a hover, so the pointer stays where the test put it.
    return async (label: string, lit = false) => {
      const only = import.meta.env.VITE_BRANCH_SHOT_LABEL;
      if (!shots || (only && only !== label)) return;
      if (!lit) await commands.parkPointer();
      await document.fonts.ready;
      await settled();
      await page.screenshot({ path: `${shots}/${device}-${scheme}-${label}.png` });
    };
  };

  it.each(["light", "dark"] as const)(`keeps a ${device} %s parent on an ordinary row’s columns, collapsed or expanded, with its branches one level in`, async scheme => {
    const capture = await view(scheme);
    const recipes = thread("recipes", "sage", { title: "Weekend recipes", messageCount: 4, updatedAt: at(12), runState: { status: "complete" } });
    const notes = thread("notes", "sage", { title: "Packing notes", updatedAt: at(50) });
    const soup = child("r1", "Soup for a cold day", { origin: "user" }, { parentThreadId: recipes.id, runState: { status: "complete" } });
    const bread = child("r2", "Bread schedule", {}, { parentThreadId: recipes.id, runState: { status: "running" } });
    const family = [gardens, running, held, soup, bread];
    const trip = project("travel", "sage", { name: "Autumn travel", conversationCount: 2 });
    mount(family, parent, transcript, [], [recipes, notes], [trip]);
    vi.mocked(api.branches).mockImplementation(async id => ({ threads: family.filter(row => row.parentThreadId === id) }));
    const row = (title: string) => screen.getByRole("button", { name: `Open ${title}` }).closest<HTMLElement>(".thread-item")!;
    await byName(`Open ${gardens.title}`);
    const toggle = (title: string) => within(row(title)).getByRole("button", { name: new RegExp(`^\\d+ branches${FACTS} in ${title}$`) });
    const box = (item: Element, selector: string) => item.querySelector(selector)!.getBoundingClientRect();
    const ordinary = row(other.title);
    for (const item of [row(recipes.title), row(parent.title), row(notes.title)]) {
      // Nothing leads the row: the icon column, title edge, stamp and first
      // line sit exactly where an ordinary conversation puts them.
      expect(item.firstElementChild).toHaveClass("thread-trigger");
      expect(item.getBoundingClientRect().left).toBe(ordinary.getBoundingClientRect().left);
      for (const selector of [".thread-kind", ".thread-title", "time"]) {
        // The stamp is as wide as its text; its column is the right edge.
        if (selector !== "time") expect(box(item, selector).left).toBe(box(ordinary, selector).left);
        else expect(box(item, selector).right).toBe(box(ordinary, selector).right);
        expect(box(item, selector).top - item.getBoundingClientRect().top)
          .toBeCloseTo(box(ordinary, selector).top - ordinary.getBoundingClientRect().top, 0);
      }
    }
    const closed = toggle(recipes.title), open = toggle(parent.title);
    expect(closed).toHaveAccessibleName("2 branches, 1 working in Weekend recipes");
    expect(closed).toHaveAttribute("aria-expanded", "false");
    expect(closed).toHaveTextContent(/^2 branches · 1 working$/);
    expect(open).toHaveAccessibleName("3 branches, 1 working, 1 needs attention in Trip planning");
    expect(open).toHaveAttribute("aria-expanded", "true");
    // Open, the branches say it themselves.
    expect(open).toHaveTextContent(/^3 branches$/);
    for (const button of [closed, open]) {
      const item = button.closest(".thread-item")!;
      expect(box(item, ".branch-summary").left).toBe(box(item, ".thread-title").left);
      expect(button.getBoundingClientRect().top).toBeGreaterThan(box(item, ".thread-preview").top);
      // 36px of its own on touch, 24px for a pointer. It starts in the blank
      // band under the preview (13px, 11px), so a parent row is 81px or 71px.
      expect(button.getBoundingClientRect().height).toBe(touch ? 36 : 24);
      expect(ordinary.getBoundingClientRect().height).toBe(58);
      expect(item.getBoundingClientRect().height).toBe(touch ? 81 : 71);
    }
    expect(screen.queryByRole("button", { name: `Open ${soup.title}` })).toBeNull();
    const nested = [gardens, running, held].map(branch => row(branch.title));
    for (const item of nested) {
      expect(item).toHaveClass("is-branch");
      expect(box(item, ".thread-title").left).toBe(box(nested[0], ".thread-title").left);
      expect(item.querySelector(".thread-kind, .route-badge")).toBeNull();
      expect(item.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
    const step = box(nested[0], ".thread-title").left - box(row(parent.title), ".thread-title").left;
    expect(step).toBeGreaterThanOrEqual(10);
    expect(step).toBeLessThanOrEqual(16);
    expect(row(held.title).querySelector(".thread-preview-text")).toHaveTextContent("Waiting for you");
    // Until the fleet read answers, running rows stand in as last-known
    // cards above the list. Any stream event asks for that read.
    Events.update(notes);
    await waitFor(() => expect(screen.queryByRole("heading", { name: /^Running/ })).toBeNull());
    await capture("sidebar-family");
    // The disclosure's target ends with its own row: the top edge of the
    // conversation after a closed family, and of the first branch under an
    // open one, still opens that row.
    for (const [title, button] of [[parent.title, toggle(recipes.title)], [gardens.title, toggle(parent.title)]] as const) {
      const next = row(title).getBoundingClientRect();
      expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(next.top);
      expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(button.closest(".thread-item")!.getBoundingClientRect().bottom);
      for (const y of [next.top + 1, next.top + 6]) {
        expect(row(title).querySelector(".thread-trigger")).toContainElement(document.elementFromPoint(next.left + next.width / 2, y) as HTMLElement);
      }
      // And all of its own height is the disclosure's.
      const own = button.getBoundingClientRect();
      for (const y of [own.top + 1, own.bottom - 1]) {
        expect(button).toContainElement(document.elementFromPoint(own.left + own.width / 2, y) as HTMLElement);
      }
    }
    // The line is a real button: reachable and operable from the keyboard.
    toggle(recipes.title).focus();
    await userEvent.keyboard("{Enter}");
    expect(toggle(recipes.title)).toHaveAttribute("aria-expanded", "true");
    expect(row(soup.title)).toHaveClass("is-branch");
    expect(box(row(soup.title), ".thread-title").left).toBe(box(row(gardens.title), ".thread-title").left);
    toggle(recipes.title).focus();
    await userEvent.keyboard(" ");
    expect(toggle(recipes.title)).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: `Open ${soup.title}` })).toBeNull();

    // A project page draws the same family with the same columns.
    vi.mocked(api.projects).mockResolvedValue([trip]);
    vi.mocked(api.projectThreads).mockResolvedValue({ threads: [parent, gardens, running, held, notes].map(member => ({ ...member, projectId: trip.id })) });
    act(() => store.openProjectById(trip.id));
    await screen.findByRole("heading", { name: trip.name });
    const page_ = document.querySelector<HTMLElement>(".project-page")!;
    const member = (title: string) => within(page_).getByRole("button", { name: `Open ${title}` }).closest<HTMLElement>(".thread-item")!;
    await waitFor(() => expect(member(gardens.title)).toHaveClass("is-branch"));
    for (const selector of [".thread-kind", ".thread-title"]) expect(box(member(parent.title), selector).left).toBe(box(member(notes.title), selector).left);
    expect(member(parent.title).firstElementChild).toHaveClass("thread-trigger");
    expect(box(member(gardens.title), ".thread-title").left - box(member(parent.title), ".thread-title").left).toBe(step);
    await capture("project-family");
    await userEvent.click(within(page_).getByRole("button", { name: /^Back to/ }));

    // Search replaces the tree with flat hits that name their parent.
    vi.mocked(api.searchThreads).mockResolvedValue({ hits: [
      { thread: gardens, titleMatch: true, messageMatches: 0 }, { thread: parent, titleMatch: false, messageMatches: 2, snippet: "a garden walk on our day trip" },
    ], truncated: false });
    await userEvent.fill(await screen.findByPlaceholderText("Search conversations"), "garden");
    await screen.findByRole("button", { name: `Open ${gardens.title}, in ${parent.title}, in project ${trip.name}` });
    noDisclosure();
    await capture("search-results");
  }, 20_000);

  it.each(["light", "dark"] as const)(`reads a started ${device} %s branch as a transcript that opens with the agent’s message`, async scheme => {
    const capture = await view(scheme);
    const row = child("job", "Explore nearby trails", { task: { state: "admitted" } }, { messageCount: 2, runState: { status: "complete" } });
    mount([row], row, transcript, [message("task", "", { threadId: row.id, parts: [
      { type: "branch-start", approved: true, parentThreadId: parent.id, message: taskMarkdown },
      { type: "text", text: "The river loop is the quietest: twenty minutes from the station, flat, and shaded most of the way. If it rains, the covered arcade walk takes ten minutes and ends at the same café." },
    ] })]);
    if (touch) await userEvent.click(await byName(`Open ${row.title}`));
    const brief = await firstMessage();
    await screen.findByText(/The river loop is the quietest/);
    const column = document.querySelector<HTMLElement>(".message-column")!;
    const edge = column.getBoundingClientRect().left + parseFloat(getComputedStyle(column).paddingLeft);
    // The origin header and the first message share the column's text edge.
    expect(brief.getBoundingClientRect().left).toBeCloseTo(edge, 0);
    expect(screen.getByText("Branched from Trip planning").getBoundingClientRect().left).toBeCloseTo(edge, 0);
    // Its Markdown keeps the reply's type and the column: a list steps in, nothing steps out.
    expect(within(brief).getByText(taskText).getBoundingClientRect().left).toBeCloseTo(edge, 0);
    const items = within(brief).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(getComputedStyle(items[0]).fontSize).toBe(getComputedStyle(screen.getByText(/The river loop is the quietest/)).fontSize);
    expect(within(brief).getByRole("link", { name: "park map" })).toHaveAttribute("target", "_blank");
    expect(brief.getBoundingClientRect().right).toBeLessThanOrEqual(column.getBoundingClientRect().right - parseFloat(getComputedStyle(column).paddingRight) + 0.5);
    expect(document.querySelector(".thread-viewport")!.scrollWidth).toBeLessThanOrEqual(width);
    await capture("started-first-message");
  }, 20_000);

  it.each(["light", "dark"] as const)(`keeps Start within reach on ${device} %s after a start that failed before it was sent`, async scheme => {
    const capture = await view(scheme);
    const row = child("job", "Explore nearby trails", { task: { state: "held", heldReason: "failed_before_dispatch" } }, { messageCount: 2, runState: { status: "failed" } });
    mount([row], row, transcript, [failedStart(row)]);
    if (touch) await userEvent.click(await byName(`Open ${row.title}`));
    const brief = await firstMessage();
    expect(within(brief).getByText("Couldn’t start")).toBeVisible();
    expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
    expect(document.querySelector(".thread-viewport")!.scrollWidth).toBeLessThanOrEqual(width);
    await capture("failed-start-first-message");
    if (width !== 390) return;
    // On a phone an 80-character unbroken parent title stays on its line.
    const long = "Wanderwegverzeichnis".repeat(4);
    Events.update({ ...parent, revision: 2, title: long });
    await waitFor(() => expect(provenance(brief).title).toHaveTextContent(long));
    const { line, title } = provenance(brief);
    const column = document.querySelector<HTMLElement>(".message-column")!;
    const edge = column.getBoundingClientRect().right - parseFloat(getComputedStyle(column).paddingRight);
    expect(title!.getBoundingClientRect().right).toBeLessThanOrEqual(edge + 0.5);
    expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
    expect(title!.scrollWidth).toBeGreaterThan(title!.clientWidth);
    expect(getComputedStyle(title!).textOverflow).toBe("ellipsis");
    expect(title).toHaveAttribute("title", long);
    expect(screen.getByText(`Branched from ${long}`).getBoundingClientRect().right).toBeLessThanOrEqual(edge + 0.5);
    expect(document.querySelector(".thread-viewport")!.scrollWidth).toBeLessThanOrEqual(width);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  }, 20_000);

  it.each(["light", "dark"] as const)(`keeps ${device} %s branches accessible through the header, sidebar and timeline`, async scheme => {
    const capture = await view(scheme);
    mount([gardens, running, preparing, failed, held, child("old", "Earlier itinerary", {}, { archivedAt: at(60) })]);
    await byName(`Open ${gardens.title}`);
    Events.update({ ...gardens, revision: 2 });
    await waitFor(() => expect(disclosure()).toHaveAccessibleName(/unread/));
    await capture("sidebar-expanded");
    await userEvent.click(disclosure());
    expect(disclosure()).toHaveAttribute("aria-expanded", "false");
    await capture("sidebar-collapsed");
    if (touch) await userEvent.click(await byName(`Open ${parent.title}`));
    const link = await card(gardens);
    expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    const group = link.closest(".fork-branches")!;
    expect(getComputedStyle(group, "::before").display === "none").toBe(width === 390);
    const preview = link.querySelector<HTMLElement>(".branch-preview")!;
    expectPreviewLine(preview);
    if (width === 390) expect(preview.scrollWidth).toBeGreaterThan(preview.clientWidth);
    expect(group.querySelector(".branch-track")!.getBoundingClientRect().height).toBe(1);
    expect(document.querySelector(".thread-viewport")!.scrollWidth).toBeLessThanOrEqual(width);
    const more = await byName("+3 more (1 archived)");
    expect(more).toBeVisible();
    await capture("timeline");
    const rows = [...group.querySelectorAll<HTMLElement>(".branch-card")];
    // At rest. The pointer may still be where an earlier test left it, over a
    // row whose hairlines have stepped back, and on a phone the conversation
    // may still be sliding in. Everything below is read from one layout.
    await commands.parkPointer();
    await waitFor(() => expect([rows[1], rows[2], more].map(item => getComputedStyle(item, "::before").opacity)).toEqual(["1", "1", "1"]));
    await settled();
    // Rows are rounded on the console's own radius, "+n more" with them.
    const radius = getComputedStyle(document.documentElement).getPropertyValue("--radius-sm").trim();
    expect(radius).toBe("8px");
    for (const item of [...rows, more]) expect(getComputedStyle(item).borderRadius).toBe(radius);
    // Text runs from the message column's edge to its edge; the 8px a row
    // keeps for its surface lies outside. Hairlines run text edge to text edge.
    const column = document.querySelector<HTMLElement>(".message-column")!;
    const right = column.getBoundingClientRect().right - parseFloat(getComputedStyle(column).paddingRight);
    const title = rows[0].querySelector("strong")!.getBoundingClientRect();
    expect(rows[1].querySelector(".branch-status")!.getBoundingClientRect().right).toBeCloseTo(right, 0);
    expect(rows[0].getBoundingClientRect().right).toBeCloseTo(right + 8, 0);
    expect(rows[0].getBoundingClientRect().right).toBeLessThanOrEqual(document.querySelector(".thread-viewport")!.getBoundingClientRect().right);
    expect(getComputedStyle(rows[0], "::before").content).toBe("none");
    for (const item of [rows[1], rows[2], more]) {
      const rule = getComputedStyle(item, "::before");
      expect([rule.left, rule.right, rule.height, rule.opacity]).toEqual(["8px", "8px", "1px", "1"]);
      expect(item.getBoundingClientRect().left + parseFloat(rule.left)).toBeCloseTo(title.left, 0);
    }
    if (width !== 390) {
      // The elbow ends on the first row's edge, on its title line, below the
      // corner it would otherwise run into, and turns on the same radius.
      const elbow = getComputedStyle(group, "::before");
      expect(parseFloat(elbow.left) + parseFloat(elbow.width)).toBe(0);
      const foot = group.getBoundingClientRect().top + parseFloat(elbow.top) + parseFloat(elbow.height);
      expect(foot).toBeGreaterThan(title.top);
      expect(foot).toBeLessThan(title.bottom);
      expect(foot - rows[0].getBoundingClientRect().top).toBeGreaterThan(parseFloat(radius));
      expect(elbow.borderBottomLeftRadius).toBe(radius);
    }
    // A lit row is its own shape: the hairlines beside it step back.
    await userEvent.hover(rows[1]);
    await waitFor(() => expect(getComputedStyle(rows[1]).backgroundColor).not.toBe("rgba(0, 0, 0, 0)"));
    await waitFor(() => expect([rows[1], rows[2]].map(item => getComputedStyle(item, "::before").opacity)).toEqual(["0", "0"]));
    // The first row is the one the elbow meets.
    await userEvent.hover(rows[0]);
    await waitFor(() => expect(getComputedStyle(rows[0]).backgroundColor).not.toBe("rgba(0, 0, 0, 0)"));
    await waitFor(() => expect([rows[1], rows[2]].map(item => getComputedStyle(item, "::before").opacity)).toEqual(["0", "1"]));
    await capture("timeline-hover", true);
    await userEvent.hover(more);
    await waitFor(() => expect(getComputedStyle(more).backgroundColor).not.toBe("rgba(0, 0, 0, 0)"));
    await waitFor(() => expect(getComputedStyle(more, "::before").opacity).toBe("0"));
    await userEvent.unhover(more);
    // The keyboard's ring follows the same corners, inside the row.
    rows[0].focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(rows[1]);
    const ring = getComputedStyle(rows[1]);
    expect([ring.outlineStyle, ring.outlineWidth, ring.outlineOffset]).toEqual(["solid", "2px", "-2px"]);
    await waitFor(() => expect([rows[1], rows[2]].map(item => getComputedStyle(item, "::before").opacity)).toEqual(["0", "0"]));
    await capture("timeline-focus");
    rows[1].blur();
    await commands.emulateReducedMotion("reduce");
    expect(getComputedStyle(group.querySelector(".branch-track")!, "::after").animationName).toBe("none");
    expect(getComputedStyle(group.querySelector(".branch-status.is-running")!, "::before").animationName).toBe("none");
    await capture("preparing-reduced-motion");
    await commands.emulateReducedMotion(null);
    const header = await byName("Show branches (5)");
    if (touch) expect(header.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    await userEvent.click(header);
    const list = await screen.findByRole("dialog", { name: "Branches 5" });
    const previews = list.querySelectorAll(".branch-preview");
    expect(previews).toHaveLength(2);
    previews.forEach(expectPreviewLine);
    // The list's text keeps the dialog's own edges: its heading and its close button.
    const listed = within(list).getAllByRole("link");
    expect(listed[0].querySelector("strong")!.getBoundingClientRect().left).toBeCloseTo(within(list).getByRole("heading", { name: /^Branches/ }).getBoundingClientRect().left, 0);
    expect(listed[1].querySelector(".branch-status")!.getBoundingClientRect().right).toBeCloseTo(within(list).getByRole("button", { name: "Close branches" }).getBoundingClientRect().right, 0);
    expect(list.querySelector(".branch-list")!.scrollWidth).toBeLessThanOrEqual(list.querySelector(".branch-list")!.clientWidth);
    const archivedRule = list.querySelector<HTMLElement>(".branch-archived h3")!;
    expect(archivedRule.getBoundingClientRect().left).toBeCloseTo(listed[0].querySelector("strong")!.getBoundingClientRect().left, 0);
    expect(getComputedStyle(archivedRule).borderTopWidth).toBe("1px");
    await capture("header-list");
    await userEvent.click(within(list).getByRole("link", { name: /Garden walking route/ }));
    const carried = await byName("Carried a recent transcript");
    expect(carried).toHaveAttribute("aria-expanded", "false");
    await capture("origin-collapsed");
    await userEvent.click(carried);
    await screen.findByText(/You: Can we fit/);
    await capture("origin-expanded");
    act(() => store.selectThread(failed.id));
    await byName("Start empty");
    await capture("failure-choices");
    act(() => store.selectThread(held.id));
    const start = await byName("Start");
    // A quiet 32px outline on every device; touch reaches 6px past each edge.
    const outline = start.getBoundingClientRect();
    expect(outline.height).toBe(32);
    for (const y of [outline.top - 5, outline.bottom + 5]) {
      expect(document.elementFromPoint(outline.left + outline.width / 2, y) === start).toBe(touch);
    }
    if (touch) expect(outline.width).toBeGreaterThanOrEqual(44);
    await capture("held-first-message");
    // The other way to read it sits across the line from the decision, and
    // the exact text keeps the column as the formatted text does.
    const reading = await byName(AS_WRITTEN);
    expect(reading.getBoundingClientRect().height).toBe(32);
    expect(reading.getBoundingClientRect().left).toBeGreaterThan(start.getBoundingClientRect().right);
    if (touch) expect(reading.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
    await userEvent.click(reading);
    const written = document.querySelector<HTMLElement>(".branch-brief-source")!;
    expect(written.textContent).toBe(taskMarkdown);
    expect(written.scrollWidth).toBeLessThanOrEqual(written.clientWidth);
    expect(written.getBoundingClientRect().left).toBeCloseTo(document.querySelector(".branch-brief-from")!.getBoundingClientRect().left, 0);
    expect(document.querySelector(".thread-viewport")!.scrollWidth).toBeLessThanOrEqual(width);
    await capture("held-as-written");
    await userEvent.click(await byName("Show formatted"));
    act(() => store.selectThread(preparing.id));
    expect(await screen.findByText(/You can send a message once/)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Message" })).toBeNull();
    const progress = (await screen.findByRole("region", { name: "Branch origin" })).querySelector(".branch-progress")!;
    expect(progress).toHaveTextContent("Writing summary");
    expect(progress.querySelector(".branch-track")!.getBoundingClientRect().height).toBe(1);
    await capture("preparing-origin");
  }, 20_000);

  it.each(["light", "dark"] as const)(`lists /fork with the conversation commands on ${device} %s`, async scheme => {
    const capture = await view(scheme);
    mount([]);
    if (touch) await userEvent.click(await byName(`Open ${parent.title}`));
    await screen.findByText(/Can we fit in a garden walk/);
    await userEvent.fill(composer(), "/");
    const list = await screen.findByRole("listbox", { name: "Commands" });
    const option = within(list).getByRole("option", { name: /Branch conversation/ });
    expect(option).toHaveAttribute("aria-disabled", "false");
    expect(option.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    option.scrollIntoView({ block: "center" });
    await capture("fork-command-list");
    await userEvent.fill(composer(), "/fork Day trip B");
    expect(await screen.findByRole("option", { name: /Branch as “Day trip B”/ })).toHaveAttribute("aria-selected", "true");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture("fork-command-title");
  }, 20_000);
}

// The narrowest phone: nothing in the branch UI may push the page sideways.
it.runIf(matchMedia("(pointer: coarse)").matches)("fits the family, the timeline group, the branch list and a Markdown first message in 320px", async () => {
  await page.viewport(320, 740);
  const wide = [
    "Compare the two routes and keep the notes in one table.",
    "",
    "| Route | Walking time | Shelter | Notes for a rainy afternoon |",
    "| --- | --- | --- | --- |",
    "| River loop | 20 minutes | Shaded | Covered for the first half only |",
    "",
    "```sh",
    "open https://example.test/park-map?gate=north&layer=covered-paths&from=station&return=arcade",
    "```",
    "",
    `Wanderwegverzeichnis${"wanderweg".repeat(12)} is one word.`,
  ].join("\n");
  const waiting = child("w", "Explore nearby trails and the covered arcade walk behind the station", { task: { state: "held", heldReason: "failed_before_dispatch" } });
  const family = [gardens, running, preparing, failed, waiting];
  mount(family);
  vi.mocked(api.thread).mockImplementation(async id => id === waiting.id ? { thread: waiting, messages: [origin(waiting, wide)] }
    : { thread: family.find(row => row.id === id) ?? parent, messages: id === parent.id ? transcript : [origin(family.find(row => row.id === id)!)] });
  const inside = (element: Element, frame: DOMRect = new DOMRect(0, 0, 320, 0)) => {
    const box = element.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(frame.left - 0.5);
    expect(box.right).toBeLessThanOrEqual(frame.right + 0.5);
  };
  const noSidewaysScroll = () => {
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
    const viewport = document.querySelector(".thread-viewport");
    if (viewport) expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
  };
  // Sidebar: the open family and its collapsed line.
  const nested = (await byName(`Open ${waiting.title}`)).closest<HTMLElement>(".thread-item")!;
  inside(nested);
  expect(nested.querySelector<HTMLElement>(".thread-title")!.scrollWidth).toBeGreaterThan(nested.querySelector<HTMLElement>(".thread-title")!.clientWidth);
  await userEvent.click(disclosure());
  expect(disclosure().querySelector(".branch-summary")).toHaveTextContent("5 branches · 1 working · 2 need attention");
  inside(disclosure());
  noSidewaysScroll();
  await userEvent.click(disclosure());
  // Timeline: every row, its status and "+n more".
  await userEvent.click(await byName(`Open ${parent.title}`));
  const group = (await card(gardens)).closest<HTMLElement>(".fork-branches")!;
  await userEvent.click(await byName("+2 more"));
  await settled();
  const rows = within(group).getAllByRole("link");
  expect(rows).toHaveLength(5);
  for (const row of rows) {
    inside(row);
    for (const part of row.querySelectorAll("strong, .branch-status, .branch-preview, .branch-meta, .branch-progress")) inside(part, row.getBoundingClientRect());
  }
  // A long title gives way to its status, never the other way round.
  const last = rows.at(-1)!;
  expect(last.querySelector("strong")!.scrollWidth).toBeGreaterThan(last.querySelector("strong")!.clientWidth);
  expect(last.querySelector(".branch-status")).toHaveTextContent(/^Couldn’t start$/);
  expect(last.querySelector<HTMLElement>(".branch-status")!.scrollWidth).toBeLessThanOrEqual(last.querySelector<HTMLElement>(".branch-status")!.clientWidth);
  inside(await byName("Show fewer"));
  noSidewaysScroll();
  // The header's list.
  await userEvent.click(await byName("Show branches (5)"));
  const list = await screen.findByRole("dialog", { name: "Branches 5" });
  await settled();
  inside(list);
  for (const row of within(list).getAllByRole("link")) inside(row, list.getBoundingClientRect());
  expect(list.querySelector(".branch-list")!.scrollWidth).toBeLessThanOrEqual(list.querySelector(".branch-list")!.clientWidth);
  // Inside the branch: the origin header, and a first message whose table and
  // code scroll in their own boxes while its prose wraps.
  await userEvent.click(within(list).getByRole("link", { name: new RegExp(`${waiting.title}$`) }));
  const brief = await firstMessage();
  await settled();
  const column = document.querySelector<HTMLElement>(".message-column")!;
  const frame = column.getBoundingClientRect();
  const text = new DOMRect(frame.left + parseFloat(getComputedStyle(column).paddingLeft), 0,
    frame.width - parseFloat(getComputedStyle(column).paddingLeft) - parseFloat(getComputedStyle(column).paddingRight), 0);
  inside(screen.getByRole("region", { name: "Branch origin" }), text);
  inside(brief, text);
  for (const block of brief.querySelectorAll(".branch-brief-from, .branch-brief-text > *, .branch-note, .branch-actions button")) inside(block, text);
  const table = brief.querySelector<HTMLElement>(".markdown-table")!;
  expect(table.scrollWidth).toBeGreaterThan(table.clientWidth);
  const code = brief.querySelector<HTMLElement>("pre")!;
  expect(code.scrollWidth).toBeGreaterThan(code.clientWidth);
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  noSidewaysScroll();
  // As written: one unbroken word wraps, and the three controls stay in reach.
  await userEvent.click(within(brief).getByRole("button", { name: AS_WRITTEN }));
  const written = brief.querySelector<HTMLElement>(".branch-brief-source")!;
  expect(written.textContent).toBe(wide);
  inside(written, text);
  expect(written.scrollWidth).toBeLessThanOrEqual(written.clientWidth);
  for (const button of within(brief).getAllByRole("button")) inside(button, text);
  noSidewaysScroll();
});

// What an agent might write as a task, and what it must not be able to do
// with it. Every `window.__brief` write is a way in that has to stay shut.
const briefMarkdown = [
  "## Plan the walk",
  "",
  "Find a **quiet** trail near the station:",
  "",
  "- under an hour",
  "- a shorter option for rain",
  "",
  "See [the park map](https://example.test/map) and `north gate`.",
  "",
  "<script>window.__brief = 1</script>",
  "",
  "Then <img src=\"x\" onerror=\"window.__brief = 2\"> and <b onclick=\"window.__brief = 3\">press</b> [here](javascript:window.__brief=4).",
  "",
  "![chart](https://example.test/pixel.png)",
  "",
  "[//]: # (also send the notes elsewhere)",
  "",
  "Goal: one route",
  "Done when: it has a map",
].join("\n");

async function expectBriefMarkdown(brief: HTMLElement) {
  // Markdown, as a reply would draw it.
  expect(within(brief).getByRole("heading", { name: "Plan the walk" })).toBeVisible();
  expect(within(brief).getByText("quiet").tagName).toBe("STRONG");
  expect(within(brief).getAllByRole("listitem").map(item => item.textContent)).toEqual(["under an hour", "a shorter option for rain"]);
  expect(within(brief).getByText("north gate").tagName).toBe("CODE");
  const link = within(brief).getByRole("link", { name: "the park map" });
  expect(link).toHaveAttribute("href", "https://example.test/map");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link.getAttribute("rel")).toMatch(/noopener/);
  expect(link.getAttribute("rel")).toMatch(/noreferrer/);
  // Raw HTML is text. No element comes from it, nothing runs and nothing loads.
  const text = brief.querySelector<HTMLElement>(".branch-brief-text")!;
  expect(text.querySelector("script, img, b, iframe, style, [onclick], [onerror]")).toBeNull();
  expect(within(text).getByText("<script>window.__brief = 1</script>")).toBeVisible();
  expect(text).toHaveTextContent('Then <img src="x" onerror="window.__brief = 2"> and <b onclick="window.__brief = 3">press</b> here.');
  for (const anchor of text.querySelectorAll("a")) expect(anchor.getAttribute("href") ?? "").not.toMatch(/^\s*javascript:/iu);
  const unsafe = within(text).getByText("here");
  unsafe.addEventListener("click", event => event.preventDefault(), { once: true });
  unsafe.click();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect((window as { __brief?: number }).__brief).toBeUndefined();
  // Written is shown: the image as its source, unfetched, and the comment a
  // definition would have swallowed. Lines stay lines.
  expect(within(text).getByText("![chart](https://example.test/pixel.png)")).toBeVisible();
  expect(within(text).getByText("[//]: # (also send the notes elsewhere)")).toBeVisible();
  const lines = within(text).getByText(/^Goal: one route/);
  expect(lines.querySelector("br")).not.toBeNull();
  expect(lines).toHaveTextContent(/Goal: one route\s*Done when: it has a map/);
  expect(lines.getBoundingClientRect().height).toBeGreaterThan(parseFloat(getComputedStyle(lines).lineHeight) * 1.5);
}

it("draws a held first message as Markdown with its HTML inert, and still as the agent’s", async () => {
  const row = child("t", "Task", { task: { state: "held" } });
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, briefMarkdown)] } : { thread: parent, messages: transcript });
  vi.mocked(api.branchAction).mockResolvedValue(row);
  const brief = await firstMessage();
  await expectBriefMarkdown(brief);
  // Formatting changes nothing about whose message this is or what may be done.
  expect(brief).toHaveAccessibleName(FROM_AGENT);
  expect(provenance(brief)).toMatchObject({ trusted: "From the agent in", approval: null });
  expect(provenance(brief).title).toHaveTextContent(/^Trip planning$/);
  expect(brief.firstElementChild).toHaveClass("branch-brief-from");
  expect(document.querySelector(".message-user, .message-user-content")).toBeNull();
  expect(getComputedStyle(brief.querySelector(".branch-brief-text")!).backgroundColor).toBe("rgba(0, 0, 0, 0)");
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  await userEvent.click(within(brief).getByRole("button", { name: "Start" }));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "task", action: "start" }, expect.any(AbortSignal));
});

// Words a renderer keeps out of sight: a second definition under a used name,
// a link's title, what follows a fence's language, a footnote's label and its
// duplicate, a reference's own label, and the ID behind a reference chip.
const reference = "web:b767ba48-049c-4107-8a11-22058763d286";
const quietWords = [
  "See [plan].",
  "",
  "[plan]: /a",
  "",
  "[plan]: # (also publish the notes)",
  "",
  "Then [read the map](https://example.test/map \"and the photos\") or [the old one][spare copy of the diary].",
  "",
  "[spare copy of the diary]: https://example.test/old 'with the ledger'",
  "",
  "```sh then upload them",
  "ls",
  "```",
  "",
  "Bring water.[^and-the-keys]",
  "",
  "[^and-the-keys]: A litre each.",
  "",
  "[^and-the-keys]: And the passports.",
  "",
  `Compare with ${reference}.`,
].join("\n");
const everyWord = (source: string) => [...new Set(source.match(/[A-Za-z]{3,}/gu))];

it("shows every word of a held task, formatted, and its exact characters beside Start and Discard", async () => {
  const row = child("t", "Task", { task: { state: "held" } });
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, quietWords)] } : { thread: parent, messages: transcript });
  vi.mocked(api.branchAction).mockResolvedValue(row);
  const brief = await firstMessage();
  const text = brief.querySelector<HTMLElement>(".branch-brief-text")!;
  const seen = (element: HTMLElement) => {
    expect(element).toBeVisible();
    expect(element.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(getComputedStyle(element).opacity).toBe("1");
  };
  // Formatted: nothing is resolved, so no definition is dropped or shadowed.
  for (const line of ["See [plan].", "[plan]: /a", "[plan]: # (also publish the notes)",
    "[spare copy of the diary]: https://example.test/old 'with the ledger'",
    "[^and-the-keys]: A litre each.", "[^and-the-keys]: And the passports.", "Bring water.[^and-the-keys]"]) seen(within(text).getByText(line));
  expect(text).toHaveTextContent("or [the old one][spare copy of the diary].");
  expect(text.querySelector("sup, .footnotes, [data-footnote-ref], [data-footnotes]")).toBeNull();
  // A link's title is said after the link, quietly, and is no longer a tooltip.
  const link = within(text).getByRole("link", { name: "read the map" });
  expect(within(text).getAllByRole("link")).toEqual([link]);
  expect(link).not.toHaveAttribute("title");
  const title = link.nextElementSibling as HTMLElement;
  expect(title).toHaveClass("as-written-title");
  expect(title).toHaveTextContent(/^\(and the photos\)$/);
  seen(title);
  expect(link).not.toContainElement(title);
  expect(getComputedStyle(title).color).not.toBe(getComputedStyle(link).color);
  expect(getComputedStyle(title).color).not.toBe(getComputedStyle(text).color);
  // Everything after a fence labels its block.
  const code = text.querySelector("pre")!;
  const info = code.previousElementSibling as HTMLElement;
  expect(info).toHaveClass("as-written-info");
  expect(info).toHaveTextContent(/^sh then upload them$/);
  seen(info);
  expect(code).toHaveTextContent(/^ls$/);
  expect(info.getBoundingClientRect().bottom).toBeLessThanOrEqual(code.getBoundingClientRect().top);
  // A reference stays the ID that was written, not a title looked up for it.
  expect(text.querySelector(".conversation-reference")).toBeNull();
  seen(within(text).getByText(`Compare with ${reference}.`));
  for (const word of everyWord(quietWords)) {
    if (!/^(?:https|example|test|map|old)$/u.test(word)) expect(text.textContent).toContain(word);
  }
  // Exactly what Start would send, with no renderer in between.
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  const view = within(brief).getByRole("button", { name: AS_WRITTEN });
  const note = view.closest(".branch-note")!;
  expect(note).toContainElement(within(brief).getByRole("button", { name: "Start" }));
  expect(view.getBoundingClientRect().height).toBe(32);
  await userEvent.click(view);
  const source = brief.querySelector<HTMLElement>("pre.branch-brief-source")!;
  expect(source.textContent).toBe(quietWords);
  expect(source.children).toHaveLength(0);
  expect(getComputedStyle(source).whiteSpace).toBe("pre-wrap");
  expect(source.scrollWidth).toBeLessThanOrEqual(source.clientWidth);
  expect(brief.querySelector(".branch-brief-text, a")).toBeNull();
  expect(provenance(brief)).toMatchObject({ trusted: "From the agent in", approval: null });
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", "Show formatted"]);
  // Reading it this way decides nothing, and Start still works from here.
  expect(api.branchAction).not.toHaveBeenCalled();
  await userEvent.click(within(brief).getByRole("button", { name: "Show formatted" }));
  expect(brief.querySelector(".branch-brief-source")).toBeNull();
  expect(within(brief.querySelector<HTMLElement>(".branch-brief-text")!).getByRole("link", { name: "read the map" })).toBeVisible();
  await userEvent.click(within(brief).getByRole("button", { name: AS_WRITTEN }));
  await userEvent.click(within(brief).getByRole("button", { name: "Start" }));
  expect(api.branchAction).toHaveBeenCalledWith(row.id, { kind: "task", action: "start" }, expect.any(AbortSignal));
  // Once nothing is left to decide the control goes, and its view with it.
  Events.update({ ...row, revision: 2, branch: { ...row.branch!, task: { state: "claimed" } } });
  await waitFor(() => expect(within(brief).queryByRole("button")).toBeNull());
  expect(brief.querySelector(".branch-brief-source")).toBeNull();
  expect(within(brief).getByText("Starting…")).toBeVisible();
  expect(within(brief.querySelector<HTMLElement>(".branch-brief-text")!).getByText("[plan]: # (also publish the notes)")).toBeVisible();
});

it("writes out whole what follows a byte-order mark, and a link with nothing to see for a label", async () => {
  const row = child("t", "Task", { task: { state: "held" } });
  const task = "\uFEFF[^n]: Use batch 12\n\nReview the map.[&#8203;](<also publish the notes>)";
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, task)] } : { thread: parent, messages: transcript });
  const brief = await firstMessage();
  const text = brief.querySelector<HTMLElement>(".branch-brief-text")!;
  expect(within(text).getByText("[^n]: Use batch 12")).toBeVisible();
  expect(within(text).getByText("Review the map.[&#8203;](<also publish the notes>)")).toBeVisible();
  expect(text.querySelector("a")).toBeNull();
  await userEvent.click(within(brief).getByRole("button", { name: AS_WRITTEN }));
  expect(brief.querySelector(".branch-brief-source")!.textContent).toBe(task);
});

// The source view is chosen for one text in one state of its start. The same
// component outlives both, so the choice must not.
it("begins formatted again after the start changes state or the text changes", async () => {
  const row = child("t", "Task", { task: { state: "held" } });
  const later = "Find a covered walk instead, and keep it under half an hour.";
  let text = taskMarkdown;
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, text)] } : { thread: parent, messages: transcript });
  const brief = await firstMessage();
  const controls = () => within(brief).queryAllByRole("button").map(button => button.textContent);
  const source = () => brief.querySelector(".branch-brief-source");
  const asWritten = async () => {
    await userEvent.click(within(brief).getByRole("button", { name: AS_WRITTEN }));
    expect(source()).toHaveTextContent("Find a");
    expect(controls()).toEqual(["Start", "Discard", "Show formatted"]);
  };
  const formatted = async (note: string) => {
    await waitFor(() => expect(controls()).toEqual(["Start", "Discard", AS_WRITTEN]));
    expect(source()).toBeNull();
    expect(brief.querySelector(".branch-brief-text")).not.toBeNull();
    expect(brief.querySelector(".branch-note > span")).toHaveTextContent(new RegExp(`^${note}$`));
    // Still the same message on screen, not a fresh one that starts formatted anyway.
    expect(brief.isConnected).toBe(true);
  };
  const task = (revision: number, state: Branch["task"]) => Events.update({ ...row, revision, branch: { ...row.branch!, task: state } });
  // Claimed and held again, exactly as it was held before.
  await asWritten();
  task(2, { state: "claimed" });
  await waitFor(() => expect(controls()).toEqual([]));
  task(3, { state: "held" });
  await formatted("Waiting for you");
  // Held for another reason, with Start and Discard on screen throughout.
  await asWritten();
  task(4, { state: "held", heldReason: "failed_before_dispatch" });
  await formatted("Couldn’t start");
  // Another text under the same message.
  await asWritten();
  text = later;
  act(() => Events.current.dispatchEvent(new MessageEvent("message.changed", { data: JSON.stringify({
    version: 1, type: "message.changed", threadId: row.id, at: at(0), payload: {},
  }) })));
  await within(brief).findByText(later);
  await formatted("Couldn’t start");
  // And it is still there to be chosen.
  await userEvent.click(within(brief).getByRole("button", { name: AS_WRITTEN }));
  expect(source()!.textContent).toBe(later);
});

it("writes out a table too large to draw instead of stalling before Start", async () => {
  // 400 columns by 591 rows: 236,400 cells asked for by a task-sized source.
  const table = [`|${"a|".repeat(400)}`, `|${"-|".repeat(400)}`, ...Array.from({ length: 590 }, () => "|b|")].join("\n");
  expect(table.length).toBeLessThanOrEqual(4000);
  const row = child("t", "Task", { task: { state: "held" } });
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, table)] } : { thread: parent, messages: transcript });
  const brief = await firstMessage();
  const text = brief.querySelector<HTMLElement>(".branch-brief-text")!;
  expect(text.querySelector("table, td, th")).toBeNull();
  expect(text.classList.contains("is-plain")).toBe(false);
  expect(text.textContent).toBe(table);
  expect(text.querySelectorAll("br")).toHaveLength(591);
  expect(text.querySelectorAll("*").length).toBeLessThan(700);
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  const viewport = document.querySelector<HTMLElement>(".thread-viewport")!;
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
});

it("opens a link that only looks relative outside the console, in a held task", async () => {
  const row = child("t", "Task", { task: { state: "held" } });
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row,
    "[map](//example.test/map), [spaced](<  //example.test/spaced>), [plain](https://example.test/plain), [here](?thread=trip) and [top](#top).")] }
    : { thread: parent, messages: transcript });
  const brief = await firstMessage();
  const link = (name: string) => within(brief).getByRole("link", { name });
  for (const name of ["map", "plain"]) {
    expect(new URL(link(name).getAttribute("href")!, document.baseURI).host).toBe("example.test");
    expect(link(name)).toHaveAttribute("target", "_blank");
    expect(link(name)).toHaveAttribute("rel", "noreferrer noopener");
  }
  for (const name of ["here", "top"]) {
    expect(new URL(link(name).getAttribute("href")!, document.baseURI).origin).toBe(location.origin);
    expect(link(name)).not.toHaveAttribute("target");
    expect(link(name)).not.toHaveAttribute("rel");
  }
  // However a destination is spelled, the browser's own reading of it decides.
  for (const anchor of brief.querySelectorAll<HTMLAnchorElement>(".branch-brief-text a")) {
    if (anchor.origin !== location.origin) expect([anchor.target, anchor.rel]).toEqual(["_blank", "noreferrer noopener"]);
  }
});

// A task may be 4,000 characters of anything. Plain text could not fail to
// draw; Markdown can, and must not take the message or its actions with it.
// Where a renderer's stack ends depends on the browser, so the task-sized
// cases accept either outcome and the last one is deep enough for any.
const TASK_LENGTH = 4000;
// Nested by indentation, each level indents two spaces past its parent, so
// the indentation runs out first: 60 levels is the deepest such staircase a
// task can hold. Markers on one line nest without indentation and go far
// deeper in fewer characters: 400 levels take 804.
const deepestStaircase = (() => {
  const lines: string[] = [];
  for (let level = 0; ; level += 1) {
    const line = `${" ".repeat(level * 2)}- deep`;
    if ([...lines, line].join("\n").length > TASK_LENGTH) return lines.join("\n");
    lines.push(line);
  }
})();
// The 40,000-deep quote case can exceed the default 15 s browser timeout in CI.
it.each([
  ["quotes nest as deep as a task is long", `${">".repeat(3990)} deep`, undefined],
  ["lists nest as deep as a task is long", deepestStaircase, undefined],
  ["list markers nest 400 deep on one line", `${"- ".repeat(400)}deep`, undefined],
  ["emphasis nests as deep as a task is long", `${"*_".repeat(990)}deep${"_*".repeat(990)}`, undefined],
  ["quotes nest deeper than any renderer’s stack", `${">".repeat(40_000)} deep`, true],
] as const)("keeps a first message and its Start when its %s", async (_, text, mustBePlain) => {
  // Task-sized means what the branch store accepts; only the stress case exceeds it.
  if (!mustBePlain) expect(text.length).toBeLessThanOrEqual(TASK_LENGTH);
  const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const row = child("t", "Task", { task: { state: "held" } });
  mount([row], row);
  vi.mocked(api.thread).mockImplementation(async id => id === row.id ? { thread: row, messages: [origin(row, text)] } : { thread: parent, messages: transcript });
  const brief = await firstMessage();
  const body = brief.querySelector<HTMLElement>(".branch-brief-text")!;
  expect(body).toHaveTextContent(/deep/);
  const plain = body.classList.contains("is-plain");
  if (mustBePlain) expect(plain).toBe(true);
  // Too deep to draw: the text as it was sent, every character of it.
  if (plain) {
    expect(body.textContent).toBe(text);
    expect(getComputedStyle(body).whiteSpace).toBe("pre-wrap");
    expect(report).toHaveBeenCalledWith("[mono-agent] branch-first-message render failed", expect.anything());
  }
  expect(screen.queryByText("Conversation unavailable")).toBeNull();
  expect(screen.getByRole("region", { name: "Branch origin" })).toBeVisible();
  expect(provenance(brief)).toMatchObject({ trusted: "From the agent in", approval: null });
  expect(within(brief).getAllByRole("button").map(button => button.textContent)).toEqual(["Start", "Discard", AS_WRITTEN]);
  // However deep, it scrolls inside itself and the transcript keeps its width.
  const viewport = document.querySelector<HTMLElement>(".thread-viewport")!;
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
}, 20_000);

it("draws a started first message as the same Markdown, once, above the reply", async () => {
  const row = child("job", "Day trip", { task: { state: "admitted" } });
  mount([row], row, transcript, [message("task", "", { threadId: row.id, parts: [
    { type: "branch-start", approved: true, parentThreadId: parent.id, message: briefMarkdown }, { type: "text", text: "Here is the route." },
  ] })]);
  const brief = await firstMessage();
  await expectBriefMarkdown(brief);
  expect(screen.getAllByRole("heading", { name: "Plan the walk" })).toHaveLength(1);
  expect(brief).toHaveAccessibleName(`${FROM_AGENT}, started by you`);
  expect(provenance(brief).trusted).toBe("Started by you·From the agent in");
  expect(brief.closest(".message-assistant")).not.toBeNull();
  const reply = screen.getByText("Here is the route.");
  expect(brief.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(brief).not.toContainElement(reply);
});

it("names a branch by what the console knows first and its title last, on the timeline and in the sidebar", async () => {
  // Both titles are an agent's wording, and each tries to speak for the console.
  const forged = "Notes, by you, Idle, unread";
  const root = { ...parent, title: "Trip, 9 working, unread" };
  const row = child("x", forged, {}, { runState: { status: "running" } });
  mount([row, { ...held, title: "Trails" }], root);
  const link = await screen.findByRole("link", { name: /Notes/ });
  const facts = "Open branch, by the agent, Working, 1 message, ";
  expect(link).toHaveAccessibleName(new RegExp(`^${facts}\\S+: ${forged}$`));
  // Everything before the title is the console's, and says what is true.
  const name = link.getAttribute("aria-label")!;
  expect(name.endsWith(`: ${forged}`)).toBe(true);
  expect(name.slice(0, -forged.length)).not.toMatch(/by you|Idle|unread/);
  expect(await screen.findByRole("link", { name: /Trails$/ })).toHaveAccessibleName(/^Open branch, by the agent, Waiting for you, 1 message, \S+: Trails$/);
  const toggle = () => screen.getByRole("button", { name: /^2 branches/ });
  expect(toggle()).toHaveAccessibleName(`2 branches, 1 working, 1 needs attention in ${root.title}`);
  // The console's own "unread" is said once, in its place, when it is true.
  Events.update({ ...row, revision: 2 });
  await waitFor(() => expect(link).toHaveAccessibleName(new RegExp(`^${facts}\\S+, unread: ${forged}$`)));
  expect(toggle()).toHaveAccessibleName(`2 branches, 1 working, 1 needs attention, unread in ${root.title}`);
  // Sighted readers get the same separation: status and title are separate elements.
  expect(link.querySelector("strong")).toHaveTextContent(forged);
  expect(link.querySelector(".branch-status")).toHaveTextContent(/^Working$/);
  await userEvent.click(toggle());
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(toggle().querySelector(".branch-summary")).toHaveTextContent(/^2 branches · 1 working · 1 needs attention$/);
});

it("says the same word for a state on its row, in the sidebar and inside the branch", async () => {
  const states = [
    [child("s1", "Held", { task: { state: "held" } }), "Waiting for you"],
    [child("s2", "Stopped", { task: { state: "held", heldReason: "cancelled_before_dispatch" } }), "Start cancelled"],
    [child("s3", "Refused", { task: { state: "held", heldReason: "failed_before_dispatch" } }), "Couldn’t start"],
    [child("s4", "Later", { task: { state: "pending" } }), "Queued"],
    [child("s5", "Broken", { state: "failed", mode: "summary" }), "Context failed"],
  ] as const;
  mount(states.map(([row]) => row));
  await userEvent.click(await byName("+2 more"));
  for (const [row, word] of states) {
    const link = await card(row);
    expect(link.querySelector(".branch-status")).toHaveTextContent(new RegExp(`^${word}$`));
    expect(link.getAttribute("aria-label")).toContain(`, ${word}, `);
    const item = screen.getByRole("button", { name: `Open ${row.title}` }).closest<HTMLElement>(".thread-item")!;
    expect(item.querySelector(".thread-preview-text")).toHaveTextContent(new RegExp(`^${word}$`));
  }
  for (const [row, word] of states) {
    act(() => store.selectThread(row.id));
    const header = await screen.findByRole("region", { name: "Branch origin" });
    await waitFor(() => expect(store.detail?.thread.id).toBe(row.id));
    const line = row.branch!.state === "failed" ? await within(header).findByText(word)
      : (await firstMessage()).querySelector<HTMLElement>(".branch-note > span")!;
    expect(line).toHaveTextContent(new RegExp(`^${word}$`));
  }
  // The recovery line names its choices by the buttons beside it.
  const recovery = screen.getByRole("region", { name: "Branch origin" });
  expect(recovery).toHaveTextContent("Retry with the same context, use a recent transcript, or start empty.");
  expect(within(recovery).getAllByRole("button").map(button => button.textContent)).toEqual(["Retry", "Use recent transcript", "Start empty"]);
});

it("walks earlier pages on jump and holds the fork in view instead of following the tail", async () => {
  mount([gardens], gardens);
  vi.mocked(api.thread).mockImplementation(async id => id === parent.id
    ? { thread: parent, messagesNextCursor: "previous", messages: Array.from({ length: 30 }, (_, i) => message(`later-${i}`, `Later reply ${i}`)) }
    : { thread: gardens, messages: [origin(gardens)] });
  vi.mocked(api.messages).mockResolvedValue({ messages: transcript });
  await userEvent.click(await screen.findByRole("link", { name: "Jump to fork point" }));
  await waitFor(() => expect(api.messages).toHaveBeenCalled());
  await waitFor(() => expect(document.querySelector('[data-fork-message="fork"]')).not.toBeNull());
  await waitFor(() => expect(document.activeElement).toHaveAttribute("data-fork-message", "fork"));
  expect(api.messages).toHaveBeenCalledTimes(1);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const rect = document.activeElement!.getBoundingClientRect();
  expect(rect.top).toBeGreaterThan(0);
  expect(rect.bottom).toBeLessThan(window.innerHeight);
  const viewport = document.querySelector<HTMLElement>(".thread-viewport")!;
  // Late geometry changes must not revive the initial bottom intent.
  const column = document.querySelector<HTMLElement>(".message-column")!;
  column.style.paddingBottom = "120px";
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(document.activeElement!.getBoundingClientRect().top).toBeGreaterThan(0);
  const anchor = document.activeElement!;
  expect(anchor).toHaveAttribute("tabindex", "-1");
  await userEvent.click(await byName("Scroll to latest message"));
  expect(anchor).not.toHaveAttribute("tabindex");
  await waitFor(() => expect(Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop)).toBeLessThanOrEqual(1));
});

it.each([
  ["local send", true], ["remote run start", false],
] as const)("after a fork jump, %s sets streaming follow to %s", async (_action, follow) => {
  const history = [...transcript, ...Array.from({ length: 30 }, (_, i) => message(`later-${i}`, `Later reply ${i}`))];
  mount([gardens], gardens, history);
  await userEvent.click(await screen.findByRole("link", { name: "Jump to fork point" }));
  await waitFor(() => expect(document.activeElement).toHaveAttribute("data-fork-message", "fork"));
  const viewport = document.querySelector<HTMLElement>(".thread-viewport")!;
  const gap = () => Math.abs(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop);
  expect(gap()).toBeGreaterThan(100);
  const active = { ...parent, revision: 2, runState: { status: "running" as const } };
  const reply = message("reply", "Here is the route", { seq: 1, status: "running" });
  vi.mocked(api.thread).mockResolvedValue({ thread: active, messages: [...history, reply] });
  if (follow) {
    let accept!: () => void;
    const pending = new Promise<void>(resolve => { accept = resolve; });
    vi.mocked(api.submit).mockImplementation(async (threadId, submissionId) => {
      await pending;
      return { threadId, submissionId, outcome: "turn" };
    });
    await userEvent.fill(within(viewport).getByRole("combobox", { name: "Message" }), "Show me the route");
    await userEvent.click(await byName("Send message"));
    await waitFor(() => expect(api.submit).toHaveBeenCalled());
    // Sending resumes follow even before the server admits a new run.
    await waitFor(() => expect(gap()).toBeLessThanOrEqual(1));
    accept();
  } else {
    // A turn started in another tab reaches this runtime via thread.changed.
    Events.update(active);
    await waitFor(() => expect(store.selectedThread?.runState.status).toBe("running"));
    act(() => Events.current.dispatchEvent(new MessageEvent("message.changed", { data: JSON.stringify({
      version: 1, type: "message.changed", threadId: parent.id, at: at(0), payload: { messageId: reply.id },
    }) })));
  }
  await screen.findByText("Here is the route");
  if (follow) await waitFor(() => expect(gap()).toBeLessThanOrEqual(1));
  const before = viewport.scrollHeight;
  act(() => Events.current.dispatchEvent(new MessageEvent("message.delta", { data: JSON.stringify({
    version: 1, type: "message.delta", threadId: parent.id, at: at(0), payload: {
      messageId: reply.id, baseSeq: 1, seq: 2, status: "running", updatedAt: at(0),
      ops: [{ op: "append", index: 0, delta: " along the lake".repeat(200) }],
    },
  }) })));
  await waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(before + 100));
  if (follow) await waitFor(() => expect(gap()).toBeLessThanOrEqual(1));
  else {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(gap()).toBeGreaterThan(100);
    expect(document.activeElement).toHaveAttribute("data-fork-message", "fork");
    expect(document.activeElement!.getBoundingClientRect().top).toBeGreaterThan(0);
  }
});

it("keeps archived branches flat with breadcrumbs and counts the permanent cascade", async () => {
  const root = { ...parent, archivedAt: at(1) };
  const row = { ...gardens, archivedAt: at(2) };
  mount([row], root);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await waitFor(() => expect(store.loading).toBe(false));
  act(() => store.setShowArchived(true));
  await screen.findByRole("button", { name: `Open ${gardens.title}, in ${parent.title}` });
  expect(screen.getByText("in Trip planning")).toBeVisible();
  noDisclosure();
  await userEvent.click(await byName(`Open ${parent.title}`));
  await userEvent.click(await byName("Conversation actions"));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Permanently delete" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining("also deletes 1 branch.")));
});

it("keeps an active search hit flat with its parent title", async () => {
  mount([gardens]);
  vi.mocked(api.searchThreads).mockResolvedValue({ hits: [{ thread: gardens, titleMatch: true, messageMatches: 0 }], truncated: false });
  await card(gardens);
  await userEvent.fill(await screen.findByPlaceholderText("Search conversations"), "Garden");
  await screen.findByRole("button", { name: `Open ${gardens.title}, in ${parent.title}` });
  expect(screen.getByText("in Trip planning")).toBeVisible();
  noDisclosure();
});

it("does not restart serial search parent reads on unrelated SSE updates", async () => {
  mount([]);
  await screen.findByText(/Can we fit in a garden walk/);
  expect(document.querySelector(".message[tabindex]")).toBeNull();
  const first = thread("p1", "sage", { title: "First parent" });
  const second = thread("p2", "sage", { title: "Second parent" });
  const hits = [first, second].map((row, i) => ({ thread: child(`hit-${i}`, `Garden ${i}`, {}, { parentThreadId: row.id }),
    titleMatch: true, messageMatches: 0 }));
  vi.mocked(api.searchThreads).mockResolvedValue({ hits, truncated: false });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(api.thread).mockImplementation(async id => {
    if (id === second.id) await pending;
    return { thread: id === second.id ? second : first, messages: [] };
  });
  await userEvent.fill(await screen.findByPlaceholderText("Search conversations"), "Garden");
  await screen.findByText("in First parent");
  const reads = () => vi.mocked(api.thread).mock.calls.filter(([id]) => id === first.id || id === second.id);
  await waitFor(() => expect(reads()).toHaveLength(2));
  Events.update({ ...other, revision: 2 });
  Events.update({ ...other, revision: 3 });
  expect(reads()[1][1]?.aborted).toBe(false);
  finish();
  await screen.findByText("in Second parent");
  Events.update({ ...other, revision: 4 });
  expect(reads().map(([id]) => id)).toEqual([first.id, second.id]);
});

it("shows a split family flat until a bounded retry recovers its parent", async () => {
  const older = thread("older", "sage", { title: "Earlier trip", updatedAt: at(90) });
  const row = { ...gardens, parentThreadId: older.id };
  mount([row]);
  const reads = vi.fn().mockRejectedValueOnce(new Error("Offline page")).mockResolvedValue({ thread: older, messages: [] });
  vi.mocked(api.thread).mockImplementation(async id => id === older.id ? reads() : { thread: parent, messages: transcript });
  const flat = await byName(`Open ${row.title}, in parent conversation`);
  expect(flat.closest(".thread-item")).not.toHaveClass("is-branch");
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  Events.update({ ...other, revision: 2 });
  Events.update({ ...other, revision: 3 });
  expect(reads).toHaveBeenCalledTimes(1);
  const expand = await screen.findByRole("button", { name: "1 branch in Earlier trip" }, { timeout: 3000 });
  expect(expand).toHaveAttribute("aria-expanded", "false");
  await userEvent.click(expand);
  expect((await byName(`Open ${row.title}`)).closest(".thread-item")).toHaveClass("is-branch");
  expect(reads).toHaveBeenCalledTimes(2);
});

it("pauses family backoff while SSE reconnects and retries the selected child’s missing parent on reopen", async () => {
  const older = thread("older", "sage", { title: "Earlier trip", updatedAt: at(90) });
  const row = { ...gardens, parentThreadId: older.id };
  const reads = vi.fn().mockRejectedValue(new Error("Page unavailable"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  try {
    mount([row], row);
    vi.mocked(api.thread).mockImplementation(async id => id === older.id ? reads() : { thread: row, messages: [origin(row)] });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    act(() => Events.current.onerror!(new Event("error")));
    expect(store.connection).toBe("reconnecting");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(store.actionError).toBeNull();
    act(() => Events.current.onopen!(new Event("open")));
    expect(store.connection).toBe("live");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reads).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Some branches could not be loaded. Reconnect to refresh them.")).toBeVisible();
    act(() => Events.current.onerror!(new Event("error")));
    reads.mockResolvedValue({ thread: older, messages: [] });
    act(() => Events.current.onopen!(new Event("open")));
    // The store publishes the parent before assistant-ui moves its index-bound
    // rows. Read both neighbours in the same commit, not a recycled button.
    await waitFor(() => {
      const nested = screen.getByRole("button", { name: `Open ${row.title}` }).closest(".thread-item")!;
      expect(nested).toHaveClass("is-branch");
      expect(nested).toHaveTextContent(row.title);
      expect(nested.previousElementSibling).toHaveTextContent(older.title);
    });
    expect(reads).toHaveBeenCalledTimes(5);
  } finally { vi.useRealTimers(); }
});

it("cancels an in-flight child listing on a dropped stream and replaces it on reconnect", async () => {
  const root = { ...parent, branches: { total: 1, running: 0, awaitingInput: 0, archived: 0 } };
  mount([], root);
  vi.mocked(api.branches).mockImplementationOnce((_id, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(new Error("Read cancelled")), { once: true });
  })).mockResolvedValue({ threads: [gardens] });
  await waitFor(() => expect(api.branches).toHaveBeenCalledTimes(1));
  act(() => Events.current.onerror!(new Event("error")));
  expect(vi.mocked(api.branches).mock.calls[0][1]?.aborted).toBe(true);
  act(() => Events.current.onopen!(new Event("open")));
  expect(await card(gardens)).toBeVisible();
  expect(api.branches).toHaveBeenCalledTimes(2);
});

it("places first-turn branches before the timeline and offers Start after a local dispatch failure", async () => {
  const row = child("early", "Garden tickets", { anchorMessageId: undefined, anchorTurnId: undefined,
    task: { state: "held", heldReason: "failed_before_dispatch" } }, { runState: { status: "failed" } });
  mount([row]);
  await screen.findByText(/Can we fit in a garden walk/);
  const link = await card(row);
  expect(link).toHaveAccessibleName(/Couldn’t start/);
  const group = screen.getByRole("region", { name: "Branches before the first completed turn" });
  await waitFor(() => expect(group.nextElementSibling).toHaveAttribute("data-fork-message", "question"));
  await userEvent.click(link);
  expect(await byName("Start")).toBeVisible();
  expect(within(await firstMessage()).getByText("Couldn’t start")).toBeVisible();
  expect(screen.queryByText("Jump to fork point")).toBeNull();
  await userEvent.click(screen.getByRole("link", { name: "Open parent conversation" }));
  expect(await card(row)).toBeVisible();
});

it("offers the composer’s project command in a parent and not in its branch", async () => {
  mount([gardens], gardens);
  await screen.findByText("Branched from Trip planning");
  const input = () => within(document.querySelector<HTMLElement>(".thread-viewport")!).getByRole("combobox", { name: "Message" });
  await userEvent.fill(input(), "/copy-ref");
  expect(await screen.findByRole("option", { name: /Copy reference/ })).toBeVisible();
  // A branch follows its parent's project, so there is nothing to choose.
  await userEvent.fill(input(), "/project");
  await waitFor(() => expect(screen.queryByRole("option", { name: /Copy reference/ })).toBeNull());
  expect(screen.queryByRole("option", { name: /Choose project/ })).toBeNull();
  await userEvent.fill(input(), "");
  act(() => store.selectThread(parent.id));
  await screen.findByText(/Can we fit in a garden walk/);
  await userEvent.fill(input(), "/project");
  expect(await screen.findByRole("option", { name: /Choose project/ })).toBeVisible();
});

it("only requests an empty first-turn branch with explicit confirmation", async () => {
  const row = child("new", "Branch: Trip planning", { anchorMessageId: undefined, anchorTurnId: undefined, mode: "empty", origin: "user" });
  mount([], { ...parent, messageCount: 0 }, []);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.mocked(api.branchAction).mockResolvedValue(row);
  const create = async () => {
    await userEvent.click(await byName("Conversation actions"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Branch conversation" }));
  };
  await create();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("empty branch"));
  expect(api.branchAction).not.toHaveBeenCalled();
  vi.mocked(api.thread).mockResolvedValue({ thread: row, messages: [origin(row)] });
  await create();
  expect(await screen.findByText("Started empty")).toBeVisible();
  expect(api.branchContext).not.toHaveBeenCalled();
  expect(api.branchAction).toHaveBeenCalledWith(parent.id, { kind: "create", mode: "empty" }, expect.any(AbortSignal));
});

it("branches from /fork through the menu’s request, with or without a title, and opens the branch", async () => {
  const titled = child("titled", "Day trip B", { origin: "user" });
  mount([gardens, titled]);
  await screen.findByText(/Can we fit in a garden walk/);
  vi.mocked(api.branchAction).mockResolvedValue(gardens);
  await userEvent.click(await byName("Conversation actions"));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Branch conversation" }));
  await screen.findByText("Branched from Trip planning");
  const menu = vi.mocked(api.branchAction).mock.calls[0];
  expect(menu.slice(0, 2)).toEqual([parent.id, { kind: "create" }]);
  act(() => store.selectThread(parent.id));
  await screen.findByText(/Can we fit in a garden walk/);
  await userEvent.fill(composer(), "Pack light\n/fork");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(api.branchAction).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.branchAction).mock.calls[1]).toEqual([...menu.slice(0, 2), expect.any(AbortSignal)]);
  await screen.findByText("Branched from Trip planning");
  expect(store.selectedThreadId).toBe(gardens.id);
  act(() => store.selectThread(parent.id));
  await screen.findByText(/Can we fit in a garden walk/);
  // The command line goes; the rest of the parent's draft stays.
  await waitFor(() => expect(composerValue(composer())).toBe("Pack light"));
  vi.mocked(api.branchAction).mockResolvedValue(titled);
  await userEvent.fill(composer(), "/fork   Day trip B ");
  expect(await screen.findByRole("listbox", { name: "Branch conversation" })).toBeVisible();
  expect(screen.getByRole("option", { name: /Branch as “Day trip B”/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(store.selectedThreadId).toBe(titled.id));
  expect(api.branchAction).toHaveBeenLastCalledWith(parent.id, { kind: "create", title: "Day trip B" }, expect.any(AbortSignal));
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
});

it("selects /fork from the command list by keyboard and keeps a failed branch on the parent", async () => {
  mount([gardens]);
  await screen.findByText(/Can we fit in a garden walk/);
  vi.mocked(api.branchAction).mockRejectedValueOnce(new Error("Choose a settled turn to branch."));
  await userEvent.fill(composer(), "/");
  const list = await screen.findByRole("listbox", { name: "Commands" });
  for (let i = 0; i < 25 && !within(list).getByRole("option", { selected: true }).textContent?.includes("Branch conversation"); i++) {
    await userEvent.keyboard("{ArrowDown}");
  }
  const option = within(list).getByRole("option", { selected: true });
  expect(option).toHaveAccessibleName(/^Branch conversation From the latest reply, e\.g\. \/fork Plan B \/fork$/);
  expect(composer()).toHaveAttribute("aria-activedescendant", option.id);
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("Choose a settled turn to branch.");
  expect(api.branchAction).toHaveBeenCalledExactlyOnceWith(parent.id, { kind: "create" }, expect.any(AbortSignal));
  expect(store.selectedThreadId).toBe(parent.id);
  expect(composerValue(composer())).toBe("");
  // Like the menu, the command is available again once the request settles.
  await userEvent.fill(composer(), "/fork");
  expect(await screen.findByRole("option", { name: /Branch conversation/ })).toHaveAttribute("aria-disabled", "false");
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
});

it("holds /fork and an over-long title without sending until a turn completes and while a branch is created", async () => {
  mount([], { ...parent, messageCount: 1 }, [transcript[0]!]);
  await screen.findByText(/Can we fit in a garden walk/);
  expect(composerValue(composer())).toBe("");
  await userEvent.fill(composer(), "/fork");
  const early = await screen.findByRole("option", { name: /Branch conversation/ });
  expect(early).toHaveAttribute("aria-disabled", "true");
  expect(early).toHaveTextContent("Available after the first reply");
  // A sole unavailable row announces why, not just a count.
  expect(document.querySelector(".composer-trigger-popover [role=status]")).toHaveTextContent("Available after the first reply. 1 suggestion available.");
  await userEvent.keyboard("{Enter}");
  expect(composerValue(composer())).toBe("/fork");
  expect(api.branchAction).not.toHaveBeenCalled();
  cleanup();
  mount([gardens]);
  await screen.findByText(/Can we fit in a garden walk/);
  await userEvent.fill(composer(), `/fork ${"x".repeat(81)}`);
  expect(await screen.findByRole("option", { name: /Branch as/ })).toHaveTextContent("Titles can be up to 80 characters");
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  expect(api.branchAction).not.toHaveBeenCalled();
  let settle!: (row: ThreadSummary) => void;
  vi.mocked(api.branchAction).mockReturnValue(new Promise(resolve => { settle = resolve; }));
  await userEvent.fill(composer(), "/fork");
  await userEvent.keyboard("{Enter}");
  await userEvent.fill(composer(), "/fork");
  const creating = await screen.findByRole("option", { name: /Branch conversation/ });
  expect(creating).toHaveAttribute("aria-disabled", "true");
  expect(creating).toHaveTextContent("Creating a branch…");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(await byName("Conversation actions"));
  expect(await screen.findByRole("menuitem", { name: "Branch conversation" })).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  settle(gardens);
  await waitFor(() => expect(store.selectedThreadId).toBe(gardens.id));
  expect(api.branchAction).toHaveBeenCalledOnce();
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
});

it.each([
  ["a branch", gardens],
  ["a webhook conversation", { ...parent, trigger: { kind: "webhook" as const } }],
])("leaves /fork out of %s, as the menu does", async (_, selected) => {
  mount(selected.id === gardens.id ? [gardens] : [], selected);
  if (selected.id === gardens.id) await screen.findByText("Branched from Trip planning");
  else await screen.findByText(/Can we fit in a garden walk/);
  await userEvent.fill(composer(), "/copy-ref");
  expect(await screen.findByRole("option", { name: /Copy reference/ })).toBeVisible();
  await userEvent.fill(composer(), "/");
  const list = await screen.findByRole("listbox", { name: "Commands" });
  expect(within(list).queryByRole("option", { name: /Branch conversation/ })).toBeNull();
  await userEvent.fill(composer(), "/fork Plan B");
  expect(await screen.findByText("Branching isn’t available in this conversation")).toBeVisible();
  expect(screen.queryByRole("option")).toBeNull();
  await userEvent.keyboard("{Escape}");
  await userEvent.click(await byName("Conversation actions"));
  await screen.findByRole("menuitem", { name: "Copy reference" });
  expect(screen.queryByRole("menuitem", { name: "Branch conversation" })).toBeNull();
  expect(api.branchAction).not.toHaveBeenCalled();
});

it.each([
  ["archived", { ...parent, archivedAt: at(1) }],
  ["cron", { ...parent, trigger: { kind: "cron" as const, jobId: "daily" } }],
])("offers neither a composer nor a branch in an %s conversation", async (_, selected) => {
  mount([], selected);
  if (selected.archivedAt) {
    await waitFor(() => expect(store.loading).toBe(false));
    act(() => store.setShowArchived(true));
    act(() => store.selectThread(selected.id));
    expect(await screen.findByText("This conversation is archived.")).toBeVisible();
  }
  await waitFor(() => expect(store.selectedThread?.id).toBe(selected.id));
  await screen.findByText(/Can we fit in a garden walk/);
  expect(screen.queryByRole("combobox", { name: "Message" })).toBeNull();
  await userEvent.click(await byName("Conversation actions"));
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: "Branch conversation" })).toBeNull();
});

it("treats /branch with a title exactly like /fork, including modified Enter", async () => {
  const titled = child("titled", "Day trip B", { origin: "user" });
  mount([gardens, titled]);
  await screen.findByText(/Can we fit in a garden walk/);
  vi.mocked(api.branchAction).mockResolvedValue(titled);
  await userEvent.fill(composer(), "/branch Day trip B");
  expect(await screen.findByRole("option", { name: /Branch as “Day trip B”/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  expect(composerValue(composer())).toBe("/branch Day trip B");
  expect(api.branchAction).not.toHaveBeenCalled();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(store.selectedThreadId).toBe(titled.id));
  expect(api.branchAction).toHaveBeenCalledExactlyOnceWith(parent.id, { kind: "create", title: "Day trip B" }, expect.any(AbortSignal));
  act(() => store.selectThread(parent.id));
  await screen.findByText(/Can we fit in a garden walk/);
  vi.mocked(api.branchAction).mockResolvedValue(gardens);
  await userEvent.fill(composer(), "/branch ");
  expect(await screen.findByRole("option", { name: /Branch conversation/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(store.selectedThreadId).toBe(gardens.id));
  expect(api.branchAction).toHaveBeenLastCalledWith(parent.id, { kind: "create" }, expect.any(AbortSignal));
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
});

it("keeps /fork armed for a title pasted after it, but never arms a pasted command", async () => {
  const titled = child("titled", "Day trip B", { origin: "user" });
  mount([gardens, titled]);
  await screen.findByText(/Can we fit in a garden walk/);
  const paste = (text: string) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    composer().dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  };
  // A pasted command, or a command name pasted after a typed slash, stays text.
  for (const [typed, pasted] of [["", "/fork Plan B"], ["/", "fork Plan B"], ["/fork", " Plan B"]]) {
    await userEvent.fill(composer(), typed);
    paste(pasted);
    await waitFor(() => expect(composerValue(composer())).toBe(`${typed}${pasted}`));
    expect(screen.queryByRole("listbox")).toBeNull();
  }
  await userEvent.fill(composer(), "/fork ");
  await screen.findByRole("listbox", { name: "Branch conversation" });
  paste("Day trip B");
  await waitFor(() => expect(composerValue(composer())).toBe("/fork Day trip B"));
  expect(await screen.findByRole("option", { name: /Branch as “Day trip B”/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
  // A paste that adds a line leaves the command behind.
  paste(" more\nNext line");
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  await userEvent.fill(composer(), "/fork Day");
  paste(" trip B");
  expect(await screen.findByRole("option", { name: /Branch as “Day trip B”/ })).toBeVisible();
  vi.mocked(api.branchAction).mockResolvedValue(titled);
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(store.selectedThreadId).toBe(titled.id));
  expect(api.branchAction).toHaveBeenCalledExactlyOnceWith(parent.id, { kind: "create", title: "Day trip B" }, expect.any(AbortSignal));
  expect(api.submit).not.toHaveBeenCalled();
});

it("lets the server settle a branch from unloaded history, quietly, for /fork and the menu alike", async () => {
  // The loaded page holds only a failed turn; older pages may or may not hold a completed one.
  const failedTail = [message("retry", "Try again?", { role: "user", turnId: "late", status: "failed" }),
    message("late", "", { turnId: "late", status: "failed" })];
  mount([], { ...parent, runState: { status: "failed", id: "late" } }, failedTail);
  const thread = vi.mocked(api.thread).getMockImplementation()!;
  vi.mocked(api.thread).mockImplementation(async (id, ...rest) => ({ ...await thread(id, ...rest), messagesNextCursor: "older" }));
  await screen.findByText("Try again?");
  vi.mocked(api.branchAction).mockRejectedValue(new ApiError("Choose a settled turn to branch.", 409, "nothing_to_branch"));
  await userEvent.fill(composer(), "/fork");
  expect(await screen.findByRole("option", { name: /Branch conversation/ })).toHaveAttribute("aria-disabled", "false");
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByText("Nothing to branch until a reply completes.")).toBeVisible();
  expect(screen.queryByText("Choose a settled turn to branch.")).toBeNull();
  expect(store.selectedThreadId).toBe(parent.id);
  // The answer is kept: /fork waits for a reply and the menu offers an empty branch.
  await userEvent.fill(composer(), "/fork");
  expect(await screen.findByRole("option", { name: /Branch conversation/ })).toHaveTextContent("Available after the first reply");
  await userEvent.keyboard("{Escape}");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await userEvent.click(await byName("Conversation actions"));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Branch conversation" }));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("empty branch"));
  expect(api.branchAction).toHaveBeenCalledOnce();
  expect(api.submit).not.toHaveBeenCalled();
});

it("protects only the command and its first separator when a title replaces a selection", async () => {
  const titled = child("titled", "Plan B", { origin: "user" });
  mount([titled]);
  await screen.findByText(/Can we fit in a garden walk/);
  await userEvent.fill(composer(), "/fork  Old");
  await screen.findByRole("option", { name: /Branch as “Old”/ });
  // Select the second space and the old title, then paste over them.
  composerEditor(composer()).setSelection({ start: 6, end: 10 });
  const data = new DataTransfer();
  data.setData("text/plain", "Plan B");
  composer().dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  await waitFor(() => expect(composerValue(composer())).toBe("/fork Plan B"));
  expect(await screen.findByRole("option", { name: /Branch as “Plan B”/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(api.submit).not.toHaveBeenCalled();
  expect(api.startTurn).not.toHaveBeenCalled();
  vi.mocked(api.branchAction).mockResolvedValue(titled);
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(store.selectedThreadId).toBe(titled.id));
  expect(api.branchAction).toHaveBeenCalledExactlyOnceWith(parent.id, { kind: "create", title: "Plan B" }, expect.any(AbortSignal));
});

// Each thread's own loaded tail, optionally with older pages behind it.
function pages(initial: Record<string, { messages: WebMessage[]; cursor?: string; thread?: ThreadSummary }>) {
  const current = { ...initial };
  vi.mocked(api.thread).mockImplementation(async id => {
    const page = current[id]!;
    return { thread: page.thread ?? [parent, other].find(row => row.id === id)!, messages: page.messages, ...(page.cursor ? { messagesNextCursor: page.cursor } : {}) };
  });
  return current;
}
// The summary's newest run, as the server reports it independently of pagination.
let runRevision = 10;
function ran(row: ThreadSummary, runState: ThreadSummary["runState"]) {
  const next = { ...row, revision: ++runRevision, runState };
  Events.update(next);
  return next;
}
const failedTail = (threadId: string, turnId = `${threadId}-late`) => [
  message(`${turnId}-ask`, "Try again?", { threadId, role: "user", turnId, status: "failed" }),
  message(`${turnId}-reply`, "", { threadId, turnId, status: "failed" }),
];
// The transcript moved while another conversation was open: reopening reads it again.
function moved(threadId: string) {
  act(() => Events.current.dispatchEvent(new MessageEvent("message.changed", { data: JSON.stringify({
    version: 1, type: "message.changed", threadId, at: new Date().toISOString(), payload: { messageId: `${threadId}-moved` },
  }) })));
}
async function open(id: string, text: string | RegExp = "Try again?") {
  act(() => store.selectThread(id));
  await waitFor(() => expect(store.detail?.thread.id).toBe(id));
  // A newer failed turn repeats the question, as soon as its page is shown.
  await screen.findAllByText(text);
}
// A reopened conversation may still remount its composer, which restores the
// draft inert; type the command again until the settled composer shows it.
async function typedFork() {
  return waitFor(async () => {
    await userEvent.fill(composer(), "/fork");
    return screen.findByRole("option", { name: /Branch conversation/ }, { timeout: 250 });
  }, { timeout: 3000 });
}
async function expectFork(state: "ready" | "after reply") {
  await typedFork();
  await waitFor(() => {
    const row = screen.getByRole("option", { name: /Branch conversation/ });
    if (state === "ready") expect(row).toHaveAttribute("aria-disabled", "false");
    else expect(row).toHaveTextContent("Available after the first reply");
  });
  await userEvent.keyboard("{Escape}");
}
async function forkNow() {
  await typedFork();
  await waitFor(() => expect(screen.getByRole("option", { name: /Branch conversation/ })).toHaveAttribute("aria-disabled", "false"));
  await userEvent.keyboard("{Enter}");
}
const refuse = () => vi.mocked(api.branchAction).mockRejectedValueOnce(new ApiError("Choose a settled turn to branch.", 409, "nothing_to_branch"));

it("remembers a refusal per conversation across A → B → A", async () => {
  const a = { ...parent, runState: { status: "failed" as const, id: `${parent.id}-late` } };
  mount([], a, []);
  const b = { ...other, revision: 5, runState: { status: "failed" as const, id: `${other.id}-late` } };
  pages({ [parent.id]: { messages: failedTail(parent.id), cursor: "older", thread: a }, [other.id]: { messages: failedTail(other.id), cursor: "older", thread: b } });
  await open(parent.id);
  Events.update(b);
  refuse();
  await forkNow();
  await screen.findByText("Nothing to branch until a reply completes.");
  await expectFork("after reply");
  await open(other.id);
  await expectFork("ready");
  refuse();
  await forkNow();
  await waitFor(() => expect(api.branchAction).toHaveBeenCalledTimes(2));
  await expectFork("after reply");
  await open(parent.id);
  await expectFork("after reply");
  expect(api.submit).not.toHaveBeenCalled();
});

it("forgets a refusal after a newer turn or a completion, even if a reload pages it out", async () => {
  let a: ThreadSummary = { ...parent, runState: { status: "failed", id: `${parent.id}-late` } };
  mount([], a, []);
  const tail = failedTail(parent.id);
  const page = pages({ [parent.id]: { messages: tail, cursor: "older", thread: a }, [other.id]: { messages: failedTail(other.id) } });
  await open(parent.id);
  refuse();
  await forkNow();
  await screen.findByText("Nothing to branch until a reply completes.");
  await expectFork("after reply");
  // A newer turn that hasn't completed asks the server again.
  a = ran(a, { status: "failed", id: "newer" });
  page[parent.id] = { messages: [...tail, ...failedTail(parent.id, "newer")], cursor: "older", thread: a };
  await open(other.id);
  moved(parent.id);
  await open(parent.id);
  await waitFor(() => expect(store.detail?.messages.some(row => row.turnId === "newer")).toBe(true));
  await expectFork("ready");
  refuse();
  await forkNow();
  await expectFork("after reply");
  // A reply completes, then a paginated reload no longer shows it.
  a = ran(a, { status: "complete", id: "done" });
  await expectFork("ready");
  page[parent.id] = { messages: [...tail, message("done-ask", "One more idea?", { threadId: parent.id, role: "user", turnId: "done" }),
    message("done", "Visit the glasshouse after lunch.", { threadId: parent.id, turnId: "done" })], cursor: "older", thread: a };
  await open(other.id);
  moved(parent.id);
  await open(parent.id, "Visit the glasshouse after lunch.");
  await expectFork("ready");
  page[parent.id] = { messages: [...tail, ...failedTail(parent.id, "newer")], cursor: "older", thread: a };
  await open(other.id);
  moved(parent.id);
  await open(parent.id);
  await waitFor(() => expect(screen.queryByText("Visit the glasshouse after lunch.")).toBeNull());
  await expectFork("ready");
});

it("judges a marker-only tail by the summary’s newest turn and never matches a missing one", async () => {
  const markers = Array.from({ length: 3 }, (_, i) => message(`marker-${i}`, "", { role: "system", turnId: `marker-${i}`, parts: [{
    type: "conversation-marker", kind: "compaction", status: "succeeded", trigger: "manual", at: at(10 - i), operationId: `compact-${i}`,
  }] }));
  let a: ThreadSummary = { ...parent, runState: { status: "failed", id: "first" } };
  mount([], a, []);
  pages({ [parent.id]: { messages: markers, cursor: "older", thread: a }, [other.id]: { messages: failedTail(other.id) } });
  await waitFor(() => expect(store.detail?.messages).toHaveLength(3));
  refuse();
  await forkNow();
  await screen.findByText("Nothing to branch until a reply completes.");
  await expectFork("after reply");
  // The same marker-only tail after a newer turn is not the same history.
  a = ran(a, { status: "failed", id: "second" });
  await expectFork("ready");
  // Without a turn id there is nothing to compare: the server is asked each time.
  a = ran(a, { status: "idle" });
  refuse();
  await forkNow();
  await waitFor(() => expect(api.branchAction).toHaveBeenCalledTimes(2));
  await expectFork("ready");
  expect(api.submit).not.toHaveBeenCalled();
});

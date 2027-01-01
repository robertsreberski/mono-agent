import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, server, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_MODE_STORAGE_KEY, resetDataModeSession } from "../data-mode";
import { fileSize as pdfSizeLabel } from "../file-labels";
import { FileRow } from "./FileRow";
import { figureSize, rememberFigureSize, resetFigureSizes } from "../figure-sizes";
import { convertWebMessage } from "../runtime";
import { agent, bootstrap, thread } from "../test/fixtures";
import { openPdf, type PdfPage } from "../pdf-reader";
import { brokenPagePdf, damagedPdf, landscapePdf, line, lockedPdf, pdfFile, receiptPdf, reportPdf, rotatedPdf, scanPdf } from "../test/pdf-fixtures";
import scanUrl from "../test/pdf/scan.j2k?url";
import type { MessagePart, WebAttachment, WebMessage } from "../types";
import { clearReplyImageBlobs } from "./reply-image-cache";
import { ReplyAccessProvider } from "./reply-access";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>;
    parkPointer(): Promise<void>;
    checkPdfServer(bootstrap: object, detail: object, pdfs: readonly {
      readonly uploadId: string;
      readonly name: string;
      readonly title: string;
      readonly bytes: readonly number[];
    }[]): Promise<{
      readonly csp: string | undefined;
      readonly controlled: boolean;
      readonly drawnOnline: boolean;
      readonly firstPdfFiles: readonly string[];
      readonly firstPdfScriptGzipBytes: number;
      readonly precached: readonly string[];
      readonly drawnOffline: boolean;
      readonly violations: readonly string[];
      readonly fallbackCards: number;
      readonly fallbackAlerts: number;
      readonly served: Readonly<Record<string, number>>;
      readonly darkest: Readonly<Record<string, number>>;
    }>;
  }
}

/**
 * Screenshot evidence is opt-in: `VITE_PDF_SHOTS=<absolute dir>`.
 * CI runs the same assertions without writing anything.
 */
const shots = import.meta.env.VITE_PDF_SHOTS as string | undefined;
const webkit = server.browser === "webkit";

vi.mock("../console-store", () => ({
  useConsoleStore: () => ({
    connection: "live",
    effectiveModel: "provider:primary",
    loadCronRunActivity: vi.fn(),
    selectedAgent: null,
    selectedThread: null,
    transcriptMovedAt: () => 0,
  }),
  useUploadLimits: () => ({ maxFileBytes: 20, maxFilesPerTurn: 10, maxTurnBytes: 100, accept: ["image/png"] }),
}));

type Attachment = Extract<MessagePart, { readonly type: "attachment" }>;

const SIGNED = "s".repeat(43);
const later = () => String(Math.floor(Date.now() / 1000) + 600);
const idFor = (index: number) => `5c0f1d2e-3a4b-4c5d-8e6f-70819a2b${String(index).padStart(4, "0")}`;

/** What the synthetic console answers, by path: bytes and the integrity id they declare. */
const files = new Map<string, { readonly bytes: Uint8Array; readonly integrityId: string }>();
/** Paths that answer as an agent that is stopped would. */
const unreachable = new Set<string>();
const requests: string[] = [];
const realFetch = window.fetch.bind(window);

const signedPath = (id: string) => `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content`;
const storedPath = (id: string) => `/api/v1/uploads/stored-${id}/content`;

function pdfPart(id: string, bytes: Uint8Array, name = "report.pdf", { stored = false, signed = true } = {}): Attachment {
  const integrityId = `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`;
  if (signed) files.set(signedPath(id), { bytes, integrityId });
  if (stored) files.set(storedPath(id), { bytes, integrityId });
  return {
    type: "attachment",
    id,
    artifactId: `artifact-${id}`,
    name,
    mediaType: "application/pdf",
    sizeBytes: bytes.byteLength,
    integrityId,
    contentUrl: `${signedPath(id)}?expires=${later()}&token=${SIGNED}`,
    ...(stored ? { storedUrl: storedPath(id) } : {}),
  };
}

const question = (attachments: readonly WebAttachment[] = []): WebMessage => ({
  id: "question", threadId: "thread", role: "user", status: "complete", attachments,
  createdAt: "2026-12-31T09:59:50.000Z", updatedAt: "2026-12-31T09:59:50.000Z",
  parts: [{ type: "text", text: attachments.length === 0 ? "How did search do this quarter?" : "Here is last quarter's report." }],
});

const reply = (text: string, parts: readonly MessagePart[]): WebMessage => ({
  id: "reply", threadId: "thread", role: "assistant", status: "complete", attachments: [],
  createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:09.000Z", finishedAt: "2026-12-31T10:00:09.000Z",
  parts: [{ type: "text", text }, ...parts],
});

let messages: readonly WebMessage[] = [];
const refreshAttachment = vi.fn(async (partId: string): Promise<Attachment> => {
  const found = messages.flatMap((message) => message.parts)
    .find((part) => part.type === "attachment" && part.id === partId) as Attachment | undefined;
  if (found === undefined) throw new Error("unknown part");
  return found;
});

function Harness() {
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages,
    convertMessage: (value) => convertWebMessage(value),
    onNew: async () => undefined,
  });
  return (
    <div className="message-column" data-testid="column" style={{ background: "var(--panel)", color: "var(--text)" }}>
      <ReplyAccessProvider refreshAttachment={refreshAttachment}>
        <AssistantRuntimeProvider runtime={runtime}>
          <ThreadPrimitive.Root>
            <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
          </ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
      </ReplyAccessProvider>
    </div>
  );
}

function show(...shown: WebMessage[]) {
  messages = shown;
  document.body.style.margin = "0";
  document.body.style.background = "var(--panel)";
  return render(<Harness />);
}

const column = () => document.querySelector<HTMLElement>("[data-testid='column']")!;

async function firstPage(title: string): Promise<HTMLImageElement> {
  const image = await screen.findByRole("img", { name: `Page 1 of ${title}` }, { timeout: 20_000 }) as HTMLImageElement;
  await image.decode();
  return image;
}

const pageElements = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>(".pdf-page")];
const drawn = (pageElement: HTMLElement) => (pageElement.querySelector("canvas")?.width ?? 0) > 0;

async function openReader(name: string | RegExp): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole("button", { name }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(pageElements(dialog).length).toBeGreaterThan(0), { timeout: 20_000 });
  await waitFor(() => expect(drawn(pageElements(dialog)[0]!)).toBe(true), { timeout: 20_000 });
  return dialog;
}

const body = (dialog: HTMLElement) => dialog.querySelector<HTMLElement>(".pdf-reader-body")!;

beforeEach(() => {
  refreshAttachment.mockClear();
  files.clear();
  unreachable.clear();
  requests.length = 0;
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
    if (!url.pathname.startsWith("/api/v1/")) return await realFetch(input, init);
    requests.push(url.pathname);
    const file = files.get(url.pathname);
    if (file === undefined || unreachable.has(url.pathname)) {
      return new Response(JSON.stringify({ error: { code: "reply_attachment_unavailable", message: "The attachment source is offline or incompatible." } }), {
        status: 503, headers: { "content-type": "application/json" },
      });
    }
    return new Response(file.bytes.slice(), {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(file.bytes.byteLength),
        "x-mono-agent-integrity-id": file.integrityId,
      },
    });
  });
});

afterEach(async () => {
  cleanup();
  clearReplyImageBlobs();
  vi.restoreAllMocks();
  localStorage.clear();
  resetDataModeSession();
  resetFigureSizes();
  await commands.emulateColorScheme(null);
});

describe("a PDF in a reply", () => {
  it("shows page 1, the title, the page count and size, Open and Download", async () => {
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1000);
    const bytes = reportPdf();
    const part = pdfPart(idFor(0), bytes);
    show(question(), reply(`Here is the report for the quarter:\n\n![Quarterly report](reply-part:${part.id})\n\nThe main finding is on the first page.`, [part]));
    const image = await firstPage("Quarterly report");
    const card = image.closest<HTMLElement>(".file-row")!;
    expect(card.querySelector(".file-title")).toHaveTextContent("Quarterly report");
    // The file name is not a line of its own: it is told on hover and in Download's name.
    expect(card.querySelector(".file-title")).toHaveAttribute("title", "report.pdf");
    expect(card).not.toHaveTextContent("report.pdf");
    await waitFor(() => expect(within(card).getByText(`PDF · 12 pages · ${pdfSizeLabel(bytes.byteLength)}`)).toBeVisible());
    expect(within(card).getByRole("button", { name: "Open Quarterly report" })).toBeVisible();
    expect(within(card).getByRole("button", { name: "Download report.pdf" })).toBeVisible();
    // Page 1 in its own proportions: A4 portrait.
    const box = image.getBoundingClientRect();
    expect(box.height / box.width).toBeCloseTo(842 / 595, 1);
    expect(figureSize(part.integrityId)).toEqual({ width: 595, height: 842, pages: 12 });
    // One read of the bytes, through the agent: there is no durable copy.
    expect(requests).toEqual([signedPath(part.id)]);
    if (shots) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-card-desktop-light.png`, element: column() });
    }
  });

  it.each([["phone", 390, "dark"]] as const)("lays the card out on a %s, %ipx wide, in %s", async (_label, width, scheme) => {
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, 844);
    await commands.emulateColorScheme(scheme);
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`Here is the report for the quarter:\n\n![Quarterly report](reply-part:${part.id})\n\nThe main finding is on the first page.`, [part]));
    const image = await firstPage("Quarterly report");
    expect(column().scrollWidth).toBeLessThanOrEqual(column().clientWidth);
    const card = image.closest<HTMLElement>(".file-row")!;
    expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    // A thumb's target where the pointer is a thumb.
    const least = matchMedia("(hover: none), (pointer: coarse)").matches ? 44 : 40;
    for (const button of within(card).getAllByRole("button")) {
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(least);
      expect(button.getBoundingClientRect().width).toBeGreaterThanOrEqual(least);
    }
    if (shots) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-card-phone-dark.png`, element: column() });
    }
  });

  it("keeps a PDF in a sentence a chip that opens the reader, not a download", async () => {
    const part = pdfPart(idFor(0), reportPdf());
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click");
    show(question(), reply(`The details are in ![the quarterly report](reply-part:${part.id}) on page 3.`, [part]));
    const chip = await screen.findByRole("button", { name: /^the quarterly report\s*, open PDF$/u });
    expect(chip.closest("p")).not.toBeNull();
    // Nothing is fetched for a chip until it is opened.
    expect(requests).toEqual([]);
    const dialog = await openReader(/^the quarterly report\s*, open PDF$/u);
    expect(within(dialog).getByText("1 / 12")).toBeVisible();
    expect(click).not.toHaveBeenCalled();
  });

  it("shows an agent's PDF gathered below the answer as a card", async () => {
    const part = pdfPart(idFor(0), reportPdf(), "summary.pdf");
    show(question(), reply("I wrote up the quarter.", [part]));
    await firstPage("summary.pdf");
    const card = document.querySelector<HTMLElement>(".file-row")!;
    // No title of its own: the file name is the title.
    expect(card.querySelector(".file-title")).toHaveTextContent("summary.pdf");
    expect(card.querySelector(".file-title")).not.toHaveAttribute("title");
  });

  it("opens from the console's durable copy while the agent is stopped", async () => {
    const part = pdfPart(idFor(0), reportPdf(), "report.pdf", { stored: true, signed: false });
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [{ ...part, contentUrl: undefined }]));
    await firstPage("Quarterly report");
    const dialog = await openReader("Open Quarterly report");
    expect(within(dialog).getByText("1 / 12")).toBeVisible();
    expect(requests.every((path) => path === storedPath(part.id))).toBe(true);
    expect(refreshAttachment).not.toHaveBeenCalled();
  });

  it("reads through the agent when the durable copy cannot be read", async () => {
    const part = pdfPart(idFor(0), reportPdf(), "report.pdf", { stored: true });
    unreachable.add(storedPath(part.id));
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    await firstPage("Quarterly report");
    expect(requests).toEqual([storedPath(part.id), signedPath(part.id)]);
  });

  it("waits for a tap in Lean mode, names the size, and counts Open as that tap", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1000);
    const bytes = reportPdf();
    const first = pdfPart(idFor(0), bytes);
    const second = pdfPart(idFor(1), reportPdf(3), "appendix.pdf");
    show(question(), reply(`![Quarterly report](reply-part:${first.id})\n\n![Appendix](reply-part:${second.id})`, [first, second]));
    const tap = await screen.findByRole("button", { name: `Show page 1 of Quarterly report, ${pdfSizeLabel(bytes.byteLength)}` });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests).toEqual([]);
    if (shots) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-card-lean-desktop-light.png`, element: column() });
    }
    tap.click();
    await firstPage("Quarterly report");
    expect(requests).toEqual([signedPath(first.id)]);
    // Open on the second card is its tap: the reader and its card both load.
    const dialog = await openReader("Open Appendix");
    expect(within(dialog).getByText("1 / 3")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await firstPage("Appendix");
    expect(requests.filter((path) => path === signedPath(first.id))).toHaveLength(1);
    // The reader and page 1 shared one read.
    expect(requests.filter((path) => path === signedPath(second.id))).toHaveLength(1);
  });

  it("remembers the page count and proportions, so a second visit holds the right place", async () => {
    const bytes = landscapePdf();
    const part = pdfPart(idFor(0), bytes, "plan.pdf");
    show(question(), reply(`![Plan](reply-part:${part.id})`, [part]));
    await firstPage("Plan");
    cleanup();
    clearReplyImageBlobs();
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    requests.length = 0;
    show(question(), reply(`![Plan](reply-part:${part.id})`, [part]));
    const tap = await screen.findByRole("button", { name: `Show page 1 of Plan, ${pdfSizeLabel(bytes.byteLength)}` });
    expect(screen.getByText(`PDF · 3 pages · ${pdfSizeLabel(bytes.byteLength)}`)).toBeVisible();
    const box = tap.getBoundingClientRect();
    expect(box.height / box.width).toBeCloseTo(842 / 595, 1);
    expect(requests).toEqual([]);
  });

  it("starts afresh when another PDF takes the same place: in Lean nothing is fetched", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const first = pdfPart(idFor(0), reportPdf());
    const second = pdfPart(idFor(1), reportPdf(3), "appendix.pdf");
    // Gathered below the answer, where the text does not change with the file.
    const view = show(question(), reply("The files:", [first]));
    (await screen.findByRole("button", { name: /^Show page 1 of report\.pdf/u })).click();
    await firstPage("report.pdf");
    expect(requests).toEqual([signedPath(first.id)]);
    messages = [question(), reply("The files:", [second])];
    view.rerender(<Harness />);
    await screen.findByRole("button", { name: /^Show page 1 of appendix\.pdf/u });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests).toEqual([signedPath(first.id)]);
  });

  it.each([
    ["locked", lockedPdf],
    ["damaged", damagedPdf],
  ] as const)("shows a %s PDF as the plain file row, without an error box", async (label, make) => {
    if (shots && label === "locked") await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1000);
    const part = pdfPart(idFor(0), make(), `${label}.pdf`);
    show(question(), reply(`Here it is:\n\n![Contract](reply-part:${part.id})`, [part]));
    const card = await screen.findByRole("region", { name: `File attachment: ${label}.pdf` }, { timeout: 20_000 });
    expect(within(card).getByRole("button", { name: `Download ${label}.pdf` })).toBeVisible();
    // A blank sheet and Download alone: no page, no Open, no page count.
    expect(card.querySelector(".file-sheet.is-blank")).not.toBeNull();
    expect(within(card).getAllByRole("button")).toHaveLength(1);
    expect(card.querySelector(".file-meta")).toHaveTextContent(/^PDF · \d+ (B|KB)$/u);
    expect(screen.queryByRole("alert")).toBeNull();
    if (shots && label === "locked") {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-fallback-desktop-light.png`, element: column() });
    }
  });

  it("says so in one line and offers Download when the reader fails after opening", async () => {
    const part = pdfPart(idFor(0), lockedPdf(), "contract.pdf");
    show(question(), reply(`The terms are in ![the contract](reply-part:${part.id}).`, [part]));
    (await screen.findByRole("button", { name: /^the contract\s*, open PDF$/u })).click();
    const dialog = await screen.findByRole("dialog");
    const alert = await within(dialog).findByRole("alert", undefined, { timeout: 20_000 });
    expect(alert).toHaveTextContent("Couldn’t open this PDF.");
    expect(within(alert).getByRole("button", { name: "Download contract.pdf" })).toBeVisible();
  });
});

const middle = (box: DOMRect) => box.top + box.height / 2;

/** The row's own lines and marks: every text line at least a line high, the copy and the marks centred on page 1, nothing over anything else. */
function expectRowLaidOut(row: HTMLElement) {
  for (const selector of [".file-title", ".file-meta"]) {
    const line = row.querySelector<HTMLElement>(selector)!;
    const lineHeight = parseFloat(getComputedStyle(line).lineHeight);
    expect(line.getBoundingClientRect().height, selector).toBeGreaterThanOrEqual(lineHeight - 0.5);
  }
  const sheet = row.querySelector(".file-sheet")!.getBoundingClientRect();
  const copy = row.querySelector(".file-copy")!.getBoundingClientRect();
  const actions = row.querySelector(".file-actions")!.getBoundingClientRect();
  expect(Math.abs(middle(copy) - middle(sheet))).toBeLessThanOrEqual(1);
  expect(Math.abs(middle(actions) - middle(sheet))).toBeLessThanOrEqual(1);
  expect(copy.left).toBeGreaterThan(sheet.right);
  expect(actions.left).toBeGreaterThanOrEqual(copy.right - 0.5);
  expect(actions.right).toBeLessThanOrEqual(row.getBoundingClientRect().right + 0.5);
}

describe("the row's layout", () => {
  const upload = (bytes: Uint8Array): WebAttachment => {
    files.set("/api/v1/uploads/upload-1/content", { bytes, integrityId: "" });
    return {
      id: "upload-1", name: "q3-report.pdf", contentType: "application/pdf", sizeBytes: bytes.byteLength,
      kind: "document", status: "committed", uploaded: true, createdAt: "2026-12-31T09:59:40.000Z",
      contentUrl: "/api/v1/uploads/upload-1/content",
    };
  };
  const placements = ["in an answer", "below an answer", "sent", "in Lean"] as const;
  it.each([1440, 390].flatMap((width) => placements.map((placement) => [placement, width] as const)))(
    "keeps every line whole and the marks beside it %s at %ipx", async (placement, width) => {
      await page.viewport(width, 900);
      if (placement === "in Lean") {
        localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
        resetDataModeSession();
      }
      const bytes = reportPdf();
      const part = pdfPart(idFor(0), bytes);
      if (placement === "sent") show(question([upload(bytes)]), reply("Thanks.", []));
      else if (placement === "below an answer") show(question(), reply("I wrote it up.", [part]));
      else show(question(), reply(`Here it is:\n\n![Quarterly report](reply-part:${part.id})`, [part]));
      if (placement === "in Lean") await screen.findByRole("button", { name: /^Show page 1 of Quarterly report/u });
      else await firstPage(placement === "sent" ? "q3-report.pdf" : placement === "below an answer" ? "report.pdf" : "Quarterly report");
      expectRowLaidOut(document.querySelector<HTMLElement>(".file-row")!);
    },
  );

  it("keeps its height when page 1 arrives", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    const tap = await screen.findByRole("button", { name: /^Show page 1 of Quarterly report/u });
    const row = tap.closest<HTMLElement>(".file-row")!;
    const waiting = row.getBoundingClientRect().height;
    tap.click();
    await firstPage("Quarterly report");
    expect(row.getBoundingClientRect().height).toBe(waiting);
  });

  it("keeps room for the page count of a PDF not seen before, when a narrow row wraps it", async () => {
    await page.viewport(320, 900);
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const part = pdfPart(idFor(0), reportPdf());
    const title = "Quarterly search performance report for the whole example team, with appendices";
    show(question(), reply(`![${title}](reply-part:${part.id})`, [part]));
    const tap = await screen.findByRole("button", { name: /^Show page 1 of Quarterly/u });
    const row = tap.closest<HTMLElement>(".file-row")!;
    // As narrow as in a quote or a nested list.
    row.style.width = "275px";
    const waiting = row.getBoundingClientRect().height;
    tap.click();
    await firstPage(title);
    expect(row.querySelector(".file-meta")).toHaveTextContent(/12 pages/u);
    expect(row.querySelector(".file-meta")!.getBoundingClientRect().height).toBeGreaterThan(20);
    expect(row.getBoundingClientRect().height).toBe(waiting);
  });

  it("keeps a wide page a thumb tall to press", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const part = pdfPart(idFor(0), reportPdf());
    rememberFigureSize(part.integrityId, { width: 842, height: 595, pages: 12 });
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    const tap = await screen.findByRole("button", { name: /^Show page 1 of Quarterly report/u });
    const box = tap.getBoundingClientRect();
    expect(box.height).toBeLessThan(40);
    for (const edge of [-21, 21]) {
      expect(document.elementFromPoint(box.left + box.width / 2, middle(box) + edge)).toBe(tap);
    }
  });

  it("gives a file among pictures a line of its own", async () => {
    await page.viewport(320, 900);
    render(
      <div className="image-row" style={{ width: 300 }}>
        <span className="image-tile" style={{ width: 290 }} />
        <FileRow label="File attachment: cover.png" title="cover.png" name="cover.png" meta={["Image", "2 KB"]} />
        <span className="image-tile" style={{ width: 290 }} />
      </div>,
    );
    const [before, row, after] = Array.from(document.querySelector(".image-row")!.children, (child) => child.getBoundingClientRect());
    expect(row!.width).toBe(300);
    expect(row!.left).toBeGreaterThanOrEqual(before!.right);
    expect(after!.left).toBeGreaterThanOrEqual(row!.right);
  });

  it("wraps a long title at 320px, and a download leaves nothing under the row", async () => {
    await page.viewport(320, 900);
    const part = pdfPart(idFor(0), reportPdf(), "quarterly-search-performance-report-for-the-northwind-example-team.pdf");
    const title = "Quarterly search performance report for the whole example team, with appendices";
    show(question(), reply(`![${title}](reply-part:${part.id})`, [part]));
    await firstPage(title);
    const card = document.querySelector<HTMLElement>(".file-row")!;
    const heading = card.querySelector<HTMLElement>(".file-title")!;
    expect(heading.getBoundingClientRect().height).toBeGreaterThan(parseFloat(getComputedStyle(heading).lineHeight) * 1.5);
    const atRest = card.getBoundingClientRect().height;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await userEvent.click(within(card).getByRole("button", { name: /^Download /u }));
    // Told to a screen reader and shown as a tick in the mark, not as a line that pushes the row.
    const status = within(card).getByRole("status");
    await waitFor(() => expect(status).toHaveTextContent(/Download started/u));
    expect(status).toHaveClass("sr-only");
    expect(card.querySelector(".file-action.is-done")).not.toBeNull();
    expect(card.getBoundingClientRect().height).toBe(atRest);
    expectRowLaidOut(card);
    expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(320);
    expect(column().scrollWidth).toBeLessThanOrEqual(column().clientWidth);
  });
});

describe("a very long page", () => {
  it("keeps the card's page short and undistorted, and the reader draws it", async () => {
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1000);
    const part = pdfPart(idFor(0), receiptPdf(), "receipt.pdf");
    show(question(), reply(`Your receipt:\n\n![Receipt](reply-part:${part.id})`, [part]));
    const image = await firstPage("Receipt");
    const card = image.closest<HTMLElement>(".file-row")!;
    expect(card.getBoundingClientRect().height).toBeLessThanOrEqual(270);
    expect(getComputedStyle(image).objectFit).toBe("cover");
    expect(getComputedStyle(image).objectPosition).toMatch(/^50% 0(%|px)$/u);
    expectRowLaidOut(card);
    if (shots) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-card-receipt-desktop-light.png`, element: column() });
    }
    const dialog = await openReader("Open Receipt");
    const canvas = pageElements(dialog)[0]!.querySelector("canvas")!;
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeLessThanOrEqual(16384);
    // The shop's name at the top is really there, not only a canvas of that size.
    await waitFor(() => {
      const top = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, Math.min(canvas.height, canvas.width)).data;
      expect(top.some((value, index) => index % 4 === 0 && value < 128 && top[index + 3] === 255)).toBe(true);
    }, { timeout: 20_000 });
  });
});

describe("a PDF a person sent", () => {
  it("shows the card once the message is sent, and downloads the console's own copy", async () => {
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1000);
    const bytes = reportPdf();
    const upload: WebAttachment = {
      id: "upload-1", name: "q3-report.pdf", contentType: "application/pdf", sizeBytes: bytes.byteLength,
      kind: "document", status: "committed", uploaded: true, createdAt: "2026-12-31T09:59:40.000Z",
      contentUrl: "/api/v1/uploads/upload-1/content",
    };
    files.set("/api/v1/uploads/upload-1/content", { bytes, integrityId: "" });
    show(question([upload]), reply("Thanks, I have read it.", []));
    const image = await firstPage("q3-report.pdf");
    const card = image.closest<HTMLElement>(".file-row")!;
    expect(within(card).getByText(`PDF · 12 pages · ${pdfSizeLabel(bytes.byteLength)}`)).toBeVisible();
    const download = within(card).getByRole("link", { name: "Download q3-report.pdf" });
    expect(download).toHaveAttribute("href", "/api/v1/uploads/upload-1/content");
    expect(download).toHaveAttribute("download", "q3-report.pdf");
    if (shots) {
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/pdf-upload-desktop-light.png`, element: column() });
    }
    const dialog = await openReader("Open q3-report.pdf");
    expect(within(dialog).getByText("1 / 12")).toBeVisible();
  });
});

describe("the reader", () => {
  it("draws every page fitted to the width, follows the position and zooms", async () => {
    if (shots) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1280, 860);
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    await firstPage("Quarterly report");
    const dialog = await openReader("Open Quarterly report");
    const pages = pageElements(dialog);
    expect(pages).toHaveLength(12);
    const scroller = body(dialog);
    const fit = scroller.clientWidth - 32;
    expect(pages[0]!.getBoundingClientRect().width).toBeCloseTo(fit, -1);
    if (shots) await page.screenshot({ path: `${shots}/pdf-reader-desktop-light.png` });

    scroller.scrollTop = pages[2]!.offsetTop + 10;
    await waitFor(() => expect(within(dialog).getByText("3 / 12")).toBeVisible());
    await waitFor(() => expect(drawn(pages[2]!)).toBe(true), { timeout: 20_000 });

    within(dialog).getByRole("button", { name: "Zoom in" }).click();
    await waitFor(() => expect(pages[0]!.getBoundingClientRect().width).toBeCloseTo(Math.floor(fit * 1.25), -1));
    // The same page is still the one being read.
    expect(within(dialog).getByText("3 / 12")).toBeVisible();
    within(dialog).getByRole("button", { name: "Zoom out" }).click();
    within(dialog).getByRole("button", { name: "Zoom out" }).click();
    await waitFor(() => expect(pages[0]!.getBoundingClientRect().width).toBeCloseTo(Math.floor(fit * 0.75), -1));
  });

  it("lays out a landscape page in its own shape", async () => {
    const part = pdfPart(idFor(0), landscapePdf(), "plan.pdf");
    show(question(), reply(`![Plan](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Plan");
    const [portrait, landscape] = pageElements(dialog);
    await waitFor(() => {
      const wide = landscape!.getBoundingClientRect();
      expect(wide.width / wide.height).toBeCloseTo(842 / 595, 1);
    });
    const tall = portrait!.getBoundingClientRect();
    expect(tall.height / tall.width).toBeCloseTo(842 / 595, 1);
  });

  it("draws the readable pages of a PDF whose page 3 cannot be read", async () => {
    await page.viewport(1280, 860);
    const part = pdfPart(idFor(0), brokenPagePdf(), "minutes.pdf");
    show(question(), reply(`![Minutes](reply-part:${part.id})`, [part]));
    await firstPage("Minutes");
    const dialog = await openReader("Open Minutes");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    const pages = pageElements(dialog);
    expect(pages).toHaveLength(4);
    await waitFor(() => expect(drawn(pages[1]!)).toBe(true), { timeout: 20_000 });
    const scroller = body(dialog);
    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(drawn(pages[3]!)).toBe(true), { timeout: 20_000 });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    // The page that cannot be drawn says so; the others say nothing.
    await waitFor(() => expect(within(pages[2]!).getByRole("note")).toHaveTextContent("Couldn’t draw this page."), { timeout: 20_000 });
    expect(dialog.querySelectorAll(".pdf-page-failed")).toHaveLength(1);
    // The row stays a PDF's, with its page.
    expect(document.querySelector(".file-row > .file-sheet.is-page")).not.toBeNull();
  });

  it("turns a rotated page's text with its drawing", async () => {
    await page.viewport(1280, 860);
    const part = pdfPart(idFor(0), rotatedPdf(), "turned.pdf");
    show(question(), reply(`![Turned](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Turned");
    const first = pageElements(dialog)[0]!;
    // Turned a quarter, the A4 page lies on its side.
    expect(first.getBoundingClientRect().width / first.getBoundingClientRect().height).toBeCloseTo(842 / 595, 1);
    const span = await waitFor(() => {
      const found = [...first.querySelectorAll<HTMLElement>(".textLayer span")].find((candidate) => candidate.textContent?.startsWith("Findings for page 1"));
      expect(found).toBeDefined();
      return found!;
    }, { timeout: 20_000 });
    const canvas = first.querySelector("canvas")!;
    const pageBox = first.getBoundingClientRect();
    const box = span.getBoundingClientRect();
    // The line near the page's top now runs down its right edge, as drawn.
    expect(box.height).toBeGreaterThan(box.width * 4);
    expect(box.left).toBeGreaterThan(pageBox.left + pageBox.width * 0.8);
    expect(box.bottom).toBeLessThanOrEqual(pageBox.bottom + 1);
    const scale = canvas.width / pageBox.width;
    const pixels = canvas.getContext("2d")!.getImageData(
      Math.floor((box.left - pageBox.left) * scale), Math.floor((box.top - pageBox.top) * scale),
      Math.max(1, Math.floor(box.width * scale)), Math.max(1, Math.floor(box.height * scale)),
    ).data;
    let dark = 0;
    for (let index = 0; index < pixels.length; index += 4) if (pixels[index]! < 128) dark += 1;
    // The drawn text lies under the selectable text.
    expect(dark).toBeGreaterThan(20);
    if (shots) {
      await commands.prepareCapabilityScreenshots(true);
      await page.viewport(1280, 860);
      await page.screenshot({ path: `${shots}/pdf-reader-rotated-desktop-light.png` });
    }
  });

  it("keeps the anchor at the page at the top of the view when zooming", async () => {
    await page.viewport(1280, 860);
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Quarterly report");
    const pages = pageElements(dialog);
    const scroller = body(dialog);
    scroller.scrollTop = pages[1]!.offsetTop - 100;
    // Page 2 is the one being read: it starts in the upper third.
    await waitFor(() => expect(within(dialog).getByText("2 / 12")).toBeVisible());
    const before = pages[1]!.offsetTop - scroller.scrollTop;
    const width = pages[0]!.offsetWidth;
    await userEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
    await waitFor(() => expect(pages[0]!.offsetWidth).toBeGreaterThan(width * 1.2));
    await waitFor(() => {
      // Page 1's lower part stays at the top, grown with the zoom; the 12px gap does not grow.
      expect(pages[1]!.offsetTop - scroller.scrollTop).toBeCloseTo((before - 12) * 1.25 + 12, -1);
    });
    expect(within(dialog).getByText("2 / 12")).toBeVisible();
  });

  it("keeps its place when a page's own shape arrives late", async () => {
    await page.viewport(1280, 860);
    const bytes = pdfFile([
      { width: 842, height: 595, content: line(48, 500, 18, "Wide cover") },
      ...[2, 3, 4].map((number) => ({ width: 595, height: 842, content: line(48, 780, 18, `Tall page ${number}`) })),
    ]);
    const probe = await openPdf(new Blob([bytes as BlobPart]));
    const proto = Object.getPrototypeOf(probe) as { getPage(number: number): Promise<PdfPage> };
    const getPage = proto.getPage;
    await probe.loadingTask.destroy();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held = vi.spyOn(proto, "getPage").mockImplementation(async function (this: unknown, number: number) {
      if (number > 1) await gate;
      return await getPage.call(this, number);
    });
    try {
      const part = pdfPart(idFor(0), bytes, "mixed.pdf");
      show(question(), reply(`![Mixed](reply-part:${part.id})`, [part]));
      const dialog = await openReader("Open Mixed");
      const [cover, second] = pageElements(dialog);
      const scroller = body(dialog);
      // Until its own shape is known, page 2 holds page 1's.
      const estimate = second!.offsetHeight;
      expect(estimate).toBe(cover!.offsetHeight);
      scroller.scrollTop = second!.offsetTop + estimate / 2;
      await waitFor(() => expect(within(dialog).getByText("2 / 4")).toBeVisible());
      release();
      await waitFor(() => expect(second!.offsetHeight).toBeGreaterThan(estimate * 1.8), { timeout: 20_000 });
      const into = () => (scroller.scrollTop - second!.offsetTop) / second!.offsetHeight;
      expect(into()).toBeCloseTo(0.5, 1);
      const width = cover!.offsetWidth;
      await userEvent.click(within(dialog).getByRole("button", { name: "Zoom in" }));
      await waitFor(() => expect(cover!.offsetWidth).toBeGreaterThan(width * 1.2));
      expect(into()).toBeCloseTo(0.5, 1);
    } finally {
      release();
      held.mockRestore();
    }
  });

  it("does not pull the reader back when shapes arrive just after a scroll", async () => {
    await page.viewport(1280, 860);
    const bytes = reportPdf(6);
    const probe = await openPdf(new Blob([bytes as BlobPart]));
    const proto = Object.getPrototypeOf(probe) as { getPage(number: number): Promise<PdfPage> };
    const getPage = proto.getPage;
    await probe.loadingTask.destroy();
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let scroller: HTMLElement | undefined;
    let asked = 0;
    const held = vi.spyOn(proto, "getPage").mockImplementation(async function (this: unknown, number: number) {
      if (number > 1) await gate;
      const found = await getPage.call(this, number);
      // The last shape: its arrival and this scroll fall in the same frame.
      if (number === 6 && asked++ === 0 && scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
      return found;
    });
    try {
      const part = pdfPart(idFor(0), bytes);
      show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
      const dialog = await openReader("Open Quarterly report");
      scroller = body(dialog);
      scroller.scrollTop = 300;
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      await waitFor(() => expect(within(dialog).getByText("6 / 6")).toBeVisible(), { timeout: 20_000 });
      expect(scroller.scrollTop + scroller.clientHeight).toBeGreaterThanOrEqual(scroller.scrollHeight - 2);
    } finally {
      release();
      held.mockRestore();
    }
  });

  it("notes a page that fails to draw, and keeps one whose text alone fails", async () => {
    await page.viewport(1280, 860);
    const bytes = reportPdf(3);
    const probe = await openPdf(new Blob([bytes as BlobPart]));
    const proto = Object.getPrototypeOf(await probe.getPage(1)) as PdfPage;
    await probe.loadingTask.destroy();
    const { render: draw, streamTextContent } = proto;
    const drawing = vi.spyOn(proto, "render").mockImplementation(function (this: PdfPage, options) {
      if (this.pageNumber !== 2) return draw.call(this, options);
      return { promise: Promise.reject(new Error("Synthetic drawing failure")), cancel: () => undefined } as unknown as ReturnType<PdfPage["render"]>;
    });
    const reading = vi.spyOn(proto, "streamTextContent").mockImplementation(function (this: PdfPage, options) {
      if (this.pageNumber === 3) throw new Error("Synthetic text failure");
      return streamTextContent.call(this, options);
    });
    try {
      const part = pdfPart(idFor(0), bytes);
      show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
      const dialog = await openReader("Open Quarterly report");
      const pages = pageElements(dialog);
      await waitFor(() => expect(within(pages[1]!).getByRole("note")).toHaveTextContent("Couldn’t draw this page."), { timeout: 20_000 });
      pages[2]!.scrollIntoView();
      await waitFor(() => expect(reading.mock.contexts.some((context) => (context as PdfPage).pageNumber === 3)).toBe(true), { timeout: 20_000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(drawn(pages[2]!)).toBe(true);
      expect(within(pages[2]!).queryByRole("note")).toBeNull();
    } finally {
      drawing.mockRestore();
      reading.mockRestore();
    }
  });

  it("draws only pages near the view and releases the ones far away", async () => {
    await page.viewport(1280, 860);
    const part = pdfPart(idFor(0), reportPdf(40), "archive.pdf");
    show(question(), reply(`![Archive](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Archive");
    const pages = pageElements(dialog);
    expect(pages).toHaveLength(40);
    expect(pages.filter(drawn).length).toBeLessThan(8);
    const scroller = body(dialog);
    scroller.scrollTop = scroller.scrollHeight;
    await waitFor(() => expect(within(dialog).getByText("40 / 40")).toBeVisible());
    await waitFor(() => {
      expect(drawn(pages[39]!)).toBe(true);
      expect(drawn(pages[0]!)).toBe(false);
    }, { timeout: 20_000 });
    expect(pages.filter(drawn).length).toBeLessThan(8);
  });

  it("gives each drawn page pdf.js's text layer, to select and read aloud", async () => {
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Quarterly report");
    const second = pageElements(dialog)[1]!;
    await waitFor(() => expect(second.querySelector(".textLayer")?.textContent).toContain("Findings for page 2"), { timeout: 20_000 });
    const layer = second.querySelector<HTMLElement>(".textLayer")!;
    window.getSelection()!.selectAllChildren(layer);
    expect(window.getSelection()!.toString()).toContain("Findings for page 2");
    // The text sits over the drawing, invisible, at the drawing's size.
    expect(getComputedStyle(layer.querySelector("span")!).color).toBe("rgba(0, 0, 0, 0)");
    expect(layer.getBoundingClientRect().width).toBeCloseTo(second.getBoundingClientRect().width, -1);
  });

  it("draws a scanned JPEG 2000 page with pdf.js's own decoder, served by the console", async () => {
    const scan = new Uint8Array(await (await realFetch(scanUrl)).arrayBuffer());
    const part = pdfPart(idFor(0), scanPdf(scan), "receipt.pdf");
    show(question(), reply(`![Receipt](reply-part:${part.id})`, [part]));
    const dialog = await openReader("Open Receipt");
    const canvas = pageElements(dialog)[0]!.querySelector("canvas")!;
    // The scan's paper is grey, not the page's white: the image was decoded and drawn.
    await waitFor(() => {
      const [red, green, blue] = canvas.getContext("2d")!.getImageData(Math.floor(canvas.width / 2), 8, 1, 1).data;
      expect(red).toBeGreaterThan(200);
      expect(red).toBeLessThan(250);
      expect(Math.abs(red! - green!)).toBeLessThan(6);
      expect(Math.abs(red! - blue!)).toBeLessThan(6);
    }, { timeout: 20_000 });
  });

  it("is reached by keyboard: its controls in order, Escape closes and focus goes back to Open", async () => {
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    await firstPage("Quarterly report");
    const open = screen.getByRole("button", { name: "Open Quarterly report" });
    open.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Quarterly report" });
    // Focus starts on the pages, so the arrow keys scroll them.
    await waitFor(() => expect(document.activeElement).toBe(body(dialog)));
    // Zoom waits for the PDF to open.
    await within(dialog).findByText("1 / 12", undefined, { timeout: 20_000 });
    await userEvent.keyboard("{PageDown}");
    await waitFor(() => expect(body(dialog).scrollTop).toBeGreaterThan(0));
    // WebKit on macOS tabs between fields only, so the order is Chromium's to check.
    if (!webkit) {
      const order: string[] = [];
      for (let step = 0; step < 4; step += 1) {
        await userEvent.tab();
        order.push(document.activeElement?.getAttribute("aria-label") ?? "");
      }
      expect(order).toEqual(["Zoom out", "Zoom in", "Download report.pdf", "Close Quarterly report"]);
    }
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(open));
  });

  it.skipIf(webkit || !shots)("captures the reader on a phone", async () => {
    await commands.prepareCapabilityScreenshots(true);
    await page.viewport(390, 844);
    await commands.emulateColorScheme("dark");
    const part = pdfPart(idFor(0), reportPdf());
    show(question(), reply(`![Quarterly report](reply-part:${part.id})`, [part]));
    await firstPage("Quarterly report");
    const dialog = await openReader("Open Quarterly report");
    const box = dialog.getBoundingClientRect();
    expect(box.width).toBe(390);
    await page.screenshot({ path: `${shots}/pdf-reader-phone-dark.png` });
  });
});

describe("the real console server", () => {
  // The normal browser lane has no built framework. Opt in after building
  // @mono-agent/web: VITE_DIAGRAM_SERVER=1 pnpm run test:browser -- ReplyPdf
  it.skipIf(import.meta.env.VITE_DIAGRAM_SERVER !== "1" || webkit)(
    "loads pdf.js under the console's own policy, keeps it out of the precache and draws offline after the first use",
    async () => {
      const scan = new Uint8Array(await (await realFetch(scanUrl)).arrayBuffer());
      const stored = [
        { uploadId: "3e1f2a4b-5c6d-4e7f-8a9b-0c1d2e3f4a50", name: "report.pdf", title: "Quarterly report", bytes: reportPdf() },
        { uploadId: "3e1f2a4b-5c6d-4e7f-8a9b-0c1d2e3f4a51", name: "receipt.pdf", title: "Receipt", bytes: scanPdf(scan) },
      ];
      const parts = stored.map(({ uploadId, name, bytes }, index) => {
        const { contentUrl: _signed, ...part } = pdfPart(idFor(index), bytes, name);
        return { ...part, storedUrl: `/api/v1/uploads/${uploadId}/content` };
      });
      const conversation = thread("pdf-thread", "alpha", { title: "Synthetic PDF conversation" });
      const text = `Here is the report:\n\n![Quarterly report](reply-part:${parts[0]!.id})\n\nAnd the receipt:\n\n![Receipt](reply-part:${parts[1]!.id})`;
      const result = await commands.checkPdfServer(
        bootstrap([agent("alpha")], [conversation], conversation.id),
        { thread: conversation, messages: [{ ...reply(text, parts), threadId: conversation.id }] },
        stored.map(({ bytes, ...pdf }) => ({ ...pdf, bytes: [...bytes] })),
      );
      console.info(`First PDF: ${result.firstPdfFiles.length} files, scripts ${result.firstPdfScriptGzipBytes} bytes gzipped: ${result.firstPdfFiles.join(", ")}`);
      expect(result.csp).toContain("script-src 'self';");
      expect(result.csp).not.toContain("wasm-unsafe-eval");
      expect({ controlled: result.controlled, drawnOnline: result.drawnOnline }).toEqual({ controlled: true, drawnOnline: true });
      // Page 1 of the scan has its dark ink, not only a size: the JPEG 2000 image was decoded.
      expect(result.darkest.Receipt).toBeLessThan(100);
      expect(result.firstPdfFiles.some((path) => /^\/assets\/pdf\/pdf-[\w-]+\.js$/u.test(path))).toBe(true);
      expect(result.firstPdfFiles.some((path) => /^\/assets\/pdf\/pdf\.worker\.min-[\w-]+\.js$/u.test(path))).toBe(true);
      // The JPEG 2000 decoder came from the console itself, as everything pdf.js may ask for does.
      expect(result.firstPdfFiles.some((path) => path.endsWith("/wasm/openjpeg_nowasm_fallback.js"))).toBe(true);
      expect(result.served).toEqual({
        "cmaps/UniJIS-UTF16-H.bcmap": 200,
        "standard_fonts/LiberationSans-Regular.ttf": 200,
        "standard_fonts/FoxitSerif.pfb": 200,
        "wasm/jbig2_nowasm_fallback.js": 200,
        // The policy allows no WebAssembly, so none is shipped.
        "wasm/openjpeg.wasm": 404,
      });
      expect(result.precached.filter((path) => path.startsWith("/assets/pdf/"))).toEqual([]);
      expect({ drawnOffline: result.drawnOffline, violations: result.violations }).toEqual({ drawnOffline: true, violations: [] });
      expect({ cards: result.fallbackCards, alerts: result.fallbackAlerts }).toEqual({ cards: 2, alerts: 0 });
    },
    180_000,
  );
});

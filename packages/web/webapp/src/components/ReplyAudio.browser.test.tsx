import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, server, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_MODE_STORAGE_KEY, resetDataModeSession } from "../data-mode";
import { fileSize } from "../file-labels";
import { resetFigureSizes } from "../figure-sizes";
import { convertWebMessage } from "../runtime";
import { agent, bootstrap, thread } from "../test/fixtures";
import { reportPdf } from "../test/pdf-fixtures";
import { syntheticAudio } from "../test/synthetic-audio";
import { createThreadCache } from "../thread-cache";
import type { MessagePart, WebMessage } from "../types";
import { clearReplyImageBlobs } from "./reply-image-cache";
import { ReplyAccessProvider } from "./reply-access";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    emulateReducedMotion(reducedMotion: "reduce" | "no-preference" | null): Promise<void>;
    emulateForcedColors(forcedColors: "active" | "none" | null): Promise<void>;
    routeReplyAudio(routes: Readonly<Record<string, {
      readonly seconds: number;
      readonly status?: number;
      readonly junk?: boolean;
      readonly delayMs?: number;
    }>>): Promise<void>;
    replyAudioRequests(): Promise<readonly string[]>;
    tapReplyAudio(name: string): Promise<void>;
    parkPointer(): Promise<void>;
    checkAudioServer(bootstrap: object, detail: object, uploadId: string, title: string, seconds: number): Promise<{
      readonly csp: string | undefined;
      readonly controlled: boolean;
      readonly played: boolean;
      readonly source: string;
      readonly length: number;
      readonly answers: readonly { readonly status: number; readonly type: string | undefined; readonly range: string | undefined }[];
      readonly skippedTo: number;
      readonly violations: readonly string[];
    }>;
  }
}

/**
 * Screenshot evidence is opt-in: `VITE_AUDIO_SHOTS=<absolute dir>` adds the
 * `chromium-audio-phone` and `chromium-audio-desktop` projects, which draw two
 * device pixels to one. CI runs the same assertions without writing anything.
 */
const shots = devicePixelRatio === 2 ? import.meta.env.VITE_AUDIO_SHOTS as string | undefined : undefined;
/** A thumb for a pointer: the touch projects. */
const thumb = matchMedia("(hover: none), (pointer: coarse)").matches;
/** Safari moves to the next control with Option held, unless its owner chose otherwise. */
const TAB = server.browser === "webkit" ? "{Alt>}{Tab}{/Alt}" : "{Tab}";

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
const idFor = (index: number) => `7d2a1c3e-4b5f-4a6d-9e8c-10293a4b${String(index).padStart(4, "0")}`;

/** What the synthetic console answers a `fetch`, by path. A player's own requests are answered by `routeReplyAudio`. */
const files = new Map<string, { readonly bytes: Uint8Array; readonly integrityId: string }>();
/** Paths that answer a `fetch` with an error instead: its status and code, or a broken connection. */
const failing = new Map<string, { readonly status: number; readonly code: string } | "offline">();
/** Paths whose answer to a `fetch` waits until it is let go. */
const held = new Map<string, Promise<void>>();
const requests: string[] = [];
type Route = { seconds: number; status?: number; junk?: boolean; delayMs?: number };
const routes: Record<string, Route> = {};
const realFetch = window.fetch.bind(window);

const signedPath = (id: string) => `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content`;
const storedPath = (id: string) => `/api/v1/uploads/stored-${id}/content`;

function filePart(id: string, bytes: Uint8Array, name: string, mediaType: string, { stored = false, signed = true } = {}): Attachment {
  const integrityId = `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`;
  if (signed) files.set(signedPath(id), { bytes, integrityId });
  if (stored) files.set(storedPath(id), { bytes, integrityId });
  return {
    type: "attachment",
    id,
    artifactId: `artifact-${id}`,
    name,
    mediaType,
    sizeBytes: bytes.byteLength,
    integrityId,
    ...(signed ? { contentUrl: `${signedPath(id)}?expires=${later()}&token=${SIGNED}` } : {}),
    ...(stored ? { storedUrl: storedPath(id) } : {}),
  };
}

/** A generated tone, as the console keeps its own copy of it unless `stored` is false. */
function audioPart(index: number, seconds: number, name = "talk.wav", options: { stored?: boolean; signed?: boolean; mediaType?: string; route?: Omit<Route, "seconds"> } = {}): Attachment {
  const part = filePart(idFor(index), syntheticAudio(seconds), name, options.mediaType ?? "audio/wav", { stored: options.stored ?? true, signed: options.signed ?? true });
  if (options.stored ?? true) routes[storedPath(part.id)] = { seconds, ...options.route };
  return part;
}

const question = (text: string): WebMessage => ({
  id: "question", threadId: "thread", role: "user", status: "complete", attachments: [],
  createdAt: "2026-12-31T09:59:50.000Z", updatedAt: "2026-12-31T09:59:50.000Z",
  parts: [{ type: "text", text }],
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

async function show(...shown: WebMessage[]) {
  messages = shown;
  document.body.style.margin = "0";
  document.body.style.background = "var(--panel)";
  await commands.routeReplyAudio(routes);
  return render(<Harness />);
}

const column = () => document.querySelector<HTMLElement>("[data-testid='column']")!;
const rowOf = (name: string) => screen.getByRole("region", { name: `Audio: ${name}` });
const media = (row: HTMLElement) => row.querySelector("audio")!;
const metaOf = (row: HTMLElement) => row.querySelector<HTMLElement>(".file-meta > span")!;

async function shoot(name: string) {
  if (!shots) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shots}/${name}.png`, element: column() });
}

beforeEach(() => {
  refreshAttachment.mockClear();
  files.clear();
  failing.clear();
  held.clear();
  requests.length = 0;
  for (const path of Object.keys(routes)) delete routes[path];
  vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
    if (!url.pathname.startsWith("/api/v1/")) return await realFetch(input, init);
    requests.push(url.pathname);
    await held.get(url.pathname);
    const file = files.get(url.pathname);
    // Asking for access again is answered as the file itself is.
    const failure = failing.get(url.pathname.replace(/\/access$/u, "/content"))
      ?? (file === undefined ? { status: 503, code: "reply_attachment_unavailable" } : undefined);
    if (failure === "offline") throw new TypeError("Failed to fetch");
    if (failure !== undefined || file === undefined) {
      return new Response(JSON.stringify({ error: { code: failure?.code, message: "Synthetic failure." } }), {
        status: failure?.status ?? 503, headers: { "content-type": "application/json" },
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
  delete document.documentElement.dataset.consoleTheme;
  document.documentElement.removeAttribute("dir");
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
  await commands.emulateForcedColors(null);
});

/** The answer the pictures show: a talk to play between a PDF to print and the numbers. */
function library() {
  const pdf = filePart(idFor(90), reportPdf(1), "maple-library-summary.pdf", "application/pdf");
  const talk = audioPart(0, 300, "maple-library-year.wav");
  const csv = filePart(idFor(91), new TextEncoder().encode("section,loans\nfiction,820\nhistory,310\nscience,270\nchildren,960\n"), "loans.csv", "text/csv");
  return {
    talk,
    messages: [
      question("Invented numbers for a fictional library called Maple Library. Loans by section: fiction 820, history 310, science 270, children 960.\n\nI need a PDF summary to print, the numbers as a CSV, and the year told in five minutes to listen to on the way."),
      reply(
        "Maple Library’s fictional year shows **2,360 loans**, with children’s books accounting for the most at 960."
        + `\n\n![Printable PDF summary](reply-part:${pdf.id})\n\n![The year in five minutes](reply-part:${talk.id})\n\n![Loan numbers CSV](reply-part:${csv.id})`,
        [pdf, talk, csv],
      ),
    ] as const,
  };
}

describe.skipIf(!shots)("pictures of the player", () => {
  it.each(thumb
    ? [["phone-plum-dark", 390, "plum", "dark"]] as const
    : [["desktop-evergreen-light", 880, "evergreen", "light"]] as const)("%s, at rest and playing", async (name, width, theme, scheme) => {
    await page.viewport(width, 900);
    await commands.emulateColorScheme(scheme);
    document.documentElement.dataset.consoleTheme = theme;
    const { talk, messages: shown } = library();
    await show(...shown);
    await screen.findByRole("img", { name: "Page 1 of Printable PDF summary" }, { timeout: 20_000 });
    const row = rowOf(talk.name);
    await shoot(`${name}-rest`);
    await userEvent.click(within(row).getByRole("button", { name: "Play The year in five minutes" }));
    await waitFor(() => expect(media(row).duration).toBeGreaterThan(299));
    media(row).currentTime = 83.2;
    await waitFor(() => expect(within(row).getByRole("slider")).toHaveAttribute("aria-valuetext", "1:24 of 5:00"), { timeout: 5_000 });
    await shoot(`${name}-playing`);
  }, 60_000);
});

const play = (row: HTMLElement) => within(row).getByRole("button", { name: /^Play /u });
/** What the lock screen is told is playing. */
const title = () => navigator.mediaSession.metadata?.title;
const pause = (row: HTMLElement) => within(row).getByRole("button", { name: /^Pause /u });
const slider = (row: HTMLElement) => within(row).getByRole("slider");
const sounding = async (row: HTMLElement) => {
  await waitFor(() => expect(media(row).paused).toBe(false));
  await waitFor(() => expect(media(row).currentTime).toBeGreaterThan(0), { timeout: 5_000 });
};
/** Where the row and everything in it stands: nothing may move between states. */
const placed = (row: HTMLElement) => [row, ...row.querySelectorAll<HTMLElement>(".file-play, .file-title, .file-meta, .file-action")]
  .map((element) => { const box = element.getBoundingClientRect(); return [box.left, box.top, box.width, box.height]; });

describe.skipIf(!shots || !thumb)("a picture of every other state", () => {
  it("phone-plum-dark-states", async () => {
    await page.viewport(390, 1100);
    await commands.emulateColorScheme("dark");
    document.documentElement.dataset.consoleTheme = "plum";
    const loading = audioPart(0, 300, "evening.wav", { route: { delayMs: 60_000 } });
    const paused = audioPart(1, 300, "morning.wav");
    const ended = audioPart(2, 1, "chime.wav");
    const unplayable = audioPart(3, 2, "memo.amr", { stored: false, mediaType: "audio/amr" });
    const unloaded = audioPart(4, 40, "summary.wav", { stored: false });
    const expired = audioPart(5, 40, "minutes.wav", { stored: false });
    const interrupted = audioPart(6, 40, "interview.wav", { stored: false });
    const gone = audioPart(7, 40, "rehearsal.wav", { stored: false });
    failing.set(signedPath(unloaded.id), "offline");
    failing.set(signedPath(expired.id), { status: 410, code: "reply_access_expired" });
    failing.set(signedPath(interrupted.id), "offline");
    failing.set(signedPath(gone.id), { status: 404, code: "reply_part_not_found" });
    const titled = (title: string, part: Attachment) => `![${title}](reply-part:${part.id})`;
    await show(reply([
      "Loading, paused, and played to the end:",
      [titled("Evening wind-down", loading), titled("Morning talk", paused), titled("Door chime", ended)].join("\n\n"),
      "This browser cannot play it, and one that could not be loaded:",
      [titled("Voice memo", unplayable), titled("Spoken summary", unloaded)].join("\n\n"),
      "Access expired, a download that failed, and a file that is gone:",
      [titled("Meeting minutes", expired), titled("Interview", interrupted), titled("Rehearsal", gone)].join("\n\n"),
    ].join("\n\n"), [loading, paused, ended, unplayable, unloaded, expired, interrupted, gone]));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    // Each start pauses the others, so the one left loading is started last.
    await userEvent.click(play(rowOf("memo.amr")));
    await screen.findByText("This browser can’t play this audio. Download it to listen.");
    await userEvent.click(play(rowOf("summary.wav")));
    await screen.findByText("This audio couldn’t be loaded. Check your connection and try again.");
    await userEvent.click(play(rowOf("chime.wav")));
    await waitFor(() => expect(metaOf(rowOf("chime.wav"))).toBeVisible(), { timeout: 8_000 });
    const morning = rowOf("morning.wav");
    await userEvent.click(play(morning));
    await sounding(morning);
    await userEvent.click(pause(morning));
    media(morning).currentTime = 84;
    await waitFor(() => expect(slider(morning)).toHaveAttribute("aria-valuetext", "1:24 of 5:00"));
    for (const name of ["minutes.wav", "interview.wav", "rehearsal.wav"]) {
      await userEvent.click(screen.getByRole("button", { name: `Download ${name}` }));
    }
    await screen.findByRole("button", { name: "Refresh access minutes.wav" });
    await screen.findByRole("button", { name: "Try again interview.wav" });
    await screen.findByText("This file is no longer available.");
    await userEvent.click(play(rowOf("evening.wav")));
    // The turning ring is shown once the wait is long enough to see, and the track has glided to its place.
    await new Promise((resolve) => setTimeout(resolve, 700));
    await shoot("phone-plum-dark-states");
  }, 60_000);
});

describe("an audio file in a reply", () => {
  it("is one of the rows at rest: the title, its kind and size, Play and Download, and nothing fetched", async () => {
    await page.viewport(thumb ? 390 : 1440, 900);
    const { talk, messages: shown } = library();
    await show(...shown);
    await screen.findByRole("img", { name: "Page 1 of Printable PDF summary" }, { timeout: 20_000 });
    const row = rowOf(talk.name);
    expect(row.querySelector(".file-title")).toHaveTextContent("The year in five minutes");
    expect(row.querySelector(".file-title")).toHaveAttribute("title", talk.name);
    expect(metaOf(row)).toHaveTextContent(`Audio · ${fileSize(talk.sizeBytes)}`);
    expect(play(row)).toHaveAccessibleName("Play The year in five minutes");
    expect(within(row).getByRole("button", { name: `Download ${talk.name}` })).toBeVisible();
    expect(within(row).queryByRole("slider")).toBeNull();
    // As tall as the CSV under it, its Play in the column every sheet stands in.
    const rows = [...document.querySelectorAll<HTMLElement>(".file-row")];
    expect(rows).toHaveLength(3);
    const csv = rows[2]!;
    expect(row.getBoundingClientRect().height).toBe(csv.getBoundingClientRect().height);
    const centre = (element: Element) => { const box = element.getBoundingClientRect(); return box.left + box.width / 2; };
    expect(centre(play(row))).toBeCloseTo(centre(csv.querySelector(".file-sheet")!), 0);
    expect(centre(play(row))).toBeCloseTo(centre(rows[0]!.querySelector(".file-sheet")!), 0);
    expect(row.querySelector(".file-title")!.getBoundingClientRect().left).toBe(csv.querySelector(".file-title")!.getBoundingClientRect().left);
    // One list: each row shares a rule with the next.
    expect(row.getBoundingClientRect().top).toBeCloseTo(rows[0]!.getBoundingClientRect().bottom - 1, 0);
    expect(csv.getBoundingClientRect().top).toBeCloseTo(row.getBoundingClientRect().bottom - 1, 0);
    // A thumb's target where the pointer is a thumb.
    for (const button of within(row).getAllByRole("button")) {
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(thumb ? 44 : 40);
      expect(button.getBoundingClientRect().width).toBeGreaterThanOrEqual(thumb ? 44 : 40);
    }
    // Nothing of the audio is asked for before the tap: only the PDF's page 1 was read.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests.filter((path) => path.includes(talk.id))).toEqual([]);
    expect(await commands.replyAudioRequests()).toEqual([]);
    expect(media(row)).not.toHaveAttribute("src");
    expect(media(row)).toHaveAttribute("preload", "none");
  });

  it("starts on one tap from the console's own copy, and nothing moves from rest to the end", async () => {
    await page.viewport(390, 900);
    const part = audioPart(0, 2, "chime.wav", { route: { delayMs: 1_200 } });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})\n\nThat is the one.`, [part]));
    const row = rowOf("chime.wav");
    const atRest = placed(row);
    const started = vi.fn();
    media(row).addEventListener("play", started);
    if (thumb) await commands.tapReplyAudio("Play Door chime");
    else await userEvent.click(play(row));
    // The tap itself asked the element to play, before anything had arrived.
    expect(started).toHaveBeenCalledTimes(1);
    expect(new URL(media(row).src).pathname).toBe(storedPath(part.id));
    // Loading: the second line is the position already, and the tap can be taken back.
    expect(pause(row)).toHaveAttribute("aria-busy", "true");
    expect(row.querySelector(".file-play")).toHaveClass("is-loading");
    expect(slider(row)).toHaveAttribute("aria-disabled", "true");
    expect(metaOf(row)).not.toBeVisible();
    expect(placed(row)).toEqual(atRest);
    await sounding(row);
    // Playing: the time so far, a track, the length.
    expect(pause(row)).toHaveAttribute("aria-busy", "false");
    expect(slider(row)).toHaveAccessibleName("Seek Door chime");
    expect(slider(row)).toHaveAttribute("aria-valuetext", expect.stringMatching(/^0:0[0-2] of 0:02$/u));
    expect(row.querySelector(".file-transport")).toHaveTextContent(/^0:0[0-2]0:02$/u);
    expect(placed(row)).toEqual(atRest);
    // The file was played where it is, not read into the page first.
    expect(requests).toEqual([]);
    expect((await commands.replyAudioRequests()).every((request) => request.startsWith(storedPath(part.id)))).toBe(true);
    await userEvent.click(pause(row));
    // Paused: the position stays.
    expect(play(row)).toBeVisible();
    expect(slider(row)).toBeVisible();
    expect(placed(row)).toEqual(atRest);
    await userEvent.click(play(row));
    // Ended: at rest again, and it says how long it is.
    await waitFor(() => expect(metaOf(row)).toBeVisible(), { timeout: 8_000 });
    expect(metaOf(row)).toHaveTextContent(`Audio · ${fileSize(part.sizeBytes)} · 0:02`);
    expect(within(row).queryByRole("slider")).toBeNull();
    expect(play(row)).toBeVisible();
    expect(placed(row)).toEqual(atRest);
    // Play after the end starts it from the beginning.
    await userEvent.click(play(row));
    await sounding(row);
    expect(media(row).currentTime).toBeLessThan(1.5);
  });

  it("is played from the keyboard: Play and the position by their names, arrows skip, Home and End", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 40, "summary.wav");
    await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    play(row).focus();
    await userEvent.keyboard(" ");
    await sounding(row);
    await userEvent.keyboard(TAB);
    expect(slider(row)).toHaveFocus();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}{ArrowUp}");
    await waitFor(() => expect(Number(slider(row).getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(15));
    expect(Number(slider(row).getAttribute("aria-valuenow"))).toBeLessThan(20);
    expect(slider(row)).toHaveAttribute("aria-valuemax", "40");
    await userEvent.keyboard("{ArrowLeft}{ArrowDown}");
    await waitFor(() => expect(Number(slider(row).getAttribute("aria-valuenow"))).toBeLessThan(10));
    await userEvent.keyboard("{Home}");
    await waitFor(() => expect(Number(slider(row).getAttribute("aria-valuenow"))).toBeLessThan(2));
    // The next control is Download, where every row has it.
    await userEvent.keyboard(TAB);
    expect(within(row).getByRole("button", { name: "Download summary.wav" })).toHaveFocus();
    slider(row).focus();
    await userEvent.keyboard("{End}");
    await waitFor(() => expect(metaOf(row)).toBeVisible(), { timeout: 5_000 });
    expect(metaOf(row)).toHaveTextContent(/· 0:40$/u);
    // The position left with its line: focus is on Play, not nowhere.
    expect(play(row)).toHaveFocus();
  });

  it("skips to where the track is pressed", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 40, "summary.wav");
    await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    await userEvent.click(play(row));
    await sounding(row);
    await userEvent.click(pause(row));
    const track = slider(row).getBoundingClientRect();
    await userEvent.click(slider(row), { position: { x: track.width * 0.75, y: track.height / 2 } });
    await waitFor(() => expect(media(row).currentTime).toBeGreaterThan(28));
    expect(media(row).currentTime).toBeLessThan(32);
    expect(getComputedStyle(slider(row)).touchAction).toBe("pan-y");
    // A thumb's target around the thin line.
    expect(parseFloat(getComputedStyle(slider(row), "::after").height)).toBeGreaterThanOrEqual(44);
  });

  it("fetches nothing before the tap in Lean, and plays on it", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav");
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests).toEqual([]);
    expect(await commands.replyAudioRequests()).toEqual([]);
    await userEvent.click(play(row));
    await sounding(row);
    expect(requests).toEqual([]);
  });

  it("plays from its bytes, still on one tap, when the console keeps no copy", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav", { stored: false });
    let arrive!: () => void;
    held.set(signedPath(part.id), new Promise((resolve) => { arrive = resolve; }));
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    const started = vi.fn();
    media(row).addEventListener("play", started);
    await userEvent.click(play(row));
    // Asked to play on the tap, with nothing to play yet.
    expect(started).toHaveBeenCalledTimes(1);
    expect(pause(row)).toHaveAttribute("aria-busy", "true");
    arrive();
    await sounding(row);
    expect(media(row).src).toMatch(/^blob:/u);
    expect(requests).toEqual([signedPath(part.id)]);
    expect(await commands.replyAudioRequests()).toEqual([]);
  });

  it("plays from a copy finished after the answer was on screen, with the agent gone", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav");
    const { storedUrl, ...arrived } = part;
    const answer = { ...reply(`![Door chime](reply-part:${part.id})`, [arrived]), seq: 4 };
    // The console holds the finished answer as it arrived: the copy is not made yet.
    const cache = createThreadCache();
    cache.upsertFull({ thread: thread("thread", "alpha"), messages: [question("Play me the chime."), answer] });
    const view = await show(...cache.get("thread")!.messages);
    const row = rowOf("chime.wav");
    const element = media(row);
    // The copy is finished. The console is told the message changed and reads
    // it again: the same version, now with the copy's address. Then the agent stops.
    expect(cache.upsertMessage("thread", { ...answer, parts: [answer.parts[0]!, { ...arrived, storedUrl: storedUrl! }] })).toBe(true);
    failing.set(signedPath(part.id), { status: 503, code: "reply_attachment_unavailable" });
    messages = cache.get("thread")!.messages;
    view.rerender(<Harness />);
    // The same row, still at rest, with nothing asked for.
    expect(media(rowOf("chime.wav"))).toBe(element);
    expect(await commands.replyAudioRequests()).toEqual([]);
    await userEvent.click(play(row));
    await sounding(row);
    // One press, from the console's own copy: the agent was never asked.
    expect(new URL(element.src).pathname).toBe(storedPath(part.id));
    expect(requests).toEqual([]);
    expect(within(row).getByRole("status")).toHaveClass("sr-only");
  });

  it("offers Play and Download again when the copy arrives after a download found the agent gone", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav");
    const { storedUrl: _storedUrl, ...arrived } = part;
    failing.set(signedPath(part.id), { status: 409, code: "reply_attachment_unavailable" });
    const text = `![Door chime](reply-part:${part.id})`;
    const view = await show(question("Play me the chime."), reply(text, [arrived]));
    await userEvent.click(within(rowOf("chime.wav")).getByRole("button", { name: "Download chime.wav" }));
    await screen.findByText("This file can’t be reached. The agent may be offline.");
    messages = [question("Play me the chime."), reply(text, [part])];
    view.rerender(<Harness />);
    const row = await screen.findByRole("region", { name: "Audio: chime.wav" });
    expect(within(row).getByRole("button", { name: "Download chime.wav" })).toBeVisible();
    await userEvent.click(play(row));
    await sounding(row);
  });

  it("goes on from where the track was pressed while it falls back to the bytes", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 40, "summary.wav");
    let arrive!: () => void;
    held.set(storedPath(part.id), new Promise((resolve) => { arrive = resolve; }));
    await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    await userEvent.click(play(row));
    await sounding(row);
    // The connection breaks in the middle: the element says so, as a browser does.
    Object.defineProperty(media(row), "error", { configurable: true, get: () => ({ code: 2 }) });
    media(row).dispatchEvent(new Event("error"));
    Reflect.deleteProperty(media(row), "error");
    await waitFor(() => expect(pause(row)).toHaveAttribute("aria-busy", "true"));
    const track = slider(row).getBoundingClientRect();
    await userEvent.click(slider(row), { position: { x: track.width * 0.75, y: track.height / 2 } });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(Number(slider(row).getAttribute("aria-valuenow"))).toBeGreaterThan(28);
    arrive();
    await waitFor(() => expect(media(row).src).toMatch(/^blob:/u));
    await waitFor(() => expect(media(row).currentTime).toBeGreaterThan(28), { timeout: 5_000 });
    expect(media(row).currentTime).toBeLessThan(34);
    expect(media(row).paused).toBe(false);
  });

  it("reads the bytes when the copy cannot be played by its address", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav", { route: { status: 409 } });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    await userEvent.click(play(row));
    await sounding(row);
    expect(media(row).src).toMatch(/^blob:/u);
    expect(requests).toEqual([storedPath(part.id)]);
    expect(within(row).getByRole("status")).toHaveClass("sr-only");
  });

  it("says why it could not be loaded, keeps Play and Download, and plays on the next tap", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav", { stored: false });
    failing.set(signedPath(part.id), "offline");
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    const atRest = row.getBoundingClientRect().height;
    await userEvent.click(play(row));
    const note = await within(row).findByText("This audio couldn’t be loaded. Check your connection and try again.");
    expect(note).toHaveClass("file-note");
    expect(note).toHaveAttribute("role", "status");
    expect(play(row)).toBeVisible();
    expect(within(row).queryByRole("slider")).toBeNull();
    expect(within(row).getByRole("button", { name: "Download chime.wav" })).toBeVisible();
    expect(row.getBoundingClientRect().height).toBeGreaterThan(atRest);
    failing.clear();
    await userEvent.click(play(row));
    await sounding(row);
    expect(within(row).queryByText(/couldn’t be loaded/u)).toBeNull();
    expect(row.getBoundingClientRect().height).toBe(atRest);
  });

  it.each([{ stored: false }, { stored: true }])("says in plain words when this browser cannot play it, without reading it, and keeps Download (stored: $stored)", async ({ stored }) => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "voice.amr", { stored, mediaType: "audio/amr" });
    await show(question("Play me the memo."), reply(`![Voice memo](reply-part:${part.id})`, [part]));
    const row = rowOf("voice.amr");
    const status = within(row).getByRole("status");
    play(row).focus();
    await userEvent.keyboard("{Enter}");
    const plain = await screen.findByRole("region", { name: "File attachment: voice.amr" });
    expect(within(plain).getByText("This browser can’t play this audio. Download it to listen.")).toHaveClass("file-note");
    // Said by the status that was there all along, so it is announced as a change.
    expect(within(plain).getByRole("status")).toBe(status);
    // Play left the row while it had focus: focus went on to Download, not nowhere.
    expect(within(plain).getByRole("button", { name: "Download voice.amr" })).toHaveFocus();
    expect(within(plain).queryByRole("button", { name: /^(Play|Pause) /u })).toBeNull();
    expect(plain.querySelector(".file-sheet.is-blank")).not.toBeNull();
    expect(within(plain).getByRole("button", { name: "Download voice.amr" })).toBeVisible();
    expect(requests).toEqual([]);
    expect(await commands.replyAudioRequests()).toEqual([]);
  });

  it("says so when the console's copy is not audio this browser can play", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "broken.wav", { route: { junk: true } });
    files.set(storedPath(part.id), { bytes: new Uint8Array(4096).fill(7), integrityId: part.integrityId });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [{ ...part, sizeBytes: 4096 }]));
    let arrive!: () => void;
    held.set(storedPath(part.id), new Promise((resolve) => { arrive = resolve; }));
    await userEvent.click(play(rowOf("broken.wav")));
    await waitFor(() => expect(requests).toEqual([storedPath(part.id)]));
    slider(rowOf("broken.wav")).focus();
    arrive();
    const plain = await screen.findByRole("region", { name: "File attachment: broken.wav" }, { timeout: 5_000 });
    // The track left the row while it had focus: focus went on to Download.
    expect(within(plain).getByRole("button", { name: "Download broken.wav" })).toHaveFocus();
    expect(within(plain).getByText("This browser can’t play this audio. Download it to listen.")).toBeVisible();
    expect(within(plain).getByRole("button", { name: "Download broken.wav" })).toBeVisible();
  });

  it("is the plain row, with no Play, when the file is no longer available", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav", { stored: false });
    failing.set(signedPath(part.id), { status: 404, code: "reply_part_not_found" });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    await userEvent.click(play(rowOf("chime.wav")));
    // Playing found out what a download would have: the file is gone.
    const note = await screen.findByText("This file is no longer available.");
    expect(note).toHaveClass("is-unavailable");
    const row = note.closest<HTMLElement>(".file-row")!;
    expect(play(row)).toBeVisible();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await userEvent.click(within(row).getByRole("button", { name: "Download chime.wav" }));
    const plain = await screen.findByRole("region", { name: "File attachment: chime.wav" });
    expect(within(plain).queryByRole("button")).toBeNull();
    expect(within(plain).getByText("This file is no longer available.")).toHaveClass("is-unavailable");
  });

  it("shows a download's own states as every row does, while it plays", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 40, "summary.wav");
    failing.set(storedPath(part.id), { status: 409, code: "attachment_integrity" });
    failing.set(signedPath(part.id), { status: 410, code: "reply_access_expired" });
    await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    await userEvent.click(play(row));
    await sounding(row);
    await userEvent.click(within(row).getByRole("button", { name: "Download summary.wav" }));
    expect(await within(row).findByRole("button", { name: "Refresh access summary.wav" })).toHaveTextContent("Refresh access");
    expect(within(row).getByText("Download access expired. Refresh and try again.")).toHaveClass("file-note");
    // It goes on playing.
    expect(media(row).paused).toBe(false);
    failing.set(signedPath(part.id), "offline");
    await userEvent.click(within(row).getByRole("button", { name: "Refresh access summary.wav" }));
    expect(await within(row).findByRole("button", { name: "Try again summary.wav" })).toBeVisible();
    expect(within(row).getByText("The download was interrupted. Check your connection and try again.")).toBeVisible();
    expect(pause(row)).toBeVisible();
  });

  it("plays one at a time: starting one pauses the other, and any other audio on the page", async () => {
    await page.viewport(1440, 900);
    const first = audioPart(0, 40, "morning.wav");
    const second = audioPart(1, 40, "evening.wav");
    await show(question("Two talks, please."), reply(`![Morning talk](reply-part:${first.id})\n\n![Evening talk](reply-part:${second.id})`, [first, second]));
    const [morning, evening] = [rowOf("morning.wav"), rowOf("evening.wav")];
    await userEvent.click(play(morning));
    await sounding(morning);
    await userEvent.click(play(evening));
    await sounding(evening);
    expect(media(morning).paused).toBe(true);
    // The first keeps its place, to go on from.
    expect(play(morning)).toBeVisible();
    expect(slider(morning)).toBeVisible();
    // A voice note is an audio element like this one.
    const note = document.createElement("audio");
    note.src = URL.createObjectURL(new Blob([syntheticAudio(40)], { type: "audio/wav" }));
    document.body.append(note);
    try {
      await note.play();
      await waitFor(() => expect(media(evening).paused).toBe(true));
      await userEvent.click(play(morning));
      await sounding(morning);
      expect(note.paused).toBe(true);
    } finally {
      note.remove();
      URL.revokeObjectURL(note.src);
    }
  });

  it("does not let bytes that arrive late interrupt what was started after them", async () => {
    await page.viewport(1440, 900);
    const first = audioPart(0, 40, "morning.wav", { stored: false });
    const second = audioPart(1, 40, "evening.wav");
    let arrive!: () => void;
    held.set(signedPath(first.id), new Promise((resolve) => { arrive = resolve; }));
    const made = vi.spyOn(URL, "createObjectURL");
    await show(question("Two talks, please."), reply(`![Morning talk](reply-part:${first.id})\n\n![Evening talk](reply-part:${second.id})`, [first, second]));
    const [morning, evening] = [rowOf("morning.wav"), rowOf("evening.wav")];
    await userEvent.click(play(morning));
    expect(pause(morning)).toHaveAttribute("aria-busy", "true");
    // The second is pressed while the first still waits for its bytes: the latest press wins.
    await userEvent.click(play(evening));
    await sounding(evening);
    await waitFor(() => expect(play(morning)).toBeVisible());
    expect(within(morning).queryByRole("slider")).toBeNull();
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(media(evening).paused).toBe(false);
    expect(media(morning)).not.toHaveAttribute("src");
    expect(media(morning).paused).toBe(true);
    expect(made).not.toHaveBeenCalled();
    // Pressed again, it reads its bytes anew and plays.
    await userEvent.click(play(morning));
    await sounding(morning);
    expect(media(evening).paused).toBe(true);
    expect(made).toHaveBeenCalledTimes(1);
  });

  it("makes nothing of a read that was overtaken, pressed again and then left", async () => {
    await page.viewport(1440, 900);
    const first = audioPart(0, 40, "morning.wav", { stored: false });
    const second = audioPart(1, 40, "evening.wav");
    let arrive!: () => void;
    held.set(signedPath(first.id), new Promise((resolve) => { arrive = resolve; }));
    const made = vi.spyOn(URL, "createObjectURL");
    const view = await show(question("Two talks, please."), reply(`![Morning talk](reply-part:${first.id})\n\n![Evening talk](reply-part:${second.id})`, [first, second]));
    const [morning, evening] = [rowOf("morning.wav"), rowOf("evening.wav")];
    const elements = [media(morning), media(evening)];
    const started = vi.fn();
    for (const element of elements) element.addEventListener("playing", started);
    await userEvent.click(play(morning));
    await userEvent.click(play(evening));
    await sounding(evening);
    await waitFor(() => expect(play(morning)).toBeVisible());
    await userEvent.click(play(morning));
    expect(pause(morning)).toHaveAttribute("aria-busy", "true");
    // Two reads of the first are out now, and the conversation is left.
    expect(requests.filter((path) => path === signedPath(first.id))).toHaveLength(2);
    started.mockClear();
    view.unmount();
    arrive();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(made).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    for (const element of elements) {
      expect(element.paused).toBe(true);
      expect(element).not.toHaveAttribute("src");
    }
  });

  it("plays when pressed again after the address and the bytes both failed and the connection is back", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav", { route: { status: 503 } });
    failing.set(storedPath(part.id), "offline");
    failing.set(signedPath(part.id), "offline");
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    await userEvent.click(play(row));
    await within(row).findByText("This audio couldn’t be loaded. Check your connection and try again.");
    expect(play(row)).toBeVisible();
    // The source that failed is put down, not kept to fail again.
    expect(media(row)).not.toHaveAttribute("src");
    expect(media(row).error).toBeNull();
    failing.clear();
    routes[storedPath(part.id)] = { seconds: 2 };
    await commands.routeReplyAudio(routes);
    await userEvent.click(play(row));
    await sounding(row);
    expect(new URL(media(row).src).pathname).toBe(storedPath(part.id));
    expect(within(row).queryByText(/couldn’t be loaded/u)).toBeNull();
  });

  it("is never left loading when the browser refuses to play: it can be pressed again", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 2, "chime.wav");
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    const refuse = vi.spyOn(HTMLMediaElement.prototype, "play")
      .mockRejectedValueOnce(new DOMException("The request is not allowed.", "NotAllowedError"));
    await userEvent.click(play(row));
    await waitFor(() => expect(play(row)).toBeVisible());
    expect(row.querySelector(".file-play")).not.toHaveClass("is-loading");
    expect(within(row).queryByRole("slider")).toBeNull();
    refuse.mockRestore();
    await userEvent.click(play(row));
    await sounding(row);
  });

  it("stops when the conversation is left", async () => {
    await page.viewport(1440, 900);
    const part = audioPart(0, 40, "summary.wav");
    const view = await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    const element = media(row);
    await userEvent.click(play(row));
    await sounding(row);
    view.unmount();
    expect(element.paused).toBe(true);
    expect(element).not.toHaveAttribute("src");
  });

  it("names what is playing for the lock screen once it sounds, and takes the name back when it ends", async () => {
    await page.viewport(1440, 900);
    navigator.mediaSession.metadata = null;
    const part = audioPart(0, 2, "chime.wav", { route: { delayMs: 1_200 } });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    await userEvent.click(play(row));
    // Asked to play, and nothing to hear yet: nothing is named.
    expect(pause(row)).toHaveAttribute("aria-busy", "true");
    expect(title()).toBeUndefined();
    await sounding(row);
    expect(title()).toBe("Door chime");
    // Paused, it is still the one to go on with.
    await userEvent.click(pause(row));
    expect(title()).toBe("Door chime");
    await userEvent.click(play(row));
    await waitFor(() => expect(metaOf(row)).toBeVisible(), { timeout: 8_000 });
    expect(title()).toBeUndefined();
  });

  it("takes its name back when it is left or another sound takes over, and leaves another player's alone", async () => {
    await page.viewport(1440, 900);
    const first = audioPart(0, 40, "morning.wav");
    const second = audioPart(1, 40, "evening.wav");
    const view = await show(question("Two talks, please."), reply(`![Morning talk](reply-part:${first.id})`, [first]));
    const morning = rowOf("morning.wav");
    await userEvent.click(play(morning));
    await sounding(morning);
    expect(title()).toBe("Morning talk");
    // A voice note starts: it is not named after the file it stopped.
    const note = document.createElement("audio");
    note.src = URL.createObjectURL(new Blob([syntheticAudio(40)], { type: "audio/wav" }));
    document.body.append(note);
    try {
      await note.play();
      await waitFor(() => expect(media(morning).paused).toBe(true));
      expect(title()).toBeUndefined();
      note.pause();
      // Playing again, it is named again, and leaving the conversation takes the name with it.
      await userEvent.click(play(morning));
      await waitFor(() => expect(title()).toBe("Morning talk"));
      view.unmount();
      expect(title()).toBeUndefined();
      // Two players, each in a transcript of its own: the one that is left does not take the other one's name.
      const one = await show(question("Two talks, please."), reply(`![Morning talk](reply-part:${first.id})`, [first]));
      await show(reply(`![Evening talk](reply-part:${second.id})`, [second]));
      await userEvent.click(play(rowOf("morning.wav")));
      await sounding(rowOf("morning.wav"));
      const evening = rowOf("evening.wav");
      await userEvent.click(play(evening));
      await sounding(evening);
      await waitFor(() => expect(title()).toBe("Evening talk"));
      one.unmount();
      expect(screen.queryByRole("region", { name: "Audio: morning.wav" })).toBeNull();
      expect(title()).toBe("Evening talk");
      expect(media(evening).paused).toBe(false);
    } finally {
      note.remove();
      URL.revokeObjectURL(note.src);
    }
  });

  it("stays the underlined title that downloads inside a sentence, and plays below an answer", async () => {
    await page.viewport(1440, 900);
    const inline = audioPart(0, 2, "chime.wav");
    const below = audioPart(1, 2, "bell.wav");
    await show(question("Which chime?"), reply(`It is ![the door chime](reply-part:${inline.id}), recorded by the gate.`, [inline, below]));
    const chip = await screen.findByRole("button", { name: /^the door chime\s*, download chime\.wav$/u });
    expect(chip.closest("p")).not.toBeNull();
    expect(screen.queryByRole("region", { name: "Audio: chime.wav" })).toBeNull();
    // A file the answer did not place is a row below it, under its file name.
    const row = rowOf("bell.wav");
    expect(row.querySelector(".file-title")).toHaveTextContent("bell.wav");
    expect(play(row)).toHaveAccessibleName("Play bell.wav");
  });
});

describe("the player's layout", () => {
  const LONG = "The whole year at Maple Library told in five unhurried minutes, with every section and the plans for next spring";

  it.each([["left to right", "ltr"], ["right to left", "rtl"]] as const)("wraps a long title at 320px and keeps the position whole, %s", async (_label, direction) => {
    await page.viewport(320, 900);
    document.documentElement.dir = direction;
    const part = audioPart(0, 40, "the-whole-year-at-maple-library-in-five-minutes.wav");
    await show(question("Tell me the year."), reply(`![${LONG}](reply-part:${part.id})`, [part]));
    const row = rowOf(part.name);
    const title = row.querySelector<HTMLElement>(".file-title")!;
    expect(title.getBoundingClientRect().height).toBeGreaterThan(parseFloat(getComputedStyle(title).lineHeight) * 1.5);
    const atRest = placed(row);
    await userEvent.click(play(row));
    await sounding(row);
    await userEvent.click(pause(row));
    media(row).currentTime = 14;
    await waitFor(() => expect(slider(row)).toHaveAttribute("aria-valuetext", "0:14 of 0:40"));
    expect(placed(row)).toEqual(atRest);
    const box = row.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(320);
    expect(column().scrollWidth).toBeLessThanOrEqual(column().clientWidth);
    // Play leads the row and Download ends it, on the side the language reads from.
    const [button, download] = [play(row).getBoundingClientRect(), within(row).getByRole("button", { name: /^Download /u }).getBoundingClientRect()];
    if (direction === "ltr") expect(button.right).toBeLessThan(download.left);
    else expect(button.left).toBeGreaterThan(download.right);
    // Time runs left to right in either: the time so far, the track, the length.
    const [elapsed, track, length] = [...row.querySelector(".file-transport")!.children].map((element) => element.getBoundingClientRect());
    expect(elapsed!.right).toBeLessThanOrEqual(track!.left);
    expect(track!.right).toBeLessThanOrEqual(length!.left);
    expect(track!.width).toBeGreaterThan(80);
    const played = () => slider(row).querySelector("i")!.getBoundingClientRect();
    expect(played().left).toBeCloseTo(track!.left, 0);
    // It glides there, and stops a little over a third of the way along.
    await waitFor(() => expect(played().width / track!.width).toBeGreaterThan(0.36));
    expect(played().width / track!.width).toBeLessThan(0.45);
    if (thumb) await shoot(`narrow-${direction}`);
  });

  it("holds still for reduced motion: the wait is told without turning, the position without gliding", async () => {
    await commands.emulateReducedMotion("reduce");
    await page.viewport(390, 900);
    const part = audioPart(0, 2, "chime.wav", { route: { delayMs: 1_200 } });
    await show(question("Play me the chime."), reply(`![Door chime](reply-part:${part.id})`, [part]));
    const row = rowOf("chime.wav");
    await userEvent.click(play(row));
    const ring = getComputedStyle(row.querySelector(".file-play.is-loading")!, "::after");
    expect(ring.animationName).toBe("none");
    expect(ring.opacity).toBe("1");
    // The console's own rule for reduced motion ends every other movement at once.
    expect(parseFloat(getComputedStyle(row.querySelector(".file-transport")!).animationDuration)).toBeLessThanOrEqual(0.001);
    expect(parseFloat(getComputedStyle(slider(row).querySelector("i")!).transitionDuration)).toBeLessThanOrEqual(0.001);
    await sounding(row);
  });

  it.skipIf(server.browser !== "chromium")("keeps its marks in forced colours", async () => {
    await commands.emulateForcedColors("active");
    await page.viewport(390, 900);
    const part = audioPart(0, 40, "summary.wav");
    await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
    const row = rowOf("summary.wav");
    await userEvent.click(play(row));
    await sounding(row);
    await userEvent.click(pause(row));
    media(row).currentTime = 14;
    await waitFor(() => expect(slider(row)).toHaveAttribute("aria-valuetext", "0:14 of 0:40"));
    const probe = (value: string) => { const span = document.createElement("span"); span.style.color = value; row.append(span); const seen = getComputedStyle(span).color; span.remove(); return seen; };
    expect(getComputedStyle(slider(row).querySelector("i")!).backgroundColor).toBe(probe("Highlight"));
    expect(getComputedStyle(slider(row), "::before").backgroundColor).toBe(probe("CanvasText"));
    expect(getComputedStyle(play(row), "::before").borderTopColor).toBe(probe("ButtonText"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (thumb) await shoot("forced-colours");
  });

  it.each(["evergreen", "ocean", "plum", "terracotta"].flatMap((theme) => [[theme, "light"], [theme, "dark"]] as const))(
    "draws Play and the played part in the accent of %s, %s", async (theme, scheme) => {
      await commands.emulateColorScheme(scheme);
      document.documentElement.dataset.consoleTheme = theme;
      await page.viewport(390, 900);
      const part = audioPart(0, 40, "summary.wav");
      await show(question("Read me the summary."), reply(`![Spoken summary](reply-part:${part.id})`, [part]));
      const row = rowOf("summary.wav");
      const probe = document.createElement("span");
      probe.style.color = "var(--accent)";
      row.append(probe);
      const accent = getComputedStyle(probe).color;
      probe.remove();
      expect(getComputedStyle(play(row)).color).toBe(accent);
      await userEvent.click(play(row));
      await sounding(row);
      expect(getComputedStyle(slider(row).querySelector("i")!).backgroundColor).toBe(accent);
    },
  );
});

describe("the real console server", () => {
  // The normal browser lane has no built framework. Opt in after building
  // @mono-agent/web: VITE_DIAGRAM_SERVER=1 pnpm run test:browser -- ReplyAudio
  it.skipIf(import.meta.env.VITE_DIAGRAM_SERVER !== "1")(
    "starts the largest file the host accepts on one tap on a phone, from its own copy in ranges, under its own policy",
    async () => {
      const uploadId = "4f2e1d3c-6b5a-4c7d-9e8f-1a2b3c4d5e60";
      // Just under 20 MiB of the generated tone: 58 minutes.
      const seconds = 3495;
      const part: Attachment = {
        type: "attachment", id: idFor(0), artifactId: "artifact-talk", name: "talk.wav", mediaType: "audio/wav",
        sizeBytes: 44 + seconds * 6000, integrityId: `sha256:${"0".repeat(64)}`, storedUrl: `/api/v1/uploads/${uploadId}/content`,
      };
      expect(part.sizeBytes).toBeGreaterThan(20 * 1024 * 1024 - 6000);
      const conversation = thread("audio-thread", "alpha", { title: "Synthetic audio conversation" });
      const result = await commands.checkAudioServer(
        bootstrap([agent("alpha")], [conversation], conversation.id),
        { thread: conversation, messages: [{ ...reply(`Here it is:\n\n![Morning talk](reply-part:${part.id})`, [part]), threadId: conversation.id }] },
        uploadId, "Morning talk", seconds,
      );
      console.info(`Audio by address: ${result.answers.map((answer) => `${answer.status} ${answer.range ?? "whole"}`).join(", ")}`);
      expect(result.csp).toContain("media-src 'self' blob:");
      expect({ controlled: result.controlled, played: result.played, violations: result.violations })
        .toEqual({ controlled: server.browser === "chromium", played: true, violations: [] });
      // Pointed at the console's own copy, which answers as audio.
      expect(result.source).toBe(`/api/v1/uploads/${uploadId}/content`);
      expect(result.length).toBeCloseTo(seconds, 0);
      // Every answer was a range of it, as Safari asks before it plays anything: `bytes 0-1` comes first there.
      expect(result.answers.length).toBeGreaterThan(0);
      expect(result.answers.every((answer) => answer.type === "audio/wav" && answer.status === 206
        && answer.range?.endsWith(`/${part.sizeBytes}`) === true)).toBe(true);
      // One tap near the end of the track reached the last minutes of the hour, and it played on from there.
      expect(result.skippedTo).toBeGreaterThan(seconds * 0.9);
    },
    120_000,
  );
});

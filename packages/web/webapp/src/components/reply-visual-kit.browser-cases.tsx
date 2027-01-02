import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { commands, page, server } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { visualTokens } from "../../../src/reply-visual-kit.js";
import { resetDataModeSession } from "../data-mode";
import { resetFigureSizes } from "../figure-sizes";
import { convertWebMessage } from "../runtime";
import deck from "../test/visuals/gallery/deck.html?raw";
import guide from "../test/visuals/gallery/guide.html?raw";
import infographic from "../test/visuals/gallery/infographic.html?raw";
import lesson from "../test/visuals/gallery/lesson.html?raw";
import parts from "../test/visuals/gallery/parts.html?raw";
import type { MessagePart, WebMessage } from "../types";
import { clearReplyImageBlobs } from "./reply-image-cache";
import { ReplyAccessProvider } from "./reply-access";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

/**
 * The visual kit's design system: the gallery (one page per genre and a sheet
 * of every part) and every HTML example in the `mono-agent-visuals` guide,
 * drawn with the console's real preamble and headers, one page at a time
 * (browsers pause frames that are off screen).
 *
 * `ReplyVisual.browser.test.tsx` imports these cases, so they run in its
 * file, one after another with its own: two files full of live frames side
 * by side in one browser starve each other's frames of time.
 *
 * Screenshots are opt-in: `VITE_VISUAL_KIT_SHOTS=<absolute dir>`.
 */

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    recordVisualErrors(): Promise<void>;
    evaluateInReplyVisual(id: string, expression: string, nested?: boolean): Promise<unknown>;
    clickInReplyVisual(id: string, role: string, name: string, force?: boolean): Promise<void>;
    pressInReplyVisual(id: string, role: string, name: string, key: string, nth?: number): Promise<void>;
    pressKey(key: string): Promise<void>;
    prepareVisualKitScreenshots(height: number): Promise<void>;
    visualsGuideSource(): Promise<string>;
  }
}

const shotDirectory = import.meta.env.VITE_VISUAL_KIT_SHOTS as string | undefined;
const webkit = server.browser === "webkit";


/** The guide as installed: the template literal in `project-skills.ts`, unescaped. */
function visualsGuide(source: string): string {
  const start = source.indexOf("const VISUALS_SKILL = `") + "const VISUALS_SKILL = `".length;
  const end = source.indexOf("\n`;", start);
  return source.slice(start, end + 1).replace(/\\([\\`$])/gu, "$1");
}

const GUIDE = visualsGuide(await commands.visualsGuideSource());
const EXAMPLES = [...GUIDE.matchAll(/```html\n([\s\S]*?)```/gu)].map((match, index) => {
  // Named by the bold line just above the block.
  const before = GUIDE.slice(0, match.index).trimEnd().split("\n").at(-1) ?? "";
  const name = /\*\*(.+?)[:.]?\*\*/u.exec(before)?.[1] ?? `example ${index + 1}`;
  return [`guide: ${name}`, match[1]!] as const;
});
const GALLERY = [["infographic", infographic], ["deck", deck], ["lesson", lesson], ["guide", guide], ["parts", parts]] as const;
const PAGES: readonly (readonly [string, string])[] = [...GALLERY, ...EXAMPLES];

type Attachment = Extract<MessagePart, { readonly type: "attachment" }>;
const SIGNED = "s".repeat(43);
const later = () => String(Math.floor(Date.now() / 1000) + 600);
const idFor = (index: number) => `5b2d3c4e-9b0d-4e5f-8a7b-1c2d3e4f${String(index).padStart(4, "0")}`;
const visualUrl = (id: string) => `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/visual?expires=${later()}&token=${SIGNED}&theme=evergreen`;

function visualPart(id: string, html: string): Attachment {
  return {
    type: "attachment",
    id,
    artifactId: `artifact-${id}`,
    name: `${id.slice(-4)}.html`,
    mediaType: "text/html",
    sizeBytes: new TextEncoder().encode(html).byteLength,
    integrityId: `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`,
    contentUrl: `/api/v1/threads/thread/messages/reply/reply-attachments/${id}/content?expires=${later()}&token=${SIGNED}`,
  };
}

const question: WebMessage = {
  id: "question", threadId: "thread", role: "user", status: "complete", attachments: [],
  createdAt: "2026-12-31T09:59:50.000Z", updatedAt: "2026-12-31T09:59:50.000Z",
  parts: [{ type: "text", text: "Why did search get slower in 0.44?" }],
};

const reply = (text: string, attachments: readonly MessagePart[]): WebMessage => ({
  id: "reply", threadId: "thread", role: "assistant", status: "complete", attachments: [],
  createdAt: "2026-12-31T10:00:00.000Z", updatedAt: "2026-12-31T10:00:09.000Z", finishedAt: "2026-12-31T10:00:09.000Z",
  parts: [{ type: "text", text }, ...attachments],
});

function Harness({ message }: { readonly message: WebMessage }) {
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages: [question, message],
    convertMessage: (value) => convertWebMessage(value),
    onNew: async () => undefined,
  });
  return (
    <div className="message-column" data-testid="column" style={{ background: "var(--panel)", color: "var(--text)" }}>
      <ReplyAccessProvider refreshAttachment={async () => { throw new Error("not expected"); }}>
        <AssistantRuntimeProvider runtime={runtime}>
          <ThreadPrimitive.Root>
            <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
          </ThreadPrimitive.Root>
        </AssistantRuntimeProvider>
      </ReplyAccessProvider>
    </div>
  );
}

const readyFrames = () => [...document.querySelectorAll<HTMLIFrameElement>("iframe.reply-visual:not(.is-waiting)")];

/** One page as the only visual of an answer; resolves with its frame once ready. */
async function open(id: string, html: string, theme?: "evergreen" | "ocean" | "plum" | "terracotta"): Promise<HTMLIFrameElement> {
  await commands.recordVisualErrors();
  await commands.routeReplyVisuals({ pages: { [id]: html }, ...(theme ? { theme } : {}) });
  document.body.style.margin = "0";
  document.body.style.background = "var(--panel)";
  if (theme) document.documentElement.dataset.consoleTheme = theme;
  render(<Harness message={reply(`![Visual](reply-part:${id})`, [visualPart(id, html)])} />);
  await waitFor(() => expect(readyFrames()).toHaveLength(1), { timeout: 10_000 });
  return readyFrames()[0]!;
}

const inside = async <T,>(id: string, expression: string, nested = false): Promise<T> => await commands.evaluateInReplyVisual(id, expression, nested) as T;

interface PageState {
  readonly overflowX: number;
  readonly height: number;
  readonly innerScroll: boolean;
  readonly kit: boolean;
  readonly errors: readonly string[];
  readonly textColor: string;
}

const STATE = `(() => {
  const root = document.documentElement;
  return {
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
    height: Math.ceil(root.getBoundingClientRect().height),
    innerScroll: root.scrollHeight > root.clientHeight + 1,
    kit: document.querySelector("style[data-mono-visual-kit]") !== null,
    errors: [...(window.__monoErrors || [])],
    textColor: getComputedStyle(root).color,
  };
})()`;

/** The frame has followed the page's height and stays there for a second and a half. */
async function settled(id: string, frame: HTMLIFrameElement): Promise<PageState> {
  let state: PageState | undefined;
  await waitFor(async () => {
    state = await inside<PageState>(id, STATE);
    expect(Math.abs(frame.getBoundingClientRect().height - state.height)).toBeLessThanOrEqual(1);
  }, { timeout: 10_000 });
  const height = Math.round(frame.getBoundingClientRect().height);
  await new Promise((settle) => setTimeout(settle, 1_500));
  expect(Math.round(frame.getBoundingClientRect().height)).toBe(height);
  return await inside<PageState>(id, STATE);
}

afterEach(async () => {
  cleanup();
  clearReplyImageBlobs();
  vi.restoreAllMocks();
  localStorage.clear();
  resetDataModeSession();
  resetFigureSizes();
  delete document.documentElement.dataset.consoleTheme;
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
  if (!webkit) await commands.emulateForcedColors(null);
});

describe("the guide's examples", { timeout: 30_000 }, () => {
  it("has an HTML example for every use case, each short enough to copy", () => {
    expect(EXAMPLES.length).toBeGreaterThanOrEqual(2);
    for (const [name, html] of EXAMPLES) expect([name, html.split("\n").length <= 60]).toEqual([name, true]);
  });
});

describe("every gallery page and guide example", { timeout: 30_000 }, () => {
  const sizes = webkit ? [[320, "dark"], [390, "light"]] as const : [[320, "light"], [320, "dark"], [816, "light"], [816, "dark"]] as const;
  it.each(PAGES.map(([name], index) => [name, index] as const))("%s fills its width without scrolling sideways, in light and dark, at one settled height", async (name, index) => {
    const html = PAGES[index]![1];
    for (const [width, scheme] of sizes) {
      await page.viewport(width === 816 ? 1440 : width, 1000);
      await commands.emulateColorScheme(scheme);
      const id = idFor(index);
      const frame = await open(id, html);
      const state = await settled(id, frame);
      const label = `${name} at ${width}px ${scheme}`;
      expect([label, state.overflowX]).toEqual([label, 0]);
      expect([label, state.innerScroll]).toEqual([label, false]);
      expect([label, state.kit]).toEqual([label, true]);
      expect([label, state.errors]).toEqual([label, []]);
      const [red] = state.textColor.match(/\d+/gu)!.map(Number);
      expect([label, scheme === "dark" ? red! > 200 : red! < 60]).toEqual([label, true]);
      if (width === 816) expect(Math.round(frame.getBoundingClientRect().width)).toBe(824);
      cleanup();
    }
  }, 60_000);
});

describe("tones and emphasis", { timeout: 30_000 }, () => {
  it.each(["evergreen", "ocean", "plum", "terracotta"] as const)("follow the %s accent in light and dark", async (theme) => {
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      const id = idFor(40);
      await open(id, parts, theme);
      const colours = await inside<Record<string, string>>(id, `(() => {
        const probe = document.createElement("i");
        document.body.append(probe);
        const rgb = (value) => { probe.style.color = value; return getComputedStyle(probe).color; };
        return {
          hot: getComputedStyle(document.querySelector(".compare > .hot")).backgroundColor,
          accentSoft: rgb("var(--accent-soft)"),
          flowBorder: getComputedStyle(document.querySelector(".flow > .hot")).borderTopColor,
          accent: rgb("var(--accent)"),
          callout: getComputedStyle(document.querySelector(".callout")).backgroundColor,
          badCallout: getComputedStyle(document.querySelector(".callout.bad")).backgroundColor,
          tab: getComputedStyle(document.querySelector("[role=tab][aria-selected=true]")).borderBottomColor,
        };
      })()`);
      const tokens = visualTokens(theme, scheme);
      const hex = (value: string) => `rgb(${[1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16)).join(", ")})`;
      expect(colours.accentSoft).toBe(hex(tokens["--accent-soft"]));
      expect(colours.accent).toBe(hex(tokens["--accent"]));
      expect(colours.hot).toBe(colours.accentSoft);
      expect(colours.flowBorder).toBe(colours.accent);
      expect(colours.tab).toBe(colours.accent);
      // Soft fills are the tone mixed into transparency, never a fixed colour.
      expect(colours.callout).toMatch(/^(?:rgba|color)\(/u);
      expect(colours.callout).not.toBe(colours.badCallout);
      cleanup();
    }
  });
});

const TABS = `<div class="tabs">
  <section data-tab="Monthly"><p>Monthly cost is 40 credits.</p></section>
  <section data-tab="Yearly"><p>Yearly cost is 400 credits.</p><p>Two months free.</p><p>Billed once.</p></section>
  <section data-tab="Team"><p>Team cost is 90 credits a seat.</p></section>
</div><p id="after">After the tabs.</p>`;
const STEPPER = `<div class="stepper">
  <section><h3>Measure</h3><p>Replay a week of traffic.</p></section>
  <section><h3>Compare</h3><p>Per endpoint.</p><p>Per build.</p><p>Per hour.</p></section>
  <section><h3>Decide</h3><p>Pick the fix.</p></section>
</div><label for="r">Rate <output>1</output></label><input id="r" type="range">`;
const QUIZ = `<div class="quiz"><p>Which runs first?</p><button>Ranking</button><button data-right>The cache lookup</button><button>Neither</button><p class="why">A hit skips ranking.</p></div>
<div class="quiz"><p>Is the cache keyed by text?</p><button data-right>Yes</button><button>No</button><p class="why">Same words, same key.</p></div>`;

const TABS_STATE = `(() => {
  const tabs = [...document.querySelectorAll("[role=tab]")];
  const panels = [...document.querySelectorAll(".tabs > section")];
  return {
    names: tabs.map((tab) => tab.textContent),
    selected: tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true"),
    tabIndex: tabs.map((tab) => tab.tabIndex),
    focused: tabs.indexOf(document.activeElement),
    visible: panels.map((panel) => getComputedStyle(panel).visibility === "visible" && !panel.inert),
    labelled: panels.every((panel, at) => panel.getAttribute("role") === "tabpanel" && panel.getAttribute("aria-labelledby") === tabs[at].id && tabs[at].getAttribute("aria-controls") === panel.id),
    height: Math.ceil(document.documentElement.getBoundingClientRect().height),
    target: Math.min(...tabs.map((tab) => tab.getBoundingClientRect().height)),
  };
})()`;

describe("tabs", { timeout: 30_000 }, () => {
  it("switch by pointer and by arrow keys, Home and End, without changing the page's height", async () => {
    const id = idFor(50);
    const frame = await open(id, TABS);
    await settled(id, frame);
    type Tabs = { names: string[]; selected: number; tabIndex: number[]; focused: number; visible: boolean[]; labelled: boolean; height: number; target: number };
    const first = await inside<Tabs>(id, TABS_STATE);
    // A thumb-sized target on a touch screen.
    expect(first.target).toBeGreaterThanOrEqual(webkit ? 44 : 36);
    expect(first).toMatchObject({ names: ["Monthly", "Yearly", "Team"], selected: 0, tabIndex: [0, -1, -1], visible: [true, false, false], labelled: true });
    const height = Math.round(frame.getBoundingClientRect().height);
    await commands.clickInReplyVisual(id, "tab", "Team");
    expect(await inside<Tabs>(id, TABS_STATE)).toMatchObject({ selected: 2, tabIndex: [-1, -1, 0], visible: [false, false, true] });
    await commands.pressInReplyVisual(id, "tab", "Team", "ArrowRight");
    expect(await inside<Tabs>(id, TABS_STATE)).toMatchObject({ selected: 0, focused: 0, visible: [true, false, false] });
    await commands.pressKey("ArrowLeft");
    expect(await inside<Tabs>(id, TABS_STATE)).toMatchObject({ selected: 2, focused: 2 });
    await commands.pressKey("Home");
    expect(await inside<Tabs>(id, TABS_STATE)).toMatchObject({ selected: 0, focused: 0 });
    await commands.pressKey("End");
    expect(await inside<Tabs>(id, TABS_STATE)).toMatchObject({ selected: 2, focused: 2 });
    // Tab leaves the tab list for the open panel.
    await commands.pressKey("Tab");
    expect(await inside<string>(id, "document.activeElement.getAttribute('role')")).toBe("tabpanel");
    // The tallest panel sets the height, whichever is open: nothing moves.
    expect(Math.round(frame.getBoundingClientRect().height)).toBe(height);
    expect((await inside<PageState>(id, STATE)).innerScroll).toBe(false);
  });
});

const STEPPER_STATE = `(() => {
  const panels = [...document.querySelectorAll(".stepper > section")];
  const bar = document.querySelector("[data-kit-bar]");
  return {
    shown: panels.findIndex((panel) => !panel.inert && getComputedStyle(panel).visibility === "visible"),
    hidden: panels.filter((panel) => panel.inert && getComputedStyle(panel).visibility === "hidden").length,
    count: bar.querySelector("[role=status]").textContent,
    back: bar.querySelector("button").getAttribute("aria-disabled"),
    next: bar.querySelector("button:last-child").getAttribute("aria-disabled"),
  };
})()`;

describe("stepper", { timeout: 30_000 }, () => {
  it("steps by buttons and arrow keys, says where it is, and stops at both ends", async () => {
    const id = idFor(51);
    const frame = await open(id, STEPPER);
    await settled(id, frame);
    const height = Math.round(frame.getBoundingClientRect().height);
    type Steps = { shown: number; hidden: number; count: string; back: string; next: string };
    expect(await inside<Steps>(id, STEPPER_STATE)).toEqual({ shown: 0, hidden: 2, count: "1 of 3", back: "true", next: "false" });
    await commands.clickInReplyVisual(id, "button", "Back", true);
    expect((await inside<Steps>(id, STEPPER_STATE)).count).toBe("1 of 3");
    await commands.clickInReplyVisual(id, "button", "Next");
    expect(await inside<Steps>(id, STEPPER_STATE)).toEqual({ shown: 1, hidden: 2, count: "2 of 3", back: "false", next: "false" });
    await commands.pressInReplyVisual(id, "button", "Next", "ArrowRight");
    expect(await inside<Steps>(id, STEPPER_STATE)).toMatchObject({ shown: 2, count: "3 of 3", next: "true" });
    await commands.pressKey("Enter");
    expect((await inside<Steps>(id, STEPPER_STATE)).count).toBe("3 of 3");
    await commands.pressKey("ArrowLeft");
    expect((await inside<Steps>(id, STEPPER_STATE)).count).toBe("2 of 3");
    // Arrow keys on a slider stay the slider's.
    await commands.pressInReplyVisual(id, "slider", "Rate", "ArrowRight");
    expect((await inside<Steps>(id, STEPPER_STATE)).count).toBe("2 of 3");
    expect(Math.round(frame.getBoundingClientRect().height)).toBe(height);
    expect((await inside<PageState>(id, STATE)).innerScroll).toBe(false);
  });
});

const QUIZ_STATE = `[...document.querySelectorAll(".quiz")].map((quiz) => ({
  result: quiz.querySelector("[role=status]").textContent,
  why: getComputedStyle(quiz.querySelector(".why")).display !== "none",
  locked: [...quiz.querySelectorAll("button")].every((button) => button.getAttribute("aria-disabled") === "true"),
  marks: [...quiz.querySelectorAll("button")].map((button) => getComputedStyle(button, "::before").content),
  group: quiz.getAttribute("role") === "group" && document.getElementById(quiz.getAttribute("aria-labelledby")).textContent,
}))`;

describe("quiz", { timeout: 30_000 }, () => {
  it("marks a choice in words and colour, shows the answer and the reason, by pointer and by keyboard", async () => {
    const id = idFor(52);
    const frame = await open(id, QUIZ);
    await settled(id, frame);
    type Quiz = { result: string; why: boolean; locked: boolean; marks: string[]; group: string };
    const [before] = await inside<Quiz[]>(id, QUIZ_STATE);
    expect(before).toMatchObject({ result: "", why: false, locked: false, group: "Which runs first?" });
    await commands.clickInReplyVisual(id, "button", "Ranking");
    const [wrong] = await inside<Quiz[]>(id, QUIZ_STATE);
    expect(wrong).toMatchObject({ result: "Not quite. The answer is The cache lookup.", why: true, locked: true });
    expect(wrong!.marks.map((mark) => mark.replace(/\s*\/.*$/u, ""))).toEqual(['"✕"', '"✓"', "none"]);
    // Answered once: another choice changes nothing.
    await commands.clickInReplyVisual(id, "button", "Neither", true);
    expect((await inside<Quiz[]>(id, QUIZ_STATE))[0]!.result).toBe("Not quite. The answer is The cache lookup.");
    await commands.pressInReplyVisual(id, "button", "Yes", "Enter");
    expect((await inside<Quiz[]>(id, QUIZ_STATE))[1]).toMatchObject({ result: "Right.", why: true, locked: true });
    // The reasons made the page taller; the frame followed, with no scrollbar inside.
    const state = await settled(id, frame);
    expect(state.innerScroll).toBe(false);
  }, 30_000);
});

const ENHANCED = `({
  kit: document.querySelectorAll("[data-kit]").length,
  added: document.querySelectorAll("[role=tablist], [data-kit-bar], .quiz > [role=status]").length,
  inert: document.querySelectorAll("[inert]").length,
  hidden: document.querySelectorAll(".why[hidden]").length,
})`;

describe("what the behaviours leave alone", { timeout: 30_000 }, () => {
  it("does nothing in a whole document", async () => {
    const id = idFor(53);
    const html = `<!doctype html><html lang="en"><head><title>Own page</title></head><body>${TABS}${STEPPER}${QUIZ}</body></html>`;
    const frame = await open(id, html);
    await settled(id, frame);
    expect(await inside(id, ENHANCED)).toEqual({ kit: 0, added: 0, inert: 0, hidden: 0 });
  });

  it("does nothing on other markup that happens to use the same class names", async () => {
    const id = idFor(54);
    const html = [
      `<div class="tabs"><div data-tab="A">A</div><div data-tab="B">B</div></div>`,
      `<div class="tabs"><section data-tab="A">A</section><section>B</section></div>`,
      `<div class="stepper"><section>Only one</section></div>`,
      `<div class="stepper"><h3>Heading</h3><section>One</section><section>Two</section></div>`,
      `<div class="quiz"><p>No right answer</p><button>A</button><button>B</button><p class="why">Why</p></div>`,
    ].join("\n");
    const frame = await open(id, html);
    await settled(id, frame);
    expect(await inside(id, ENHANCED)).toEqual({ kit: 0, added: 0, inert: 0, hidden: 0 });
  });

  it("gives a page nested in a visual the same behaviours", async () => {
    const id = idFor(55);
    const html = `<p>Outer</p><iframe srcdoc="${TABS.replaceAll("\"", "&quot;")}"></iframe>`;
    const frame = await open(id, html);
    await settled(id, frame);
    await waitFor(async () => {
      expect(await inside(id, `document.querySelectorAll("[role=tab]").length`, true)).toBe(3);
    });
  });
});

describe("the PDF export's paper frame", { timeout: 30_000 }, () => {
  it("keeps every panel, step and answer on the page, stacked, with tab names as headings", async () => {
    const id = idFor(56);
    await commands.recordVisualErrors();
    await page.viewport(680, 1000);
    const html = `${TABS}${STEPPER}${QUIZ}<iframe srcdoc="${STEPPER.replaceAll("\"", "&quot;")}"></iframe>`;
    await commands.routeReplyVisuals({ pages: { [id]: html } });
    const paper = document.createElement("iframe");
    paper.name = "mono-visual-paper";
    paper.setAttribute("sandbox", "allow-scripts");
    paper.style.cssText = "display:block;width:640px;height:200px;border:0";
    const heights: number[] = [];
    const listen = (event: MessageEvent) => {
      if (event.source === paper.contentWindow && event.data?.type === "size") {
        heights.push(event.data.height as number);
        paper.style.height = `${event.data.height}px`;
      }
    };
    addEventListener("message", listen);
    paper.src = visualUrl(id);
    document.body.append(paper);
    try {
      await waitFor(async () => expect(await inside(id, "document.readyState")).toBe("complete"), { timeout: 10_000 });
      await new Promise((settle) => setTimeout(settle, 1_000));
      expect(await inside(id, ENHANCED)).toEqual({ kit: 0, added: 0, inert: 0, hidden: 0 });
      const stacked = await inside<{ labels: string[]; steps: number[]; why: boolean }>(id, `({
        labels: [...document.querySelectorAll(".tabs > section")].map((panel) => getComputedStyle(panel, "::before").content),
        steps: [...document.querySelectorAll(".stepper > section")].map((panel) => Math.round(panel.getBoundingClientRect().top)),
        why: getComputedStyle(document.querySelector(".why")).display !== "none",
      })`);
      const nested = await inside<{ kit: number; steps: number }>(id, `({ kit: document.querySelectorAll("[data-kit]").length, steps: document.querySelectorAll(".stepper > section").length })`, true);
      expect(stacked.labels).toEqual(['"Monthly"', '"Yearly"', '"Team"']);
      expect(stacked.steps).toEqual([...stacked.steps].sort((a, b) => a - b));
      expect(new Set(stacked.steps).size).toBe(3);
      expect(stacked.why).toBe(true);
      expect(nested).toEqual({ kit: 0, steps: 3 });
      expect(heights.at(-1)).toBe((await inside<PageState>(id, STATE)).height);
      expect((await inside<PageState>(id, STATE)).errors).toEqual([]);
    } finally {
      removeEventListener("message", listen);
      paper.remove();
    }
  });
});

describe("motion and forced colours", { timeout: 30_000 }, () => {
  it("animates a bar's change briefly, and not at all with reduced motion", async () => {
    const id = idFor(57);
    const html = `<ul class="bars" style="--max:10"><li style="--v:2"><span>A</span><b>2</b></li></ul><div class="parts"><i style="--v:2"></i><i class="dim" style="--v:8"></i></div>`;
    const read = `[getComputedStyle(document.querySelector(".bars li"), "::after").transitionDuration, getComputedStyle(document.querySelector(".parts > i")).transitionDuration]`;
    await settled(id, await open(id, html));
    expect(await inside(id, read)).toEqual(["0.2s", "0.2s"]);
    cleanup();
    await commands.emulateReducedMotion("reduce");
    await settled(id, await open(id, html));
    expect(await inside(id, read)).toEqual(["0.001s", "0.001s"]);
  });

  it.skipIf(webkit)("keeps emphasis and parts visible with forced colours", async () => {
    await commands.emulateForcedColors("active");
    const id = idFor(58);
    const frame = await open(id, parts);
    const state = await settled(id, frame);
    expect(state.overflowX).toBe(0);
    const borders = await inside<string[]>(id, `[".compare > .hot", ".parts > i", ".mark"].map((selector) => {
      const element = document.querySelector(selector);
      const style = getComputedStyle(element, selector === ".parts > i" ? "::before" : null);
      return style.borderTopStyle + " " + style.outlineStyle;
    })`);
    expect(borders).toEqual(["solid solid", "solid none", "solid none"]);
  });
});

describe.runIf(shotDirectory !== undefined && !webkit)("gallery screenshots", { timeout: 120_000 }, () => {
  const file = (name: string) => name.replace(/^guide: /u, "example-").replace(/\W+/gu, "-").replace(/-$/u, "").toLowerCase();
  it.each(PAGES.map(([name], index) => [name, index] as const))("captures %s at 390 and 816px, light and dark", async (name, index) => {
    for (const [viewport, width] of [[390, 390], [1440, 816]] as const) {
      for (const scheme of index < GALLERY.length ? ["light", "dark"] as const : ["light"] as const) {
        await commands.prepareVisualKitScreenshots(6000);
        await page.viewport(viewport, 5800);
        await commands.emulateColorScheme(scheme);
        const id = idFor(60 + index);
        const frame = await open(id, PAGES[index]![1]);
        await settled(id, frame);
        await commands.parkPointer();
        const figure = frame.closest<HTMLElement>(".reply-visual-figure") ?? frame;
        await page.screenshot({ path: `${shotDirectory}/${file(name)}-${width}-${scheme}.png`, element: figure });
        cleanup();
      }
    }
  }, 120_000);
});

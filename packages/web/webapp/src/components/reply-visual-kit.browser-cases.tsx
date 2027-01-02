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

/** The guide as installed, core and references: the template literals in `project-skills.ts`, unescaped. */
function visualsGuide(source: string): string {
  const start = source.indexOf("const VISUALS_SKILL = `");
  const end = source.indexOf("// End of the visuals guide.", start);
  if (start < 0 || end < 0) throw new Error("The visuals guide moved in project-skills.ts");
  return source.slice(start, end).replace(/\\([\\`$])/gu, "$1");
}

const GUIDE = visualsGuide(await commands.visualsGuideSource());
/** Where each reference file starts in the guide: everything before the first is the core. */
const REFERENCE_FILES = [...GUIDE.matchAll(/^ {2}"(references\/[\w-]+\.md)": `/gmu)].map((match) => [match[1]!, match.index] as const);
const fileAt = (at: number) => REFERENCE_FILES.filter(([, start]) => start < at).at(-1)?.[0] ?? "SKILL.md";
const EXAMPLE_BLOCKS = [...GUIDE.matchAll(/```html\n([\s\S]*?)```/gu)];
const EXAMPLE_FILES = EXAMPLE_BLOCKS.map((match) => fileAt(match.index));
const EXAMPLES = EXAMPLE_BLOCKS.map((match, index) => {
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
async function open(id: string, html: string, theme?: "evergreen" | "ocean" | "plum" | "terracotta", busyAfterMs?: number): Promise<HTMLIFrameElement> {
  await commands.recordVisualErrors();
  await commands.routeReplyVisuals({ pages: { [id]: html }, ...(theme ? { theme } : {}), ...(busyAfterMs ? { busyAfterMs } : {}) });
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

/**
 * The one page nested in a visual is parsed, enhanced and loaded, and its frame fits it. Its page reports
 * its height after the visual's own is ready, so on a slow machine the visual grows once more then: wait for
 * that before asking whether the visual's height has settled.
 */
async function nestedReady(id: string): Promise<void> {
  await waitFor(async () => {
    const inner = await inside<{ state: string; height: number }>(id, `({ state: document.readyState, height: Math.ceil(document.documentElement.getBoundingClientRect().height) })`, true);
    const box = await inside<number>(id, `Math.round(document.querySelector("iframe").getBoundingClientRect().height)`);
    expect(inner.state).toBe("complete");
    expect(Math.abs(box - inner.height)).toBeLessThanOrEqual(1);
  }, { timeout: 10_000 });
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
    // Two in the core and at least one in each of the five references: no file may lose all of its own.
    const references = ["data-visual", "infographic", "deck", "lesson", "interactive-guide"].map((name) => `references/${name}.md`);
    expect(REFERENCE_FILES.map(([file]) => file)).toEqual(references);
    for (const file of ["SKILL.md", ...references]) {
      const count = EXAMPLE_FILES.filter((each) => each === file).length;
      expect([file, count >= (file === "SKILL.md" ? 2 : 1)]).toEqual([file, true]);
    }
    expect(EXAMPLES.length).toBeGreaterThanOrEqual(9);
    for (const [name, html] of EXAMPLES) expect([name, html.split("\n").length <= 60]).toEqual([name, true]);
  });
});

describe("what the gallery pages say", { timeout: 30_000 }, () => {
  it("names the parts sheet's tab set by its own label", async () => {
    const id = idFor(84);
    await settled(id, await open(id, parts));
    expect(await inside(id, `document.querySelector("[role=tablist]").getAttribute("aria-label")`)).toBe("Search in 0.44");
  });

  it("keeps the guide page's hint and takeaway true for the miss cost chosen", async () => {
    const id = idFor(85);
    await settled(id, await open(id, guide));
    const read = `["now", "hint-text", "takeaway-text"].map((name) => document.getElementById(name).textContent)`;
    const [before, hint, takeaway] = await inside<string[]>(id, read);
    expect(before).toContain("338 ms");
    expect(hint).toContain("Drag to 71%");
    expect(takeaway).toContain("With Rank v2");
    await commands.clickInReplyVisual(id, "button", "Rank v1, 210 ms");
    const [after, faster, holds] = await inside<string[]>(id, read);
    // 12% of 30 ms and 88% of 210 ms: under the 200 ms target already.
    expect(after).toContain("188 ms");
    expect(faster).toContain("under the target even at today's 12%");
    expect(holds).toContain("above about 6%");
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
  <section><h3>Compare</h3><p>Per endpoint.</p><p>Per build.</p><label for="r">Rate <output>1</output></label><input id="r" type="range" min="0" max="10" value="5"></section>
  <section><h3>Decide</h3><p>Pick the fix.</p></section>
</div>`;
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
    tops: panels.map((panel) => Math.round(panel.getBoundingClientRect().top)),
  };
})()`;

describe("tabs", { timeout: 30_000 }, () => {
  it("switch by pointer and by arrow keys, Home and End, without changing the page's height", async () => {
    const id = idFor(50);
    const frame = await open(id, TABS);
    await settled(id, frame);
    type Tabs = { names: string[]; selected: number; tabIndex: number[]; focused: number; visible: boolean[]; labelled: boolean; height: number; target: number; tops: number[] };
    const first = await inside<Tabs>(id, TABS_STATE);
    // A thumb-sized target on a touch screen.
    expect(first.target).toBeGreaterThanOrEqual(webkit ? 44 : 36);
    expect(first).toMatchObject({ names: ["Monthly", "Yearly", "Team"], selected: 0, tabIndex: [0, -1, -1], visible: [true, false, false], labelled: true });
    // Every panel starts where the first does: none keeps the stacked page's spacing.
    expect(new Set(first.tops).size).toBe(1);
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
    // Arrow keys on a slider inside the open step stay the slider's.
    await commands.pressInReplyVisual(id, "slider", "Rate", "ArrowRight");
    expect((await inside<Steps>(id, STEPPER_STATE)).count).toBe("2 of 3");
    expect(await inside(id, `document.getElementById("r").value`)).toBe("6");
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
  kit: document.querySelectorAll("[data-kit-as]:not([data-kit-as=stacked])").length,
  stacked: document.querySelectorAll("[data-kit-as=stacked]").length,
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
    expect(await inside(id, ENHANCED)).toEqual({ kit: 0, stacked: 0, added: 0, inert: 0, hidden: 0 });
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
    expect(await inside(id, ENHANCED)).toEqual({ kit: 0, stacked: 0, added: 0, inert: 0, hidden: 0 });
  });

  it("gives a page nested in a visual the same behaviours", async () => {
    const id = idFor(55);
    const html = `<p>Outer</p><iframe srcdoc="${TABS.replaceAll("\"", "&quot;")}"></iframe>`;
    const frame = await open(id, html);
    await nestedReady(id);
    expect(await inside(id, `document.querySelectorAll("[role=tab]").length`, true)).toBe(3);
    await settled(id, frame);
  });
});

describe("behaviours on awkward pages", { timeout: 30_000 }, () => {
  it("moves focus out of a step that is leaving, to the button that moved on", async () => {
    const id = idFor(70);
    const html = `<div class="stepper"><section><p>One</p><button type="button">Inside</button></section><section><p>Two</p></section><section><p>Three</p></section></div>`;
    await settled(id, await open(id, html));
    await commands.pressInReplyVisual(id, "button", "Inside", "ArrowRight");
    const moved = await inside<{ count: string; focused: string; inert: boolean }>(id, `({
      count: document.querySelector("[data-kit-bar] [role=status]").textContent,
      focused: document.activeElement.textContent,
      inert: document.activeElement.closest("[inert]") !== null,
    })`);
    expect(moved).toEqual({ count: "2 of 3", focused: "Next", inert: false });
    // The keyboard carries on from there.
    await commands.pressKey("ArrowRight");
    expect(await inside(id, `document.querySelector("[data-kit-bar] [role=status]").textContent`)).toBe("3 of 3");
  });

  it("makes unique ids, names the tab list, skips blank tab names and forms, and keeps going after a bad container", async () => {
    const id = idFor(71);
    const html = [
      `<p id="mono-kit-1">An author's own id.</p>`,
      `<form class="tabs"><input name="children"><input name="hasAttribute"><input name="localName"></form>`,
      `<form class="quiz"><input name="children"><button data-right>Yes</button></form>`,
      `<h3>Plans</h3>`,
      `<div class="tabs"><section data-tab="A"><p>a</p></section><section data-tab="B" id="twice"><p>b</p></section></div>`,
      `<p id="twice">Same id as a panel.</p>`,
      `<div class="tabs"><section data-tab="X">x</section><section data-tab=" ">blank</section></div>`,
      `<div class="stepper"><section>1</section><section>2</section></div>`,
      `<div class="quiz"><p>Pick</p><button data-right>Yes</button><button>No</button></div>`,
    ].join("\n");
    await settled(id, await open(id, html));
    const result = await inside<Record<string, unknown>>(id, `(() => {
      const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
      const list = document.querySelector("[role=tablist]");
      const tabs = [...list.querySelectorAll("[role=tab]")];
      return {
        duplicates: ids.filter((value, at) => ids.indexOf(value) !== at),
        lists: document.querySelectorAll("[role=tablist]").length,
        name: list.getAttribute("aria-labelledby") && document.getElementById(list.getAttribute("aria-labelledby")).textContent,
        controls: tabs.map((tab) => tab.getAttribute("aria-controls") && document.getElementById(tab.getAttribute("aria-controls")).getAttribute("data-tab")),
        forms: document.querySelectorAll("form[data-kit-as]").length,
        blank: document.querySelectorAll(".tabs[data-kit-as]").length,
        stepper: document.querySelector(".stepper").getAttribute("data-kit-as"),
        quiz: document.querySelector("div.quiz").getAttribute("data-kit-as"),
        widths: tabs.map((tab) => Math.round(tab.getBoundingClientRect().width)),
        errors: [...(window.__monoErrors || [])],
      };
    })()`);
    expect(result).toMatchObject({
      // The author's duplicate "twice" stays as written; nothing the kit made adds to it.
      duplicates: ["twice"], lists: 1, name: "Plans", controls: ["A", null], forms: 0, blank: 1, stepper: "stepper", quiz: "quiz", errors: [],
    });
    // A one-letter tab is still a thumb-sized target on a touch screen.
    for (const width of result.widths as number[]) expect(width).toBeGreaterThanOrEqual(webkit ? 44 : 1);
  });

  it("leaves what the page adds later in the normal order, below the open panel", async () => {
    const id = idFor(72);
    const html = `${TABS}${STEPPER}<script>addEventListener("load", () => {
      for (const box of document.querySelectorAll(".tabs, .stepper")) box.append(Object.assign(document.createElement("p"), { className: "late", textContent: "Added later" }));
    });</script>`;
    await settled(id, await open(id, html));
    const boxes = await inside<{ late: number; panel: number; visible: boolean }[]>(id, `[...document.querySelectorAll(".tabs, .stepper")].map((box) => ({
      late: box.querySelector(".late").getBoundingClientRect().top,
      panel: Math.max(...[...box.querySelectorAll(":scope > section")].map((panel) => panel.getBoundingClientRect().bottom)),
      visible: getComputedStyle(box.querySelector(".late")).visibility === "visible",
    }))`);
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(box.visible).toBe(true);
      expect(box.late).toBeGreaterThanOrEqual(box.panel);
    }
  });

  it("reveals only the reasons it hid, never one the page hid", async () => {
    const id = idFor(77);
    const html = `<div class="quiz"><p>Pick</p><button data-right>Yes</button><button>No</button><p class="why" id="shown">Shown after.</p><p class="why" hidden id="draft">A draft.</p><p class="why" hidden="until-found" id="found">Found by search.</p></div>`;
    await settled(id, await open(id, html));
    const read = `["shown", "draft", "found"].map((name) => document.getElementById(name).getAttribute("hidden"))`;
    expect(await inside(id, read)).toEqual(["", "", "until-found"]);
    await commands.clickInReplyVisual(id, "button", "Yes");
    expect(await inside(id, read)).toEqual([null, "", "until-found"]);
  });

  it("lets a copy of a panel, open or closed, after the panels or between them, follow in the normal order like anything added later", async () => {
    const id = idFor(78);
    const html = `${TABS}${STEPPER}<script>addEventListener("load", () => {
      for (const box of document.querySelectorAll(".tabs, .stepper")) {
        const [open, closed] = box.querySelectorAll(":scope > section");
        for (const [panel, name] of [[open, "open"], [closed, "closed"], [closed, "between"]]) {
          const copy = panel.cloneNode(true);
          copy.classList.add("copy-" + name);
          copy.firstElementChild.textContent = "A copy";
          if (name === "between") box.insertBefore(copy, closed);
          else box.append(copy);
        }
      }
    });</script>`;
    // The frame follows the page with its copies: each was the page's own before the host script measured it.
    await settled(id, await open(id, html));
    const boxes = await inside<{ copies: Record<string, unknown>[]; panel: number }[]>(id, `[...document.querySelectorAll(".tabs, .stepper")].map((box) => ({
      panel: Math.max(...[...box.querySelectorAll(":scope > [data-kit-panel]")].map((panel) => panel.getBoundingClientRect().bottom)),
      copies: [...box.querySelectorAll(":scope > [class^=copy-]")].map((copy) => ({
        name: copy.className,
        top: copy.getBoundingClientRect().top,
        marked: copy.hasAttribute("data-kit-panel"),
        inert: copy.closest("[inert]") !== null,
        visible: getComputedStyle(copy).visibility === "visible",
        role: copy.getAttribute("role"),
        madeId: copy.id.startsWith("mono-kit-"),
      })),
    }))`);
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(box.copies.map((copy) => copy.name)).toEqual(["copy-between", "copy-open", "copy-closed"]);
      for (const copy of box.copies) {
        expect(copy).toMatchObject({ marked: false, inert: false, visible: true, role: null, madeId: false });
        expect(copy.top as number).toBeGreaterThanOrEqual(box.panel);
      }
    }
  });

  it("makes every button it makes or takes as a choice type=button, so a page's own form is never submitted", async () => {
    const id = idFor(80);
    const html = `<form id="outer">${TABS}${STEPPER}<div class="quiz"><p>Pick</p><button data-right>Yes</button><button type="submit">No</button></div></form>`;
    await settled(id, await open(id, html));
    const before = await inside<{ types: string[][]; kinds: string[] }>(id, `(() => {
      window.__samePage = true;
      return {
        types: [...document.querySelectorAll("#outer button")].map((button) => [button.textContent, button.type]),
        kinds: [...document.querySelectorAll("[data-kit-as]")].map((box) => box.getAttribute("data-kit-as")),
      };
    })()`);
    expect(before.kinds).toEqual(["tabs", "stepper", "quiz"]);
    expect(before.types).toEqual(["Monthly", "Yearly", "Team", "Back", "Next", "Yes", "No"].map((name) => [name, "button"]));
    await commands.clickInReplyVisual(id, "button", "No");
    expect(await inside(id, `[document.querySelector(".quiz [role=status]").textContent, window.__samePage === true]`))
      .toEqual(["Not quite. The answer is Yes.", true]);
  });

  it("tells the console a page whose only controls the kit made has controls, so its frame is a tab stop", async () => {
    const id = idFor(81);
    // The kit makes its controls before the host script reports whether the page has any.
    const frame = await open(id, TABS);
    await settled(id, frame);
    expect(await inside(id, `document.querySelectorAll("[role=tab]").length`)).toBe(3);
    expect(frame.tabIndex).toBe(0);
    cleanup();
    // The same markup left alone has none: the frame stays out of the tab order.
    const off = idFor(82);
    const plain = await open(off, TABS.replace(`class="tabs"`, `class="tabs" data-kit="off"`));
    await settled(off, plain);
    expect(plain.tabIndex).toBe(-1);
  });

  it("keeps the id it gave a quiz's question when the page moves the question", async () => {
    const id = idFor(86);
    const html = `<div class="quiz"><p>Which runs first?</p><button data-right>The cache lookup</button><button>Ranking</button></div><script>addEventListener("load", () => {
      const quiz = document.querySelector(".quiz");
      quiz.append(quiz.querySelector("p"));
    });</script>`;
    await settled(id, await open(id, html));
    expect(await inside(id, `(() => {
      const quiz = document.querySelector(".quiz");
      const label = document.getElementById(quiz.getAttribute("aria-labelledby"));
      return [quiz.lastElementChild === label, label && label.textContent];
    })()`)).toEqual([true, "Which runs first?"]);
  });

  it("cleans a copied panel added together with a form whose controls shadow what the clean-up reads", async () => {
    const id = idFor(87);
    const html = `${TABS}<script>addEventListener("load", () => {
      const box = document.querySelector(".tabs");
      const form = document.createElement("form");
      form.innerHTML = ["hasAttribute", "removeAttribute", "id", "matches", "querySelectorAll", "nodeType", "localName"].map((name) => '<input name="' + name + '" aria-label="' + name + '">').join("");
      const copy = box.querySelectorAll(":scope > section")[1].cloneNode(true);
      copy.classList.add("copy");
      box.append(form, copy);
    });</script>`;
    const state = await settled(id, await open(id, html));
    expect(state.errors).toEqual([]);
    expect(await inside(id, `(() => {
      const copy = document.querySelector(".tabs > .copy");
      return { marked: copy.hasAttribute("data-kit-panel"), inert: copy.inert, role: copy.getAttribute("role"), visible: getComputedStyle(copy).visibility, form: document.querySelectorAll(".tabs > form").length };
    })()`)).toEqual({ marked: false, inert: false, role: null, visible: "visible", form: 1 });
  });

  it("cleans a copy the page adds to a widget it holds out of the document for a while", async () => {
    const id = idFor(98);
    const html = `${TABS}${STEPPER}<script>addEventListener("load", () => {
      const boxes = [...document.querySelectorAll(".tabs, .stepper")];
      for (const box of boxes) box.remove();
      // A task later: the removal has been delivered, and nothing in the document watches the parked widget.
      setTimeout(() => {
        for (const box of boxes) {
          const copy = box.querySelector(":scope > section[inert]").cloneNode(true);
          copy.classList.add("copy");
          box.append(copy);
          document.body.append(box);
        }
      }, 50);
    });</script>`;
    const frame = await open(id, html);
    await waitFor(async () => expect(await inside(id, `document.querySelectorAll("body > :is(.tabs, .stepper) > .copy").length`)).toBe(2));
    await settled(id, frame);
    const boxes = await inside<Record<string, unknown>[]>(id, `[...document.querySelectorAll(".tabs, .stepper")].map((box) => {
      const copy = box.querySelector(":scope > .copy");
      // The ids the kit made: an id the page wrote on what it copied is the page's to repeat.
      const ids = [...document.querySelectorAll("[id^=mono-kit-]")].map((element) => element.id);
      return {
        marked: copy.hasAttribute("data-kit-panel"), inert: copy.inert, role: copy.getAttribute("role"),
        visible: getComputedStyle(copy).visibility, madeId: copy.id.startsWith("mono-kit-"),
        below: copy.getBoundingClientRect().top >= Math.max(...[...box.querySelectorAll(":scope > [data-kit-panel]")].map((panel) => panel.getBoundingClientRect().bottom)),
        duplicates: ids.filter((value, at) => ids.indexOf(value) !== at),
      };
    })`);
    const own = { marked: false, inert: false, role: null, visible: "visible", madeId: false, below: true, duplicates: [] };
    expect(boxes).toEqual([own, own]);
  });

  it("treats a stepper or a tab set that also carries the class quiz as what its sections make it", async () => {
    const id = idFor(102);
    const widget = (kind: "tabs" | "stepper", classes: string) => `<div class="${classes}">${["A", "B"].map((name) =>
      `<section${kind === "tabs" ? ` data-tab="${name}"` : ""}><p>Panel ${name}</p>${name === "B" ? "<p>A second line.</p>" : ""}</section>`).join("")}</div>`;
    // Each mixed one next to the plain one it must match.
    const html = widget("tabs", "tabs quiz") + widget("tabs", "tabs") + widget("stepper", "stepper quiz") + widget("stepper", "stepper");
    await settled(id, await open(id, html));
    const read = `[...document.querySelectorAll(".tabs, .stepper")].map((box) => {
      const panels = [...box.querySelectorAll(":scope > section")];
      return {
        as: box.getAttribute("data-kit-as"), display: getComputedStyle(box).display, width: Math.round(box.getBoundingClientRect().width),
        height: Math.round(box.getBoundingClientRect().height),
        tops: new Set(panels.map((panel) => Math.round(panel.getBoundingClientRect().top - box.getBoundingClientRect().top))).size,
        shown: panels.map((panel) => getComputedStyle(panel).visibility === "visible"),
      };
    })`;
    const [mixedTabs, tabs, mixedStepper, stepper] = await inside<Record<string, unknown>[]>(id, read);
    expect(tabs).toMatchObject({ as: "tabs", display: "grid", tops: 1, shown: [true, false] });
    expect(stepper).toMatchObject({ as: "stepper", display: "grid", tops: 1, shown: [true, false] });
    expect(mixedTabs).toEqual(tabs);
    expect(mixedStepper).toEqual(stepper);
    // And it steps as a stepper does.
    await inside(id, `document.querySelector(".stepper.quiz > [data-kit-bar] > button:last-child").click()`);
    expect((await inside<Record<string, unknown>[]>(id, read))[2]).toMatchObject({ tops: 1, shown: [false, true], height: stepper!.height });
  });

  it("keeps every original panel in the set when the page reorders them, at the height the set had", async () => {
    const id = idFor(88);
    const html = `${TABS}${STEPPER}<script>addEventListener("load", () => {
      for (const box of document.querySelectorAll(".tabs, .stepper")) {
        const [, second, third] = box.querySelectorAll(":scope > section");
        box.insertBefore(third, second);
      }
    });</script>`;
    const frame = await open(id, html);
    // Once the page has moved them.
    await waitFor(async () => expect(await inside(id, `[...document.querySelectorAll(".tabs > section")].map((panel) => panel.dataset.tab)`)).toEqual(["Monthly", "Team", "Yearly"]));
    // The frame fits the page: a moved panel never left the set, so the page was never measured taller.
    await settled(id, frame);
    const read = `[...document.querySelectorAll(".tabs, .stepper")].map((box) => {
      const panels = [...box.querySelectorAll(":scope > section")];
      return {
        tops: new Set(panels.map((panel) => Math.round(panel.getBoundingClientRect().top))).size,
        shown: panels.filter((panel) => getComputedStyle(panel).visibility === "visible").length,
        marked: panels.filter((panel) => panel.hasAttribute("data-kit-panel")).length,
      };
    })`;
    // One panel shown, every one still marked and in the same place.
    const expected = { tops: 1, shown: 1, marked: 3 };
    expect(await inside(id, read)).toEqual([expected, expected]);
    await commands.clickInReplyVisual(id, "tab", "Yearly");
    expect(await inside(id, `[...document.querySelectorAll(".tabs > section")].map((panel) => getComputedStyle(panel).visibility)`))
      .toEqual(["hidden", "hidden", "visible"]);
  });

  it("returns a widget inside a copied panel to the normal order, with none of the kit's state, and leaves moved originals alone", async () => {
    const id = idFor(89);
    const inner = `<div class="tabs"><section data-tab="Inner A"><p>Inner a</p></section><section data-tab="Inner B"><p>Inner b</p></section></div>`;
    const quizzes = `<div class="quiz"><p>Answered?</p><button data-right>Yes</button><button>No</button><p class="why">Reason one.</p></div>`
      + `<div class="quiz"><p>Unanswered?</p><button data-right>Sure</button><button>Nope</button><p class="why">Reason two.</p></div>`;
    const html = `<div class="tabs" id="outer"><section data-tab="Outer A">${inner}${quizzes}</section><section data-tab="Outer B"><p>Outer b</p></section></div>`;
    await settled(id, await open(id, html));
    await commands.clickInReplyVisual(id, "button", "No");
    await inside(id, `(() => {
      const outer = document.getElementById("outer");
      const first = outer.querySelector(":scope > section");
      const copy = first.cloneNode(true);
      copy.classList.add("copy");
      outer.append(copy);
      // An original moved, not copied: it stays the kit's.
      outer.append(first.querySelector(".tabs"));
    })()`);
    const result = await inside<Record<string, unknown>>(id, `(() => {
      const copy = document.querySelector("#outer > .copy");
      const ids = [...document.querySelectorAll("[id]")].map((element) => element.id);
      const moved = document.querySelector("#outer > .tabs");
      const kit = "[data-kit-as], [data-kit-panel], [data-kit-tabs], [data-kit-bar], [data-kit-result], [data-kit-answered], [data-kit-picked], [inert], [aria-disabled], [role], [hidden]";
      return {
        kit: [copy, ...copy.querySelectorAll("*")].filter((element) => element.matches(kit)).map((element) => element.outerHTML.slice(0, 40)),
        text: [...copy.querySelectorAll("p")].filter((p) => getComputedStyle(p).visibility === "visible" && p.getClientRects().length > 0).map((p) => p.textContent),
        inner: [...copy.querySelectorAll(".tabs > section")].map((section) => getComputedStyle(section).visibility),
        duplicates: ids.filter((value, at) => ids.indexOf(value) !== at),
        moved: [moved.getAttribute("data-kit-as"), moved.querySelectorAll(":scope > [data-kit-tabs] > [role=tab]").length, moved.querySelectorAll(":scope > [data-kit-panel]").length],
        original: [document.querySelector("#outer > section:not(.copy) .quiz").hasAttribute("data-kit-answered"), document.querySelectorAll("#outer > section:not(.copy) [data-kit-result]").length],
      };
    })()`);
    expect(result).toEqual({
      kit: [],
      text: ["Inner a", "Inner b", "Answered?", "Reason one.", "Unanswered?", "Reason two."],
      inner: ["visible", "visible"],
      duplicates: [],
      moved: ["tabs", 2, 2],
      original: [true, 2],
    });
  });

  it("takes a data-kit-as the page wrote only off the three widgets", async () => {
    const id = idFor(96);
    const html = `<p data-kit-as="note" id="own">The page's own attribute.</p><div class="stepper" data-kit-as="stacked"><section>1</section><section>2</section></div>`;
    await settled(id, await open(id, html));
    expect(await inside(id, `[document.getElementById("own").getAttribute("data-kit-as"), document.querySelector(".stepper").getAttribute("data-kit-as")]`))
      .toEqual(["note", "stepper"]);
  });
});

describe("a long page", { timeout: 30_000 }, () => {
  it("sets a section, and whatever follows one, apart from the group before, and keeps a quiz to the text's measure", async () => {
    await page.viewport(1440, 1000);
    const id = idFor(97);
    const html = `<article class="doc"><h1>Title</h1><p id="lead" class="lead">Lead.</p>
      <section id="one"><h2>One</h2><p id="text">${"Readable words in a row. ".repeat(12)}</p><p id="more">More.</p></section>
      <section id="two"><h2>Two</h2><div class="quiz"><p>Pick</p><button data-right>Yes</button><button>No</button></div></section>
      <p id="source" class="source">Source.</p></article>`;
    await settled(id, await open(id, html));
    const gaps = await inside<Record<string, number>>(id, `(() => {
      const box = (name) => document.querySelector(name).getBoundingClientRect();
      const gap = (above, below) => Math.round(box(below).top - box(above).bottom);
      return {
        within: gap("#text", "#more"), section: gap("#lead", "#one"), next: gap("#one", "#two"), after: gap("#two", "#source"),
        text: Math.round(box("#text").width), quiz: Math.round(box(".quiz").width), page: Math.round(box(".doc").width),
      };
    })()`);
    // 12px inside a group; 36px before a section and before what follows the last one.
    expect(gaps).toMatchObject({ within: 12, section: 36, next: 36, after: 36 });
    // The choices are as wide as the lines of text above them, not the whole page.
    expect(gaps.quiz).toBe(gaps.text);
    expect(gaps.quiz).toBeLessThan(gaps.page);
  });
});

describe("parts at awkward sizes", { timeout: 30_000 }, () => {
  it("shows every count of units in proportion, whatever the width", async () => {
    const id = idFor(73);
    const html = `<div style="width:300px"><span class="units" style="--n:30;--on:24" role="img" aria-label="24 of 30"></span></div><span class="units" style="--n:10;--on:7" role="img" aria-label="7 of 10"></span>`;
    await settled(id, await open(id, html));
    const units = await inside<{ width: number; tile: string; fill: string }[]>(id, `[...document.querySelectorAll(".units")].map((unit) => {
      const style = getComputedStyle(unit);
      return { width: Math.round(unit.getBoundingClientRect().width), tile: style.maskSize || style.webkitMaskSize, fill: style.backgroundImage };
    })`);
    // Thirty dots fit 300px at 10px each, and the fill stops after the 24th: 80%.
    // One tile per unit: a tenth, a thirtieth of the width, whatever that comes to.
    expect(units.map((unit) => unit.width)).toEqual([300, 140]);
    expect(units[0]!.tile).toMatch(/^(?:calc\()?(?:3\.333\d*%|10px)\)? 100%$/u);
    expect(units[0]!.fill).toContain("80%");
    expect(units[1]!.tile).toMatch(/^(?:calc\()?(?:10%|14px)\)? 100%$/u);
    expect(units[1]!.fill).toContain("70%");
  });

  it("keeps each cell of a matrix in its quadrant when another of the four is hidden", async () => {
    const id = idFor(101);
    const matrix = (hidden: string) => `<div class="matrix" style="--x:'Effort';--y:'Impact'">${["A", "B", "C", "D"].map((name) =>
      `<div${name === hidden ? " hidden" : ""}><b>${name}</b>Cell</div>`).join("")}</div>`;
    await settled(id, await open(id, matrix("") + matrix("A") + matrix("C")));
    const [all, withoutA, withoutC] = await inside<(number[] | null)[][]>(id, `[...document.querySelectorAll(".matrix")].map((matrix) => {
      const box = matrix.getBoundingClientRect();
      return [...matrix.children].map((cell) => {
        const at = cell.getBoundingClientRect();
        return at.width === 0 ? null : [Math.round(at.left - box.left), Math.round(at.top - box.top)];
      });
    })`);
    // Top-left, top-right, bottom-left, bottom-right, in the order written.
    const [a, b, c, d] = all as number[][];
    expect([b![0]! > a![0]!, b![1] === a![1], c![0] === a![0], c![1]! > a![1]!, d![0] === b![0], d![1] === c![1]]).toEqual([true, true, true, true, true, true]);
    expect(withoutA).toEqual([null, b, c, d]);
    expect(withoutC).toEqual([a, b, null, d]);
  });

  it("keeps long first and last x labels inside a chart on a narrow screen", async () => {
    await page.viewport(320, 800);
    const id = idFor(79);
    const html = `<figure class="chart"><figcaption>Cost over time</figcaption><ol class="y"><li>40</li><li>20</li><li>0</li></ol><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="0,80 50,50 100,20"/></svg><ol class="x"><li>Year zero</li><li>10 years</li><li>20 years on</li></ol></figure>`
      + `<figure class="chart" id="one"><figcaption>One month</figcaption><ol class="y"><li>40</li><li>0</li></ol><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="40" width="10" height="60"/></svg><ol class="x"><li>September 2026</li></ol></figure>`;
    const state = await settled(id, await open(id, html));
    expect(state.overflowX).toBe(0);
    const edges = await inside<{ chart: number[]; first: number; last: number; plot: number; alone: number }>(id, `(() => {
      const chart = document.querySelector(".chart").getBoundingClientRect();
      const range = (li) => { const r = document.createRange(); r.selectNodeContents(li); return r.getBoundingClientRect(); };
      const labels = [...document.querySelectorAll(".chart:not(#one) .x li")].map(range);
      return {
        chart: [chart.left, chart.right], first: labels[0].left, last: labels.at(-1).right,
        plot: document.querySelector("#one svg").getBoundingClientRect().left, alone: range(document.querySelector("#one .x li")).left,
      };
    })()`);
    // The last ends at the chart's edge, not past it; the first stays on the page.
    expect(edges.last).toBeLessThanOrEqual(edges.chart[1]! + 0.5);
    expect(edges.first).toBeGreaterThanOrEqual(0);
    // A label alone starts where a first one does, 14px before the plot, never pushed back over the y axis.
    expect(edges.alone).toBeGreaterThanOrEqual(edges.plot - 14.5);
  });
});

/** Every page nested in a form or a div: adopted by the host script (its preamble in front) and fitted to its content. */
const NESTED = `[...document.querySelectorAll(":is(form, div) > iframe")].map((frame) => ({
  adopted: frame.hasAttribute("data-mono-visual") && frame.srcdoc.startsWith("<!doctype html><style data-mono-visual"),
  fitted: frame.style.height !== "",
}))`;

describe("what a page adds, as the host script reads it", { timeout: 30_000 }, () => {
  it("adopts a nested page inside a form whose controls shadow what the host script reads, and follows the height", async () => {
    const id = idFor(99);
    // One form shadows only the query for nested pages; the other what tells an element from text.
    const html = `<p>Start</p><script>addEventListener("load", () => {
      for (const names of [["querySelectorAll"], ["nodeType", "localName"]]) {
        const form = document.createElement("form");
        form.innerHTML = names.map((name) => '<input name="' + name + '" aria-label="' + name + '">').join("")
          + '<p>In a form</p><iframe srcdoc="<p>A nested page</p>"></iframe>';
        document.body.append(form);
      }
    });</script>`;
    const frame = await open(id, html);
    const adopted = { adopted: true, fitted: true };
    await waitFor(async () => expect(await inside(id, NESTED)).toEqual([adopted, adopted]), { timeout: 10_000 });
    const state = await settled(id, frame);
    expect(state.errors).toEqual([]);
  });

  it("keeps working in a page that declares an Element class of its own, fragment or whole document", async () => {
    const adds = `addEventListener("load", () => {
      const more = document.createElement("div");
      more.innerHTML = "<p>More</p>".repeat(6) + '<iframe srcdoc="<p>A nested page</p>"></iframe>';
      document.body.append(more);
      const box = document.querySelector(".tabs");
      // The last panel: closed and inert where the kit runs, a plain section where it does not.
      const copy = box.querySelector(":scope > section:last-child").cloneNode(true);
      copy.classList.add("copy");
      box.append(copy);
    });`;
    const page = `${TABS}<script>class Element {}\n${adds}</script>`;
    const adopted = { adopted: true, fitted: true };
    // In a fragment the kit's observer cleans the copy; in a whole document the host script alone is at work.
    for (const [index, html] of [page, `<!doctype html><html lang="en"><head><title>Own page</title></head><body>${page}</body></html>`].entries()) {
      const id = idFor(100 + index * 3);
      const frame = await open(id, html);
      await waitFor(async () => expect(await inside(id, NESTED)).toEqual([adopted]), { timeout: 10_000 });
      const state = await settled(id, frame);
      expect([index, state.errors]).toEqual([index, []]);
      const copy = await inside<{ marked: boolean; inert: boolean }>(id, `(() => {
        const copy = document.querySelector(".tabs > .copy");
        return { marked: copy.hasAttribute("data-kit-panel"), inert: copy.inert };
      })()`);
      // The whole document has no kit: the page's own copy of its own section was never marked.
      expect([index, copy]).toEqual([index, { marked: false, inert: false }]);
      cleanup();
    }
  });
});

describe("what these cases stand on", { timeout: 30_000 }, () => {
  it("finds a visual's frame as soon as the page is ready, though the runner learns the frame's address later", async () => {
    const id = idFor(104);
    // The runner is busy right after it answers the page, as on a loaded machine: the page says it is ready
    // while Playwright still has its frame without an address.
    await open(id, `<p id="here">Ready</p>`, undefined, 300);
    expect(await inside(id, `document.getElementById("here").textContent`)).toBe("Ready");
  });

  it("records a promise the page rejects and never handles as an error", async () => {
    const id = idFor(83);
    const state = await settled(id, await open(id, `<p>Plain</p><script>Promise.reject(new Error("Lost answer"));</script>`));
    expect(state.errors).toEqual(["Unhandled rejection: Lost answer"]);
  });
});

/** Computed layout of every element marked `data-probe`, in order, with its ::before content. */
const PROBE = `[...document.querySelectorAll("[data-probe]")].map((element) => {
  const style = getComputedStyle(element);
  const keys = ["display", "marginTop", "marginBottom", "marginLeft", "paddingTop", "paddingLeft", "borderTopWidth", "borderLeftWidth", "backgroundColor", "fontSize", "fontFamily", "gridRowStart", "visibility", "position"];
  return [element.getAttribute("data-probe"), ...keys.map((key) => style[key]), getComputedStyle(element, "::before").content];
})`;

describe("pages written before the design system", { timeout: 30_000 }, () => {
  it("keep the browser's look for plain elements outside .doc", async () => {
    const plain = [
      `<blockquote data-probe="quote">Quote</blockquote>`, `<p>Text with <code data-probe="code">code</code> and <kbd data-probe="kbd">K</kbd>.</p>`,
      `<pre data-probe="pre">pre</pre>`, `<hr data-probe="hr">`, `<ul data-probe="ul"><li>One</li><li data-probe="li">Two</li></ul>`,
      `<ol data-probe="ol"><li>One</li></ol>`, `<figure><img alt="" width="10" height="10"><figcaption data-probe="caption">Caption</figcaption></figure>`,
    ].join("");
    // The same elements in a page with no kit at all, at the kit's root size, are the reference.
    const html = `<div id="here">${plain}</div><iframe srcdoc="${`<!doctype html><style>:root{font:14px/1.5 var(--font-sans)}body{margin:0}</style>${plain}`.replaceAll("\"", "&quot;")}"></iframe>`;
    const id = idFor(74);
    const frame = await open(id, html);
    await nestedReady(id);
    await settled(id, frame);
    const here = await inside<unknown[][]>(id, PROBE);
    const reference = await inside<unknown[][]>(id, PROBE, true);
    expect(here).toHaveLength(9);
    expect(here).toEqual(reference);
  });

  it("keep their own .tabs, .stepper and .quiz, and whatever is hidden stays hidden", async () => {
    const foreign = (name: string) => [
      `<div class="${name}tabs" data-probe="tabs-divs"><div data-tab="A" data-probe="tabs-div">A</div><div data-tab="B">B</div></div>`,
      `<div class="${name}tabs" data-probe="tabs-mixed"><section data-tab="A" data-probe="tabs-mixed-a">A</section><section hidden data-probe="tabs-hidden">B</section><p>C</p></div>`,
      `<div class="${name}tabs" data-kit="off" data-probe="tabs-off"><section data-tab="A" data-probe="tabs-off-a">A</section><section data-tab="B" data-probe="tabs-off-b">B</section></div>`,
      `<div class="${name}stepper" data-kit="stepper" data-probe="stepper-own"><section data-probe="stepper-own-a">A</section><section data-probe="stepper-own-b">B</section></div>`,
      `<div class="${name}stepper" data-kit="off" data-probe="stepper-off"><section data-probe="stepper-off-a">A</section><section hidden data-probe="stepper-off-b">B</section></div>`,
      `<div class="${name}stepper" data-probe="stepper-head"><h3 data-probe="stepper-h3">Head</h3><section>One</section><section>Two</section></div>`,
      `<div class="${name}quiz" data-probe="quiz-none"><p>No right answer</p><button data-probe="quiz-button">A</button><p class="why" data-probe="quiz-why">Why</p></div>`,
      `<div class="${name}quiz" data-kit="off" data-probe="quiz-off"><p>Off</p><button data-right data-probe="quiz-off-button">A</button><p class="why" data-probe="quiz-off-why">Why</p></div>`,
      // What the script turns down gets nothing from the kit: a blank tab name, a form, a data-kit of the page's own.
      `<div class="${name}tabs" data-probe="tabs-blank"><section data-tab="X" data-probe="tabs-blank-x">x</section><section data-tab=" " data-probe="tabs-blank-b">blank</section></div>`,
      `<form class="${name}quiz" data-probe="quiz-form"><button data-right data-probe="quiz-form-button">Yes</button></form>`,
      `<div class="${name}quiz" data-kit="quiz" data-probe="quiz-own"><p>Own</p><button data-right data-probe="quiz-own-button">A</button><p class="why" data-probe="quiz-own-why">Why</p></div>`,
    ].join("");
    const id = idFor(75);
    // The reference: the same markup under class names the kit does not know.
    const frame = await open(id, `<div>${foreign("")}</div><iframe srcdoc="${foreign("x-").replaceAll("\"", "&quot;")}"></iframe>`);
    await nestedReady(id);
    await settled(id, frame);
    const here = await inside<unknown[][]>(id, PROBE);
    const reference = await inside<unknown[][]>(id, PROBE, true);
    expect(here.length).toBeGreaterThan(25);
    expect(here).toEqual(reference);
    expect(await inside(id, ENHANCED)).toMatchObject({ kit: 0, stacked: 0, added: 0, inert: 0 });
    // Hidden stays hidden under every kit rule that lays a part out.
    const hidden = `<article class="doc"><section hidden id="a">A</section><section hidden id="#">E</section></article><div class="deck"><section hidden id="b">B</section></div><div class="compare"><div hidden id="c">C</div></div><div class="split"><div hidden id="d">D</div></div>`;
    cleanup();
    const other = idFor(76);
    await settled(other, await open(other, hidden));
    // An element whose id is "#" included: nothing in the rule can leave out a real element.
    expect(await inside(other, `["a", "#", "b", "c", "d"].map((name) => getComputedStyle(document.getElementById(name)).display)`)).toEqual(["none", "none", "none", "none", "none"]);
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
      await nestedReady(id);
      await new Promise((settle) => setTimeout(settle, 1_000));
      expect(await inside(id, ENHANCED)).toEqual({ kit: 0, stacked: 4, added: 0, inert: 0, hidden: 0 });
      const stacked = await inside<{ labels: string[]; steps: number[]; why: boolean }>(id, `({
        labels: [...document.querySelectorAll(".tabs > section")].map((panel) => getComputedStyle(panel, "::before").content),
        steps: [...document.querySelectorAll(".stepper > section")].map((panel) => Math.round(panel.getBoundingClientRect().top)),
        why: getComputedStyle(document.querySelector(".why")).display !== "none",
      })`);
      const nested = await inside<{ kit: number; steps: number; stacked: number; panels: number }>(id, `({
        kit: document.querySelectorAll("[data-kit-as]:not([data-kit-as=stacked])").length,
        steps: document.querySelectorAll(".stepper > section").length,
        stacked: document.querySelectorAll(".stepper[data-kit-as=stacked]").length,
        panels: document.querySelectorAll(".stepper[data-kit-as=stacked] > section[data-kit-panel]").length,
      })`, true);
      expect(stacked.labels).toEqual(['"Monthly"', '"Yearly"', '"Team"']);
      expect(stacked.steps).toEqual([...stacked.steps].sort((a, b) => a - b));
      expect(new Set(stacked.steps).size).toBe(3);
      expect(stacked.why).toBe(true);
      // The nested page is marked stacked too, with its three steps.
      expect(nested).toEqual({ kit: 0, steps: 3, stacked: 1, panels: 3 });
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

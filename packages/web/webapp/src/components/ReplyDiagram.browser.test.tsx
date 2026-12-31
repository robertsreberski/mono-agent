import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATA_MODE_STORAGE_KEY, resetDataModeSession } from "../data-mode";
import { diagramLoadFailed, diagramTheme, paletteFills, renderDiagram } from "../diagram-renderer";
import { convertWebMessage } from "../runtime";
import { agent, bootstrap, thread } from "../test/fixtures";
import type { WebMessage } from "../types";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";
import { diagramTitle } from "./ReplyDiagram";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    parkPointer(): Promise<void>;
    checkDiagramRenderer(bootstrap: object, detail: object, title: string): Promise<{
      readonly csp: string | undefined;
      readonly controlled: boolean;
      readonly firstDiagramChunks: readonly string[];
      readonly firstDiagramGzipBytes: number;
      readonly precached: readonly string[];
      readonly drawnOnline: boolean;
      readonly drawnOffline: boolean;
      readonly violations: readonly string[];
      readonly missingAsset: { readonly status: number; readonly cached: boolean };
      readonly loadFailureNote: string;
      readonly retried: "drawn" | "reload";
    }>;
  }
}

vi.mock("../console-store", () => ({
  useConsoleStore: () => ({
    connection: "live",
    cronReplyState: vi.fn(() => ({ status: "idle" as const })),
    effectiveModel: "provider:primary",
    loadCronRunActivity: vi.fn(),
    replyToCronRun: vi.fn().mockResolvedValue(undefined),
    selectedAgent: null,
    selectedThread: null,
    transcriptMovedAt: () => 0,
  }),
  useUploadLimits: () => ({ maxFileBytes: 20, maxFilesPerTurn: 10, maxTurnBytes: 100, accept: ["image/png"] }),
}));

/**
 * Screenshot evidence is opt-in: `VITE_DIAGRAM_SHOTS=<absolute dir>`.
 * CI runs the same assertions without it.
 */
const shots = import.meta.env.VITE_DIAGRAM_SHOTS as string | undefined;
const webkit = !navigator.userAgent.includes("Chrome");

const FLOWCHART = [
  "flowchart TD",
  "  accTitle: Search request path in 4.2",
  "  Q[Query] --> P[Parse]",
  "  P --> R",
  "  subgraph ranking [Ranking v2]",
  "    R[Rank] --> S[Score cache]",
  "  end",
  "  S --> D[Results]",
].join("\n");

const SEQUENCE = [
  "sequenceDiagram",
  "  accTitle: Opening a conversation",
  "  participant B as Browser",
  "  participant C as Console",
  "  participant A as Agent",
  "  B->>C: Open conversation",
  "  C->>A: Load history",
  "  A-->>C: 24 messages",
  "  C-->>B: Transcript",
].join("\n");

const INVALID = "flowchart TD\n  A[Start] --> ";

const GANTT = [
  "gantt",
  "  title Launch plan",
  "  accTitle: Launch plan for 4.2",
  "  dateFormat YYYY-MM-DD",
  "  section Build",
  "  Search index :done, a1, 2026-01-05, 10d",
  "  Ranking v2 :active, a2, after a1, 12d",
  "  section Ship",
  "  Beta :crit, b1, after a2, 7d",
  "  Launch :b2, after b1, 3d",
].join("\n");

const MINDMAP = [
  "---",
  "title: Release 4.2 areas",
  "---",
  "mindmap",
  "  root((Release 4.2))",
  "    Search",
  "      Ranking",
  "      Cache",
  "    Console",
  "      Diagrams",
  "    Agents",
  "    Docs",
  "    Billing",
  "    Mobile",
  "    Ops",
  "    Support",
  "    Design",
  "    Data",
  "    Infra",
].join("\n");

// Twelve slices: every slot of the pie palette, on purpose.
const PIE = [
  "pie title Time spent in 4.2",
  "  accTitle: Time spent in 4.2",
  ...["Search", "Ranking", "Cache", "Docs", "Ops", "Mobile", "Billing", "Support", "Design", "Data", "Infra", "Other"]
    .map((name, index) => `  "${name}" : ${24 - index * 2}`),
].join("\n");

const TIMELINE = [
  "timeline",
  "  accTitle: Release history",
  "  title Release history",
  ...["4.0", "4.1", "4.2", "4.3", "4.4", "4.5", "4.6"].map((release, index) => `  ${release} : Item ${index + 1}`),
].join("\n");

type Rgb = readonly [number, number, number];

const rgb = (value: string): { readonly color: Rgb; readonly alpha: number } => {
  const match = /^rgba?\((\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)(?:[,/ ]+(\d*\.?\d+))?\)$/u.exec(value.trim());
  if (!match) throw new Error(`Not an rgb colour: ${value}`);
  return { color: [Number(match[1]), Number(match[2]), Number(match[3])], alpha: match[4] === undefined ? 1 : Number(match[4]) };
};
const over = (top: Rgb, alpha: number, bottom: Rgb): Rgb =>
  [0, 1, 2].map((index) => top[index]! * alpha + bottom[index]! * (1 - alpha)) as unknown as Rgb;
const luminance = (color: Rgb) => {
  const [r, g, b] = color.map((channel) => channel / 255).map((value) => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: Rgb, b: Rgb) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
};
const opacityOf = (element: Element, root: Element) => {
  let opacity = Number(getComputedStyle(element).fillOpacity || 1);
  for (let node: Element | null = element; node !== null && node !== root.parentElement; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity || 1);
  }
  return opacity;
};

/**
 * Every label in a drawing with the colour actually painted under its centre:
 * each filled shape that contains the point, composited in paint order and at
 * its own opacity, from the drawing's backdrop up. Measured in a test
 * document only; the console never puts a drawing in the page.
 */
function labelContrasts(svg: string): { readonly text: string; readonly ratio: number }[] {
  const holder = document.createElement("div");
  holder.innerHTML = svg;
  document.body.append(holder);
  try {
    const root = holder.querySelector("svg")!;
    const shapes = [...root.querySelectorAll<SVGGeometryElement>("rect, path, circle, ellipse, polygon")]
      .filter((shape) => shape.closest("text, marker, defs, clipPath, mask") === null && getComputedStyle(shape).fill.startsWith("rgb"));
    return [...root.querySelectorAll<SVGTextElement>("text")].filter((text) => (text.textContent ?? "").trim().length > 0).map((text) => {
      const box = text.getBoundingClientRect();
      const centre = new DOMPoint(box.left + box.width / 2, box.top + box.height / 2);
      let painted: Rgb = [0, 0, 0];
      for (const shape of shapes) {
        const point = centre.matrixTransform(shape.getScreenCTM()!.inverse());
        if (!shape.isPointInFill(point)) continue;
        const fill = rgb(getComputedStyle(shape).fill);
        painted = over(fill.color, fill.alpha * opacityOf(shape, root), painted);
      }
      const ink = rgb(getComputedStyle(text).fill);
      return { text: text.textContent!.trim(), ratio: contrast(over(ink.color, ink.alpha * opacityOf(text, root), painted), painted) };
    });
  } finally {
    holder.remove();
  }
}

const fence = (code: string) => `\`\`\`mermaid\n${code}\n\`\`\``;

const reply = (id: string, text: string, status: WebMessage["status"] = "complete"): WebMessage => ({
  id,
  threadId: "thread",
  role: "assistant",
  createdAt: "2026-09-07T10:00:00.000Z",
  updatedAt: "2026-09-07T10:00:03.000Z",
  ...(status === "complete" ? { finishedAt: "2026-09-07T10:00:03.000Z" } : {}),
  status,
  attachments: [],
  parts: [{ type: "text", text }],
});

function Harness({ messages }: { readonly messages: readonly WebMessage[] }) {
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages,
    convertMessage: (value) => convertWebMessage(value),
    onNew: async () => undefined,
  });
  return (
    <div className="message-column" data-testid="transcript" style={{ background: "var(--panel)", color: "var(--text)" }}>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </div>
  );
}

const drawnImage = async (title: string): Promise<HTMLImageElement> => {
  const image = await screen.findByRole("img", { name: title }, { timeout: 15_000 }) as HTMLImageElement;
  await image.decode();
  return image;
};

const svgOf = async (image: HTMLImageElement) => await (await fetch(image.src)).text();

afterEach(async () => {
  cleanup();
  localStorage.removeItem(DATA_MODE_STORAGE_KEY);
  resetDataModeSession();
  delete document.documentElement.dataset.consoleTheme;
  await commands.emulateColorScheme(null);
  await page.viewport(1440, 1000);
});

it("shows the end of an answer that settles a line break shorter than what was streamed", async () => {
  const text = `${"One plain sentence. ".repeat(24)}The end.`;
  const view = render(<Harness messages={[reply("plain", "One plain", "running")]} />);
  await new Promise((resolve) => setTimeout(resolve, 100));
  view.rerender(<Harness messages={[reply("plain", `${text}\n`, "running")]} />);
  await new Promise((resolve) => setTimeout(resolve, 40));
  view.rerender(<Harness messages={[reply("plain", text)]} />);
  await waitFor(() => expect(view.container.querySelector(".markdown")?.textContent).toBe(text));
});

it("never makes a dead link of a file that was not sent, and opens links to apps", async () => {
  const text = "[Report](tmp/report.pdf), [Notes](file:///srv/example/notes.md), [Vault](obsidian://open?vault=Example), [Odd](unknown-app://open), [Site](https://example.test/) and a note.[^1]\n\n[^1]: The note.";
  const view = render(<Harness messages={[reply("links", text)]} />);
  await waitFor(() => expect(view.container.textContent).toContain("The note."));
  const links = [...view.container.querySelectorAll<HTMLAnchorElement>(".markdown a")].map((link) => link.getAttribute("href"));
  expect(links.filter((href) => !href?.startsWith("#"))).toEqual(["obsidian://open?vault=Example", "https://example.test/"]);
  expect(links.some((href) => href?.startsWith("#"))).toBe(true);
  expect([...view.container.querySelectorAll(".unsent-file")].map((node) => node.textContent)).toEqual(["Report (file not sent)", "Notes (file not sent)"]);
  expect(view.container.querySelector(".markdown")!.textContent).toContain("Odd");
});

describe("Mermaid diagrams in replies", () => {
  // First: nothing has loaded the renderer in this tab yet.
  it("waits for a tap in Lean mode until the renderer is cached", async () => {
    localStorage.setItem(DATA_MODE_STORAGE_KEY, "lean");
    resetDataModeSession();
    const view = render(<Harness messages={[reply("lean", fence(FLOWCHART))]} />);
    await screen.findByText("Diagram not drawn in Lean mode.");
    expect(view.container.querySelector("pre code")?.textContent).toContain("Q[Query] --> P[Parse]");
    expect(view.container.querySelector("img")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Draw diagram" }));
    await drawnImage("Search request path in 4.2");
    cleanup();

    // Loaded in this tab now, so the next one draws without asking.
    render(<Harness messages={[reply("lean-again", fence(SEQUENCE))]} />);
    await drawnImage("Opening a conversation");
    expect(screen.queryByText("Diagram not drawn in Lean mode.")).toBeNull();
  });

  it("draws nothing while the message runs, then an image sized by its viewBox", async () => {
    const text = `The request path gained one hop:\n\n${fence(FLOWCHART)}\n\nThe cache step is new.`;
    const view = render(<Harness messages={[reply("draft", text, "running")]} />);
    await waitFor(() => expect(view.container.querySelector("pre code")?.textContent).toContain("subgraph ranking"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(view.container.querySelector("img")).toBeNull();

    view.rerender(<Harness messages={[reply("draft", text)]} />);
    const image = await drawnImage("Search request path in 4.2");
    const svg = new DOMParser().parseFromString(await svgOf(image), "image/svg+xml").documentElement;
    const [, , width, height] = svg.getAttribute("viewBox")!.split(/\s+/u).map(Number);
    expect(image.naturalWidth).toBe(width);
    expect(image.naturalHeight).toBe(height);
    expect(image.naturalHeight).not.toBe(150);
    expect(image.src.startsWith("blob:")).toBe(true);
    // Shown only as an image: the drawing never joins the page.
    expect(document.querySelector("svg.mermaid, svg[aria-roledescription]")).toBeNull();
    expect(view.container.querySelector("pre")).toBeNull();
    expect(screen.getByText("Search request path in 4.2", { selector: ".reply-caption-title" })).toBeTruthy();
    expect(image.getBoundingClientRect().width).toBeLessThanOrEqual(width!);
  });

  it("waits for a finished answer to be typed out before drawing", async () => {
    const text = `The request path gained one hop:\n\n${fence(FLOWCHART)}\n\nThe cache step is new.`;
    const from = text.indexOf("```mermaid") + 20;
    for (let round = 0; round < 12; round += 1) {
      const id = `typed-${round}`;
      const view = render(<Harness messages={[reply(id, text.slice(0, from + round * 9), "running")]} />);
      await new Promise((resolve) => setTimeout(resolve, 40 + round * 15));
      const notes: string[] = [];
      const observer = new MutationObserver(() => {
        const note = view.container.querySelector(".reply-diagram-note")?.textContent;
        if (note) notes.push(note);
      });
      observer.observe(view.container, { childList: true, subtree: true, characterData: true });
      view.rerender(<Harness messages={[reply(id, text)]} />);
      // The first picture is already the whole diagram, not a valid part of it.
      expect(await svgOf(await drawnImage("Search request path in 4.2"))).toContain("Results");
      observer.disconnect();
      expect(notes, `finished ${round * 9} characters into the source`).toEqual([]);
      cleanup();
    }
  }, 30_000);

  it("draws when the settled answer is a line break shorter than what was streamed", async () => {
    const text = `The request path gained one hop:\n\n${fence(FLOWCHART)}\n\nThe cache step is new.`;
    const view = render(<Harness messages={[reply("trimmed", "The request", "running")]} />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    view.rerender(<Harness messages={[reply("trimmed", `${text}\n`, "running")]} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    view.rerender(<Harness messages={[reply("trimmed", text)]} />);
    await drawnImage("Search request path in 4.2");
    expect(view.container.textContent).toContain("The cache step is new.");
  });

  it("draws the whole diagram when its last part arrives in a single step", async () => {
    const text = `The request path gained one hop:\n\n${fence(FLOWCHART)}`;
    const view = render(<Harness messages={[reply("jump", text.slice(0, text.indexOf("[Results]") + 4), "running")]} />);
    await waitFor(() => expect(view.container.querySelector("pre code")?.textContent).toContain("D[Res"));
    // A slow frame: the typing animation reveals everything that is left at once.
    const nextFrame = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => window.setTimeout(() => callback(performance.now()), 600);
    try {
      view.rerender(<Harness messages={[reply("jump", text)]} />);
      await drawnImage("Search request path in 4.2");
    } finally {
      window.requestAnimationFrame = nextFrame;
    }
    expect(view.container.querySelector(".reply-diagram-note")).toBeNull();
  }, 20_000);

  it("draws a sequence diagram", async () => {
    render(<Harness messages={[reply("sequence", fence(SEQUENCE))]} />);
    const image = await drawnImage("Opening a conversation");
    expect(await svgOf(image)).toContain('aria-roledescription="sequence"');
  });

  it("keeps invalid source as code with a one-line note", async () => {
    const before = document.body.childElementCount;
    const view = render(<Harness messages={[reply("invalid", `Here it is:\n\n${fence(INVALID)}`)]} />);
    const note = await screen.findByText(/^Couldn't draw this diagram: /u, undefined, { timeout: 15_000 });
    expect(note.textContent).not.toContain("\n");
    expect(view.container.querySelector("pre code")?.textContent).toBe(`${INVALID}\n`);
    expect(view.container.querySelector("img")).toBeNull();
    // Mermaid left nothing of its own in the document.
    expect(document.body.childElementCount).toBe(before + 1);
  });

  it.each(["evergreen", "ocean", "plum", "terracotta"])("draws in the %s palette, light and dark", async (palette) => {
    document.documentElement.dataset.consoleTheme = palette;
    render(<Harness messages={[reply(`theme-${palette}`, fence(FLOWCHART))]} />);
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      const style = getComputedStyle(document.documentElement);
      const token = (name: string) => style.getPropertyValue(name).trim();
      await waitFor(async () => {
        const svg = await svgOf(await drawnImage("Search request path in 4.2"));
        expect(svg).toContain(`--mermaid-mainBkg,${token("--surface")}`);
        expect(svg).toContain(`--mermaid-clusterBkg,${token("--accent-soft")}`);
        expect(svg).toContain(`--mermaid-lineColor,${token("--text-muted")}`);
      }, { timeout: 15_000 });
    }
  });

  it("opens in the message's viewer on the panel colour, not the dark backdrop", async () => {
    render(<Harness messages={[reply("viewer", fence(SEQUENCE))]} />);
    const image = await drawnImage("Opening a conversation");
    await userEvent.click(screen.getByRole("button", { name: "View Opening a conversation" }));
    const viewer = await screen.findByRole("dialog");
    const shown = viewer.querySelector("img.lightbox-image") as HTMLImageElement;
    expect(shown.src).toBe(image.src);
    await shown.decode();
    // What the reader sees in the viewer: the drawing's own panel behind its
    // dark labels, wherever the backdrop would otherwise show through.
    const canvas = document.createElement("canvas");
    canvas.width = shown.naturalWidth;
    canvas.height = shown.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(shown, 0, 0);
    const corner = [...context.getImageData(2, 2, 1, 1).data.slice(0, 3)];
    const panel = getComputedStyle(document.documentElement).getPropertyValue("--panel").trim();
    expect(corner).toEqual([1, 3, 5].map((at) => Number.parseInt(panel.slice(at, at + 2), 16)));
    if (shots && !webkit) await page.screenshot({ path: `${shots}/diagram-sequence-viewer-light-1440.png` });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("fits a gantt chart to the column, with its bars in the chart colours", async () => {
    for (const width of [1440, 390]) {
      await page.viewport(width, 1000);
      const view = render(<Harness messages={[reply(`gantt-${width}`, fence(GANTT))]} />);
      const image = await drawnImage("Launch plan for 4.2");
      const column = image.closest(".reply-diagram-slot")!.clientWidth;
      expect(image.naturalWidth).toBe(Math.max(column, 360));
      expect(image.naturalWidth).toBeLessThan(1200);
      const svg = await svgOf(image);
      const fills = paletteFills(diagramTheme());
      expect(svg).toContain(`--mermaid-taskBkgColor,${fills[0]}`);
      expect(svg).toContain(`--mermaid-critBkgColor,${fills[4]}`);
      expect(svg).toContain(`--mermaid-doneTaskBkgColor,${fills[8]}`);
      view.unmount();
    }
  });

  it("reads Mermaid's own source error as a source error, even when the source says Load failed", async () => {
    const error = await renderDiagram("flowchrt TD\n  A[Load failed] --> B[Failed to fetch]", diagramTheme()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(diagramLoadFailed(error)).toBe(false);
  });

  it("puts the year on a gantt axis whose short dates would repeat", async () => {
    const decades = [
      "gantt", "  dateFormat YYYY-MM-DD", "  section Plan",
      "  Phase one :p1, 2020-01-01, 2030-01-01", "  Phase two :p2, after p1, 2040-01-01",
    ].join("\n");
    const { svg } = await renderDiagram(decades, diagramTheme(), 816);
    const labels = [...new DOMParser().parseFromString(svg, "image/svg+xml").querySelectorAll(".grid .tick text")].map((text) => text.textContent ?? "");
    expect(labels.length).toBeGreaterThanOrEqual(3);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.every((label) => /20[234]\d/u.test(label))).toBe(true);
    // Short dates stay where they do not repeat.
    const short = await renderDiagram(GANTT, diagramTheme(), 816);
    expect(short.svg).toContain(">5 Jan<");
  });

  it("labels a clickable gantt task in the theme's text, readable on its bar", async () => {
    await commands.emulateColorScheme("dark");
    const clickable = `${GANTT}\n  click a2 href "https://example.test/ranking"`;
    const { svg } = await renderDiagram(clickable, diagramTheme(), 816);
    expect(svg).not.toContain("#003163");
    const label = labelContrasts(svg).find(({ text }) => text === "Ranking v2")!;
    expect(label.ratio).toBeGreaterThanOrEqual(4.5);
  });

  it.each([["default", GANTT], ["%Y-%m-%d", GANTT.replace("dateFormat YYYY-MM-DD", "dateFormat YYYY-MM-DD\n  axisFormat %Y-%m-%d")]])(
    "thins the gantt date axis so no two labels touch (%s)",
    async (_, code) => {
      for (const width of [1440, 390]) {
        await page.viewport(width, 1000);
        const view = render(<Harness messages={[reply(`axis-${width}`, fence(code))]} />);
        const image = await drawnImage("Launch plan for 4.2");
        // Measured in a test document only, at the drawing's natural size.
        const holder = document.createElement("div");
        holder.innerHTML = await svgOf(image);
        document.body.append(holder);
        try {
          const ticks = holder.querySelectorAll(".grid .tick");
          const boxes = [...holder.querySelectorAll(".grid .tick text")].map((text) => text.getBoundingClientRect()).sort((a, b) => a.left - b.left);
          expect(holder.querySelectorAll(".grid .tick line").length).toBe(ticks.length);
          expect(boxes.length).toBeGreaterThanOrEqual(width === 390 ? 3 : 6);
          for (let index = 1; index < boxes.length; index += 1) expect(boxes[index]!.left - boxes[index - 1]!.right).toBeGreaterThanOrEqual(3);
        } finally {
          holder.remove();
          view.unmount();
        }
      }
    },
  );

  it.each(["evergreen", "ocean", "plum", "terracotta"])("keeps every label at 4.5:1 on what is painted under it in %s", async (palette) => {
    document.documentElement.dataset.consoleTheme = palette;
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      const theme = diagramTheme();
      expect(theme.dark).toBe(scheme === "dark");
      for (const code of [MINDMAP, PIE, GANTT, TIMELINE, FLOWCHART, SEQUENCE]) {
        const { svg } = await renderDiagram(code, theme, 816);
        const labels = labelContrasts(svg);
        expect(labels.length).toBeGreaterThan(3);
        const low = labels.filter(({ ratio }) => ratio < 4.5).map(({ text, ratio }) => `${text} ${ratio.toFixed(2)}`);
        expect({ palette, scheme, diagram: diagramTitle(code), low }).toEqual({ palette, scheme, diagram: diagramTitle(code), low: [] });
      }
    }
  });

  it("reaches every caption action from the keyboard", async () => {
    const view = render(<Harness messages={[reply("menu", fence(FLOWCHART))]} />);
    await drawnImage("Search request path in 4.2");
    const more = screen.getByRole("button", { name: "More actions for Search request path in 4.2" });
    expect(more.textContent).toBe("");
    screen.getByRole("button", { name: "View Search request path in 4.2" }).focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(more);

    await userEvent.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent))
      .toEqual(["Copy source", "Show source", "Download SVG"]);
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Copy source" })));
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(within(menu).getByRole("menuitem", { name: "Show source" }));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(view.container.querySelector(".reply-figure pre code")?.textContent).toContain("subgraph ranking");
    expect(screen.queryByRole("img", { name: "Search request path in 4.2" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(more));

    await userEvent.keyboard("{Enter}");
    const again = await screen.findByRole("menu");
    expect(within(again).getByRole("menuitem", { name: "Show diagram" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(more));
  });

  it("keeps a subgraph title clear of the edge that enters it", async () => {
    const { svg } = await renderDiagram([
      "flowchart TD",
      "  C[Client] --> R",
      "  subgraph service [Ranking service]",
      "    R[Rank] --> S[Score]",
      "  end",
    ].join("\n"), diagramTheme());
    // Measured in a detached test document only; the console never does this.
    const holder = document.createElement("div");
    holder.innerHTML = svg;
    document.body.append(holder);
    try {
      const title = holder.querySelector(".cluster-label, .cluster text")!.getBoundingClientRect();
      const crossing = [...holder.querySelectorAll<SVGPathElement>(".edgePaths path:not(.marker)")].some((path) => {
        const matrix = path.getScreenCTM()!;
        for (let at = 0; at <= path.getTotalLength(); at += 1) {
          const point = path.getPointAtLength(at).matrixTransform(matrix);
          if (point.x >= title.left - 1 && point.x <= title.right + 1 && point.y >= title.top - 1 && point.y <= title.bottom + 1) return true;
        }
        return false;
      });
      expect(crossing).toBe(false);
    } finally {
      holder.remove();
    }
  });

  it.skipIf(!shots || webkit)("captures diagrams at desktop and phone widths", async () => {
    const replies = {
      flowchart: `Release 4.2 doubled search latency. The request path gained one hop:\n\n${fence(FLOWCHART)}\n\nThe score cache is the new step.`,
      sequence: `Opening a conversation now waits for the history:\n\n${fence(SEQUENCE)}`,
      invalid: `One block that does not parse:\n\n${fence(INVALID)}`,
      gantt: `The launch moves by a week:\n\n${fence(GANTT)}`,
      mindmap: `Where the work in 4.2 went:\n\n${fence(MINDMAP)}`,
      pie: `Time spent, by area:\n\n${fence(PIE)}`,
    };
    const titles = {
      flowchart: "Search request path in 4.2", sequence: "Opening a conversation", gantt: "Launch plan for 4.2",
      mindmap: "Release 4.2 areas", pie: "Time spent in 4.2",
    } as const;
    const captures = [
      ...(["light", "dark"] as const).flatMap((scheme) => ([1440, 390] as const).flatMap((width) =>
        (["flowchart", "sequence", "invalid", "gantt", "mindmap", "pie"] as const).map((name) => ({ name, palette: "evergreen", scheme, width })))),
      { name: "flowchart", palette: "terracotta", scheme: "light", width: 1440 },
    ] as const;
    for (const { name, palette, scheme, width } of captures) {
      document.documentElement.dataset.consoleTheme = palette;
      await commands.emulateColorScheme(scheme);
      await page.viewport(width, 1000);
      const view = render(<Harness messages={[reply(`shot-${name}-${palette}-${scheme}-${width}`, replies[name])]} />);
      if (name === "invalid") await screen.findByText(/^Couldn't draw this diagram: /u, undefined, { timeout: 15_000 });
      else await drawnImage(titles[name]);
      await commands.parkPointer();
      const transcript = screen.getByTestId("transcript");
      const box = transcript.getBoundingClientRect();
      expect(box.width).toBeLessThanOrEqual(Math.min(width, 880));
      expect(box.height).toBeLessThan(1000);
      expect(transcript.scrollWidth).toBeLessThanOrEqual(transcript.clientWidth);
      await page.elementLocator(transcript).screenshot({ path: `${shots}/diagram-${name}-${palette}-${scheme}-${width}.png` });
      view.unmount();
    }
  });

  // The normal browser lane has no built framework. Opt in after building
  // @mono-agent/web: VITE_DIAGRAM_SERVER=1 pnpm run test:browser -- ReplyDiagram
  it.skipIf(import.meta.env.VITE_DIAGRAM_SERVER !== "1" || webkit)(
    "keeps the renderer out of the precache, draws offline and reports a renderer that cannot load",
    async () => {
      const conversation = thread("diagram-thread", "alpha", { title: "Synthetic diagram conversation" });
      const result = await commands.checkDiagramRenderer(
        bootstrap([agent("alpha")], [conversation], conversation.id),
        { thread: conversation, messages: [{ ...reply("server-diagram", fence(FLOWCHART)), threadId: conversation.id }] },
        "Search request path in 4.2",
      );
      console.info(`First diagram: ${result.firstDiagramChunks.length} chunks, ${result.firstDiagramGzipBytes} bytes gzipped`);
      expect(result.csp).toContain("script-src 'self';");
      expect(result.controlled).toBe(true);
      expect(result.drawnOnline).toBe(true);
      expect(result.firstDiagramChunks.length).toBeGreaterThan(0);
      expect(result.firstDiagramChunks.every((path) => path.startsWith("/assets/diagram/"))).toBe(true);
      expect(result.firstDiagramChunks.filter((path) => result.precached.includes(path))).toEqual([]);
      expect(result.drawnOffline).toBe(true);
      expect(result.violations).toEqual([]);
      // A missing hashed file is a 404, and the renderer cache never keeps it.
      expect(result.missingAsset).toEqual({ status: 404, cached: false });
      // No chunk reachable: a load failure, worded for the reader, with no address in it.
      expect(result.loadFailureNote).toBe("Couldn't load the diagram renderer.Try again");
      console.info(`Try again after a failed renderer load: ${result.retried}`);
    },
    120_000,
  );
});

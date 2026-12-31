import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATA_MODE_STORAGE_KEY, resetDataModeSession } from "../data-mode";
import { diagramTheme, renderDiagram } from "../diagram-renderer";
import { convertWebMessage } from "../runtime";
import { agent, bootstrap, thread } from "../test/fixtures";
import type { WebMessage } from "../types";
import "../styles.css";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";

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

  it("opens in the message's viewer", async () => {
    render(<Harness messages={[reply("viewer", fence(FLOWCHART))]} />);
    const image = await drawnImage("Search request path in 4.2");
    await userEvent.click(screen.getByRole("button", { name: "View Search request path in 4.2" }));
    const viewer = await screen.findByRole("dialog");
    expect((viewer.querySelector("img.lightbox-image") as HTMLImageElement).src).toBe(image.src);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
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
    };
    const captures = [
      ...(["light", "dark"] as const).flatMap((scheme) => ([1440, 390] as const).flatMap((width) =>
        (["flowchart", "sequence", "invalid"] as const).map((name) => ({ name, palette: "evergreen", scheme, width })))),
      { name: "flowchart", palette: "terracotta", scheme: "light", width: 1440 },
    ] as const;
    for (const { name, palette, scheme, width } of captures) {
      document.documentElement.dataset.consoleTheme = palette;
      await commands.emulateColorScheme(scheme);
      await page.viewport(width, 1000);
      const view = render(<Harness messages={[reply(`shot-${name}-${palette}-${scheme}-${width}`, replies[name])]} />);
      if (name === "invalid") await screen.findByText(/^Couldn't draw this diagram: /u, undefined, { timeout: 15_000 });
      else await drawnImage(name === "flowchart" ? "Search request path in 4.2" : "Opening a conversation");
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
    "keeps the renderer out of the precache and draws offline after one online diagram",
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
    },
    120_000,
  );
});

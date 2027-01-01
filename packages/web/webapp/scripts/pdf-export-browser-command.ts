/// <reference types="@vitest/browser/providers/playwright" />

import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserCommand } from "vitest/node";

/** What the real export of a fictional conversation produced. */
export interface PdfExportVisualsCheck {
  readonly browser: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly milliseconds: number;
  readonly bytes: number;
  readonly pages: number;
  /** Width x height of every picture drawn in the PDF, in order (a page across PDF pages once per piece). */
  readonly pictures: readonly string[];
  /** Image objects in the file: each strip is embedded once. */
  readonly imageObjects: number;
  /** The top-left pixel of the first two pictures (the page, the diagram): the paper's white. */
  readonly corners: readonly (readonly number[])[];
  /** Pixels of the console's Evergreen accent in the first picture: the bars the page's script drew. */
  readonly chartPixels: number;
  readonly text: string;
  /** Requests that reached a local server the pages tried to reach. */
  readonly leaked: readonly string[];
  /** Browser processes and temporary profiles still there after the export, and after a cancelled one. */
  readonly leftAfterExport: readonly string[];
  readonly leftAfterCancel: readonly string[];
  readonly cancelledStatus: string;
}

/**
 * The PDF export through the real built console: its server, its route, its
 * stored reply files, and the browser installed on this computer drawing an
 * HTML page with a script-drawn chart, a Mermaid diagram, an SVG and a WebP,
 * while a page that never finishes is named. Only the thread's rows are
 * written directly.
 */
export const checkPdfExportVisuals: BrowserCommand<[webp: readonly number[]]> = async (_context, webp) => {
  const dist = new URL("../../dist/", import.meta.url);
  const { startWebServer } = await import(/* @vite-ignore */ new URL("server.js", dist).href);
  const { findPdfBrowser, PDF_BROWSER_PROFILE_PREFIX } = await import(/* @vite-ignore */ new URL("pdf-browser.js", dist).href) as {
    findPdfBrowser(): string | undefined; PDF_BROWSER_PROFILE_PREFIX: string;
  };
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const browser = findPdfBrowser();
  if (browser === undefined) throw new Error("This check needs Chrome, Chromium or Edge installed where a system browser lives.");
  const cache = new URL("../node_modules/.cache/", import.meta.url);
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(new URL("pdf-export-", cache).pathname);
  const leaked: string[] = [];
  const canary = createServer((request, response) => { leaked.push(request.url ?? ""); response.end("no"); });
  await new Promise<void>((resolve) => canary.listen(0, "127.0.0.1", resolve));
  const canaryUrl = `http://127.0.0.1:${(canary.address() as { port: number }).port}`;
  // WebRTC is not an ordinary request: no interception sees it, only the browser's own flags stop it.
  const udp = createSocket("udp4");
  udp.on("message", () => { if (!leaked.includes("webrtc")) leaked.push("webrtc"); });
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
  const left = async (): Promise<string[]> => [
    ...execFileSync("ps", ["-ax", "-o", "command="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(PDF_BROWSER_PROFILE_PREFIX)),
    ...(await readdir(tmpdir())).filter((name) => name.startsWith(PDF_BROWSER_PROFILE_PREFIX) && !before.includes(name)),
  ];
  const before = (await readdir(tmpdir())).filter((name) => name.startsWith(PDF_BROWSER_PROFILE_PREFIX));
  let server: { port: number; stateDir: string; stop(): Promise<void> } | undefined;
  try {
    const stateDir = join(root, "state");
    server = await startWebServer({
      port: 0, host: "127.0.0.1", stateDir, voice: false, staticDir: new URL("../dist/", import.meta.url).pathname,
      discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [{ baseUrl: "http://127.0.0.1:44091", source: { schema: "agent-runtime.trace-source.v1", sourceId: "garden",
        label: "Garden Agent", artifactDir: join(root, "garden"), pid: process.pid, status: "running", health: "running",
        startedAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", warnings: [] } }],
      // The agent is as good as stopped: only the console's stored copies can answer.
      fetchImpl: async (input: string) => new URL(input).pathname === "/v1/info"
        ? Response.json({ schema: 1, label: "Garden Agent", model: "fixture/olive", capabilities: { attachments: true } })
        : new Response(null, { status: 503 }),
    }) as NonNullable<typeof server>;
    const base = `http://127.0.0.1:${server.port}`;
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceId: "garden", title: "A fictional garden" }) });
    const { thread } = await created.json() as { thread: { id: string } };

    const chart = `<h4>Weekly garden visitors</h4><canvas id="chart" width="600" height="220" style="width:100%;height:auto"></canvas>
<p>Visitors rose through the spring.</p>
<script>
const context = document.getElementById("chart").getContext("2d");
context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
[12, 18, 15, 22, 30, 28, 35].forEach((value, index) => context.fillRect(20 + index * 82, 200 - value * 5, 56, value * 5));
fetch("${canaryUrl}/fetch").catch(() => {});
new Image().src = "${canaryUrl}/image";
try { new WebSocket("${canaryUrl.replace("http", "ws")}/socket"); } catch {}
try {
  const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
  peer.createDataChannel("canary");
  peer.createOffer().then((offer) => peer.setLocalDescription(offer)).catch(() => {});
} catch {}
</script>`;
    const loop = "<p>A page that never finishes</p><script>for (;;) {}</script>";
    // A clock that never stops changing the page's height.
    const ticking = "<p id=\"clock\">0</p><script>let tick = 0; setInterval(() => { tick += 1; "
      + "document.getElementById(\"clock\").style.height = `${20 + (tick % 40)}px`; }, 20);</script>";
    // Rows that keep arriving for most of a second: the last ones belong on paper too.
    const arriving = "<div id=\"rows\"></div><script>let count = 0; const timer = setInterval(() => { count += 1; if (count === 34) clearInterval(timer); "
      + "document.getElementById(\"rows\").insertAdjacentHTML(\"beforeend\", \"<div style='height:20px'>Row</div>\"); }, 20);</script>";
    // Its name is the page's own: a page that loses it says so, and is taller.
    const nested = `<iframe name="preview" srcdoc="${arriving.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe><script>addEventListener("load", () => { if (!document.querySelector("iframe[name=preview]")) document.body.append("Name lost"); });</script>`;
    // About 6,000 px, all of it on paper.
    const beds = Array.from({ length: 80 }, (_, index) => `<section style="padding:12px 0;border-bottom:1px solid #ddd"><b>Bed ${index + 1}</b>`
      + "<p style=\"margin:4px 0\">Rows of fictional herbs.</p></section>").join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="90" viewBox="0 0 240 90"><rect width="240" height="90" rx="10" fill="#e7f1ec"/>`
      + `<circle cx="45" cy="45" r="28" fill="#24725f"/><image href="${canaryUrl}/svg" width="8" height="8"/></svg>`;
    const files = [
      { id: "chart", name: "visitors.html", type: "text/html", bytes: Buffer.from(chart) },
      { id: "loop", name: "loop.html", type: "text/html", bytes: Buffer.from(loop) },
      { id: "logo", name: "logo.svg", type: "image/svg+xml", bytes: Buffer.from(svg) },
      { id: "beds", name: "beds.html", type: "text/html", bytes: Buffer.from(beds) },
      { id: "clock", name: "clock.html", type: "text/html", bytes: Buffer.from(ticking) },
      { id: "rows", name: "rows.html", type: "text/html", bytes: Buffer.from(arriving) },
      { id: "nested", name: "nested.html", type: "text/html", bytes: Buffer.from(nested) },
      { id: "patch", name: "patch.webp", type: "image/webp", bytes: Buffer.from(webp) },
    ];
    const text = "Here is the fictional garden.\n\n![Weekly visitors](reply-part:chart)\n\n```mermaid\nflowchart LR\n  accTitle: Watering plan\n"
      + "  A[Check soil] --> B{Dry?}\n  B -->|Yes| C[Water beds]\n```\n\n![Garden logo](reply-part:logo)\n\n![Every bed](reply-part:beds)\n\n"
      + "![Ticking clock](reply-part:clock)\n\n![Arriving rows](reply-part:rows)\n\n![Nested rows](reply-part:nested)\n\n![Stuck page](reply-part:loop)\n\nThat is all.";
    const database = new DatabaseSync(join(server.stateDir, "state.sqlite"));
    try {
      const now = "2030-01-02T12:00:00.000Z";
      database.prepare("INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status) VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')")
        .run("answer", thread.id, JSON.stringify([{ type: "text", text }, ...files.map((file) => ({ type: "attachment", id: file.id, artifactId: `artifact-${file.id}`,
          name: file.name, mediaType: file.type, sizeBytes: file.bytes.length, integrityId: `sha256:${"0".repeat(64)}` }))]), now, now);
      for (const file of files) {
        await writeFile(join(server.stateDir, "uploads", `${file.id}.bin`), file.bytes, { mode: 0o600 });
        database.prepare(`INSERT INTO attachments (id, thread_id, message_id, name, content_type, size_bytes, kind, status, uploaded, origin, storage_name, created_at, updated_at)
          VALUES (?, ?, 'answer', ?, ?, ?, ?, 'committed', 1, 'reply', ?, ?, ?)`)
          .run(`reply:answer:${file.id}`, thread.id, file.name, file.type, file.bytes.length, file.type === "image/webp" ? "image" : "document", `${file.id}.bin`, now, now);
      }
    } finally { database.close(); }

    const started = performance.now();
    const response = await fetch(`${base}/api/v1/threads/${thread.id}/export/pdf`, { method: "POST", headers: { origin: base } });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const milliseconds = Math.round(performance.now() - started);
    const leftAfterExport = await left();
    const pictures: string[] = [];
    const corners: number[][] = [];
    let chartPixels = -1;
    let pdfText = "";
    const task = getDocument({ data: bytes.slice() });
    const pdf = await task.promise;
    try {
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const operators = await page.getOperatorList();
        for (const [index, op] of operators.fnArray.entries()) {
          if (op !== OPS.paintImageXObject) continue;
          // A strip drawn on two PDF pages is one shared object: PDF.js keeps it with the document's objects.
          const id = operators.argsArray[index]![0] as string;
          const image = await new Promise<{ width: number; height: number; data: Uint8ClampedArray }>((resolve) =>
            (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, resolve));
          pictures.push(`${image.width}x${image.height}`);
          if (corners.length < 2) corners.push([...image.data.subarray(0, 3)]);
          if (chartPixels < 0) {
            // #24725f, the Evergreen accent the page read from the console's colours.
            const step = image.data.length / (image.width * image.height);
            chartPixels = 0;
            for (let offset = 0; offset < image.data.length; offset += step) {
              if (Math.abs(image.data[offset]! - 0x24) < 6 && Math.abs(image.data[offset + 1]! - 0x72) < 6 && Math.abs(image.data[offset + 2]! - 0x5f) < 6) chartPixels++;
            }
          }
        }
        pdfText += `${(await page.getTextContent()).items.map((item) => "str" in item ? item.str : "").join(" ")}\n`;
      }
    } finally { await task.destroy(); }

    // A reader who gives up: the browser goes with the request.
    const controller = new AbortController();
    const cancelled = fetch(`${base}/api/v1/threads/${thread.id}/export/pdf`, { method: "POST", headers: { origin: base }, signal: controller.signal })
      .then((answer) => String(answer.status), (error: unknown) => (error as Error).name);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    controller.abort();
    const cancelledStatus = await cancelled;
    let leftAfterCancel = await left();
    for (let attempt = 0; attempt < 50 && leftAfterCancel.length > 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      leftAfterCancel = await left();
    }
    return {
      browser: browser.split("/").pop()!, status: response.status, contentType: response.headers.get("content-type"), milliseconds,
      bytes: bytes.length, pages: pdf.numPages, pictures, corners, chartPixels,
      imageObjects: Buffer.from(bytes).toString("latin1").match(/\/Subtype \/Image/gu)?.length ?? 0, text: pdfText, leaked, leftAfterExport, leftAfterCancel, cancelledStatus,
    } satisfies PdfExportVisualsCheck;
  } finally {
    await server?.stop();
    udp.close();
    await new Promise<void>((resolve) => canary.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
};

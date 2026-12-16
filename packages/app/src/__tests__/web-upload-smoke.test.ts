import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWebServer } from "@mono-agent/web";
import { expect, it } from "vitest";

async function hash(chunks: AsyncIterable<Uint8Array>) {
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of chunks) { bytes += chunk.length; digest.update(chunk); }
  return { bytes, sha256: digest.digest("hex") };
}

it.skipIf(process.env.WEB_UPLOAD_SMOKE !== "1")("streams a real 200 MiB picker send to an isolated configured agent", async () => {
  const output = fileURLToPath(new URL("../../../../output/web-upload/", import.meta.url));
  await mkdir(output, { recursive: true });
  const root = await realpath(await mkdtemp(join(output, "isolated-")));
  const stateDir = join(root, "console");
  const agent = fork(new URL("./web-upload-agent.mjs", import.meta.url), [root, stateDir], { execArgv: [], env: { HOME: root, PATH: process.env.PATH } });
  const exited = once(agent, "exit");
  const cleanup: Array<() => Promise<unknown>> = [];
  try {
    const [ready] = await Promise.race([once(agent, "message"), exited.then(() => { throw new Error("Receiver failed to start"); })]);
    const calls: { providerBytes: number; userText: string; rssDelta: number; heapDelta: number; bufferDelta: number }[] = [];
    agent.on("message", value => { if (typeof value !== "string") calls.push(value as typeof calls[number]); });
    const controls: number[] = [];
    const web = await startWebServer({ host: "127.0.0.1", port: 0, name: "Example Console", stateDir, voice: false, env: {}, discoveryIntervalMs: 0, purgeIntervalMs: 0,
      staticDir: fileURLToPath(new URL("../../../web/webapp/dist/", import.meta.url)),
      fetchImpl: (url, init) => {
        if (String(url).endsWith("/v1/upload-turns")) controls.push(Buffer.byteLength(String(init?.body)));
        return fetch(url, init);
      },
      discoverImpl: async () => [{ baseUrl: ready.baseUrl, source: { schema: "agent-runtime.trace-source.v1", sourceId: "example", label: "Example Agent",
        artifactDir: ready.artifactDir, pid: agent.pid!, status: "running", health: "running", startedAt: ready.startedAt, updatedAt: ready.startedAt, warnings: [] } }],
    });
    cleanup.push(() => web.stop());
    const base = `http://127.0.0.1:${web.port}`;
    const created = await fetch(`${base}/api/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "example" }) });
    expect(created.status).toBe(201);
    const { thread } = await created.json() as { thread: { id: string } };
    const files = ["archive", "manifest.unrecognized", "example.svg"].map(name => join(root, name));
    const archive = await open(files[0]!, "wx");
    try {
      for (let i = 0; i < 200; i++) await archive.writeFile(Buffer.alloc(1024 * 1024, i));
    } finally { await archive.close(); }
    await writeFile(files[1]!, "Synthetic attachment");
    await writeFile(files[2]!, "<svg><script>alert(1)</script></svg>");
    const expected = await hash(createReadStream(files[0]!));
    expect(expected.bytes).toBe(209715200);
    const driver = new URL("../../../web/webapp/scripts/web-upload-smoke.ts", import.meta.url);
    const { uploadFromPicker } = await import(driver.href);
    const start = Date.now(), initial = process.memoryUsage();
    let peak = initial.rss, heap = initial.heapUsed, buffers = initial.arrayBuffers;
    const sample = setInterval(() => { const now = process.memoryUsage(); peak = Math.max(peak, now.rss); heap = Math.max(heap, now.heapUsed); buffers = Math.max(buffers, now.arrayBuffers); }, 10);
    cleanup.push(async () => clearInterval(sample));
    const href = await uploadFromPicker(base, thread.id, files, output);
    clearInterval(sample);
    const elapsedMs = Date.now() - start;
    const download = await fetch(new URL(href, base));
    expect(download.headers.get("content-disposition")).toContain("attachment;");
    expect(await hash(download.body!)).toEqual(expected);
    const dir = join(ready.artifactDir, "attachments");
    const saved = await readdir(dir, { recursive: true });
    for (const [index, name] of ["0-archive", "0-manifest.unrecognized", "1-example.svg"].entries()) {
      const path = saved.find(item => item.endsWith(`/${name}`));
      expect(path).toBeDefined();
      expect(await hash(createReadStream(join(dir, path!)))).toEqual(await hash(createReadStream(files[index]!)));
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]?.userText).toContain("0-archive");
    expect(calls[1]?.userText).not.toContain("alert(1)");
    expect(controls).toHaveLength(2);
    const evidence = { ...expected, elapsedMs, controls, webBufferDelta: buffers - initial.arrayBuffers, webRssDelta: peak - initial.rss, webHeapDelta: heap - initial.heapUsed,
      provider: calls.map(({ userText: _, ...metrics }) => metrics) };
    console.info(JSON.stringify(evidence));
    expect(Math.max(...controls)).toBeLessThan(8192);
    expect(calls.every(call => call.providerBytes < 64 * 1024 && call.heapDelta < 100 * 1024 * 1024)).toBe(true);
    expect(heap - initial.heapUsed).toBeLessThan(100 * 1024 * 1024);
    expect(Math.max(buffers - initial.arrayBuffers, ...calls.map(call => call.bufferDelta))).toBeLessThan(180 * 1024 * 1024);

    const post = (path: string, body: unknown) => fetch(`${base}/api/v1/${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const waiting = once(agent, "message");
    agent.send("stall");
    expect((await waiting)[0]).toBe("ready");
    const { attachment } = await (await post("uploads", { name: "unfinished", sizeBytes: 1024 * 1024 })).json() as { attachment: { id: string } };
    expect((await fetch(`${base}/api/v1/uploads/${attachment.id}/content`, { method: "PUT", headers: { "content-type": "application/octet-stream" },
      body: Buffer.alloc(1024 * 1024) })).ok).toBe(true);
    const paused = once(agent, "message", { signal: AbortSignal.timeout(10_000) });
    expect((await post(`threads/${thread.id}/turns`, { text: "", attachmentIds: [attachment.id] })).status).toBe(202);
    expect((await paused)[0]).toBe("paused");
    expect((await readdir(dir)).some(name => name.startsWith(".partial-upload-"))).toBe(true);
    const { thread: other } = await (await post("threads", { sourceId: "example" })).json() as { thread: { id: string } };
    expect((await post(`threads/${other.id}/turns`, { text: "Separate message" })).status).toBe(202);
    await expect.poll(() => calls[2]?.userText, { timeout: 10_000 }).toContain("Separate message");
    expect((await post(`threads/${thread.id}/cancel`, {})).status).toBe(202);
    await expect.poll(async () => (await readdir(dir, { recursive: true })).sort(), { timeout: 10_000 }).toEqual(saved.sort());
    expect(calls).toHaveLength(3);
  } finally {
    for (const close of cleanup.reverse()) await close();
    if (agent.connected) agent.send("stop");
    await exited;
    await rm(root, { force: true, recursive: true });
  }
}, 120_000);

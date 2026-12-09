// Harness-owned, credential-free OpenAI-compatible provider on 127.0.0.1 for
// the fixture agent of fixture-update-apply-harness.mjs (no launchd, no files).
//
// Unarmed, every chat completion is answered at once with one short reply.
// Armed, the next chat completions are HELD: headers and a role chunk are sent,
// then one content chunk every `chunkIntervalMs`, forever, so the agent's turn
// stays busy (streaming, never stalled) until something closes the stream. A
// held request records who closed it: `peer` (the agent side went away, e.g.
// its worker was stopped) or `server` (the harness closed it on cleanup).

import { createServer } from "node:http";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function chunk(model, delta, finish = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 0, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;
}

/**
 * Start the provider. `apiKey`: the bearer the agent must present for a
 * completion (a dummy, fixture-only value); completions without it get 401.
 * Every request is recorded without headers or bodies.
 */
export async function startLoopbackProvider({ apiKey, model = "fixture-model", chunkIntervalMs = 2_000, now = () => new Date() }) {
  const requests = [];
  const sockets = new Set();
  const timers = new Set();
  let armed = false;
  const waiters = [];
  const settleWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.test()) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); }
    }
  };
  const server = createServer((request, response) => {
    const record = { at: now().toISOString(), method: request.method, path: (request.url ?? "").split("?")[0], authorized: false };
    if (requests.length < 200) requests.push(record);
    record.authorized = request.headers.authorization === `Bearer ${apiKey}`;
    // Model discovery may come without the bearer; completions never do.
    if (request.method === "GET" && /\/models$/u.test(record.path)) {
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: "fixture" }] }));
      return;
    }
    if (!record.authorized) {
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "unauthorized" } }));
      return;
    }
    if (request.method !== "POST" || !/\/chat\/completions$/u.test(record.path)) {
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    let size = 0;
    const parts = [];
    request.on("data", (part) => { size += part.length; if (size <= MAX_BODY_BYTES) parts.push(part); });
    request.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { /* answered as non-streaming */ }
      const stream = body.stream === true;
      record.stream = stream;
      if (armed) {
        record.held = true;
        record.chunks = 0;
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        response.write(chunk(model, { role: "assistant", content: "" }));
        const timer = setInterval(() => {
          if (response.writableEnded || response.destroyed) return;
          response.write(chunk(model, { content: "." }));
          record.chunks += 1;
        }, chunkIntervalMs);
        timers.add(timer);
        response.on("close", () => {
          clearInterval(timer);
          timers.delete(timer);
          record.closedAt = now().toISOString();
          record.closedBy = record.closingByServer === true ? "server" : "peer";
          delete record.closingByServer;
          settleWaiters();
        });
        record.close = () => { record.closingByServer = true; response.destroy(); };
        settleWaiters();
        return;
      }
      if (stream) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.write(chunk(model, { role: "assistant", content: "ok" }));
        response.write(chunk(model, {}, "stop"));
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: "chatcmpl-fixture", object: "chat.completion", created: 0, model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      }
      record.answered = true;
    });
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const held = () => requests.filter((record) => record.held === true);
  const waitFor = (test, timeoutMs) => new Promise((resolvePromise, reject) => {
    if (test()) { resolvePromise(); return; }
    const waiter = { test, resolve: () => { clearTimeout(timer); resolvePromise(); } };
    const timer = setTimeout(() => { waiters.splice(waiters.indexOf(waiter), 1); reject(new Error("timed out waiting for the loopback provider")); }, timeoutMs);
    waiters.push(waiter);
  });
  return {
    port,
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    arm: () => { armed = true; },
    disarm: () => { armed = false; },
    held,
    /** Resolve once a held request is open (streaming). */
    waitForHeld: async (timeoutMs) => await waitFor(() => held().some((record) => record.closedAt === undefined), timeoutMs),
    /** Resolve once every held request has been closed (by either side). */
    waitForHeldClosed: async (timeoutMs) => await waitFor(() => held().length > 0 && held().every((record) => record.closedAt !== undefined), timeoutMs),
    /** Secret-free records (no bodies, no headers). */
    records: () => requests.map(({ close: _close, closingByServer: _closing, ...record }) => record),
    close: async () => {
      armed = false;
      for (const record of held()) if (record.closedAt === undefined) record.close?.();
      await waitFor(() => held().every((record) => record.closedAt !== undefined), 2_000).catch(() => undefined);
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

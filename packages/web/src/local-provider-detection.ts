import { get } from "node:http";
import type { LocalProviderStatus } from "./contracts.js";

// The console discovers only same-host loopback operators. Never use a URL,
// credential or header from the browser, agent manifest or saved provider.
const targets = {
  ollama: { port: 11434, path: "/api/tags", list: "models", key: "name" },
  lmstudio: { port: 1234, path: "/v1/models", list: "data", key: "id" },
} as const;
type Local = keyof typeof targets;
const pending = new Map<Local, Promise<LocalProviderStatus>>();
const limit = 256 * 1024;

function probe(id: Local): Promise<LocalProviderStatus> {
  const { port, path, list, key } = targets[id];
  return new Promise((resolve) => {
    // One direct socket: no proxy agent, redirect handling or decompression.
    const request = get({ hostname: "127.0.0.1", port, path, agent: false, maxHeaderSize: 8192,
      signal: AbortSignal.timeout(1500) }, (response) => {
      response.on("error", () => resolve("unavailable"));
      if (response.statusCode !== 200 || Number(response.headers["content-length"]) > limit) {
        resolve("unavailable"); response.destroy(); return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) { resolve("unavailable"); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const entries: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.[list];
          if (!Array.isArray(entries)) return resolve("unavailable");
          if (!entries.length) return resolve("empty");
          resolve(entries.some((entry) => typeof entry?.[key] === "string" && entry[key].trim()) ? "detected" : "unavailable");
        } catch { resolve("unavailable"); }
      });
    });
    request.on("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED" || error.code === "ABORT_ERR" ? "no-response" : "unavailable"));
  });
}

export function detectLocalProvider(id: Local): Promise<LocalProviderStatus> {
  const active = pending.get(id);
  if (active) return active;
  const check = probe(id).finally(() => pending.delete(id));
  pending.set(id, check);
  return check;
}

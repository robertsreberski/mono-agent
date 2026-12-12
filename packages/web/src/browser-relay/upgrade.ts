import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocketServer, type RawData, type WebSocket } from "ws";

import {
  BROWSER_AGENT_SOCKET_PATTERN,
  BROWSER_EXTENSION_SOCKET_PATH,
  BROWSER_HEARTBEAT_MS,
  BROWSER_HELLO_TIMEOUT_MS,
  BROWSER_RELAY_PROTOCOL,
  BrowserProtocolError,
  MAX_AGENT_FRAME_BYTES,
  MAX_EXTENSION_FRAME_BYTES,
  parseExtensionFrame,
  type RelayFrame,
} from "./protocol.js";
import type { BrowserRelay } from "./relay.js";

export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/** Private close codes: a protocol violation, and a protocol version this relay does not speak. */
const CLOSE_PROTOCOL_ERROR = 4400;
const CLOSE_PROTOCOL_VERSION = 4426;

/**
 * `GET /api/v1/browser/extension` on the public console server. Chrome runs on
 * the console's own machine (D9), so only a loopback peer that names a
 * loopback Host and an allowed `chrome-extension://` Origin may upgrade.
 */
export function createExtensionUpgradeHandler(relay: BrowserRelay, allowedOrigins: readonly string[]): {
  readonly handle: UpgradeHandler;
  readonly close: () => void;
} {
  const origins = new Set(allowedOrigins);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_EXTENSION_FRAME_BYTES });
  const handle: UpgradeHandler = (req, socket, head) => {
    if (pathOf(req) !== BROWSER_EXTENSION_SOCKET_PATH) return false;
    const origin = req.headers.origin;
    if (req.method !== "GET" || !loopbackPeer(req) || !loopbackHost(req.headers.host)
      || origin === undefined || !origins.has(origin)) {
      refuse(socket, 403, "Forbidden");
      return true;
    }
    wss.handleUpgrade(req, socket, head, (ws) => acceptExtension(relay, ws));
    return true;
  };
  return { handle, close: () => { for (const client of wss.clients) client.terminate(); wss.close(); } };
}

/**
 * `GET /internal/v1/browser/<capability>/cdp` on the loopback notification
 * ingress: the same local-only rules as its HTTP callbacks (loopback peer,
 * exact `127.0.0.1:<port>` Host, no browser Origin) plus a live capability.
 */
export function createAgentUpgradeHandler(relay: BrowserRelay, port: () => number | undefined): {
  readonly handle: UpgradeHandler;
  readonly close: () => void;
} {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_AGENT_FRAME_BYTES });
  const handle: UpgradeHandler = (req, socket, head) => {
    const match = BROWSER_AGENT_SOCKET_PATTERN.exec(pathOf(req));
    if (match === null) return false;
    const bound = port();
    if (req.method !== "GET" || req.headers.origin !== undefined || req.socket.remoteAddress !== "127.0.0.1"
      || bound === undefined || req.headers.host !== `127.0.0.1:${String(bound)}`) {
      refuse(socket, 403, "Forbidden");
      return true;
    }
    const capability = match[1]!;
    if (!relay.acceptsCapability(capability)) {
      refuse(socket, 401, "Unauthorized");
      return true;
    }
    wss.handleUpgrade(req, socket, head, (ws) => acceptAgent(relay, capability, ws));
    return true;
  };
  return { handle, close: () => { for (const client of wss.clients) client.terminate(); wss.close(); } };
}

function acceptExtension(relay: BrowserRelay, ws: WebSocket): void {
  let handle: ReturnType<BrowserRelay["attachExtension"]> | undefined;
  let alive = true;
  const send = (frame: RelayFrame): void => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
  };
  const fail = (code: number, error: string, message: string): void => {
    send({ type: "error", error: { code: error, message } });
    ws.close(code, closeReason(message));
  };
  const helloTimer = setTimeout(() => fail(CLOSE_PROTOCOL_ERROR, "hello_timeout", "The first frame must be hello."), BROWSER_HELLO_TIMEOUT_MS);
  helloTimer.unref();
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, BROWSER_HEARTBEAT_MS);
  heartbeat.unref();
  ws.on("pong", () => { alive = true; });
  ws.on("message", (data: RawData, binary: boolean) => {
    alive = true;
    if (binary) {
      fail(CLOSE_PROTOCOL_ERROR, "invalid_frame", "Frames are JSON text.");
      return;
    }
    let frame: ReturnType<typeof parseExtensionFrame>;
    try {
      frame = parseExtensionFrame(rawText(data));
    } catch (error) {
      fail(CLOSE_PROTOCOL_ERROR, error instanceof BrowserProtocolError ? error.code : "invalid_frame", error instanceof Error ? error.message : "Invalid frame.");
      return;
    }
    if (frame === undefined) return;
    if (handle === undefined) {
      if (frame.type !== "hello") {
        fail(CLOSE_PROTOCOL_ERROR, "hello_required", "The first frame must be hello.");
        return;
      }
      clearTimeout(helloTimer);
      if (frame.protocol !== BROWSER_RELAY_PROTOCOL) {
        relay.noteRefusedHello(frame.extension, frame.protocol);
        fail(CLOSE_PROTOCOL_VERSION, "protocol_unsupported", `This console speaks mono-agent for Chrome protocol ${String(BROWSER_RELAY_PROTOCOL)}; update the extension or the console.`);
        return;
      }
      handle = relay.attachExtension({ send, close: (code, reason) => ws.close(code, closeReason(reason)) }, frame.extension);
      return;
    }
    handle.receive(frame);
  });
  ws.on("close", () => {
    clearTimeout(helloTimer);
    clearInterval(heartbeat);
    handle?.closed();
  });
  ws.on("error", () => ws.terminate());
}

function acceptAgent(relay: BrowserRelay, capability: string, ws: WebSocket): void {
  const handle = relay.attachAgent(capability, {
    send: (message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); },
    close: (code, reason) => ws.close(code, closeReason(reason)),
  });
  if (handle === undefined) {
    ws.close(4401, "Shared Chrome capability is no longer valid.");
    return;
  }
  ws.on("message", (data: RawData, binary: boolean) => {
    if (binary) {
      ws.close(1003, "CDP frames are JSON text.");
      handle.close();
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(rawText(data)) as unknown;
    } catch {
      ws.close(1007, "Invalid CDP JSON.");
      handle.close();
      return;
    }
    handle.receive(message);
  });
  ws.on("close", () => handle.close());
  ws.on("error", () => ws.terminate());
}

function refuse(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${String(status)} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function pathOf(req: IncomingMessage): string {
  const url = req.url ?? "";
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

/**
 * The request comes from this computer by its loopback address: a loopback
 * peer naming a loopback Host, the same rule the extension's upgrade uses. A
 * proxy on this computer serving another device names that device's host.
 */
export function isLoopbackRequest(req: IncomingMessage): boolean {
  return loopbackPeer(req) && loopbackHost(req.headers.host);
}

function loopbackPeer(req: IncomingMessage): boolean {
  return LOOPBACK_ADDRESSES.has(req.socket.remoteAddress ?? "");
}

function loopbackHost(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${value}`).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data).toString("utf8");
}

/** WebSocket close reasons are limited to 123 bytes. */
function closeReason(reason: string): string {
  return Buffer.byteLength(reason) <= 123 ? reason : Buffer.from(reason).subarray(0, 120).toString("utf8");
}

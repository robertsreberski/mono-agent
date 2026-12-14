import { extensionBuildFacts, type BrowserExtensionFeature, type BrowserExtensionLayout } from "../../src/browser-relay/protocol.js";
import {
  BROWSER_EXTENSION_FEATURES, extensionSocketUrl, PING_INTERVAL_MS, RELAY_PROTOCOL,
  type ConnectionState, type ExtensionFrame, type RelayFrame,
} from "./shared.js";

/** Close codes the relay uses (see BROWSER-RELAY.md). */
const CLOSE_PROTOCOL = 4426;
const CLOSE_REPLACED = 4409;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export interface RelayConnectionOptions {
  /** The console origin to connect to (read fresh for every attempt). */
  readonly consoleUrl: () => Promise<string>;
  readonly version: string;
  /** This build's compiled fingerprint, reported in `hello` only when it is one (64 hex). */
  readonly build?: string;
  /** Where this worker's script sits in its folder, from its own URL; reported only beside `build`. */
  readonly layout?: BrowserExtensionLayout;
  /** The OS Chrome runs on (`chrome.runtime.getPlatformInfo().os`), reported in `hello`. */
  readonly platform?: () => Promise<string | undefined>;
  /** Optional abilities announced in `hello` (protocol 1 stays additive). */
  readonly features?: readonly string[];
  readonly onFrame: (frame: RelayFrame) => void;
  /** The relay answered `hello` with `welcome`, naming the optional relay features it has. */
  readonly onWelcome: (features: readonly string[]) => void;
  /** The socket closed (after a welcome or not). */
  readonly onLost: () => void;
  readonly onState: (state: ConnectionState) => void;
  readonly WebSocketImpl?: typeof WebSocket;
}

/**
 * The service worker's one WebSocket to the console relay: `hello` first,
 * `ping` every 15 s (WebSocket traffic is what keeps an MV3 service worker
 * alive, R9), and reconnects with backoff. The keep-alive alarm calls
 * {@link RelayConnection.ensure} so a worker Chrome stopped anyway comes back.
 */
export class RelayConnection {
  private socket: WebSocket | undefined;
  private welcomed = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private state: ConnectionState = { consoleUrl: "", status: "disconnected", detail: null };

  constructor(private readonly options: RelayConnectionOptions) {}

  get connected(): boolean { return this.welcomed; }
  get current(): ConnectionState { return this.state; }

  private async helloInfo(): Promise<{ version: string; platform?: "mac" | "win" | "linux" | "cros"; features?: BrowserExtensionFeature[]; build?: string; layout?: BrowserExtensionLayout }> {
    let os: string | undefined;
    try { os = await this.options.platform?.(); } catch { os = undefined; }
    const platform = os === "mac" || os === "win" || os === "linux" || os === "cros" ? os : undefined;
    const features = (this.options.features ?? []).filter((feature): feature is BrowserExtensionFeature => BROWSER_EXTENSION_FEATURES.includes(feature as BrowserExtensionFeature));
    return {
      version: this.options.version, ...(platform === undefined ? {} : { platform }), ...(this.options.features === undefined ? {} : { features }),
      ...extensionBuildFacts(this.options.build, this.options.layout),
    };
  }

  /** Connect unless a socket is open or opening. */
  async ensure(): Promise<void> {
    this.stopped = false;
    if (this.socket !== undefined) return;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    const consoleUrl = await this.options.consoleUrl();
    if (this.socket !== undefined) return;
    const Impl = this.options.WebSocketImpl ?? WebSocket;
    let socket: WebSocket;
    try {
      socket = new Impl(extensionSocketUrl(consoleUrl));
    } catch (error) {
      this.setState({ consoleUrl, status: "disconnected", detail: `Cannot connect to ${consoleUrl}: ${String(error)}` });
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    this.welcomed = false;
    this.setState({ consoleUrl, status: "connecting", detail: null });
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      void this.helloInfo().then((extension) => {
        if (this.socket === socket) this.sendRaw(socket, { type: "hello", protocol: RELAY_PROTOCOL, extension });
      });
    });
    socket.addEventListener("message", (event: MessageEvent) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      let frame: RelayFrame;
      try {
        frame = JSON.parse(event.data) as RelayFrame;
      } catch {
        return;
      }
      if (frame.type === "welcome") {
        this.welcomed = true;
        this.attempt = 0;
        this.setState({ consoleUrl, status: "connected", detail: null });
        this.startPings(socket);
        const features = Array.isArray(frame.features) ? frame.features.filter((feature): feature is "share" => feature === "share") : [];
        this.options.onWelcome(features);
        return;
      }
      if (frame.type === "pong") return;
      if (frame.type === "error") {
        this.setState({ ...this.state, detail: frame.error.message });
        return;
      }
      this.options.onFrame(frame);
    });
    socket.addEventListener("close", (event: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      const wasWelcomed = this.welcomed;
      this.welcomed = false;
      this.stopPings();
      const detail = event.code === CLOSE_PROTOCOL
        ? "This extension and the console speak different protocol versions. Update both to the same mono-agent release."
        : event.code === CLOSE_REPLACED ? "Another mono-agent for Chrome connection replaced this one."
          : wasWelcomed ? "The console closed the connection." : `Cannot reach the console at ${consoleUrl}.`;
      this.setState({ consoleUrl, status: "disconnected", detail });
      this.options.onLost();
      if (event.code === CLOSE_PROTOCOL) return;
      this.scheduleRetry(event.code === CLOSE_REPLACED ? RECONNECT_DELAYS_MS.at(-1) : undefined);
    });
  }

  /** Drop the current socket and connect again now (the console URL changed). */
  async restart(): Promise<void> {
    this.attempt = 0;
    const socket = this.socket;
    this.socket = undefined;
    this.stopPings();
    if (socket !== undefined) {
      const wasWelcomed = this.welcomed;
      this.welcomed = false;
      try { socket.close(1000, "Reconnecting"); } catch { /* already closed */ }
      if (wasWelcomed) this.options.onLost();
    }
    await this.ensure();
  }

  /** Close for good (tests and shutdown). */
  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.stopPings();
    if (socket !== undefined) {
      const wasWelcomed = this.welcomed;
      this.welcomed = false;
      try { socket.close(1000, "Stopped"); } catch { /* already closed */ }
      if (wasWelcomed) this.options.onLost();
    }
  }

  send(frame: ExtensionFrame): boolean {
    if (this.socket === undefined || !this.welcomed) return false;
    return this.sendRaw(this.socket, frame);
  }

  private sendRaw(socket: WebSocket, frame: ExtensionFrame): boolean {
    if (socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private startPings(socket: WebSocket): void {
    this.stopPings();
    this.pingTimer = setInterval(() => this.sendRaw(socket, { type: "ping" }), PING_INTERVAL_MS);
  }

  private stopPings(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private scheduleRetry(delay?: number): void {
    if (this.stopped || this.retryTimer !== undefined) return;
    const wait = delay ?? RECONNECT_DELAYS_MS[Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)]!;
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.ensure();
    }, wait);
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    this.options.onState(state);
  }
}

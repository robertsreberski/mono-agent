/**
 * Process-level fixture for the bundled Pi OAuth helper entry, run through
 * vite-node by pi-oauth-login.test.ts with the destination directory as cwd.
 *
 * Modes:
 * - `idle-callback`: the injected login reproduces Pi's loopback callback
 *   server lifecycle (a keep-alive callback request, then `server.close()`
 *   only) while a second connection that never sends a request stays open, as
 *   a browser preconnect does. The real entry must still exit.
 * - `idle-callback-no-exit`: the same login through the exit-code function
 *   alone, proving the fixture's idle socket keeps a process alive.
 * - `terminal-select`: no injected terminal IO; the login waits on a
 *   selection read from the real process stdin.
 */
import { request, createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";

import type { loginPiOAuth } from "@mono-agent/turn/ai";

import { piOAuthLoginExitCode, runPiOAuthLoginEntry } from "../../providers/pi-oauth-login.js";

const mode = process.argv[2];
// vite-node's (already closed) Vite server still exits the process when its
// parent closes stdin. Detach that harness listener so only the helper decides
// whether and how the process exits, exactly as the built entry does.
process.stdin.removeAllListeners("end");

const idleCallbackLogin: typeof loginPiOAuth = async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("Signed in. You may close this page.");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const idle: Socket = connect(port, "127.0.0.1");
  await new Promise<void>((resolve) => idle.once("connect", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const callback = request({
      host: "127.0.0.1",
      port,
      path: "/callback?code=fictional-code&state=fictional-state",
      headers: { connection: "keep-alive" },
    }, (response) => {
      response.resume();
      response.once("end", () => resolve());
    });
    callback.once("error", reject);
    callback.end();
  });
  // Pi's callback server: `close()` stops accepting connections but leaves
  // established keep-alive and idle sockets open.
  server.close();
  return { type: "oauth", access: "fictional-access", refresh: "fictional-refresh", expires: 4_200_000_000_000 };
};

const terminalSelectLogin: typeof loginPiOAuth = async (_providerId, callbacks) => {
  await callbacks.onSelect({
    message: "Select fictional login method:",
    options: [{ id: "browser", label: "Browser" }, { id: "copy_code", label: "Copy code" }],
  });
  return { type: "oauth", access: "unexpected-access", refresh: "unexpected-refresh", expires: 4_200_000_000_000 };
};

const quietIo = { ask: async () => "", write: (text: string) => { process.stdout.write(text); } };

if (mode === "idle-callback") {
  await runPiOAuthLoginEntry(["anthropic"], { login: idleCallbackLogin, io: quietIo });
} else if (mode === "idle-callback-no-exit") {
  process.exitCode = await piOAuthLoginExitCode(["anthropic"], { login: idleCallbackLogin, io: quietIo });
  process.stdout.write("login settled\n");
} else if (mode === "terminal-select") {
  await runPiOAuthLoginEntry(["anthropic"], { login: terminalSelectLogin });
} else {
  process.stderr.write(`Unknown fixture mode: ${String(mode)}\n`);
  process.exitCode = 2;
}

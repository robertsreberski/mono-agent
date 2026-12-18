import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { ASK_PARENT_PARAMETERS } from "@mono-agent/turn/tools";
import { bridgeServer } from "../subagents/antigravity-ask-parent.js";

it("runs the one-tool MCP server over stdio without host access or per-call state", () => {
  const server = bridgeServer();
  expect(server).toEqual({ name: "mono-parent", command: process.execPath, args: ["-e", expect.any(String)], env: [] });
  expect(server.args[1]).not.toMatch(/\brequire\b|\bimport\b|process\.env/u);
  const call = { method: "tools/call", params: { name: "ask_parent", arguments: { question: "Scope?" } } };
  const input = [
    { id: 1, method: "server/discover" }, { id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { method: "notifications/initialized" }, { id: 3, method: "tools/list" }, { method: "notifications/roots/list_changed" },
    { id: 4, ...call }, { id: 5, ...call }, { id: 6, method: "tools/call", params: { name: "other" } },
    { id: 7, method: "unknown" }, { id: 8, method: "ping" }, { id: 9, method: "initialize" },
  ].map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n");
  const result = spawnSync(server.command, server.args, { input: `not JSON\n${input}\n`, encoding: "utf8", env: {}, timeout: 5000 });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  const replies = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(replies[0].error.code).toBe(-32601);
  expect(replies[1].result).toEqual({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mono-parent", version: "1.0.0" } });
  expect(replies[2].result.tools).toEqual([{ name: "ask_parent", description: expect.stringContaining("parent"), inputSchema: ASK_PARENT_PARAMETERS }]);
  expect(replies[3].result).toEqual({ content: [{ type: "text", text: expect.stringContaining("End your turn now") }] });
  expect(replies[4].result).toEqual(replies[3].result);
  expect(replies[5].error.code).toBe(-32602);
  expect(replies[6].error.code).toBe(-32601);
  expect(replies[7].result).toEqual({});
  expect(replies[8].result.protocolVersion).toBe("2025-06-18");
});

it("bounds unterminated shim input", () => {
  const server = bridgeServer();
  const result = spawnSync(server.command, server.args, { input: "x".repeat(1024 * 1024 + 1), env: {}, timeout: 5000 });
  expect(result.status).toBe(1);
});

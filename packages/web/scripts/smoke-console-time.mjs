#!/usr/bin/env node
// Isolated built-service + real CLI proof for console time tracking. Never reads
// the owner's console state, probes a real agent, installs a service or calls a model.
// Requires a built `@mono-agent/web` and `@mono-agent/app` (pnpm --filter '@mono-agent/app...' run build).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startWebServer } from "../dist/server.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../../app/dist/cli.js", import.meta.url));
const timeZone = "Europe/Berlin";
// The service runs on a fixture clock anchored at 11:00 UTC (12:00 or 13:00 in
// Berlin) on the previous local day, so every write and read lands on one
// local date whatever the real time, even across a real midnight.
const civil = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const day = civil(new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date()), -1);
const anchor = Date.parse(`${day}T11:00:00Z`);
const realStart = Date.now();
let shift = 0;
const clock = () => new Date(anchor + shift + (Date.now() - realStart));

// A disposable fixture account home: the CLI's only fail-closed isolation seam.
const tempRoot = await realpath(tmpdir());
const fixture = await mkdtemp(join(tempRoot, "mono-agent-time-smoke-"));
let server;
try {
  const realHome = await realpath(userInfo().homedir);
  assert.ok(fixture.startsWith(`${tempRoot}${sep}`), "fixture must be inside the system temporary directory");
  assert.ok(!fixture.startsWith(`${realHome}${sep}`) && !realHome.startsWith(`${fixture}${sep}`), "fixture must not overlap the real home");
  assert.equal(await realpath(fixture), fixture, "fixture path must be canonical");
  await chmod(fixture, 0o700);
  await writeFile(join(fixture, ".mono-agent-fixture-account-home.json"),
    JSON.stringify({ fixtureId: randomBytes(16).toString("hex"), schema: "mono-agent-fixture-account-home/v1" }), { mode: 0o600 });
  await mkdir(join(fixture, ".mono-agent"), { mode: 0o700 });
  const stateDir = join(fixture, ".mono-agent", "web");
  const cliEnv = { PATH: process.env.PATH ?? "", TMPDIR: tempRoot, HOME: fixture, MONO_AGENT_INTERNAL_FIXTURE_ACCOUNT_HOME: fixture, TZ: timeZone };

  const at = clock().toISOString();
  const start = async () => startWebServer({ port: 0, host: "127.0.0.1", voice: false, stateDir, discoveryIntervalMs: 0, purgeIntervalMs: 0, clock,
    discoverImpl: async () => [{ source: { schema: "agent-runtime.trace-source.v1", sourceId: "fictional-time-agent", label: "Fictional garden assistant",
      artifactDir: fixture, pid: process.pid, status: "running", health: "running", startedAt: at, updatedAt: at, warnings: [] }, baseUrl: "http://127.0.0.1:49999/gui" }],
    fetchImpl: async (input) => {
      assert.ok(String(input).endsWith("/v1/info"), "No agent, provider or media call expected");
      return Response.json({ schema: 1, label: "Fictional garden assistant", model: "fixture/model", models: ["fixture/model"], capabilities: {} });
    } });
  server = await start();
  let base = `http://127.0.0.1:${server.port}`;
  const headers = () => ({ "content-type": "application/json", origin: base });
  const call = async (path, init = {}) => fetch(`${base}/api/v1${path}`, { ...init, headers: { ...headers(), ...init.headers } });

  const thread = async (title) => {
    const response = await call("/threads", { method: "POST", body: JSON.stringify({ sourceId: "fictional-time-agent" }) });
    assert.equal(response.status, 201);
    const { thread: created } = await response.json();
    const renamed = await call(`/threads/${created.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
    assert.ok(renamed.ok, `rename ${renamed.status}`);
    return created.id;
  };
  const garden = await thread("Seed order for the allotment");
  const review = await thread("Quarterly review draft");

  const offState = await (await call("/console/time/tracking")).json();
  assert.equal(offState.tracking.state, "off");
  assert.equal((await call("/console/time/tracking", { headers: { origin: "https://foreign.invalid" } })).status, 403);
  const enabled = (await (await call("/console/time/tracking", { method: "POST", body: JSON.stringify({ action: "enable" }) })).json()).tracking;
  assert.equal(enabled.state, "on");
  const since = Date.parse(enabled.since);
  shift += 5 * 60_000; // all activity below ended before the service's clock
  // Two "devices" overlap; the first conversation to report keeps the shared slots.
  // Two named browser profiles (random synthetic keys).
  const keyA = randomBytes(16).toString("hex"), keyB = randomBytes(16).toString("hex");
  const named = await call("/console/time/device", { method: "POST", body: JSON.stringify({ epoch: enabled.epoch, device: keyA, name: "Kitchen laptop" }) });
  assert.equal(named.status, 200);
  assert.deepEqual((await named.json()).device, { deviceId: 1, name: "Kitchen laptop" });
  const deviceA = { epoch: enabled.epoch, device: keyA, segments: [{ start: since + 1_000, end: since + 61_000, threadId: garden }] };
  const deviceB = { epoch: enabled.epoch, device: keyB, segments: [{ start: since + 31_000, end: since + 91_000, threadId: review }, { start: since + 91_000, end: since + 101_000 }] };
  for (const batch of [deviceA, deviceB]) assert.equal((await call("/console/time/activity", { method: "POST", body: JSON.stringify(batch) })).status, 200);
  const query = new URLSearchParams({ date: day, days: "1", timeZone });
  const before = await (await call(`/console/time/report?${query}`)).json();
  assert.deepEqual(before.totals, { seconds: 100, conversationSeconds: 90, otherSeconds: 10 });
  assert.deepEqual(before.conversations.map((row) => [row.title, row.seconds]), [["Seed order for the allotment", 60], ["Quarterly review draft", 30]]);
  // Each profile's own time; they overlap, so 70 s + 60 s exceed the 100 s total.
  assert.deepEqual(before.devices, [{ deviceId: 2, name: "Browser 2", seconds: 70 }, { deviceId: 1, name: "Kitchen laptop", seconds: 60 }]);
  assert.equal(before.unattributedDeviceSeconds, 0);
  // A delayed duplicate after a lost response, hours later, adds nothing.
  shift += 3 * 3_600_000;
  assert.equal((await call("/console/time/activity", { method: "POST", body: JSON.stringify(deviceB) })).status, 200);
  const after = await (await call(`/console/time/report?${query}`)).json();
  assert.deepEqual(after.totals, before.totals);
  await server.stop(); server = undefined;

  // Only a salted hash of each device key is stored.
  for (const file of ["state.sqlite", "state.sqlite-wal"]) {
    const bytes = await readFile(join(stateDir, file)).catch(() => Buffer.alloc(0));
    assert.ok(!bytes.includes(Buffer.from(keyA)) && !bytes.includes(Buffer.from(keyB)), `raw device key stored in ${file}`);
  }

  // The real CLI, offline, against the same state through the fixture account home.
  const json = JSON.parse((await run(process.execPath, [cli, "web", "time", "--date", day, "--days", "1", "--json"], { env: cliEnv })).stdout);
  assert.equal(json.ok, true);
  const comparable = (report) => ({ ...report, computedAt: undefined, retainedFrom: undefined, tracking: { ...report.tracking, serverTime: undefined } });
  assert.deepEqual(comparable(json.report), comparable(after), "CLI and API reports differ");
  const human = (await run(process.execPath, [cli, "web", "time", "--date", day, "--days", "1"], { env: cliEnv })).stdout;
  assert.match(human, /Total\s+1m/u);
  assert.match(human, /Seed order for the allotment \(Fictional garden assistant\)/u);
  assert.match(human, /By device \(browser profiles; overlapping use counts on each\)\n\s+1m {2}Browser 2\n\s+1m {2}Kitchen laptop/u);
  assert.ok(!human.includes(keyA) && !json.report.devices.some((row) => JSON.stringify(row).includes(keyA)), "device keys never leave the request body");

  // Clear after a restart: the stale epoch is refused and the CLI sees nothing.
  server = await start();
  base = `http://127.0.0.1:${server.port}`;
  const cleared = (await (await call("/console/time/tracking", { method: "POST", body: JSON.stringify({ action: "clear", confirmed: true }) })).json()).tracking;
  assert.equal(cleared.state, "on");
  assert.equal((await call("/console/time/activity", { method: "POST", body: JSON.stringify(deviceA) })).status, 409);
  await server.stop(); server = undefined;
  const emptied = JSON.parse((await run(process.execPath, [cli, "web", "time", "--date", day, "--days", "1", "--json"], { env: cliEnv })).stdout);
  assert.equal(emptied.report.totals.seconds, 0);
  assert.deepEqual(emptied.report.devices, []);
  assert.equal((await lstat(join(stateDir, "state.sqlite"))).mode & 0o077, 0, "state must stay owner-private");
  console.log(`Console time smoke passed: built service + migration, exact-origin routes, two-device union, duplicate retry, two named devices, offline CLI parity (${day}, ${timeZone}), clear fencing.`);
} finally {
  await server?.stop();
  await rm(fixture, { recursive: true, force: true });
}

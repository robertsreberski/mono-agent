import { describe, expect, it } from "vitest";

import * as operatorAdapter from "../index.js";
import * as client from "../client.js";
import type {
  SettingsV2ModelRow,
  SettingsV2ModelRowEdit,
  TuiAdapterOptions,
  TuiAdapterStartResult,
} from "../index.js";

type PublicTypeSmoke = {
  readonly tuiOptions?: TuiAdapterOptions;
  readonly tuiResult?: TuiAdapterStartResult;
};

describe("operator-adapter public API", () => {
  it("exposes the documented TUI API from the root barrel", () => {
    const _typeSmoke: PublicTypeSmoke = {};

    expect(_typeSmoke).toEqual({});
    expect(operatorAdapter.startTuiAdapter).toEqual(expect.any(Function));
    expect(operatorAdapter.loadTuiAdapterConfig).toEqual(expect.any(Function));
    expect(operatorAdapter.redactTuiAdapterConfig).toEqual(expect.any(Function));
    expect(operatorAdapter.TUI_CONFIG_FIELDS.length).toBeGreaterThan(0);
    expect(operatorAdapter.DEFAULT_TUI_BASE_PATH).toBe("/gui");
    expect(operatorAdapter.DEFAULT_TUI_HOST).toBe("127.0.0.1");
    expect(operatorAdapter.DEFAULT_TUI_PORT).toBe(0);
    expect(operatorAdapter.MAX_FRAME_BYTES).toBe(256 * 1024);
    expect(operatorAdapter.TUI_WIRE_SCHEMA).toBe(1);
  });

  it("exposes the same B2b claim and provider model row contracts from root and client", () => {
    const model: SettingsV2ModelRow = { handle: "1".repeat(64), cells: { name: "small" } };
    const edit: SettingsV2ModelRowEdit = { handle: model.handle, cells: { "pricing.input_per_million": 0.1 } };
    expect(operatorAdapter.SETTINGS_V2_CLAIM).toEqual({ version: 2, groups: ["delegation", "tools", "sandbox", "web", "providers", "telegram", "slack", "webhook", "openai-api", "cron", "webhook-endpoints", "trigger-folders", "helpers"] });
    expect(client.SETTINGS_V2_HELPERS_HEADER).toBe("X-Mono-Agent-Settings-Helpers");
    expect(client.settingsV2HelpersNegotiated).toBe(operatorAdapter.settingsV2HelpersNegotiated);
    expect(client.SETTINGS_V2_CLAIM).toBe(operatorAdapter.SETTINGS_V2_CLAIM);
    expect(client.CREDENTIAL_LISTENERS_HEADER).toBe(operatorAdapter.CREDENTIAL_LISTENERS_HEADER);
    expect(client.isSettingsV2Listener).toBe(operatorAdapter.isSettingsV2Listener);
    expect(client.SETTINGS_V2_CRON_HEADER).toBe("X-Mono-Agent-Settings-Cron");
    expect(client.SETTINGS_V2_CRON_HEADER).toBe(operatorAdapter.SETTINGS_V2_CRON_HEADER);
    expect(client.settingsV2CronScope).toBe(operatorAdapter.settingsV2CronScope);
    expect(client.SETTINGS_V2_CRON_DESTINATIONS).toBe(64);
    expect(client.SETTINGS_V2_ENDPOINTS_HEADER).toBe("X-Mono-Agent-Settings-Webhook-Endpoints");
    expect(client.SETTINGS_V2_ENDPOINTS_HEADER).toBe(operatorAdapter.SETTINGS_V2_ENDPOINTS_HEADER);
    expect(client.SETTINGS_V2_ENDPOINTS_HEADER_VALUE).toBe("1");
    expect(client.SETTINGS_V2_TRIGGER_FOLDERS_HEADER).toBe("X-Mono-Agent-Settings-Trigger-Folders");
    expect(client.SETTINGS_V2_TRIGGER_FOLDERS_HEADER).toBe(operatorAdapter.SETTINGS_V2_TRIGGER_FOLDERS_HEADER);
    expect(client.settingsV2EndpointsScope).toBe(operatorAdapter.settingsV2EndpointsScope);
    expect(client.settingsV2EndpointsNegotiated).toBe(operatorAdapter.settingsV2EndpointsNegotiated);
    expect(client.SETTINGS_V2_CREDENTIAL_CHANNELS).toBe(operatorAdapter.SETTINGS_V2_CREDENTIAL_CHANNELS);
    expect(client.settingsV2WebBackendLabel).toBe(operatorAdapter.settingsV2WebBackendLabel);
    expect(["parallel", "searxng", "duckduckgo", "fictional"].map(client.settingsV2WebBackendLabel))
      .toEqual(["Parallel", "SearXNG", "DuckDuckGo", "fictional"]);
    expect(client.parseSettingsV2Edit({ kind: "rows", field: "providers", rows: [{ cells: { id: "grove", type: "lmstudio" }, models: [edit] }] }))
      .toMatchObject({ rows: [{ models: [edit] }] });
  });

  it("does not expose legacy generic TUI default constant names from the root", () => {
    expect("DEFAULT_BASE_PATH" in operatorAdapter).toBe(false);
    expect("DEFAULT_HOST" in operatorAdapter).toBe(false);
    expect("DEFAULT_PORT" in operatorAdapter).toBe(false);
  });
});

it("exposes strict B3 channel effects, rows and credential reconciliation at the package root", async () => {
  const { parseSettingsV2Effects, parseSettingsV2Edit, parseCredentialSaveRequest } = await import("../index.js");
  const effect = { code: "channel-audience-changed", channel: "slack", label: "default channel", before: "CGROVE01", after: "CHARBOR02", names: ["CHARBOR02"], count: 2 };
  expect(parseSettingsV2Effects([effect])).toEqual([effect]);
  const fromNone = { ...effect, before: "None" };
  expect(parseSettingsV2Effects([fromNone])).toEqual([fromNone]);
  expect(() => parseSettingsV2Effects([{ ...effect, before: "arbitrary text" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effect, after: "not-an-id" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effect, names: ["CGROVE01", "CHARBOR02", "CREST03", "CATLAS04"] }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effect, code: "send-scope" }])).toThrow();
  expect(() => parseSettingsV2Edit({ kind: "rows", field: "telegram.commands", rows: [{ cells: { botToken: "fictional" } }] })).toThrow();
  expect(() => parseCredentialSaveRequest({ card: "telegram", mode: "tokens-only", fence: "12345678-1234-4234-8234-123456789012", confirmed: true,
    process: { pid: 42, startedAt: "2030-01-01T00:00:00.000Z" }, fields: { bot: "fictional", allowedIds: "101" } })).toThrow();
});

it("attests clear-only reconciliation in the negotiated public Preview", async () => {
  const { parseSettingsV2Preview } = await import("../index.js");
  const packet = { version: 2, process: { pid: 42, startedAt: "2030-01-01T00:00:00.000Z" }, revision: "a".repeat(64),
    intent: "credential-reconcile", kind: "ready", receipt: "b".repeat(64), expiresAt: "2030-01-01T00:05:00.000Z",
    changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [],
    restartUnavailable: "credential-setup-unfinished", restartChannel: "telegram", clearWithoutConfig: true };
  expect(parseSettingsV2Preview(packet)).toEqual(packet);
  expect(() => parseSettingsV2Preview({ ...packet, intent: "edit" })).toThrow();
  expect(() => parseSettingsV2Preview({ ...packet, changes: [{ field: "telegram.enabled", before: { state: "value", value: true },
    after: { state: "value", value: false } }] })).toThrow();
});

it("exposes listener binding evidence and only bounded listener effect parameters", () => {
  const { parseSettingsV2Snapshot, parseSettingsV2Effects, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = operatorAdapter;
  const socket = { state: "listening", address: "192.0.2.10", port: 8787, start: "12345678-1234-1234-1234-123456789012", loopback: false, bearerRequired: true };
  const snapshot = { version: 2, process: { pid: 42, startedAt: "2030-01-02T00:00:00.000Z" }, group: "webhook", revision: "a".repeat(64),
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "webhook").map((id) => ({ id, saved: { state: "unset" } })),
    undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    listener: { inEffect: socket, bearer: "stored", durableBearer: true } };
  expect(parseSettingsV2Snapshot(snapshot).listener?.inEffect).toEqual(socket);
  expect(operatorAdapter.parseSettingsV2Edit({ kind: "set", field: "webhook.host", value: "[::1]" })).toEqual({ kind: "set", field: "webhook.host", value: "::1" });
  const refused = { state: "refused", reason: "bearer-required" };
  expect(parseSettingsV2Snapshot({ ...snapshot, listener: { ...snapshot.listener, inEffect: refused } }).listener?.inEffect).toEqual(refused);
  expect(() => parseSettingsV2Snapshot({ ...snapshot, listener: { ...snapshot.listener, inEffect: { ...refused, reason: "bind-failed" } } })).toThrow();
  for (const inEffect of [{ ...socket, bearerRequired: false }, { ...socket, port: 0 }, { ...socket, address: "https://example.com" }, { ...socket, address: "::::" },
    { ...socket, apiKey: "synthetic-redaction-check" }, { ...socket, state: "unknown" }]) {
    expect(() => parseSettingsV2Snapshot({ ...snapshot, listener: { ...snapshot.listener, inEffect } })).toThrow();
  }
  const effect = { code: "listener-exposure-changed", channel: "webhook", address: "::1", port: 0, before: "Other machines", after: "Not exposed" };
  expect(parseSettingsV2Effects([effect])).toEqual([effect]);
  expect(() => parseSettingsV2Effects([{ ...effect, channel: "telegram" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...effect, port: 65536 }])).toThrow();
  expect(() => parseSettingsV2Effects([{ code: "attachment-budget-changed", channel: "webhook", mb: 0.0000001 }])).toThrow();
});

it("limits retention parameters to retention effects and allows a zero Webhook run limit", async () => {
  const { parseSettingsV2Effects } = await import("../index.js");
  const retention = { beforeMs: 300000, afterMs: 60000, beforeCount: 100, afterCount: 90 };
  const retentionEffect = { code: "channel-retention-changed", channel: "webhook", retention };
  const limitEffect = { code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 1200000, afterMs: 0 } };
  expect(parseSettingsV2Effects([retentionEffect, limitEffect])).toEqual([retentionEffect, limitEffect]);
  expect(() => parseSettingsV2Effects([{ code: "listener-exposure-changed", channel: "webhook", retention }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...retentionEffect, runLimit: limitEffect.runLimit }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...limitEffect, channel: "openai-api" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...limitEffect, runLimit: { ...limitEffect.runLimit, afterMs: 86400001 } }])).toThrow();
});

it("decodes bounded Telegram-only polling watchdog effects and loaded evidence", () => {
  const { parseSettingsV2Snapshot, parseSettingsV2Effects, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS } = operatorAdapter;
  const watchdog = { code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 } };
  expect(parseSettingsV2Effects([watchdog])).toEqual([watchdog]);
  expect(() => parseSettingsV2Effects([{ ...watchdog, channel: "slack" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...watchdog, code: "channel-activation" }])).toThrow();
  expect(() => parseSettingsV2Effects([{ ...watchdog, pollWatchdog: { beforeMs: 3600001, afterMs: 0 } }])).toThrow();
  const snapshot = (group: "telegram" | "slack") => ({ version: 2, group, revision: "a".repeat(64),
    process: { pid: 42, startedAt: "2030-01-02T00:00:00.000Z" }, undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: { state: "unset" } })) });
  expect(parseSettingsV2Snapshot({ ...snapshot("telegram"), loadedTelegramPollWatchdogMs: 0 }).loadedTelegramPollWatchdogMs).toBe(0);
  expect(() => parseSettingsV2Snapshot({ ...snapshot("slack"), loadedTelegramPollWatchdogMs: 0 })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot("telegram"), loadedTelegramPollWatchdogMs: -1 })).toThrow();
});

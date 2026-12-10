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
    expect(operatorAdapter.SETTINGS_V2_CLAIM).toEqual({ version: 2, groups: ["delegation", "tools", "sandbox", "web", "providers", "telegram", "slack"] });
    expect(client.SETTINGS_V2_CLAIM).toBe(operatorAdapter.SETTINGS_V2_CLAIM);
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

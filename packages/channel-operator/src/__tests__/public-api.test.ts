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
    expect(operatorAdapter.SETTINGS_V2_CLAIM).toEqual({ version: 2, groups: ["delegation", "tools", "sandbox", "web", "providers"] });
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

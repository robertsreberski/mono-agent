import { MAX_INFO_BUILD_BYTES } from "@mono-agent/contracts";
import { describe, expect, it } from "vitest";

import { startTuiAdapter, type TuiAdapterInfo } from "../index.js";

const build = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean" } as const;

describe("operator build identity", () => {
  it.each([
    ["legacy", undefined, undefined],
    ["malformed", { ...build, commit: "not a commit" }, undefined],
    ["oversized allowlisted field", { ...build, version: `1.2.3+${"a".repeat(MAX_INFO_BUILD_BYTES)}` }, undefined],
    ["valid with a large future field", { ...build, future: "a".repeat(MAX_INFO_BUILD_BYTES) }, build],
  ])("keeps a %s build field from affecting liveness", async (_label, input, expected) => {
    const adapter = await startTuiAdapter({ port: 0, responder: { respond: async () => ({ text: "ok" }) },
      info: { label: "Fixture", ...(input === undefined ? {} : { build: input }) } satisfies TuiAdapterInfo });
    try {
      const response = await fetch(adapter.infoUrl);
      expect(response.status).toBe(200);
      const body = await response.json() as { build?: unknown; startedAt?: string };
      expect(body).toMatchObject({ schema: 1, label: "Fixture", pid: process.pid });
      expect(body.build).toEqual(expected);
      expect(body.startedAt).toBe(expected === undefined ? undefined : new Date(performance.timeOrigin).toISOString());
    } finally { await adapter.stop(); }
  });
});

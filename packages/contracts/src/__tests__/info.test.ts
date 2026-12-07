import { describe, expect, it } from "vitest";

import { MAX_INFO_BUILD_BYTES, parseBuildIdentity } from "../info.js";

const build = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean", closureId: "b".repeat(16), nodeAbi: "137" } as const;

describe("parseBuildIdentity", () => {
  it("bounds the recognized projection, not the future fields on the raw object", () => {
    const raw = { ...build, future: { details: "x".repeat(MAX_INFO_BUILD_BYTES) }, extra: true };
    expect(parseBuildIdentity(raw)).toEqual(build);
  });

  it("rejects an oversized recognized field", () => {
    expect(parseBuildIdentity({ ...build, version: `1.2.3+${"x".repeat(MAX_INFO_BUILD_BYTES)}` })).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["a string", "1.2.3"],
    ["an array", []],
    ["an invalid ABI", { ...build, nodeAbi: "unknown" }],
    ["an invalid source state", { ...build, sourceState: "unknown" }],
  ])("rejects %s as build input", (_description, input) => {
    expect(parseBuildIdentity(input)).toBeUndefined();
  });
});

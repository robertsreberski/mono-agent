import { describe, expect, it } from "vitest";

import { handoffEndpoint, isHandoffPins, parseHandoffLsRemote } from "../service/update/handoff-tips.js";
import { DEFAULT_TRUSTED_UPSTREAMS } from "../service/update/upstream.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

describe("handoff tip resolution", () => {
  it("uses the built-in HTTPS upstream, or only the first owner-trusted entry", () => {
    expect(handoffEndpoint(undefined)).toMatchObject({ url: DEFAULT_TRUSTED_UPSTREAMS[0], transport: "https", publicDefault: true });
    expect(handoffEndpoint(["/srv/example/upstream.git", DEFAULT_TRUSTED_UPSTREAMS[0]])).toMatchObject({ url: "/srv/example/upstream.git", transport: "file" });
    // No fallback past an unusable first entry.
    expect(handoffEndpoint(["not a remote", DEFAULT_TRUSTED_UPSTREAMS[0]])).toBeUndefined();
    expect(handoffEndpoint([])).toBeUndefined();
  });

  it("parses exactly main and the installed tag, peeling an annotated tag", () => {
    expect(parseHandoffLsRemote(`${A}\trefs/heads/main\n${B}\trefs/tags/v1.2.3\n${C}\trefs/tags/v1.2.3^{}\n`, "1.2.3"))
      .toEqual({ mainCommit: A, tagObject: B, tagCommit: C });
    // A lightweight tag is its own commit; refs that merely end like a requested one are ignored.
    expect(parseHandoffLsRemote(`${A}\trefs/heads/main\n${C}\trefs/tags/v1.2.3\n${B}\trefs/remotes/x/refs/heads/main\n`, "1.2.3"))
      .toEqual({ mainCommit: A, tagObject: C, tagCommit: C });
  });

  it("refuses a missing tag, a missing main, duplicates and malformed listings", () => {
    expect(parseHandoffLsRemote(`${A}\trefs/heads/main\n`, "1.2.3")).toMatchObject({ code: "npm-baseline-unproved" });
    expect(parseHandoffLsRemote(`${B}\trefs/tags/v1.2.3\n`, "1.2.3")).toMatchObject({ code: "upstream-unreachable" });
    expect(parseHandoffLsRemote(`${A}\trefs/heads/main\n${B}\trefs/heads/main\n${C}\trefs/tags/v1.2.3\n`, "1.2.3")).toMatchObject({ code: "upstream-unreachable" });
    expect(parseHandoffLsRemote(`${A} refs/heads/main\n`, "1.2.3")).toMatchObject({ code: "upstream-unreachable" });
    expect(parseHandoffLsRemote(`zz\trefs/heads/main\n${C}\trefs/tags/v1.2.3\n`, "1.2.3")).toMatchObject({ code: "upstream-unreachable" });
  });

  it("validates cached pins strictly", () => {
    const pins = { endpoint: "/srv/example/upstream.git", installedVersion: "1.2.3", tagObject: B, tagCommit: C, mainCommit: A };
    expect(isHandoffPins(pins)).toBe(true);
    expect(isHandoffPins({ ...pins, extra: 1 })).toBe(false);
    expect(isHandoffPins({ ...pins, installedVersion: "latest" })).toBe(false);
    expect(isHandoffPins({ ...pins, mainCommit: "main" })).toBe(false);
  });
});

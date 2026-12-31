import { describe, expect, it } from "vitest";

import { REPLY_REFERENCE_FAILURE_CODES, formatReplyReference, parseReplyReference } from "../reply-references.js";

const partId = "0b7f6c1e-52b4-4d0e-9a55-3f1f0a7c9d21";

describe("reply references", () => {
  it("round-trips a part id", () => {
    const destination = formatReplyReference({ kind: "part", partId });
    expect(destination).toBe(`reply-part:${partId}`);
    expect(parseReplyReference(destination)).toEqual({ kind: "part", partId });
  });

  it.each(REPLY_REFERENCE_FAILURE_CODES)("round-trips the %s failure", (code) => {
    const destination = formatReplyReference({ kind: "failure", code });
    expect(destination).toBe(`reply-part:failed-${code}`);
    expect(parseReplyReference(destination)).toEqual({ kind: "failure", code });
  });

  it.each(["", "tmp/chart.png", "https://example.com/a.png", "reply-part:", "reply-part:failed-", "reply-part:failed-other",
    "reply-part:../secret", "reply-part:a b", "reply-part:a)", "REPLY-PART:abc", `reply-part:${"a".repeat(129)}`])(
    "ignores %j", (destination) => expect(parseReplyReference(destination)).toBeUndefined());

  it("refuses an id it could not read back", () => {
    expect(() => formatReplyReference({ kind: "part", partId: "failed-not_found" })).toThrow("Invalid reply reference.");
    expect(() => formatReplyReference({ kind: "part", partId: "a/b" })).toThrow("Invalid reply reference.");
  });
});

import { describe, expect, it } from "vitest";
import { findConversationReferences } from "./conversation-references";

const ref = "web:b767ba48-049c-4107-8a11-22058763d286";
const dated = `${ref}#2030-04-15`;
const upper = `web:${ref.slice(4).toUpperCase()}`;

describe("conversation references", () => {
  it.each([ref, dated, upper, `\`${dated}\``, `**${ref}**`, `(${ref}).`])("finds the raw range of %s", (source) => {
    const raw = source.includes(dated) ? dated : source.includes(upper) ? upper : ref;
    expect(findConversationReferences(source)).toEqual([{ raw, start: source.indexOf(raw) }]);
  });

  it("keeps repeated occurrences and punctuation in their original places", () => {
    const source = `🌲 &amp; ${ref},${dated};\n\`${upper}\` and ${ref}!`;
    const matches = findConversationReferences(source);
    expect(matches.map(({ raw }) => raw)).toEqual([ref, dated, upper, ref]);
    for (const { start, raw } of matches) expect(source.slice(start, start + raw.length)).toBe(raw);
  });

  it("does not highlight a rejected occurrence instead of an identical later match", () => {
    const source = `not${ref} &amp; ${ref}`;
    expect(findConversationReferences(source)).toEqual([{ raw: ref, start: source.lastIndexOf(ref) }]);
  });

  it.each([
    "web:abc", ref.slice(0, -1), `${ref}0`, `${ref}-foo`, ref.replace("-8", "-x"),
    `not${ref}`, `${ref}#2030-1`, `\`run ${ref}\``, `\`\`\`txt\n${ref}\n\`\`\``,
    `~~~\n${ref}`, `    ${ref}`, `> \`\`\`\n> ${ref}\n> \`\`\``,
    `https://example.test/${ref}`, `https://example.test/?q=${ref}`,
    `[${ref}](https://example.test)`, `[\`${ref}\`](https://example.test)`,
    `[${ref}][notes]\n\n[notes]: https://example.test`,
  ])("ignores %s", (source) => {
    expect(findConversationReferences(source)).toEqual([]);
  });
});

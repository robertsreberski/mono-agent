/**
 * Commit subjects and release notes come from the upstream repository or a
 * GitHub release: untrusted plain text. Strip terminal escapes, control and
 * bidirectional-override characters, then cap by UTF-8 bytes on a code-point
 * boundary so a renderer can neither be steered nor flooded.
 */

// CSI/OSC/other escape sequences, then remaining C0/C1 controls (tab and
// newline are handled separately), then bidi embedding/override/isolate marks.
export const ANSI_ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu;
export const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu;
export const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

interface SanitizedText {
  readonly text: string;
  readonly truncated: boolean;
}

export function sanitizeUntrustedText(
  value: string,
  options: { readonly maxBytes: number; readonly multiline: boolean },
): SanitizedText {
  let text = value.replace(/\r\n?/gu, "\n").replace(ANSI_ESCAPES, "").replace(BIDI_CONTROLS, "");
  text = options.multiline
    ? text.replace(/\t/gu, "  ").replace(CONTROL_CHARACTERS, "").replace(/\n{3,}/gu, "\n\n")
    : text.replace(/[\t\n]+/gu, " ").replace(CONTROL_CHARACTERS, "").replace(/ {2,}/gu, " ");
  text = text.trim();
  return truncateUtf8(text, options.maxBytes);
}

function truncateUtf8(text: string, maxBytes: number): SanitizedText {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += character.length;
  }
  return { text: text.slice(0, end).trimEnd(), truncated: true };
}

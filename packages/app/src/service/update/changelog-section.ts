/**
 * Mirror of the release grammar in scripts/check-changelog.mjs and
 * scripts/release/changelog-section.mjs: a released section is headed
 * `## <version> — <title> (<YYYY-MM-DD>)` and ends at the next `## ` heading.
 * Returns the trimmed body, or undefined when the version has no section.
 */
const VERSION_HEADING_PATTERN = /^## (\S+) — (.+) \((\d{4}-\d{2}-\d{2})\)$/u;

export function extractChangelogSection(text: string, version: string): string | undefined {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  let start: number | undefined;
  let end = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.startsWith("## ")) continue;
    if (start !== undefined) {
      end = index;
      break;
    }
    if (VERSION_HEADING_PATTERN.exec(line)?.[1] === version) start = index + 1;
  }
  if (start === undefined) return undefined;
  const body = lines.slice(start, end);
  while (body.length > 0 && body[0]!.trim() === "") body.shift();
  while (body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
  return body.join("\n");
}

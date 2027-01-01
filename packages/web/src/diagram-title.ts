/**
 * A Mermaid diagram's own title: `accTitle`, else a front-matter `title`, else
 * "Diagram". Shared by the console, which captions a drawing with it, and the
 * PDF export, which prints the same caption under the same drawing.
 */
export function diagramTitle(code: string): string {
  const accessible = /^\s*accTitle\s*:\s*(.+?)\s*$/mu.exec(code)?.[1];
  const front = /^\s*---\s*\n(?:.*\n)*?\s*title\s*:\s*(.+?)\s*\n(?:.*\n)*?\s*---/u.exec(code)?.[1];
  return accessible ?? front?.replace(/^(["'])(.*)\1$/u, "$2") ?? "Diagram";
}

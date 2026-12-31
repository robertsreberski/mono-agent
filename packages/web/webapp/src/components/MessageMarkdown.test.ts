import { describe, expect, it } from "vitest";
import { leavesConsole, markdownUrl, namesLocalFile } from "./MessageMarkdown";

const base = "https://console.test/app/?thread=one";
const leaves = (href: string | undefined) => leavesConsole(href, base, "https://console.test");

describe("links that leave the console", () => {
  it.each([
    "https://example.test/map", "HTTP://example.test", "http://example.test:8080/",
    // Written with a scheme: always opened elsewhere, as before, wherever it points.
    "https://console.test/app/", "https://[not a host",
    // No scheme, another site all the same.
    "//example.test/map", "//example.test", "///example.test/map", "/\\example.test/map", "\\\\example.test/map",
    "  //example.test/map", "\t//example.test/map", "/\t/example.test/map", "//EXAMPLE.test", "//console.test:8443/app/",
    "//user@example.test/", "//console.test.example.test/",
  ])("treats %j as external", (href) => {
    expect(leaves(href)).toBe(true);
  });

  it.each([
    undefined, "", "#top", "?thread=two", "/", "/app/?thread=two", "notes.md", "./notes.md", "../notes.md",
    "//console.test/app/", "/%5Cexample.test/map", "/path//example.test", "example.test/map",
    // Not the web: the browser hands these to something else or refuses them.
    "mailto:morgan@example.test", "tel:+15550100", "web:b767ba48-049c-4107-8a11-22058763d286", "//[", "http",
  ])("keeps %j in the console", (href) => {
    expect(leaves(href)).toBe(false);
  });

  it("reads the document's own base and origin by default", () => {
    expect(leavesConsole("//example.test/map")).toBe(true);
    expect(leavesConsole(`//${window.location.host}/next`)).toBe(false);
    expect(leavesConsole("/next")).toBe(false);
  });
});

describe("links to files on the agent's computer", () => {
  it.each(["tmp/report.pdf", "./notes.md", "../notes.md", "/srv/example/report.pdf", "src/app.ts:12", "file:///srv/example/a.pdf"])("recognises %j", (href) => {
    expect(namesLocalFile(href)).toBe(true);
  });

  it.each(["#note-1", "?thread=two", "/", "/?thread=two", "/api/v1/uploads/one/content", "https://example.test/a.pdf", "//example.test/a.pdf", "mailto:morgan@example.test", "obsidian://open?vault=Example"])("leaves %j alone", (href) => {
    expect(namesLocalFile(href)).toBe(false);
  });
});

describe("the URLs Markdown keeps", () => {
  it.each(["tmp/report.pdf", "src/a:b.ts", "#top", "?a=b:c", "https://example.test", "mailto:morgan@example.test", "tel:+15550100", "obsidian://open?vault=Example", "bear://x-callback-url/open-note?id=1", "file:///srv/example/a.pdf"])("keeps %j", (url) => {
    expect(markdownUrl(url, "href")).toBe(url);
  });

  it.each(["javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "vbscript:x", "blob:https://example.test/1", "unknown-app://open"])("drops %j", (url) => {
    expect(markdownUrl(url, "href")).toBe("");
  });

  it("does not load a picture from a file address", () => {
    expect(markdownUrl("file:///srv/example/a.png", "src")).toBe("");
  });
});

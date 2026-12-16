import { describe, expect, it } from "vitest";
import { leavesConsole } from "./MessageMarkdown";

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

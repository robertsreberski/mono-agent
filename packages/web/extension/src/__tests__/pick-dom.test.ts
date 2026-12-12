// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";

import { cropBox, htmlExcerpt, PICK_HTML_MAX, PICK_TEXT_MAX, uniqueSelector, visibleText } from "../pick-dom.js";

const $ = (selector: string): Element => document.querySelector(selector)!;

beforeEach(() => {
  document.body.innerHTML = `
<main>
  <form id="profile" aria-label="Profile">
    <label>Name <input name="displayName" value="Morgan"></label>
    <button type="submit" data-testid="save">Save changes</button>
    <button type="button">Cancel</button>
  </form>
  <ul class="plans">
    <li><a href="/plans/basic">Basic</a></li>
    <li><a href="/plans/team">Team</a></li>
    <li><a href="/plans/team">Team (annual)</a></li>
  </ul>
  <section><div><span>One</span></div></section>
  <section><div><span>Two</span></div></section>
  <button aria-label="Close dialog">×</button>
  <div id="1st-place">first</div>
</main>`;
});

describe("uniqueSelector", () => {
  it("prefers an id, then a test id, an accessible label or a form name", () => {
    expect(uniqueSelector($("#profile"))).toBe("#profile");
    expect(uniqueSelector($("[data-testid=save]"))).toBe('button[data-testid="save"]');
    expect(uniqueSelector($("[aria-label='Close dialog']"))).toBe('button[aria-label="Close dialog"]');
    expect(uniqueSelector($("input"))).toBe('input[name="displayName"]');
    // An id that is not a CSS identifier is escaped (or, where the DOM cannot match the escape, replaced by a path).
    const odd = $("[id='1st-place']");
    expect(document.querySelector(uniqueSelector(odd))).toBe(odd);
  });

  it("uses the shortest unique path when nothing names the element", () => {
    const second = document.querySelectorAll("section")[1]!.querySelector("span")!;
    const selector = uniqueSelector(second);
    expect(document.querySelectorAll(selector)).toHaveLength(1);
    expect(document.querySelector(selector)).toBe(second);
    expect(selector).toBe("section:nth-of-type(2) > div > span");
    const cancel = $("#profile button[type=button]");
    expect(uniqueSelector(cancel)).toBe("#profile > button:nth-of-type(2)");
    expect(uniqueSelector($("ul"))).toBe("ul");
  });

  it("always matches exactly the picked element", () => {
    for (const element of document.querySelectorAll("*")) {
      const selector = uniqueSelector(element);
      expect(document.querySelectorAll(selector), selector).toHaveLength(1);
      expect(document.querySelector(selector)).toBe(element);
    }
  });
});

describe("htmlExcerpt and visibleText", () => {
  it("drops scripts, styles, comments and inline handlers, and shortens long attribute values", () => {
    const card = document.createElement("div");
    card.innerHTML = `<!-- note --><style>.x{}</style><script>alert(1)</script><a href="/${"a".repeat(300)}" onclick="track()">Open</a>`;
    document.body.append(card);
    const html = htmlExcerpt(card);
    expect(html).not.toContain("script");
    expect(html).not.toContain("style");
    expect(html).not.toContain("note");
    expect(html).not.toContain("onclick");
    expect(html).toMatch(/href="\/a{118}…"/u);
    expect(card.innerHTML).toContain("<script>");
  });

  it("cuts a large element at a tag boundary within the limit", () => {
    const list = document.createElement("ol");
    list.innerHTML = Array.from({ length: 200 }, (_, index) => `<li>Example item ${String(index)}</li>`).join("");
    const html = htmlExcerpt(list);
    expect(html.length).toBeLessThanOrEqual(PICK_HTML_MAX);
    expect(html.endsWith("…")).toBe(true);
    expect(html.slice(0, -1).endsWith("</li>")).toBe(true);
  });

  it("collapses whitespace and bounds the text", () => {
    expect(visibleText($("form"))).toBe("Name Save changes Cancel");
    const long = document.createElement("p");
    long.textContent = "word ".repeat(200);
    expect(visibleText(long)).toHaveLength(PICK_TEXT_MAX);
  });
});

describe("cropBox", () => {
  it("crops the element plus a margin in device pixels, clamped to the capture", () => {
    expect(cropBox({ x: 100, y: 50, width: 40, height: 20 }, 2, { width: 2560, height: 1600 })).toEqual({ x: 184, y: 84, width: 112, height: 72 });
    expect(cropBox({ x: 2, y: 2, width: 10, height: 10 }, 1, { width: 100, height: 100 })).toEqual({ x: 0, y: 0, width: 20, height: 20 });
    expect(cropBox({ x: 500, y: 500, width: 10, height: 10 }, 1, { width: 100, height: 100 })).toBeUndefined();
  });
});

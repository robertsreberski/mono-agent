// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parsePickDetails } from "../../../src/browser-pick.js";
import {
  cropBox, cropRect, cropRefusal, pickMetadata, describeElement, htmlExcerpt, isSensitiveField, PICK_HTML_MAX, PICK_TEXT_MAX, pickDetails, redactedExcerpt,
  screenshotRefusal, sourceHint, uniqueSelector, visibleText, visibleTextRedacted,
} from "../pick-dom.js";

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
    expect(cropBox({ x: 100, y: 50, width: 40, height: 20 }, 2, { width: 2560, height: 1600 }, 8)).toEqual({ x: 184, y: 84, width: 112, height: 72 });
    expect(cropBox({ x: 2, y: 2, width: 10, height: 10 }, 1, { width: 100, height: 100 }, 8)).toEqual({ x: 0, y: 0, width: 20, height: 20 });
    expect(cropBox({ x: 500, y: 500, width: 10, height: 10 }, 1, { width: 100, height: 100 })).toBeUndefined();
  });

  it("widens the crop around the element for context, and keeps tiny elements visible", () => {
    expect(cropRect({ x: 100, y: 50, width: 40, height: 20 })).toEqual({ x: 76, y: 26, width: 88, height: 68 });
    expect(cropRect({ x: 10, y: 10, width: 200, height: 100 })).toEqual({ x: -14, y: -14, width: 248, height: 148 });
    expect(cropBox(cropRect({ x: 100, y: 50, width: 40, height: 20 }), 2, { width: 2560, height: 1600 })).toEqual({ x: 152, y: 52, width: 176, height: 136 });
  });
});

describe("redaction", () => {
  it("never copies field values, hidden values or credentials into the excerpt", () => {
    const form = document.createElement("form");
    form.innerHTML = `<input name="fullName" value="Avery Example"><input type="hidden" name="csrf" value="example-csrf-value">
<input type="password" value="hunter2"><input type="submit" value="Save changes"><textarea name="note">Private note</textarea>
<a href="/orders?token=abc123&amp;page=2" data-session-token="example-session-123">Orders</a>
<img srcset="/a.png?sig=xyz 1x, /b.png 2x" src="https://cdn.example.test/p.png?key=k1" style="background: url('/bg.png?auth=z')">
<div data-id="a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e" nonce="n0nce">ok</div>`;
    document.body.append(form);
    const { html, redacted } = redactedExcerpt(form);
    for (const leaked of ["Avery Example", "example-csrf-value", "hunter2", "Private note", "abc123", "example-session-123", "xyz", "k1", "auth=z", "a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e", "n0nce"]) {
      expect(html, leaked).not.toContain(leaked);
    }
    expect(html).toContain('value="Save changes"');
    expect(html).toContain("token=[redacted]&amp;page=2");
    expect(redacted).toBeGreaterThanOrEqual(10);
    // The page itself is untouched.
    expect(form.querySelector("input")!.getAttribute("value")).toBe("Avery Example");
  });

  it("reads no field contents into the text, and redacts credential-looking words", () => {
    const box = document.createElement("div");
    box.innerHTML = "<span>API key a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e</span><textarea>typed secret</textarea>";
    document.body.append(box);
    const { text, redacted } = visibleTextRedacted(box);
    expect(text).not.toContain("a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e");
    expect(text).not.toContain("typed secret");
    expect(redacted).toBe(1);
  });

  it("does not build selectors from credential-looking names", () => {
    const tokenized = document.createElement("button");
    tokenized.id = "a1".repeat(16);
    tokenized.textContent = "Go";
    document.body.append(tokenized);
    const selector = uniqueSelector(tokenized);
    expect(selector).not.toContain("a3f9c2e1b7d84f6a9c0e2b4d6f8a1c3e");
    expect(document.querySelector(selector)).toBe(tokenized);
    expect(describeElement(tokenized)).toBe("button");
  });

  it("does not leak protocol-relative credentials into excerpts, labels or text", () => {
    const url = "//viewer:example@shop.example/orders?token=dummy";
    document.body.innerHTML = `<a href="${url}" aria-label="${url}">${url}</a>`;
    const link = $("a");
    const note = JSON.stringify([uniqueSelector(link), htmlExcerpt(link), visibleText(link), pickDetails(link, window)]);
    expect(note).not.toContain("viewer:example");
    expect(note).not.toContain("dummy");
  });

  it("fails closed when the crop cannot be inspected completely or rounding can expose a field", () => {
    const crop = { x: 0, y: 0, width: 100, height: 100 };
    document.body.innerHTML = `<button>Save</button>${"<input>".repeat(500)}<input type="password">`;
    expect(screenshotRefusal($("button"), crop)).toMatch(/Too many/u);
    document.body.innerHTML = `<button>Save</button><input autocomplete="cc-number">`;
    $("input").getBoundingClientRect = () => new DOMRect(100.2, 30, 60, 25);
    expect(screenshotRefusal($("button"), crop)).toMatch(/payment/u);
  });

  it("refuses a screenshot of a password, payment or one-time-code field, inside or next to the element", () => {
    document.body.innerHTML = `<form><label>Card <input id="card" autocomplete="cc-number"></label><button id="pay">Pay</button></form>
<p id="far">Far away</p><input id="code" autocomplete="one-time-code"><input id="pw" type="password">`;
    const box = (element: Element, rect: { x: number; y: number; width: number; height: number }) => {
      element.getBoundingClientRect = () => ({ ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height, toJSON: () => rect }) as DOMRect;
    };
    box($("#card"), { x: 10, y: 10, width: 200, height: 30 });
    box($("#code"), { x: 10, y: 600, width: 200, height: 30 });
    box($("#pw"), { x: 10, y: 700, width: 200, height: 30 });
    expect(isSensitiveField($("#pw"))).toBe(true);
    expect(isSensitiveField($("#card"))).toBe(true);
    expect(screenshotRefusal($("#pw"), { x: 0, y: 690, width: 300, height: 60 })).toMatch(/is a password/u);
    expect(screenshotRefusal($("form"), { x: 0, y: 0, width: 300, height: 80 })).toMatch(/contains a password/u);
    expect(screenshotRefusal($("#pay"), { x: 0, y: 30, width: 300, height: 60 })).toMatch(/next to the element/u);
    expect(screenshotRefusal($("#far"), { x: 0, y: 300, width: 300, height: 60 })).toBeNull();
  });
});

describe("private content in a pick", () => {
  const crop = { x: 5, y: 5, width: 100, height: 100 };
  const placeInCrop = (element: Element) => { element.getBoundingClientRect = () => new DOMRect(10, 10, 30, 30); };
  afterEach(() => vi.unstubAllGlobals());

  it("checks nested payment components including closed roots and excludes only the overlay itself", () => {
    document.body.innerHTML = "<main><button>Pay</button><example-card></example-card><mono-agent-overlay></mono-agent-overlay></main>";
    const outer = $("example-card").attachShadow({ mode: "open" });
    const nested = outer.appendChild(document.createElement("example-number"));
    const closed = nested.attachShadow({ mode: "closed" });
    const field = closed.appendChild(document.createElement("input"));
    field.setAttribute("autocomplete", "cc-number");
    placeInCrop(field);
    const overlay = $("mono-agent-overlay");
    const inspect = vi.fn((node: HTMLElement) => node === nested ? closed : node.shadowRoot);
    vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: inspect } });
    expect(screenshotRefusal($("main"), crop, overlay)).toMatch(/payment/u);
    expect(screenshotRefusal($("button"), crop, overlay)).toMatch(/payment/u);
    expect(cropRefusal(document, crop, overlay)).toMatch(/payment/u);
    expect(inspect).not.toHaveBeenCalledWith(overlay);
    vi.stubGlobal("chrome", {});
    expect(cropRefusal(document, crop, overlay)).not.toBeNull();
  });

  it.each(["otp_code", "otpCode", "otp1", "userOTP", "verificationCode"])("treats %s as a sensitive control without autocomplete", (name) => {
    document.body.innerHTML = `<form><input name="${name}" aria-label="ExamplePrivate" value="ExamplePrivate"><button>Next</button></form>`;
    placeInCrop($("input"));
    expect(screenshotRefusal($("input"), crop)).toMatch(/one-time-code/u);
    expect(cropRefusal(document, crop)).toMatch(/one-time-code/u);
    for (const selector of ["form", "input", "button"]) expect(JSON.stringify(pickMetadata($(selector), window))).not.toContain("ExamplePrivate");
  });

  it("strips option state, labels, attributes and text in direct and containing picks", () => {
    document.body.innerHTML = `<form><select><optgroup label="ExamplePrivate"><option value="ExamplePrivate" label="ExamplePrivate" selected>ExamplePrivate</option></optgroup></select></form>`;
    placeInCrop($("select"));
    for (const selector of ["form", "select", "option", "optgroup"]) {
      const target = $(selector);
      expect(JSON.stringify([pickMetadata(target, window), htmlExcerpt(target), visibleText(target)])).not.toMatch(/ExamplePrivate|selected/u);
      expect(screenshotRefusal(target, crop)).not.toBeNull();
    }
  });

  it("keeps editable drafts out of direct, descendant, containing and adjacent picks", () => {
    document.body.innerHTML = `<main><section contenteditable="plaintext-only" id="ExamplePrivate" aria-label="ExamplePrivate">
      <span class="ExamplePrivate" data-inspector-relative-path="src/ExamplePrivate.tsx" data-inspector-line="7">ExamplePrivate</span>
      </section><button>Save</button></main>`;
    placeInCrop($("section"));
    for (const selector of ["section", "span", "main", "button"]) {
      const target = $(selector);
      expect(JSON.stringify([pickMetadata(target, window), htmlExcerpt(target), visibleText(target)])).not.toContain("ExamplePrivate");
      expect(screenshotRefusal(target, crop)).not.toBeNull();
    }
    expect(cropRefusal(document, crop)).toMatch(/private/u);
  });
});

describe("source hints", () => {
  it("reads a location the page's development build declares, on the element or its nearest ancestor", () => {
    document.body.innerHTML = `<section data-inspector-relative-path="src/components/OrderSummary.tsx" data-inspector-line="42" data-inspector-column="7">
<div><button id="save">Save</button></div></section>
<div data-insp-path="/home/example/work/shop/src/pages/Cart.vue:18:5:div"><span id="cart">Cart</span></div>
<div data-insp-path="C:\\Users\\example\\shop\\app\\routes\\home.tsx:3:1"><i id="win">x</i></div>
<div data-inspector-relative-path="https://cdn.example.test/a.js" data-inspector-line="1"><b id="url">x</b></div>
<div data-inspector-relative-path="src/a.tsx" data-inspector-line="zero"><b id="badline">x</b></div><p id="none">none</p>`;
    expect(sourceHint($("#save"))).toEqual({ file: "src/components/OrderSummary.tsx", line: 42, column: 7, via: "react-dev-inspector", distance: 2, shortened: false });
    // An absolute path names the developer's home: only the project tail is kept.
    expect(sourceHint($("#cart"))).toEqual({ file: "src/pages/Cart.vue", line: 18, column: 5, via: "code-inspector", distance: 1, shortened: true });
    expect(sourceHint($("#win"))).toEqual({ file: "app/routes/home.tsx", line: 3, column: 1, via: "code-inspector", distance: 1, shortened: true });
    expect(sourceHint($("#url"))).toBeNull();
    expect(sourceHint($("#badline"))).toBeNull();
    expect(sourceHint($("#none"))).toBeNull();
  });
});

describe("pick details", () => {
  it("describes layout, neighbours by shape only, clipping and covering, within bounds", () => {
    document.body.innerHTML = `<main><div class="card" style="overflow: hidden; display: flex; gap: 8px; padding: 12px">
<span class="label">Secret label text</span><button id="save" class="primary" style="width: 400px; padding: 4px 8px; flex-shrink: 0">Save</button>
<div class="toast">Saved</div></div></main>`;
    const rect = (x: number, y: number, width: number, height: number) => () => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height, toJSON: () => ({}) }) as DOMRect;
    $(".card").getBoundingClientRect = rect(0, 0, 300, 60);
    $("#save").getBoundingClientRect = rect(100, 10, 400, 40);
    $(".toast").getBoundingClientRect = rect(150, 10, 100, 40);
    document.elementFromPoint = () => $(".toast");
    const details = pickDetails($("#save"), window);
    expect(details.element).toEqual({ descriptor: "button#save.primary", role: "button", name: null, inShadowRoot: false });
    expect(details.styles).toMatchObject({ width: "400px", "flex-shrink": "0", padding: "4px 8px" });
    expect(details.ancestors[0]).toMatchObject({ descriptor: "div.card", layout: { display: "flex", overflow: "hidden" } });
    expect(details.siblings.before.map((node) => node.descriptor)).toEqual(["span.label"]);
    expect(JSON.stringify(details)).not.toContain("Secret label text");
    expect(details.flags).toEqual(expect.arrayContaining([{ kind: "clipped", by: "div.card", overflow: "hidden" }, { kind: "covered", by: "div.toast" }]));
    expect(details.source).toBeNull();
    // What the content script builds is exactly what the worker and the console accept.
    expect(parsePickDetails(details)).toEqual(details);
  });
});

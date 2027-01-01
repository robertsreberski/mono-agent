import type { WebTheme } from "./appearance-contract.js";
import { VISUAL_PALETTE } from "./visual-palette.js";

/**
 * What the console puts in front of an HTML visual an agent published.
 *
 * A visual is an ordinary web page. The server sends a short preamble and then
 * the file's own bytes, unparsed: the console's colours as CSS variables, a
 * small base, the host script and, for a fragment, the kit. A file that starts
 * as a whole document (`<!doctype`, `<html`, `<head` or `<body`) keeps its own
 * styling and receives only the colours, the base and the script.
 *
 * Nothing here guards anything. The boundary is the frame's sandbox and the
 * response's policy (`server.ts`); this is help for whoever writes the page.
 */

/**
 * The optional kit, as prototyped. Inside `@layer kit`, so any CSS the page
 * writes wins over it.
 */
export const VISUAL_KIT_CSS = `@layer kit {
*, ::before, ::after { box-sizing: border-box; }
:root { font: 14px/1.5 var(--font-sans); font-variant-numeric: tabular-nums; overflow-wrap: break-word; -webkit-font-smoothing: antialiased; }
body { display: flex; flex-direction: column; gap: 14px; }
body > * { min-width: 0; }
p, figure, h4 { margin: 0; }
h4 { margin-bottom: -6px; color: var(--text-soft); font-size: 12px; font-weight: 600; }
b, strong { font-weight: 650; }
small { color: var(--text-muted); font-size: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { padding: 8px 12px 8px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; font-weight: 400; }
thead th { color: var(--text-muted); border-bottom-color: var(--line-strong); font-size: 12px; font-weight: 600; vertical-align: bottom; }
tr > :last-child { padding-right: 0; }
tbody tr:last-child > * { border-bottom: 0; }
.num { text-align: right; }
.scroll-x { overflow-x: auto; overscroll-behavior-x: contain; }
button, select, input { color: inherit; font: inherit; }
button, select { min-height: 36px; padding: 0 12px; background: var(--surface); border: 1px solid var(--line-strong); border-radius: var(--radius-sm); font-size: 13px; cursor: pointer; }
button[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); }
label { display: flex; align-items: baseline; gap: 8px; margin-bottom: -8px; color: var(--text-soft); font-size: 13px; }
output { color: var(--text); font-size: 14px; font-weight: 650; }
input[type="range"] { width: min(100%, 360px); height: 24px; margin: 0; border-radius: 6px; accent-color: var(--accent); }
summary { color: var(--text-soft); font-size: 13px; cursor: pointer; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (pointer: coarse) {
  button, select { min-height: 44px; }
  input[type="range"] { height: 44px; }
  summary { padding-block: 12px; }
}
.grid { --fit: 1; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(calc(var(--min, 150px) * var(--fit)), 100%), 1fr)); gap: 16px 20px; }
@media (max-width: 340px) { .grid { --fit: 0.85; column-gap: 14px; } }
.card { padding: 12px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-md); }
.stat { display: flex; flex-direction: column; min-width: 0; }
.stat b { font-size: 22px; font-weight: 600; line-height: 1.3; letter-spacing: -0.01em; }
.stat span { color: var(--tone, var(--text-soft)); font-size: 12px; }
.good { --tone: var(--success); }
.warn { --tone: color-mix(in srgb, var(--warning) 78%, var(--text)); }
.bad { --tone: var(--danger); }
.accent { --tone: var(--accent); }
.s1 { --tone: var(--viz-1); } .s2 { --tone: var(--viz-2); } .s3 { --tone: var(--viz-3); }
.s4 { --tone: var(--viz-4); } .s5 { --tone: var(--viz-5); } .s6 { --tone: var(--viz-6); }
.dim { --tone: color-mix(in srgb, var(--text-muted) 42%, transparent); }
.good, .warn, .bad { color: var(--tone); }
.tag { display: inline-block; padding: 1px 7px; color: var(--tone, var(--text-soft)); background: color-mix(in srgb, currentColor 13%, transparent); border-radius: 99px; font-size: 11px; font-weight: 600; line-height: 1.5; white-space: nowrap; }
.chart, .bars { max-width: 640px; }
.bars { display: grid; grid-template-columns: fit-content(45%) max-content minmax(24px, 1fr); gap: 8px 12px; margin: 0; padding: 0; list-style: none; font-size: 13px; }
.bars li { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; color: var(--text); }
.bars span { color: var(--text-soft); }
.bars b { grid-column: 2; font-weight: 600; text-align: right; }
.bars .dim b { color: var(--text-soft); font-weight: 400; }
.bar, .bars li::after { content: ""; display: block; width: max(2px, calc(var(--v) / var(--max) * 100%)); height: 10px; background: var(--tone, var(--accent)); border-radius: 3px; }
.bars li::after { grid-area: 1 / 3; }
.chart { position: relative; display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: 8px; padding-right: 14px; color: var(--text-muted); font-size: 11px; line-height: 1.3; }
.chart figcaption { grid-column: 1 / -1; margin-bottom: 16px; font-size: 12px; }
.chart ol { margin: 0; padding: 0; list-style: none; }
.chart .y { grid-area: 2 / 1 / 3 / -1; display: grid; grid-template-columns: subgrid; align-content: space-between; height: var(--h, clamp(170px, 30vw, 200px)); }
.chart .y li { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; align-items: center; height: 1px; line-height: 0; text-align: right; }
.chart .y li::after { content: ""; height: 1px; background: var(--line); }
.chart .y li:last-child::after { background: var(--line-strong); }
.chart svg { grid-area: 2 / 2; position: relative; width: 100%; height: var(--h, clamp(170px, 30vw, 200px)); overflow: visible; }
.chart svg * { fill: none; stroke: var(--tone, var(--accent)); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.chart svg rect { fill: var(--tone, var(--accent)); stroke: none; }
.chart svg .dots { stroke-width: 7; }
.chart svg .area { fill: var(--tone, var(--accent)); fill-opacity: 0.12; stroke: none; }
.chart svg .dim { stroke: var(--text-muted); stroke-width: 1; }
.dash { stroke-dasharray: 4 4; }
.chart .x { grid-area: 3 / 2; display: flex; justify-content: space-between; margin-top: 8px; }
.chart .x li { display: flex; justify-content: center; width: 0; white-space: nowrap; }
.pin { grid-area: 2 / 2 / 3 / 3; position: absolute; left: calc(var(--x) * 1%); top: calc(var(--y) * 1%); translate: -50% calc(-100% - 8px); color: var(--text); font-size: 12px; font-weight: 600; white-space: nowrap; }
.pin.start { translate: 0 calc(-100% - 5px); }
.pin.end { translate: -100% calc(-100% - 8px); }
.pin.dim { color: var(--text-muted); font-weight: 400; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 0; padding: 0; list-style: none; color: var(--text-soft); font-size: 12px; }
.legend li { display: flex; align-items: center; gap: 6px; }
.legend li::before { content: ""; width: 12px; height: 3px; background: var(--tone, var(--accent)); border-radius: 2px; }
.legend .dash::before { background: linear-gradient(90deg, var(--tone, var(--accent)) 5px, transparent 0 7px, var(--tone, var(--accent)) 0); }
.timeline { display: grid; grid-template-columns: max-content 9px minmax(0, 1fr); column-gap: 10px; margin: 0; padding: 0; list-style: none; font-size: 13px; }
.timeline li { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; padding-bottom: 14px; color: var(--text); }
.timeline li:last-child { padding-bottom: 0; }
.timeline li::before { content: ""; grid-area: 1 / 2; width: 9px; height: 9px; margin-top: 5px; background: var(--tone, var(--page)); border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--tone, var(--text-muted)); }
.timeline li::after { content: ""; grid-area: 1 / 2 / span 3; justify-self: center; width: 1px; margin: 17px 0 -16px; background: var(--line-strong); }
.timeline li:last-child::after { display: none; }
.timeline time { grid-area: 1 / 1; color: var(--text-muted); font-size: 12px; line-height: 19.5px; text-align: right; }
.timeline b, .timeline p { grid-column: 3; }
.timeline b { font-weight: 600; }
.timeline p { color: var(--text-soft); font-size: 12px; }
/* A wide page (the Expand sheet, never the text column): charts take the width and grow taller. */
@media (min-width: 900px) {
  .chart, .bars { max-width: none; }
  .chart .y, .chart svg { height: clamp(var(--h, 200px), 30vw, 360px); }
}
@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after { scroll-behavior: auto !important; animation-duration: 1ms !important; animation-iteration-count: 1 !important; transition-duration: 1ms !important; }
}
@media (forced-colors: active) {
  .bar, .bars li::after, .tag, .timeline li::before, .legend li::before { border: 1px solid; }
}
}`;

/**
 * Every visual, kit or not: follow the console's scheme so the frame stays
 * transparent, a 4px safe edge (the console pulls the frame out by the same
 * 4px) and defaults a page overrides without effort. A nested page fills its
 * width with no border until the page says otherwise.
 */
export const VISUAL_BASE_CSS = `:root { color-scheme: light dark; }
html { padding: 4px; overflow-y: hidden; }
:where(html) { color: var(--text); font-family: var(--font-sans); -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
:where(body) { margin: 0; }
:where(iframe[data-mono-visual]) { display: block; width: 100%; border: 0; }`;

/** The name of the frame the PDF export draws a page in. */
export const PAPER_FRAME_NAME = "mono-visual-paper";

/**
 * The host script, a helper rather than a guard. It reports the page's height
 * and readiness to the console, says "alive" 1.5 seconds after load, gives
 * nested `srcdoc` pages the same preamble and fits them to their content,
 * hands each `.mermaid` block to the console to draw, and passes on an Escape
 * the page left alone.
 *
 * Height: the page as laid out, or its scroll height when its content runs
 * past the frame or nothing is in flow. A change that comes only from the
 * frame's own new height, at the same width, is a page following the viewport
 * (`100vh`, `height: 100%`), not content, and is not reported: the frame would
 * otherwise grow with every report.
 *
 * There is no maximum: the frame takes the page's whole height. A page that
 * answers every new frame height by growing again a moment later (a chart that
 * refits itself to its frame) would grow for ever, so growths that follow a
 * move of the frame are counted, and past the first 30 each waits longer
 * than the one before. Nothing is refused, only put off: a page that is merely
 * long gets its height, and one that feeds on its frame soon all but stops. A
 * page that goes on growing while its frame holds still grows by itself (rows
 * arriving, an animation) and is followed at once again; a tap or a key brings
 * it up to date. In the PDF export's frame, named `PAPER_FRAME_NAME`, and the
 * frames nested in it, nothing is put off: the export has its own limits.
 *
 * Until the first height has settled, and while a reported growth waits for
 * the frame to follow, the page does not scroll, so no scrollbar flashes and
 * its width stays put; after that it scrolls whenever something reaches past
 * the frame, without the frame growing for it.
 *
 * Messages go to `parent` only; the console matches them to a frame by
 * `event.source`. It reads its own preamble back from the document, so a
 * nested page gets exactly what this one got.
 *
 * Sound: iOS mutes Web Audio in silent mode but not media elements. Where
 * `navigator.audioSession` exists (Safari), a page that constructs or resumes
 * an `AudioContext` (or `webkitAudioContext`) during a tap first starts a
 * silent looping `<audio>`, which makes its Web Audio audible in silent mode.
 * A later tap starts it again if the system paused it while a context runs;
 * it pauses once none of the page's contexts runs. A page without Web Audio
 * never touches the phone's audio. The constructor is wrapped in a `Proxy`, so
 * `instanceof`, subclasses, options and errors behave as before, and
 * `OfflineAudioContext` is left alone. The audio session type is not set: in
 * the frame WebKit ties it to the microphone permission.
 */
export const VISUAL_FRAME_JS = `(() => {
  // Once per document, however many copies of this script a page ends up with.
  const installed = Symbol.for("mono-visual-host");
  if (document[installed]) return;
  document[installed] = true;
  const script = document.currentScript;
  const root = document.documentElement;
  const vars = document.querySelector("style[data-mono-visual]");
  const kit = document.querySelector("[data-mono-visual-kit]");
  const kitCss = kit === null ? "" : kit.content ? kit.content.textContent : kit.textContent;
  if (script && script.dataset.theme) root.dataset.theme = script.dataset.theme;
  const send = (message) => parent.postMessage(Object.assign({ source: "mono-visual" }, message), "*");
  let lastWidth = innerWidth;
  let lastViewport = innerHeight;
  let lastHeight = -1;
  const measure = () => {
    const box = Math.ceil(root.getBoundingClientRect().height);
    const style = getComputedStyle(root);
    const empty = box - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) < 1;
    return empty || root.scrollHeight > root.clientHeight ? Math.max(box, root.scrollHeight) : box;
  };
  let settled = false;
  // Nested pages get this script with the mark on it; their frames keep their own names.
  const paper = window.name === "${PAPER_FRAME_NAME}" || (script !== null && script.dataset.paper !== undefined);
  if (paper && script) script.dataset.paper = "";
  let steps = 30;
  let taken = 0;
  let allowed = 3;
  let moved = false;
  let movedAt = 0;
  let heldSince = 0;
  let held = 0;
  let quiet = 0;
  // Second looks taken since the last ordinary growth.
  let looks = 0;
  // Content arrived together with a move of the frame.
  let owed = false;
  const overflows = () => root.scrollHeight > root.clientHeight + 1;
  const scrollWhenNeeded = () => { root.style.overflowY = settled || overflows() ? "auto" : ""; };
  const letGo = () => {
    clearTimeout(held);
    heldSince = 0;
  };
  const report = () => {
    letGo();
    root.style.overflowY = "";
    lastHeight = measure();
    send({ type: "size", height: lastHeight });
    setTimeout(scrollWhenNeeded, 300);
  };
  // True when this growth has to wait for its report.
  const holdBack = () => {
    const now = performance.now();
    if (heldSince > 0) {
      if (now - heldSince <= 1000) return true;
      // Still growing, and the frame has not moved: the page grows by itself.
      // Believed three times, so a slow refit in stages comes to an end too.
      if (allowed === 0) return true;
      letGo();
      allowed -= 1;
      taken = 0;
      steps *= 2;
      return false;
    }
    // A growth long after the frame's move is no answer to it.
    if (paper || !moved || now - movedAt > 5000) return false;
    moved = false;
    taken += 1;
    if (taken <= steps) return false;
    heldSince = now;
    held = setTimeout(report, Math.min(600000, 1500 * 2 ** (taken - steps - 1)));
    return true;
  };
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, () => {
    taken = Math.min(taken, steps - 5);
    if (heldSince > 0) report();
  }, true);
  const check = (content) => {
    const width = innerWidth;
    const viewport = innerHeight;
    if (width === lastWidth && viewport !== lastViewport) {
      // The frame followed a report: the first height has settled.
      if (lastHeight >= 0) settled = true;
      moved = true;
      movedAt = performance.now();
      lastViewport = viewport;
      root.style.overflowY = "";
      lastHeight = measure();
      scrollWhenNeeded();
      if (viewport >= lastHeight) letGo();
      // A growth in the same moment as the frame's move is taken for the
      // frame's. Look again: soon when content arrived with it, or when it is
      // quiet after a run of growths. Twice at most, as a page that follows
      // its frame would be a little taller every time.
      clearTimeout(quiet);
      owed = owed || content === true;
      if (looks < (owed ? 2 : taken > 0 ? 1 : 0)) quiet = setTimeout(() => {
        const arrival = owed;
        owed = false;
        const height = measure();
        // Shorter counts only for content that arrived: what is positioned
        // outside the flow is no longer measured once it fits.
        if (heldSince > 0 || height === innerHeight || (height < innerHeight && !arrival)) return;
        looks += 1;
        report();
      }, owed ? 50 : 500);
      return;
    }
    const turned = width !== lastWidth;
    lastWidth = width;
    lastViewport = viewport;
    // Measured without a scrollbar, so the width it is measured at is the page's.
    root.style.overflowY = "";
    const height = measure();
    if (height === lastHeight) {
      scrollWhenNeeded();
      return;
    }
    clearTimeout(quiet);
    owed = false;
    looks = 0;
    if (height <= viewport || turned) letGo();
    else if (holdBack()) {
      lastHeight = height;
      scrollWhenNeeded();
      return;
    }
    lastHeight = height;
    send({ type: "size", height });
    // A growth the frame will follow waits without a scrollbar.
    if (height <= viewport) scrollWhenNeeded();
    // A frame held back by its own CSS (max-height) never follows, so scroll there too.
    else setTimeout(scrollWhenNeeded, 300);
  };
  addEventListener("resize", () => check());
  // What arrives is measured as it arrives, before the frame can move: then it
  // is the content's own change, whatever the frame does next.
  let started = false;
  const arrived = () => { if (started) check(true); };
  // New elements and pictures count when they do not fit; a page that gets
  // shorter is the resize observer's.
  const added = () => { if (overflows()) arrived(); };
  // Pictures: their load does not bubble.
  addEventListener("load", added, true);
  const wholeDocument = (text) => {
    let at = 0;
    for (;;) {
      while (at < text.length && (text[at] === "\\uFEFF" || text[at].trim() === "")) at += 1;
      if (!text.startsWith("<!--", at)) break;
      const end = text.indexOf("-->", at + 4);
      if (end < 0) return false;
      at = end + 3;
    }
    return /^<(?:!doctype|html|head|body)(?:[\\s>\\/]|$)/i.test(text.slice(at, at + 10));
  };
  const preamble = (page) => "<!doctype html>" + (vars ? vars.outerHTML : "")
    + (wholeDocument(page)
      ? "<template data-mono-visual-kit><style>" + kitCss + "</style></template>"
      : "<style data-mono-visual-kit>" + kitCss + "</style>")
    + (script ? script.outerHTML : "");
  const assigned = new WeakMap();
  const OWN = /^<!doctype html><style data-mono-visual(?:="")?>/;
  const adopt = (frame) => {
    const page = frame.getAttribute("srcdoc");
    if (page === null || assigned.get(frame) === page) return;
    frame.setAttribute("data-mono-visual", "");
    // A new page starts from the starting height, like a top-level load.
    frame.style.removeProperty("height");
    // Already ours, as in a copy of an adopted frame: never wrapped twice.
    if (OWN.test(page)) {
      assigned.set(frame, page);
      return;
    }
    const full = preamble(page) + page;
    assigned.set(frame, full);
    frame.srcdoc = full;
  };
  new MutationObserver((records) => {
    let changed = false;
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.target.localName === "iframe") adopt(record.target);
        continue;
      }
      for (const node of record.addedNodes) {
        // Text alone is a clock or a counter more often than it is content.
        if (node.nodeType !== 1) continue;
        changed = true;
        if (node.localName === "iframe") adopt(node);
        else for (const frame of node.querySelectorAll("iframe[srcdoc]")) adopt(frame);
      }
    }
    if (changed) added();
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["srcdoc"] });
  const diagrams = new Map();
  addEventListener("message", (event) => {
    const data = event.data;
    if (data === null || typeof data !== "object") return;
    if (event.source === parent && data.source === "mono-visual-host" && data.type === "diagram") {
      const block = diagrams.get(data.id);
      diagrams.delete(data.id);
      if (block === undefined || typeof data.url !== "string") return;
      const image = document.createElement("img");
      image.src = data.url;
      image.alt = typeof data.title === "string" ? data.title : "Diagram";
      if (data.width > 0 && data.height > 0) { image.width = data.width; image.height = data.height; }
      image.style.cssText = "display:block;max-width:100%;height:auto";
      check();
      block.replaceWith(image);
      arrived();
      return;
    }
    if (data.source !== "mono-visual") return;
    for (const frame of document.querySelectorAll("iframe[data-mono-visual]")) {
      if (frame.contentWindow !== event.source) continue;
      if (data.type === "size") {
        check();
        frame.style.height = Math.max(0, Number(data.height) || 0) + "px";
        // At once: a transition, even the 1 ms of reduced motion, would put it
        // in the next frame and out of step with what is measured.
        for (const motion of frame.getAnimations()) if (motion.transitionProperty === "height") motion.finish();
        arrived();
      } else if (data.type === "escape") send({ type: "escape" });
    }
  });
  // After every listener has run: an Escape the page handled stays the page's.
  addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    setTimeout(() => { if (!event.defaultPrevented) send({ type: "escape" }); }, 0);
  });
  // Sound in an iPhone's silent mode. iOS mutes Web Audio there but not a
  // media element, and a silent looping element started in the same tap, just
  // before the page's AudioContext, carries its sound along. Only Safari (the
  // one with navigator.audioSession), only a page that makes sound, and only
  // while one of its contexts runs. The page sees the constructor it had.
  (() => {
    try {
      const Media = window.HTMLMediaElement;
      if (!navigator.audioSession || typeof Media !== "function") return;
      const play = Media.prototype.play;
      const pause = Media.prototype.pause;
      const paused = Object.getOwnPropertyDescriptor(Media.prototype, "paused").get;
      const listen = EventTarget.prototype.addEventListener;
      const makeAudio = window.Audio;
      const construct = Reflect.construct;
      const apply = Reflect.apply;
      // Only contexts that run, or were started in a tap and may run any moment,
      // are held; the others may be collected.
      const known = new WeakSet();
      const running = new Map();
      const starting = new Map();
      let quiet = null;
      let check = 0;
      let watching = false;
      const tapping = () => !navigator.userActivation || navigator.userActivation.isActive;
      const silence = () => {
        // One second of 8-bit, 8 kHz silence as a WAV.
        const head = "RIFF\\x64\\x1f\\x00\\x00WAVEfmt \\x10\\x00\\x00\\x00\\x01\\x00\\x01\\x00\\x40\\x1f\\x00\\x00\\x40\\x1f\\x00\\x00\\x01\\x00\\x08\\x00data\\x40\\x1f\\x00\\x00";
        return "data:audio/wav;base64," + btoa(head + "\\x80".repeat(8000));
      };
      const settle = () => {
        try {
          if (quiet !== null && running.size === 0 && starting.size === 0 && !paused.call(quiet)) pause.call(quiet);
        } catch {}
      };
      // A start that came to nothing, or a start or end nobody told us about.
      const watch = () => {
        clearTimeout(check);
        check = setTimeout(() => {
          try {
            for (const [context, state] of starting) running.set(context, state);
            starting.clear();
            for (const [context, state] of running) if (state(context) !== "running") running.delete(context);
            settle();
            if (running.size > 0) watch();
          } catch {}
        }, 2000);
      };
      const playQuiet = () => {
        if (paused.call(quiet)) {
          const started = play.call(quiet);
          if (started) started.catch(() => {});
        }
        watch();
      };
      const start = () => {
        try {
          if (!tapping()) return;
          if (quiet === null) {
            quiet = new makeAudio(silence());
            quiet.loop = true;
          }
          playQuiet();
        } catch {}
      };
      // A later tap brings it back if the system paused it while a context runs.
      const again = () => {
        try { if (running.size > 0 && (quiet === null || paused.call(quiet))) start(); } catch {}
      };
      const wrap = (Original) => {
        let proto = Original.prototype;
        let getter;
        while (proto && !getter) {
          const found = Object.getOwnPropertyDescriptor(proto, "state");
          getter = found && found.get;
          proto = Object.getPrototypeOf(proto);
        }
        if (!getter) return Original;
        const state = (context) => getter.call(context);
        const track = (context) => {
          try {
            if (quiet !== null && tapping() && state(context) === "suspended") starting.set(context, state);
            if (known.has(context) || !Object.prototype.isPrototypeOf.call(Original.prototype, context)) return;
            if (state(context) === "running") running.set(context, state);
            known.add(context);
            listen.call(context, "statechange", (event) => {
              try {
                const sound = event.currentTarget;
                starting.delete(sound);
                if (state(sound) !== "running") {
                  running.delete(sound);
                  settle();
                  return;
                }
                running.set(sound, state);
                // Back after an interruption, such as a call.
                if (quiet !== null) playQuiet();
              } catch {}
            });
            if (!watching) {
              watching = true;
              for (const type of ["pointerup", "touchend", "click", "keydown"]) addEventListener(type, again, true);
            }
          } catch {}
        };
        const Sound = new Proxy(Original, {
          construct(target, args, newTarget) {
            start();
            let context;
            try {
              context = construct(target, args, newTarget);
            } catch (error) {
              settle();
              throw error;
            }
            track(context);
            return context;
          },
        });
        const resume = Original.prototype.resume;
        if (typeof resume === "function") {
          Original.prototype.resume = new Proxy(resume, {
            apply(target, context, args) {
              // A closed one cannot start again.
              try { if (state(context) !== "closed") start(); } catch {}
              track(context);
              return apply(target, context, args);
            },
          });
        }
        const own = Object.getOwnPropertyDescriptor(Original.prototype, "constructor");
        if (own && "value" in own) Object.defineProperty(Original.prototype, "constructor", Object.assign({}, own, { value: Sound }));
        return Sound;
      };
      const done = new Map();
      for (const name of ["AudioContext", "webkitAudioContext"]) {
        const own = Object.getOwnPropertyDescriptor(window, name);
        if (!own || !("value" in own) || typeof own.value !== "function") continue;
        if (!done.has(own.value)) done.set(own.value, wrap(own.value));
        Object.defineProperty(window, name, Object.assign({}, own, { value: done.get(own.value) }));
      }
    } catch {}
  })();
  addEventListener("DOMContentLoaded", () => {
    for (const svg of document.querySelectorAll("svg:not([role])")) svg.setAttribute("role", "img");
    started = true;
    new ResizeObserver(() => check()).observe(root);
    check();
    send({ type: "ready", controls: document.querySelector("button, select, input, textarea, summary, a[href], [tabindex]") !== null });
    let next = 0;
    for (const block of document.querySelectorAll(".mermaid")) {
      const id = String(next++);
      diagrams.set(id, block);
      send({ type: "diagram", id, code: block.textContent || "" });
    }
  });
  addEventListener("load", () => {
    check();
    setTimeout(() => {
      settled = true;
      scrollWhenNeeded();
      send({ type: "alive" });
    }, 1500);
  });
})();`;

/** Names a visual reads, as CSS custom properties. */
export const VISUAL_TOKEN_NAMES = [
  "--page", "--text", "--text-soft", "--text-muted", "--surface", "--surface-subtle", "--line", "--line-strong",
  "--accent", "--accent-strong", "--on-accent", "--accent-soft", "--success", "--warning", "--danger", "--danger-soft",
  "--viz-1", "--viz-2", "--viz-3", "--viz-4", "--viz-5", "--viz-6",
  "--radius-sm", "--radius-md", "--font-sans", "--font-mono",
] as const;

export type VisualTokenName = (typeof VISUAL_TOKEN_NAMES)[number];
export type VisualTokens = Readonly<Record<VisualTokenName, string>>;

const SHARED = {
  "--viz-1": VISUAL_PALETTE[0],
  "--viz-2": VISUAL_PALETTE[1],
  "--viz-3": VISUAL_PALETTE[2],
  "--viz-4": VISUAL_PALETTE[3],
  "--viz-5": VISUAL_PALETTE[4],
  "--viz-6": VISUAL_PALETTE[5],
  "--radius-sm": "8px",
  "--radius-md": "12px",
  "--font-sans": "Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif",
  "--font-mono": "\"SFMono-Regular\", Consolas, \"Liberation Mono\", monospace",
} as const;

/** Evergreen, which every other theme starts from (`webapp/src/styles.css`). */
const LIGHT: VisualTokens = {
  ...SHARED,
  "--page": "#f7f7f4",
  "--text": "#191d1a",
  "--text-soft": "#565d58",
  "--text-muted": "#626a64",
  "--surface": "#fdfdfb",
  "--surface-subtle": "#f0f1ed",
  "--line": "#dfe2dc",
  "--line-strong": "#cfd4cc",
  "--accent": "#24725f",
  "--accent-strong": "#185b4c",
  "--on-accent": "#ffffff",
  "--accent-soft": "#dcece6",
  "--success": "#2f7a4d",
  "--warning": "#a46618",
  "--danger": "#a3423b",
  "--danger-soft": "#f4dfdc",
};

const DARK: VisualTokens = {
  ...SHARED,
  "--page": "#141715",
  "--text": "#f0f2ed",
  "--text-soft": "#b5bbb5",
  "--text-muted": "#9aa39b",
  "--surface": "#191c1a",
  "--surface-subtle": "#202420",
  "--line": "#2a2f2b",
  "--line-strong": "#383f39",
  "--accent": "#68b8a2",
  "--accent-strong": "#8bd0bd",
  "--on-accent": "#0a1713",
  "--accent-soft": "#1d3a32",
  "--success": "#79c995",
  "--warning": "#daa258",
  "--danger": "#eb8d83",
  "--danger-soft": "#3b2523",
};

type Overrides = Partial<Record<VisualTokenName, string>>;

const THEMES: Readonly<Record<WebTheme, { readonly light: Overrides; readonly dark: Overrides }>> = {
  evergreen: { light: {}, dark: {} },
  ocean: {
    light: { "--page": "#f6f8fa", "--accent": "#266a91", "--accent-strong": "#1b5477", "--accent-soft": "#dcebf4" },
    dark: { "--page": "#13191e", "--accent": "#72b5dc", "--accent-strong": "#94c9e8", "--on-accent": "#08151c", "--accent-soft": "#193548" },
  },
  plum: {
    light: { "--page": "#faf7fa", "--accent": "#7b4c87", "--accent-strong": "#62396d", "--accent-soft": "#eadfed" },
    dark: { "--page": "#18141a", "--accent": "#c18dcc", "--accent-strong": "#d5a9dd", "--on-accent": "#1b0c1e", "--accent-soft": "#3a2640" },
  },
  // Inside visuals only: the console's danger is nearly the accent's hue in
  // Terracotta, so a "bad" figure would read like an accent bar.
  terracotta: {
    light: {
      "--page": "#faf7f5", "--accent": "#9b5037", "--accent-strong": "#7d3c28", "--accent-soft": "#f1e1da",
      "--danger": "#b32d52", "--danger-soft": "#f6dde4",
    },
    dark: {
      "--page": "#191411", "--accent": "#df8e70", "--accent-strong": "#efa98f", "--on-accent": "#22100a", "--accent-soft": "#432a21",
      "--danger": "#f08fa6", "--danger-soft": "#40232b",
    },
  },
};

/** The values a visual receives for one theme and scheme. */
export function visualTokens(theme: WebTheme, scheme: "light" | "dark"): VisualTokens {
  return { ...(scheme === "light" ? LIGHT : DARK), ...THEMES[theme][scheme] };
}

const declarations = (tokens: VisualTokens): string =>
  VISUAL_TOKEN_NAMES.map((name) => `${name}: ${tokens[name]};`).join(" ");

/** How many leading bytes decide between a whole document and a fragment. */
export const VISUAL_SNIFF_BYTES = 1024;

/**
 * Whether a file starts as a whole document: `<!doctype`, `<html`, `<head` or
 * `<body`, after any whitespace, byte-order mark and comments. Anything else
 * is a fragment. Linear in the text.
 */
export function isWholeDocument(start: string): boolean {
  let at = 0;
  for (;;) {
    while (at < start.length && (start[at] === "\uFEFF" || start[at]!.trim() === "")) at += 1;
    if (!start.startsWith("<!--", at)) break;
    const end = start.indexOf("-->", at + 4);
    if (end < 0) return false;
    at = end + 3;
  }
  return /^<(?:!doctype|html|head|body)(?:[\s>/]|$)/iu.test(start.slice(at, at + 10));
}

/**
 * The preamble for one visual in the console's current theme. It starts with
 * `<!doctype html>`, so the page renders in standards mode; a whole document
 * that follows merges its own `<html>` attributes and head into it.
 */
export function replyVisualPreamble(theme: WebTheme, wholeDocument: boolean): string {
  const colours = `:root { ${declarations(visualTokens(theme, "light"))} }\n`
    + `@media (prefers-color-scheme: dark) { :root { ${declarations(visualTokens(theme, "dark"))} } }`;
  const kit = wholeDocument
    ? `<template data-mono-visual-kit><style>${VISUAL_KIT_CSS}</style></template>`
    : `<style data-mono-visual-kit>${VISUAL_KIT_CSS}</style>`;
  return `<!doctype html><style data-mono-visual>${colours}\n${VISUAL_BASE_CSS}</style>${kit}`
    + `<script data-mono-visual data-theme="${theme}">${VISUAL_FRAME_JS}</script>`;
}

/**
 * The response policy of every visual: scripts, inline styles and `data:` or
 * `blob:` media run; nothing loads from the network, nothing submits, and only
 * the console (and its Chrome side panel) may frame it.
 */
export function replyVisualContentSecurityPolicy(extensionOrigins: readonly string[]): string {
  return "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; "
    + "img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'; "
    + `frame-ancestors ${["'self'", ...extensionOrigins].join(" ")}`;
}

/** The exact response headers of a visual. */
export function replyVisualHeaders(extensionOrigins: readonly string[]): Readonly<Record<string, string>> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": replyVisualContentSecurityPolicy(extensionOrigins),
    "Connection-Allowlist": "()",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "private, max-age=300",
  };
}

/** Whether a media type is an HTML visual. */
export const isVisualMediaType = (mediaType: string): boolean =>
  mediaType.split(";", 1)[0]!.trim().toLowerCase() === "text/html";

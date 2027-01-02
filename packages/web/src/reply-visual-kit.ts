import type { WebTheme } from "./appearance-contract.js";
import { VISUAL_PALETTE } from "./visual-palette.js";

/**
 * What the console puts in front of an HTML visual an agent published.
 *
 * A visual is an ordinary web page. The server sends a short preamble and then
 * the file's own bytes, unparsed: the console's colours as CSS variables, a
 * small base with the space and type scale, the host script and, for a
 * fragment, the kit and its behaviours. A file that starts as a whole document
 * (`<!doctype`, `<html`, `<head` or `<body`) keeps its own styling and
 * receives only the colours, the base and the script.
 *
 * Nothing here guards anything. The boundary is the frame's sandbox and the
 * response's policy (`server.ts`); this is help for whoever writes the page.
 */

/**
 * The optional kit: the design system an agent writes a fragment with (the
 * `mono-agent-visuals` guide lists its parts). Data parts for figures, bars,
 * charts and timelines; `.doc` and text parts for long pages; parts that
 * explain structure (`.steps`, `.flow`, `.tree`, `.layers`, `.matrix`,
 * `.compare`, `.check`, `.kv`); `.parts`, `.spark` and `.units`; controls;
 * `.tabs`, `.stepper`, `.quiz` (enhanced by `VISUAL_KIT_JS`) and `.deck`.
 * Quiet and flat: colour comes from the tokens and tones (`--tone`, mixed
 * into transparency for soft fills), so it follows every theme and scheme.
 *
 * Inside `@layer kit`, so any CSS the page writes wins over it. Pages stored
 * before the design system define their own `.seg`, `.kpi`, `.stack`, `.key`,
 * `.row`, `.track`, `.fill`, `.sub` and `.est`; the kit leaves those names
 * alone except `.seg`, where it sets only layout such pages set themselves.
 */
/** A panel of a tab set or stepper, once the behaviour script has checked and marked both. */
const PANEL = ":is(.tabs, .stepper)[data-kit-as] > [data-kit-panel]";
/** Where `h1`, `h2` and `h3` take the kit's sizes: long pages, slides, options, a split and those panels. */
const HEADED = `:where(.doc, .deck, .compare, .split, ${PANEL})`;
/**
 * A quiz the script has checked: enhanced, or stacked on paper, where the mark alone does not say which widget
 * it is. A stepper or tab set whose page also gave it the class `quiz` is not one.
 */
const QUIZ = `.quiz:is([data-kit-as="quiz"], [data-kit-as="stacked"]:has(> button[data-right]))`;

export const VISUAL_KIT_CSS = `@layer kit {
/* Base, for every fragment. These rules, and the data parts after them, predate the design system: pages
   written against them must keep their look. */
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
/* Data parts: headline figures, tones, bars, a line chart, a legend, a timeline. */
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
.chart { position: relative; display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: 8px; padding-inline-end: 14px; color: var(--text-muted); font-size: 11px; line-height: 1.3; }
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
/* The end labels are centred on the plot's edges while they fit 14px either side; a longer last one ends at the chart's edge. */
.chart .x li:is(:first-child, :last-child) { width: 28px; margin-inline: -14px; justify-content: flex-start; }
.chart .x li:last-child:not(:first-child) { justify-content: flex-end; }
.chart .x li:is(:first-child, :last-child)::before, .chart .x li:is(:first-child, :last-child)::after { content: ""; flex: 1 1 0; }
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
/* Plain elements look like this only in a long page: elsewhere a fragment keeps the browser's defaults. */
:where(.doc blockquote) { margin: 0; padding-left: 14px; border-left: 3px solid var(--line-strong); color: var(--text-soft); }
:where(.doc :is(code, kbd, pre)) { font-family: var(--font-mono); font-size: 0.875em; }
:where(.doc code) { padding: 1px 5px; background: var(--surface-subtle); border-radius: 5px; }
:where(.doc kbd) { padding: 0 5px; border: 1px solid var(--line-strong); border-radius: 5px; }
:where(.doc pre) { margin: 0; padding: 12px 14px; overflow-x: auto; background: var(--surface-subtle); border-radius: var(--radius-sm); line-height: 1.5; }
:where(.doc pre code) { padding: 0; background: none; font-size: 1em; }
:where(.doc hr) { width: 100%; margin: 0; border: 0; border-top: 1px solid var(--line); }
:where(.doc :is(ul, ol):not([class])) { margin: 0; padding-left: 1.3em; }
:where(.doc :is(ul, ol):not([class]) > li + li) { margin-top: var(--space-1); }
:where(.doc figure:not([class]):has(> figcaption)) { display: flex; flex-direction: column; gap: var(--space-2); }
:where(.doc figcaption) { color: var(--text-muted); font-size: var(--text-sm); }
/* A long page and its text parts. Related things sit 12px apart; a section starts a new group, and so does
   whatever follows one. */
.doc { display: flex; flex-direction: column; gap: var(--space-3); font-size: var(--text-lg); line-height: 1.6; }
.doc > :where(section), .deck > :where(section), .compare > *, ${PANEL} { display: flex; flex-direction: column; gap: var(--space-3); min-width: 0; }
.doc > * + :is(section, h2), .doc > section + * { margin-top: var(--space-5); }
:where(.doc, .doc > section, .deck > section, .compare > *, ${PANEL}) > :where(button, select) { align-self: flex-start; }
.doc section > * + h3 { margin-top: var(--space-2); }
${HEADED} :is(h1, h2, h3) { margin: 0; color: var(--text); font-size: var(--text-lg); font-weight: 650; line-height: 1.3; letter-spacing: -0.01em; text-wrap: balance; }
${HEADED} h1 { font-size: var(--text-2xl); }
${HEADED} h2 { font-size: var(--text-xl); }
.doc :is(p, h1, h2, h3, blockquote, ul:not([class]), ol:not([class])):not(.callout) { max-width: 68ch; }
.doc p { text-wrap: pretty; }
.kicker { color: var(--text-muted); font-size: var(--text-sm); font-weight: 600; line-height: 1.4; }
.kicker + * { margin-top: calc(-1 * var(--space-1)); }
.lead { color: var(--text-soft); font-size: var(--text-lg); line-height: 1.5; text-wrap: balance; }
.doc .lead, .deck .lead { font-size: var(--text-xl); line-height: 1.45; text-wrap: balance; }
.callout { padding: var(--space-3) var(--space-4); color: var(--text); background: color-mix(in srgb, var(--tone, var(--accent)) 11%, transparent); border-radius: var(--radius-sm); }
.callout > b:first-child { display: block; color: var(--tone, var(--accent-strong)); }
.pull { color: var(--text-soft); font-size: var(--text-lg); line-height: 1.45; }
.pull b { display: block; color: var(--tone, var(--text)); font-size: var(--text-3xl); font-weight: 650; line-height: 1.15; letter-spacing: -0.02em; }
.source { color: var(--text-muted); font-size: var(--text-sm); line-height: 1.5; }
.split { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: var(--space-4) var(--space-5); align-items: start; }
.split > * { min-width: 0; }
.split > :where(div) { display: flex; flex-direction: column; gap: var(--space-3); }
.mark { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; color: var(--on-accent); background: var(--tone, var(--accent)); border-radius: 99px; font-size: var(--text-xs); font-style: normal; font-weight: 650; line-height: 1; vertical-align: 0.1em; }
figure:has(> .mark) { position: relative; }
figure > .mark { position: absolute; left: calc(var(--x) * 1%); top: calc(var(--y) * 1%); translate: -50% -50%; }
.chart > .mark { grid-area: 2 / 2 / 3 / 3; }
/* The one thing to look at. A box, a card or a table row takes the accent's soft fill and line; a bar, an event,
   a step or a branch has no box and takes the accent itself. */
.hot, :is(.flow, .layers, .matrix, .compare) > .hot { background-color: var(--accent-soft); border-color: var(--accent); }
:is(.timeline, .bars, .steps) > .hot, .tree .hot { background: none; }
:is(.timeline, .bars) > .hot { --tone: var(--accent); }
.timeline > .hot b, .tree .hot { color: var(--accent-strong); }
/* Parts that explain structure. */
.steps { display: grid; gap: var(--space-4); margin: 0; padding: 0; list-style: none; counter-reset: step; }
.steps > li { position: relative; min-height: 26px; padding-left: 38px; counter-increment: step; }
.steps > li::before { content: counter(step); position: absolute; left: 0; top: 0; display: grid; place-items: center; width: 26px; height: 26px; color: var(--tone, var(--accent-strong)); background: color-mix(in srgb, var(--tone, var(--accent)) 14%, transparent); border-radius: 50%; font-size: var(--text-sm); font-weight: 650; }
.steps > li > b { display: block; }
.steps p { color: var(--text-soft); }
.steps > .hot::before { color: var(--on-accent); background: var(--accent); }
.flow { display: flex; gap: 28px; margin: 0; padding: 0; list-style: none; font-size: var(--text-md); line-height: 1.4; }
.flow > li { position: relative; flex: 1 1 0; min-width: 0; padding: var(--space-3); color: var(--text); background-color: color-mix(in srgb, var(--tone, transparent) 10%, transparent); border: 1px solid var(--tone, var(--line-strong)); border-radius: var(--radius-sm); }
.flow > li + li::before { content: "\\2192"; content: "\\2192" / ""; position: absolute; top: 50%; left: -28px; width: 28px; translate: 0 -50%; color: var(--text-muted); text-align: center; }
.flow > li > b { display: block; }
.flow small { display: block; }
@media (max-width: 599px) {
  .flow { flex-direction: column; gap: 20px; }
  .flow > li { padding: var(--space-2) var(--space-3); }
  .flow > li > b { display: inline; margin-right: var(--space-2); }
  .flow small { display: inline; }
  .flow > li + li::before { content: "\\2193"; content: "\\2193" / ""; top: -20px; left: 0; width: 100%; height: 20px; translate: none; line-height: 20px; }
}
.tree, .tree ul { margin: 0; padding: 0; list-style: none; line-height: 1.5; }
.tree ul { margin-left: 7px; }
.tree ul > li { position: relative; padding-left: 20px; }
.tree ul > li::before { content: ""; position: absolute; left: 0; top: 0; width: 13px; height: 0.75em; border: solid var(--line-strong); border-width: 0 0 1px 1px; }
.tree ul > li:not(:last-child)::after { content: ""; position: absolute; left: 0; top: 0; bottom: 0; border-left: 1px solid var(--line-strong); }
.tree small { color: var(--text-muted); }
.tree .hot { font-weight: 650; }
.layers { display: grid; gap: var(--space-1); margin: 0; padding: 0; list-style: none; font-size: var(--text-md); }
.layers > li { padding: 10px var(--space-4); color: var(--text-soft); background-color: color-mix(in srgb, var(--tone, var(--text-muted)) 10%, transparent); border: 1px solid color-mix(in srgb, var(--tone, var(--text-muted)) 24%, transparent); border-radius: var(--radius-sm); }
.layers b { margin-right: var(--space-2); color: var(--text); }
.matrix { display: grid; grid-template-columns: 22px repeat(2, minmax(0, 1fr)); grid-template-rows: repeat(2, minmax(84px, auto)) auto; gap: var(--space-1); font-size: var(--text-md); line-height: 1.4; }
.matrix::before, .matrix::after { color: var(--text-muted); font-size: var(--text-sm); font-weight: 600; text-align: center; }
.matrix::before { content: var(--y, "") " \\2192"; grid-area: 1 / 1 / 3 / 2; writing-mode: vertical-rl; rotate: 180deg; }
.matrix::after { content: var(--x, "") " \\2192"; grid-area: 3 / 2 / 4 / 4; padding-top: var(--space-1); }
.matrix > * { min-width: 0; margin: 0; padding: var(--space-3); background-color: var(--surface-subtle); border: 1px solid transparent; border-radius: var(--radius-sm); }
/* Each cell by its place in the markup, not by what is showing: a hidden quadrant leaves the others where they are. */
.matrix > :nth-child(1) { grid-area: 1 / 2; } .matrix > :nth-child(2) { grid-area: 1 / 3; }
.matrix > :nth-child(3) { grid-area: 2 / 2; } .matrix > :nth-child(4) { grid-area: 2 / 3; }
.matrix > * > b { display: block; }
.compare { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: var(--space-3); }
.compare > * { margin: 0; padding: var(--space-4); border: 1px solid var(--line); border-radius: var(--radius-md); }
.check { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.check > li { position: relative; padding-left: 24px; color: var(--text); }
.check > li::before { content: "\\2022"; content: "\\2022" / ""; position: absolute; left: 0; width: 16px; color: var(--tone, var(--text-muted)); font-weight: 700; text-align: center; }
.check > .good::before { content: "\\2713"; content: "\\2713" / "Yes:"; }
.check > .bad::before { content: "\\2715"; content: "\\2715" / "No:"; }
.check > .warn::before { content: "!"; content: "!" / "Caution:"; }
.kv { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); margin: 0; }
.kv > dt, .kv > dd { margin: 0; padding: var(--space-2) 0; border-top: 1px solid var(--line); }
.kv > dt { padding-right: var(--space-4); color: var(--text); font-weight: 600; }
.kv > dd { color: var(--text-soft); }
.kv > :is(dt, dd):nth-child(-n+2) { border-top: 0; }
@media (max-width: 479px) {
  .kv { grid-template-columns: minmax(0, 1fr); }
  .kv > dt { padding-bottom: 2px; }
  .kv > dd { padding-top: 0; border-top: 0; }
  .kv > dd + dt, .kv > dt:first-child { padding-top: var(--space-2); }
}
/* More data parts: part of a whole, a sparkline, units; then the controls. */
.parts { display: flex; max-width: 640px; gap: 2px; font-size: var(--text-sm); line-height: 1.3; }
.parts > i { flex: var(--v) 1 0; min-width: 2px; overflow: hidden; color: var(--text-soft); font-style: normal; white-space: nowrap; text-overflow: ellipsis; transition: flex-grow 0.2s ease-out; }
.parts > i::before { content: ""; display: block; height: 14px; margin-bottom: 6px; background: var(--tone, var(--accent)); }
.parts > i:first-child::before { border-radius: 3px 0 0 3px; }
.parts > i:last-child::before { border-radius: 0 3px 3px 0; }
.parts b { color: var(--text); font-weight: 650; }
.bar, .bars li::after { transition: width 0.2s ease-out; }
.spark { display: inline-block; width: 64px; height: 1.25em; vertical-align: -0.2em; overflow: visible; }
.spark * { fill: none; stroke: var(--tone, var(--accent)); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.units { display: inline-block; width: min(calc(var(--n) * 14px), 100%); height: 10px; vertical-align: middle; background: linear-gradient(90deg, var(--tone, var(--accent)) calc(var(--on) / var(--n) * 100%), var(--line-strong) 0); mask: radial-gradient(circle closest-side, black 92%, transparent) 0 0 / calc(100% / var(--n)) 100% repeat-x; }
.seg { display: flex; flex-wrap: wrap; gap: 6px; }
/* Tabs, stepper and quiz: only what the behaviour script has checked and marked (data-kit-as, data-kit-panel), so
   never a widget with data-kit="off". Marked "stacked", in the PDF export, every panel stays in order on the page. */
:is(.tabs, .stepper)[data-kit-as="stacked"] > [data-kit-panel] + [data-kit-panel] { margin-top: var(--space-5); }
.tabs[data-kit-as="stacked"] > [data-kit-panel]::before { content: attr(data-tab); color: var(--text-soft); font-size: var(--text-sm); font-weight: 600; }
/* Enhanced, the panels share one cell and the closed ones only hide: the tallest sets the height, whichever is open. */
:is(.tabs[data-kit-as="tabs"], .stepper[data-kit-as="stepper"]) { display: grid; grid-template-columns: minmax(0, 1fr); row-gap: var(--space-4); }
.tabs[data-kit-as="tabs"] > [data-kit-panel] { grid-area: 2 / 1; }
.stepper[data-kit-as="stepper"] > [data-kit-panel] { grid-area: 1 / 1; }
:is(.tabs[data-kit-as="tabs"], .stepper[data-kit-as="stepper"]) > [data-kit-panel][inert] { visibility: hidden; }
.tabs[data-kit-as="tabs"] > [data-kit-tabs] { display: flex; flex-wrap: wrap; column-gap: var(--space-5); border-bottom: 1px solid var(--line); }
.tabs[data-kit-as="tabs"] > [data-kit-tabs] > button { margin-bottom: -1px; padding: 0 2px; color: var(--text-soft); background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; font-size: var(--text-md); }
.tabs[data-kit-as="tabs"] > [data-kit-tabs] > [aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); font-weight: 650; }
@media (pointer: coarse) { .tabs[data-kit-as="tabs"] > [data-kit-tabs] > button { min-width: 44px; } }
.stepper[data-kit-as="stepper"] > [data-kit-bar] { display: flex; align-items: center; gap: var(--space-3); color: var(--text-soft); font-size: var(--text-md); }
.stepper[data-kit-as="stepper"] > [data-kit-bar] > [aria-disabled="true"] { opacity: 0.45; cursor: default; }
${QUIZ} { display: flex; flex-direction: column; align-items: stretch; gap: var(--space-2); max-width: 68ch; }
${QUIZ} > button { height: auto; padding-block: 8px; font-size: inherit; text-align: left; }
${QUIZ} > .why { color: var(--text-soft); }
.quiz[data-kit-as="quiz"] > [data-kit-picked] { border-color: var(--danger); background: var(--danger-soft); }
.quiz[data-kit-as="quiz"][data-kit-answered] > [data-right] { border-color: var(--success); background: color-mix(in srgb, var(--success) 13%, transparent); }
.quiz[data-kit-as="quiz"][data-kit-answered] > :is([data-kit-picked], [data-right])::before { content: "\\2715"; content: "\\2715" / ""; margin-right: var(--space-2); color: var(--danger); font-weight: 700; }
.quiz[data-kit-as="quiz"][data-kit-answered] > [data-right]::before { content: "\\2713"; content: "\\2713" / ""; color: var(--success); }
.quiz[data-kit-as="quiz"] > [data-kit-result] { font-weight: 650; }
.quiz[data-kit-as="quiz"] > [data-kit-result]:empty { display: none; }
/* Slides: a quiet frame and a number each; only a title or one-statement slide keeps a tall frame. */
.deck { display: flex; flex-direction: column; gap: var(--space-4); font-size: var(--text-lg); line-height: 1.5; counter-reset: slide; }
.deck > section { position: relative; min-height: 240px; padding: var(--space-6) var(--space-6) var(--space-7); gap: var(--space-4); border: 1px solid var(--line); border-radius: var(--radius-md); counter-increment: slide; }
.deck > section:is(.title, .big) { aspect-ratio: 16 / 10; justify-content: center; }
.deck > section::after { content: counter(slide); position: absolute; right: var(--space-4); bottom: var(--space-3); color: var(--text-muted); font-size: var(--text-xs); }
.deck > section > h2 { font-size: var(--text-2xl); }
.deck > section:is(.title, .big) h2 { font-size: var(--text-3xl); line-height: 1.15; letter-spacing: -0.02em; }
.deck > section.big h2 { max-width: 24ch; }
.deck > section :is(.chart, .bars, .parts) { max-width: none; }
@media (max-width: 599px) {
  .deck > section { min-height: 0; padding: var(--space-5) var(--space-4) var(--space-6); }
  .deck > section:is(.title, .big) { aspect-ratio: auto; min-height: 220px; }
}
/* However a part is laid out, the hidden attribute keeps it out of view. The :is() leaves out no element and
   lends the rule an id's weight, so it beats every rule above and still loses to the page's own CSS. */
[hidden]:is([hidden], #\\#):not([hidden="until-found" i]) { display: none; }
/* A wide page (the Expand sheet, never the text column): charts take the width and grow taller. */
@media (min-width: 900px) {
  .chart, .bars, .parts { max-width: none; }
  .chart .y, .chart svg { height: clamp(var(--h, 200px), 30vw, 360px); }
}
@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after { scroll-behavior: auto !important; animation-duration: 1ms !important; animation-iteration-count: 1 !important; transition-duration: 1ms !important; }
}
@media (forced-colors: active) {
  .bar, .bars li::after, .tag, .timeline li::before, .legend li::before { border: 1px solid; }
  .parts > i::before, .mark, .steps > li::before, .callout, .layers > li, .matrix > * { border: 1px solid; }
  .hot, .tabs[data-kit-as="tabs"] > [data-kit-tabs] > [aria-selected="true"] { border-color: Highlight; outline: 2px solid Highlight; outline-offset: -2px; }
  .units { forced-color-adjust: none; background: linear-gradient(90deg, CanvasText calc(var(--on) / var(--n) * 100%), GrayText 0); }
}
}`
  // The page gets the rules alone: the comments are for this file.
  .replace(/^\/\*[^]*?\*\/\n/gmu, "");

/**
 * Every visual, kit or not: follow the console's scheme so the frame stays
 * transparent, the space and type scale (`--space-1`…`--space-7`,
 * `--text-xs`…`--text-3xl`), a 4px safe edge (the console pulls the frame out by the same
 * 4px) and defaults a page overrides without effort. A nested page fills its
 * width with no border until the page says otherwise.
 */
export const VISUAL_BASE_CSS = `:root { color-scheme: light dark; }
:root { --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 24px; --space-6: 32px; --space-7: 48px; --text-xs: 11px; --text-sm: 12px; --text-md: 14px; --text-lg: 16px; --text-xl: 19px; --text-2xl: 24px; --text-3xl: clamp(28px, 6vw, 36px); }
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
  // The native element type and its query, taken now, before any script of the page runs: a page may declare
  // an Element of its own, and a form's controls shadow the form's own properties.
  const NativeElement = window.Element;
  const framesIn = NativeElement && NativeElement.prototype.querySelectorAll;
  new MutationObserver((records) => {
    let changed = false;
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.target.localName === "iframe") adopt(record.target);
        continue;
      }
      for (const node of record.addedNodes) {
        // Text alone is a clock or a counter more often than it is content.
        if (!(node instanceof NativeElement)) continue;
        changed = true;
        if (node.localName === "iframe") adopt(node);
        else for (const frame of framesIn.call(node, "iframe[srcdoc]")) adopt(frame);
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

/**
 * The kit's three behaviours, so a fragment's author writes no script for
 * them. `.tabs` (two or more direct `section` children and nothing else, each
 * with a non-blank `data-tab`) becomes a WAI-ARIA tab list. `.stepper` (two or
 * more direct `section` children and nothing else) shows one section at a
 * time with Back, "n of m" and Next. `.quiz` (a direct `button[data-right]`)
 * marks a choice right or wrong in words and colour and then shows its
 * `.why`; a `.why` the page hid stays hidden. Every button it makes or takes
 * as a choice is `type="button"`, so none submits a form around it.
 *
 * It runs in a fragment, where the kit's style is live, never in a whole
 * document, and only on exactly that markup. Anything else with these class
 * names is left alone, and so is a container that is a `form` or has a
 * `data-kit` attribute (`data-kit="off"` opts out).
 *
 * Marks: the kit's CSS presents only what this script has checked and marked.
 * The container gets `data-kit-as`: `tabs`, `stepper` or `quiz` once
 * enhanced, `stacked` in the PDF export's paper frame (and the pages nested
 * in it), where every panel, step and answer stays in order on the page, tab
 * names shown as headings. Each panel gets `data-kit-panel`. The marks are
 * the script's alone: it takes a `data-kit-as` the page wrote off a widget,
 * and knows by identity (`owned`) what it marked or made.
 *
 * Layout: the panels share one grid cell (`inert` and hidden, not displayed
 * away), so the page is as tall as its tallest panel and a switch never
 * changes its height. Focus in a step that is leaving moves to Back or Next.
 *
 * Copies: what the page adds to a marked container later follows the panels
 * in the normal order. A copy of a marked part (a cloned panel, and any
 * widget inside it) carries the marks without being the kit's, so one
 * observer, on the document and on each marked container (so also while the
 * page holds one out of the document), takes the marks, their state and the
 * kit's controls off it. Originals the page moves or reorders keep theirs.
 *
 * Order: it ships in the host script's element, in front of the host script.
 * Nested pages get it the same way, and its observer, made first, runs
 * first: a copy is the page's own again before the host script measures the
 * page. It runs inside a `try`, so nothing here can stop the host script.
 */
export const VISUAL_KIT_JS = `try { (() => {
  const installed = Symbol.for("mono-visual-kit");
  if (document[installed]) return;
  document[installed] = true;
  const script = document.currentScript;
  if (document.querySelector("style[data-mono-visual-kit]") === null) return;
  const paper = window.name === "${PAPER_FRAME_NAME}" || (script !== null && script.dataset.paper !== undefined);
  // A form's named controls shadow its own properties and methods, and the page may add a form anywhere:
  // an element the kit has not checked is read through the prototype. The native type is taken now, before
  // any script of the page runs: a page may declare an Element of its own.
  const NativeElement = window.Element;
  const proto = NativeElement.prototype;
  const getter = (name) => {
    const get = Object.getOwnPropertyDescriptor(proto, name).get;
    return (element) => get.call(element);
  };
  const method = (name) => (element, ...rest) => proto[name].call(element, ...rest);
  const tag = getter("localName");
  const children = getter("children");
  const kids = (element) => [...children(element)];
  const has = method("hasAttribute");
  const read = method("getAttribute");
  const drop = method("removeAttribute");
  const matches = method("matches");
  const all = method("querySelectorAll");
  const remove = method("remove");
  // Ids in use, counted once the page is parsed: a new id never repeats one, and an author's id is used
  // only when no other element has it.
  const taken = new Map();
  // What the kit marked or made, by identity, and each id it made with the element it made it for.
  const owned = new WeakSet();
  const minted = new Map();
  let count = 0;
  const fresh = (element) => {
    let made;
    do made = "mono-kit-" + (count += 1); while (taken.has(made));
    taken.set(made, 1);
    minted.set(made, element);
    return element.id = made;
  };
  // The element's id, made when it has none; null when another element has the same one.
  const unique = (element) => {
    if (!element.id) fresh(element);
    return taken.get(element.id) > 1 ? null : element.id;
  };
  const make = (name, text) => {
    const element = document.createElement(name);
    if (name === "button") element.type = "button";
    if (text) element.textContent = text;
    return element;
  };
  const mark = (element, attribute, value = "") => {
    element.setAttribute(attribute, value);
    owned.add(element);
  };
  // What a copy of a marked part carries: the marks, and the state that came with them.
  const marks = ["data-kit-as", "data-kit-panel", "data-kit-picked", "data-kit-answered", "data-kit-choice", "data-kit-hid"];
  const state = ["role", "aria-labelledby", "tabindex", "inert", "hidden", "aria-disabled"];
  // One element of a copy. A control the kit made goes; a marked part loses its marks and their state, so
  // it reads in the normal order; an id the kit made for another element goes too.
  const clean = (element) => {
    if (owned.has(element)) return;
    if (matches(element, "[data-kit-tabs], [data-kit-bar], [data-kit-result]")) return remove(element);
    const id = read(element, "id");
    if (minted.has(id) && minted.get(id) !== element) drop(element, "id");
    if (marks.some((name) => has(element, name))) for (const name of [...marks, ...state]) drop(element, name);
  };
  // Made now, before the host script makes its own observer, so this one runs first: what the page adds
  // to a marked container is cleaned, each element on its own, before the host script measures the page.
  // What the kit marked or made, moved rather than copied, is left as it is.
  const watch = new MutationObserver((records) => {
    for (const record of records) {
      if (!owned.has(record.target) || !has(record.target, "data-kit-as")) continue;
      for (const node of record.addedNodes) {
        if (!(node instanceof NativeElement) || owned.has(node)) continue;
        for (const element of [node, ...all(node, "*")]) {
          try { clean(element); } catch {}
        }
      }
    }
  });
  watch.observe(document, { childList: true, subtree: true });
  const typing = (target) => target.closest("input, select, textarea, [contenteditable]") !== null;
  // The tab list's name: the container's own label, else the heading right before it, else "Views".
  const label = (list, box) => {
    const before = box.previousElementSibling;
    const heading = before !== null && /^h[1-6]$/.test(before.localName) ? before : null;
    if (box.hasAttribute("aria-labelledby")) list.setAttribute("aria-labelledby", box.getAttribute("aria-labelledby"));
    else if (box.hasAttribute("aria-label")) list.setAttribute("aria-label", box.getAttribute("aria-label"));
    else if (heading !== null && unique(heading) !== null) list.setAttribute("aria-labelledby", heading.id);
    else list.setAttribute("aria-label", heading !== null ? heading.textContent.trim() : "Views");
  };
  // Two or more children, every one of them a section.
  const sections = (box) => {
    const panels = kids(box);
    return panels.length > 1 && panels.every((panel) => tag(panel) === "section") ? panels : null;
  };
  // The contract each behaviour checks: its parts, or null.
  const valid = {
    tabs: (box) => {
      const panels = sections(box);
      return panels !== null && panels.every((panel) => (panel.getAttribute("data-tab") || "").trim() !== "") ? panels : null;
    },
    stepper: sections,
    quiz: (box) => kids(box).some((child) => tag(child) === "button" && child.hasAttribute("data-right")) ? kids(box) : null,
  };
  const tabs = (box, panels) => {
    const list = make("div");
    list.setAttribute("role", "tablist");
    mark(list, "data-kit-tabs");
    label(list, box);
    const buttons = panels.map((panel) => {
      const tab = make("button", panel.getAttribute("data-tab").trim());
      tab.setAttribute("role", "tab");
      fresh(tab);
      const own = unique(panel);
      if (own !== null) tab.setAttribute("aria-controls", own);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      mark(panel, "data-kit-panel");
      panel.tabIndex = 0;
      list.append(tab);
      return tab;
    });
    const select = (index, focus) => {
      buttons.forEach((tab, at) => {
        tab.setAttribute("aria-selected", String(at === index));
        tab.tabIndex = at === index ? 0 : -1;
        panels[at].inert = at !== index;
      });
      if (focus) buttons[index].focus();
    };
    list.addEventListener("click", (event) => {
      const at = buttons.indexOf(event.target.closest("[role=tab]"));
      if (at >= 0) select(at, false);
    });
    list.addEventListener("keydown", (event) => {
      const at = buttons.indexOf(event.target);
      const last = buttons.length - 1;
      const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: last }[event.key];
      if (at < 0 || to === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      select(to > last ? 0 : to < 0 ? last : to, true);
    });
    box.prepend(list);
    select(0, false);
  };
  const stepper = (box, panels) => {
    const back = make("button", "Back");
    const next = make("button", "Next");
    const place = make("span");
    place.setAttribute("role", "status");
    const bar = make("div");
    mark(bar, "data-kit-bar");
    bar.append(back, place, next);
    let at = 0;
    const go = (to) => {
      const from = at;
      at = Math.max(0, Math.min(panels.length - 1, to));
      // Focus in the step that is leaving goes to the button that moves on, before that step turns inert.
      if (at !== from && panels[from].contains(document.activeElement)) (at > from ? next : back).focus();
      panels.forEach((panel, index) => { panel.inert = index !== at; });
      place.textContent = (at + 1) + " of " + panels.length;
      back.setAttribute("aria-disabled", String(at === 0));
      next.setAttribute("aria-disabled", String(at === panels.length - 1));
    };
    for (const panel of panels) mark(panel, "data-kit-panel");
    back.addEventListener("click", () => go(at - 1));
    next.addEventListener("click", () => go(at + 1));
    box.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (step === undefined || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || typing(event.target)) return;
      event.preventDefault();
      go(at + step);
    });
    box.append(bar);
    go(0);
  };
  const quiz = (box, parts) => {
    const choices = parts.filter((part) => tag(part) === "button");
    // A choice never submits a form the quiz sits in.
    for (const choice of choices) {
      choice.type = "button";
      mark(choice, "data-kit-choice");
    }
    const question = parts.find((part) => tag(part) === "p" && !part.classList.contains("why"));
    box.setAttribute("role", "group");
    if (question !== undefined && unique(question) !== null) box.setAttribute("aria-labelledby", question.id);
    // Only the reasons the page shows: one it hid (until-found included) stays as it is.
    const why = parts.filter((part) => part.classList.contains("why") && !part.hasAttribute("hidden"));
    for (const reason of why) {
      reason.hidden = true;
      mark(reason, "data-kit-hid");
    }
    const result = make("p");
    result.setAttribute("role", "status");
    mark(result, "data-kit-result");
    choices.at(-1).after(result);
    const answer = choices.filter((choice) => choice.hasAttribute("data-right")).map((choice) => choice.textContent.trim()).join(" or ");
    box.addEventListener("click", (event) => {
      const choice = event.target.closest("button");
      if (box.hasAttribute("data-kit-answered") || choice === null || !choices.includes(choice)) return;
      box.setAttribute("data-kit-answered", "");
      const right = choice.hasAttribute("data-right");
      if (!right) mark(choice, "data-kit-picked");
      for (const each of choices) each.setAttribute("aria-disabled", "true");
      result.className = right ? "good" : "bad";
      result.textContent = right ? "Right." : "Not quite. The answer is " + answer + ".";
      for (const reason of why) reason.hidden = false;
    });
  };
  // On the document, so it runs before the host script's listener on the window: the page is enhanced
  // before its first measurement, and the controls the kit makes exist when the host script tells the
  // console whether the page has any.
  document.addEventListener("DOMContentLoaded", () => {
    for (const element of document.querySelectorAll("[id]")) {
      const id = read(element, "id");
      taken.set(id, (taken.get(id) || 0) + 1);
    }
    // The mark is the script's: one the page wrote (or copied) on a widget means nothing.
    for (const box of document.querySelectorAll(":is(.tabs, .stepper, .quiz)[data-kit-as]")) drop(box, "data-kit-as");
    for (const [kind, enhance] of [["tabs", tabs], ["stepper", stepper], ["quiz", quiz]]) {
      for (const box of document.querySelectorAll("." + kind)) {
        // Each container on its own: one that fails leaves the others working.
        try {
          // Not a form, whose controls shadow its properties, nor one with a data-kit of its own ("off").
          if (tag(box) === "form" || has(box, "data-kit")) continue;
          const parts = valid[kind](box);
          if (parts === null) continue;
          // On paper a valid one is only marked, with its panels, so it reads top to bottom.
          if (!paper) enhance(box, parts);
          else if (kind !== "quiz") for (const panel of parts) mark(panel, "data-kit-panel");
          mark(box, "data-kit-as", paper ? "stacked" : kind);
          // The container itself too: what the page adds while it holds the container out of the document
          // is then still seen. In the document it is the same observer, told of each addition once.
          watch.observe(box, { childList: true });
        } catch {}
      }
    }
  });
})(); } catch {}`
  // The page gets the code alone: the comments and the indentation are for this file.
  .replace(/^ *\/\/.*\n/gmu, "")
  .replace(/^ +/gmu, "");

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
    + `<script data-mono-visual data-theme="${theme}">${VISUAL_KIT_JS}\n${VISUAL_FRAME_JS}</script>`;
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

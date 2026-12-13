/**
 * mono-agent for Chrome: content script (every http and https page, top frame).
 *
 * - The overlay lives in a closed shadow root on an element of its own, never
 *   in an iframe: `chrome.debugger` detaches from a page that contains an
 *   extension frame (R3). Frame, cursor and banner ignore the pointer; only the
 *   pill and the banner's buttons take clicks.
 * - Trusted pointer, key and wheel input in a tab of a conversation group is
 *   reported to the worker, which decides whether it was the user (D4).
 * - Pick (D6): while the side panel is open, Alt/Option-click picks the element
 *   under the pointer; the side panel's Pick button arms a single plain click.
 *   The page never sees those clicks (capture-phase suppression), which also
 *   stops Chrome's Option-click download of a link.
 */
import { PageNotes } from "./notes-page.js";
import { cropRect, cropRefusal, pickMetadata, screenshotRefusal } from "./pick-dom.js";
import {
  AGENT_ACTIVE_MS, GROUP_CSS_COLORS,
  type ContentHello, type ContentToWorker, type OverlayState, type PickState, type WorkerToContent,
} from "./shared.js";

/** The content script's own state, visible only in its isolated world (diagnostics and the end-to-end test). */
interface ContentProbe {
  readonly state: () => { readonly overlay: OverlayState; readonly pick: PickState; readonly shown: readonly string[]; readonly reported: number };
}

declare global {
  interface Window { __monoAgentContent?: ContentProbe }
}

const STYLE = `
:host { all: initial; }
.frame { position: fixed; inset: 0; border: 3px solid var(--group); box-sizing: border-box; pointer-events: none; z-index: 1; }
.frame.user { border-style: dashed; }
.cursor { position: fixed; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none; z-index: 3;
  transition: transform 120ms ease-out; filter: drop-shadow(0 1px 2px rgba(0,0,0,.35)); }
.pill { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 4; pointer-events: auto;
  display: flex; align-items: center; gap: 10px; padding: 7px 8px 7px 14px; border-radius: 999px; background: #1f1f1f; color: #fff;
  font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.3); }
.pill .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--group); }
button { all: unset; display: inline-block; cursor: pointer; padding: 5px 11px; border-radius: 999px; font: 600 12.5px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; }
button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
/* Fixed widths keep the buttons where a test (or muscle memory) expects them. */
.pill button, .banner button { box-sizing: border-box; width: 96px; text-align: center; white-space: nowrap; }
.pill button { background: #fff; color: #1f1f1f; }
.banner { position: fixed; top: 12px; left: 50%; transform: translateX(-50%); z-index: 5; pointer-events: auto; max-width: min(640px, calc(100vw - 32px));
  display: flex; align-items: center; gap: 12px; padding: 12px 14px; border-radius: 12px; background: #fff; color: #1f1f1f;
  border: 2px solid var(--group); box-shadow: 0 8px 28px rgba(0,0,0,.28); font: 14px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; }
.banner .copy { flex: 1; min-width: 0; }
.banner strong { display: block; font-weight: 650; margin-bottom: 2px; }
.banner .reason { overflow-wrap: anywhere; }
.banner .done { background: var(--group); color: #fff; }
.banner .cancel { background: #f1f3f4; color: #1f1f1f; }
.note-pin { position: fixed; top: 0; left: 0; z-index: 3; min-width: 24px; height: 24px; text-align: center; pointer-events: none;
  border-radius: 12px; background: #184dbd; color: white; font: bold 13px/24px system-ui; box-shadow: 0 0 0 2px white, 0 1px 5px #0008; }
.highlight { position: fixed; pointer-events: none; z-index: 2; border: 2px solid #1a73e8; background: rgba(26,115,232,.12); border-radius: 3px; }
.hint { position: fixed; right: 12px; bottom: 12px; z-index: 4; pointer-events: none; padding: 6px 10px; border-radius: 8px;
  background: #1a73e8; color: #fff; font: 500 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; }
[hidden] { display: none !important; }
`;

const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Shift", "Control", "Meta"]);

const CURSOR_SVG = `<svg viewBox="0 0 22 22" width="22" height="22" aria-hidden="true"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.4 L13.4 19.1 L10.3 12.6 L16.4 12.4 Z" fill="var(--group)" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

function start(): void {
  if (window.top !== window || window.__monoAgentContent !== undefined) return;

  const host = document.createElement("mono-agent-overlay");
  host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>${STYLE}</style>
<div class="frame" hidden></div>
<div class="cursor" hidden>${CURSOR_SVG}</div>
<div class="highlight" hidden></div>
<div class="hint" hidden>Click an element to pick it · Esc cancels</div>
<div class="banner" role="alertdialog" aria-live="assertive" hidden><div class="copy"><strong></strong><span class="reason"></span></div>
<button type="button" class="done">Done</button><button type="button" class="cancel">Cancel</button></div>
<div class="pill" role="status" hidden><span class="dot"></span><span class="label"></span><button type="button" class="action"></button></div>`;
  const $ = <T extends Element>(selector: string): T => shadow.querySelector<T>(selector)!;
  const frame = $<HTMLElement>(".frame");
  const cursor = $<HTMLElement>(".cursor");
  const highlight = $<HTMLElement>(".highlight");
  const hint = $<HTMLElement>(".hint");
  const banner = $<HTMLElement>(".banner");
  const pill = $<HTMLElement>(".pill");

  let overlay: OverlayState = { owned: false, color: "grey", groupTitle: "", driver: null, cursor: null, handoff: null };
  let pick: PickState = { armed: false, toggle: false };
  let agentTimer: ReturnType<typeof setTimeout> | undefined;
  let lastInputReport = 0;
  let altDown = false;

  let reported = 0;
  window.__monoAgentContent = {
    state: () => ({
      overlay, pick, reported,
      shown: [["frame", frame], ["cursor", cursor], ["pill", pill], ["banner", banner], ["hint", hint], ["highlight", highlight]]
        .filter(([, element]) => !(element as HTMLElement).hidden && host.isConnected).map(([name]) => name as string),
    }),
  };
  const send = (message: ContentToWorker): Promise<unknown> => chrome.runtime.sendMessage(message).catch(() => undefined);
  const mount = (): void => {
    if (!host.isConnected) document.documentElement.append(host);
  };

  const notes = new PageNotes(host, shadow, mount, () => { highlight.hidden = true; },
    crop => [pill, banner, cursor, hint, highlight].some(item => {
      if (item.hidden) return false;
      const box = item.getBoundingClientRect();
      return box.right > crop.x - 2 && box.left < crop.x + crop.width + 2 && box.bottom > crop.y - 2 && box.top < crop.y + crop.height + 2;
    }));

  const render = (): void => {
    host.style.setProperty("--group", GROUP_CSS_COLORS[overlay.color]);
    const driver = overlay.owned ? overlay.driver : null;
    frame.hidden = driver === null && overlay.handoff === null;
    frame.classList.toggle("user", driver === "user");
    cursor.hidden = driver !== "agent" || overlay.cursor === null;
    if (overlay.cursor !== null) cursor.style.transform = `translate(${String(overlay.cursor.x - 3)}px, ${String(overlay.cursor.y - 2)}px)`;
    pill.hidden = driver === null || overlay.handoff !== null;
    $(".pill .label").textContent = driver === "user" ? "You're driving" : "Agent driving";
    $(".pill .action").textContent = driver === "user" ? "Hand back" : "Take over";
    banner.hidden = overlay.handoff === null;
    if (overlay.handoff !== null) {
      $(".banner strong").textContent = `${overlay.groupTitle || "The agent"} needs you`;
      $(".banner .reason").textContent = overlay.handoff.reason;
    }
    hint.hidden = !(pick.armed && pick.toggle);
    if (!pick.armed || (!pick.toggle && !altDown)) highlight.hidden = true;
    if (!frame.hidden || !pill.hidden || !banner.hidden || !hint.hidden || !highlight.hidden) mount();
  };

  const apply = (next: { overlay: OverlayState; pick: PickState }): void => {
    overlay = next.overlay;
    pick = next.pick;
    if (agentTimer !== undefined) clearTimeout(agentTimer);
    if (overlay.driver === "agent") {
      // Fade the agent state out on its own when the agent stops acting.
      agentTimer = setTimeout(() => {
        overlay = { ...overlay, driver: null, cursor: null };
        render();
      }, AGENT_ACTIVE_MS);
    }
    render();
  };

  chrome.runtime.onMessage.addListener((message: WorkerToContent, _sender, respond) => {
    if (message.type === "worker.notes") {
      void notes.command(message).then(respond, () => respond(undefined));
      return true;
    }
    if (message.type === "worker.state") apply(message);
    if (message.type !== "worker.pick-check") return false;
    // Chrome routes this only to the clicked document. Let its highlight
    // leave the screen *after* the worker has frozen the pick destination.
    const check = () => respond(document.visibilityState === "visible" ? cropRefusal(document, message.crop, host) ?? "safe" : "inactive");
    if (message.paint) requestAnimationFrame(() => requestAnimationFrame(check));
    else check();
    return true;
  });
  void send({ type: "content.hello" }).then((hello) => {
    if (hello !== undefined && hello !== null) apply(hello as ContentHello);
  });

  $(".pill .action").addEventListener("click", () => void send({ type: "content.takeover", active: overlay.driver !== "user" }));
  for (const [selector, outcome] of [[".banner .done", "done"], [".banner .cancel", "cancelled"]] as const) {
    $(selector).addEventListener("click", () => {
      const handoff = overlay.handoff;
      if (handoff === null) return;
      overlay = { ...overlay, handoff: null };
      render();
      void send({ type: "content.handoff", handoffId: handoff.handoffId, outcome });
    });
  }

  const fromOverlay = (event: Event): boolean => event.composedPath().includes(host);
  const picking = (event: MouseEvent | PointerEvent): boolean => notes.armed
    ? event.button === 0 && event.type !== "contextmenu" : pick.armed && (pick.toggle || event.altKey);
  const pickTarget = (event: Event): Element | undefined => {
    const target = event.composedPath().find((node): node is Element => node instanceof Element);
    return target === undefined || target === host ? undefined : target;
  };

  // Classify consumed gestures before the passive takeover listener.
  window.addEventListener("keydown", (event) => {
    if (notes.armed && !fromOverlay(event) && notes.keyboard(event, pickTarget(event))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true });

  // D4: the user's own input in a tab of a conversation group.
  const reportInput = (event: Event): void => {
    if (!event.isTrusted || !overlay.owned || fromOverlay(event)) return;
    // WheelEvent is also a MouseEvent, but never a consumed click. Wait
    // for a pan rather than claiming takeover on an armed single tap.
    if (event.type === "pointerdown" && event instanceof MouseEvent && picking(event)) return;
    if (event.type === "touchstart" && notes.armed) return;
    // A modifier alone (Alt held to pick, Shift, Ctrl, Cmd) is not the user driving the page.
    if (event instanceof KeyboardEvent && MODIFIER_KEYS.has(event.key)) return;
    // Discrete input is always reported (the worker decides whose it was);
    // a wheel or touch gesture fires in bursts, so it is reported at most twice a second.
    const now = Date.now();
    if ((event.type === "wheel" || event.type.startsWith("touch")) && now - lastInputReport < 500) return;
    lastInputReport = now;
    reported += 1;
    void send({ type: "content.user-input", kind: event.type });
  };
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "touchmove"]) {
    window.addEventListener(type, reportInput, { capture: true, passive: true });
  }

  // Pick: highlight under the pointer, then suppress and pick the click.
  const showHighlight = (element: Element): void => {
    const rect = element.getBoundingClientRect();
    Object.assign(highlight.style, { left: `${String(rect.left)}px`, top: `${String(rect.top)}px`, width: `${String(rect.width)}px`, height: `${String(rect.height)}px` });
    highlight.hidden = false;
    mount();
  };
  window.addEventListener("mousemove", (event) => {
    if (!event.isTrusted || !picking(event) || fromOverlay(event) || notes.capturing) {
      if (!highlight.hidden && !(pick.armed && (pick.toggle || event.altKey))) highlight.hidden = true;
      return;
    }
    const target = pickTarget(event);
    if (target !== undefined) showHighlight(target);
  }, { capture: true, passive: true });
  const suppress = (event: MouseEvent): void => {
    if (!event.isTrusted || !picking(event) || fromOverlay(event)) return;
    // Keyboard activation (including a modified Enter) is classified by keydown.
    if (notes.armed && event.type === "click" && event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== "click") return;
    const target = pickTarget(event);
    if (target === undefined) return;
    highlight.hidden = true;
    if (notes.armed) {
      notes.mark(target);
      return;
    }
    const bounds = target.getBoundingClientRect();
    const rect = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    const crop = cropRect(rect);
    const element = {
      ...pickMetadata(target, window),
      rect,
      crop,
      devicePixelRatio: window.devicePixelRatio,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      screenshotRefusal: screenshotRefusal(target, crop, host),
    };
    void send({ type: "content.pick", page: { url: location.href, title: document.title }, element });
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "contextmenu"]) {
    window.addEventListener(type, suppress as EventListener, { capture: true });
  }
  window.addEventListener("keydown", (event) => {
    if (event.key === "Alt") altDown = true;
    if (event.key === "Escape" && pick.armed && pick.toggle) {
      event.preventDefault();
      void send({ type: "content.pick-cancel" });
    }
  }, { capture: true });
  window.addEventListener("keyup", (event) => {
    if (event.key === "Alt") {
      altDown = false;
      render();
    }
  }, { capture: true });
  window.addEventListener("blur", () => {
    altDown = false;
    render();
  });
}

start();

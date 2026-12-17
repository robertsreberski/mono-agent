import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { Icon } from "../Icon";

const SHEET_STATE = "monoAgentSettingsSheet";

/**
 * Closing a sheet. On a phone the sheet is a page with its own history entry, so browser Back closes it before
 * leaving Settings, and every other way out goes back through that entry first.
 */
export function useSheetDismiss<A extends readonly unknown[]>(mobile: boolean, onClose: (...args: A) => void): (...args: A) => void {
  const close = useRef(onClose);
  close.current = onClose;
  const pushed = useRef(false);
  useEffect(() => {
    if (!mobile) return;
    window.history.pushState({ ...(window.history.state ?? {}), [SHEET_STATE]: true }, "");
    pushed.current = true;
    // Close after the console's own history handling, so focus returns to where the sheet came from.
    const onPop = () => { if (!pushed.current) return; pushed.current = false; window.setTimeout(() => (close.current as (...args: readonly unknown[]) => void)()); };
    window.addEventListener("popstate", onPop);
    return () => { window.removeEventListener("popstate", onPop); };
  }, [mobile]);
  return (...args: A) => {
    if (pushed.current && window.history.state?.[SHEET_STATE] === true) {
      pushed.current = false;
      window.addEventListener("popstate", () => window.setTimeout(() => close.current(...args)), { once: true });
      window.history.back();
      return;
    }
    close.current(...args);
  };
}

/**
 * The Settings side sheet: a right-side dialog on desktop, a full page on a phone. Portalled with
 * `settings-surface`, so it takes the Settings scale. Header, scrolling body and an action footer.
 */
export function SettingsSheet({ title, description, mobile, closeLabel, className, dismiss, footer, children }: {
  readonly title: string; readonly description: string; readonly mobile: boolean; readonly closeLabel: string; readonly className?: string;
  readonly dismiss: () => void; readonly footer: ReactNode; readonly children: ReactNode;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  return <Dialog.Root open onOpenChange={(open) => { if (!open) dismiss(); }}>
    <Dialog.Portal>
      <Dialog.Backdrop className="cap-review-backdrop" />
      <Dialog.Popup className={`settings-surface cap-editor sa-sheet${mobile ? " is-page" : ""}${className ? ` ${className}` : ""}`} initialFocus={heading} aria-describedby={`${id}-desc`}>
        <header className="sa-sheet-head">
          {mobile && <button type="button" className="project-back sa-sheet-back" aria-label={closeLabel} onClick={dismiss}><Icon name="chevron-left" size={18} /></button>}
          <div><Dialog.Title ref={heading} tabIndex={-1}>{title}</Dialog.Title>
            <Dialog.Description id={`${id}-desc`}>{description}</Dialog.Description></div>
          {!mobile && <button type="button" className="icon-button" aria-label={closeLabel} onClick={dismiss}><Icon name="close" size={16} /></button>}
        </header>
        <div className="cap-v2 sa-sheet-body">{children}</div>
        <footer className="sa-sheet-foot">{footer}</footer>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

/** One labelled sheet field: label, control, then its note or problem. */
export function SheetField({ label, htmlFor, children, wide = false }: { readonly label: ReactNode; readonly htmlFor?: string; readonly children: ReactNode; readonly wide?: boolean }) {
  // A wide field's control speaks for itself: its label is for assistive technology only.
  return <div className={`sa-sheet-field${wide ? " is-wide" : ""}`}>{htmlFor === undefined ? <span className="sa-sheet-label">{label}</span>
    : <label htmlFor={htmlFor} className={wide ? "sr-only" : undefined}>{label}</label>}<div>{children}</div></div>;
}

/** A field's note, or the problem that must be fixed there (announced, and named by the control). */
export function FieldNote({ id, problem, children }: { readonly id: string; readonly problem?: string | undefined; readonly children?: ReactNode }) {
  return <p id={id} className={`settings-row-note${problem ? " cap-error" : ""}`}>{problem ?? children}</p>;
}

/**
 * A frame after a sheet closes, put focus back on its origin, unless the person has already moved on: a picker or
 * sheet opened since (or its trigger), a field being typed in, or any press or key since the sheet closed keep focus.
 * On a loaded device that frame can land late, even after a picker was opened and closed again. Focus left in the
 * closing sheet, lost to the page, or on the page heading after phone Back still returns.
 */
export function refocus(target: () => HTMLElement | null | undefined) {
  let pressed = false;
  const press = () => { pressed = true; };
  // The press or key that closed the sheet has already passed the window; only later ones count.
  window.addEventListener("pointerdown", press, { capture: true });
  window.addEventListener("keydown", press, { capture: true });
  requestAnimationFrame(() => {
    window.removeEventListener("pointerdown", press, { capture: true });
    window.removeEventListener("keydown", press, { capture: true });
    const active = document.activeElement;
    const movedOn = active instanceof HTMLElement && active.isConnected && active.closest("[data-closed]") === null
      && (pressed || active.closest("[data-open]") !== null || active.getAttribute("aria-expanded") === "true" || active.matches("input, textarea, select, [contenteditable='true']"));
    if (!movedOn) target()?.focus();
  });
}

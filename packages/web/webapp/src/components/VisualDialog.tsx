import { Dialog } from "@base-ui/react/dialog";
import { type ReactNode, type Ref, type RefObject, useEffect, useRef, useState } from "react";

import { copyTextWithFallback } from "../clipboard";
import { Icon } from "./Icon";
import { ReplyFigureMenu, type ReplyFigureMenuItem } from "./ReplyFigure";
import "./reply-visual.css";

/**
 * The sheet the dialogs share: a header with the title and its buttons, and
 * a body that scrolls. Full screen on a phone. Escape, the backdrop and Close
 * all close it, and focus goes back where it came from.
 */
export function VisualSheet({
  title,
  label,
  actions,
  onClose,
  returnFocus,
  className,
  bodyRef,
  bodyClassName,
  initialFocus,
  bodyLabel,
  children,
}: {
  readonly title: string;
  readonly label: string;
  readonly actions: ReactNode;
  readonly onClose: () => void;
  readonly returnFocus?: RefObject<HTMLElement | null>;
  /** Added to the sheet, for a sheet of a fixed size such as the PDF reader. */
  readonly className?: string;
  readonly bodyRef?: Ref<HTMLDivElement>;
  readonly bodyClassName?: string;
  /** Where focus starts; the sheet itself by default. */
  readonly initialFocus?: RefObject<HTMLElement | null>;
  /** Makes the body a named, focusable region, so the keyboard can scroll it. */
  readonly bodyLabel?: string;
  readonly children: ReactNode;
}) {
  // Focus starts on the sheet itself, not on its first button.
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lightbox-backdrop" />
        <Dialog.Popup ref={popupRef} className={className === undefined ? "visual-dialog" : `visual-dialog ${className}`} aria-label={label} initialFocus={initialFocus ?? popupRef} finalFocus={returnFocus ?? true}>
          <header className="visual-dialog-header">
            <Dialog.Title className="visual-dialog-title">{title}</Dialog.Title>
            {actions}
            <Dialog.Close className="icon-button" aria-label={`Close ${title}`}>
              <Icon name="close" size={17} />
            </Dialog.Close>
          </header>
          <div
            ref={bodyRef}
            className={bodyClassName === undefined ? "visual-dialog-body" : `visual-dialog-body ${bodyClassName}`}
            {...(bodyLabel === undefined ? {} : { tabIndex: 0, role: "region", "aria-label": bodyLabel })}
          >{children}</div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Expand: the visual in a sheet; the caller puts a second, independent instance inside. */
export function VisualDialog({
  title,
  menu,
  onClose,
  returnFocus,
  children,
}: {
  readonly title: string;
  readonly menu: readonly ReplyFigureMenuItem[];
  readonly onClose: () => void;
  readonly returnFocus?: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}) {
  return (
    <VisualSheet
      title={title}
      label={title}
      onClose={onClose}
      {...(returnFocus === undefined ? {} : { returnFocus })}
      actions={<ReplyFigureMenu title={title} className="icon-button" menu={menu} />}
    >
      {children}
    </VisualSheet>
  );
}

type SourceState =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly text: string }
  | { readonly status: "failed" };

/** View source: the same sheet with the file as code, and a Copy button. */
export function VisualSourceDialog({
  title,
  read,
  onClose,
}: {
  readonly title: string;
  readonly read: (signal: AbortSignal) => Promise<string>;
  readonly onClose: () => void;
}) {
  const [state, setState] = useState<SourceState>({ status: "loading" });
  const [copied, setCopied] = useState(false);
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    const controller = new AbortController();
    readRef.current(controller.signal).then(
      (text) => setState({ status: "loaded", text }),
      () => { if (!controller.signal.aborted) setState({ status: "failed" }); },
    );
    return () => controller.abort();
  }, []);
  return (
    <VisualSheet
      title={`Source of ${title}`}
      label={`Source of ${title}`}
      onClose={onClose}
      actions={(
        <button
          type="button"
          className="icon-button"
          aria-label={copied ? "Source copied" : "Copy source"}
          disabled={state.status !== "loaded"}
          onClick={() => {
            if (state.status !== "loaded") return;
            void copyTextWithFallback(state.text).then(() => setCopied(true), () => undefined);
          }}
        >
          <Icon name={copied ? "check" : "copy"} size={17} />
        </button>
      )}
    >
      {state.status === "loading" && <p className="visual-dialog-status" role="status">Loading the source…</p>}
      {state.status === "failed" && <p className="visual-dialog-status" role="alert">Couldn’t load the source.</p>}
      {state.status === "loaded" && (
        <div className="markdown visual-source"><pre><code>{state.text}</code></pre></div>
      )}
    </VisualSheet>
  );
}

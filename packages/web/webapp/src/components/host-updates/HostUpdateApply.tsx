import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useRef } from "react";
import type { RefObject } from "react";

import type { ExpectedApplyTarget } from "../../host-update-validate";
import type { HostUpdateApplyRequest, HostUpdateService, HostUpdateStatus } from "../../types";
import { targetText } from "./HostUpdateProgressPanel";

export type ApplyConfirmation = {
  readonly service?: HostUpdateService;
  readonly retriesStoppedServices: boolean;
} & (
  | { readonly mode: "update" | "first-move"; readonly target: ExpectedApplyTarget }
  | { readonly mode: "resume"; readonly resume: NonNullable<HostUpdateStatus["apply"]["resumeTarget"]> }
);

function MoveConfirmText({ confirmation }: { readonly confirmation: ApplyConfirmation }) {
  if (confirmation.mode === "resume") {
    return <>The host continues the interrupted move with the same target (main · {confirmation.resume.commit.slice(0, 8)}). Services already moved are left alone;
      the rest restart on the managed clone, busy agents are interrupted, and the web console restarts last.
      This page may disconnect briefly while the console restarts; it reconnects and keeps showing progress.</>;
  }
  return <>Target: main · {confirmation.mode === "first-move" ? confirmation.target.commit.slice(0, 8) : ""}. The host first creates and builds the managed clone
    in its private update directory. This needs about 4 GB of free disk space and can take 10–30 minutes; nothing stops before it is built.
    Then every running agent of this install restarts on the clone, busy agents are interrupted, and the web console restarts last.
    Stopped services and services managed by another install are left alone; the npm installation is not changed.
    This page may disconnect briefly while the console restarts; it reconnects and keeps showing progress.</>;
}

export function HostUpdateConfirm({ confirmation, source, progressHeading, disabled, close, apply }: {
  readonly confirmation: ApplyConfirmation | undefined;
  readonly source: RefObject<HTMLButtonElement | null>;
  readonly progressHeading: RefObject<HTMLHeadingElement | null>;
  readonly disabled: boolean;
  readonly close: () => void;
  readonly apply: (input: HostUpdateApplyRequest) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);
  const service = confirmation?.service;
  const target = confirmation !== undefined && confirmation.mode !== "resume" ? confirmation.target : undefined;
  const move = confirmation?.mode === "first-move" || confirmation?.mode === "resume";
  const restartsConsole = service === undefined || service.kind === "web-console";
  return <AlertDialog.Root open={confirmation !== undefined} onOpenChange={(open) => { if (!open) close(); }}>
    <AlertDialog.Portal>
      <AlertDialog.Backdrop className="host-update-confirm-backdrop" />
      <AlertDialog.Popup className="settings-surface host-update-confirm" initialFocus={cancel} finalFocus={() => {
        const destination = confirmed.current ? progressHeading.current : source.current;
        confirmed.current = false;
        return destination;
      }}>
        <AlertDialog.Title>{confirmation?.mode === "first-move" ? "Move to the managed clone?"
          : confirmation?.mode === "resume" ? "Resume the interrupted move?"
            : service === undefined ? "Update all services?" : `Update ${service.displayName}?`}</AlertDialog.Title>
        {move && confirmation !== undefined ? <AlertDialog.Description><MoveConfirmText confirmation={confirmation} /></AlertDialog.Description> : <AlertDialog.Description>
          {target !== undefined && <>Target: {targetText(target)}. </>}
          {service === undefined ? "Owned running agents may restart, followed by the web console."
            : <>Only {service.displayName} may restart.</>}{" "}
          Services already on the target are left alone. {service?.kind !== "web-console" && "Busy agents being restarted will be interrupted. "}
          {confirmation?.retriesStoppedServices ? "Services left stopped by a previous update may restart. "
            : service?.kind !== "web-console" && "Stopped agents won’t be started. "}
          {restartsConsole && "This page may disconnect briefly while the console restarts. It reconnects on its own and keeps showing progress."}
        </AlertDialog.Description>}
        <div className="host-update-confirm-actions">
          <AlertDialog.Close ref={cancel} className="settings-button">Cancel</AlertDialog.Close>
          <button type="button" className="settings-button is-danger" disabled={disabled || confirmation === undefined} onClick={() => {
            if (confirmation === undefined) return;
            confirmed.current = true;
            close();
            if (confirmation.mode === "resume") {
              apply({ confirmed: true, selection: { all: true }, resume: confirmation.resume });
              return;
            }
            apply({ confirmed: true, expectedTarget: confirmation.target, selection: service === undefined || confirmation.mode === "first-move" ? { all: true } : {
              agents: service.kind === "agent" ? [service.id] : [], console: service.kind === "web-console",
            } });
          }}>{confirmation?.mode === "first-move" ? "Confirm move" : confirmation?.mode === "resume" ? "Confirm resume"
            : service === undefined ? "Confirm update all" : "Confirm update"}</button>
        </div>
      </AlertDialog.Popup>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}

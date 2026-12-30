import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { checkHostUpdateNow, loadHostUpdate, retryHostUpdate, useHostUpdate } from "../../host-update";
import type { HostUpdateDisplay } from "../../host-update";
import { expectedApplyTarget } from "../../host-update-validate";
import type { HostUpdateService } from "../../types";
import { Icon } from "../Icon";
import { HostUpdateConfirm } from "./HostUpdateApply";
import type { ApplyConfirmation } from "./HostUpdateApply";
import { HostUpdateOverview } from "./HostUpdateOverview";
import { HostUpdateProgressPanel } from "./HostUpdateProgressPanel";
import { needsUpdateRecovery, useHostUpdateApply } from "./useHostUpdateApply";
import "./host-updates.css";

/**
 * Console-wide update view: shows the host target and service status, and
 * controls Apply without reloading or replacing the rest of the console. Commit
 * subjects and release notes are untrusted plain text and render as text.
 */
// The console embeds this page; focused tests also render the standalone shell.
export function HostUpdatesScreen({ layout, onClose, embedded = false }: { readonly layout: "split" | "stacked"; readonly onClose: () => void; readonly embedded?: boolean }) {
  const host = useHostUpdate();
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    void loadHostUpdate({ force: true });
  }, []);
  useEffect(() => {
    if (embedded) return;
    titleRef.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]')) { event.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [embedded, onClose]);
  const update = host.view?.update;
  const apply = useHostUpdateApply(update?.state === "ready" || update === undefined);
  const [confirmation, setConfirmation] = useState<ApplyConfirmation>();
  const confirmSource = useRef<HTMLButtonElement>(null);
  const progressHeading = useRef<HTMLHeadingElement>(null);
  const serverChecking = host.view?.checking === true && !host.requesting;
  const [unconfirmed, setUnconfirmed] = useState(false);
  const checking = host.requesting || (host.view?.checking === true && !unconfirmed);
  // Returning to the tab refreshes the cached status.
  useEffect(() => {
    const onVisible = (): void => { if (document.visibilityState === "visible") void loadHostUpdate({ force: true }); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  // A scheduled check (or another tab's) is running: poll the cached status
  // until it settles; after the fast polls, retry slowly and say the status
  // is not confirmed. Polling pauses while the tab is hidden.
  useEffect(() => {
    if (!serverChecking) { setUnconfirmed(false); return; }
    let polls = 0;
    let active = true;
    let paused = false;
    let timer: number | undefined;
    const next = (): void => {
      if (!active) return;
      timer = window.setTimeout(() => {
        if (!active) return;
        if (document.visibilityState === "hidden") { paused = true; return; }
        polls += 1;
        if (polls >= MAX_CHECKING_POLLS) setUnconfirmed(true);
        void loadHostUpdate({ force: true }).finally(next);
      }, polls < MAX_CHECKING_POLLS ? CHECKING_POLL_MS : SLOW_POLL_MS);
    };
    const onVisible = (): void => {
      if (document.visibilityState !== "visible" || !paused || !active) return;
      paused = false;
      next();
    };
    document.addEventListener("visibilitychange", onVisible);
    next();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [serverChecking]);
  const target = update?.state === "ready" ? expectedApplyTarget(update.status) : undefined;
  const mode = update?.state === "ready" ? update.status.apply.mode ?? "update" : "update";
  const resume = update?.state === "ready" && mode === "resume" && update.status.apply.available ? update.status.apply.resumeTarget : undefined;
  // An interrupted move is resumed from here; any other interrupted update is recovered on the host first.
  const applyEnabled = (resume !== undefined || (target !== undefined && target.checkedAt !== apply.requiresCheck)) && !checking
    && apply.read === "ready" && !apply.submitting && apply.watch === undefined
    && apply.operation?.result !== "active" && apply.operation?.result !== "unknown"
    && (resume !== undefined || !needsUpdateRecovery(apply.operation));
  const retries = new Set(apply.operation?.retryServiceIds);
  const retriesStoppedServices = update?.state === "ready" && update.status.services.some((row) =>
    row.ownership === "owned" && row.loaded === false && retries.has(row.id));
  const openConfirm = (source: HTMLButtonElement, service?: HostUpdateService): void => {
    if (!applyEnabled) return;
    confirmSource.current = source;
    if (resume !== undefined) { setConfirmation({ mode: "resume", resume, retriesStoppedServices: false }); return; }
    if (target === undefined) return;
    // A first move is always every owned running service.
    if (mode === "first-move") { setConfirmation({ mode: "first-move", target, retriesStoppedServices: false }); return; }
    setConfirmation({ mode: "update", target, retriesStoppedServices: service === undefined ? retriesStoppedServices : service.loaded === false && retries.has(service.id),
      ...(service === undefined ? {} : { service }) });
  };
  const content = <>
        <div className="sr-only" role="status" aria-atomic="true">{checking ? "Checking for updates." : host.checkFeedback?.message ?? ""}</div>
        {update === undefined
          ? host.unavailable
            ? <p className="host-update-note is-warning" data-state="unavailable">
              Update status is unavailable right now.{" "}
              <button type="button" className="settings-button host-update-refresh" onClick={() => { void retryHostUpdate(); }}>Retry</button>
            </p>
            : <p className="host-update-note">{host.loadError ? "The update status could not be loaded." : "Loading update status…"}</p>
          : update.state === "ready"
            ? <>
              {serverChecking && unconfirmed && <p className="host-update-note is-warning" data-state="unconfirmed">
                Status not confirmed: the host has not reported the end of its check yet.{" "}
                <button type="button" className="settings-button host-update-refresh" onClick={() => { void loadHostUpdate({ force: true }); }}>Refresh status</button>
              </p>}
              <HostUpdateOverview status={update.status} checking={checking} feedback={host.checkFeedback}
                applyEnabled={applyEnabled} canConfirm={target !== undefined || resume !== undefined} retries={retries} retriesStoppedServices={retriesStoppedServices} onConfirm={openConfirm}
                onCheck={() => { void checkHostUpdateNow(); }} lastOperation={apply.operation} busy={apply.operation?.result === "active" || apply.watch !== undefined}
                progress={<HostUpdateProgressPanel apply={apply} headingRef={progressHeading} status={update.status} />} />
            </>
            : <p className="host-update-note" data-state={update.state}>{unavailableText(update)}</p>}
        {host.loadError && update !== undefined && <p className="host-update-note is-warning">The latest status could not be loaded; showing the previous one.</p>}
        {update?.state !== "ready" && <HostUpdateProgressPanel apply={apply} headingRef={progressHeading} />}
        <HostUpdateConfirm confirmation={confirmation} source={confirmSource} progressHeading={progressHeading}
          disabled={!applyEnabled || (confirmation?.mode === "resume"
            ? confirmation.resume.revision !== resume?.revision
            : confirmation?.target.checkedAt !== target?.checkedAt || confirmation?.target.commit !== target?.commit)}
          close={() => setConfirmation(undefined)} apply={(input) => { void apply.apply(input); }} />
        <p className="host-update-note">On the host, use the enrolled install to run <code>mono-agent update status</code> for details{update?.state === "ready" && update.status.inventory === "systemd"
          ? "." : <> or <code>mono-agent update</code> to apply.</>}</p>
  </>;
  if (embedded) return <div className="host-update-pane">{content}</div>;
  return <div className="settings-screen host-updates" data-modal-surface="settings" data-section="updates">
    <header className="settings-header">
      {layout === "stacked" && <button type="button" className="project-back settings-back" aria-label="Back from updates" onClick={onClose}><Icon name="chevron-left" size={18} /></button>}
      <div className="settings-identity"><div className="settings-title-block"><span className="eyebrow">Console</span><h1 className="settings-agent-name" ref={titleRef} tabIndex={-1}>Updates</h1></div></div>
      {layout === "split" && <span className="settings-header-actions"><button type="button" className="icon-button" aria-label="Close updates" onClick={onClose}><Icon name="close" size={16} /></button></span>}
    </header>
    <main className="settings-content">
      <div className="settings-pane host-update-pane">
        {content}
      </div>
    </main>
  </div>;
}

const CHECKING_POLL_MS = 3_000;
/** After about two minutes of fast polls, retry slowly and say the status is not confirmed. */
const MAX_CHECKING_POLLS = 40;
const SLOW_POLL_MS = 30_000;

function unavailableText(update: Exclude<HostUpdateDisplay, { readonly state: "ready" }>): ReactNode {
  const status = <code>mono-agent update status</code>;
  const restart = <code>mono-agent web restart</code>;
  if (update.state === "server_unsupported") {
    return <>Updates are not supported by this console server. Update and restart the console on the host, or run {status} there.</>;
  }
  if (update.state === "unsupported") {
    switch (update.reason as string) {
      case "controller_unrecorded":
        return <>This console has not recorded which install controls it yet. Run {restart} on the host once, then reopen this view.</>;
      case "controller_unverified":
        return <>This console could not verify which install controls it. Run {restart} on the host once, then reopen this view.</>;
      case "not_managed":
        return <>Updates are reported by a console running as a managed background service (launchd on macOS, a systemd user service on Linux). Run {status} on the host instead.</>;
      default:
        break;
    }
  }
  return <>Update status is not available in this console version. Run {status} on the host instead.</>;
}

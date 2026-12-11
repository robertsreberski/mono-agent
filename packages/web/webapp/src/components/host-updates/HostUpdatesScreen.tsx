import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { checkHostUpdateNow, loadHostUpdate, retryHostUpdate, useHostUpdate } from "../../host-update";
import type { HostUpdateDisplay } from "../../host-update";
import { expectedApplyTarget, isReadinessBlocker, readinessBlockers, updateOfferState } from "../../host-update-validate";
import type { DisplayApplyReason, DisplayUpdateStatus } from "../../host-update-validate";
import type { HostUpdateService } from "../../types";
import { Icon } from "../Icon";
import { HostUpdateConfirm, HostUpdateProgress } from "./HostUpdateApply";
import type { ApplyConfirmation } from "./HostUpdateApply";
import { moveNeedsRepair, needsUpdateRecovery, useHostUpdateApply } from "./useHostUpdateApply";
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
              <ReadyView status={update.status} checking={checking} feedback={host.checkFeedback}
                applyEnabled={applyEnabled} canConfirm={target !== undefined || resume !== undefined} retries={retries} retriesStoppedServices={retriesStoppedServices} onConfirm={openConfirm}
                progress={<HostUpdateProgress apply={apply} headingRef={progressHeading} status={update.status} />} />
            </>
            : <p className="host-update-note" data-state={update.state}>{unavailableText(update)}</p>}
        {host.loadError && update !== undefined && <p className="host-update-note is-warning">The latest status could not be loaded; showing the previous one.</p>}
        {update?.state !== "ready" && <HostUpdateProgress apply={apply} headingRef={progressHeading} />}
        <HostUpdateConfirm confirmation={confirmation} source={confirmSource} progressHeading={progressHeading}
          disabled={!applyEnabled || (confirmation?.mode === "resume"
            ? confirmation.resume.revision !== resume?.revision
            : confirmation?.target.checkedAt !== target?.checkedAt || confirmation?.target.commit !== target?.commit)}
          close={() => setConfirmation(undefined)} apply={(input) => { void apply.apply(input); }} />
        <p className="host-update-note">On the host, use the enrolled install to run <code>mono-agent update status</code> for details or <code>mono-agent update</code> to apply.</p>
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
        return <>Updates are reported by the managed console on macOS. Run {status} on the host instead.</>;
      default:
        break;
    }
  }
  return <>Update status is not available in this console version. Run {status} on the host instead.</>;
}

function ReadyView({ status, checking, feedback, canConfirm, applyEnabled, retries, retriesStoppedServices, onConfirm, progress }: {
  readonly status: DisplayUpdateStatus; readonly checking: boolean;
  readonly feedback: { readonly tone: "ok" | "warning"; readonly message: string } | null;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service?: HostUpdateService) => void;
  readonly progress: ReactNode;
  readonly retries: ReadonlySet<string>;
  readonly retriesStoppedServices: boolean;
}) {
  const headline = headlineFor(status, checking);
  const mode = status.apply.mode ?? "update";
  const everythingCurrent = mode === "update" && status.rollout.targetBuilt === true && status.rollout.restart.state === "on_target" && !retriesStoppedServices;
  const policyUsable = status.enrollment !== "mismatch" && status.enrollment !== "invalid";
  const npmStable = policyUsable && status.install.sourceKind === "npm-install" && status.channel === "stable";
  return <>
    <section className={`host-update-summary is-${headline.tone}`} aria-labelledby="host-update-headline">
      <div className="host-update-summary-copy">
        <h2 id="host-update-headline" className="host-update-headline">{headline.title}</h2>
        {headline.detail !== undefined && <p className="host-update-detail">{headline.detail}</p>}
        {canConfirm && everythingCurrent && !checking && <p className="host-update-detail">Everything is up to date.</p>}
        {canConfirm && retriesStoppedServices && !checking && <p className="host-update-detail">An earlier update left a service stopped. Update again to retry its restart.</p>}
        {status.staleReason === "check_failed" && status.error !== null && <p className="host-update-detail is-warning">
          Last check failed {formatTime(status.error.at)}: {status.error.message} Showing the last known result.
        </p>}
      </div>
      <div className="host-update-actions">
        {canConfirm && !everythingCurrent && <button type="button" className="settings-button host-update-primary" disabled={!applyEnabled}
          onClick={(event) => onConfirm(event.currentTarget)}>{mode === "first-move" ? "Move to managed clone" : mode === "resume" ? "Resume move" : "Update all"}</button>}
        <button type="button" className="settings-button host-update-check" disabled={checking} aria-busy={checking || undefined}
          onClick={() => { void checkHostUpdateNow(); }}>
          <Icon name="refresh" size={14} /><span>{checking ? "Checking…" : "Check now"}</span>
        </button>
      </div>
    </section>
    {progress}
    {!canConfirm && (policyUsable || mode === "resume") && <ApplyReasons status={status} />}
    {npmStable && <p className="host-update-note">Stable updates of an npm installation come from npm: run <code>npm install -g @mono-agent/app@latest</code> on the host.
      To move this host to the managed clone on nightly, run <code>mono-agent update status --channel nightly</code> with the enrolled install on the host.</p>}
    {mode === "first-move" && canConfirm && <p className="host-update-note">Nightly runs from a managed clone of the trusted source. Moving creates and builds it before anything stops
      (about 4 GB, 10–30 minutes), then restarts every running agent on it, busy ones included, and the console last.</p>}
    {(mode === "first-move" || mode === "update") && status.apply.unverified !== undefined && <Unverified items={status.apply.unverified} move={mode === "first-move"} />}
    {feedback !== null && !checking && <p className={`host-update-note${feedback.tone === "warning" ? " is-warning" : ""}`}>{feedback.message}</p>}
    <dl className="host-update-facts">
      <Fact label="Channel" value={status.channel === "unknown" ? "Unknown channel" : `${status.channel}${status.channelSource === "default" ? " (default)" : ""}`} />
      <Fact label="Source" value={sourceLabel(status)} />
      <Fact label="Installed build" value={installLabel(status)} />
      <Fact label="Target" value={targetLabel(status)} />
      {status.apply.buildTool !== undefined && <Fact label="Build tool" value={buildToolLabel(status.apply.buildTool)} />}
      <Fact label="Last checked" value={status.lastCheckedAt === null ? "Never" : formatTime(status.lastCheckedAt)} />
      <Fact label="Background checks" value={status.autoCheck ? "On (about every 6 hours)" : "Off"} />
    </dl>
    <Services services={status.services} inventory={status.inventory} retries={retries} canConfirm={canConfirm && mode === "update"} applyEnabled={applyEnabled} onConfirm={onConfirm} />
    <Changes status={status} />
  </>;
}

/**
 * Why Apply is unavailable: every reason the host reports, each with the
 * services it names and the next step. An older host's single reason (no
 * remedy or services) keeps its plain note. All host text renders as text.
 */
function ApplyReasons({ status }: { readonly status: DisplayUpdateStatus }) {
  const reasons = status.apply.reasons;
  if (reasons.length === 0) return null;
  if (reasons.length === 1 && !isReadinessBlocker(reasons[0]!)) return <p className="host-update-note">{reasons[0]!.message}</p>;
  const move = status.apply.mode === "first-move";
  return <section className="host-update-section host-update-blockers" aria-labelledby="host-update-blockers-title">
    <h2 id="host-update-blockers-title" className="settings-section-title">{move ? "Before the move can start" : "Before updating"}</h2>
    <ul className="host-update-blocker-list">
      {reasons.map((reason) => <li key={reason.code} className="host-update-blocker" data-code={reason.code}>
        <b className="host-update-blocker-title">{reason.message}</b>
        <BlockerServices reason={reason} />
        {reason.remedy !== undefined && <p className="host-update-detail host-update-blocker-remedy">Next: {reason.remedy}</p>}
      </li>)}
    </ul>
    {status.apply.readinessCheckedAt !== undefined && <p className="host-update-detail host-update-readiness-time">
      Found by the host's checks {formatTime(status.apply.readinessCheckedAt)}. Check now after resolving them.
    </p>}
  </section>;
}

/** At most this many named services per blocker; the rest are counted, never dropped silently. */
const SHOWN_BLOCKER_SERVICES = 12;

function BlockerServices({ reason }: { readonly reason: DisplayApplyReason }) {
  const services = reason.services ?? [];
  const shown = services.slice(0, SHOWN_BLOCKER_SERVICES);
  const more = services.length - shown.length + (reason.unlistedServices ?? 0);
  if (shown.length === 0 && more === 0) return null;
  return <ul className="host-update-blocker-services" aria-label="Affected services">
    {shown.map((service) => <li key={service.id}><span className="host-update-blocker-service">{service.displayName}</span>
      {service.reason.length > 0 && <span className="settings-row-note"> — {service.reason}</span>}</li>)}
    {more > 0 && <li className="host-update-blocker-more">
      {shown.length > 0 ? `and ${String(more)} more` : `${String(more)} service${more === 1 ? "" : "s"} not listed here`}; mono-agent update status on the host lists every one.
    </li>}
  </ul>;
}

/** What only Apply itself can verify: a first move's candidate list, or in place a host pnpm known only by running it. */
function Unverified({ items, move }: { readonly items: readonly string[]; readonly move: boolean }) {
  return <section className="host-update-section host-update-unverified" aria-labelledby="host-update-unverified-title">
    <h2 id="host-update-unverified-title" className="settings-section-title">{move ? "Checked only when the move runs" : "Checked only when the update runs"}</h2>
    <ul className="host-update-blocker-list">{items.map((item) => <li key={item} className="host-update-detail">{item}</li>)}</ul>
    {move && <p className="host-update-detail">If preparing the clone fails, nothing is moved and the move can be retried.</p>}
  </section>;
}

function buildToolLabel(tool: NonNullable<DisplayUpdateStatus["apply"]["buildTool"]>): string {
  switch (tool.source) {
    case "host": return `pnpm ${tool.version} (installed on the host)`;
    case "private": return `pnpm ${tool.version} (the updater's verified copy)`;
    case "install": return `pnpm ${tool.version} (installed privately before the build)`;
  }
}

function Fact({ label, value }: { readonly label: string; readonly value: string }) {
  return <div className="host-update-fact"><dt>{label}</dt><dd className="settings-fact-value">{value}</dd></div>;
}

function Changes({ status }: { readonly status: DisplayUpdateStatus }) {
  const changes = status.changes;
  if (changes === null || changes.kind === "none") return null;
  return <section className="host-update-section" aria-labelledby="host-update-changes-title">
    <h2 id="host-update-changes-title" className="settings-section-title">What changed</h2>
    {changes.kind === "commits" && <>
      <p className="host-update-detail">{changes.total} commit{changes.total === 1 ? "" : "s"} on main ({changes.from.slice(0, 8)}..{changes.to.slice(0, 8)})</p>
      <ul className="host-update-commits">
        {changes.commits.map((commit) => <li key={commit.commit}><code>{commit.commit.slice(0, 8)}</code><span>{commit.subject}</span></li>)}
      </ul>
      {changes.truncated && <p className="host-update-detail">{changes.total - changes.commits.length} more not shown.</p>}
    </>}
    {changes.kind === "release-notes" && <>
      <p className="host-update-detail">Release notes for {changes.version} ({changes.source === "changelog-at-tag" ? "CHANGELOG.md at the release tag" : changes.source === "github-release" ? "GitHub release" : "source unknown"})</p>
      <div className="host-update-notes">{changes.text}</div>
      {changes.truncated && <p className="host-update-detail">Notes truncated.</p>}
    </>}
    {changes.kind === "unavailable" && <p className="host-update-detail">{changes.reason}</p>}
  </section>;
}

const GROUPS = [
  ["owned", "This install"],
  ["managed-elsewhere", "Managed elsewhere"],
  ["unknown", "Unknown"],
] as const;

function Services({ services, inventory, retries, canConfirm, applyEnabled, onConfirm }: {
  readonly services: readonly HostUpdateService[];
  readonly inventory: DisplayUpdateStatus["inventory"];
  readonly retries: ReadonlySet<string>;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service: HostUpdateService) => void;
}) {
  return <section className="host-update-section" aria-labelledby="host-update-services-title">
    <h2 id="host-update-services-title" className="settings-section-title">Services</h2>
    {inventory === "unsupported" ? <p className="host-update-detail">The service roster is available on macOS launchd only.</p>
      : services.length === 0 ? <p className="host-update-detail">No managed services are installed.</p>
        : GROUPS.map(([ownership, title]) => {
          const members = services.filter((service) => service.ownership === ownership);
          if (members.length === 0) return null;
          return <div className="host-update-group" key={ownership}>
            <h3 className="host-update-group-title">{title}</h3>
            <ul className="host-update-services">
              {members.map((service) => {
                const retry = service.ownership === "owned" && service.loaded === false && retries.has(service.id);
                return <li key={service.id} className="settings-row host-update-service">
                  <div className="settings-row-copy">
                    <div className="host-update-service-head">
                      <b className="settings-row-title">{service.displayName}</b>
                      <span className="host-update-service-state">{service.loaded === null ? "state unknown" : service.loaded ? "running" : "not running"}</span>
                      {retry ? <span className="host-update-badge">Retry restart</span> : service.needsRestart && <span className="host-update-badge">Needs restart</span>}
                    </div>
                    <span className="host-update-service-build">{runningLabel(service)}</span>
                    <span className="settings-row-note host-update-service-reason">{service.ownershipReason}</span>
                  </div>
                  {canConfirm && service.ownership === "owned" && service.loaded !== null
                    && (retry || !(service.runningBuild.state === "known" && service.runningBuild.matchesTarget === true)) && <button type="button"
                    className="settings-button host-update-single" disabled={!applyEnabled} aria-label={`Update ${service.displayName}`}
                    onClick={(event) => onConfirm(event.currentTarget, service)}>Update</button>}
                </li>;
              })}
            </ul>
          </div>;
        })}
  </section>;
}

function headlineFor(status: DisplayUpdateStatus, checking: boolean): { readonly title: string; readonly detail?: string; readonly tone: "available" | "ok" | "neutral" | "warning" } {
  if (checking) return { title: "Checking for updates…", tone: "neutral" };
  if (status.enrollment === "invalid") return { title: "Update policy is invalid", detail: "Repair or remove the update policy on the host before retrying.", tone: "warning" };
  if (status.apply.mode === "resume") {
    return moveNeedsRepair(status)
      ? { title: "Move needs repair", detail: "The move to the managed clone stopped, and a service it had stopped needs repair on the host. Repair it there, then resume the move.", tone: "warning" }
      : { title: "Move not finished", detail: "The move to the managed clone stopped after it began moving services. Resume it to finish.", tone: "warning" };
  }
  if (status.enrollment === "mismatch") {
    const legacy = status.apply.reasons.find((reason) => reason.code === "policy_legacy_binding");
    return legacy === undefined
      ? { title: "Policy enrolls another install", detail: "Use the enrolled install on the host.", tone: "warning" }
      : { title: "Update policy needs a binding refresh", detail: legacy.message, tone: "warning" };
  }
  // The header indicator's and the Settings badge's classification. A leftover at the managed
  // clone's location, or any readiness blocker, blocks the move; the list below says what to do.
  const offer = updateOfferState(status);
  const blockers = readinessBlockers(status);
  if (offer === "move-blocked") {
    return { title: "Move blocked", ...(status.availability?.state === "unknown" ? { detail: status.availability.message } : {}), tone: "warning" };
  }
  // Never "available": the move is a candidate that is verified only once it runs.
  if (offer === "move-candidate" && status.availability?.state === "unknown") {
    return { title: "Nightly move candidate", detail: status.availability.message, tone: "available" };
  }
  if (offer === "update-blocked") {
    return { title: "Update blocked", detail: `An update is available, but ${blockers.length === 1 ? "one thing on the host blocks it" : `${String(blockers.length)} things on the host block it`}. Resolve ${blockers.length === 1 ? "it" : "them"}, then check again.`, tone: "warning" };
  }
  const availability = status.availability;
  if (availability === null) {
    if (status.staleReason === "install_changed" || status.staleReason === "inputs_changed") {
      return { title: "Check needed", detail: "A check is needed for the current install and update settings.", tone: "neutral" };
    }
    return status.lastCheckedAt === null && status.staleReason !== "check_failed"
      ? { title: "Not checked yet", detail: status.autoCheck ? "The console checks shortly after it starts, or check now." : "Check now to see what this install's channel offers.", tone: "neutral" }
      : { title: "No current result", tone: "warning" };
  }
  if (availability.state === "available") {
    const changes = status.changes;
    return {
      title: "Update available",
      detail: changes?.kind === "commits" ? `${changes.total} new commit${changes.total === 1 ? "" : "s"} on main.`
        : status.target?.version !== undefined ? `Version ${status.target.version} is available.` : undefined,
      tone: "available",
    };
  }
  if (availability.state === "up-to-date") {
    const restart = status.rollout.restart;
    if (restart.state === "restart_pending") {
      return { title: "Built — restart pending", detail: `${restart.needsRestart} service${restart.needsRestart === 1 ? " still runs" : "s still run"} a different build.`, tone: "available" };
    }
    return { title: "Up to date", detail: restart.state === "unknown" ? "Some running builds could not be compared." : undefined, tone: "ok" };
  }
  return { title: availability.state === "unknown" ? "Cannot compare" : "No update offered", detail: availability.message, tone: "neutral" };
}

function sourceLabel(status: DisplayUpdateStatus): string {
  switch (status.install.sourceKind) {
    case "existing-checkout": return "Source checkout";
    case "updater-managed-clone": return "Managed clone";
    case "npm-install": return "npm package";
    default: return "Unsupported install";
  }
}

function installLabel(status: DisplayUpdateStatus): string {
  const build = status.install.build;
  const version = status.install.packageVersion ?? "unknown version";
  if (build.state === "attested") return `${version} · ${build.commit.slice(0, 8)}${build.sourceState === "dirty" ? " · modified" : build.sourceState === "unknown" ? " · source state unknown" : ""}`;
  if (build.state === "unattested") return `${version} · ${build.reason === "building" ? "build in progress" : "unattested build"}`;
  return version;
}

function targetLabel(status: DisplayUpdateStatus): string {
  const target = status.target;
  if (target === null) {
    return status.staleReason === "inputs_changed" || status.staleReason === "install_changed" || status.staleReason === "policy_unusable"
      ? "Check needed for the current settings" : "Not known yet";
  }
  const name = target.channel === "nightly" ? "main" : target.ref;
  return `${name}${target.commit === undefined ? "" : ` · ${target.commit.slice(0, 8)}`}${status.availability === null ? " (last known)" : ""}`;
}

function runningLabel(service: HostUpdateService): string {
  const build = service.runningBuild;
  if (build.state === "unknown") {
    return build.reason === "not_running" ? "Not running" : "Running build unknown";
  }
  const identity = [build.version, build.commit?.slice(0, 8), build.sourceState === "dirty" ? "modified" : undefined].filter(Boolean).join(" · ");
  const compared = build.matchesTarget === true ? "on target" : build.matchesInstall === true ? "matches install"
    : build.matchesInstall === false ? "differs from install" : "not comparable";
  return `Running ${identity} (${compared})`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : iso;
}

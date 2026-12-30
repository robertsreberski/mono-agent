import type { ReactNode } from "react";

import { isHostTimestamp, isReadinessBlocker, readinessBlockers, updateOfferState } from "../../host-update-validate";
import type { DisplayApplyReason, DisplayUpdateOperation, DisplayUpdateStatus } from "../../host-update-validate";
import type { HostUpdateService } from "../../types";
import { Icon } from "../Icon";
import { ageOf } from "./HostUpdateProgressPanel";
import { agentStats, behindSummary, entryHeadline, operationDuration, plural } from "./host-update-progress";
import { moveNeedsRepair } from "./useHostUpdateApply";

/**
 * The Updates overview, top to bottom: what the install runs and what it
 * could run (with how far behind it is and the primary actions), at-a-glance
 * statistics for agents (the console is never counted as one), what the
 * target brings, every agent with its running build, the web console on its
 * own, and the install's details. Host text is untrusted and renders as text.
 */
export interface OverviewProps {
  readonly status: DisplayUpdateStatus;
  readonly checking: boolean;
  readonly feedback: { readonly tone: "ok" | "warning"; readonly message: string } | null;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service?: HostUpdateService) => void;
  readonly onCheck: () => void;
  /** The progress panel, placed right under the summary. */
  readonly progress: ReactNode;
  readonly retries: ReadonlySet<string>;
  readonly retriesStoppedServices: boolean;
  /** The latest operation on this install, for the "last update" figure. */
  readonly lastOperation: DisplayUpdateOperation | null;
  /** An update is running: the overview steps back. */
  readonly busy?: boolean;
}

export function HostUpdateOverview({ status, checking, feedback, canConfirm, applyEnabled, retries, retriesStoppedServices, onConfirm, onCheck, progress, lastOperation, busy = false }: OverviewProps) {
  const headline = headlineFor(status, checking);
  const mode = status.apply.mode ?? "update";
  const everythingCurrent = mode === "update" && status.rollout.targetBuilt === true && status.rollout.restart.state === "on_target" && !retriesStoppedServices;
  const policyUsable = status.enrollment !== "mismatch" && status.enrollment !== "invalid";
  const npmStable = policyUsable && status.install.sourceKind === "npm-install" && status.channel === "stable";
  const agents = status.services.filter((service) => service.kind === "agent");
  const consoles = status.services.filter((service) => service.kind === "web-console");
  return <>
    <section className={`host-update-summary is-${headline.tone}`} aria-labelledby="host-update-headline" data-busy={busy || undefined}>
      <div className="host-update-summary-main">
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
            onClick={onCheck}>
            <Icon name="refresh" size={14} /><span>{checking ? "Checking…" : "Check now"}</span>
          </button>
        </div>
      </div>
      <BuildTransition status={status} />
    </section>
    {progress}
    {!canConfirm && (policyUsable || mode === "resume") && <ApplyReasons status={status} />}
    {npmStable && <p className="host-update-note">Stable updates of an npm installation come from npm: run <code>npm install -g @mono-agent/app@latest</code> on the host.
      {status.inventory !== "systemd" && <> To move this host to the managed clone on nightly, run <code>mono-agent update status --channel nightly</code> with the enrolled install on the host.</>}</p>}
    {mode === "first-move" && canConfirm && <p className="host-update-note">Nightly runs from a managed clone of the trusted source. Moving creates and builds it before anything stops
      (about 4 GB, 10–30 minutes), then restarts every running agent on it, busy ones included, and the console last.</p>}
    {(mode === "first-move" || mode === "update") && status.apply.unverified !== undefined && <Unverified items={status.apply.unverified} move={mode === "first-move"} />}
    {feedback !== null && !checking && <p className={`host-update-note${feedback.tone === "warning" ? " is-warning" : ""}`}>{feedback.message}</p>}
    <Stats status={status} lastOperation={lastOperation} />
    <WhatsNew status={status} />
    <Agents services={agents} inventory={status.inventory} retries={retries} canConfirm={canConfirm && mode === "update"} applyEnabled={applyEnabled} onConfirm={onConfirm} />
    {status.inventory !== "unsupported" && consoles.length > 0 && <ConsoleCard services={consoles} retries={retries} canConfirm={canConfirm && mode === "update"}
      applyEnabled={applyEnabled} onConfirm={onConfirm} />}
    <InstallDetails status={status} />
  </>;
}

/** Installed → target, and how far behind the install is. */
function BuildTransition({ status }: { readonly status: DisplayUpdateStatus }) {
  const target = status.target;
  const offered = status.availability?.state === "available";
  const behind = behindSummary(status);
  const parts = [
    behind.commits === undefined ? undefined : plural(behind.commits, "commit"),
    behind.releases === undefined || behind.releases === 0 ? undefined : plural(behind.releases, "release"),
  ].filter((part): part is string => part !== undefined);
  return <div className="host-update-transition">
    <dl className="host-update-builds">
      <div className="host-update-build" data-role="installed">
        <dt>Installed</dt>
        <dd><span className="host-update-build-version">{installVersion(status)}</span>
          {installCommit(status) !== undefined && <code className="host-update-build-commit">{installCommit(status)}</code>}</dd>
      </div>
      {target !== null && <>
        <div className="host-update-build" data-role="target" data-offered={offered || undefined}>
          <dt>{status.availability === null ? "Target (last known)" : "Target"}</dt>
          <dd><span className="host-update-build-version">{target.channel === "stable" && target.version !== undefined ? target.version : target.channel === "nightly" ? "main" : target.ref}</span>
            {target.commit !== undefined && <code className="host-update-build-commit">{target.commit.slice(0, 8)}</code>}</dd>
        </div>
      </>}
    </dl>
    {offered && parts.length > 0 && <p className="host-update-behind"><span className="sr-only">This install is </span>{parts.join(" · ")} behind</p>}
  </div>;
}

function installVersion(status: DisplayUpdateStatus): string {
  const build = status.install.build;
  const version = status.install.packageVersion ?? "Unknown version";
  if (build.state === "unattested") return `${version}${build.reason === "building" ? " · building" : " · unattested"}`;
  return version;
}

function installCommit(status: DisplayUpdateStatus): string | undefined {
  const build = status.install.build;
  if (build.state !== "attested") return undefined;
  return `${build.commit.slice(0, 8)}${build.sourceState === "dirty" ? " · modified" : ""}`;
}

/** At a glance: agents on the target, those that still need a restart, the last check and the last update. Agents only. */
function Stats({ status, lastOperation }: { readonly status: DisplayUpdateStatus; readonly lastOperation: DisplayUpdateOperation | null }) {
  if (status.inventory === "unsupported") return null;
  const stats = agentStats(status.services);
  const comparable = status.target !== null && status.availability !== null;
  const finished = lastOperation !== null && lastOperation.result !== "active" && lastOperation.result !== "unknown";
  const took = finished ? operationDuration(lastOperation) : undefined;
  const lastText = lastOperation === null ? "None yet" : lastOperation.result === "active" ? "Running now"
    : lastOperation.result === "succeeded" ? "Succeeded" : lastOperation.result === "failed" ? "Failed"
      : lastOperation.result === "interrupted" ? "Interrupted" : "Unknown";
  return <section className="host-update-stats" aria-label="Update statistics">
    <Stat label="Agents on target" value={comparable ? `${String(stats.onTarget)} / ${String(stats.running)}` : `— / ${String(stats.running)}`}
      note={stats.running === 0 ? "No agent is running" : comparable ? `${plural(stats.running, "running agent")}${stats.notRunning > 0 ? ` · ${String(stats.notRunning)} stopped` : ""}` : "Check to compare"}
      meter={comparable && stats.running > 0 ? stats.onTarget / stats.running : undefined} />
    <Stat label="Need restart" value={comparable ? String(stats.needsRestart) : "—"} tone={comparable && stats.needsRestart > 0 ? "attention" : undefined}
      note={stats.unknown > 0 ? `${String(stats.unknown)} with an unknown build` : comparable ? stats.needsRestart === 0 ? "All on the target" : "Run a different build" : "Not compared yet"} />
    <Stat label="Last checked" value={status.lastCheckedAt === null ? "Never" : ageOf(status.lastCheckedAt) ?? "Unknown time"}
      note={status.autoCheck ? "Checks about every 6 hours" : "Background checks off"} />
    <Stat label="Last update" value={lastText} tone={lastOperation?.result === "failed" || lastOperation?.result === "interrupted" ? "attention" : undefined}
      note={lastOperation === null ? "From this console" : [took === undefined ? undefined : `took ${took}`,
        finished ? ageOf(lastOperation.updatedAt) : undefined].filter(Boolean).join(" · ") || "In progress"} />
  </section>;
}

function Stat({ label, value, note, tone, meter }: { readonly label: string; readonly value: string; readonly note: string; readonly tone?: "attention"; readonly meter?: number }) {
  return <div className="host-update-stat" data-tone={tone}>
    <span className="host-update-stat-label">{label}</span>
    <span className="host-update-stat-value">{value}</span>
    {meter !== undefined && <span className="host-update-stat-meter" aria-hidden="true"><span style={{ width: `${String(Math.round(meter * 100))}%` }} /></span>}
    <span className="host-update-stat-note">{note}</span>
  </div>;
}

/** Light inline formatting for CHANGELOG text: `code` spans, emphasis markers dropped. Everything stays text. */
function InlineText({ text }: { readonly text: string }) {
  const parts = text.replace(/\*\*/gu, "").split(/(`[^`]+`)/u);
  return <>{parts.map((part, index) => part.startsWith("`") && part.endsWith("`") && part.length > 2
    ? <code key={index}>{part.slice(1, -1)}</code> : <span key={index}>{part}</span>)}</>;
}

/**
 * What the target brings: the host's CHANGELOG entries by release (each
 * entry's first sentence, the rest behind a disclosure). Without them: the
 * release notes, then the commit subjects, then why nothing can be shown.
 * The commit list stays available as its own disclosure.
 */
function WhatsNew({ status }: { readonly status: DisplayUpdateStatus }) {
  const changes = status.changes;
  const highlights = status.highlights;
  const releases = highlights?.releases ?? [];
  const entries = releases.reduce((sum, release) => sum + release.entries.length, 0);
  if ((changes === null || changes.kind === "none") && entries === 0) return null;
  const commits = changes?.kind === "commits" ? changes : undefined;
  return <section className="host-update-section host-update-whats-new" aria-labelledby="host-update-changes-title">
    <div className="host-update-section-head">
      <h2 id="host-update-changes-title" className="settings-section-title">What’s new</h2>
      {entries > 0 && <span className="host-update-section-meta">{plural(entries, "change")}{highlights?.truncated === true ? "+" : ""}</span>}
    </div>
    {entries > 0 && <div className="host-update-releases">
      {releases.map((release) => <div key={release.version} className="host-update-release">
        <h3 className="host-update-release-title"><span className="host-update-release-tag">{release.version === "unreleased" ? "Not yet released" : release.version}</span></h3>
        <ul className="host-update-highlights">
          {release.entries.map((entry, index) => {
            const { headline, rest } = entryHeadline(entry);
            return <li key={index} className="host-update-highlight">
              {rest.length === 0 ? <p><InlineText text={headline} /></p> : <details>
                <summary><InlineText text={headline} /></summary>
                <p><InlineText text={rest} /></p>
              </details>}
            </li>;
          })}
        </ul>
      </div>)}
      {highlights?.truncated === true && <p className="host-update-detail host-update-more">…and more. The release notes list every change.</p>}
    </div>}
    {entries === 0 && changes?.kind === "release-notes" && <>
      <p className="host-update-detail">Release notes for {changes.version} ({changes.source === "changelog-at-tag" ? "CHANGELOG.md at the release tag" : changes.source === "github-release" ? "GitHub release" : "source unknown"})</p>
      <div className="host-update-notes">{changes.text}</div>
      {changes.truncated && <p className="host-update-detail">Notes truncated.</p>}
    </>}
    {entries === 0 && changes?.kind === "unavailable" && <p className="host-update-detail">{changes.reason}</p>}
    {commits !== undefined && (entries === 0 ? <CommitList changes={commits} /> : <details className="host-update-commit-disclosure">
      <summary>{plural(commits.total, "commit")} on main</summary>
      <CommitList changes={commits} />
    </details>)}
  </section>;
}

function CommitList({ changes }: { readonly changes: Extract<NonNullable<DisplayUpdateStatus["changes"]>, { kind: "commits" }> }) {
  return <>
    <p className="host-update-detail">{plural(changes.total, "commit")} on main ({changes.from.slice(0, 8)}..{changes.to.slice(0, 8)})</p>
    <ul className="host-update-commits">
      {changes.commits.map((commit) => <li key={commit.commit}><code>{commit.commit.slice(0, 8)}</code><span>{commit.subject}</span></li>)}
    </ul>
    {changes.truncated && <p className="host-update-detail">{changes.total - changes.commits.length} more not shown.</p>}
  </>;
}

const OTHER_GROUPS = [
  ["managed-elsewhere", "Managed elsewhere"],
  ["unknown", "Unknown"],
] as const;

function Agents({ services, inventory, retries, canConfirm, applyEnabled, onConfirm }: {
  readonly services: readonly HostUpdateService[];
  readonly inventory: DisplayUpdateStatus["inventory"];
  readonly retries: ReadonlySet<string>;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service: HostUpdateService) => void;
}) {
  const owned = services.filter((service) => service.ownership === "owned");
  const stats = agentStats(services);
  return <section className="host-update-section host-update-agents" aria-labelledby="host-update-agents-title">
    <div className="host-update-section-head">
      <h2 id="host-update-agents-title" className="settings-section-title">Agents</h2>
      {inventory !== "unsupported" && owned.length > 0 && <span className="host-update-section-meta">{plural(stats.total, "agent")} on this install</span>}
    </div>
    {inventory === "unsupported" ? <p className="host-update-detail">The service roster is available for launchd (macOS) and systemd user services (Linux) only.</p>
      : services.length === 0 ? <p className="host-update-detail">No agents are installed.</p>
        : <>
          {owned.length > 0 && <ul className="host-update-services">
            {owned.map((service) => <ServiceRow key={service.id} service={service} retries={retries} canConfirm={canConfirm} applyEnabled={applyEnabled} onConfirm={onConfirm} />)}
          </ul>}
          {OTHER_GROUPS.map(([ownership, title]) => {
            const members = services.filter((service) => service.ownership === ownership);
            if (members.length === 0) return null;
            return <div className="host-update-group" key={ownership}>
              <h3 className="host-update-group-title">{title}</h3>
              <ul className="host-update-services">
                {members.map((service) => <ServiceRow key={service.id} service={service} retries={retries} canConfirm={false} applyEnabled={false} onConfirm={onConfirm} />)}
              </ul>
            </div>;
          })}
        </>}
  </section>;
}

/** The web console on its own: it serves this page and restarts last. */
function ConsoleCard({ services, retries, canConfirm, applyEnabled, onConfirm }: {
  readonly services: readonly HostUpdateService[];
  readonly retries: ReadonlySet<string>;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service: HostUpdateService) => void;
}) {
  return <section className="host-update-section host-update-console" aria-labelledby="host-update-console-title">
    <div className="host-update-section-head">
      <h2 id="host-update-console-title" className="settings-section-title">Web console</h2>
      <span className="host-update-section-meta">Restarts last</span>
    </div>
    <ul className="host-update-services">
      {services.map((service) => <ServiceRow key={service.id} service={service} retries={retries}
        canConfirm={canConfirm && service.ownership === "owned"} applyEnabled={applyEnabled} onConfirm={onConfirm} console />)}
    </ul>
  </section>;
}

function ServiceRow({ service, retries, canConfirm, applyEnabled, onConfirm, console = false }: {
  readonly service: HostUpdateService;
  readonly retries: ReadonlySet<string>;
  readonly canConfirm: boolean;
  readonly applyEnabled: boolean;
  readonly onConfirm: (source: HTMLButtonElement, service: HostUpdateService) => void;
  readonly console?: boolean;
}) {
  const retry = service.ownership === "owned" && service.loaded === false && retries.has(service.id);
  const pill = buildPill(service, retry);
  const build = service.runningBuild;
  return <li className="settings-row host-update-service" data-kind={service.kind}>
    <div className="settings-row-copy">
      <div className="host-update-service-head">
        <b className="settings-row-title">{service.displayName}</b>
        <span className="host-update-pill" data-tone={pill.tone}>{pill.text}</span>
      </div>
      {!(build.state === "unknown" && build.reason === "not_running" && service.loaded === false) && <span className="host-update-service-build">
        {build.state === "known"
          ? <>{console ? "Serves " : "Runs "}<span className="host-update-service-version">{build.version}</span>
            {build.commit !== undefined && <> · <code>{build.commit.slice(0, 8)}</code></>}{build.sourceState === "dirty" && " · modified"}</>
          : build.reason === "not_running" ? "Not running" : "Running build unknown"}
      </span>}
      {service.ownership !== "owned" && service.ownershipReason.length > 0 && <span className="settings-row-note host-update-service-reason">{service.ownershipReason}</span>}
    </div>
    {canConfirm && service.ownership === "owned" && (retry || (service.loaded === true && !(build.state === "known" && build.matchesTarget === true))) && <button type="button"
      className="settings-button host-update-single" disabled={!applyEnabled} aria-label={`Update ${service.displayName}`}
      onClick={(event) => onConfirm(event.currentTarget, service)}>Update</button>}
  </li>;
}

function buildPill(service: HostUpdateService, retry: boolean): { readonly text: string; readonly tone: "ok" | "attention" | "muted" } {
  if (retry) return { text: "Retry restart", tone: "attention" };
  if (service.loaded === null) return { text: "State unknown", tone: "muted" };
  if (!service.loaded) return { text: "Not running", tone: "muted" };
  const build = service.runningBuild;
  if (build.state === "known" && build.matchesTarget === true) return { text: "On target", tone: "ok" };
  if (service.needsRestart) return { text: "Needs restart", tone: "attention" };
  if (build.state === "known" && build.matchesTarget === false) return { text: "Older build", tone: "attention" };
  if (build.state === "known" && build.matchesInstall === true) return { text: "Matches install", tone: "muted" };
  return { text: "Build unknown", tone: "muted" };
}

/** The install's facts, collapsed: available, never in the way. */
function InstallDetails({ status }: { readonly status: DisplayUpdateStatus }) {
  return <details className="host-update-install">
    <summary><span>Install details</span><span className="host-update-install-summary">{status.channel === "unknown" ? "Unknown channel" : status.channel} · {sourceLabel(status)}</span></summary>
    <dl className="host-update-facts">
      <Fact label="Channel" value={status.channel === "unknown" ? "Unknown channel" : `${status.channel}${status.channelSource === "default" ? " (default)" : ""}`} />
      <Fact label="Source" value={sourceLabel(status)} />
      <Fact label="Installed build" value={installLabel(status)} />
      <Fact label="Target" value={targetLabel(status)} />
      {status.apply.buildTool !== undefined && <Fact label="Build tool" value={buildToolLabel(status.apply.buildTool)} />}
      <Fact label="Last checked" value={status.lastCheckedAt === null ? "Never" : isHostTimestamp(status.lastCheckedAt) ? formatTime(status.lastCheckedAt) : "Unknown time"} />
      <Fact label="Background checks" value={status.autoCheck ? "On (about every 6 hours)" : "Off"} />
    </dl>
  </details>;
}

/**
 * Why Apply is unavailable: every reason the host reports, each with the
 * services it names and the next step. A single status note stays plain,
 * including any manual steps it gives. All host text renders as text.
 */
function ApplyReasons({ status }: { readonly status: DisplayUpdateStatus }) {
  const reasons = status.apply.reasons;
  const first = reasons[0];
  if (first === undefined) return null;
  if (reasons.length === 1 && !isReadinessBlocker(first)) return <>
    <p className="host-update-note">{first.message}</p>
    {first.remedy !== undefined && <p className="host-update-note">{first.remedy}</p>}
  </>;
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

export function headlineFor(status: DisplayUpdateStatus, checking: boolean): { readonly title: string; readonly detail?: string; readonly tone: "available" | "ok" | "neutral" | "warning" } {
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

/** A host time as local date and time; a malformed one reads as an unknown time (never the raw text, never a throw). */
export function formatTime(iso: string): string {
  if (!isHostTimestamp(iso)) return "at an unknown time";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

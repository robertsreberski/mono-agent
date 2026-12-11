import type { Meta, StoryObj } from "@storybook/react-vite";
import { useRef } from "react";

import { HostUpdateOverview } from "../../components/host-updates/HostUpdateOverview";
import { HostUpdateProgressPanel } from "../../components/host-updates/HostUpdateProgressPanel";
import "../../components/host-updates/host-updates.css";
import { parseHostUpdateOperation, parseHostUpdateView } from "../../host-update-validate";
import { fleetNightly, fleetOperation, fleetUpToDate, stableReleases, view } from "../../test/host-update-fixtures";
import type { FleetMoment } from "../../test/host-update-fixtures";
import type { HostUpdateStatus } from "../../types";

/**
 * Settings → Console → Updates for a fictional 17-agent host: the overview
 * (installed → target, statistics, what's new, agents, the console on its
 * own) and every moment of a running update. Presentational only: no
 * request reaches a console.
 */
interface Args {
  readonly status: "available-nightly" | "available-stable" | "up-to-date" | "older-host";
  readonly moment?: FleetMoment;
  /** The console is restarting and this page lost its connection. */
  readonly offline?: boolean;
}

const { highlights: _highlights, behind: _behind, ...withoutNewFields } = fleetNightly;
const STATUS: Readonly<Record<Args["status"], HostUpdateStatus>> = {
  "available-nightly": fleetNightly, "available-stable": stableReleases, "up-to-date": fleetUpToDate, "older-host": withoutNewFields,
};

function HostUpdatesStory({ status, moment, offline = false }: Args) {
  const heading = useRef<HTMLHeadingElement>(null);
  const parsed = parseHostUpdateView(view(STATUS[status]));
  if (parsed?.update.state !== "ready") return null;
  const operation = moment === undefined ? null : parseHostUpdateOperation({ operation: fleetOperation(moment) }) ?? null;
  const active = operation?.result === "active";
  const apply = { operation, isCurrent: operation !== null, submitting: false, watch: undefined, read: offline ? "offline" as const : "ready" as const, feedback: undefined };
  return <div className="settings-screen host-updates" data-modal-surface="settings" data-section="updates" style={{ maxWidth: 760, margin: "0 auto" }}>
    <header className="settings-header">
      <div className="settings-identity"><div className="settings-title-block"><span className="eyebrow">Console</span><h1 className="settings-agent-name">Updates</h1></div></div>
    </header>
    <main className="settings-content">
      <div className="settings-pane host-update-pane">
        <HostUpdateOverview status={parsed.update.status} checking={false} feedback={null} canConfirm applyEnabled={!active}
          retries={new Set()} retriesStoppedServices={false} onConfirm={() => undefined} onCheck={() => undefined}
          lastOperation={operation} busy={active}
          progress={<HostUpdateProgressPanel apply={apply} headingRef={heading} status={parsed.update.status} />} />
      </div>
    </main>
  </div>;
}

export default {
  title: "Screens/HostUpdates",
  component: HostUpdatesStory,
  parameters: { layout: "padded" },
} satisfies Meta<typeof HostUpdatesStory>;
type Story = StoryObj<typeof HostUpdatesStory>;

export const AvailableNightly: Story = { args: { status: "available-nightly" } };
export const AvailableNightlyPhone: Story = { args: { status: "available-nightly" }, globals: { viewport: { value: "phone" } } };
export const AvailableStableSeveralReleases: Story = { args: { status: "available-stable" } };
export const UpToDate: Story = { args: { status: "up-to-date" } };
export const Building: Story = { args: { status: "available-nightly", moment: "building" } };
export const PreflightWithDetail: Story = { args: { status: "available-nightly", moment: "preflight-detail" } };
export const PreflightWithoutDetail: Story = { args: { status: "available-nightly", moment: "preflight" } };
export const AgentsMidway: Story = { args: { status: "available-nightly", moment: "agents" } };
export const AgentsMidwayPhone: Story = { args: { status: "available-nightly", moment: "agents" }, globals: { viewport: { value: "phone" } } };
export const ConsoleReconnecting: Story = { args: { status: "available-nightly", moment: "console", offline: true } };
export const Succeeded: Story = { args: { status: "up-to-date", moment: "succeeded" } };
export const ConsoleFailed: Story = { args: { status: "available-nightly", moment: "console-failed" } };
/** The updater ended mid-restart without a failure entry: the part it was in is stopped, nothing spins. */
export const Interrupted: Story = { args: { status: "available-nightly", moment: "interrupted" } };
/** A host without the new fields: the commit list for what's new, today's coarse progress, no bar. */
export const OlderHost: Story = { args: { status: "older-host", moment: "older-host" } };

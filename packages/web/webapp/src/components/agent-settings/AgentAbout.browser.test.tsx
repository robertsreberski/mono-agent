import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";

import { NotificationsProvider } from "../../notifications";
import { Dashboard } from "../dashboard/Dashboard";
import { api } from "../../api";
import { capabilityConsoleStore as store } from "../../test/capability-console-store";
import { agent } from "../../test/fixtures";
import { AgentSettingsScreen } from "./AgentSettingsScreen";
import "../../styles.css";

vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

function SettingsPreview({ layout }: { readonly layout: "split" | "stacked" }) {
  const runtime = useLocalRuntime({ async *run() { yield { content: [{ type: "text", text: "Synthetic example" }] }; } });
  return <AssistantRuntimeProvider runtime={runtime}><NotificationsProvider><div className="app-shell is-settings-open">
    <div className="dashboard-panel" aria-hidden={layout === "stacked" || undefined} inert={layout === "stacked"}><Dashboard /></div>
    <div className="chat-region" aria-hidden="true" inert />
    <div className="settings-region"><AgentSettingsScreen section={null} layout={layout} onClose={() => undefined} onNotice={() => undefined} /></div>
  </div></NotificationsProvider></AssistantRuntimeProvider>;
}

const initial = { ...store };
const screenshots = import.meta.env.VITE_BUILD_IDENTITY_SHOTS as string | undefined;
const consoleBuild = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean" } as const;
const agentBuild = { ...consoleBuild, commit: "b".repeat(40), sourceState: "dirty" } as const;

afterEach(async () => {
  cleanup(); Object.assign(store, initial); vi.restoreAllMocks();
  await commands.emulateColorScheme(null);
  await commands.emulateReducedMotion(null);
});

it.each([[390, 844, "stacked"], [1280, 900, "split"]] as const)(
  "shows both running builds in About at %ipx", async (width, height, layout) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
    const selected = agent("garden", { label: "Garden Agent", build: agentBuild });
    Object.assign(store, { selectedAgent: selected, selectedAgentId: selected.sourceId, agents: [selected], visibleAgents: [selected],
      bootstrap: { ...store.bootstrap, console: { ...store.bootstrap.console, build: consoleBuild } } });
    render(<SettingsPreview layout={layout} />);
    await screen.findByText("Last restart");
    const about = await screen.findByRole("region", { name: "About" });
    const surface = document.querySelector<HTMLElement>(".settings-region")!;
    await waitFor(() => { if (layout === "stacked") expect(surface.getBoundingClientRect().left).toBeCloseTo(0); });
    about.scrollIntoView({ block: "end", behavior: "instant" });
    expect(within(about).getByText("1.2.3 · bbbbbbbb · modified")).toBeVisible();
    expect(within(about).getByText("1.2.3 · aaaaaaaa")).toBeVisible();
    expect(within(about).getByText("Differs from console")).toBeVisible();
    await waitFor(() => {
      const { top, right, bottom } = about.getBoundingClientRect();
      expect(top).toBeGreaterThan(0);
      expect(right).toBeLessThanOrEqual(width);
      expect(bottom).toBeLessThanOrEqual(height);
    });
    expect(about.scrollWidth).toBeLessThanOrEqual(about.clientWidth);
    if (screenshots) await page.screenshot({ path: `${screenshots}/build-identity-${width}.png` });
  },
);

import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SETTINGS_V2_EFFECTS, type SettingsV2EffectCode, type SettingsV2Projection, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { expandedIssueContent, ExpandedDiff, ListenerInEffect, SettingsEffects, TelegramWatchdogInEffect, TriggerFolder } from "./ExpandedSettings";
import type { SettingsCatalog } from "./AgentSettingsField";

const catalog: SettingsCatalog = { options: [], providers: [], labels: new Map(), nonReasoning: new Set(), providerLabels: new Map(), status: "current" };
const row = (name: string, cells: SettingsV2Row["cells"] = {}): SettingsV2Row => ({ handle: name, cells: { name, ...cells } });
const value = <T,>(value: T) => ({ state: "value", value }) as const;

it("has one lead per effect, with the agent name in copy where the recipient matters", () => {
  const codes = Object.keys(SETTINGS_V2_EFFECTS) as SettingsV2EffectCode[];
  render(<SettingsEffects label="Atlas" effects={codes.map((code) => ({ code }))} />);
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(codes.length);
  for (const item of rows) expect(item.querySelectorAll("strong")).toHaveLength(1);
  expect(screen.getByText("Atlas can hand text to another agent.").tagName).toBe("STRONG");
  expect(screen.getByText("A peer was added, or now points at a different agent.").tagName).toBe("LI");
});

it("summarizes additions and removals, ordering, and prompt size without duplicating an added row name", () => {
  const quick = row("quick"), deep = row("deep"), digest = "123456789abc";
  render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "tools.allowedTools", before: value(["Read", "Exec"]), after: value(["Read", "WebFetch"]) }} />
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.models", before: value([quick, deep]), after: value([deep, quick]) }} />
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.profiles", before: { state: "unset" }, after: value([row("reviewer", { description: "Fictional helper", prompt: { bytes: 42, digest } })]) }} />
  </>);
  expect(within(screen.getByRole("list")).getByText("WebFetch").tagName).toBe("STRONG");
  expect(within(screen.getByRole("list")).getByText("Exec").tagName).toBe("S");
  expect(screen.queryByText("Read")).toBeNull();
  expect(screen.getByText("quick, deep")).toBeVisible();
  expect(screen.getByText("deep, quick").tagName).toBe("STRONG");
  expect(screen.getByText("reviewer", { selector: "strong" })).toBeVisible();
  expect(screen.getByText(/Prompt written here, 42 bytes/)).toBeVisible();
  expect(screen.queryByText(new RegExp(digest))).toBeNull();
});


it("reviews subagent values as written and names each changed profile and approved model", () => {
  // Fictional: an alias called `auto`, a `none` effort and an Antigravity model ID are never read as generic choices.
  const before = row("checker", { models: ["standard"], default: "parent", access: "read-only" });
  const after = row("checker", { models: ["standard", "auto"], default: "auto", effort: "none", access: "edit" });
  const { container } = render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.profiles", before: value([before]), after: value([after]) }} />
    <ExpandedDiff catalog={catalog} change={{ field: "subagents.models", before: value([row("auto", { harness: "antigravity-cli", model: "example-one" })]),
      after: value([row("auto", { harness: "antigravity-cli", model: "none" })]) }} />
  </>);
  const [profile, model] = [...container.querySelectorAll(".cap-row-diff")];
  expect(profile!.querySelector("small")).toHaveTextContent("checker");
  expect(profile!.querySelector("strong")).toHaveTextContent("Models: standard, auto · Default model: auto · Effort: none · Access: Edit");
  expect(profile!.querySelector(".cap-before")).toHaveTextContent("Default model: Parent’s current model");
  expect(model!.querySelector("small")).toHaveTextContent("auto");
  expect(model!.querySelector("strong")).toHaveTextContent("Model: none");
  expect(container.textContent).not.toMatch(/Automatic|No network/u);
});

it("shows strict web search and unavailable Check access without promising a fallback", () => {
  render(<SettingsEffects label="Atlas" effects={[
    { code: "search-audience", order: ["ollama"] }, { code: "ollama-credential-required", strict: true }, { code: "pricing-probe-unavailable" },
  ]} />);
  expect(screen.getByText("Search queries go to Ollama.")).toBeVisible();
  expect(screen.getByText("Web search is unavailable until a key is bound.")).toBeVisible();
  expect(screen.getByText("Check access will stop running for this provider.")).toBeVisible();
  expect(screen.queryByText(/next backend|other backends|may test a different model/i)).toBeNull();
});

it("names the zero Webhook watchdog No limit in both the Review diff and the effect", () => {
  render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "webhook.maxRunMs", before: { state: "unset" }, after: value(0) }} />
    <SettingsEffects label="Atlas" effects={[{ code: "webhook-run-limit-changed", channel: "webhook", runLimit: { beforeMs: 1200000, afterMs: 0 } }]} />
  </>);
  expect(screen.getByText("20 minutes", { selector: ".cap-before" })).toBeVisible();
  expect(screen.getByText("No limit", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("The default Webhook run limit changes.")).toBeVisible();
  expect(screen.getByText(/No limit instead of 20 minutes/iu)).toBeVisible();
});

it("names the saved zero Webhook limit No limit when a different limit is loaded", () => {
  const loaded = { enabled: true, host: "127.0.0.1", port: 0, allowNonLoopback: false, bearerRequired: false, maxRunMs: 1200000 };
  render(<ListenerInEffect label="Atlas" bindDraft={false} projection={{ bearer: "not-set", durableBearer: false,
    loaded, saved: { ...loaded, maxRunMs: 0 }, inEffect: { state: "listening", address: "127.0.0.1", port: 49213, loopback: true, bearerRequired: false,
      start: "12345678-1234-1234-1234-123456789012" } }} />);
  expect(screen.getByText("Saved settings differ from the running listener.")).toBeVisible();
  expect(screen.getByText(/Longest run: No limit/u)).toBeVisible();
});

it("shows the zero Telegram polling watchdog as Off in Review, its effect and In effect", () => {
  const { rerender } = render(<>
    <ExpandedDiff catalog={catalog} change={{ field: "telegram.pollWatchdogMs", before: { state: "unset" }, after: value(0) }} />
    <SettingsEffects label="Atlas" effects={[{ code: "telegram-poll-watchdog-changed", channel: "telegram", pollWatchdog: { beforeMs: 120000, afterMs: 0 } }]} />
    <TelegramWatchdogInEffect loadedMs={120000} saved={value(0)} />
  </>);
  expect(screen.getByText("2 minutes", { selector: ".cap-before" })).toBeVisible();
  expect(screen.getByText("Off", { selector: "strong" })).toBeVisible();
  expect(screen.getByText(/Off instead of 2 minutes/u)).toBeVisible();
  expect(screen.getByText("Polling watchdog: 2 minutes")).toBeVisible();
  expect(screen.getByText("Saved: Off. Applies after restart.")).toBeVisible();
  rerender(<TelegramWatchdogInEffect loadedMs={0} saved={value(0)} />);
  expect(screen.getByText("Polling watchdog: Off")).toBeVisible();
  expect(screen.queryByText(/Saved:/u)).toBeNull();
});

it("reviews Scheduled jobs with named values, readable units and no prompt text", () => {
  const job = (cells: SettingsV2Row["cells"]): SettingsV2Row => ({ handle: String(cells.id), cells: { prompt: { bytes: 212, digest: "123456789abc" }, ...cells } });
  const brief = job({ id: "morning-brief", expression: "0 7 * * 1-5", timezone: "Europe/Rome", notify: true });
  const labelled: SettingsCatalog = { ...catalog, labels: new Map([["harbor:deep", "Harbor Deep"]]) };
  render(<>
    <ExpandedDiff catalog={labelled} label="Atlas" change={{ field: "cron.jobs", before: value([brief, job({ id: "seed-order", expression: "0 10 1 * *" })]),
      after: value([{ ...brief, cells: { ...brief.cells, expression: "30 6 * * 1-5", notifyConversationId: "telegram:-1001234500011", maxRunMs: 600000, model: "harbor:deep", effort: "xhigh" } },
        job({ id: "harbor-digest", expression: "0 9 * * 1", timezone: "UTC" })]) }} />
    <SettingsEffects label="Atlas" catalog={labelled} effects={[
      { code: "trigger-schedule-changed", channel: "cron", count: 1, schedules: [{ name: "morning-brief", before: { expression: "0 7 * * 1-5", timezone: "Europe/Rome" }, after: { expression: "30 6 * * 1-5", timezone: "Europe/Rome" } }] },
      { code: "cron-override-retained", channel: "cron", count: 1, names: ["seed-order"], override: "paused", removed: true },
      { code: "notification-destination-changed", channel: "cron", count: 1, targets: [{ name: "morning-brief", before: { kind: "inherited" }, after: { kind: "chosen", label: "Telegram · -1001234500011" } }] },
      { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", before: {}, after: { model: "harbor:deep", effort: "high" } }] },
      { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 } },
    ]} />
  </>);
  expect(screen.getByText("seed-order").tagName).toBe("S");
  expect(screen.getByText("harbor-digest").tagName).toBe("STRONG");
  // An added job's facts say "result off", never a bare Off that reads as the job being off.
  expect(screen.getByText(/0 9 \* \* 1 · UTC · result off · Written here, 212 bytes/u)).toBeVisible();
  expect(screen.getByText("Schedule: 0 7 * * 1-5 · Europe/Rome")).toBeVisible();
  expect(screen.getByText("30 6 * * 1-5 · Europe/Rome", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Send the result to: Inherited")).toBeVisible();
  expect(screen.getByText("Telegram · −1001234500011", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Model: Atlas’s model")).toBeVisible();
  expect(screen.getByText("Harbor Deep", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Effort: Provider default")).toBeVisible();
  expect(screen.getByText("Extra high", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Longest run: 20 minutes")).toBeVisible();
  expect(screen.getByText("10 minutes", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("A scheduled job runs at a different time.")).toBeVisible();
  expect(screen.getByText(/morning-brief: 30 6 \* \* 1-5 instead of 0 7 \* \* 1-5, Europe\/Rome\./u)).toBeVisible();
  expect(screen.getByText("seed-order’s pause from Automations stays recorded.")).toBeVisible();
  expect(screen.getByText("morning-brief results go to a chosen destination.")).toBeVisible();
  expect(screen.getByText(/Telegram −1001234500011, instead of the inherited destination\./u)).toBeVisible();
  expect(screen.getByText(/Harbor Deep, high effort instead of Atlas’s model\. Usage and cost/u)).toBeVisible();
  expect(screen.getByText("More scheduled jobs run.")).toBeVisible();
  expect(screen.getAllByText("Scheduled jobs", { selector: "small" })).toHaveLength(5);
  expect(document.body.textContent).not.toMatch(/123456789abc|harbor:deep|ms\b/u);
});

it("shows a same-length prompt replacement by its digest, never its text", () => {
  const job = (digest: string): SettingsV2Row => ({ handle: "brief", cells: { id: "morning-brief", expression: "0 7 * * 1-5", prompt: { bytes: 212, digest } } });
  const { container, rerender } = render(<ExpandedDiff catalog={catalog} change={{ field: "cron.jobs", before: value([job("123456789abc")]), after: value([job("abcdef012345")]) }} />);
  expect(screen.getByText("Prompt replaced · 212 bytes")).toBeVisible();
  expect(container.textContent).not.toMatch(/123456789abc|abcdef012345/u);
  rerender(<ExpandedDiff catalog={catalog} change={{ field: "cron.jobs", before: value([job("123456789abc")]), after: value([job("123456789abc")]) }} />);
  expect(screen.queryByText(/Prompt/u)).toBeNull();
});

it("words destination changes for Off, a new job, Inherited and several jobs", () => {
  const target = (name: string, after: { kind: "off" } | { kind: "inherited" } | { kind: "chosen"; label: string }, before?: { kind: "off" } | { kind: "inherited" } | { kind: "chosen"; label: string }) => ({ name, after, ...(before === undefined ? {} : { before }) });
  const chat = { kind: "chosen" as const, label: "Telegram · -1001234500011" };
  render(<>
    {[[target("morning-brief", { kind: "off" }, chat)], [target("harbor-digest", chat)], [target("seed-order", { kind: "inherited" }, chat)]].map((targets, i) =>
      <SettingsEffects key={i} label="Atlas" effects={[{ code: "notification-destination-changed", channel: "cron", count: 1, targets }]} />)}
    <SettingsEffects label="Atlas" effects={[{ code: "notification-destination-changed", channel: "cron", count: 5, targets: [target("morning-brief", { kind: "off" }, chat), target("harbor-digest", chat, { kind: "inherited" }), target("seed-order", chat)] }]} />
  </>);
  expect(screen.getByText("morning-brief results are no longer sent.")).toBeVisible();
  expect(screen.getByText(/They went to Telegram −1001234500011\./u)).toBeVisible();
  expect(screen.getByText("harbor-digest results go to a chosen destination.").parentElement).not.toHaveTextContent("instead of");
  expect(screen.getByText("seed-order results go back to the inherited destination.").parentElement).toHaveTextContent("It is not pinned.");
  expect(screen.getByText("Scheduled job results go to different destinations.").parentElement).toHaveTextContent(
    "morning-brief: no longer sent. It went to Telegram −1001234500011. harbor-digest: Telegram −1001234500011, instead of the inherited destination. seed-order: Telegram −1001234500011. And 2 more.");
});

it("qualifies counts and checks when Automations' state is unknown", () => {
  render(<SettingsEffects label="Atlas" effects={[
    { code: "preflight-armed", channel: "cron", count: 1, names: ["seed-order"], pauseUnknown: true },
    { code: "interaction-starts-run", channel: "cron", count: 1, names: ["seed-order"], pauseUnknown: true },
    { code: "trigger-volume-changed", channel: "cron", volume: { before: 1, after: 2 }, pauseUnknown: true },
  ]} />);
  expect(screen.getByText("A job with a check may run.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(screen.getByText("A scheduled job may start work.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(screen.getByText("2 jobs set to run").parentElement).toHaveTextContent("2 jobs set to run instead of 1. Pause state unknown, so Automations may still hold some.");
  expect(document.body.textContent).not.toMatch(/can run|More scheduled jobs run|enabled instead/u);
});

it("describes schedules, destinations and models as configured changes when Automations' state is unknown", () => {
  const schedule = { expression: "0 7 * * 1-5", timezone: "Europe/Rome" };
  const chat = { kind: "chosen" as const, label: "Telegram · -1001234500011" };
  render(<>
    <SettingsEffects label="Atlas" effects={[
      { code: "trigger-schedule-changed", channel: "cron", count: 1, schedules: [{ name: "morning-brief", before: schedule, after: { ...schedule, expression: "30 6 * * 1-5" } }], pauseUnknown: true },
      { code: "notification-destination-changed", channel: "cron", count: 1, targets: [{ name: "morning-brief", before: { kind: "off" }, after: chat }], pauseUnknown: true },
      { code: "trigger-route-changed", channel: "cron", count: 1, routes: [{ name: "morning-brief", after: { model: "harbor:deep" } }], pauseUnknown: true },
    ]} />
    <SettingsEffects label="Atlas" effects={[
      { code: "trigger-schedule-changed", channel: "cron", count: 2, pauseUnknown: true },
      { code: "notification-destination-changed", channel: "cron", count: 2, pauseUnknown: true },
      { code: "trigger-route-changed", channel: "cron", count: 2, pauseUnknown: true },
    ]} />
  </>);
  expect(screen.getByText("morning-brief is set to run at a different time.").parentElement).toHaveTextContent("morning-brief: 30 6 * * 1-5 instead of 0 7 * * 1-5, Europe/Rome. Pause state unknown.");
  expect(screen.getByText("morning-brief results are set to go to a chosen destination.").parentElement).toHaveTextContent("Telegram −1001234500011. Pause state unknown.");
  expect(screen.getByText("morning-brief is set to use a different model.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(screen.getByText("Scheduled jobs are set to run at different times.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(screen.getByText("Scheduled job results are set to go to different destinations.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(screen.getByText("Scheduled jobs are set to use different models.").parentElement).toHaveTextContent("Pause state unknown.");
  expect(document.body.textContent).not.toMatch(/runs at a different|results go to|uses a different|jobs use different/u);
});

it("names the start that would reject the job list, and why", async () => {
  const { expandedIssueContent } = await import("./ExpandedSettings");
  expect(expandedIssueContent({ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "too-many-jobs" }))
    .toBe("A start from this shell would reject the job list: it would load more jobs than the agent runs, with that folder’s jobs added.");
  expect(expandedIssueContent({ code: "cron-start-rejected", field: "cron.jobs", start: "managed", reason: "duplicate-job" }))
    .toBe("The next managed start would reject the job list: two of its jobs would share an ID.");
  expect(expandedIssueContent({ code: "cron-start-rejected", field: "cron.jobs", start: "shell", reason: "invalid" }))
    .toBe("A start from this shell would reject the job list: a job there doesn’t load.");
  // A folder trust failure in one start names that start; otherwise the plain refusal.
  expect(expandedIssueContent({ code: "unsafe-path", field: "cron.jobs", start: "managed" }))
    .toBe("The next managed start would refuse its scheduled jobs folder: it is missing or unsafe. Folders must be trusted and fit within 64 Markdown files, 64 KiB per file, and 1 MiB total.");
  expect(expandedIssueContent({ code: "unsafe-path", field: "cron.jobs", start: "shell" })).toMatch(/^A start from this shell would refuse its scheduled jobs folder/u);
  expect(expandedIssueContent({ code: "unsafe-path" })).toMatch(/^A path is missing or unsafe\./u);
});

it("reviews Webhook endpoints with named paths, answers and destinations and no prompt text", () => {
  const endpoint = (cells: SettingsV2Row["cells"]): SettingsV2Row => ({ handle: String(cells.name ?? cells.path), cells: { prompt: { bytes: 96, digest: "abcdef123456" }, ...cells } });
  const harbor = endpoint({ name: "harbor-intake", path: "/hooks/harbor", notify: true });
  const labelled: SettingsCatalog = { ...catalog, labels: new Map([["harbor:deep", "Harbor Deep"]]) };
  render(<>
    <ExpandedDiff catalog={labelled} label="Atlas" change={{ field: "webhook.endpoints", before: value([harbor, endpoint({ name: "grove-alerts", path: "/hooks/grove" }), endpoint({ path: "/inbound/seed" })]),
      after: value([{ ...harbor, cells: { ...harbor.cells, path: "/hooks/harbor-v2", mode: "async", maxRunMs: 0, model: "harbor:deep", prompt: { bytes: 96, digest: "fedcba654321" } } },
        endpoint({ path: "/inbound/seed", enabled: false }), endpoint({ name: "atlas-relay", path: "/hooks/atlas" })]) }} />
    <SettingsEffects label="Atlas" catalog={labelled} effects={[
      { code: "builtin-endpoint-changed", channel: "webhook-endpoints", builtin: "replaced" },
      { code: "interaction-starts-run", channel: "webhook-endpoints", count: 1, names: ["atlas-relay"] },
      { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 4, paths: [{ name: "harbor-intake", before: "/hooks/harbor", after: "/hooks/harbor-v2" }, { name: "grove-alerts", before: "/hooks/grove", after: "/hooks/grove-v2" }] },
      { code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "harbor-intake", before: "sync", after: "async" }] },
      { code: "notification-destination-changed", channel: "webhook-endpoints", count: 1, targets: [{ name: "harbor-intake", before: { kind: "chosen", label: "Telegram · -1001234500011" }, after: { kind: "off" } }] },
      { code: "trigger-route-changed", channel: "webhook-endpoints", count: 1, routes: [{ name: "harbor-intake", before: {}, after: { model: "harbor:deep" } }] },
      { code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 3, after: 2 } },
    ]} />
  </>);
  // Removed, added and derived-name rows; a same-length prompt replacement by digest; zero is No limit.
  expect(screen.getByText("grove-alerts").tagName).toBe("S");
  expect(screen.getByText("atlas-relay").tagName).toBe("STRONG");
  expect(screen.getByText("seed")).toBeVisible();
  expect(screen.getByText("Accepting requests: On")).toBeVisible();
  expect(screen.getByText("Path: /hooks/harbor")).toBeVisible();
  expect(screen.getByText("/hooks/harbor-v2", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Answer: The listener’s default")).toBeVisible();
  expect(screen.getByText("Prompt replaced · 96 bytes")).toBeVisible();
  expect(screen.getByText("Longest run: The listener’s Longest run")).toBeVisible();
  expect(screen.getByText("No limit", { selector: "strong" })).toBeVisible();
  expect(screen.getByText("Model: Atlas’s model")).toBeVisible();
  expect(screen.getByText("The built-in endpoint stops accepting requests.")).toBeVisible();
  expect(screen.getByText("A new Webhook endpoint can start work.")).toBeVisible();
  expect(screen.getByText("Webhook endpoints accept requests at different paths.").parentElement).toHaveTextContent("harbor-intake: /hooks/harbor-v2 instead of /hooks/harbor. grove-alerts: /hooks/grove-v2 instead of /hooks/grove. And 2 more. These endpoints no longer answer at their old paths.");
  expect(screen.getByText("harbor-intake answers later.").parentElement).toHaveTextContent("The caller gets a request ID and looks the answer up, instead of waiting for it.");
  expect(screen.getByText("harbor-intake results are no longer sent.").parentElement).toHaveTextContent("They went to Telegram −1001234500011.");
  expect(screen.getByText("harbor-intake uses a different model.").parentElement).toHaveTextContent("Harbor Deep instead of Atlas’s model.");
  expect(screen.getByText("Fewer Webhook endpoints accept requests.").parentElement).toHaveTextContent("2 accepting instead of 3.");
  // An added endpoint names its path, answer, result and prompt size.
  expect(screen.getByText("atlas-relay").parentElement).toHaveTextContent("atlas-relay · Added /hooks/atlas · The listener’s default answer · result off · prompt written here, 96 bytes");
  // The arrow travels with the new value.
  expect(screen.getByText("/hooks/harbor-v2", { selector: "strong" }).parentElement!.firstElementChild).toHaveTextContent("→");
  expect(document.body.textContent).not.toMatch(/abcdef123456|fedcba654321|scheduled job/iu);
  expect(screen.getAllByText("Webhook", { selector: "small" }).length).toBe(7);
});

it("names the inherited answer of an added endpoint, a missing prompt, and an answer that now waits", () => {
  render(<>
    <ExpandedDiff catalog={catalog} label="Atlas" endpointDefaultMode="sync" change={{ field: "webhook.endpoints", before: { state: "unset" },
      after: value<readonly SettingsV2Row[]>([{ handle: "atlas", cells: { name: "atlas-relay", path: "/hooks/atlas" } }, { handle: "grove", cells: { name: "grove-alerts", path: "/hooks/grove", mode: "async", notify: true } }]) }} />
    <SettingsEffects label="Atlas" effects={[{ code: "endpoint-mode-changed", channel: "webhook-endpoints", count: 1, modes: [{ name: "seed-relay", before: "async", after: "sync" }] },
      { code: "endpoint-path-changed", channel: "webhook-endpoints", count: 1, paths: [{ name: "seed-relay", before: "/hooks/seed", after: "/hooks/seed-v2" }] }]} />
  </>);
  expect(screen.getByText("atlas-relay").parentElement).toHaveTextContent("atlas-relay · Added /hooks/atlas · While the caller waits · result off · no prompt");
  expect(screen.getByText("grove-alerts").parentElement).toHaveTextContent("grove-alerts · Added /hooks/grove · Later · result inherited · no prompt");
  expect(screen.getByText("seed-relay answers while the caller waits.").parentElement).toHaveTextContent("The caller gets the answer in the same request, instead of a request ID.");
  expect(screen.getByText("seed-relay accepts requests at a different path.").parentElement).toHaveTextContent("/hooks/seed-v2 instead of /hooks/seed. This endpoint no longer answers at the old path.");
  expect(document.body.textContent).not.toMatch(/Instead of later|Not set/u);
});


it("discloses missing defaults, unsafe, oversized and shell-only folder states", () => {
  const id = "cron.dir";
  const editor = { expanded: {}, expandedIssues: [], changeExpanded: vi.fn() };
  const draw = (field: SettingsV2Projection) => <TriggerFolder id={id} field={field} label="Atlas" editor={editor} locked={false} />;
  const renderResult = render(draw({ id, saved: { state: "unset" }, folderBinding: { managed: { source: "default", state: "missing" } } }));
  const input = screen.getByRole("textbox", { name: "Jobs folder" });
  expect(screen.getByText(/^No .*folder yet/)).toHaveTextContent("No cron/ folder yet, so there are no folder jobs.");
  renderResult.rerender(draw({ id, saved: { state: "value", value: "harbor" }, folderBinding: { managed: { source: "config", state: "unsafe" }, kept: true } }));
  expect(input).toHaveAttribute("readonly");
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByText(/^Folder not found/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Replace" }));
  expect(input).toHaveValue("");
  expect(input).not.toHaveAttribute("readonly");
  fireEvent.change(input, { target: { value: "grove" } });
  expect(editor.changeExpanded).toHaveBeenLastCalledWith(id, { field: id, kind: "set", value: "grove" });
  fireEvent.click(screen.getByRole("button", { name: "Use default for Jobs folder" }));
  expect(editor.changeExpanded).toHaveBeenLastCalledWith(id, { field: id, kind: "unset" });
  renderResult.rerender(draw({ id, saved: { state: "unset" }, unavailable: { code: "collection-too-large" }, folderBinding: { managed: { source: "default", state: "oversized" } } }));
  expect(screen.getByText(/^Folder is too large to review/)).toBeVisible();
  expect(input).toHaveAttribute("readonly");
  renderResult.rerender(draw({ id, saved: { state: "value", value: "harbor" }, folderBinding: {
    managed: { source: "config", state: "found", count: 2 }, shell: { source: "environment", environment: "MONO_AGENT_CRON_DIR", state: "found", count: 1 },
  } }));
  expect(screen.getByText(/Inside Atlas's agent folder/)).toBeVisible();
  expect(screen.getByText("This run only.")).toBeVisible();
  expect(screen.getByText("harbor", { selector: "s" })).toBeVisible();
  expect(input).not.toHaveAttribute("readonly");
  renderResult.rerender(draw({ id, saved: { state: "value", value: "harbor" }, unavailable: { code: "environment" }, folderBinding: { managed: { source: "environment", environment: "MONO_AGENT_CRON_DIR", state: "found", count: 2 } } }));
  expect(input).toHaveAttribute("data-overridden", "true");
  expect(input).toHaveAttribute("readonly");
});


it("uses the projected environment variable name and keeps externally owned failures muted", () => {
  const id = "webhook.dir", editor = { expanded: {}, expandedIssues: [], changeExpanded: vi.fn() };
  const draw = (field: SettingsV2Projection) => <TriggerFolder id={id} field={field} label="Atlas" editor={editor} locked={false} />;
  const managed = { source: "environment", environment: "MONO_AGENT_WEBHOOK_DIR" } as const;
  const view = render(draw({ id, saved: { state: "unset" }, folderBinding: { managed: { ...managed, state: "unsafe" } } }));
  const input = screen.getByRole("textbox", { name: "Endpoints folder" });
  expect(screen.getByText("Set by the environment.").tagName).toBe("STRONG");
  expect(screen.getByText("MONO_AGENT_WEBHOOK_DIR").tagName).toBe("CODE");
  expect(screen.getByText("The folder it names was not found, or is not safe to read. Fix it in the owner terminal.")).toBeVisible();
  expect(screen.queryByText(/kept in the config file/)).toBeNull();
  expect(input).not.toHaveAttribute("aria-invalid");
  expect(input).not.toHaveAttribute("data-overridden");
  expect(input).toHaveAttribute("readonly");
  view.rerender(draw({ id, saved: value("harbor"), folderBinding: { managed: { ...managed, state: "found", count: 1 } } }));
  expect(input).toHaveAttribute("data-overridden", "true");
  expect(screen.getByText(/1 endpoint file found in the folder it names/)).toHaveTextContent("1 endpoint file found in the folder it names. harbor is kept in the config file but not used.");
  view.rerender(draw({ id, saved: value("harbor"), folderBinding: { managed: { source: "host", state: "found", count: 0 } } }));
  expect(screen.getByText("Set by the host.").tagName).toBe("STRONG");
  expect(screen.getByText(/No endpoint files yet/)).toBeVisible();
  expect(input).toHaveAttribute("readonly");
});

it("keeps managed folder refusal wording exact and prefixes only the shell", () => {
  const reason = "Folder not found, or not safe to read. Create it in the agent folder first; nothing is created from here.";
  const issue = { code: "trigger-folder-rejected", field: "cron.dir", reason: "unsafe-folder" } as const;
  expect(expandedIssueContent({ ...issue, start: "managed" })).toBe(reason);
  expect(expandedIssueContent({ ...issue, start: "shell" })).toBe(`For a start from this shell: ${reason}`);
});

import process from "node:process";

import type { WebConsoleTimeReport } from "@mono-agent/web";

import * as ui from "../../cli/ui.js";
import type { RunWebCommandDeps, RunWebCommandOptions } from "./types.js";
import { managedWebPaths } from "./web-maintenance-paths.js";

const WEB_PACKAGE_NAME = "@mono-agent/web";
const LIST_ROWS = 10;
const BAR_WIDTH = 24;

/**
 * `mono-agent web time`: the console time report, read-only from the console
 * host's state file. It never contacts or requires the running console, takes
 * no lock and writes nothing, so it works offline on macOS and Linux.
 */
export async function runWebTime(options: RunWebCommandOptions, deps: RunWebCommandDeps): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const web = await import(WEB_PACKAGE_NAME) as typeof import("@mono-agent/web");
  const inspect = deps.inspectConsoleTime ?? web.inspectConsoleTime;
  const now = new Date(deps.now?.() ?? Date.now());
  const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = options.date ?? new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  let report: WebConsoleTimeReport;
  try {
    report = await inspect({
      stateDir: managedWebPaths(deps.homeDir).stateDir,
      query: { date, days: options.days ?? 1, timeZone },
      now,
    });
  } catch (error) {
    const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "web_time_failed";
    const message = error instanceof Error ? error.message : String(error);
    if (options.json === true) stdout.write(`${JSON.stringify({ ok: false, action: "time", error: { code, message } })}\n`);
    else stderr.write(ui.errorLine(`Could not read console time: ${message}`));
    return code === "invalid_time_query" ? 2 : 1;
  }
  if (options.json === true) {
    stdout.write(`${JSON.stringify({ ok: true, action: "time", report })}\n`);
    return 0;
  }
  stdout.write(renderConsoleTime(report, web.formatConsoleDuration, web.plainConsoleLabel));
  return 0;
}

function renderConsoleTime(
  report: WebConsoleTimeReport,
  duration: (seconds: number) => string,
  label: (value: string, max?: number) => string,
): string {
  const days = report.days.length;
  const range = days === 1 ? report.endDate : `${report.startDate} – ${report.endDate}`;
  const lines = [`Console time · ${days === 1 ? "" : `last ${String(days)} days · `}${range} (${report.timeZone})`];
  const since = report.tracking.since === undefined ? "" : ` since ${report.tracking.since.slice(0, 16).replace("T", " ")} UTC`;
  lines.push(report.tracking.state === "on" ? `Tracking on${since}. Estimated active use: visible, focused, within 2 minutes of your last input.`
    : report.tracking.state === "paused" ? `Tracking paused${since}; nothing new is recorded. History stays readable.`
    : "Tracking is off. Turn it on in Settings → Console → Time tracking.");
  if (report.partialRange) lines.push("History is kept for 90 days; this range starts before the retained time.");
  lines.push("");
  lines.push(`  Total          ${duration(report.totals.seconds)}`);
  lines.push(`  Conversations  ${duration(report.totals.conversationSeconds)}`);
  lines.push(`  Other console  ${duration(report.totals.otherSeconds ?? 0)}`);
  if (report.totals.seconds === 0) {
    lines.push("", "No active time recorded for this range.");
    return `${lines.join("\n")}\n`;
  }
  if (days > 1) {
    const max = Math.max(1, ...report.days.map(day => day.seconds));
    lines.push("", "By day");
    for (const day of report.days) {
      const bar = "█".repeat(Math.round((day.seconds / max) * BAR_WIDTH));
      lines.push(`  ${day.date}  ${duration(day.seconds).padStart(8)}  ${bar}`);
    }
  }
  const section = (title: string, rows: readonly { name: string; seconds: number }[], omitted: { count: number; seconds: number }) => {
    if (rows.length === 0) return;
    lines.push("", title);
    for (const row of rows.slice(0, LIST_ROWS)) lines.push(`  ${duration(row.seconds).padStart(8)}  ${row.name}`);
    const hidden = rows.length - Math.min(rows.length, LIST_ROWS) + omitted.count;
    const hiddenSeconds = rows.slice(LIST_ROWS).reduce((sum, row) => sum + row.seconds, 0) + omitted.seconds;
    if (hidden > 0) lines.push(`  ${duration(hiddenSeconds).padStart(8)}  ${String(hidden)} more`);
  };
  const agentLabel = new Map(report.agents.map(agent => [agent.sourceId, label(agent.label, 40)]));
  section("By agent", report.agents.map(agent => ({ name: `${label(agent.label, 60)}${agent.unassignedSeconds > 0 ? ` (no project ${duration(agent.unassignedSeconds)})` : ""}`, seconds: agent.seconds })), report.omitted.agents);
  section("By project", report.projects.map(project => ({ name: `${label(project.name, 60)} (${agentLabel.get(project.sourceId) ?? label(project.sourceId, 40)})`, seconds: project.seconds })), report.omitted.projects);
  section("Conversations", report.conversations.map(row => ({
    name: `${label(row.title, 70)} (${agentLabel.get(row.sourceId) ?? label(row.sourceId, 40)}${row.archived ? ", archived" : ""})`, seconds: row.seconds,
  })), report.omitted.conversations);
  const devices = report.devices.map(row => ({ name: label(row.name, 40), seconds: row.seconds }));
  if (report.unattributedDeviceSeconds > 0) devices.push({ name: "Unnamed browsers (no device key, or beyond 64 devices)", seconds: report.unattributedDeviceSeconds });
  if (devices.length > 0) {
    section("By device (browser profiles; overlapping use counts on each)", devices, report.omitted.devices);
  }
  return `${lines.join("\n")}\n`;
}

import { describe, expect, it } from "vitest";
import { ConsoleTimeRecorder } from "./console-time-recorder";

const EPOCH = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const T0 = Date.parse("2026-11-02T10:00:00.000Z");

function harness() {
  const time = { server: T0, mono: 1_000 };
  const recorder = new ConsoleTimeRecorder({ server: () => time.server, mono: () => time.mono });
  const advance = (ms: number, serverMs = ms) => { time.mono += ms; time.server += serverMs; };
  /** Advance with ticks every 5 s, as the adapter does while on. */
  const run = (ms: number) => { for (let left = ms; left > 0; left -= 5_000) { advance(Math.min(5_000, left)); recorder.tick(); } };
  return { time, recorder, advance, run };
}
const span = (s: { start: number; end: number }) => [(s.start - T0) / 1_000, (s.end - T0) / 1_000];

describe("console time recorder", () => {
  it("records nothing before opt-in or without attention, and ignores attention alone", () => {
    const { recorder, run } = harness();
    recorder.setAttention(true);
    recorder.input();
    run(30_000);
    expect(recorder.take()).toBeNull();
    recorder.setEpoch(EPOCH);
    run(30_000); // visible and focused but no input yet
    expect(recorder.take()).toBeNull();
    recorder.setAttention(false);
    recorder.input();
    run(10_000);
    expect(recorder.take()).toBeNull();
  });

  it("counts reading for 2 minutes after the last input and splits on conversation switches", () => {
    const { recorder, run } = harness();
    recorder.setEpoch(EPOCH);
    recorder.setAttention(true);
    recorder.setScope("garden");
    recorder.input();
    run(60_000);
    recorder.setScope(null); // back to the dashboard
    run(300_000);
    const batch = recorder.take()!;
    expect(batch.epoch).toBe(EPOCH);
    expect(batch.segments.map(s => [...span(s), s.threadId])).toEqual([[0, 60, "garden"], [60, 120, undefined]]);
  });

  it("closes at the last observed moment on sleep or a clock jump and needs fresh input", () => {
    const { recorder, run, advance } = harness();
    recorder.setEpoch(EPOCH);
    recorder.setAttention(true);
    recorder.input();
    run(20_000);
    advance(3_600_000); // laptop slept: both clocks moved an hour, no ticks
    recorder.tick();
    run(20_000);
    expect(recorder.take()!.segments.map(span)).toEqual([[0, 20]]);
    recorder.input();
    run(10_000);
    advance(5_000, 3_600_000); // wall clock jumped an hour ahead
    recorder.tick();
    run(10_000);
    expect(recorder.take()!.segments.map(span)).toEqual([[3_640, 3_650]]);
  });

  it("closes when attention is lost and checks for suspension before acting on an event", () => {
    const { recorder, run, advance } = harness();
    recorder.setEpoch(EPOCH);
    recorder.setAttention(true);
    recorder.input();
    run(10_000);
    advance(60_000); // frozen tab, then the first event after waking is a blur
    recorder.setAttention(false);
    expect(recorder.take()!.segments.map(span)).toEqual([[0, 10]]);
  });

  it("takes bounded batches, keeps retries stable, and drops everything on a new epoch", () => {
    const { recorder, run } = harness();
    recorder.setEpoch(EPOCH);
    recorder.setAttention(true);
    recorder.input();
    run(30_000);
    const first = recorder.take()!;
    expect(first.segments.map(span)).toEqual([[0, 30]]);
    recorder.requeue(first.epoch, first.segments);
    run(10_000);
    const retried = recorder.take()!;
    expect(retried.segments[0]).toEqual(first.segments[0]); // identical timestamps on retry
    expect(retried.segments.map(span)).toEqual([[0, 30], [30, 40]]);
    recorder.requeue("4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", retried.segments);
    expect(recorder.pendingCount).toBe(0);
    recorder.input();
    run(10_000);
    recorder.setEpoch("4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8");
    expect(recorder.take()).toBeNull();
  });

  it("splits long stretches below the service's segment bound", () => {
    const { recorder, run } = harness();
    recorder.setEpoch(EPOCH);
    recorder.setAttention(true);
    for (let minute = 0; minute < 25; minute += 1) { recorder.input(); run(60_000); }
    const segments = recorder.take()!.segments;
    expect(segments.every(s => s.end - s.start <= 10 * 60_000)).toBe(true);
    expect(segments.reduce((sum, s) => sum + s.end - s.start, 0)).toBe(25 * 60_000);
  });
});

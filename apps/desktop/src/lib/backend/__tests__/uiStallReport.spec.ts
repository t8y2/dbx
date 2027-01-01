import { afterEach, expect, it } from "vitest";
import { installUiStallMonitor } from "../uiStallMonitor";
import { clearStallSamples, recordStallSample, setStallRecording, stallSamples } from "../uiStallReport";

afterEach(() => {
  setStallRecording(false);
  clearStallSamples();
});

it("keeps only recent timings from the enabled window and excludes event text and target names", () => {
  const sample = { source: "long-task" as const, durationMs: 350, startTime: 200, name: "private object", sql: "private statement" };
  recordStallSample(sample);
  expect(stallSamples.value).toHaveLength(0);
  setStallRecording(true, 100);
  recordStallSample({ ...sample, startTime: 99 });
  recordStallSample({ ...sample, durationMs: 249 });
  expect(stallSamples.value).toHaveLength(0);
  for (let i = 0; i <= 100; i++) recordStallSample({ ...sample, durationMs: 350 + i });
  expect(stallSamples.value).toHaveLength(100);
  expect(stallSamples.value[0].durationMs).toBe(351);
  expect(JSON.stringify(stallSamples.value)).not.toContain("private");
  setStallRecording(false);
  recordStallSample({ ...sample, durationMs: 900 });
  expect(stallSamples.value[99].durationMs).toBe(450);
  clearStallSamples();
  expect(stallSamples.value).toHaveLength(0);
});

it("ignores a delayed timer tick spanning a pause and handles a new recording independently", () => {
  setStallRecording(true, 100);
  recordStallSample({ source: "timer-drift", durationMs: 500, startTime: 150 });
  setStallRecording(false);
  setStallRecording(true, 900);
  recordStallSample({ source: "timer-drift", durationMs: 500, startTime: 600 });
  expect(stallSamples.value).toHaveLength(1);
  recordStallSample({ source: "timer-drift", durationMs: 250, startTime: 920 });
  expect(stallSamples.value).toHaveLength(2);
});

it("checks the first active interval immediately and skips hidden windows and long sleep gaps", () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true });
  let now = 0;
  let next!: () => void;
  const waits: number[] = [];
  const samples: number[] = [];
  const stop = installUiStallMonitor({
    doc: doc as unknown as Document,
    now: () => now,
    isEnabled: () => true,
    setTimer: (cb, delay) => {
      next = cb;
      waits.push(delay);
    },
    clearTimer: () => {},
    onStall: (report) => samples.push(report.lagMs),
  });
  try {
    expect(waits).toEqual([100]);
    now = 620;
    next();
    expect(samples).toEqual([520]);
    doc.visibilityState = "hidden";
    now = 1500;
    next();
    doc.visibilityState = "visible";
    now = 2600;
    next();
    now = 40200;
    next();
    expect(samples).toEqual([520]);
  } finally {
    stop();
  }
});

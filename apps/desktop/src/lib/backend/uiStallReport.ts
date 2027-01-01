import { shallowRef } from "vue";
import { UI_STALL_THRESHOLD_MS } from "./uiStallMonitor";

interface StallTiming {
  source: "timer-drift" | "long-task";
  durationMs: number;
}

export const STALL_HISTORY_LIMIT = 100;
export const stallRecording = shallowRef(false);
export const stallSamples = shallowRef<(StallTiming & { observedAt: string })[]>([]);
let startedAt = 0;

export function setStallRecording(enabled: boolean, now = performance.now()) {
  startedAt = now;
  stallRecording.value = enabled;
}

export function clearStallSamples() {
  stallSamples.value = [];
  startedAt = performance.now();
}

export function recordStallSample({ source, durationMs, startTime }: StallTiming & { startTime: number }) {
  // 观察器可能在暂停、重新开始或清空后才送达上一段时间的事件。
  if (!stallRecording.value || startTime < startedAt || durationMs < UI_STALL_THRESHOLD_MS) return;
  const sample = { observedAt: new Date().toISOString(), source, durationMs: Math.round(durationMs) };
  stallSamples.value = [...stallSamples.value.slice(1 - STALL_HISTORY_LIMIT), sample];
}

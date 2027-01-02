import { expect, it } from "vitest";
import { normalizeEditorSettings } from "@/stores/settingsStore";
import { windowDragThresholdReached } from "@/lib/settings/windowDragThreshold";

it("uses the existing four-pixel threshold for old settings and invalid values", () => {
  expect(normalizeEditorSettings({}).windowDragThreshold).toBe(4);
  for (const value of [0, -4, 1.5, NaN, Infinity, 33]) expect(normalizeEditorSettings({ windowDragThreshold: value }).windowDragThreshold).toBe(4);
});
it("starts dragging only when movement on one axis reaches the configured threshold", () => {
  const start = { x: 200, y: 100 };
  for (const n of [1, 4, 8, 32]) {
    const threshold = normalizeEditorSettings({ windowDragThreshold: n }).windowDragThreshold;
    expect(threshold).toBe(n);
    expect(windowDragThresholdReached(start, { clientX: 200 + n - 1, clientY: 101 - n }, threshold)).toBe(false);
    expect(windowDragThresholdReached(start, { clientX: 200 - n, clientY: 100 }, threshold)).toBe(true);
    expect(windowDragThresholdReached(start, { clientX: 200, clientY: 100 + n }, threshold)).toBe(true);
  }
});

it("resets the drag distance from both the appearance tab and the global reset", async () => {
  const source = (await import("@/components/editor/EditorSettingsDialog.vue?raw")).default;
  const reset = source.split("function resetDefaultsForTab(")[1].split("function resetAllDefaults(");
  for (const body of reset) {
    expect(body.match(/editWindowDragThreshold\.value = DEFAULT_EDITOR_SETTINGS\.windowDragThreshold/g)).toHaveLength(1);
  }
});

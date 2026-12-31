import { describe, expect, it } from "vitest";
import {
  HOVER_TOOLTIP_DELAY_DEFAULT,
  HOVER_TOOLTIP_DELAY_MAX,
  HOVER_TOOLTIP_DELAY_MIN,
  SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS,
  TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS,
  TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS,
  normalizeHoverTooltipDelayMs,
  resolveHoverTooltipDelayMs,
} from "@/lib/sidebar/sidebarHoverSettings";
import { DEFAULT_EDITOR_SETTINGS } from "@/stores/settingsStore";
import { editorSettingsDraftChanged, editorSettingsDraftFromSettings, editorSettingsPatchFromDraft } from "@/lib/settings/editorSettingsDraft";
import { parseSettingsTransferFile, serializeSettingsTransfer, transferCategoryForKey } from "@/lib/settings/settingsTransfer";

describe("hoverTooltipDelayMs setting", () => {
  it("defaults to 0 and clamps values to the supported range", () => {
    expect(DEFAULT_EDITOR_SETTINGS.hoverTooltipDelayMs).toBe(HOVER_TOOLTIP_DELAY_DEFAULT);
    expect(normalizeHoverTooltipDelayMs(0)).toBe(HOVER_TOOLTIP_DELAY_MIN);
    expect(normalizeHoverTooltipDelayMs(1000)).toBe(1000);
    expect(normalizeHoverTooltipDelayMs(1500.4)).toBe(1500);
    expect(normalizeHoverTooltipDelayMs(-50)).toBe(HOVER_TOOLTIP_DELAY_MIN);
    expect(normalizeHoverTooltipDelayMs(9999)).toBe(HOVER_TOOLTIP_DELAY_MAX);
    expect(normalizeHoverTooltipDelayMs(Number.NaN)).toBe(HOVER_TOOLTIP_DELAY_DEFAULT);
    expect(normalizeHoverTooltipDelayMs("1000")).toBe(HOVER_TOOLTIP_DELAY_DEFAULT);
  });

  it("resolves monotonic delays across sidebar, toolbar, and tab surfaces", () => {
    const cases: Array<[configured: unknown, baseline: number, expected: number]> = [
      [0, SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 0],
      [100, SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 100],
      [1200, SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 1200],
      [0, TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS, 250],
      [100, TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS, 250],
      [250, TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS, 250],
      [1200, TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS, 1200],
      [0, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 300],
      [100, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 300],
      [299, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 300],
      [300, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 300],
      [1200, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 1200],
      [9999, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, HOVER_TOOLTIP_DELAY_MAX],
      [Number.NaN, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS, 300],
    ];

    for (const [configured, baseline, expected] of cases) {
      expect(resolveHoverTooltipDelayMs(configured, baseline)).toBe(expected);
    }

    for (const baseline of [SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS, TOOLBAR_CONNECTION_TOOLTIP_DEFAULT_DELAY_MS, TAB_HOVER_TOOLTIP_DEFAULT_DELAY_MS]) {
      const resolved = [0, 100, 250, 300, 1200, 3000].map((delay) => resolveHoverTooltipDelayMs(delay, baseline));
      for (let i = 1; i < resolved.length; i += 1) {
        expect(resolved[i]).toBeGreaterThanOrEqual(resolved[i - 1]!);
      }
    }
  });

  it("tracks draft changes and round-trips through settings transfer under navigation", () => {
    expect(transferCategoryForKey("hoverTooltipDelayMs")).toBe("navigation");

    const baseDraft = editorSettingsDraftFromSettings(DEFAULT_EDITOR_SETTINGS);
    const updated = { ...DEFAULT_EDITOR_SETTINGS, hoverTooltipDelayMs: 1200 };
    const updatedDraft = editorSettingsDraftFromSettings(updated);
    expect(editorSettingsDraftChanged(updatedDraft, baseDraft)).toBe(true);
    expect(editorSettingsPatchFromDraft({ ...baseDraft, hoverTooltipDelayMs: 9999 }, baseDraft)).toEqual({ hoverTooltipDelayMs: HOVER_TOOLTIP_DELAY_MAX });

    const parsed = parseSettingsTransferFile(serializeSettingsTransfer(updated));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.editorSettings.hoverTooltipDelayMs).toBe(1200);
    }

    for (const invalid of [-1, 3001, 500.5, "1000", null]) {
      const malformed = JSON.stringify({
        version: 1,
        settings: { editor: { hoverTooltipDelayMs: invalid } },
      });
      expect(parseSettingsTransferFile(malformed).ok).toBe(false);
    }
  });
});

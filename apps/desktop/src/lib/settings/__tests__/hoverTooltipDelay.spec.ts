import { describe, expect, it } from "vitest";
import { HOVER_TOOLTIP_DELAY_DEFAULT, HOVER_TOOLTIP_DELAY_MAX, HOVER_TOOLTIP_DELAY_MIN, normalizeHoverTooltipDelayMs } from "@/lib/sidebar/sidebarHoverSettings";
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

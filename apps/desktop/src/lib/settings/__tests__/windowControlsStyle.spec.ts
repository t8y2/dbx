import { describe, expect, it } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, normalizeWindowControlsStyle } from "@/stores/settingsStore";
import { parseSettingsTransferFile, serializeSettingsTransfer, transferCategoryForKey } from "@/lib/settings/settingsTransfer";
import { editorSettingsDraftChanged, editorSettingsDraftFromSettings } from "@/lib/settings/editorSettingsDraft";

describe("windowControlsStyle setting", () => {
  it("defaults to native and normalizes unknown values to native", () => {
    expect(DEFAULT_EDITOR_SETTINGS.windowControlsStyle).toBe("native");
    expect(normalizeWindowControlsStyle("traffic-lights")).toBe("traffic-lights");
    expect(normalizeWindowControlsStyle("native")).toBe("native");
    expect(normalizeWindowControlsStyle("invalid")).toBe("native");
    expect(normalizeWindowControlsStyle(undefined)).toBe("native");
  });

  it("detects draft changes and round-trips through settings transfer under appearance", () => {
    expect(transferCategoryForKey("windowControlsStyle")).toBe("appearance");

    const updated = { ...DEFAULT_EDITOR_SETTINGS, windowControlsStyle: "traffic-lights" as const };
    const baseDraft = editorSettingsDraftFromSettings(DEFAULT_EDITOR_SETTINGS);
    const updatedDraft = editorSettingsDraftFromSettings(updated);
    expect(editorSettingsDraftChanged(updatedDraft, baseDraft)).toBe(true);
    expect(editorSettingsDraftChanged(updatedDraft, { ...updatedDraft })).toBe(false);

    const exported = serializeSettingsTransfer(updated);
    const parsed = parseSettingsTransferFile(exported);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.editorSettings.windowControlsStyle).toBe("traffic-lights");
    }

    const malformed = JSON.stringify({
      version: 1,
      settings: { editor: { windowControlsStyle: "macos" } },
    });
    const rejected = parseSettingsTransferFile(malformed);
    expect(rejected.ok).toBe(false);
  });
});

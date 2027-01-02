import { describe, expect, it } from "vitest";
import { displayedWindowControlsStyle } from "@/lib/app/linuxTitleBar";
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

it("retains the Linux window manager setting through drafts and transfer", () => {
  const updated = { ...DEFAULT_EDITOR_SETTINGS, windowControlsStyle: "linux-system" as const };
  expect(normalizeWindowControlsStyle(updated.windowControlsStyle)).toBe("linux-system");
  expect(editorSettingsDraftFromSettings(updated).windowControlsStyle).toBe("linux-system");
  const parsed = parseSettingsTransferFile(serializeSettingsTransfer(updated));
  expect(parsed.ok && parsed.value.editorSettings.windowControlsStyle).toBe("linux-system");
  if (!parsed.ok) return;
  const preference = parsed.value.editorSettings.windowControlsStyle!;
  expect(displayedWindowControlsStyle(preference, "linux")).toBe("linux-system");
  expect(displayedWindowControlsStyle(preference, "windows")).toBe("native");
  expect(displayedWindowControlsStyle(preference, "macos")).toBe("native");
  expect(displayedWindowControlsStyle("traffic-lights", "windows")).toBe("traffic-lights");
  expect(parsed.value.editorSettings.windowControlsStyle).toBe("linux-system");
});

it("serializes decoration changes and keeps working controls if the compositor rejects a change", async () => {
  const { nativeLinuxTitleBar, createDecorationQueue } = await import("@/lib/app/linuxTitleBar");
  const calls: boolean[] = [];
  const failures: unknown[] = [];
  const change = createDecorationQueue(
    async (enabled) => {
      calls.push(enabled);
      if (calls.length === 1) throw new Error("not supported");
      return enabled;
    },
    (error) => failures.push(error),
  );
  await change(true);
  expect(nativeLinuxTitleBar.value).toBe(false);
  await Promise.all([change(true), change(false)]);
  expect(calls).toEqual([true, true, false]);
  expect(nativeLinuxTitleBar.value).toBe(false);
  expect(failures).toHaveLength(1);
});

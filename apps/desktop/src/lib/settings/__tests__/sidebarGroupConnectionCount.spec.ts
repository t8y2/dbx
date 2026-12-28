import { describe, expect, it } from "vitest";
import { DEFAULT_EDITOR_SETTINGS, normalizeEditorSettings } from "@/stores/settingsStore";
import { sidebarGroupConnectionCountLabel } from "@/lib/sidebar/connectionGroupCounts";

const GROUP_IDS = ["conn-1", "conn-2", "conn-3"];
const CONNECTED = new Set(["conn-1"]);

describe("sidebar group connection count setting", () => {
  it("keeps the shipped default for an old settings blob without the field", () => {
    const normalized = normalizeEditorSettings({ restoreSqlFromSourcePasteEnabled: true });

    expect(normalized.sidebarShowGroupConnectionCounts).toBe(DEFAULT_EDITOR_SETTINGS.sidebarShowGroupConnectionCounts);
    expect(normalized.sidebarShowGroupConnectionCounts).toBe(true);
  });

  it("keeps the shipped default for empty settings", () => {
    expect(normalizeEditorSettings({}).sidebarShowGroupConnectionCounts).toBe(true);
  });

  it("still honors explicit on and off values", () => {
    expect(normalizeEditorSettings({ sidebarShowGroupConnectionCounts: false }).sidebarShowGroupConnectionCounts).toBe(false);
    expect(normalizeEditorSettings({ sidebarShowGroupConnectionCounts: true }).sidebarShowGroupConnectionCounts).toBe(true);
  });

  it("renders connected/total on a group row once that setting is normalized on", () => {
    const settings = normalizeEditorSettings({});

    expect(sidebarGroupConnectionCountLabel("connection-group", settings.sidebarShowGroupConnectionCounts, GROUP_IDS, CONNECTED)).toBe("1/3");
    expect(sidebarGroupConnectionCountLabel("connection", settings.sidebarShowGroupConnectionCounts, GROUP_IDS, CONNECTED)).toBeUndefined();
    expect(sidebarGroupConnectionCountLabel("connection-group", false, GROUP_IDS, CONNECTED)).toBeUndefined();
  });
});

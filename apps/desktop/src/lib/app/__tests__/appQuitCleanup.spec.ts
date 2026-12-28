import { describe, expect, it, vi } from "vitest";
import { disconnectConnectionsBeforeQuit } from "@/lib/app/appQuitCleanup";
import { DEFAULT_EDITOR_SETTINGS } from "@/stores/settingsStore";
import { editorSettingsDraftChanged, editorSettingsDraftFromSettings } from "@/lib/settings/editorSettingsDraft";
import { parseSettingsTransferFile, serializeSettingsTransfer, transferCategoryForKey } from "@/lib/settings/settingsTransfer";

describe("disconnectConnectionsBeforeQuit", () => {
  it("does nothing when disabled or when there are no active connections", async () => {
    const disconnect = vi.fn(async () => undefined);
    await disconnectConnectionsBeforeQuit({ enabled: false, connectionIds: ["c1", "c2"], disconnect });
    await disconnectConnectionsBeforeQuit({ enabled: true, connectionIds: [], disconnect });
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("disconnects deduplicated active connections and isolates errors", async () => {
    const called: string[] = [];
    const disconnect = vi.fn(async (id: string) => {
      called.push(id);
      if (id === "c2") throw new Error("network down");
    });

    await disconnectConnectionsBeforeQuit({
      enabled: true,
      connectionIds: ["c1", "c2", "c1", "  ", "c3"],
      disconnect,
      timeoutMs: 1_000,
    });

    expect(called).toEqual(["c1", "c2", "c3"]);
  });

  it("resolves after the bounded timeout if a disconnect hangs", async () => {
    const never = new Promise<void>(() => {});
    const disconnect = vi.fn(() => never);
    const start = Date.now();

    await disconnectConnectionsBeforeQuit({
      enabled: true,
      connectionIds: ["stuck-conn"],
      disconnect,
      timeoutMs: 30,
    });

    expect(disconnect).toHaveBeenCalledWith("stuck-conn");
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("defaults to false and round-trips through draft and settings transfer", () => {
    expect(DEFAULT_EDITOR_SETTINGS.disconnectConnectionsOnExit).toBe(false);
    expect(transferCategoryForKey("disconnectConnectionsOnExit")).toBe("appearance");

    const updated = { ...DEFAULT_EDITOR_SETTINGS, disconnectConnectionsOnExit: true };
    const baseDraft = editorSettingsDraftFromSettings(DEFAULT_EDITOR_SETTINGS);
    const updatedDraft = editorSettingsDraftFromSettings(updated);
    expect(editorSettingsDraftChanged(updatedDraft, baseDraft)).toBe(true);

    const parsed = parseSettingsTransferFile(serializeSettingsTransfer(updated));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.editorSettings.disconnectConnectionsOnExit).toBe(true);
    }

    const malformed = JSON.stringify({
      version: 1,
      settings: { editor: { disconnectConnectionsOnExit: "yes" } },
    });
    expect(parseSettingsTransferFile(malformed).ok).toBe(false);
  });
});

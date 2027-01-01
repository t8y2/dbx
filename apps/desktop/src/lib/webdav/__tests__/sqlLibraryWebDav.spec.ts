import { expect, it } from "vitest";
import type { SyncSnapshotCatalog } from "@/lib/backend/api";
import { libraryCredentialsReady, inspectLibraryTransfer, validLibraryTarget, libraryTarget, librarySelection, libraryTransferReady } from "../sqlLibraryWebDav";
const config = { endpoint: "https://example.org", username: "demo", remotePath: "backup.json" };
const selection = librarySelection({ savedSqlFiles: [{ id: "one", label: "sample" }], savedSqlFolders: [{ id: "folder", label: "demo" }] });
it("checks the saved account before a named transfer and permits anonymous endpoints", async () => {
  const missing = async () => ({ hasSavedPassword: false });
  expect(await libraryCredentialsReady(config, missing)).toBe(false);
  expect(await libraryCredentialsReady(config, async () => ({ hasSavedPassword: true }))).toBe(true);
  expect(await libraryCredentialsReady({ ...config, username: undefined }, missing)).toBe(true);
});

it("isolates SQL library uploads and never defaults missing categories to all", () => {
  expect(libraryTarget(config).remotePath).toBe("backup.json.sql-library.json");
  expect(config.remotePath).toBe("backup.json");
  expect(selection).toEqual({
    connections: [],
    connectionSecrets: [],
    tunnelProfiles: [],
    tunnelSecrets: [],
    desktopSettings: [],
    editorSettings: [],
    aiConfigs: [],
    pluginUiStorage: [],
    sidebarLayout: false,
    pinnedTreeNodeIds: false,
    includeSecrets: false,
    syncCredentials: false,
    savedSqlFiles: ["one"],
    savedSqlFolders: ["folder"],
  });
});
it("rejects changed destinations, affected open files and empty exports", () => {
  const target = libraryTarget(config);
  expect(libraryTransferReady(config, target, selection, new Set(["other"]))).toBe(true);
  expect(libraryTransferReady(config, target, selection, new Set(["one"]))).toBe(false);
  expect(libraryTransferReady({ ...config, username: "another" }, target, selection, new Set())).toBe(false);
  expect(libraryTransferReady(config, target, { ...selection, savedSqlFiles: [] }, new Set())).toBe(false);
  expect(libraryTransferReady(null, target, selection, new Set())).toBe(false);
});

const remote: SyncSnapshotCatalog = {
  sqlLibraryRevision: { kind: "present", etag: '"one"', digest: "a".repeat(64) },
  exportedAt: "a",
  appVersion: "1",
  hasEncryptedSecrets: false,
  hasPinnedTreeNodeIds: false,
  hasSidebarLayout: false,
  savedSqlFiles: [{ id: "old", label: "one" }],
  savedSqlFolders: [],
  connections: [],
  connectionSecrets: [],
  tunnelProfiles: [],
  tunnelSecrets: [],
  desktopSettings: [],
  editorSettings: [],
  aiConfigs: [],
  aiConfigsLocked: false,
  pluginUiStorage: [],
  pluginUiStorageLocked: false,
};
const local = async () => ({ savedSqlFiles: [{ id: "local", label: "my file" }], savedSqlFolders: [] });
it("rejects paths that can address the full backup or a different host", () => {
  expect(validLibraryTarget(config)).toBe(true);
  for (const remotePath of ["backup.json?x", "backup.json#x", "https://example.com/backup", "/https://example.org/foo", "bad\\path"]) {
    expect(validLibraryTarget({ ...config, remotePath })).toBe(false);
  }
});
it("permits a missing SQL snapshot only for a first upload", async () => {
  const missing = async (): Promise<SyncSnapshotCatalog> => ({ ...remote, savedSqlFiles: [], sqlLibraryRevision: { kind: "missing" } });
  const upload = await inspectLibraryTransfer(true, missing, local);
  expect(upload.selection.savedSqlFiles).toEqual(["local"]);
  await expect(inspectLibraryTransfer(false, missing, local)).rejects.toThrow("Missing");
  await expect(
    inspectLibraryTransfer(
      true,
      async () => {
        throw new Error("WebDAV download failed with HTTP 404 Not Found");
      },
      local,
    ),
  ).rejects.toThrow("404");
  await expect(inspectLibraryTransfer(true, async () => ({ ...remote, sqlLibraryRevision: undefined }), local)).rejects.toThrow("validator");
  await expect(
    inspectLibraryTransfer(
      true,
      async () => {
        throw new Error("WebDAV download failed with HTTP 403 Forbidden");
      },
      local,
    ),
  ).rejects.toThrow("403");
  await expect(inspectLibraryTransfer(true, async () => ({ ...remote, desktopSettings: [{ id: "x", label: "setting" }] }), local)).rejects.toThrow("SQL-only");
  await expect(inspectLibraryTransfer(true, async () => ({ ...remote, hasEncryptedSecrets: true }), local)).rejects.toThrow("SQL-only");
});
it("detects creation, removal and remote changes during upload and download confirmation", async () => {
  for (const upload of [true, false]) {
    const read = (snapshot: SyncSnapshotCatalog) => inspectLibraryTransfer(upload, async () => snapshot, local);
    const before = await read(remote);
    expect(before.selection.savedSqlFiles).toEqual(upload ? ["local"] : ["old"]);
    expect((await read({ ...remote, exportedAt: "b" })).revision).not.toBe(before.revision);
    expect((await read({ ...remote, savedSqlFiles: [{ id: "old", label: "renamed" }] })).revision).not.toBe(before.revision);
    expect((await read({ ...remote })).revision).toBe(before.revision);
    if (upload) {
      const missing = await inspectLibraryTransfer(true, async () => ({ ...remote, sqlLibraryRevision: { kind: "missing" } }), local);
      expect(missing.revision).not.toBe(before.revision);
    }
  }
});

it("rejects overwriting a snapshot without a strong validator but permits verified reads", async () => {
  const inspect = async (): Promise<SyncSnapshotCatalog> => ({ ...remote, sqlLibraryRevision: { kind: "present", etag: null, digest: "a".repeat(64) } });
  await expect(inspectLibraryTransfer(true, inspect, local)).rejects.toThrow("validator");
  expect((await inspectLibraryTransfer(false, inspect, local)).selection.savedSqlFiles).toEqual(["old"]);
});

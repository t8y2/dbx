import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { effectScope } from "vue";
import { useSqlLibraryWebDav } from "../useSqlLibraryWebDav";
const mocks = vi.hoisted(() => ({
  config: { endpoint: "https://example.invalid", remotePath: "backup.json", username: "demo" },
  toast: vi.fn(),
  reload: vi.fn(),
  status: vi.fn(),
  inspect: vi.fn(),
  local: vi.fn(),
  upload: vi.fn(),
  download: vi.fn(),
  tabs: [] as { savedSqlId: string; dirty: boolean }[],
}));
vi.mock("@/lib/backend/api", () => ({ webdavPasswordStatus: mocks.status, cloudSyncLocalCatalog: mocks.local, webdavSyncInspect: mocks.inspect, webdavSyncUpload: mocks.upload, webdavSyncDownload: mocks.download }));
vi.mock("@/lib/webdav/webdavAutoUploadConfig", async (load) => ({ ...(await load<typeof import("@/lib/webdav/webdavAutoUploadConfig")>()), readWebDavAutoUploadConfig: () => ({ webDavConfig: mocks.config }) }));
vi.mock("@/stores/queryStore", () => ({ useQueryStore: () => ({ tabs: mocks.tabs, isTabDirty: (tab: { dirty: boolean }) => tab.dirty }) }));
vi.mock("@/stores/savedSqlStore", () => ({ useSavedSqlStore: () => ({ version: 1, reloadFromStorage: mocks.reload }) }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: {} }) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

const path = "backup.json.sql-library.json";
const remoteRevision = { kind: "present", etag: '"one"', digest: "a".repeat(64) };
const catalog = { sqlLibraryRevision: remoteRevision, exportedAt: "now", savedSqlFiles: [{ id: "sql" }], savedSqlFolders: [], connections: [], connectionSecrets: [], tunnelProfiles: [], tunnelSecrets: [], desktopSettings: [], editorSettings: [], aiConfigs: [], pluginUiStorage: [] };
let scope: ReturnType<typeof effectScope>;
let menu: ReturnType<typeof useSqlLibraryWebDav>;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.tabs.length = 0;
  mocks.status.mockResolvedValue({ hasSavedPassword: true });
  mocks.inspect.mockResolvedValue(catalog);
  mocks.local.mockResolvedValue(catalog);
  mocks.download.mockResolvedValue({ summary: { bytes: 8, remotePath: path } });
  mocks.upload.mockResolvedValue({ bytes: 8, remotePath: path });
  scope = effectScope();
  menu = scope.run(useSqlLibraryWebDav)!;
});
afterEach(() => scope.stop());
it.each([true, false])("checks affected editor tabs again on acceptance (upload %s)", async (upload) => {
  await menu.prepareLibrarySync(upload);
  expect(menu.librarySyncPlan.value?.config.remotePath).toBe(path);
  mocks.tabs.push({ savedSqlId: "sql", dirty: upload });
  await menu.confirmLibrarySync();
  expect(mocks.toast).toHaveBeenCalledWith("sqlLibrary.webdavBlocked", 5000);
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
  expect(menu.librarySyncBusy.value).toBe(false);
});
it.each([true, false])("uses only the separate library path and reloads only on successful download (upload %s)", async (upload) => {
  if (upload) mocks.tabs.push({ savedSqlId: "sql", dirty: false });
  await menu.prepareLibrarySync(upload);
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
  await menu.confirmLibrarySync();
  expect(mocks.inspect).toHaveBeenCalledTimes(2);
  expect(mocks.inspect).toHaveBeenCalledWith(expect.objectContaining({ remotePath: path }), undefined, true);
  expect((upload ? mocks.upload : mocks.download).mock.calls[0].slice(-1)).toEqual([remoteRevision]);
  expect((upload ? mocks.upload : mocks.download).mock.calls[0][0].remotePath).toBe(path);
  expect(mocks.reload).toHaveBeenCalledTimes(upload ? 0 : 1);
  expect(menu.librarySyncPlan.value).toBeNull();
});
it("explains the exact path on failure without modifying the settings snapshot", async () => {
  mocks.inspect.mockRejectedValueOnce(new Error("WebDAV download failed with HTTP 404"));
  await menu.prepareLibrarySync(false);
  expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining(path), 5000);
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.config.remotePath).toBe("backup.json");
});
it.each([true, false])("requires a saved account before inspection and again on acceptance (early %s)", async (early) => {
  if (!early) await menu.prepareLibrarySync(true);
  mocks.status.mockResolvedValueOnce({ hasSavedPassword: false });
  if (early) await menu.prepareLibrarySync(true);
  else await menu.confirmLibrarySync();
  expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("settings.syncRememberWebDavPassword"), 5000);
  expect(mocks.inspect).toHaveBeenCalledTimes(early ? 0 : 1);
  expect(mocks.upload).not.toHaveBeenCalled();
});
it("does not start a download after the requesting panel was removed", async () => {
  await menu.prepareLibrarySync(false);
  mocks.inspect.mockImplementationOnce(async () => {
    scope.stop();
    return catalog;
  });
  await menu.confirmLibrarySync();
  expect(mocks.download).not.toHaveBeenCalled();
});

it.each([true, false])("blocks content-only changes between inspection and confirmation (upload %s)", async (upload) => {
  await menu.prepareLibrarySync(upload);
  mocks.inspect.mockResolvedValueOnce({ ...catalog, sqlLibraryRevision: { ...remoteRevision, digest: "b".repeat(64) } });
  await menu.confirmLibrarySync();
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith("sqlLibrary.webdavBlocked", 5000);
});
it("sends the confirmed missing revision during first upload", async () => {
  mocks.inspect.mockResolvedValue({ ...catalog, savedSqlFiles: [], sqlLibraryRevision: { kind: "missing" } });
  await menu.prepareLibrarySync(true);
  await menu.confirmLibrarySync();
  expect(mocks.upload.mock.calls[0][5]).toEqual({ kind: "missing" });
});
it.each([true, false])("does not apply or report success when the server rejects the final transfer (upload %s)", async (upload) => {
  (upload ? mocks.upload : mocks.download).mockRejectedValueOnce(new Error("HTTP 412"));
  await menu.prepareLibrarySync(upload);
  await menu.confirmLibrarySync();
  expect(mocks.reload).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("sqlLibrary.webdavFailed"), 5000);
  expect(menu.librarySyncBusy.value).toBe(false);
  expect(menu.librarySyncPlan.value).toBeNull();
});

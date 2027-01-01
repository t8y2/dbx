import { libraryCredentialsReady, libraryTarget, validLibraryTarget, inspectLibraryTransfer, libraryTransferReady } from "@/lib/webdav/sqlLibraryWebDav";
import { readWebDavAutoUploadConfig } from "@/lib/webdav/webdavAutoUploadConfig";
import { webdavPasswordStatus, cloudSyncLocalCatalog, webdavSyncInspect, webdavSyncUpload, webdavSyncDownload, type WebDavConfig } from "@/lib/backend/api";
import { ref, onScopeDispose } from "vue";
import { useI18n } from "vue-i18n";
import { useToast } from "@/composables/useToast";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";

type LibrarySyncPlan = Awaited<ReturnType<typeof inspectLibraryTransfer>> & { upload: boolean; config: WebDavConfig; localVersion: number };

export function useSqlLibraryWebDav() {
  const { t } = useI18n();
  const { toast } = useToast();
  const savedSqlStore = useSavedSqlStore();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });
  function guidance(key: string, path?: string) {
    // Menu snapshots intentionally exclude the rest of the Settings backup.
    // Name the separate path even when a first download returns 404.
    return [t(key), path ?? "*.sql-library.json"].join(" · ");
  }
  const librarySyncBusy = ref(false);
  const librarySyncPlan = ref<LibrarySyncPlan | null>(null);
  async function checkLibraryAccount(config: WebDavConfig) {
    const ready = await libraryCredentialsReady(config, webdavPasswordStatus);
    if (disposed) return false;
    if (ready) return true;
    toast([guidance("sqlLibrary.webdavConfigure", config.remotePath), t("settings.syncRememberWebDavPassword")].join(" · "), 5000);
    return false;
  }
  async function prepareLibrarySync(upload: boolean) {
    if (librarySyncBusy.value || librarySyncPlan.value) return;
    const config = readWebDavAutoUploadConfig().webDavConfig;
    if (!config || !validLibraryTarget(config)) {
      toast(guidance("sqlLibrary.webdavConfigure"), 4000);
      return;
    }
    const target = libraryTarget(config);
    const localVersion = savedSqlStore.version;
    librarySyncBusy.value = true;
    try {
      if (!(await checkLibraryAccount(target))) return;
      const { selection, revision, remoteRevision } = await inspectLibraryTransfer(
        upload,
        () => webdavSyncInspect(target, undefined, true),
        () => cloudSyncLocalCatalog(settingsStore.editorSettings),
      );
      if (disposed) return;
      if (!selection.savedSqlFiles?.length) {
        toast(guidance("sqlLibrary.webdavEmpty", target.remotePath), 4000);
        return;
      }
      if (localVersion !== savedSqlStore.version || !libraryTransferReady(readWebDavAutoUploadConfig().webDavConfig, target, selection, new Set())) {
        toast(t("sqlLibrary.webdavBlocked"), 5000);
        return;
      }
      librarySyncPlan.value = { upload, config: target, selection, revision, remoteRevision, localVersion };
    } catch {
      if (!disposed) toast(guidance("sqlLibrary.webdavFailed", target.remotePath), 5000);
    } finally {
      librarySyncBusy.value = false;
    }
  }

  async function confirmLibrarySync() {
    const plan = librarySyncPlan.value;
    if (!plan || librarySyncBusy.value) return;
    librarySyncPlan.value = null;
    librarySyncBusy.value = true;
    try {
      const { upload, config, selection } = plan;
      if (savedSqlStore.version !== plan.localVersion || !libraryTransferReady(readWebDavAutoUploadConfig().webDavConfig, config, selection, new Set())) {
        toast(t("sqlLibrary.webdavBlocked"), 5000);
        return;
      }
      if (!(await checkLibraryAccount(config))) return;
      const { revision } = await inspectLibraryTransfer(
        upload,
        () => webdavSyncInspect(config, undefined, true),
        () => cloudSyncLocalCatalog(settingsStore.editorSettings),
      );
      if (disposed) return;
      const openFiles = new Set(queryStore.tabs.filter((tab) => !upload || queryStore.isTabDirty(tab)).map((tab) => tab.savedSqlId ?? ""));
      if (savedSqlStore.version !== plan.localVersion || revision !== plan.revision || !libraryTransferReady(readWebDavAutoUploadConfig().webDavConfig, config, selection, openFiles)) {
        toast(t("sqlLibrary.webdavBlocked"), 5000);
        return;
      }
      const result = upload ? await webdavSyncUpload(config, undefined, undefined, false, selection, plan.remoteRevision) : (await webdavSyncDownload(config, undefined, false, selection, plan.remoteRevision)).summary;
      if (!upload) await savedSqlStore.reloadFromStorage();
      toast(t(upload ? "settings.syncUploadSuccess" : "settings.syncDownloadSuccess", { bytes: result.bytes, path: result.remotePath }), 3000);
    } catch {
      if (!disposed) toast(guidance("sqlLibrary.webdavFailed", plan.config.remotePath), 5000);
    } finally {
      librarySyncBusy.value = false;
    }
  }

  return { librarySyncBusy, librarySyncPlan, prepareLibrarySync, confirmLibrarySync };
}

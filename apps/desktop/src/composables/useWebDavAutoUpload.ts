import { webdavSyncSecretsStatus, webdavSyncUpload, type WebDavConfig } from "@/lib/backend/api";
import { useFileSnapshotAutoUpload } from "@/composables/useFileSnapshotAutoUpload";
import { readWebDavAutoUploadConfig, readWebDavBackupSelection, readWebDavLastUploadAt, recordWebDavSyncSuccess, webDavSyncTarget, writeWebDavLastUploadAt, WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS } from "@/lib/webdav/webdavAutoUploadConfig";

export function useWebDavAutoUpload() {
  const { schedule, runAutoUpload } = useFileSnapshotAutoUpload<WebDavConfig>({
    logTag: "webdav",
    storageKeys: WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS,
    configChangedEvent: WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
    readConfig: () => {
      const config = readWebDavAutoUploadConfig();
      return { enabled: config.enabled, intervalMinutes: config.intervalMinutes, target: config.webDavConfig };
    },
    targetKey: webDavSyncTarget,
    readLastUploadAt: readWebDavLastUploadAt,
    writeLastUploadAt: writeWebDavLastUploadAt,
    readSelection: readWebDavBackupSelection,
    recordSuccess: (config) => {
      recordWebDavSyncSuccess(config);
    },
    secretsStatus: webdavSyncSecretsStatus,
    upload: async (config, editorSettings, includeSecrets, selection) => {
      const summary = await webdavSyncUpload(config, editorSettings, undefined, includeSecrets, selection);
      return { bytes: summary.bytes, remotePath: summary.remotePath, exportedAt: summary.exportedAt };
    },
  });

  return {
    scheduleWebDavAutoUpload: schedule,
    runWebDavAutoUpload: runAutoUpload,
  };
}

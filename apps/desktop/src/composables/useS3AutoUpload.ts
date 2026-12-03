import { s3SyncUpload, webdavSyncSecretsStatus, type S3Config } from "@/lib/backend/api";
import { useFileSnapshotAutoUpload } from "@/composables/useFileSnapshotAutoUpload";
import { readS3AutoUploadConfig, readS3BackupSelection, readS3LastUploadAt, recordS3SyncSuccess, s3SyncTarget, writeS3LastUploadAt, S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT, S3_AUTO_UPLOAD_STORAGE_KEYS } from "@/lib/s3/s3AutoUploadConfig";

export function useS3AutoUpload() {
  const { schedule, runAutoUpload } = useFileSnapshotAutoUpload<S3Config>({
    logTag: "s3",
    storageKeys: S3_AUTO_UPLOAD_STORAGE_KEYS,
    configChangedEvent: S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
    readConfig: () => {
      const config = readS3AutoUploadConfig();
      return { enabled: config.enabled, intervalMinutes: config.intervalMinutes, target: config.s3Config };
    },
    targetKey: s3SyncTarget,
    readLastUploadAt: readS3LastUploadAt,
    writeLastUploadAt: writeS3LastUploadAt,
    readSelection: readS3BackupSelection,
    recordSuccess: (config) => {
      recordS3SyncSuccess(config);
    },
    secretsStatus: webdavSyncSecretsStatus,
    upload: async (config, editorSettings, includeSecrets, selection) => {
      const summary = await s3SyncUpload(config, editorSettings, undefined, includeSecrets, selection);
      return { bytes: summary.bytes, bucket: summary.bucket, objectKey: summary.objectKey, exportedAt: summary.exportedAt };
    },
  });

  return {
    scheduleS3AutoUpload: schedule,
    runS3AutoUpload: runAutoUpload,
  };
}

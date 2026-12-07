import type { S3Config, SyncSelection } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { readBackupSelection, readLastSuccessfulSync, readLastUploadAt, recordSyncSuccess, writeBackupSelection, writeLastUploadAt, type FileSyncTargetStateKeys } from "@/lib/cloudSync/fileSyncTargetState";
import { DEFAULT_WEB_DAV_REMOTE_PATH, normalizedWebDavAutoUploadInterval } from "@/lib/webdav/webdavAutoUploadConfig";

export const S3_FIELD_STORAGE_KEYS = {
  endpoint: "dbx-s3-endpoint",
  region: "dbx-s3-region",
  bucket: "dbx-s3-bucket",
  accessKeyId: "dbx-s3-access-key-id",
  objectKey: "dbx-s3-object-key",
  forcePathStyle: "dbx-s3-force-path-style",
  rememberSecret: "dbx-s3-remember-secret",
  autoUploadEnabled: "dbx-s3-auto-upload-enabled",
  autoUploadIntervalMinutes: "dbx-s3-auto-upload-interval-minutes",
} as const;

export const S3_LAST_SUCCESSFUL_SYNC_STORAGE_KEY = "dbx-s3-last-successful-sync";
export const S3_SYNC_SUCCESS_EVENT = "dbx:s3-sync-succeeded";
export const S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT = "dbx:s3-auto-upload-config-changed";
const S3_TARGET_STATE_KEYS: FileSyncTargetStateKeys = {
  lastSuccessfulSync: S3_LAST_SUCCESSFUL_SYNC_STORAGE_KEY,
  lastUploadAt: "dbx-s3-last-upload-at",
  backupSelection: "dbx-s3-backup-selection",
  syncSuccessEvent: S3_SYNC_SUCCESS_EVENT,
  configChangedEvent: S3_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
};

export const S3_AUTO_UPLOAD_STORAGE_KEYS = [
  S3_FIELD_STORAGE_KEYS.endpoint,
  S3_FIELD_STORAGE_KEYS.region,
  S3_FIELD_STORAGE_KEYS.bucket,
  S3_FIELD_STORAGE_KEYS.accessKeyId,
  S3_FIELD_STORAGE_KEYS.objectKey,
  S3_FIELD_STORAGE_KEYS.forcePathStyle,
  S3_FIELD_STORAGE_KEYS.autoUploadEnabled,
  S3_FIELD_STORAGE_KEYS.autoUploadIntervalMinutes,
  S3_TARGET_STATE_KEYS.backupSelection,
  S3_TARGET_STATE_KEYS.lastUploadAt,
] as const;

/** S3 snapshots use the same default object layout as WebDAV snapshots. */
export const DEFAULT_S3_OBJECT_KEY = DEFAULT_WEB_DAV_REMOTE_PATH;

export interface S3AutoUploadConfig {
  enabled: boolean;
  intervalMinutes: number;
  s3Config: S3Config | null;
}

export function s3SyncTarget(config: S3Config): string {
  return JSON.stringify({
    endpoint: config.endpoint?.trim() || "",
    region: config.region?.trim() || "",
    bucket: config.bucket.trim(),
    accessKeyId: config.accessKeyId.trim(),
    objectKey: config.objectKey?.trim() || DEFAULT_S3_OBJECT_KEY,
    forcePathStyle: Boolean(config.forcePathStyle),
  });
}

export function readS3AutoUploadConfig(): S3AutoUploadConfig {
  const bucket = safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.bucket)?.trim() || "";
  const accessKeyId = safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.accessKeyId)?.trim() || "";
  const endpoint = safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.endpoint)?.trim() || "";
  const region = safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.region)?.trim() || "";
  const objectKey = safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.objectKey)?.trim() || DEFAULT_S3_OBJECT_KEY;

  return {
    enabled: safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.autoUploadEnabled) === "true",
    intervalMinutes: normalizedWebDavAutoUploadInterval(safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.autoUploadIntervalMinutes)),
    s3Config:
      bucket && accessKeyId
        ? {
            endpoint: endpoint || undefined,
            region: region || undefined,
            bucket,
            accessKeyId,
            objectKey,
            forcePathStyle: safeLocalStorageGet(S3_FIELD_STORAGE_KEYS.forcePathStyle) === "true",
          }
        : null,
  };
}

export function writeS3AutoUploadFields(config: S3Config, autoUpload: { enabled: boolean; intervalMinutes: unknown }) {
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.endpoint, config.endpoint?.trim() || "");
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.region, config.region?.trim() || "");
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.bucket, config.bucket.trim());
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.accessKeyId, config.accessKeyId.trim());
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.objectKey, config.objectKey?.trim() || DEFAULT_S3_OBJECT_KEY);
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.forcePathStyle, String(Boolean(config.forcePathStyle)));
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.autoUploadEnabled, String(autoUpload.enabled));
  safeLocalStorageSet(S3_FIELD_STORAGE_KEYS.autoUploadIntervalMinutes, String(normalizedWebDavAutoUploadInterval(autoUpload.intervalMinutes)));
}

export function readS3LastSuccessfulSync(config: S3Config): string | null {
  return readLastSuccessfulSync(S3_TARGET_STATE_KEYS, s3SyncTarget(config));
}

export function recordS3SyncSuccess(config: S3Config, completedAt?: string): string {
  return recordSyncSuccess(S3_TARGET_STATE_KEYS, s3SyncTarget(config), completedAt);
}

export function readS3LastUploadAt(config: S3Config): number | null {
  return readLastUploadAt(S3_TARGET_STATE_KEYS, s3SyncTarget(config));
}

export function writeS3LastUploadAt(config: S3Config, timestamp: number, notify: boolean) {
  writeLastUploadAt(S3_TARGET_STATE_KEYS, s3SyncTarget(config), timestamp, notify);
}

export function readS3BackupSelection(): SyncSelection | undefined {
  return readBackupSelection(S3_TARGET_STATE_KEYS);
}

export function writeS3BackupSelection(selection: SyncSelection) {
  writeBackupSelection(S3_TARGET_STATE_KEYS, selection);
}

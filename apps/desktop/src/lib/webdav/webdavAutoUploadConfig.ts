import type { SyncSelection, WebDavConfig } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { clearLastUploadAt, readBackupSelection, readLastSuccessfulSync, readLastUploadAt, recordSyncSuccess, writeBackupSelection, writeLastUploadAt, type FileSyncTargetStateKeys } from "@/lib/cloudSync/fileSyncTargetState";

export const WEB_DAV_BACKUP_SELECTION_STORAGE_KEY = "dbx-webdav-backup-selection";
export const WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY = "dbx-webdav-last-successful-sync";
export const WEB_DAV_SYNC_SUCCESS_EVENT = "dbx:webdav-sync-succeeded";
export const SYNC_METHOD_STORAGE_KEY = "dbx-sync-method";
export const WEB_DAV_LAST_UPLOAD_AT_STORAGE_KEY = "dbx-webdav-last-upload-at";
export const WEB_DAV_REMEMBER_PASSWORD_STORAGE_KEY = "dbx-webdav-remember-password";
export const WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY = "dbx-webdav-password-targets";
export const WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT = "dbx:webdav-auto-upload-config-changed";
const WEB_DAV_TARGET_STATE_KEYS: FileSyncTargetStateKeys = {
  lastSuccessfulSync: WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY,
  lastUploadAt: WEB_DAV_LAST_UPLOAD_AT_STORAGE_KEY,
  backupSelection: WEB_DAV_BACKUP_SELECTION_STORAGE_KEY,
  syncSuccessEvent: WEB_DAV_SYNC_SUCCESS_EVENT,
  configChangedEvent: WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT,
};
export const WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS = [
  "dbx-webdav-endpoint",
  "dbx-webdav-username",
  "dbx-webdav-user-agent",
  "dbx-webdav-remote-path",
  "dbx-webdav-auto-upload-enabled",
  "dbx-webdav-auto-upload-interval-minutes",
  WEB_DAV_BACKUP_SELECTION_STORAGE_KEY,
  WEB_DAV_LAST_UPLOAD_AT_STORAGE_KEY,
] as const;

export const DEFAULT_WEB_DAV_REMOTE_PATH = "DBX/sync/snapshot.json";
export const DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES = 30;
export const MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES = 365 * 24 * 60;

export type SyncMethod = "webdav" | "s3" | "snippet" | "local";

export function readSyncMethod(): SyncMethod {
  const value = safeLocalStorageGet(SYNC_METHOD_STORAGE_KEY);
  return value === "s3" || value === "snippet" || value === "local" ? value : "webdav";
}

export function writeSyncMethod(value: SyncMethod) {
  safeLocalStorageSet(SYNC_METHOD_STORAGE_KEY, value);
}

export interface WebDavAutoUploadConfig {
  enabled: boolean;
  intervalMinutes: number;
  webDavConfig: WebDavConfig | null;
}

export function webDavSyncTarget(config: WebDavConfig): string {
  return JSON.stringify({
    endpoint: config.endpoint.trim(),
    username: config.username?.trim() || "",
    remotePath: config.remotePath?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH,
  });
}

export function readWebDavPasswordTargets(): WebDavConfig[] {
  const raw = safeLocalStorageGet(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const targets: WebDavConfig[] = [];
    const seen = new Set<string>();
    for (const value of parsed) {
      if (!value || typeof value !== "object") continue;
      const candidate = value as Partial<WebDavConfig>;
      if (typeof candidate.endpoint !== "string" || !candidate.endpoint.trim()) continue;
      const target: WebDavConfig = {
        endpoint: candidate.endpoint.trim(),
        username: typeof candidate.username === "string" && candidate.username.trim() ? candidate.username.trim() : undefined,
        remotePath: typeof candidate.remotePath === "string" && candidate.remotePath.trim() ? candidate.remotePath.trim() : DEFAULT_WEB_DAV_REMOTE_PATH,
      };
      const key = webDavSyncTarget(target);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
    return targets;
  } catch {
    return [];
  }
}

export function writeWebDavPasswordTargets(targets: WebDavConfig[]) {
  const seen = new Set<string>();
  const sanitized = targets.flatMap((config) => {
    if (!config.endpoint.trim()) return [];
    const target: WebDavConfig = {
      endpoint: config.endpoint.trim(),
      username: config.username?.trim() || undefined,
      remotePath: config.remotePath?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH,
    };
    const key = webDavSyncTarget(target);
    if (seen.has(key)) return [];
    seen.add(key);
    return [target];
  });
  if (sanitized.length) {
    safeLocalStorageSet(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY, JSON.stringify(sanitized));
  } else {
    safeLocalStorageRemove(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY);
  }
}

export function readWebDavLastSuccessfulSync(config: WebDavConfig): string | null {
  return readLastSuccessfulSync(WEB_DAV_TARGET_STATE_KEYS, webDavSyncTarget(config));
}

export function recordWebDavSyncSuccess(config: WebDavConfig, completedAt = new Date().toISOString()): string {
  return recordSyncSuccess(WEB_DAV_TARGET_STATE_KEYS, webDavSyncTarget(config), completedAt);
}

export function normalizedWebDavAutoUploadInterval(value: unknown): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES;
  }
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) return DEFAULT_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES;
  return Math.max(1, Math.min(MAX_WEB_DAV_AUTO_UPLOAD_INTERVAL_MINUTES, Math.round(numberValue)));
}

export interface WebDavAutoUploadIntervalUnits {
  minute: string;
  hour: string;
  day: string;
}

export interface FormattedWebDavAutoUploadInterval {
  interval: string;
  approximate: boolean;
}

export function formatWebDavAutoUploadInterval(value: unknown, locale: string, units: WebDavAutoUploadIntervalUnits): FormattedWebDavAutoUploadInterval {
  const minutes = normalizedWebDavAutoUploadInterval(value);
  const formatNumber = (number: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(number);
  const formatHourMinutes = (hourMinutes: number) => {
    const hours = Math.floor(hourMinutes / 60);
    const remainderMinutes = hourMinutes % 60;
    if (hours === 0) return { interval: `${formatNumber(remainderMinutes)} ${units.minute}`, approximate: false };
    if (remainderMinutes === 0) return { interval: `${formatNumber(hours)} ${units.hour}`, approximate: false };
    return { interval: `${formatNumber(hours)} ${units.hour} ${formatNumber(remainderMinutes)} ${units.minute}`, approximate: false };
  };

  if (minutes < 60) {
    return { interval: `${formatNumber(minutes)} ${units.minute}`, approximate: false };
  }
  if (minutes < 24 * 60) {
    return formatHourMinutes(minutes);
  }

  const days = Math.floor(minutes / (24 * 60));
  const remainingMinutes = minutes % (24 * 60);
  if (remainingMinutes === 0) {
    return { interval: `${formatNumber(days)} ${units.day}`, approximate: false };
  }
  const remaining = formatHourMinutes(remainingMinutes);
  return {
    interval: `${formatNumber(days)} ${units.day} ${remaining.interval}`,
    approximate: false,
  };
}

export function readWebDavAutoUploadConfig(): WebDavAutoUploadConfig {
  const endpoint = safeLocalStorageGet("dbx-webdav-endpoint")?.trim() || "";
  const username = safeLocalStorageGet("dbx-webdav-username")?.trim() || "";
  const userAgent = safeLocalStorageGet("dbx-webdav-user-agent")?.trim() || "";
  const remotePath = safeLocalStorageGet("dbx-webdav-remote-path")?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH;

  return {
    enabled: safeLocalStorageGet("dbx-webdav-auto-upload-enabled") === "true",
    intervalMinutes: normalizedWebDavAutoUploadInterval(safeLocalStorageGet("dbx-webdav-auto-upload-interval-minutes")),
    webDavConfig: endpoint
      ? {
          endpoint,
          username: username || undefined,
          userAgent: userAgent || undefined,
          remotePath,
        }
      : null,
  };
}

export function readWebDavLastUploadAt(config?: WebDavConfig | null): number | null {
  const targetConfig = config ?? readWebDavAutoUploadConfig().webDavConfig;
  if (!targetConfig) return null;
  return readLastUploadAt(WEB_DAV_TARGET_STATE_KEYS, webDavSyncTarget(targetConfig));
}

export function writeWebDavLastUploadAt(targetOrTimestamp?: WebDavConfig | number | null, timestampOrNotify?: number | boolean, notify = true) {
  let targetConfig: WebDavConfig | null = null;
  let timestamp = Date.now();
  let shouldNotify = notify;

  if (typeof targetOrTimestamp === "number") {
    timestamp = targetOrTimestamp;
    shouldNotify = typeof timestampOrNotify === "boolean" ? timestampOrNotify : true;
    targetConfig = readWebDavAutoUploadConfig().webDavConfig;
  } else {
    targetConfig = targetOrTimestamp ?? readWebDavAutoUploadConfig().webDavConfig;
    if (typeof timestampOrNotify === "number") {
      timestamp = timestampOrNotify;
      shouldNotify = notify;
    } else if (typeof timestampOrNotify === "boolean") {
      shouldNotify = timestampOrNotify;
    }
  }

  if (!targetConfig) return;
  writeLastUploadAt(WEB_DAV_TARGET_STATE_KEYS, webDavSyncTarget(targetConfig), timestamp, shouldNotify);
}

export function clearWebDavLastUploadAt(configOrNotify?: WebDavConfig | boolean | null, notify = false) {
  let targetConfig: WebDavConfig | null = null;
  let shouldNotify = notify;

  if (typeof configOrNotify === "boolean") {
    shouldNotify = configOrNotify;
  } else if (configOrNotify) {
    targetConfig = configOrNotify;
  }

  clearLastUploadAt(WEB_DAV_TARGET_STATE_KEYS, targetConfig ? webDavSyncTarget(targetConfig) : null, shouldNotify);
}

export function writeWebDavAutoUploadFields(config: WebDavConfig, autoUpload: { enabled: boolean; intervalMinutes: unknown }) {
  const nextEndpoint = config.endpoint.trim();
  const nextRemotePath = config.remotePath?.trim() || DEFAULT_WEB_DAV_REMOTE_PATH;

  safeLocalStorageSet("dbx-webdav-endpoint", nextEndpoint);
  safeLocalStorageSet("dbx-webdav-username", config.username?.trim() || "");
  safeLocalStorageSet("dbx-webdav-user-agent", config.userAgent?.trim() || "");
  safeLocalStorageSet("dbx-webdav-remote-path", nextRemotePath);
  safeLocalStorageSet("dbx-webdav-auto-upload-enabled", String(autoUpload.enabled));
  safeLocalStorageSet("dbx-webdav-auto-upload-interval-minutes", String(normalizedWebDavAutoUploadInterval(autoUpload.intervalMinutes)));
}

export function clearWebDavConfig() {
  for (const key of WEB_DAV_AUTO_UPLOAD_STORAGE_KEYS) {
    safeLocalStorageRemove(key);
  }
  safeLocalStorageRemove(WEB_DAV_REMEMBER_PASSWORD_STORAGE_KEY);
  safeLocalStorageRemove(WEB_DAV_PASSWORD_TARGETS_STORAGE_KEY);
  safeLocalStorageRemove(WEB_DAV_LAST_SUCCESSFUL_SYNC_STORAGE_KEY);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(WEB_DAV_AUTO_UPLOAD_CONFIG_CHANGED_EVENT));
  }
}

export function readWebDavBackupSelection(): SyncSelection | undefined {
  return readBackupSelection(WEB_DAV_TARGET_STATE_KEYS);
}

export function writeWebDavBackupSelection(selection: SyncSelection) {
  writeBackupSelection(WEB_DAV_TARGET_STATE_KEYS, selection);
}

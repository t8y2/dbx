import type { SyncSelection } from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";

/**
 * Per-transport localStorage keys and window events for file snapshot sync
 * (WebDAV, S3). State is keyed by a serialized target so switching endpoints
 * or paths never reuses another target's timestamps.
 */
export interface FileSyncTargetStateKeys {
  lastSuccessfulSync: string;
  lastUploadAt: string;
  backupSelection: string;
  syncSuccessEvent: string;
  configChangedEvent: string;
}

interface StoredSyncSuccess {
  target: string;
  completedAt: string;
}

function dispatch(eventName: string) {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(eventName));
}

export function readLastSuccessfulSync(keys: FileSyncTargetStateKeys, target: string): string | null {
  const serialized = safeLocalStorageGet(keys.lastSuccessfulSync);
  if (!serialized) return null;

  try {
    const stored = JSON.parse(serialized) as Partial<StoredSyncSuccess>;
    if (stored.target !== target || typeof stored.completedAt !== "string") return null;
    return Number.isFinite(Date.parse(stored.completedAt)) ? stored.completedAt : null;
  } catch {
    return null;
  }
}

export function recordSyncSuccess(keys: FileSyncTargetStateKeys, target: string, completedAt = new Date().toISOString()): string {
  const timestamp = new Date(completedAt).toISOString();
  const stored: StoredSyncSuccess = { target, completedAt: timestamp };
  safeLocalStorageSet(keys.lastSuccessfulSync, JSON.stringify(stored));
  dispatch(keys.syncSuccessEvent);
  return timestamp;
}

function parseLastUploadMap(keys: FileSyncTargetStateKeys): Record<string, number> {
  const value = safeLocalStorageGet(keys.lastUploadAt);
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const num = Number(v);
        if (Number.isFinite(num) && num > 0) {
          result[k] = Math.round(num);
        }
      }
      return result;
    }
  } catch {
    // Malformed storage value
  }
  return {};
}

export function readLastUploadAt(keys: FileSyncTargetStateKeys, target: string): number | null {
  const timestamp = parseLastUploadMap(keys)[target];
  if (!timestamp || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  return timestamp;
}

export function writeLastUploadAt(keys: FileSyncTargetStateKeys, target: string, timestamp: number, notify: boolean) {
  const map = parseLastUploadMap(keys);
  map[target] = Math.round(timestamp);
  safeLocalStorageSet(keys.lastUploadAt, JSON.stringify(map));
  if (notify) dispatch(keys.configChangedEvent);
}

/** Clears one target's upload timestamp, or every target when `target` is null. */
export function clearLastUploadAt(keys: FileSyncTargetStateKeys, target: string | null, notify: boolean) {
  if (target) {
    const map = parseLastUploadMap(keys);
    if (target in map) {
      delete map[target];
      safeLocalStorageSet(keys.lastUploadAt, JSON.stringify(map));
    }
  } else {
    safeLocalStorageRemove(keys.lastUploadAt);
  }
  if (notify) dispatch(keys.configChangedEvent);
}

export function readBackupSelection(keys: FileSyncTargetStateKeys): SyncSelection | undefined {
  const serialized = safeLocalStorageGet(keys.backupSelection);
  if (!serialized) return undefined;
  try {
    const selection = JSON.parse(serialized) as SyncSelection;
    if (typeof selection !== "object" || selection === null || typeof selection.includeSecrets !== "boolean") return undefined;
    return selection;
  } catch {
    return undefined;
  }
}

export function writeBackupSelection(keys: FileSyncTargetStateKeys, selection: SyncSelection) {
  safeLocalStorageSet(keys.backupSelection, JSON.stringify(selection));
  dispatch(keys.configChangedEvent);
}

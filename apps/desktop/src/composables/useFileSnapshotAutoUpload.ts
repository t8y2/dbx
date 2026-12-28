import { onMounted, onUnmounted } from "vue";
import { useSettingsStore } from "@/stores/settingsStore";
import { appendDebugLog } from "@/lib/backend/debugLog";
import type { SyncSelection, WebDavSyncSecretsStatus } from "@/lib/backend/api";

/** Transport-specific hooks for timed uploads of a file sync snapshot (WebDAV, S3). */
export interface FileSnapshotAutoUploadAdapter<Config> {
  /** Debug log tag, e.g. `webdav` → `[DBX][webdav:auto-upload:success]`. */
  logTag: string;
  storageKeys: readonly string[];
  configChangedEvent: string;
  readConfig(): { enabled: boolean; intervalMinutes: number; target: Config | null };
  targetKey(config: Config): string;
  readLastUploadAt(config: Config): number | null;
  writeLastUploadAt(config: Config, timestamp: number, notify: boolean): void;
  readSelection(): SyncSelection | undefined;
  recordSuccess(config: Config): void;
  /** File transports share one sync-secrets passphrase preference. */
  secretsStatus(): Promise<WebDavSyncSecretsStatus>;
  /** Uploads the snapshot and resolves to the summary fields written to the debug log. */
  upload(config: Config, editorSettings: unknown, includeSecrets: boolean, selection: SyncSelection | undefined): Promise<Record<string, unknown>>;
}

export function useFileSnapshotAutoUpload<Config>(adapter: FileSnapshotAutoUploadAdapter<Config>) {
  const settingsStore = useSettingsStore();
  const maxTimeoutDelayMs = 2_147_000_000;
  let timer: ReturnType<typeof window.setTimeout> | undefined;
  let timerSequence = 0;
  let clearEpoch = 0;
  let nextUploadAt = 0;
  let uploading = false;

  function clearTimer() {
    timerSequence++;
    if (timer === undefined) return;
    window.clearTimeout(timer);
    timer = undefined;
  }

  function computeNextUploadAt(target: Config, intervalMinutes: number): number {
    const intervalMs = intervalMinutes * 60_000;
    const lastUploadAt = adapter.readLastUploadAt(target);
    const now = Date.now();
    if (lastUploadAt === null) {
      adapter.writeLastUploadAt(target, now, false);
      return now + intervalMs;
    }
    if (lastUploadAt > now) {
      return now + intervalMs;
    }
    return lastUploadAt + intervalMs;
  }

  function armTimer() {
    clearTimer();
    const sequence = timerSequence;
    const remainingMs = Math.max(0, nextUploadAt - Date.now());
    timer = window.setTimeout(
      async () => {
        if (sequence !== timerSequence) return;
        timer = undefined;

        if (Date.now() < nextUploadAt) {
          armTimer();
          return;
        }

        const success = await runAutoUpload(sequence);
        if (sequence !== timerSequence) return;

        const config = adapter.readConfig();
        if (!config.enabled || !config.target) {
          return;
        }

        const intervalMs = config.intervalMinutes * 60_000;
        if (success) {
          nextUploadAt = (adapter.readLastUploadAt(config.target) ?? Date.now()) + intervalMs;
        } else {
          const retryDelayMs = Math.min(intervalMs, 5 * 60_000);
          nextUploadAt = Date.now() + retryDelayMs;
        }
        armTimer();
      },
      Math.min(remainingMs, maxTimeoutDelayMs),
    );
  }

  function schedule() {
    clearTimer();
    const config = adapter.readConfig();
    if (!config.target) {
      clearEpoch++;
      return;
    }
    if (!config.enabled) return;

    nextUploadAt = computeNextUploadAt(config.target, config.intervalMinutes);
    armTimer();
  }

  function isRunStillCurrent(startSequence: number, startClearEpoch: number, requestTarget: string): boolean {
    const currentConfig = adapter.readConfig();
    return Boolean(startSequence === timerSequence && startClearEpoch === clearEpoch && currentConfig.enabled && currentConfig.target && adapter.targetKey(currentConfig.target) === requestTarget);
  }

  async function runAutoUpload(expectedSequence?: number): Promise<boolean> {
    if (uploading) return false;
    const config = adapter.readConfig();
    if (!config.enabled || !config.target) return false;

    const requestConfig = { ...config.target };
    const requestTarget = adapter.targetKey(requestConfig);
    const startSequence = expectedSequence ?? timerSequence;
    const startClearEpoch = clearEpoch;

    uploading = true;
    try {
      const secretsStatus = await adapter.secretsStatus();
      if (!isRunStillCurrent(startSequence, startClearEpoch, requestTarget)) return false;

      const selection = adapter.readSelection();
      const includeSecrets = (selection?.includeSecrets ?? secretsStatus.enabled) && secretsStatus.enabled && secretsStatus.hasSavedPassphrase;
      const summary = await adapter.upload(requestConfig, settingsStore.editorSettings, includeSecrets, selection);

      const currentConfig = adapter.readConfig();
      if (startClearEpoch !== clearEpoch || !currentConfig.target) return false;
      const isStillCurrent = Boolean(startSequence === timerSequence && currentConfig.enabled && adapter.targetKey(currentConfig.target) === requestTarget);

      adapter.recordSuccess(requestConfig);
      adapter.writeLastUploadAt(requestConfig, Date.now(), false);
      appendDebugLog("info", `[DBX][${adapter.logTag}:auto-upload:success]`, summary);
      return isStillCurrent;
    } catch (error) {
      appendDebugLog("error", `[DBX][${adapter.logTag}:auto-upload:error]`, error);
      return false;
    } finally {
      uploading = false;
    }
  }

  function onStorage(event: StorageEvent) {
    if (event.key && !adapter.storageKeys.includes(event.key)) return;
    schedule();
  }

  onMounted(() => {
    schedule();
    window.addEventListener("storage", onStorage);
    window.addEventListener(adapter.configChangedEvent, schedule);
  });

  onUnmounted(() => {
    clearTimer();
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(adapter.configChangedEvent, schedule);
  });

  return { schedule, runAutoUpload };
}

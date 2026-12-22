import { reactive } from "vue";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useExportTracker } from "@/composables/useExportTracker";
import { promptExportSavePath } from "@/lib/export/exportPath";
import { compactLocalTimestamp } from "@/lib/export/saveTextFile";
import { uuid } from "@/lib/common/utils";
import { collectRedisBatchExport, redisBatchExportChangedCount, zipRedisBatchExport, type RedisBatchExportApi, type RedisBatchExportManifest, type RedisBatchExportRequest } from "./redisBatchExport";

export interface RedisBatchExportTaskInput {
  connectionId: string;
  db: number;
  /** Shown in the task center, e.g. "Prod-Redis / db1". */
  label: string;
  /** Desktop: the path the save dialog granted. Web: the download file name. */
  outputPath: string;
  request: RedisBatchExportRequest;
  pattern: string;
  onDone: (manifest: RedisBatchExportManifest, path: string) => void;
  onCancelled: () => void;
  onError: (error: unknown) => void;
  /** Localized text for the task center; limits read better as a sentence than as an error name. */
  describeError: (error: unknown) => string;
}

// One export per connection keeps the extra read load on that server bounded.
const activeConnections = reactive(new Set<string>());

export function hasActiveRedisBatchExport(connectionId: string): boolean {
  return activeConnections.has(connectionId);
}

export function redisBatchExportDefaultFileName(connectionName: string, db: number, date = new Date()): string {
  // eslint-disable-next-line no-control-regex -- control characters are invalid in file names
  const safe = connectionName.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_").slice(0, 40) || "redis";
  return `${safe}-db${db}-keys-${compactLocalTimestamp(date)}.zip`;
}

/** Desktop asks for the path before the export starts, so the background task can write without another prompt. */
export async function chooseRedisBatchExportPath(defaultFileName: string): Promise<string | null> {
  if (!isTauriRuntime()) return defaultFileName;
  return promptExportSavePath({ defaultFileName, filters: [{ name: "ZIP", extensions: ["zip"] }] });
}

async function writeArchive(path: string, bytes: Uint8Array): Promise<void> {
  if (isTauriRuntime()) {
    const { writeFile } = await import("@tauri-apps/plugin-fs");
    await writeFile(path, bytes);
    return;
  }
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = path.split(/[/\\]/).pop() || path;
  anchor.click();
  URL.revokeObjectURL(url);
}

function redisExportApi(connectionId: string, db: number, pattern: string): RedisBatchExportApi {
  return {
    scanKeys: (cursor, count, iterations) => api.redisScanKeysBatch(connectionId, db, cursor, pattern, count, iterations, true),
    metadata: (keyRaws) => api.redisKeyMetadataBatch(connectionId, db, keyRaws),
    getValue: (keyRaw) => api.redisGetValue(connectionId, db, keyRaw),
    getRawValue: (keyRaw) => api.redisGetRawValue(connectionId, db, keyRaw),
    collectionPage: (keyRaw, kind, cursor, count) => api.redisLoadMore(connectionId, db, keyRaw, kind, cursor, count),
    streamPage: (keyRaw, cursor) => api.redisGetStreamEntries(connectionId, db, keyRaw, cursor),
  };
}

/** Runs the export in the background task center. Returns false while another export of this connection is running. */
export function startRedisBatchExport(input: RedisBatchExportTaskInput): boolean {
  if (activeConnections.has(input.connectionId)) return false;
  activeConnections.add(input.connectionId);
  const tracker = useExportTracker();
  const id = uuid();
  const controller = new AbortController();
  tracker.addRedisKeyExportTask(id, input.label, isTauriRuntime() ? input.outputPath : "");
  tracker.updateRedisKeyExportTask(id, { redisExportPhase: input.request.scope === "pattern" ? "scanning" : "reading", totalObjects: input.request.keys?.length ?? 0 });
  tracker.registerTaskCancelHandler(id, () => {
    controller.abort();
    tracker.updateRedisKeyExportTask(id, { status: "Cancelling" });
  });

  void (async () => {
    try {
      const { files, manifest } = await collectRedisBatchExport(redisExportApi(input.connectionId, input.db, input.pattern), input.request, {
        signal: controller.signal,
        onProgress: (progress) =>
          tracker.updateRedisKeyExportTask(id, {
            redisExportPhase: progress.phase,
            totalObjects: progress.keysTotal,
            objectIndex: progress.keysDone,
            overallPercent: progress.keysTotal ? Math.min(95, Math.round(((progress.keysDone + (progress.currentKeyFraction ?? 0)) / progress.keysTotal) * 95)) : undefined,
            rowsExported: progress.items,
            currentObject: progress.currentKey,
          }),
      });
      tracker.updateRedisKeyExportTask(id, { redisExportPhase: "packing", currentObject: undefined });
      const archive = await zipRedisBatchExport(files);
      if (controller.signal.aborted) throw new DOMException("Redis export cancelled", "AbortError");
      // Writing the file can't be interrupted, so the task stops offering a cancel it couldn't honor.
      tracker.unregisterTaskCancelHandler(id);
      tracker.updateRedisKeyExportTask(id, { redisExportPhase: "saving", canCancel: false });
      await writeArchive(input.outputPath, archive);
      tracker.updateRedisKeyExportTask(id, {
        status: "Done",
        objectIndex: manifest.key_count,
        totalObjects: manifest.key_count,
        rowsExported: manifest.item_count,
        redisExportSkipped: manifest.skipped.length,
        redisExportChanged: redisBatchExportChangedCount(manifest),
      });
      input.onDone(manifest, input.outputPath);
    } catch (error) {
      if (controller.signal.aborted) {
        tracker.updateRedisKeyExportTask(id, { status: "Cancelled" });
        input.onCancelled();
      } else {
        tracker.updateRedisKeyExportTask(id, { status: "Error", errorMessage: input.describeError(error) });
        input.onError(error);
      }
    } finally {
      tracker.unregisterTaskCancelHandler(id);
      activeConnections.delete(input.connectionId);
    }
  })();
  return true;
}

import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import * as api from "@/lib/backend/api";
import { copyToClipboard } from "@/lib/common/clipboard";

export interface SavedSqlClipboardEntry {
  fileName: string;
  sql: string;
}

let lastFileClipboardCopyAt = 0;

/** Records that a keyboard shortcut already handled a file clipboard copy. */
export function markFileClipboardCopyHandled(now = Date.now()): void {
  lastFileClipboardCopyAt = now;
}

/** Returns true when a follow-up DOM copy event belongs to a copy just handled in keydown. */
export function isRecentFileClipboardCopy(windowMs = 150, now = Date.now()): boolean {
  return now - lastFileClipboardCopyAt < windowMs;
}

/** Materializes saved SQL records and places them on the native file clipboard. */
export async function copySavedSqlFilesToSystemClipboard(files: readonly SavedSqlClipboardEntry[]): Promise<void> {
  if (!files.length) return;
  if (!isTauriRuntime()) {
    await copyToClipboard(files.map((file) => file.fileName).join("\n"));
    return;
  }
  await api.copySavedSqlFilesToClipboard({ files: [...files] });
}

/** Places existing local file paths on the native file clipboard. */
export async function copyFilePathsToSystemClipboard(paths: readonly string[]): Promise<void> {
  const uniquePaths = [...new Set(paths.filter((path) => path.length > 0))];
  if (!uniquePaths.length) return;
  if (!isTauriRuntime()) {
    await copyToClipboard(uniquePaths.join("\n"));
    return;
  }
  await api.copyFilePathsToClipboard(uniquePaths);
}

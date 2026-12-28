import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";

export const LAST_EXPORT_DIRECTORY_STORAGE_KEY = "dbx-last-export-directory";

export function isAbsolutePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\\\")) return true;
  return /^[a-zA-Z]:[/\\]/.test(trimmed);
}

export function getParentDirectory(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash < 0) return "";
  if (lastSlash === 0) return trimmed.slice(0, 1);
  if (/^[a-zA-Z]:$/.test(trimmed.slice(0, lastSlash))) {
    return trimmed.slice(0, lastSlash + 1);
  }
  return trimmed.slice(0, lastSlash);
}

export function joinExportPath(directory: string, fileName: string): string {
  const trimmedDir = directory.trim();
  const trimmedName = fileName.trim();
  if (!trimmedDir) return trimmedName;
  if (!trimmedName) return trimmedDir;
  if (isAbsolutePath(trimmedName)) return trimmedName;
  const separator = trimmedDir.includes("\\") && !trimmedDir.includes("/") ? "\\" : "/";
  return trimmedDir.endsWith("/") || trimmedDir.endsWith("\\") ? `${trimmedDir}${trimmedName}` : `${trimmedDir}${separator}${trimmedName}`;
}

export function getLastExportDirectory(): string {
  try {
    return safeLocalStorageGet(LAST_EXPORT_DIRECTORY_STORAGE_KEY)?.trim() || "";
  } catch {
    return "";
  }
}

export function setLastExportDirectory(directory: string): void {
  const trimmed = directory.trim();
  if (!trimmed) return;
  try {
    safeLocalStorageSet(LAST_EXPORT_DIRECTORY_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage write errors
  }
}

export function clearLastExportDirectory(): void {
  try {
    safeLocalStorageRemove(LAST_EXPORT_DIRECTORY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * 数据库备份专用 key。备份目录通常和「数据导出」目录不同（常是挂载盘或专用备份盘），
 * 因此与 LAST_EXPORT_DIRECTORY_STORAGE_KEY 分开存储，避免两者互相覆盖。
 */
export const LAST_BACKUP_DIRECTORY_STORAGE_KEY = "dbx-last-backup-directory";

/** 读取上次使用过的数据库备份目录，未记录时返回空串。 */
export function getLastBackupDirectory(): string {
  try {
    return safeLocalStorageGet(LAST_BACKUP_DIRECTORY_STORAGE_KEY)?.trim() || "";
  } catch {
    return "";
  }
}

/** 记住数据库备份目录，供下次新建备份时作为默认值（issue #11317）。 */
export function setLastBackupDirectory(directory: string): void {
  const trimmed = directory.trim();
  if (!trimmed) return;
  try {
    safeLocalStorageSet(LAST_BACKUP_DIRECTORY_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage write errors
  }
}

/** 清除已记录的备份目录。 */
export function clearLastBackupDirectory(): void {
  try {
    safeLocalStorageRemove(LAST_BACKUP_DIRECTORY_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function resolveExportDefaultPath(fileName: string, options?: { preferredPath?: string }): string {
  const trimmedName = fileName.trim();
  if (isAbsolutePath(trimmedName)) {
    return trimmedName;
  }
  const preferred = options?.preferredPath?.trim();
  if (preferred) {
    return joinExportPath(preferred, trimmedName);
  }
  const lastDir = getLastExportDirectory();
  if (lastDir) {
    return joinExportPath(lastDir, trimmedName);
  }
  return trimmedName;
}

export function rememberLastExportPath(savedPath: string | null | undefined): void {
  if (!savedPath || typeof savedPath !== "string") return;
  const dir = getParentDirectory(savedPath);
  if (dir) {
    setLastExportDirectory(dir);
  }
}

export async function promptExportSavePath(options: { defaultFileName: string; filters?: Array<{ name: string; extensions: string[] }>; preferredPath?: string }): Promise<string | null> {
  let preferred = options.preferredPath?.trim();
  if (!preferred) {
    try {
      const { getActivePinia } = await import("pinia");
      if (getActivePinia()) {
        const { useSettingsStore } = await import("@/stores/settingsStore");
        preferred = useSettingsStore().editorSettings.preferredExportPath?.trim();
      }
    } catch {
      // Pinia not active or store not accessible
    }
  }
  const defaultPath = resolveExportDefaultPath(options.defaultFileName, { preferredPath: preferred });
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    defaultPath,
    filters: options.filters,
  });
  if (typeof path === "string" && path.trim()) {
    rememberLastExportPath(path);
    return path;
  }
  return null;
}

export async function promptExportDirectory(options: { title?: string; preferredPath?: string } = {}): Promise<string | null> {
  const defaultPath = options.preferredPath?.trim() || getLastExportDirectory() || undefined;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({ directory: true, multiple: false, title: options.title, defaultPath });
  if (typeof selected !== "string" || !selected.trim()) return null;
  setLastExportDirectory(selected);
  return selected;
}

/**
 * File names for exporting several queries at once, one file per query.
 *
 * The shared timestamp keeps the files of one batch together. The batch token
 * combines the millisecond and a per-process sequence so two batches started
 * in the same second still resolve to distinct paths instead of replacing the
 * earlier files.
 */
let exportBatchSequence = 0;

function defaultExportBatchToken(now: Date): string {
  exportBatchSequence = (exportBatchSequence + 1) % 1_000_000;
  return `${String(now.getMilliseconds()).padStart(3, "0")}${String(exportBatchSequence).padStart(4, "0")}`;
}

export function multiQueryExportFileNames(count: number, format: string, now: Date = new Date(), batchToken: string = defaultExportBatchToken(now)): string[] {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const width = String(count).length;
  return Array.from({ length: count }, (_, index) => `query-result-${stamp}-${batchToken}-${pad(index + 1, width)}.${format}`);
}

let lastReveal: { path: string; startedAt: number; request: Promise<void> } | undefined;

export async function revealExportedPath(path: string): Promise<void> {
  const trimmed = path?.trim();
  if (!trimmed) return;
  const now = Date.now();
  if (lastReveal?.path === trimmed && now - lastReveal.startedAt < 2000) {
    return lastReveal.request;
  }
  const request = import("@/lib/backend/api").then(({ revealPathInFileManager }) => revealPathInFileManager(trimmed));
  lastReveal = { path: trimmed, startedAt: now, request };
  try {
    await request;
  } catch (error) {
    if (lastReveal?.request === request) lastReveal = undefined;
    throw error;
  }
}

export async function autoRevealExportedPathIfConfigured(path: string | null | undefined): Promise<boolean> {
  const trimmed = path?.trim();
  if (!trimmed) return false;
  const { isTauriRuntime } = await import("@/lib/backend/tauriRuntime");
  if (!isTauriRuntime()) return false;
  try {
    const { getActivePinia } = await import("pinia");
    if (!getActivePinia()) return false;
    const { useSettingsStore } = await import("@/stores/settingsStore");
    if (!useSettingsStore().editorSettings.autoOpenExportFolder) return false;
    await revealExportedPath(trimmed);
    return true;
  } catch {
    return false;
  }
}

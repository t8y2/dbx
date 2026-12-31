import type { QueryTab } from "@/types/database";

/** File identity comes from the query tab, never its editable display title. */
export function queryTabExternalFilePath(tab: QueryTab | undefined | null): string | undefined {
  return tab?.mode === "query" && tab.externalSqlPath?.trim() ? tab.externalSqlPath : undefined;
}

export function isSqlFilePath(path: string): boolean {
  return /\.sql$/i.test(path.trim());
}

export function isDdlFilePath(path: string): boolean {
  return /\.ddl$/i.test(path.trim());
}

export function isScriptFilePath(path: string): boolean {
  return /\.(sql|js)$/i.test(path.trim());
}

/**
 * Extensions the SQL file panel, quick-open and startup restore treat as
 * editable scripts instead of handing them to the OS default application.
 * Beyond `.sql`/`.ddl` this covers the per-engine suffixes commonly used in
 * version-controlled database repos (#14204): PostgreSQL `.psql`/`.plpgsql`/`.sqlpg`,
 * Oracle `.prc`/`.fnc`/`.pkb`/`.pks`/`.pck`/`.pls`/`.plsql`/`.tps`/`.tpb`/`.trg`,
 * SQL Server `.tsql`/`.spc`, MySQL/MariaDB `.trg`/`.rout`, plus JS/Mongo scripts.
 * Keep in sync with `DEFAULT_FILE_FILTER` in src-tauri `list_sql_files.rs`.
 */
export function isSqlOrScriptFilePath(path: string): boolean {
  return /\.(sql|ddl|psql|plpgsql|sqlpg|prc|fnc|pkb|pks|pck|pls|plsql|tps|tpb|trg|tsql|spc|rout|js|mjs)$/i.test(path.trim());
}

export function isSpreadsheetFilePath(path: string): boolean {
  return /\.(xlsx|xls|csv|tsv)$/i.test(path.trim());
}

export interface QueryEditorFileDialogFilter {
  name: string;
  extensions: string[];
}

export function queryEditorOpenFileFilters(databaseType?: string): QueryEditorFileDialogFilter[] {
  if (databaseType === "mongodb") {
    return [
      { name: "MongoDB Script", extensions: ["js"] },
      { name: "SQL", extensions: ["sql"] },
      { name: "All Files", extensions: ["*"] },
    ];
  }
  return [{ name: "SQL", extensions: ["sql"] }];
}

export function queryEditorOpenFileAccept(databaseType?: string): string {
  return databaseType === "mongodb" ? ".js,.sql" : ".sql";
}

export function defaultSavedQueryFileName(title: string, databaseType?: string): string {
  const defaultExt = databaseType === "mongodb" ? "js" : "sql";
  const trimmed = title.trim() || "query";
  const normalized = trimmed.replace(/\s+/g, "_");
  const extSuffix = `.${defaultExt}`;
  return normalized.toLowerCase().endsWith(extSuffix) ? normalized : `${normalized}${extSuffix}`;
}

export function sqlFileTitleFromPath(path: string): string {
  const normalized = normalizeExternalSqlPath(path);
  const name = normalized.split("/").filter(Boolean).pop();
  return name || "script.sql";
}

export function normalizeExternalSqlPath(path: string): string {
  const normalized = path
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/");
  return normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
}

export function relocateExternalSqlPathWithinFolder(path: string, previousFolderPath: string, nextFolderPath: string): string | null {
  const normalizedPath = normalizeExternalSqlPath(path);
  const previous = normalizeExternalSqlPath(previousFolderPath);
  const next = normalizeExternalSqlPath(nextFolderPath);
  if (!normalizedPath || !previous || !next || (normalizedPath !== previous && !normalizedPath.startsWith(`${previous}/`))) return null;
  const nextPrefix = nextFolderPath.trim().replace(/[\\/]+$/, "");
  if (!nextPrefix) return null;
  return `${nextPrefix}${normalizedPath.slice(previous.length)}`;
}

export function externalSqlFileDisplayTitles(paths: string[]): string[] {
  const segments = paths.map((path) => normalizeExternalSqlPath(path).split("/").filter(Boolean));
  const titles = segments.map((parts) => parts[parts.length - 1] || "script.sql");
  const collisions = new Map<string, number[]>();

  titles.forEach((title, index) => {
    const indexes = collisions.get(title) ?? [];
    indexes.push(index);
    collisions.set(title, indexes);
  });

  for (const indexes of collisions.values()) {
    if (indexes.length < 2) continue;
    const maxDepth = Math.max(...indexes.map((index) => segments[index].length));
    for (let depth = 2; depth <= maxDepth; depth++) {
      const candidates = indexes.map((index) => segments[index].slice(-depth).join("/"));
      if (new Set(candidates).size !== candidates.length) continue;
      indexes.forEach((index, candidateIndex) => {
        titles[index] = candidates[candidateIndex];
      });
      break;
    }
  }

  return titles;
}

export function externalSqlFilePaths(paths: string[]): string[] {
  return paths.filter(isSqlFilePath);
}

export const MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES = 64 * 1024 * 1024;

export const MIN_EXTERNAL_SQL_EDITOR_FILE_MB = 1;
export const MAX_EXTERNAL_SQL_EDITOR_FILE_MB = 4096;

export function normalizeExternalSqlEditorMaxMb(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES / (1024 * 1024);
  return Math.min(MAX_EXTERNAL_SQL_EDITOR_FILE_MB, Math.max(MIN_EXTERNAL_SQL_EDITOR_FILE_MB, Math.round(parsed)));
}

export function externalSqlEditorMaxBytes(maxMb: number): number {
  return Math.round(maxMb * 1024 * 1024);
}

export function clampExternalSqlEditorMaxMbInput(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return MIN_EXTERNAL_SQL_EDITOR_FILE_MB;
  return Math.min(MAX_EXTERNAL_SQL_EDITOR_FILE_MB, Math.max(MIN_EXTERNAL_SQL_EDITOR_FILE_MB, Math.round(parsed)));
}

export class ExternalSqlFileTooLargeError extends Error {
  constructor(
    readonly sizeBytes: number,
    readonly maxSizeBytes: number,
  ) {
    super("SQL file is too large to open in the editor");
    this.name = "ExternalSqlFileTooLargeError";
  }
}

export function isExternalSqlFileTooLargeError(error: unknown): error is ExternalSqlFileTooLargeError {
  return error instanceof ExternalSqlFileTooLargeError;
}

const BROWSER_TEXT_ENCODING_LABELS: Record<string, string> = {
  utf8: "utf-8",
  gbk: "gbk",
  windows1252: "windows-1252",
  utf16le: "utf-16le",
  utf16be: "utf-16be",
};

export function readBrowserSqlFile(file: Blob, maxSizeBytes = MAX_EXTERNAL_SQL_EDITOR_FILE_BYTES, encoding?: string): Promise<string> {
  if (file.size > maxSizeBytes) {
    return Promise.reject(new ExternalSqlFileTooLargeError(file.size, maxSizeBytes));
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read SQL file as text"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read SQL file"));
    reader.onabort = () => reject(new Error("SQL file read was cancelled"));
    const normalized = encoding?.trim().toLowerCase();
    const label = normalized && normalized !== "auto" ? (BROWSER_TEXT_ENCODING_LABELS[normalized] ?? encoding) : undefined;
    if (label) {
      reader.readAsText(file, label);
    } else {
      reader.readAsText(file);
    }
  });
}

export function formatSqlFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let index = 1; index < units.length && value >= 1024; index += 1) {
    value /= 1024;
    unit = units[index];
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${unit}`;
}

export function externalSqlFileOpenErrorMessage(error: unknown, translate: (key: string, params: { size: string; limit: string }) => string): string {
  if (isExternalSqlFileTooLargeError(error)) {
    return translate("sqlFile.tooLargeForEditor", {
      size: formatSqlFileSize(error.sizeBytes),
      limit: formatSqlFileSize(error.maxSizeBytes),
    });
  }
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message;
  return String(error);
}

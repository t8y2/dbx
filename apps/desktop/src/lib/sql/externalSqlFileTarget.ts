import { ref } from "vue";
import { normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";
import { supportsSqlFileExecution } from "@/lib/database/databaseFeatureSupport";
import type { ConnectionConfig, QueryTab } from "@/types/database";

export const EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY = "dbx-external-sql-file-targets-v1";
export const EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY = "dbx-external-sql-folder-targets-v1";
export const MAX_EXTERNAL_SQL_FILE_TARGETS = 200;
const fileTargetsRevision = ref(0);

export interface ExternalSqlFileTarget {
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
}

export interface ResolvedExternalSqlFolderTarget {
  folderPath: string;
  target: ExternalSqlFileTarget;
}

type ExternalSqlFileTargetTab = Pick<QueryTab, "id" | "connectionId" | "database" | "catalog" | "schema" | "mode">;
type ExternalSqlFileTargetConnection = Pick<ConnectionConfig, "db_type">;
type ExternalSqlFileConnectionLookup = (connectionId: string) => ExternalSqlFileTargetConnection | undefined;
type ExternalSqlFileTargetOptions = { allowMongoScripts?: boolean };

export function unassociatedExternalSqlFileTarget(): ExternalSqlFileTarget {
  return { connectionId: "", database: "", catalog: undefined, schema: undefined };
}

export function activeTabExternalSqlFileTarget(tabs: readonly ExternalSqlFileTargetTab[], activeTabId: string | null | undefined, getConnection: ExternalSqlFileConnectionLookup, options: ExternalSqlFileTargetOptions = {}): ExternalSqlFileTarget {
  const activeTab = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined;
  const connection = activeTab?.connectionId ? getConnection(activeTab.connectionId) : undefined;
  if (!activeTab || activeTab.mode === "plugin-workbench" || activeTab.mode === "plugin-filesystem" || !connection || !(supportsSqlFileExecution(connection.db_type) || (options.allowMongoScripts === true && connection.db_type === "mongodb"))) return unassociatedExternalSqlFileTarget();
  return {
    connectionId: activeTab.connectionId,
    database: activeTab.database,
    catalog: activeTab.catalog,
    schema: activeTab.schema,
  };
}

interface StoredExternalSqlFileTarget extends ExternalSqlFileTarget {
  path: string;
  updatedAt: number;
}

function toExternalSqlFileTarget(item: ExternalSqlFileTarget): ExternalSqlFileTarget {
  return {
    connectionId: item.connectionId,
    database: item.database,
    catalog: item.catalog,
    schema: item.schema,
  };
}

function isPathSameOrWithinFolder(normalizedPath: string, normalizedFolder: string): boolean {
  if (!normalizedPath || !normalizedFolder) return false;
  if (normalizedPath === normalizedFolder) return true;
  const prefix = normalizedFolder === "/" ? "/" : `${normalizedFolder}/`;
  return normalizedPath.startsWith(prefix);
}

function relocateStoredPathWithinFolder(normalizedPath: string, previous: string, next: string): string {
  if (normalizedPath === previous) return next;
  const suffix = previous === "/" ? normalizedPath : normalizedPath.slice(previous.length);
  return next === "/" ? suffix : `${next}${suffix}`;
}

function parentExternalSqlPath(normalizedPath: string): string | null {
  if (!normalizedPath || normalizedPath === "/") return null;
  const lastSlash = normalizedPath.lastIndexOf("/");
  if (lastSlash < 0) return null;
  return lastSlash === 0 ? "/" : normalizedPath.slice(0, lastSlash);
}

function loadStoredTargets(storageKey: string, requireConnectionId = false): StoredExternalSqlFileTarget[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: StoredExternalSqlFileTarget[] = [];
    for (const item of parsed) {
      if (
        typeof item?.path !== "string" ||
        typeof item?.connectionId !== "string" ||
        (requireConnectionId && !item.connectionId) ||
        typeof item?.database !== "string" ||
        (item?.catalog !== undefined && typeof item.catalog !== "string") ||
        // Targets written before schemas were remembered carry no schema key at
        // all, so an absent schema stays valid and simply restores as undefined.
        (item?.schema !== undefined && typeof item.schema !== "string") ||
        typeof item?.updatedAt !== "number"
      ) {
        continue;
      }
      const normalizedPath = normalizeExternalSqlPath(item.path);
      if (!normalizedPath || seen.has(normalizedPath)) continue;
      seen.add(normalizedPath);
      result.push({
        path: normalizedPath,
        connectionId: item.connectionId,
        database: item.database,
        catalog: item.catalog,
        schema: item.schema,
        updatedAt: item.updatedAt,
      });
    }
    return result;
  } catch {
    return [];
  }
}

function saveStoredTargets(storageKey: string, targets: StoredExternalSqlFileTarget[]): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(targets));
    return true;
  } catch {
    return false;
  }
}

function loadExternalSqlFileTargets(): StoredExternalSqlFileTarget[] {
  return loadStoredTargets(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY);
}

function saveExternalSqlFileTargets(targets: StoredExternalSqlFileTarget[]): boolean {
  if (!saveStoredTargets(EXTERNAL_SQL_FILE_TARGETS_STORAGE_KEY, targets)) return false;
  fileTargetsRevision.value++;
  return true;
}

function loadExternalSqlFolderTargets(): StoredExternalSqlFileTarget[] {
  return loadStoredTargets(EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY, true);
}

function saveExternalSqlFolderTargets(targets: StoredExternalSqlFileTarget[]): boolean {
  return saveStoredTargets(EXTERNAL_SQL_FOLDER_TARGETS_STORAGE_KEY, targets);
}

export function rememberExternalSqlFileTarget(path: string, target: ExternalSqlFileTarget) {
  rememberExternalSqlFileTargets([path], target, { allowEviction: true });
}

export function rememberExternalSqlFileTargets(paths: readonly string[], target: ExternalSqlFileTarget, options: { allowEviction?: boolean } = {}): "saved" | "capacity" | "storage-error" {
  const normalizedPaths = new Set(paths.map(normalizeExternalSqlPath).filter(Boolean));
  if (normalizedPaths.size === 0) return "saved";
  const remaining = loadExternalSqlFileTargets().filter((item) => !normalizedPaths.has(item.path));
  if (!target.connectionId) return saveExternalSqlFileTargets(remaining) ? "saved" : "storage-error";
  if (!options.allowEviction && normalizedPaths.size + remaining.length > MAX_EXTERNAL_SQL_FILE_TARGETS) return "capacity";
  const updatedAt = Date.now();
  const updated = [...normalizedPaths].map((path) => ({ path, ...target, updatedAt }));
  const targets = [...updated, ...remaining].slice(0, MAX_EXTERNAL_SQL_FILE_TARGETS);
  return saveExternalSqlFileTargets(targets) ? "saved" : "storage-error";
}

export function rememberExternalSqlFolderTarget(folderPath: string, target: ExternalSqlFileTarget): boolean {
  const normalizedPath = normalizeExternalSqlPath(folderPath);
  if (!normalizedPath) return false;
  const remaining = loadExternalSqlFolderTargets().filter((item) => item.path !== normalizedPath);
  if (!target.connectionId) return saveExternalSqlFolderTargets(remaining);
  const entry: StoredExternalSqlFileTarget = {
    path: normalizedPath,
    connectionId: target.connectionId,
    database: target.database,
    catalog: target.catalog?.trim() || undefined,
    schema: target.schema?.trim() || undefined,
    updatedAt: Date.now(),
  };
  return saveExternalSqlFolderTargets([entry, ...remaining]);
}

export function forgetExternalSqlFolderTarget(folderPath: string): boolean {
  const normalizedPath = normalizeExternalSqlPath(folderPath);
  if (!normalizedPath) return false;
  const existing = loadExternalSqlFolderTargets();
  const remaining = existing.filter((item) => item.path !== normalizedPath);
  if (remaining.length === existing.length) return true;
  return saveExternalSqlFolderTargets(remaining);
}

export function getExternalSqlFolderTarget(folderPath: string): ExternalSqlFileTarget | undefined {
  const normalizedPath = normalizeExternalSqlPath(folderPath);
  if (!normalizedPath) return undefined;
  const saved = loadExternalSqlFolderTargets().find((item) => item.path === normalizedPath);
  return saved ? toExternalSqlFileTarget(saved) : undefined;
}

export function listExternalSqlFolderTargets(): Record<string, ExternalSqlFileTarget> {
  const result: Record<string, ExternalSqlFileTarget> = Object.create(null);
  for (const item of loadExternalSqlFolderTargets()) {
    result[item.path] = toExternalSqlFileTarget(item);
  }
  return result;
}

export function resolveExternalSqlFolderTarget(path: string, connectionExists: (connectionId: string) => boolean, options: { includeSelf?: boolean } = {}): ResolvedExternalSqlFolderTarget | undefined {
  const normalizedPath = normalizeExternalSqlPath(path);
  if (!normalizedPath) return undefined;
  const stored = loadExternalSqlFolderTargets();
  if (stored.length === 0) return undefined;
  const byPath = new Map(stored.map((item) => [item.path, item]));
  let current: string | null = options.includeSelf ? normalizedPath : parentExternalSqlPath(normalizedPath);
  while (current) {
    const saved = byPath.get(current);
    if (saved && connectionExists(saved.connectionId)) {
      return { folderPath: current, target: toExternalSqlFileTarget(saved) };
    }
    current = parentExternalSqlPath(current);
  }
  return undefined;
}

export function formatExternalSqlTargetLabel(connectionName: string, target: Pick<ExternalSqlFileTarget, "catalog" | "database" | "schema">): string {
  const scope = [target.catalog, target.database, target.schema].filter((part): part is string => !!part?.trim()).join(".");
  return scope ? `${connectionName} / ${scope}` : connectionName;
}

export function moveExternalSqlFileTarget(previousPath: string, nextPath: string) {
  const previous = normalizeExternalSqlPath(previousPath);
  const next = normalizeExternalSqlPath(nextPath);
  if (!previous || !next || previous === next) return;
  const targets = loadExternalSqlFileTargets();
  const target = targets.find((item) => item.path === previous);
  const remaining = targets.filter((item) => item.path !== previous && item.path !== next);
  if (!target) {
    saveExternalSqlFileTargets(remaining);
    return;
  }
  saveExternalSqlFileTargets([{ ...target, path: next, updatedAt: Date.now() }, ...remaining].slice(0, MAX_EXTERNAL_SQL_FILE_TARGETS));
}

function relocateSubtreeTargets(targets: StoredExternalSqlFileTarget[], previous: string, next: string): StoredExternalSqlFileTarget[] {
  const updatedAt = Date.now();
  const moved = targets.filter((item) => isPathSameOrWithinFolder(item.path, previous)).map((item) => ({ ...item, path: relocateStoredPathWithinFolder(item.path, previous, next), updatedAt }));
  // Historical bindings at the destination must not attach to unrelated files
  // or folders that now occupy that directory, even when the source had no saved binding.
  const remaining = targets.filter((item) => !isPathSameOrWithinFolder(item.path, previous) && !isPathSameOrWithinFolder(item.path, next));
  return [...moved, ...remaining];
}

export function moveExternalSqlFolderTargets(previousPath: string, nextPath: string) {
  const previous = normalizeExternalSqlPath(previousPath);
  const next = normalizeExternalSqlPath(nextPath);
  if (!previous || !next || previous === next) return;
  saveExternalSqlFileTargets(relocateSubtreeTargets(loadExternalSqlFileTargets(), previous, next).slice(0, MAX_EXTERNAL_SQL_FILE_TARGETS));
  saveExternalSqlFolderTargets(relocateSubtreeTargets(loadExternalSqlFolderTargets(), previous, next));
}

export function forgetExternalSqlFileTarget(path: string) {
  const normalizedPath = normalizeExternalSqlPath(path);
  if (!normalizedPath) return;
  saveExternalSqlFileTargets(loadExternalSqlFileTargets().filter((item) => item.path !== normalizedPath));
}

export function forgetExternalSqlFolderTargets(path: string) {
  const normalized = normalizeExternalSqlPath(path);
  if (!normalized) return;
  saveExternalSqlFileTargets(loadExternalSqlFileTargets().filter((item) => !isPathSameOrWithinFolder(item.path, normalized)));
  saveExternalSqlFolderTargets(loadExternalSqlFolderTargets().filter((item) => !isPathSameOrWithinFolder(item.path, normalized)));
}

/** Read remembered bindings once for a scan and react to updates from the editor or file panel. */
export function externalSqlFileConnectionIds(): ReadonlyMap<string, string> {
  void fileTargetsRevision.value;
  return new Map(loadExternalSqlFileTargets().map((target) => [target.path, target.connectionId]));
}

export function resolveExternalSqlFileTarget(path: string, connectionExists: (connectionId: string) => boolean, fallback: ExternalSqlFileTarget): ExternalSqlFileTarget {
  const normalizedPath = normalizeExternalSqlPath(path);
  const saved = loadExternalSqlFileTargets().find((item) => item.path === normalizedPath);
  if (saved && connectionExists(saved.connectionId)) return toExternalSqlFileTarget(saved);
  const inherited = resolveExternalSqlFolderTarget(normalizedPath, connectionExists);
  if (inherited) return inherited.target;
  return fallback;
}

export function resolveExternalSqlFileTargetForActiveTab(path: string, tabs: readonly ExternalSqlFileTargetTab[], activeTabId: string | null | undefined, getConnection: ExternalSqlFileConnectionLookup, options: ExternalSqlFileTargetOptions = {}): ExternalSqlFileTarget {
  return resolveExternalSqlFileTarget(path, (connectionId) => !!getConnection(connectionId), activeTabExternalSqlFileTarget(tabs, activeTabId, getConnection, options));
}

import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

export const SAVED_SQL_FAVORITES_STORAGE_KEY = "dbx-saved-sql-favorites";

export interface SavedSqlFavoriteFolder {
  id: string;
  name: string;
  orderIndex: number;
}

export interface SavedSqlFavoritesState {
  folders: SavedSqlFavoriteFolder[];
  assignments: Record<string, string>;
}

function emptyFavoritesState(): SavedSqlFavoritesState {
  return { folders: [], assignments: {} };
}

function normalizeFolder(value: unknown): SavedSqlFavoriteFolder | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<SavedSqlFavoriteFolder>;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return undefined;
  if (typeof candidate.name !== "string" || !candidate.name.trim()) return undefined;
  return {
    id: candidate.id,
    name: candidate.name.trim(),
    orderIndex: typeof candidate.orderIndex === "number" && Number.isFinite(candidate.orderIndex) ? candidate.orderIndex : 0,
  };
}

export function loadSavedSqlFavorites(): SavedSqlFavoritesState {
  try {
    const raw = safeLocalStorageGet(SAVED_SQL_FAVORITES_STORAGE_KEY);
    if (!raw) return emptyFavoritesState();
    const parsed = JSON.parse(raw) as Partial<SavedSqlFavoritesState>;
    const folders = Array.isArray(parsed.folders) ? parsed.folders.map(normalizeFolder).filter((folder): folder is SavedSqlFavoriteFolder => Boolean(folder)) : [];
    const folderIds = new Set(folders.map((folder) => folder.id));
    const assignments: Record<string, string> = {};
    if (parsed.assignments && typeof parsed.assignments === "object") {
      for (const [fileId, folderId] of Object.entries(parsed.assignments)) {
        if (typeof fileId === "string" && fileId && typeof folderId === "string" && folderIds.has(folderId)) {
          assignments[fileId] = folderId;
        }
      }
    }
    folders.sort((a, b) => a.orderIndex - b.orderIndex || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    return { folders, assignments };
  } catch {
    return emptyFavoritesState();
  }
}

export function saveSavedSqlFavorites(state: SavedSqlFavoritesState): void {
  safeLocalStorageSet(SAVED_SQL_FAVORITES_STORAGE_KEY, JSON.stringify(state));
}

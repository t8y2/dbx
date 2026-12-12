import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

/**
 * Stores `ConnectionPickerOption.value` entries (not `ConnectionConfig.db_type`):
 * several profiles share one db_type and plugin providers are picker-only options,
 * so the picker value is the only stable identity for a card.
 */
export const CONNECTION_PICKER_FAVORITES_STORAGE_KEY = "dbx-connection-picker-favorites";

export function normalizeConnectionPickerFavorites(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const favorites: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    favorites.push(trimmed);
  }
  return favorites;
}

export function loadConnectionPickerFavorites(): string[] {
  const raw = safeLocalStorageGet(CONNECTION_PICKER_FAVORITES_STORAGE_KEY);
  if (!raw) return [];
  try {
    return normalizeConnectionPickerFavorites(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function saveConnectionPickerFavorites(favorites: readonly string[]): boolean {
  return safeLocalStorageSet(CONNECTION_PICKER_FAVORITES_STORAGE_KEY, JSON.stringify(normalizeConnectionPickerFavorites(favorites)));
}

export function toggleConnectionPickerFavorite(favorites: readonly string[], value: string): string[] {
  const normalized = normalizeConnectionPickerFavorites(favorites);
  return normalized.includes(value) ? normalized.filter((item) => item !== value) : [...normalized, value];
}

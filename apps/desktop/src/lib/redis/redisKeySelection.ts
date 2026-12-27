import type { RedisKeyInfo } from "@/lib/backend/api";

export type RedisKeySelectionState = "none" | "partial" | "all";
export type RedisKeySelectionSearchMode = "key" | "value" | "all";

export interface RedisKeySelectionSummaryInput {
  loadedCount: number;
  selectedCount: number;
  hasMore: boolean;
  /** True when the view only ever operates on loaded keys (e.g. custom grouping). */
  loadedOnlyScope: boolean;
}

export interface RedisKeySelectionSummary {
  loadedCount: number;
  selectedCount: number;
  state: RedisKeySelectionState;
  allLoadedSelected: boolean;
  allSelected: boolean;
  hasUnloadedKeys: boolean;
}

export interface RedisSearchSelectionContextInput {
  searchMode: RedisKeySelectionSearchMode;
  effectivePattern: string;
  submittedKeyPattern: string;
  localKeySearchActive: boolean;
  valueQuery: string;
  searchPending: boolean;
  hasKeyMetadataFilter: boolean;
}

/**
 * Summarizes the selection state of the currently visible/loaded Redis key set
 * while keeping the boundary between loaded matches and unloaded SCAN pages explicit.
 */
export function summarizeRedisKeySelection(input: RedisKeySelectionSummaryInput): RedisKeySelectionSummary {
  const loadedCount = Math.max(0, Math.floor(input.loadedCount));
  const selectedCount = loadedCount === 0 ? 0 : Math.min(loadedCount, Math.max(0, Math.floor(input.selectedCount)));
  const allLoadedSelected = loadedCount > 0 && selectedCount === loadedCount;
  const hasUnloadedKeys = input.hasMore && !input.loadedOnlyScope;
  const state: RedisKeySelectionState = selectedCount === 0 ? "none" : allLoadedSelected ? "all" : "partial";
  return {
    loadedCount,
    selectedCount,
    state,
    allLoadedSelected,
    allSelected: allLoadedSelected && !hasUnloadedKeys,
    hasUnloadedKeys,
  };
}

/**
 * Decides the next action for the loaded-matches tri-state select-all toggle:
 * selects all currently loaded matches when none/some are selected, or clears when all are selected.
 */
export function nextRedisLoadedSelectionAction(summary: Pick<RedisKeySelectionSummary, "loadedCount" | "allLoadedSelected">): "select-loaded" | "clear" | "noop" {
  if (summary.loadedCount <= 0) return "noop";
  return summary.allLoadedSelected ? "clear" : "select-loaded";
}

/**
 * Restricts candidate raw keys strictly to those present in the active visible projection,
 * preserving first-seen order without duplicates.
 */
export function filterSelectableRedisKeyRaws(candidateKeyRaws: Iterable<string>, selectableKeyRaws: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const keyRaw of candidateKeyRaws) {
    if (!selectableKeyRaws.has(keyRaw) || seen.has(keyRaw)) continue;
    seen.add(keyRaw);
    kept.push(keyRaw);
  }
  return kept;
}

/**
 * Collects display key names for checked keys in the current list order,
 * avoiding leaking internal base64 key_raw transport values to the clipboard.
 */
export function formatSelectedRedisKeyNamesForCopy(keys: readonly Pick<RedisKeyInfo, "key_raw" | "key_display">[], checkedKeyRaws: ReadonlySet<string>): string {
  if (checkedKeyRaws.size === 0 || keys.length === 0) return "";
  const names: string[] = [];
  for (const key of keys) {
    if (checkedKeyRaws.has(key.key_raw)) names.push(key.key_display);
  }
  return names.join("\n");
}

/**
 * Returns true when the browser is displaying a submitted search or metadata-filtered result set
 * (never while a key search edit is still unsubmitted or a value search is debouncing).
 */
export function isRedisSearchSelectionContextActive(input: RedisSearchSelectionContextInput): boolean {
  if (input.hasKeyMetadataFilter) return true;
  if (input.localKeySearchActive) return true;
  if (input.searchMode === "key") {
    return input.submittedKeyPattern !== "*" && input.effectivePattern === input.submittedKeyPattern;
  }
  return input.valueQuery.trim().length > 0 && !input.searchPending;
}

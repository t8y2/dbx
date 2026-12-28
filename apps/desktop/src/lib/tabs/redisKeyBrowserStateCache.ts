import type { RedisKeyInfo } from "@/lib/backend/api";
import type { RedisKeyTypeFilter } from "@/lib/redis/redisKeyTree";

export type RedisKeyBrowserSearchMode = "key" | "value" | "all";

export interface RedisKeyBrowserStateSnapshot {
  /** Implicit key scope captured when this tab opened, independent of search input and later connection edits. */
  defaultKeyFilter?: string;
  /** User-entered Key / value / all search text; never prefilled from the connection scope. */
  searchPattern: string;
  /** Which Redis search mode the toolbar is in. */
  searchMode: RedisKeyBrowserSearchMode;
  /** Fuzzy MATCH wrapping for key-mode searches. */
  fuzzyKeySearch: boolean;
  /** Local filter: only show keys with TTL = -1 in the loaded result set. */
  noExpiryOnly: boolean;
  keyTypeFilter?: RedisKeyTypeFilter;
  keyDetails?: {
    connectionId: string;
    db: number;
    tabs: readonly Pick<RedisKeyInfo, "key_raw" | "key_display">[];
    activeKeyRaw: string | null;
  };
  /** Filter of the tab's submitted key-name search results. */
  resultKeyFilter?: string;
}

// ContentArea renders only the active tab, so RedisKeyBrowser is unmounted on
// every tab switch and remounted when the user comes back. Search conditions
// survive that round trip through this session-scoped cache keyed by tab id —
// the same role documentBrowserStateCache plays for Mongo/ES collection tabs.
// The bound keeps state for long tab sessions from accumulating forever.
const MAX_ENTRIES = 32;
const cache = new Map<string, RedisKeyBrowserStateSnapshot>();

export function restoreRedisKeyBrowserState(stateKey: string): RedisKeyBrowserStateSnapshot | undefined {
  const snapshot = cache.get(stateKey);
  if (!snapshot) return undefined;
  // Refresh LRU recency.
  cache.delete(stateKey);
  cache.set(stateKey, snapshot);
  return snapshot;
}

export function saveRedisKeyBrowserState(stateKey: string, snapshot: RedisKeyBrowserStateSnapshot): void {
  cache.delete(stateKey);
  cache.set(stateKey, snapshot);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearRedisKeyBrowserState(stateKey: string): void {
  cache.delete(stateKey);
}

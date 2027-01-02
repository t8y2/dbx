import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

const STORAGE_KEY = "dbx-redis-channel-history";
const MAX_ENTRIES = 30;

export type RedisChannelHistoryKind = "channel" | "pattern";

// Redis Pub/Sub is not scoped to a database, so the connection alone is enough.
function scopeKey(connectionId: string, kind: RedisChannelHistoryKind): string {
  return `${kind}:${connectionId}`;
}

function readHistory(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorageGet(STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The names used on this connection, newest first. */
export function loadRedisChannelHistory(connectionId: string, kind: RedisChannelHistoryKind): string[] {
  const entries = readHistory()[scopeKey(connectionId, kind)];
  return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_ENTRIES) : [];
}

/** Puts `name` first and returns the new list. Channel names are case-sensitive in Redis. */
export function rememberRedisChannel(connectionId: string, kind: RedisChannelHistoryKind, name: string): string[] {
  const entries = [name, ...loadRedisChannelHistory(connectionId, kind).filter((entry) => entry !== name)].slice(0, MAX_ENTRIES);
  safeLocalStorageSet(STORAGE_KEY, JSON.stringify({ ...readHistory(), [scopeKey(connectionId, kind)]: entries }));
  return entries;
}

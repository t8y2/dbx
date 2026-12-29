import { isTauriRuntime } from "@/lib/backend/tauriRuntime";

/** Directory (under the app data dir) where oversized open-tab SQL bodies are spilled. */
export const OPEN_TAB_RECOVERY_DIR = "open-tab-recovery";

function safeFileStem(tabId: string): string {
  return tabId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "tab";
}

/**
 * Persist one oversized editor SQL body next to the app data so the session
 * snapshot stored in `dbx.db` stays small. Returns the absolute file path, or
 * `null` when unavailable (web runtime, permission errors) — in that case the
 * tab simply restores with a truncated preview and no recovery path.
 */
export async function writeOpenTabSqlRecovery(tabId: string, sql: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<string>("save_open_tab_recovery", { stem: safeFileStem(tabId), sql });
  } catch (error) {
    console.warn("[DBX][open-tabs:sql-spill:error]", error);
    return null;
  }
}

async function recoveryExists(path: string) {
  try {
    const { exists } = await import("@tauri-apps/plugin-fs");
    return await exists(path);
  } catch {
    return false;
  }
}

/** Called inside the ordered workspace save queue. Keep only the latest
 * successfully written body for each live spill, including closed drafts. */
export function createSqlRecoveryWriter(write = writeOpenTabSqlRecovery, exists = recoveryExists) {
  const saved = new Map<string, { sql: string; path: string }>();
  return async (spills: readonly { tabId: string; sql: string }[]) => {
    const live = new Set(spills.map((spill) => spill.tabId));
    for (const id of saved.keys()) if (!live.has(id)) saved.delete(id);
    const paths = new Map<string, string>();
    // Avoid holding multiple multi-megabyte IPC arguments at the same time.
    for (const { tabId, sql } of spills) {
      const previous = saved.get(tabId);
      const path = previous?.sql === sql && (await exists(previous.path)) ? previous.path : await write(tabId, sql);
      if (!path) {
        saved.delete(tabId);
        continue;
      }
      saved.set(tabId, { sql, path });
      paths.set(tabId, path);
    }
    return paths;
  };
}

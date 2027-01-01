import { withExternalSqlFileAccess } from "@/lib/sql/externalSqlFileChanges";
import { computed, onScopeDispose, reactive, ref, watch } from "vue";
import { isSqlOrScriptFilePath } from "@/lib/sql/sqlFileOpen";
import type { QueryTab } from "@/types/database";
import type { ExternalSqlFileWriteResult } from "@/lib/backend/tauri";

type Document = Pick<QueryTab, "id" | "externalSqlPath" | "sql" | "originalSql" | "externalSqlFileVersion" | "externalSqlEncoding" | "externalSqlFileMissing" | "externalSqlIgnoredFileVersion">;
type Write = (path: string, sql: string, options: { expectedContentHash: string; encoding: string }) => Promise<ExternalSqlFileWriteResult>;
const limit = 256 * 1024;
interface FileState {
  path: string;
  enabled: boolean;
  saving: boolean;
  versions: { sql: string; at: number }[];
}

interface SaveActions<T extends Document> {
  format: (tab: T) => Promise<string>;
  write: Write;
  update: (id: string, sql: string) => void;
  saved: (tab: T, version: NonNullable<QueryTab["externalSqlFileVersion"]>, sql: string) => void;
}
export function useExternalSqlRevisions<T extends Document>(tabs: () => T[], actions: SaveActions<T>, onPause: () => void) {
  const tracked = reactive(new Map<string, FileState>());
  const selected = ref("");
  const state = computed(() => tracked.get(selected.value));
  const current = computed(() => tabs().find((tab) => tab.id === selected.value));
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function record(file: FileState, sql: string | undefined) {
    if (sql === undefined || sql.length > limit || file.versions[0]?.sql === sql) return;
    file.versions.unshift({ sql, at: Date.now() });
    file.versions.length = Math.min(file.versions.length, 10);
  }
  function canSave(tab: Document) {
    return !!tab.externalSqlPath && isSqlOrScriptFilePath(tab.externalSqlPath) && !!tab.externalSqlFileVersion?.contentHash && !tab.externalSqlFileMissing && !tab.externalSqlIgnoredFileVersion && tab.originalSql !== undefined && tab.sql.length <= limit && tab.originalSql.length <= limit;
  }
  function openHistory(id: string) {
    const tab = tabs().find((entry) => entry.id === id);
    if (!tab?.externalSqlPath || !isSqlOrScriptFilePath(tab.externalSqlPath)) return;
    const path = tab.externalSqlPath;
    if (tracked.get(id)?.path !== path) tracked.set(id, { path, enabled: false, saving: false, versions: [] });
    record(tracked.get(id)!, tab.originalSql);
    selected.value = id;
  }
  function restore(index: number) {
    const file = state.value;
    const tab = current.value;
    const version = file?.versions[index];
    if (!version || !file || !tab || file.saving || tab.externalSqlPath !== file.path || tab.sql.length > limit || tab.sql === version.sql) return;
    file.enabled = false;
    record(file, tab.sql);
    actions.update(tab.id, version.sql);
    selected.value = "";
  }
  function cancel(id: string) {
    clearTimeout(timers.get(id));
    timers.delete(id);
  }
  function schedule(id: string, file: FileState) {
    cancel(id);
    const tab = tabs().find((item) => item.id === id);
    if (tab?.externalSqlPath !== file.path) {
      tracked.delete(id);
      if (selected.value === id) selected.value = "";
      return;
    }
    if (!file.enabled || file.saving || selected.value === id || tab.sql === tab.originalSql) return;
    if (!canSave(tab) || !tab.sql.trim()) {
      file.enabled = false;
      onPause();
      return;
    }
    const timer = setTimeout(() => {
      void withExternalSqlFileAccess(file.path, async () => {
        // Editing, closing or a completed manual save can cancel a timer
        // after it fires but before this path is available.
        if (timers.get(id) !== timer) return;
        timers.delete(id);
        await save(tab, file);
      });
    }, 2000);
    timers.set(id, timer);
  }
  async function save(tab: T, file: FileState) {
    const id = tab.id;
    if (tracked.get(id) !== file || !file.enabled || file.saving || selected.value === id || !canSave(tab) || !tab.sql.trim() || tab.sql === tab.originalSql || tab.externalSqlPath !== file.path || !tabs().includes(tab)) return;
    const before = tab.originalSql;
    const input = tab.sql;
    const encoding = tab.externalSqlEncoding;
    const hash = tab.externalSqlFileVersion!.contentHash;
    file.saving = true;
    try {
      const sql = await actions.format(tab);
      // Formatting can outlive an edit, a manual save or a tab switch.
      if (tracked.get(id) !== file || !tabs().includes(tab) || !file.enabled || selected.value === id || tab.externalSqlPath !== file.path || tab.sql !== input || tab.externalSqlEncoding !== encoding || tab.originalSql !== before || tab.externalSqlFileVersion?.contentHash !== hash || !canSave(tab))
        return;
      if (!sql.trim() || sql.length > limit) {
        file.enabled = false;
        onPause();
        return;
      }
      const result = await actions.write(file.path, sql, { expectedContentHash: hash, encoding: encoding ?? "auto" });
      if (tracked.get(id) !== file || !tabs().includes(tab) || tab.externalSqlPath !== file.path) return;
      if (result.kind !== "written" || tab.externalSqlFileVersion?.contentHash !== hash || tab.originalSql !== before || tab.externalSqlIgnoredFileVersion || tab.externalSqlFileMissing) {
        file.enabled = false;
        onPause();
        return;
      }
      record(file, before);
      // Preserve newer edits made while the write was in flight.
      if (tab.sql === input && sql !== input) actions.update(tab.id, sql);
      actions.saved(tab, result.version, sql);
    } catch {
      if (tracked.get(id) === file && tabs().includes(tab)) {
        file.enabled = false;
        onPause();
      }
    } finally {
      file.saving = false;
      if (tracked.get(id) === file) schedule(id, file);
    }
  }
  watch(
    () =>
      [...tracked].map(([id, file]) => {
        const tab = tabs().find((item) => item.id === id);
        return [id, tab?.externalSqlPath, tab?.sql, tab?.originalSql, tab?.externalSqlFileVersion?.contentHash, tab?.externalSqlIgnoredFileVersion, tab?.externalSqlFileMissing, file.enabled, selected.value === id] as const;
      }),
    (rows, prior) => {
      for (const row of rows) {
        const previous = prior?.find((item) => item[0] === row[0]);
        if (previous && row.every((value, index) => previous[index] === value)) continue;
        const file = tracked.get(row[0]);
        if (file) {
          if (previous && previous[1] === row[1] && previous[3] !== row[3]) record(file, previous[3]);
          schedule(row[0], file);
        }
      }
    },
  );
  onScopeDispose(() => {
    for (const id of timers.keys()) cancel(id);
    tracked.clear();
  });
  return { openHistory, current, selected, state, canSave, restore };
}

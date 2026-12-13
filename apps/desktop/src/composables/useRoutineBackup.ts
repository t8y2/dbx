import { reactive } from "vue";
import * as api from "@/lib/backend/api";
import i18n from "@/i18n";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { chooseRoutineBackupName, isValidRoutineBackupName, rewriteRoutineCreateName, supportsRoutineBackup, type RoutineBackupObjectType } from "@/lib/routine/routineBackup";

export interface RoutineBackupSource {
  connectionId: string;
  database: string;
  schema?: string;
  name: string;
  objectType: RoutineBackupObjectType;
  signature?: string;
  catalog?: string;
}

export interface RoutineBackupState {
  open: boolean;
  busy: boolean;
  error: string;
  name: string;
  initialName: string;
  sourceLabel: string;
  objectType: RoutineBackupObjectType;
  source: RoutineBackupSource | undefined;
}

/**
 * Shared "save a routine as a timestamped backup" flow for the sidebar tree and
 * the object browser. The original object is never dropped or rewritten: the
 * SHOW CREATE text is copied with only its declaration name replaced, keeping
 * DEFINER and the body byte-for-byte for a fast, exact restore.
 */
export function useRoutineBackup() {
  const state = reactive<RoutineBackupState>({
    open: false,
    busy: false,
    error: "",
    name: "",
    initialName: "",
    sourceLabel: "",
    objectType: "PROCEDURE",
    source: undefined,
  });
  let onSaved: (() => void) | undefined;

  const t = (key: string, values?: Record<string, unknown>) => i18n.global.t(key, values ?? {});
  const { toast } = useToast();

  function openBackup(source: RoutineBackupSource, options?: { onSaved?: () => void; nameExists?: (name: string) => boolean }) {
    const config = useConnectionStore().getConfig(source.connectionId);
    if (!supportsRoutineBackup(effectiveDatabaseTypeForConnection(config) ?? config?.db_type)) return;
    const initialName = chooseRoutineBackupName(source.name, options?.nameExists ?? (() => false));
    state.source = source;
    state.objectType = source.objectType;
    state.initialName = initialName;
    state.name = initialName;
    state.sourceLabel = [source.database, source.schema && source.schema !== source.database ? source.schema : undefined, source.name].filter(Boolean).join(".");
    state.error = "";
    state.busy = false;
    state.open = true;
    onSaved = options?.onSaved;
  }

  function close() {
    state.open = false;
    onSaved = undefined;
  }

  async function confirm(name: string): Promise<boolean> {
    const source = state.source;
    if (!source || state.busy) return false;
    const targetName = name.trim();
    if (!isValidRoutineBackupName(targetName)) {
      state.error = t("objects.routineBackupNameRequired");
      return false;
    }
    const connection = useConnectionStore().getConfig(source.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
    if (!supportsRoutineBackup(databaseType)) {
      state.error = t("objects.routineBackupUnsupported");
      return false;
    }

    state.busy = true;
    state.error = "";
    try {
      const loaded = await api.getObjectSource(source.connectionId, source.database, source.schema || source.database, source.name, source.objectType, source.signature);
      const sql = rewriteRoutineCreateName(loaded.source, targetName, source.objectType);
      if (!sql) {
        state.error = t("objects.routineBackupSourceUnavailable", { name: source.name });
        return false;
      }
      const executed = await executeWithProductionSqlGuard({
        connection,
        database: source.database,
        sql,
        source: t("objects.routineBackupGuardSource"),
        execute: async () => {
          await api.executeQuery(source.connectionId, source.database, sql, source.schema || source.database);
          return true;
        },
      });
      if (!executed) return false;
      state.open = false;
      toast(t("objects.routineBackupSuccess", { name: targetName }), 2500);
      onSaved?.();
      return true;
    } catch (e: unknown) {
      state.error = t("objects.routineBackupFailed", { message: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      state.busy = false;
    }
  }

  return { state, openBackup, close, confirm };
}

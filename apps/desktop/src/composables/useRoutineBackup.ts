import { reactive } from "vue";
import * as api from "@/lib/backend/api";
import i18n from "@/i18n";
import { useToast } from "@/composables/useToast";
import { useConnectionStore } from "@/stores/connectionStore";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { buildRoutineRenameObjectSourceStatements, executeObjectSourceSave } from "@/lib/table/objectSourceEditor";
import { chooseRoutineBackupName, isValidRoutineBackupName, stripRoutineDefiner, supportsRoutineBackup, type RoutineBackupObjectType } from "@/lib/routine/routineBackup";

/** Read side: the routine being copied. Only used to load its definition. */
export interface RoutineBackupSource {
  connectionId: string;
  database: string;
  schema?: string;
  name: string;
  objectType: RoutineBackupObjectType;
  signature?: string;
  catalog?: string;
}

/** Write side: the node or browser tab where the backup is created. */
export interface RoutineBackupTarget {
  connectionId: string;
  database: string;
  schema?: string;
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
  target: RoutineBackupTarget | undefined;
}

/**
 * Shared "save a routine as a timestamped backup" flow for the sidebar tree and
 * the object browser. The original object is never dropped or rewritten: the
 * SHOW CREATE text is fed to the backend rename builder with the backup name so
 * the declaration is rewritten by the canonical parser while the body is kept.
 * Source (clipboard) and target (paste destination) stay separate so pasting
 * into another database/connection writes to the target.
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
    target: undefined,
  });
  let onSaved: (() => void) | undefined;

  const t = (key: string, values?: Record<string, unknown>) => i18n.global.t(key, values ?? {});
  const { toast } = useToast();

  function openBackup(source: RoutineBackupSource, target: RoutineBackupTarget, options?: { onSaved?: () => void; nameExists?: (name: string) => boolean }) {
    const config = useConnectionStore().getConfig(target.connectionId);
    if (!supportsRoutineBackup(effectiveDatabaseTypeForConnection(config) ?? config?.db_type)) return;
    const initialName = chooseRoutineBackupName(source.name, options?.nameExists ?? (() => false));
    state.source = source;
    state.target = target;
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
    const target = state.target;
    if (!source || !target || state.busy) return false;
    const targetName = name.trim();
    if (!isValidRoutineBackupName(targetName)) {
      state.error = t("objects.routineBackupNameRequired");
      return false;
    }
    const targetConnection = useConnectionStore().getConfig(target.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(targetConnection) ?? targetConnection?.db_type;
    if (!supportsRoutineBackup(databaseType)) {
      state.error = t("objects.routineBackupUnsupported");
      return false;
    }
    const targetSchema = target.schema || target.database;

    state.busy = true;
    state.error = "";
    try {
      const loaded = await api.getObjectSource(source.connectionId, source.database, source.schema || source.database, source.name, source.objectType, source.signature);
      // Cross-connection paste must not carry a DEFINER account that does not
      // exist on the target (error 1227). Same-connection keeps it verbatim for
      // an exact restore. This is the single place DEFINER is handled.
      const preparedSource = source.connectionId !== target.connectionId ? stripRoutineDefiner(loaded.source) : loaded.source;
      // name === newName makes the rename builder produce a create-only sequence
      // (validate + DROP IF EXISTS backup + CREATE); the original is never dropped.
      const statements = await buildRoutineRenameObjectSourceStatements({
        databaseType,
        objectType: source.objectType,
        schema: targetSchema,
        name: targetName,
        newName: targetName,
        source: preparedSource,
      });
      if (statements.filter((sql) => sql.trim()).length === 0) {
        state.error = t("objects.routineBackupSourceUnavailable", { name: source.name });
        return false;
      }
      const executed = await executeWithProductionSqlGuard({
        connection: targetConnection,
        database: target.database,
        sql: statements.filter((sql) => sql.trim()).join(";\n"),
        source: t("objects.routineBackupGuardSource"),
        execute: async () => {
          await executeObjectSourceSave(target.connectionId, target.database, databaseType, statements, targetSchema);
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

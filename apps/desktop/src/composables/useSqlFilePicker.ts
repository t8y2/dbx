import { useI18n } from "vue-i18n";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import { useLargeSqlFileStreamingFallback } from "@/composables/useLargeSqlFileFallback";
import * as api from "@/lib/backend/api";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { activeTabExternalSqlFileTarget, resolveExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import { externalSqlFileOpenErrorMessage, externalSqlEditorMaxBytes, queryEditorOpenFileAccept, queryEditorOpenFileFilters, readBrowserSqlFile } from "@/lib/sql/sqlFileOpen";

export function useSqlFilePicker() {
  const { t } = useI18n();
  const queryStore = useQueryStore();
  const connectionStore = useConnectionStore();
  const settingsStore = useSettingsStore();
  const { toast } = useToast();
  const { openInStreamingExecutorOnTooLarge } = useLargeSqlFileStreamingFallback();

  function fileOpenError(error: unknown, name?: string): string {
    const message = externalSqlFileOpenErrorMessage(error, (key, params) => t(key, params));
    return name ? `${name} (${message})` : message;
  }

  function reportOpenFailures(failures: string[]) {
    if (failures.length) toast(t("toolbar.sqlOpenFailed", { message: failures.join("\n") }), 5000);
  }

  async function openSqlFile() {
    // Capture the initiating query's context before the asynchronous picker:
    // another tab may become active while the user chooses or reads a file.
    const fallbackTarget = activeTabExternalSqlFileTarget(queryStore.tabs, queryStore.activeTabId, (connectionId) => connectionStore.getConfig(connectionId), { allowMongoScripts: true });
    const connection = connectionStore.getConfig(fallbackTarget.connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(connection) ?? connection?.db_type;
    try {
      if (isTauriRuntime()) {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const selection = await open({
          filters: queryEditorOpenFileFilters(databaseType),
          multiple: true,
        });
        const paths = Array.isArray(selection) ? selection : selection ? [selection] : [];
        const failures: string[] = [];
        for (const path of paths) {
          try {
            const snapshot = await api.readExternalSqlFileSnapshot(path, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb), "auto");
            const target = resolveExternalSqlFileTarget(path, (connectionId) => !!connectionStore.getConfig(connectionId), fallbackTarget);
            queryStore.openExternalSqlFile(target.connectionId, target.database, path, snapshot.content, snapshot.version, target.catalog, target.schema, undefined, snapshot.encoding);
          } catch (error) {
            // The streaming dialog accepts a single editor file as its prefill.
            if (paths.length === 1 && openInStreamingExecutorOnTooLarge(path, error)) continue;
            failures.push(fileOpenError(error, paths.length > 1 ? path.split(/[\\/]/).pop() : undefined));
          }
        }
        reportOpenFailures(failures);
      } else {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = queryEditorOpenFileAccept(databaseType);
        input.multiple = true;
        input.onchange = async () => {
          const files = Array.from(input.files ?? []);
          const failures: string[] = [];
          for (const file of files) {
            try {
              const content = await readBrowserSqlFile(file, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb));
              // Browsers expose only a basename, which cannot identify a file.
              // Even two files named query.sql must get independent tabs.
              queryStore.createTab(fallbackTarget.connectionId, fallbackTarget.database, file.name, "query", fallbackTarget.schema, content, fallbackTarget.catalog, { forceNew: true });
            } catch (error) {
              failures.push(fileOpenError(error, files.length > 1 ? file.name : undefined));
            }
          }
          reportOpenFailures(failures);
        };
        input.click();
      }
    } catch (error) {
      reportOpenFailures([fileOpenError(error)]);
    }
  }

  return { openSqlFile };
}

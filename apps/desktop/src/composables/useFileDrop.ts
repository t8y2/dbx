import { useI18n } from "vue-i18n";
import { uuid } from "@/lib/common/utils";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { getPlatform } from "@/lib/backend/platform";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import { useLargeSqlFileStreamingFallback } from "@/composables/useLargeSqlFileFallback";
import { isSqlFileDialogOpen } from "@/composables/useDialogSources";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, ExternalSqlFileVersion, TreeNode } from "@/types/database";
import { detectDatabaseFileType } from "@/lib/database/databaseFileDetection";
import { isSchemaAware, supportsSqlFileExecution } from "@/lib/database/databaseFeatureSupport";
import { connectionUsesConnectionRootSchemaMode } from "@/lib/database/jdbcDialect";
import { externalSqlEditorMaxBytes, externalSqlFileOpenErrorMessage, isScriptFilePath, isSqlFilePath, readBrowserSqlFile } from "@/lib/sql/sqlFileOpen";
import { activeTabExternalSqlFileTarget, resolveExternalSqlFileTargetForActiveTab } from "@/lib/sql/externalSqlFileTarget";

function getDataFileQuery(path: string): Promise<string | undefined> {
  return api.buildDroppedFilePreviewSql({ path });
}

// Tree IDs join names with colons, so database "db:sales" can share an ID
// with schema "sales" under "db". Only use an unambiguous live target.
function uniqueDropNode(nodes: TreeNode[], id: string) {
  let match: TreeNode | undefined;
  const pending = [nodes];
  while (pending.length) {
    for (const node of pending.pop()!) {
      if (node.id === id) {
        if (match) return;
        match = node;
      }
      if (node.children?.length) pending.push(node.children);
    }
  }
  return match;
}

export function useFileDrop(appliedUiScale: () => number = () => 1) {
  const { t } = useI18n();
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  const { toast } = useToast();
  const { openInStreamingExecutorOnTooLarge } = useLargeSqlFileStreamingFallback();

  // The dialog consumes its source only on open. A second event can arrive
  // before Vue consumes the first source or while the preview is loading.
  function executorOccupied() {
    return !!connectionStore.sqlFileSource || isSqlFileDialogOpen() || connectionStore.sqlFileExecutionBusy;
  }

  function routeSidebarSqlFiles(paths: string[], position?: { x: number; y: number }): string[] {
    const droppedPaths = paths.filter(isSqlFilePath);
    if (!droppedPaths.length || !position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return paths;

    // Wry passes WebView2 client pixels but GTK widget coordinates and macOS
    // points. Only WebView2 needs the display scale as well as page zoom.
    const platform = getPlatform();
    if (platform === "unknown") return paths;
    const scale = platform === "windows" ? window.devicePixelRatio : appliedUiScale();
    if (!Number.isFinite(scale) || scale <= 0) return paths;
    // Hit-test before asynchronous file work can change the visible tree.
    const row = document.elementFromPoint(position.x / scale, position.y / scale)?.closest<HTMLElement>(".connection-tree-scroll-shell [data-node-id]");
    if (!row?.dataset.nodeId) return paths;
    const node = uniqueDropNode(connectionStore.treeNodes, row.dataset.nodeId);
    // The executor trims identifiers and cannot express an external catalog.
    // Preserve the editor route when the exact target cannot be represented.
    if (!node?.connectionId || !node.database || node.catalog || node.database !== node.database.trim() || node.schema !== node.schema?.trim()) return paths;
    if (node.type !== "database" && !(node.type === "schema" && node.schema)) return paths;
    const config = connectionStore.getConfig(node.connectionId);
    if (!config || !supportsSqlFileExecution(config.db_type)) return paths;
    if (node.schema && !isSchemaAware(config.db_type) && !connectionUsesConnectionRootSchemaMode(config)) return paths;
    if (executorOccupied()) {
      if (connectionStore.sqlFileExecutionBusy) toast(t("welcome.fileOpenFailed", { name: t("sqlFile.title"), message: t("sqlFile.status.running") }), { persistent: true });
      return paths;
    }

    connectionStore.sqlFileSource = { connectionId: node.connectionId, database: node.database, schema: node.schema, droppedPaths };
    return paths.filter((path) => !isSqlFilePath(path));
  }

  async function openDroppedSqlFile(name: string, content: string, path?: string, version?: ExternalSqlFileVersion, encoding?: import("@/types/database").QueryTab["externalSqlEncoding"]) {
    const options = { allowMongoScripts: !isSqlFilePath(name) };
    const target = path
      ? resolveExternalSqlFileTargetForActiveTab(path, queryStore.tabs, queryStore.activeTabId, (connectionId) => connectionStore.getConfig(connectionId), options)
      : activeTabExternalSqlFileTarget(queryStore.tabs, queryStore.activeTabId, (connectionId) => connectionStore.getConfig(connectionId), options);
    // Dropped .js files only open when they resolve to a MongoDB target so they
    // never bind to a relational SQL tab.
    if (!isSqlFilePath(name) && connectionStore.getConfig(target.connectionId)?.db_type !== "mongodb") return;
    if (path) {
      queryStore.openExternalSqlFile(target.connectionId, target.database, path, content, version, target.catalog, target.schema, undefined, encoding);
    } else {
      const tabId = queryStore.createTab(target.connectionId, target.database, name, "query", target.schema, undefined, target.catalog);
      queryStore.updateSql(tabId, content);
    }
    toast(t("welcome.fileOpened", { name }));
  }

  async function setupFileDrop() {
    if (isTauriRuntime()) {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      const webview = getCurrentWebview();
      await webview.onDragDropEvent(async (event) => {
        const routedEvent = new CustomEvent("dbx:tauri-file-drop", {
          detail: event.payload,
          cancelable: true,
        });
        const handledByPanel = !document.dispatchEvent(routedEvent);
        if (event.payload.type !== "drop") return;
        if (handledByPanel) return;
        for (const path of routeSidebarSqlFiles(event.payload.paths, event.payload.position)) {
          const name = path.split("/").pop()?.split("\\").pop() || path;

          const dataQuery = await getDataFileQuery(path);
          if (dataQuery) {
            const config: ConnectionConfig = {
              id: uuid(),
              name: `[Preview] ${name}`,
              db_type: "duckdb",
              driver_profile: "duckdb",
              driver_label: "DuckDB",
              url_params: "",
              host: ":memory:",
              port: 0,
              username: "",
              password: "",
              one_time: true,
            };
            let connectionId: string;
            try {
              connectionId = await api.connectDb(config);
            } catch (e: any) {
              toast(t("welcome.fileOpenFailed", { name, message: e?.message || String(e) }), 5000);
              continue;
            }
            connectionStore.addEphemeralConnection({ ...config, id: connectionId });
            const tabId = queryStore.createTab(connectionId, "", name, "query");
            queryStore.updateSql(tabId, dataQuery);
            queryStore.executeCurrentTab();
            toast(t("welcome.fileOpened", { name }));
            continue;
          }

          if (isScriptFilePath(path)) {
            try {
              const snapshot = await api.readExternalSqlFileSnapshot(path, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb));
              await openDroppedSqlFile(name, snapshot.content, path, snapshot.version, snapshot.encoding);
            } catch (e: any) {
              if (executorOccupied() || !openInStreamingExecutorOnTooLarge(path, e)) {
                toast(t("toolbar.sqlOpenFailed", { message: externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params)) }), 5000);
              }
            }
            continue;
          }

          const dbType = await detectDatabaseFileType(path);
          if (!dbType) continue;
          const config: ConnectionConfig = {
            id: uuid(),
            name,
            db_type: dbType,
            driver_profile: dbType,
            driver_label: dbType === "duckdb" ? "DuckDB" : "SQLite",
            url_params: "",
            host: path,
            port: 0,
            username: "",
            password: "",
          };
          try {
            await connectionStore.addConnection(config);
            await connectionStore.connect(config);
            toast(t("welcome.fileOpened", { name }));
          } catch (e: any) {
            toast(t("welcome.fileOpenFailed", { name, message: e?.message || String(e) }), 5000);
          }
        }
      });
    } else {
      document.addEventListener("drop", (event) => {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return;
        event.preventDefault();
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          if (!isScriptFilePath(file.name)) continue;
          void readBrowserSqlFile(file, externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb))
            .then((content) => openDroppedSqlFile(file.name, content))
            .catch((e: any) => {
              toast(t("toolbar.sqlOpenFailed", { message: externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params)) }), 5000);
            });
        }
      });
      document.addEventListener("dragover", (event) => {
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return;
        for (let i = 0; i < files.length; i++) {
          if (isScriptFilePath(files[i].name)) {
            event.preventDefault();
            return;
          }
        }
      });
    }
  }

  return { setupFileDrop };
}

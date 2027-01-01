import { useI18n } from "vue-i18n";
import { uuid } from "@/lib/common/utils";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import { useLargeSqlFileStreamingFallback } from "@/composables/useLargeSqlFileFallback";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig, ExternalSqlFileVersion } from "@/types/database";
import { detectDatabaseFileType } from "@/lib/database/databaseFileDetection";
import { externalSqlEditorMaxBytes, externalSqlFileOpenErrorMessage, isScriptFilePath, isSqlFilePath, readBrowserSqlFile } from "@/lib/sql/sqlFileOpen";
import { activeTabExternalSqlFileTarget, resolveExternalSqlFileTargetForActiveTab } from "@/lib/sql/externalSqlFileTarget";
import { extractDroppedSqlFilePaths, findSidebarDropNodeElementAtPoint, resolveSidebarSqlFileDropTarget } from "@/lib/sidebar/sidebarSqlFileDrop";

function getDataFileQuery(path: string): Promise<string | undefined> {
  return api.buildDroppedFilePreviewSql({ path });
}

export function useFileDrop() {
  const { t } = useI18n();
  const connectionStore = useConnectionStore();
  const queryStore = useQueryStore();
  const settingsStore = useSettingsStore();
  const { toast } = useToast();
  const { openInStreamingExecutorOnTooLarge } = useLargeSqlFileStreamingFallback();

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
      let highlightedDropNode: HTMLElement | null = null;
      const setHighlightedSidebarNode = (node: HTMLElement | null) => {
        if (highlightedDropNode === node) return;
        if (highlightedDropNode) {
          highlightedDropNode.removeAttribute("data-sql-file-drop-target");
          highlightedDropNode.style.removeProperty("outline");
          highlightedDropNode.style.removeProperty("outline-offset");
          highlightedDropNode.style.removeProperty("background-color");
        }
        highlightedDropNode = node;
        if (highlightedDropNode) {
          highlightedDropNode.setAttribute("data-sql-file-drop-target", "true");
          highlightedDropNode.style.outline = "1px solid var(--primary)";
          highlightedDropNode.style.outlineOffset = "-1px";
          highlightedDropNode.style.backgroundColor = "color-mix(in srgb, var(--primary) 12%, transparent)";
        }
      };

      await webview.onDragDropEvent(async (event) => {
        const routedEvent = new CustomEvent("dbx:tauri-file-drop", {
          detail: event.payload,
          cancelable: true,
        });
        const handledByPanel = !document.dispatchEvent(routedEvent);
        if (event.payload.type === "leave") {
          setHighlightedSidebarNode(null);
          return;
        }
        if (event.payload.type === "enter" || event.payload.type === "over") {
          if (handledByPanel) {
            setHighlightedSidebarNode(null);
            return;
          }
          const paths = "paths" in event.payload ? event.payload.paths : undefined;
          const hasSqlFile = !paths || extractDroppedSqlFilePaths(paths).length > 0;
          if (!hasSqlFile) {
            setHighlightedSidebarNode(null);
            return;
          }
          const hitEl = findSidebarDropNodeElementAtPoint(event.payload.position, window.devicePixelRatio);
          const target = resolveSidebarSqlFileDropTarget(hitEl?.dataset.nodeId, connectionStore.treeNodes, (connectionId) => connectionStore.getConfig(connectionId));
          setHighlightedSidebarNode(target ? hitEl : null);
          return;
        }
        setHighlightedSidebarNode(null);
        if (event.payload.type !== "drop") return;
        if (handledByPanel) return;

        // Dropping .sql file(s) onto a SQL-capable sidebar connection/database/schema node
        // opens the streaming SQL File Execution dialog prefilled with that target (#17827),
        // avoiding loading large SQL files into the editor.
        const droppedSqlPaths = extractDroppedSqlFilePaths(event.payload.paths);
        if (droppedSqlPaths.length > 0) {
          const hitEl = findSidebarDropNodeElementAtPoint(event.payload.position, window.devicePixelRatio);
          const sidebarTarget = resolveSidebarSqlFileDropTarget(hitEl?.dataset.nodeId, connectionStore.treeNodes, (connectionId) => connectionStore.getConfig(connectionId));
          if (sidebarTarget) {
            connectionStore.sqlFileSource = {
              connectionId: sidebarTarget.connectionId,
              database: sidebarTarget.database,
              ...(sidebarTarget.schema ? { schema: sidebarTarget.schema } : {}),
              filePath: droppedSqlPaths[0],
              filePaths: droppedSqlPaths,
            };
            return;
          }
        }

        for (const path of event.payload.paths) {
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
              if (!openInStreamingExecutorOnTooLarge(path, e)) {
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

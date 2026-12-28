<script setup lang="ts">
import { createImeKeydownGuard } from "@/lib/common/imeKeydown";
import { refreshSavedSqlEditorPositions } from "@/lib/app/savedSqlEditorPosition";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import type { CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import {
  ArrowDownAZ,
  ArrowRightLeft,
  ArrowUpAZ,
  ArrowUpDown,
  Calendar,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Clipboard,
  Copy,
  Clock,
  Database,
  Download,
  FilePlus2,
  FileText,
  FolderCog,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  GripVertical,
  Library,
  Loader2,
  LocateFixed,
  MoreHorizontal,
  Pencil,
  Play,
  Trash2,
  Settings,
  Undo2,
  Upload,
  X,
} from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useSqlPanelSearchMode } from "@/composables/useSqlPanelSearchMode";
import SidebarLocateButton from "@/components/sidebar/SidebarLocateButton.vue";
import SqlPanelSearch from "@/components/layout/SqlPanelSearch.vue";
import { SearchableSelect } from "@/components/ui/searchable-select";
import CustomContextMenu, { type ContextMenuItem as CtxMenuItem } from "@/components/ui/CustomContextMenu.vue";
import ConnectionTreeSelect from "@/components/connection/ConnectionTreeSelect.vue";
import SqlLibraryStorageHelp from "./SqlLibraryStorageHelp.vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import SqlLibrarySearchSnippet from "@/components/layout/SqlLibrarySearchSnippet.vue";
import SqlSearchMatchSnippet from "@/components/layout/SqlSearchMatchSnippet.vue";
import SqlFileInteractionSettingsDialog from "@/components/layout/SqlFileInteractionSettingsDialog.vue";
import type { SavedSqlLineMatch, SavedSqlSearchMatchResult } from "@/lib/savedSql/savedSqlSearch";
import { findSqlTodoComments } from "@/lib/savedSql/sqlTodoSearch";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import { useToast } from "@/composables/useToast";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { copySavedSqlFilesToSystemClipboard, isRecentFileClipboardCopy, markFileClipboardCopyHandled } from "@/lib/savedSql/savedSqlFileClipboard";
import { eventTargetAllowsAppClipboardShortcut } from "@/lib/common/clipboard";
import { isCopySidebarSelectionShortcut, isPasteSidebarSelectionShortcut } from "@/lib/editor/keyboardShortcuts";
import * as api from "@/lib/backend/api";
import { externalSqlEditorMaxBytes, externalSqlFileOpenErrorMessage, readBrowserSqlFile } from "@/lib/sql/sqlFileOpen";
import { useSavedSqlStore, type SavedSqlFileSortMode, type SavedSqlFolderSortMode } from "@/stores/savedSqlStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { saveSqlFileOpenMode, useSqlFileOpenMode, type SqlFileOpenMode } from "@/lib/sqlFile/sqlFileInteraction";
import { focusSidebarRenameInput } from "@/lib/sidebar/sidebarRenameFocus";
import { savedSqlFolderBranchFileCount } from "@/lib/savedSql/savedSqlFolderCounts";
import { collectBrowserSavedSqlDirectoryImportFiles, collectSavedSqlDirectoryImportFiles } from "@/lib/savedSql/savedSqlDirectoryImport";
import { savedSqlBatchErrorMessage, savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { savedSqlDatabaseScopeKey } from "@/lib/savedSql/savedSqlDatabaseTree";
import { getSavedSqlDisplayMode, getSavedSqlExpandedConnectionIds, getSavedSqlExpandedFolderIds, saveSavedSqlDisplayMode, saveSavedSqlExpandedConnectionIds, saveSavedSqlExpandedFolderIds, type SavedSqlDisplayMode } from "@/lib/savedSql/savedSqlUiState";
import { ensureSqlExtension, extractCandidateDatabaseFromName, nextAvailableSqlName } from "@/lib/savedSql/savedSqlFileName";
import { savedSqlImportTarget } from "@/lib/savedSql/savedSqlImportTarget";
import { savedSqlDragIntent, savedSqlMarqueeBounds, savedSqlMarqueeIntersects, savedSqlMarqueeScrollStep, type MarqueeBounds, type MarqueePoint } from "@/lib/savedSql/savedSqlMarquee";
import { buildSavedSqlTreeRows, savedSqlFolderBranchMatches, savedSqlSiblingFileIds, type SavedSqlTreeRow, type SavedSqlTreeSortMode } from "@/lib/savedSql/savedSqlTreeRows";
import { savedSqlExecutionTargetFromTab, type SavedSqlOpenTargetMode } from "@/lib/savedSql/savedSqlExecutionTarget";
import { downloadSavedSqlArchive, uniqueSavedSqlExportFileName, exportSavedSqlFileContent } from "@/lib/savedSql/savedSqlExport";
import { orderedListRangeAnchorIndex, orderedListSelectionIntent } from "@/lib/selection/orderedListSelection";
import { hasDragBlockingModifier, isInteractiveDragExclusionTarget, isPrimaryDragButtonHeld, isPrimaryDragStartEvent } from "@/lib/ui/treeNodeDragGuard";
import { resolveExternalSqlFileTarget, unassociatedExternalSqlFileTarget } from "@/lib/sql/externalSqlFileTarget";
import { catalogDatabaseOptionsKey, normalizedQueryTabCatalog, queryCatalogSelectorVisible, useDatabaseOptions } from "@/composables/useDatabaseOptions";
import { formatDatabaseLabel } from "@/lib/database/defaultDatabase";
import { sqlExecutionTargetCapabilities, targetDefaultDatabase, targetUsesConnectionOnlyScope } from "@/lib/database/sqlExecutionTargetCapabilities";
import type { SavedSqlFile, SavedSqlFolder } from "@/types/database";

const { t } = useI18n();
const { toast } = useToast();
const savedSqlStore = useSavedSqlStore();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();
const settingsStore = useSettingsStore();
const { databaseOptions, loadingDatabaseOptions, loadDatabaseOptions, catalogOptions, loadingCatalogOptions, loadCatalogOptions, catalogDatabaseOptions, loadingCatalogDatabaseOptions, loadCatalogDatabaseOptions } = useDatabaseOptions();

const props = defineProps<{
  locateRequest?: { id: number; fileId: string } | null;
}>();

const emit = defineEmits<{
  close: [];
  "locate-handled": [id: number];
  "focus-editor": [tabId: string];
}>();

const UNFILED_DROP_TARGET_ID = "__sql-library-unfiled__";

type DragItemType = "folder" | "file" | "unfiled";
type DropPosition = "before" | "after" | "inside";

const activeConnectionIds = computed(() => new Set(connectionStore.connections.map((c) => c.id)));
const searchInput = ref<InstanceType<typeof SqlPanelSearch> | null>(null);
const directoryInput = ref<HTMLInputElement | null>(null);
let browserImportFolder: SavedSqlFolder | undefined;
const searchInputPending = ref(false);
const typedSearchQuery = ref("");

const searchMode = useSqlPanelSearchMode("library");
const todoMode = computed(() => searchMode.value === "todo");
const searchQuery = computed(() => (todoMode.value ? "todo" : typedSearchQuery.value));
const loadingSearchContent = ref(false);
const unloadedSearchFiles = computed(() => savedSqlStore.allFiles.filter((file) => file.sqlLoaded === false));
const contentSearchActive = computed(() => searchMode.value !== "name" && !!searchQuery.value);
type SavedSqlTodoMatch = { sql: string; dialect: string; result: SavedSqlSearchMatchResult };
let todoMatchCache = new Map<string, SavedSqlTodoMatch>();
const todoMatchesByFile = computed(() => {
  const matches = new Map<string, SavedSqlSearchMatchResult>();
  if (!todoMode.value) return matches;
  const nextCache = new Map<string, SavedSqlTodoMatch>();
  for (const file of savedSqlStore.allFiles) {
    if (file.sqlLoaded === false) continue;
    const sql = file.sql;
    const dialect = resolveSqlDialectId({ databaseType: connectionStore.getConfig(file.connectionId)?.db_type });
    const cached = todoMatchCache.get(file.id);
    const entry = cached && cached.sql === sql && cached.dialect === dialect ? cached : { sql, dialect, result: findSqlTodoComments(sql, 100, dialect) };
    nextCache.set(file.id, entry);
    if (entry.result.totalMatches) matches.set(file.id, entry.result);
  }
  todoMatchCache = nextCache;
  return matches;
});
let lastClickedKey: string | null = null;

async function loadSearchContent() {
  if (searchInputPending.value || loadingSearchContent.value || !contentSearchActive.value || unloadedSearchFiles.value.length === 0) return;
  loadingSearchContent.value = true;
  try {
    await savedSqlStore.ensureAllFilesLoaded();
  } catch {
    // Unloaded files remain visible in the incomplete-search status below.
  } finally {
    loadingSearchContent.value = false;
  }
}

watch(
  () => [searchMode.value, searchQuery.value, searchInputPending.value, unloadedSearchFiles.value.map((file) => file.id).join("\n")],
  () => {
    lastClickedKey = null;
    void loadSearchContent();
  },
  { immediate: true },
);

const sortMode = ref<SavedSqlTreeSortMode>("folder");
const sortMenuOpen = ref(false);
const displayMode = ref<SavedSqlDisplayMode>(getSavedSqlDisplayMode());
const displayModeDraft = ref<SavedSqlDisplayMode>(displayMode.value);
const sortOptions = computed(
  () =>
    [
      { mode: "folder", label: t("sqlFileTree.sortManual"), icon: GripVertical },
      { mode: "name-asc", label: t("sqlLibrary.sortNameAsc"), icon: ArrowDownAZ },
      { mode: "name-desc", label: t("sqlLibrary.sortNameDesc"), icon: ArrowUpAZ },
      { mode: "created", label: t("sqlLibrary.sortByDateCreated"), icon: Calendar },
      { mode: "date", label: t("sqlLibrary.sortByDate"), icon: Clock },
    ] as const,
);
const currentSortOption = computed(() => sortOptions.value.find((option) => option.mode === sortMode.value)!);
const interactionSettingsOpen = ref(false);
const openMode = useSqlFileOpenMode();
const openModeDraft = ref<SqlFileOpenMode>(openMode.value);

function openInteractionSettings() {
  openModeDraft.value = openMode.value;
  displayModeDraft.value = displayMode.value;
  interactionSettingsOpen.value = true;
}

function saveInteractionSettings() {
  openMode.value = openModeDraft.value;
  saveSqlFileOpenMode(openMode.value);
  displayMode.value = displayModeDraft.value;
  saveSavedSqlDisplayMode(displayMode.value);
  interactionSettingsOpen.value = false;
}

function getConnectionLabel(connectionId: string) {
  if (!connectionId) return t("sqlLibrary.unassociated");
  const conn = connectionStore.connections.find((c) => c.id === connectionId);
  return conn?.name || t("sqlLibrary.deletedConnection");
}

function fileLocationLabel(file: SavedSqlFile) {
  if (displayMode.value === "folder") return getConnectionLabel(file.connectionId);
  const connection = connectionStore.getConfig(file.connectionId);
  if (!connection && !file.database) return getConnectionLabel(file.connectionId);
  const database = formatDatabaseLabel(connection, file.database, {
    defaultDatabase: t("editor.defaultDatabase"),
    noDatabase: t("editor.noDatabase"),
  });
  return file.catalog && file.database ? `${file.catalog}.${database}` : database;
}

function connectionColor(connectionId: string) {
  return connectionStore.getConfig(connectionId)?.color || undefined;
}

function folderPath(folder: SavedSqlFolder) {
  const folderById = new Map(savedSqlStore.allFolders.map((item) => [item.id, item]));
  const parts: string[] = [];
  const seen = new Set<string>();
  let current: SavedSqlFolder | undefined = folder;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    parts.unshift(current.name);
    current = current.parentFolderId ? folderById.get(current.parentFolderId) : undefined;
  }
  return parts.join(" / ");
}

function sanitizeFileSystemSegment(name: string) {
  const segment = name.replace(/[<>:"/\\|?*\p{Cc}]/gu, "_").trim();
  return segment && segment !== "." && segment !== ".." ? segment : "untitled";
}

function uniqueExportDirectoryName(name: string, takenNames: Set<string>) {
  const base = sanitizeFileSystemSegment(name);
  let path = base;
  let index = 2;
  while (takenNames.has(path.toLowerCase())) path = `${base} (${index++})`;
  takenNames.add(path.toLowerCase());
  return path;
}

function uniqueImportedName(name: string, takenNames: Set<string>) {
  const resolved = nextAvailableSqlName(name, takenNames);
  // Batch importers reuse one set across files, so the picked name has to stay
  // taken for the rest of their loop.
  takenNames.add(resolved);
  return resolved;
}

function savedSqlImportNameScopeKey(target: Pick<SavedSqlFile, "connectionId" | "catalog" | "database">, folderId?: string) {
  return JSON.stringify([savedSqlDatabaseScopeKey(target), folderId || null]);
}

async function exportSingleFile(file: SavedSqlFile) {
  try {
    const loadedFile = await savedSqlStore.ensureFileContent(file.id);
    if (!loadedFile) return;
    const result = await exportSavedSqlFileContent(loadedFile.sql, loadedFile.name);
    if (result === "saved") toast(t("sqlLibrary.exported"), 2000);
  } catch (e: any) {
    toast(t("sqlLibrary.exportFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function writeSqlLibraryFolder(folder: SavedSqlFolder | undefined, path: string[], writeDirectory: (path: string[]) => Promise<void>, writeFile: (path: string[], content: string) => Promise<void>) {
  await writeDirectory(path);
  const exportedNames = new Set<string>();
  for (const child of savedSqlStore.allFolders.filter((item) => (folder ? item.parentFolderId === folder.id : !item.parentFolderId))) {
    const name = uniqueExportDirectoryName(child.name, exportedNames);
    await writeSqlLibraryFolder(child, [...path, name], writeDirectory, writeFile);
  }
  const files = folder ? savedSqlStore.filesInFolder(folder.id) : savedSqlStore.filesWithoutFolder();
  if (!files.length) return;
  const fileDirectory = [...path];
  if (!folder) {
    fileDirectory.push(uniqueExportDirectoryName(t("sqlLibrary.unfiled"), exportedNames));
    await writeDirectory(fileDirectory);
    exportedNames.clear();
  }
  for (const file of files) {
    const loadedFile = await savedSqlStore.ensureFileContent(file.id);
    if (!loadedFile) continue;
    const fileName = uniqueSavedSqlExportFileName(loadedFile.name, exportedNames);
    await writeFile([...fileDirectory, fileName], loadedFile.sql);
  }
}

async function exportFolderContents(folder?: SavedSqlFolder) {
  try {
    const rootDirName = sanitizeFileSystemSegment(folder?.name || t("savedSql.rootFolder"));
    if (!isTauriRuntime()) {
      const encoder = new TextEncoder();
      const entries: Record<string, Uint8Array> = Object.create(null);
      await writeSqlLibraryFolder(
        folder,
        [rootDirName],
        async (path) => {
          entries[`${path.join("/")}/`] = new Uint8Array();
        },
        async (path, content) => {
          entries[path.join("/")] = encoder.encode(content);
        },
      );
      await downloadSavedSqlArchive(entries, `${rootDirName}.zip`);
      toast(t("sqlLibrary.exported"), 2000);
      return;
    }

    const { open } = await import("@tauri-apps/plugin-dialog");
    const { mkdir, writeTextFile } = await import("@tauri-apps/plugin-fs");
    const { join } = await import("@tauri-apps/api/path");
    const targetDir = await open({
      directory: true,
      multiple: false,
      recursive: true,
      title: folder ? t("sqlLibrary.exportFolder") : t("sqlLibrary.exportLibrary"),
    });
    if (!targetDir || Array.isArray(targetDir)) return;

    await writeSqlLibraryFolder(
      folder,
      [rootDirName],
      async (path) => mkdir(await join(targetDir, ...path), { recursive: true }),
      async (path, content) => writeTextFile(await join(targetDir, ...path), content),
    );
    toast(t("sqlLibrary.exported"), 2000);
  } catch (e: any) {
    toast(t("sqlLibrary.exportFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function collectSqlFilesRecursively(dir: string) {
  return collectSavedSqlDirectoryImportFiles(await api.listSqlFilesInFolder(dir));
}

function importedFolderCacheKey(parentFolderId: string | undefined, name: string) {
  return JSON.stringify([parentFolderId || "", name]);
}

async function resolveImportedFolder(connectionId: string, rootFolderId: string | undefined, folderNames: string[], folderCache: Map<string, SavedSqlFolder>) {
  let parentFolderId = rootFolderId;
  for (const name of folderNames) {
    const cacheKey = importedFolderCacheKey(parentFolderId, name);
    let folder = folderCache.get(cacheKey);
    if (!folder) {
      folder = savedSqlStore.listChildFolders(connectionId, parentFolderId).find((candidate) => candidate.name === name);
      if (!folder) folder = await savedSqlStore.createFolder(connectionId, name, parentFolderId);
      folderCache.set(cacheKey, folder);
    }
    parentFolderId = folder.id;
  }
  return parentFolderId;
}

async function importDirectoryIntoLibrary(targetFolder?: SavedSqlFolder, browserFiles?: File[]) {
  if (!isTauriRuntime() && !browserFiles) {
    browserImportFolder = targetFolder;
    directoryInput.value?.click();
    return;
  }

  try {
    let importFiles;
    if (browserFiles) {
      importFiles = collectBrowserSavedSqlDirectoryImportFiles(browserFiles);
    } else {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        directory: true,
        multiple: false,
        recursive: true,
        title: t("sqlLibrary.importDirectory"),
      });
      if (!selected || Array.isArray(selected)) return;
      importFiles = await collectSqlFilesRecursively(selected);
    }
    if (importFiles.length === 0) {
      toast(t("sqlLibrary.importNone"), 3000);
      return;
    }

    const folderCache = new Map<string, SavedSqlFolder>();
    const takenNamesByScope = new Map<string, Set<string>>();
    const folderConnectionId = targetFolder?.connectionId || connectionStore.activeConnectionId || "";
    const folderFiles = targetFolder ? savedSqlStore.filesInFolder(targetFolder.id) : [];
    const folderFallbackDb = folderFiles.find((f) => f.database)?.database;
    const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
    const activeTabDb = activeTab?.connectionId === folderConnectionId && activeTab.database ? activeTab.database : undefined;
    const config = folderConnectionId ? connectionStore.getConfig(folderConnectionId) : undefined;
    const defaultDb = config ? targetDefaultDatabase(config) || config.database : "";
    const fallbackDb = folderFallbackDb || activeTabDb || defaultDb || "";
    const maxBytes = externalSqlEditorMaxBytes(settingsStore.editorSettings.externalSqlEditorMaxMb);

    for (const file of importFiles) {
      const content = file.browserFile ? await readBrowserSqlFile(file.browserFile, maxBytes) : await api.readExternalSqlFile(file.path, maxBytes);
      const sourceTarget = resolveExternalSqlFileTarget(file.path, (connectionId) => !!connectionStore.getConfig(connectionId), unassociatedExternalSqlFileTarget());
      const candidateDb = extractCandidateDatabaseFromName(file.name) || (file.folderNames.length > 0 ? extractCandidateDatabaseFromName(file.folderNames[file.folderNames.length - 1]) : undefined);
      const effectiveFallbackDb = candidateDb || fallbackDb;
      const importTarget = savedSqlImportTarget(sourceTarget, targetFolder, effectiveFallbackDb);
      const folderId = await resolveImportedFolder(folderConnectionId, targetFolder?.id, file.folderNames, folderCache);
      const nameScopeKey = savedSqlImportNameScopeKey(importTarget, folderId);
      let takenNames = takenNamesByScope.get(nameScopeKey);
      if (!takenNames) {
        const filesInTargetFolder = folderId ? savedSqlStore.filesInFolder(folderId) : savedSqlStore.filesWithoutFolder();
        takenNames = new Set(filesInTargetFolder.filter((savedFile) => savedSqlDatabaseScopeKey(savedFile) === savedSqlDatabaseScopeKey(importTarget)).map((savedFile) => savedFile.name));
        takenNamesByScope.set(nameScopeKey, takenNames);
      }
      const displayName = uniqueImportedName(file.name, takenNames);
      await savedSqlStore.saveFile({
        connectionId: importTarget.connectionId,
        folderId,
        name: displayName,
        database: importTarget.database,
        catalog: importTarget.catalog,
        sql: content,
      });
    }

    toast(t("sqlLibrary.imported", { count: importFiles.length }), 2500);
  } catch (e: any) {
    const message = e?.code === "SAVED_SQL_NAME_CONFLICT" ? savedSqlErrorMessage(e, t) : externalSqlFileOpenErrorMessage(e, (key, params) => t(key, params));
    toast(t("sqlLibrary.importFailed", { message }), 5000);
  }
}

function importBrowserDirectory(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  const targetFolder = browserImportFolder;
  browserImportFolder = undefined;
  if (files.length) void importDirectoryIntoLibrary(targetFolder, files);
}

async function chooseSyncDirectory() {
  if (!isTauriRuntime()) {
    toast(t("sqlLibrary.desktopOnly"), 4000);
    return;
  }

  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      directory: true,
      multiple: false,
      recursive: true,
      title: t("sqlLibrary.chooseSyncDirectory"),
    });
    if (!selected || Array.isArray(selected)) return;

    await settingsStore.updateDesktopSettings({ saved_sql_sync_dir: selected });
    await savedSqlStore.syncToLocalDirectory();
    toast(t("sqlLibrary.syncDirectorySaved"), 2500);
  } catch (e: any) {
    toast(t("sqlLibrary.syncDirectoryFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function disableSyncDirectory() {
  try {
    await settingsStore.updateDesktopSettings({ saved_sql_sync_dir: null });
    toast(t("sqlLibrary.syncDirectoryDisabled"), 2500);
  } catch (e: any) {
    toast(t("sqlLibrary.syncDirectoryFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function openSqlStorageDirectory() {
  if (!isTauriRuntime()) {
    toast(t("sqlLibrary.desktopOnly"), 4000);
    return;
  }

  const syncDir = settingsStore.desktopSettings.saved_sql_sync_dir?.trim();
  if (!syncDir) {
    toast(t("sqlLibrary.noSyncDirectory"), 3000);
    return;
  }
  try {
    await api.openSavedSqlStorageDir(syncDir);
  } catch (e: any) {
    toast(t("sqlLibrary.openDirectoryFailed", { message: e?.message || String(e) }), 5000);
  }
}

function fileMatchesQuery(file: SavedSqlFile) {
  if (todoMode.value) return todoMatchesByFile.value.has(file.id);
  const q = searchQuery.value;
  if (!q) return true;
  return (searchMode.value === "name" ? file.name : file.sql).toLowerCase().includes(q);
}

function folderMatchesQuery(folder: SavedSqlFolder) {
  const q = searchQuery.value;
  if (!q) return true;
  return searchMode.value === "name" && folder.name.toLowerCase().includes(q);
}

function childFolders(parentFolderId?: string) {
  return savedSqlStore.allFolders.filter((folder) => (folder.parentFolderId || "") === (parentFolderId || ""));
}

function descendantFolders(parentFolderId: string): SavedSqlFolder[] {
  const direct = childFolders(parentFolderId);
  return direct.flatMap((folder) => [folder, ...descendantFolders(folder.id)]);
}

function folderBranchMatchesQuery(folder: SavedSqlFolder) {
  if (!searchQuery.value) return true;
  return savedSqlFolderBranchMatches(folder, savedSqlStore.allFolders, savedSqlStore.allFiles, folderMatchesQuery, fileMatchesQuery);
}

function filesInFolder(folderId: string) {
  const folder = savedSqlStore.allFolders.find((item) => item.id === folderId);
  const includeAllFilesForMatchedFolder = !!folder && !!searchQuery.value && folderMatchesQuery(folder);
  return savedSqlStore.filesInFolder(folderId).filter((file) => includeAllFilesForMatchedFolder || fileMatchesQuery(file));
}

function folderFileCount(folderId: string) {
  return savedSqlFolderBranchFileCount(folderId, savedSqlStore.allFolders, filesInFolder);
}

function allFilesInFolderBranch(folderId: string): SavedSqlFile[] {
  const branchFolderIds = [folderId, ...descendantFolders(folderId).map((f) => f.id)];
  return savedSqlStore.allFiles.filter((file) => file.folderId && branchFolderIds.includes(file.folderId));
}

const treeRows = computed<SavedSqlTreeRow[]>(() =>
  buildSavedSqlTreeRows(savedSqlStore.allFolders, savedSqlStore.allFiles, {
    mode: sortMode.value,
    isFolderExpanded,
    folderMatches: searchQuery.value ? folderMatchesQuery : undefined,
    fileMatches: searchQuery.value ? fileMatchesQuery : undefined,
  }),
);

type SavedSqlDisplayRow = { type: "connection"; key: string; connectionId: string; label: string; fileCount: number } | SavedSqlTreeRow;

const expandedConnections = ref<Set<string>>(getSavedSqlExpandedConnectionIds());

function saveExpandedConnectionsState() {
  saveSavedSqlExpandedConnectionIds(expandedConnections.value);
}

function connectionGroupLabel(connectionId: string) {
  return getConnectionLabel(connectionId);
}

const connectionGroups = computed(() => {
  const connectionIds = new Set<string>([...savedSqlStore.allFolders.map((folder) => folder.connectionId), ...savedSqlStore.allFiles.map((file) => file.connectionId)]);
  const knownIds = new Set(connectionStore.connections.map((connection) => connection.id));
  const orderedIds = [
    ...connectionStore.connections.map((connection) => connection.id).filter((id) => connectionIds.has(id)),
    ...[...connectionIds].filter((id) => !knownIds.has(id)).sort((left, right) => connectionGroupLabel(left).localeCompare(connectionGroupLabel(right), undefined, { numeric: true, sensitivity: "base" })),
  ];

  return orderedIds
    .map((connectionId) => {
      const folders = savedSqlStore.allFolders.filter((folder) => folder.connectionId === connectionId);
      const files = savedSqlStore.allFiles.filter((file) => file.connectionId === connectionId);
      const rows = buildSavedSqlTreeRows(folders, files, {
        mode: sortMode.value,
        isFolderExpanded,
        folderMatches: searchQuery.value ? folderMatchesQuery : undefined,
        fileMatches: searchQuery.value ? fileMatchesQuery : undefined,
      });
      return {
        key: `connection:${connectionId || "unassociated"}`,
        connectionId,
        label: connectionGroupLabel(connectionId),
        fileCount: files.length,
        rows,
      };
    })
    .filter((group) => group.rows.length > 0);
});

function isConnectionExpanded(connectionId: string) {
  return expandedConnections.value.has(connectionId);
}

function toggleConnection(connectionId: string) {
  const next = new Set(expandedConnections.value);
  if (next.has(connectionId)) next.delete(connectionId);
  else next.add(connectionId);
  expandedConnections.value = next;
  saveExpandedConnectionsState();
}

const displayRows = computed<SavedSqlDisplayRow[]>(() => {
  if (displayMode.value === "folder") return treeRows.value;
  const rows: SavedSqlDisplayRow[] = [];
  for (const group of connectionGroups.value) {
    rows.push({ type: "connection", key: group.key, connectionId: group.connectionId, label: group.label, fileCount: group.fileCount });
    if (isConnectionExpanded(group.connectionId)) {
      rows.push(
        ...group.rows.map((row) => ({
          ...row,
          depth: row.depth + 1,
        })),
      );
    }
  }
  return rows;
});

const selectableTreeRows = computed<SavedSqlTreeRow[]>(() => displayRows.value.filter((row): row is SavedSqlTreeRow => row.type === "folder" || row.type === "file"));

const hasAnyVisibleItem = computed(() => displayRows.value.length > 0);

const expandedFolders = ref<Set<string>>(getSavedSqlExpandedFolderIds());

function saveExpandedFoldersState() {
  saveSavedSqlExpandedFolderIds(expandedFolders.value);
}

// Prune deleted folder IDs when folder list is loaded or modified.
watch(
  () => savedSqlStore.allFolders.map((folder) => folder.id),
  (folderIds) => {
    if (folderIds.length === 0 || expandedFolders.value.size === 0) return;
    const validIds = new Set(folderIds);
    const pruned = new Set([...expandedFolders.value].filter((id) => validIds.has(id)));
    if (pruned.size !== expandedFolders.value.size) {
      expandedFolders.value = pruned;
      saveExpandedFoldersState();
    }
  },
);

function collapseAllFolders() {
  if (expandedFolders.value.size === 0 && expandedConnections.value.size === 0) return;
  expandedFolders.value = new Set();
  expandedConnections.value = new Set();
  saveExpandedFoldersState();
  saveExpandedConnectionsState();
}

function hasAnyFolder(): boolean {
  return savedSqlStore.allFolders.length > 0 || connectionGroups.value.length > 0;
}

function toggleFolder(folderId: string) {
  if (suppressNextRowClick.value) return;
  // While a search is active, matched branches are force-expanded for
  // visibility; toggling them would only mutate hidden state that surprises
  // after the search is cleared, so treat the click as a no-op.
  if (searchQuery.value) {
    const folder = savedSqlStore.allFolders.find((candidate) => candidate.id === folderId);
    if (folder && folderBranchMatchesQuery(folder)) return;
  }
  const next = new Set(expandedFolders.value);
  if (next.has(folderId)) next.delete(folderId);
  else next.add(folderId);
  expandedFolders.value = next;
  saveExpandedFoldersState();
}

function isFolderExpanded(folder: SavedSqlFolder) {
  // 搜索激活时,命中的分支自动展开以便直接看到匹配文件;否则遵循折叠状态。
  if (searchQuery.value && folderBranchMatchesQuery(folder)) return true;
  return expandedFolders.value.has(folder.id);
}

async function openNewFolderInput(parentFolderId?: string) {
  const parent = parentFolderId ? savedSqlStore.allFolders.find((folder) => folder.id === parentFolderId) : undefined;
  if (parentFolderId && !parent) return;
  const connectionId = parent?.connectionId || connectionStore.connections[0]?.id;
  if (!connectionId) return;
  if (parent?.id) {
    expandedFolders.value = new Set([...expandedFolders.value, parent.id]);
    saveExpandedFoldersState();
  }
  try {
    const folder = await savedSqlStore.createFolder(connectionId, t("savedSql.newFolderDefault"), parent?.id);
    searchInput.value?.clear();
    startRenameFolder(folder);
  } catch (e: any) {
    toast(t("savedSql.createFolderFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function openNewQueryInFolder(folder?: SavedSqlFolder) {
  const connectionId = folder?.connectionId || connectionStore.activeConnectionId || connectionStore.connections[0]?.id;
  if (!connectionId) return;
  if (folder?.id) {
    expandedFolders.value = new Set([...expandedFolders.value, folder.id]);
    saveExpandedFoldersState();
  }

  const folderFiles = folder ? savedSqlStore.filesInFolder(folder.id) : [];
  const folderFallbackDb = folderFiles.find((f) => f.database)?.database;
  const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
  const activeTabDb = activeTab?.connectionId === connectionId && activeTab.database ? activeTab.database : undefined;
  const config = connectionStore.getConfig(connectionId);
  const defaultDb = config ? targetDefaultDatabase(config) || config.database : "";
  const database = folderFallbackDb || activeTabDb || defaultDb || "";

  const target = { connectionId, database };
  const filesInTargetFolder = folder ? savedSqlStore.filesInFolder(folder.id) : savedSqlStore.filesWithoutFolder();
  const takenNames = new Set(filesInTargetFolder.filter((file) => savedSqlDatabaseScopeKey(file) === savedSqlDatabaseScopeKey(target)).map((file) => file.name));
  const name = uniqueImportedName("new_query.sql", takenNames);
  try {
    const file = await savedSqlStore.saveFile({
      connectionId,
      folderId: folder?.id,
      name,
      database,
      sql: "",
    });
    const tabId = queryStore.openSavedSql(file);
    connectionStore.activeConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? file.connectionId;
    // New files should behave like newly-created folders: the default name is
    // immediately editable, with the extension excluded from the selection.
    startRenameFile(file, { restoreFocusAfterEditorMount: true });
  } catch (error) {
    toast(t("savedSql.saveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

// Batch selection state
const selectedFileIds = ref<Set<string>>(new Set());
const selectedFolderIds = ref<Set<string>>(new Set());
const lastClickedItemIndex = ref<number | null>(null); // Unified index for both folders and files
// Keep keyboard focus identity separate from the double-click/range-selection state.
let focusedItemKey: string | null = null;

// Active item state (single selection highlight, like left sidebar)
const activeItemId = ref<string | null>(null);
const activeItemType = ref<"file" | "folder" | null>(null);
const activeSavedSqlId = computed(() => queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId)?.savedSqlId ?? null);
const libraryTree = ref<HTMLElement | null>(null);
const currentSavedSqlFile = computed(() => (activeSavedSqlId.value ? savedSqlStore.getFile(activeSavedSqlId.value) : undefined));

async function locateFile(fileId: string) {
  lastClickedKey = null;
  const file = savedSqlStore.getFile(fileId);
  if (!file) return;
  if (searchInputPending.value || !selectableTreeRows.value.some((row) => row.type === "file" && row.file.id === file.id)) {
    if (todoMode.value) searchMode.value = "name";
    searchInput.value?.clear();
  }
  const expanded = new Set(expandedFolders.value);
  const visited = new Set<string>();
  let folderId = file.folderId;
  while (folderId && !visited.has(folderId)) {
    visited.add(folderId);
    expanded.add(folderId);
    folderId = savedSqlStore.allFolders.find((folder) => folder.id === folderId)?.parentFolderId;
  }
  expandedFolders.value = expanded;
  saveExpandedFoldersState();
  if (displayMode.value === "connection") {
    expandedConnections.value = new Set([...expandedConnections.value, file.connectionId]);
    saveExpandedConnectionsState();
  }
  clearSelection();
  activeItemId.value = file.id;
  activeItemType.value = "file";
  focusedItemKey = `file:${file.id}`;
  lastClickedItemIndex.value = selectableTreeRows.value.findIndex((row) => row.type === "file" && row.file.id === file.id);
  await nextTick();
  const row = Array.from(libraryTree.value?.querySelectorAll<HTMLElement>("[data-sql-library-file]") ?? []).find((element) => element.dataset.sqlLibraryFile === file.id);
  row?.scrollIntoView({ block: "center", inline: "nearest" });
}

async function locateCurrentFile() {
  const file = currentSavedSqlFile.value;
  if (!file) return;
  await locateFile(file.id);
}

watch(
  [() => savedSqlStore.loadState, () => props.locateRequest],
  async ([loadState, request]) => {
    if (!request || loadState === "loading") return;
    try {
      await locateFile(request.fileId);
    } finally {
      emit("locate-handled", request.id);
    }
  },
  { immediate: true, flush: "post" },
);

const hasCurrentSavedSqlExecutionTarget = computed(() => {
  const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
  const target = savedSqlExecutionTargetFromTab(activeTab);
  return !!target && activeConnectionIds.value.has(target.connectionId);
});

watch(
  activeSavedSqlId,
  (fileId) => {
    if (fileId) {
      setActiveItem(fileId, "file");
    } else if (activeItemType.value === "file") {
      activeItemId.value = null;
      activeItemType.value = null;
    }
  },
  { immediate: true },
);

// Unified item list for selection, matching the currently rendered order.
const allSelectableItems = computed(() => {
  return selectableTreeRows.value.map((row) => ({
    type: row.type,
    id: row.type === "folder" ? row.folder.id : row.file.id,
  }));
});

const hasSelection = computed(() => selectedFileIds.value.size > 0 || selectedFolderIds.value.size > 0);
const selectedCount = computed(() => selectedFileIds.value.size + selectedFolderIds.value.size);
const showChangeTargetDialog = ref(false);
const changeTargetFileIds = ref<string[]>([]);
const changeTargetConnectionId = ref("");
const changeTargetCatalog = ref("");
const changeTargetDatabase = ref("");
const changingTarget = ref(false);

const changeTargetConnections = computed(() => connectionStore.connections.filter((connection) => !!sqlExecutionTargetCapabilities(connection)));
const changeTargetConnection = computed(() => changeTargetConnections.value.find((connection) => connection.id === changeTargetConnectionId.value));
const changeTargetCapabilities = computed(() => sqlExecutionTargetCapabilities(changeTargetConnection.value));
const changeTargetCatalogs = computed(() => catalogOptions.value[changeTargetConnectionId.value] ?? []);
const normalizedChangeTargetCatalog = computed(() => normalizedQueryTabCatalog(changeTargetCatalogs.value, changeTargetCatalog.value));
const showChangeTargetCatalog = computed(() => {
  if (!changeTargetCapabilities.value?.supportsCatalog) return false;
  return changeTargetCatalogs.value.length === 0 || queryCatalogSelectorVisible(changeTargetCatalogs.value);
});
const changeTargetCatalogNames = computed(() => {
  const names = changeTargetCatalogs.value.map((catalog) => catalog.name);
  return changeTargetCatalog.value && !names.includes(changeTargetCatalog.value) ? [changeTargetCatalog.value, ...names] : names;
});
const changeTargetDatabaseCacheKey = computed(() => (normalizedChangeTargetCatalog.value ? catalogDatabaseOptionsKey(changeTargetConnectionId.value, normalizedChangeTargetCatalog.value) : changeTargetConnectionId.value));
const changeTargetDatabaseNames = computed(() => {
  const names = normalizedChangeTargetCatalog.value ? (catalogDatabaseOptions.value[changeTargetDatabaseCacheKey.value] ?? []) : (databaseOptions.value[changeTargetConnectionId.value] ?? []);
  return changeTargetDatabase.value && !names.includes(changeTargetDatabase.value) ? [changeTargetDatabase.value, ...names] : names;
});
const changeTargetDatabaseLoading = computed(() => (normalizedChangeTargetCatalog.value ? (loadingCatalogDatabaseOptions.value[changeTargetDatabaseCacheKey.value] ?? false) : (loadingDatabaseOptions.value[changeTargetConnectionId.value] ?? false)));
const showChangeTargetDatabase = computed(() => !!changeTargetCapabilities.value?.supportsDatabase && !targetUsesConnectionOnlyScope(changeTargetConnection.value));
const canConfirmChangeTarget = computed(() => {
  if (changingTarget.value || changeTargetFileIds.value.length === 0 || !changeTargetConnection.value || !changeTargetCapabilities.value) return false;
  return !changeTargetCapabilities.value.databaseRequired || !!changeTargetDatabase.value;
});

function resetChangeTargetConnection(connectionId: string) {
  const connection = changeTargetConnections.value.find((candidate) => candidate.id === connectionId);
  changeTargetConnectionId.value = connection?.id ?? "";
  changeTargetCatalog.value = "";
  changeTargetDatabase.value = connection && !targetUsesConnectionOnlyScope(connection) ? targetDefaultDatabase(connection) : "";
}

function openChangeTarget(fileIds: readonly string[]) {
  const selectedFiles = [...new Set(fileIds)].map((id) => savedSqlStore.getFile(id)).filter((file): file is SavedSqlFile => Boolean(file));
  if (selectedFiles.length === 0) return;
  changeTargetFileIds.value = selectedFiles.map((file) => file.id);

  const first = selectedFiles[0]!;
  const commonConnectionId = selectedFiles.every((file) => file.connectionId === first.connectionId) && changeTargetConnections.value.some((connection) => connection.id === first.connectionId) ? first.connectionId : "";
  const fallbackConnectionId = [connectionStore.activeConnectionId, changeTargetConnections.value[0]?.id].find((id) => !!id && changeTargetConnections.value.some((connection) => connection.id === id)) ?? "";
  resetChangeTargetConnection(commonConnectionId || fallbackConnectionId);

  if (commonConnectionId) {
    if (selectedFiles.every((file) => (file.catalog || "") === (first.catalog || ""))) changeTargetCatalog.value = first.catalog || "";
    if (selectedFiles.every((file) => file.database === first.database)) changeTargetDatabase.value = first.database;
  }
  showChangeTargetDialog.value = true;
}

function cancelChangeTarget() {
  if (changingTarget.value) return;
  showChangeTargetDialog.value = false;
  changeTargetFileIds.value = [];
}

async function loadChangeTargetCatalogs() {
  if (!changeTargetConnection.value || !changeTargetCapabilities.value?.supportsCatalog) return;
  try {
    await loadCatalogOptions(changeTargetConnection.value.id);
  } catch (error) {
    toast(t("sqlLibrary.changeTargetLoadFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

async function loadChangeTargetDatabases() {
  const connection = changeTargetConnection.value;
  if (!connection || targetUsesConnectionOnlyScope(connection)) return;
  try {
    if (normalizedChangeTargetCatalog.value) await loadCatalogDatabaseOptions(connection.id, normalizedChangeTargetCatalog.value);
    else await loadDatabaseOptions(connection.id);
  } catch (error) {
    toast(t("sqlLibrary.changeTargetLoadFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

function selectChangeTargetCatalog(catalog: string) {
  if (changeTargetCatalog.value === catalog) return;
  changeTargetCatalog.value = catalog;
  changeTargetDatabase.value = "";
}

function changeTargetDatabaseLabel(database: string) {
  return formatDatabaseLabel(changeTargetConnection.value, database, {
    defaultDatabase: t("editor.defaultDatabase"),
    noDatabase: t("editor.noDatabase"),
  });
}

async function executeChangeTarget() {
  if (!canConfirmChangeTarget.value) return;
  const connection = changeTargetConnection.value;
  if (!connection || !connectionStore.getConfig(connection.id)) {
    cancelChangeTarget();
    return;
  }

  changingTarget.value = true;
  try {
    const result = await savedSqlStore.updateFilesExecutionTarget(changeTargetFileIds.value, {
      connectionId: connection.id,
      database: targetUsesConnectionOnlyScope(connection) ? "" : changeTargetDatabase.value,
      catalog: changeTargetCapabilities.value?.supportsCatalog ? normalizedChangeTargetCatalog.value : undefined,
    });
    showChangeTargetDialog.value = false;
    changeTargetFileIds.value = [];

    if (result.failures.length === 0) {
      if (result.succeeded.length === 0) return;
      clearSelection();
      toast(t("sqlLibrary.changeTargetSuccess", { count: result.succeeded.length }), 2500);
      return;
    }

    selectedFileIds.value = new Set(result.failures.map((failure) => failure.fileId));
    selectedFolderIds.value = new Set();
    const message = savedSqlBatchErrorMessage(result.failures, t);
    if (result.succeeded.length > 0) {
      toast(t("sqlLibrary.changeTargetPartial", { count: result.succeeded.length, failed: result.failures.length, message }), 8000);
    } else {
      toast(t("sqlLibrary.changeTargetFailed", { message }), 8000);
    }
  } catch (error) {
    toast(t("sqlLibrary.changeTargetFailed", { message: savedSqlErrorMessage(error, t) }), 8000);
  } finally {
    changingTarget.value = false;
  }
}

function clearSelection() {
  selectedFileIds.value = new Set();
  selectedFolderIds.value = new Set();
  lastClickedItemIndex.value = null;
}

function clearPanelSelection() {
  if (suppressNextRowClick.value) return;
  clearSelection();
  lastClickedKey = null;
  focusedItemKey = null;
  activeItemId.value = null;
  activeItemType.value = null;
}

function rangeAnchorIndex() {
  const activeItem = activeItemId.value && activeItemType.value ? { id: activeItemId.value, type: activeItemType.value } : null;
  return orderedListRangeAnchorIndex(allSelectableItems.value, lastClickedItemIndex.value, activeItem);
}

function selectRangeTo(currentIndex: number) {
  const anchorIndex = rangeAnchorIndex();
  if (anchorIndex === null) {
    const current = allSelectableItems.value[currentIndex];
    selectedFileIds.value = new Set(current?.type === "file" ? [current.id] : []);
    selectedFolderIds.value = new Set(current?.type === "folder" ? [current.id] : []);
    lastClickedItemIndex.value = currentIndex;
    return;
  }

  const start = Math.min(anchorIndex, currentIndex);
  const end = Math.max(anchorIndex, currentIndex);
  const nextFiles = new Set(selectedFileIds.value);
  const nextFolders = new Set(selectedFolderIds.value);
  for (let i = start; i <= end; i++) {
    const item = allSelectableItems.value[i];
    if (item?.type === "file") nextFiles.add(item.id);
    else if (item?.type === "folder") nextFolders.add(item.id);
  }
  selectedFileIds.value = nextFiles;
  selectedFolderIds.value = nextFolders;
}

function setActiveItem(id: string, type: "file" | "folder") {
  activeItemId.value = id;
  activeItemType.value = type;
}

function isFileSelected(fileId: string): boolean {
  return selectedFileIds.value.has(fileId);
}

function isFolderSelected(folderId: string): boolean {
  return selectedFolderIds.value.has(folderId);
}

function isFileActive(fileId: string): boolean {
  return activeItemType.value === "file" && activeItemId.value === fileId;
}

function isFolderActive(folderId: string): boolean {
  return activeItemType.value === "folder" && activeItemId.value === folderId;
}

function selectionRowClass(selected: boolean, active: boolean, contextOpen: boolean): string {
  if (selected || active || contextOpen) return "bg-accent text-accent-foreground";
  return "hover:bg-accent/40";
}

function fileRowClass(fileId: string): string {
  return selectionRowClass(isFileSelected(fileId), isFileActive(fileId), isContextFile(fileId));
}

function folderRowClass(folderId: string): string {
  return selectionRowClass(isFolderSelected(folderId), isFolderActive(folderId), isContextFolder(folderId));
}

function fileMetaClass(fileId: string): string {
  return isFileSelected(fileId) || isFileActive(fileId) || isContextFile(fileId) ? "text-accent-foreground" : "text-muted-foreground";
}

function isFileDirty(file: SavedSqlFile): boolean {
  return queryStore.tabs.some((tab) => tab.savedSqlId === file.id && queryStore.isTabDirty(tab));
}

function fileTitleLabel(file: SavedSqlFile): string {
  return isFileDirty(file) ? `* ${file.name}` : file.name;
}

function fileTitleStyle(file: SavedSqlFile): CSSProperties | undefined {
  if (!isFileDirty(file)) return undefined;
  return {
    fontStyle: "italic",
    fontWeight: 700,
    transform: "skewX(-8deg)",
    transformOrigin: "left center",
  };
}

const renamingTarget = ref<{ type: "folder" | "file"; id: string } | null>(null);
const renameValue = ref("");
const renameInputRef = ref<HTMLInputElement | null>(null);
const renameImeGuard = createImeKeydownGuard();
let renameBlurTimer: number | undefined;

function startRenameComposition() {
  renameImeGuard.start();
}

function endRenameComposition() {
  renameImeGuard.end();
}

function clearRenameCompositionEnd() {
  renameImeGuard.clear();
}

function handleRenameEnter(event: KeyboardEvent) {
  if (renameImeGuard.ownsKeydown(event)) return;
  event.preventDefault();
  void confirmRename();
}

function handleRenameEscape(event: KeyboardEvent) {
  if (renameImeGuard.ownsKeydown(event)) return;
  event.preventDefault();
  cancelRename();
}

function cancelPendingRenameBlur() {
  if (renameBlurTimer === undefined) return;
  window.clearTimeout(renameBlurTimer);
  renameBlurTimer = undefined;
}

function handleRenameInputFocus() {
  cancelPendingRenameBlur();
}

function handleRenameInputBlur() {
  cancelPendingRenameBlur();
  renameBlurTimer = window.setTimeout(() => {
    renameBlurTimer = undefined;
    void confirmRename();
  }, 0);
}

function setRenameInputRef(el: unknown) {
  renameInputRef.value = (el as HTMLInputElement) ?? null;
}

function isRenamingFolder(folderId: string) {
  return renamingTarget.value?.type === "folder" && renamingTarget.value.id === folderId;
}

function isRenamingFile(fileId: string) {
  return renamingTarget.value?.type === "file" && renamingTarget.value.id === fileId;
}

function prepareRenameInput() {
  resetDragState();
  clearSelection();
  markSuppressedClick();
  renameImeGuard.reset();
  renameInputRef.value = null;
}

function startRenameFolder(folder: SavedSqlFolder) {
  prepareRenameInput();
  setActiveItem(folder.id, "folder");
  renamingTarget.value = { type: "folder", id: folder.id };
  renameValue.value = folder.name;
  nextTick(() => {
    focusSidebarRenameInput(() => renameInputRef.value ?? undefined);
  });
}

function startRenameFile(file: SavedSqlFile, options: { restoreFocusAfterEditorMount?: boolean } = {}) {
  prepareRenameInput();
  setActiveItem(file.id, "file");
  renamingTarget.value = { type: "file", id: file.id };
  renameValue.value = file.name.replace(/\.sql$/i, "");
  nextTick(() => {
    focusSidebarRenameInput(() => renameInputRef.value ?? undefined);
    if (options.restoreFocusAfterEditorMount) {
      // QueryEditor requests focus on its own nextTick + animation frame when
      // a new tab mounts. Restore the rename focus one frame later so that
      // editor autofocus cannot immediately steal it back.
      const restoreFocus = () => {
        const input = renameInputRef.value;
        input?.focus();
        input?.select();
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(restoreFocus);
      else setTimeout(restoreFocus, 0);
    }
  });
}

async function confirmRename() {
  if (!renamingTarget.value) return;
  cancelPendingRenameBlur();
  renameImeGuard.reset();
  const { type, id } = renamingTarget.value;
  const name = renameValue.value.trim();
  renamingTarget.value = null;
  renameValue.value = "";
  if (!name) return;
  if (type === "folder") {
    await savedSqlStore.renameFolder(id, name);
  } else {
    try {
      await savedSqlStore.renameFile(id, ensureSqlExtension(name));
    } catch (error) {
      toast(t("savedSql.renameFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
    }
  }
}

function cancelRename() {
  cancelPendingRenameBlur();
  renameImeGuard.reset();
  renamingTarget.value = null;
  renameValue.value = "";
}

const deleteTarget = ref<{ type: "folder" | "file"; id: string; name: string } | null>(null);
const showDeleteConfirm = ref(false);
const showBatchDeleteConfirm = ref(false);

function confirmDeleteFolder(folder: SavedSqlFolder) {
  deleteTarget.value = { type: "folder", id: folder.id, name: folder.name };
  showDeleteConfirm.value = true;
}

function confirmDeleteFile(file: SavedSqlFile) {
  deleteTarget.value = { type: "file", id: file.id, name: file.name };
  showDeleteConfirm.value = true;
}

function confirmBatchDelete() {
  if (!hasSelection.value) return;
  showBatchDeleteConfirm.value = true;
}

async function executeDelete() {
  if (!deleteTarget.value) return;
  const { type, id } = deleteTarget.value;
  if (type === "folder") await savedSqlStore.deleteFolder(id);
  else await savedSqlStore.deleteFile(id);
  showDeleteConfirm.value = false;
  deleteTarget.value = null;
}

async function executeBatchDelete() {
  const fileIds = Array.from(selectedFileIds.value);
  const folderIds = Array.from(selectedFolderIds.value);

  // Delete files first, then folders
  await savedSqlStore.deleteFiles(fileIds);
  for (const folderId of folderIds) {
    await savedSqlStore.deleteFolder(folderId);
  }

  showBatchDeleteConfirm.value = false;
  clearSelection();
  toast(t("sqlLibrary.batchDeleteSuccess", { count: fileIds.length + folderIds.length }), 2000);
}

async function undoFileOperation() {
  try {
    const failures = await savedSqlStore.undoFileOperation();
    if (failures.length > 0) toast(savedSqlBatchErrorMessage(failures, t), 5000);
  } catch (error) {
    console.warn("[DBX][saved-sql:undo:error]", error);
    toast(t("sqlLibrary.undoFileOperationFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

async function moveFilesToFolder(fileIds: string[], folderId?: string) {
  const movableIds = [...new Set(fileIds)].filter((id) => savedSqlStore.getFile(id));
  if (movableIds.length === 0) return;
  try {
    await savedSqlStore.moveFilesToFolder(movableIds, folderId);
    clearSelection();
    toast(t("sqlLibrary.moveSuccess", { count: movableIds.length }), 2000);
  } catch (error) {
    toast(t("sqlLibrary.moveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

async function openFile(file: SavedSqlFile, targetMode?: SavedSqlOpenTargetMode, reveal?: { line: number; column?: number }) {
  if (suppressNextRowClick.value) return;
  // Explicitly opening a file hands focus to its editor, not the batch selection surface.
  // Release at the start of the open, so a later selection during async loading can
  // reclaim list focus without the open completion stealing it back.
  libraryTree.value?.blur();
  const loadedFile = await savedSqlStore.ensureFileContent(file.id);
  if (!loadedFile) return;
  await refreshSavedSqlEditorPositions();
  const tabId = queryStore.openSavedSql(loadedFile, { targetMode, reveal });
  const openedConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? loadedFile.connectionId;
  if (openedConnectionId) connectionStore.activeConnectionId = openedConnectionId;
  emit("focus-editor", tabId);
  void savedSqlStore.recordFileUsage(loadedFile.id);
}

function handleMatchClick(file: SavedSqlFile, match: SavedSqlLineMatch) {
  if (suppressNextRowClick.value) return;
  lastClickedKey = null;
  const currentIndex = allSelectableItems.value.findIndex((item) => item.type === "file" && item.id === file.id);
  if (currentIndex >= 0) {
    clearSelection();
    lastClickedItemIndex.value = currentIndex;
    focusedItemKey = `file:${file.id}`;
    setActiveItem(file.id, "file");
  }
  openFile(file, undefined, { line: match.lineNumber, column: match.column });
}

function handleFileClick(file: SavedSqlFile, event: MouseEvent) {
  if (suppressNextRowClick.value) return;

  const selectionIntent = orderedListSelectionIntent(event);

  // Find current file index in unified list
  const currentIndex = allSelectableItems.value.findIndex((item) => item.type === "file" && item.id === file.id);
  if (currentIndex < 0) return;
  const itemKey = `file:${file.id}`;
  const repeatedClick = event.detail > 1 && lastClickedKey === itemKey;
  lastClickedKey = itemKey;
  focusedItemKey = itemKey;

  if (selectionIntent === "range") {
    event.preventDefault();
    event.stopPropagation();
    selectRangeTo(currentIndex);
    focusLibraryTree();
  } else if (selectionIntent === "toggle") {
    // Toggle selection
    event.preventDefault();
    event.stopPropagation();
    const next = new Set(selectedFileIds.value);
    if (next.has(file.id)) {
      next.delete(file.id);
    } else {
      next.add(file.id);
    }
    selectedFileIds.value = next;
    lastClickedItemIndex.value = currentIndex;
    focusLibraryTree();
  } else {
    // A plain click exits batch selection and makes this the single active item.
    clearSelection();
    lastClickedItemIndex.value = currentIndex;
    setActiveItem(file.id, "file");
    if (openMode.value === "single") {
      if (!repeatedClick) {
        void openFile(file);
      } else {
        // A second click should not refocus the list or start another open.
        libraryTree.value?.blur();
        if (activeSavedSqlId.value === file.id && queryStore.activeTabId) emit("focus-editor", queryStore.activeTabId);
      }
    } else {
      focusLibraryTree();
    }
  }
}

function handleFileDoubleClick(file: SavedSqlFile, event: MouseEvent) {
  event.stopPropagation();
  if (suppressNextRowClick.value) return;
  if ((event.target as HTMLElement | null)?.closest("button, input, select, textarea, [contenteditable='true']")) return;
  if (openMode.value !== "double" || orderedListSelectionIntent(event) !== "single" || event.altKey) return;
  // In double-click mode, the preceding single click is selection-only.
  void openFile(file);
}

function handleFolderClick(folder: SavedSqlFolder, event: MouseEvent) {
  if (suppressNextRowClick.value) return;

  const selectionIntent = orderedListSelectionIntent(event);

  // Find current folder index in unified list
  const currentIndex = allSelectableItems.value.findIndex((item) => item.type === "folder" && item.id === folder.id);
  if (currentIndex < 0) return;
  const itemKey = `folder:${folder.id}`;
  const repeatedClick = event.detail > 1 && lastClickedKey === itemKey;
  lastClickedKey = itemKey;
  focusedItemKey = itemKey;
  if (selectionIntent === "range") {
    event.preventDefault();
    event.stopPropagation();
    selectRangeTo(currentIndex);
    focusLibraryTree();
  } else if (selectionIntent === "toggle") {
    // Toggle selection
    event.preventDefault();
    event.stopPropagation();
    const next = new Set(selectedFolderIds.value);
    if (next.has(folder.id)) {
      next.delete(folder.id);
    } else {
      next.add(folder.id);
    }
    selectedFolderIds.value = next;
    lastClickedItemIndex.value = currentIndex;
    focusLibraryTree();
  } else {
    // A plain click exits batch selection and makes this the single active item.
    clearSelection();
    lastClickedItemIndex.value = currentIndex;
    setActiveItem(folder.id, "folder");
    focusLibraryTree();
    if (openMode.value === "single" && !repeatedClick) toggleFolder(folder.id);
  }
}

function handleFolderDoubleClick(folder: SavedSqlFolder, event: MouseEvent) {
  event.stopPropagation();
  if ((event.target as HTMLElement | null)?.closest("button, input, select, textarea, [contenteditable='true']")) return;
  if (openMode.value !== "double" || orderedListSelectionIntent(event) !== "single" || event.altKey) return;
  toggleFolder(folder.id);
}

const contextTarget = ref<SavedSqlFolder | SavedSqlFile | "panel" | null>(null);

function pasteTargetForLibraryContext(target: SavedSqlFolder | SavedSqlFile | "panel") {
  if (target === "panel") {
    const connectionId = connectionStore.activeConnectionId || connectionStore.connections[0]?.id;
    if (!connectionId) return null;
    const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
    const config = connectionStore.getConfig(connectionId);
    return {
      connectionId,
      database: activeTab?.connectionId === connectionId && activeTab.database ? activeTab.database : config ? targetDefaultDatabase(config) || config.database || "" : "",
    };
  }

  if ("sql" in target) {
    return {
      connectionId: target.connectionId,
      catalog: target.catalog,
      database: target.database || "",
      schema: target.schema,
      folderId: target.folderId,
    };
  }

  const folderFiles = savedSqlStore.filesInFolder(target.id);
  const activeTab = queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId);
  const config = connectionStore.getConfig(target.connectionId);
  return {
    connectionId: target.connectionId,
    database: folderFiles.find((file) => file.database)?.database || (activeTab?.connectionId === target.connectionId && activeTab.database ? activeTab.database : undefined) || (config ? targetDefaultDatabase(config) || config.database || "" : ""),
    folderId: target.id,
  };
}

const pointerInsideLibraryTree = ref(false);
let lastLibraryPasteAt = 0;

const shortcutCopyFile = computed(() => settingsStore.editorSettings.shortcuts.copySidebarSelection);
const shortcutPasteFile = computed(() => settingsStore.editorSettings.shortcuts.pasteSidebarSelection);

function focusLibraryTree() {
  if (renamingTarget.value) return;
  window.getSelection()?.removeAllRanges();
  libraryTree.value?.focus({ preventScroll: true });
}

function onLibraryTreeKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || !eventTargetAllowsAppClipboardShortcut(event, "a")) return;
  // Prevent native page selection, but do not select files from a nested control.
  event.preventDefault();
  if (event.target !== libraryTree.value || renamingTarget.value || pendingDrag || dragState.active || marqueeSession) return;
  event.stopPropagation();

  const anchor = selectableTreeRows.value.find((row) => (row.type === "file" ? `file:${row.file.id}` : `folder:${row.folder.id}`) === focusedItemKey);
  if (!anchor) return;

  selectedFileIds.value = new Set(savedSqlSiblingFileIds(selectableTreeRows.value, anchor, displayMode.value === "connection"));
  // Selecting folders implicitly includes their descendants in batch operations.
  // Keep this shortcut strictly limited to files in the current level.
  selectedFolderIds.value = new Set();
  setActiveItem(anchor.type === "file" ? anchor.file.id : anchor.folder.id, anchor.type);
  lastClickedItemIndex.value = selectableTreeRows.value.indexOf(anchor);
}

function selectedCopyableFileIds(): string[] {
  const visibleFileIds = new Set(allSelectableItems.value.filter((item) => item.type === "file").map((item) => item.id));
  const visibleFolderIds = new Set(allSelectableItems.value.filter((item) => item.type === "folder").map((item) => item.id));
  if (hasSelection.value) {
    return [
      ...new Set([
        ...Array.from(selectedFileIds.value).filter((id) => visibleFileIds.has(id)),
        ...Array.from(selectedFolderIds.value)
          .filter((folderId) => visibleFolderIds.has(folderId))
          .flatMap((folderId) => allFilesInFolderBranch(folderId).map((f) => f.id)),
      ]),
    ];
  }
  if (activeItemType.value === "file" && activeItemId.value && visibleFileIds.has(activeItemId.value)) {
    return [activeItemId.value];
  }
  return [];
}

function activePasteTarget(): SavedSqlFolder | SavedSqlFile | "panel" {
  if (activeItemType.value === "folder" && activeItemId.value) {
    return savedSqlStore.allFolders.find((folder) => folder.id === activeItemId.value) ?? "panel";
  }
  if (activeItemType.value === "file" && activeItemId.value) {
    return savedSqlStore.getFile(activeItemId.value) ?? "panel";
  }
  return "panel";
}

function isLibraryClipboardActive(): boolean {
  const tree = libraryTree.value;
  if (!tree || tree.offsetParent === null) return false;
  if (renamingTarget.value || showDeleteConfirm.value || showBatchDeleteConfirm.value || showChangeTargetDialog.value || interactionSettingsOpen.value) return false;
  if (window.getSelection()?.toString()) return false;
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable='true'], .cm-content, [role='dialog'], [role='alertdialog']")) {
    return false;
  }
  if (active instanceof Node && tree.contains(active)) return true;
  return pointerInsideLibraryTree.value && (!active || active === document.body);
}

function onWindowLibraryKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.repeat || !isLibraryClipboardActive()) return;
  if (isCopySidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts)) {
    const fileIds = selectedCopyableFileIds();
    if (fileIds.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    markFileClipboardCopyHandled();
    void copyLibraryFiles(fileIds);
    return;
  }
  if (isPasteSidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts)) {
    if (connectionStore.treeClipboard?.kind !== "saved-sql-copy" || connectionStore.treeClipboard.fileIds.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    lastLibraryPasteAt = Date.now();
    void pasteLibraryFiles(activePasteTarget());
  }
}

function onWindowLibraryCopy(event: ClipboardEvent) {
  if (event.defaultPrevented || !isLibraryClipboardActive()) return;
  const fileIds = selectedCopyableFileIds();
  if (fileIds.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (isRecentFileClipboardCopy()) return;
  markFileClipboardCopyHandled();
  void copyLibraryFiles(fileIds);
}

function onWindowLibraryPaste(event: ClipboardEvent) {
  if (event.defaultPrevented || !isLibraryClipboardActive()) return;
  if (connectionStore.treeClipboard?.kind !== "saved-sql-copy" || connectionStore.treeClipboard.fileIds.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  const now = Date.now();
  if (now - lastLibraryPasteAt < 150) return;
  lastLibraryPasteAt = now;
  void pasteLibraryFiles(activePasteTarget());
}

async function copyLibraryFiles(fileIds: readonly string[]) {
  const uniqueIds = [...new Set(fileIds)].filter((id) => !!savedSqlStore.getFile(id));
  if (uniqueIds.length === 0) return;
  connectionStore.treeClipboard = { kind: "saved-sql-copy", fileIds: uniqueIds };
  let copiedCount = 0;
  try {
    const files = (await Promise.all(uniqueIds.map((id) => savedSqlStore.ensureFileContent(id)))).filter((file): file is NonNullable<typeof file> => Boolean(file));
    if (files.length === 0) return;
    copiedCount = files.length;
    await copySavedSqlFilesToSystemClipboard(files.map((file) => ({ fileName: file.name, sql: file.sql })));
  } catch (error) {
    toast(t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 5000);
    return;
  }
  toast(t("savedSql.copied", { count: copiedCount }), 2000);
}

async function pasteLibraryFiles(target: SavedSqlFolder | SavedSqlFile | "panel") {
  const clipboard = connectionStore.treeClipboard;
  const destination = pasteTargetForLibraryContext(target);
  if (clipboard?.kind !== "saved-sql-copy" || clipboard.fileIds.length === 0 || !destination) return;
  try {
    const files = await savedSqlStore.copyFilesToDatabase(clipboard.fileIds, destination);
    if (files.length > 0) toast(t("savedSql.pasted", { count: files.length }), 2000);
    else toast(t("savedSql.nothingToPaste"), 3000);
  } catch (error) {
    toast(t("savedSql.pasteFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

function isContextFile(fileId: string): boolean {
  return contextTarget.value !== null && contextTarget.value !== "panel" && "sql" in contextTarget.value && contextTarget.value.id === fileId;
}

function isContextFolder(folderId: string): boolean {
  return contextTarget.value !== null && contextTarget.value !== "panel" && !("sql" in contextTarget.value) && contextTarget.value.id === folderId;
}

function folderMoveMenuItems(fileIds: string[]): CtxMenuItem[] {
  const files = [...new Set(fileIds)].map((id) => savedSqlStore.getFile(id)).filter((file): file is SavedSqlFile => Boolean(file));
  const allInUnfiled = files.length > 0 && files.every((file) => !file.folderId);
  const folderItems = savedSqlStore.allFoldersTreeOrder.map((folder) => ({
    label: folderPath(folder),
    action: () =>
      moveFilesToFolder(
        files.map((file) => file.id),
        folder.id,
      ),
    disabled: files.every((file) => file.folderId === folder.id),
    icon: FolderClosed,
  }));

  return [
    {
      label: t("sqlLibrary.unfiled"),
      action: () =>
        moveFilesToFolder(
          files.map((file) => file.id),
          undefined,
        ),
      disabled: files.length === 0 || allInUnfiled,
      icon: FolderOpen,
    },
    ...(folderItems.length > 0 ? [{ label: "", separator: true }, ...folderItems] : []),
  ];
}

async function handleSortFolderFiles(folderId: string | undefined, mode: SavedSqlFileSortMode) {
  try {
    await savedSqlStore.sortFolderFiles(folderId, mode);
    toast(t("sqlLibrary.sortSuccess"));
  } catch (error) {
    toast(t("sqlLibrary.moveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

async function handleSortFolderChildren(parentFolderId: string | undefined, mode: SavedSqlFolderSortMode) {
  try {
    await savedSqlStore.sortFolderChildren(parentFolderId, mode);
    toast(t("sqlLibrary.sortSuccess"));
  } catch (error) {
    toast(t("sqlLibrary.moveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

async function handleSortAllFolderFiles(mode: SavedSqlFileSortMode) {
  try {
    await savedSqlStore.sortAllFolderFiles(mode);
    toast(t("sqlLibrary.sortSuccess"));
  } catch (error) {
    toast(t("sqlLibrary.moveFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

const contextMenuItems = computed<CtxMenuItem[]>(() => {
  const target = contextTarget.value;
  if (!target) return [];

  // If there's selection, show batch delete option
  if (hasSelection.value) {
    const selectedFiles = [...new Set([...Array.from(selectedFileIds.value), ...Array.from(selectedFolderIds.value).flatMap((folderId) => allFilesInFolderBranch(folderId).map((f) => f.id))])];
    return [
      {
        label: t("savedSql.copyFile"),
        action: () => copyLibraryFiles(selectedFiles),
        icon: Copy,
        shortcut: shortcutCopyFile.value,
        visible: selectedFiles.length > 0,
      },
      {
        label: t("sqlLibrary.changeTarget", { count: selectedFiles.length }),
        action: () => openChangeTarget(selectedFiles),
        icon: ArrowRightLeft,
        visible: selectedFiles.length > 0,
      },
      {
        label: t("sqlLibrary.moveSelectedToFolder", { count: selectedFiles.length }),
        icon: FolderClosed,
        children: folderMoveMenuItems(selectedFiles),
        visible: selectedFiles.length > 0,
      },
      { label: "", separator: true, visible: selectedFiles.length > 0 },
      {
        label: t("sqlLibrary.batchDelete", { count: selectedCount.value }),
        action: confirmBatchDelete,
        icon: Trash2,
        variant: "destructive",
      },
      { label: "", separator: true },
      { label: t("sqlLibrary.clearSelection"), action: clearSelection, icon: X },
    ];
  }

  if (target === "panel") {
    const unfiledFiles = savedSqlStore.filesWithoutFolder();
    const rootFolders = childFolders();
    const hasSortOptions = unfiledFiles.length > 1 || rootFolders.length > 1 || savedSqlStore.allFiles.length > 1;
    return [
      { label: t("savedSql.newFolder"), action: openNewFolderInput, icon: FolderPlus },
      { label: t("savedSql.newQuery"), action: () => openNewQueryInFolder(), icon: FilePlus2 },
      {
        label: t("savedSql.pasteFile"),
        action: () => pasteLibraryFiles("panel"),
        icon: Clipboard,
        shortcut: shortcutPasteFile.value,
        disabled: connectionStore.treeClipboard?.kind !== "saved-sql-copy",
      },
      { label: t("sqlLibrary.importDirectory"), action: () => importDirectoryIntoLibrary(), icon: Download },
      { label: t("sqlLibrary.exportLibrary"), action: () => exportFolderContents(), icon: Upload },
      ...(hasSortOptions
        ? [
            { label: "", separator: true },
            {
              label: t("sqlLibrary.sortUnfiledFiles"),
              icon: ArrowDownAZ,
              visible: unfiledFiles.length > 1,
              children: [
                { label: t("sqlLibrary.sortNameAsc"), action: () => handleSortFolderFiles(undefined, "name-asc"), icon: ArrowDownAZ },
                { label: t("sqlLibrary.sortNameDesc"), action: () => handleSortFolderFiles(undefined, "name-desc"), icon: ArrowUpAZ },
                { label: t("sqlLibrary.sortDateDesc"), action: () => handleSortFolderFiles(undefined, "updated-desc"), icon: Clock },
                { label: t("sqlLibrary.sortDateAsc"), action: () => handleSortFolderFiles(undefined, "updated-asc"), icon: Calendar },
              ],
            },
            {
              label: t("sqlLibrary.sortRootFolders"),
              icon: FolderClosed,
              visible: rootFolders.length > 1,
              children: [
                { label: t("sqlLibrary.sortNameAsc"), action: () => handleSortFolderChildren(undefined, "name-asc"), icon: ArrowDownAZ },
                { label: t("sqlLibrary.sortNameDesc"), action: () => handleSortFolderChildren(undefined, "name-desc"), icon: ArrowUpAZ },
              ],
            },
            {
              label: t("sqlLibrary.sortAllFiles"),
              icon: ArrowUpDown,
              visible: savedSqlStore.allFiles.length > 1,
              children: [
                { label: t("sqlLibrary.sortNameAsc"), action: () => handleSortAllFolderFiles("name-asc"), icon: ArrowDownAZ },
                { label: t("sqlLibrary.sortNameDesc"), action: () => handleSortAllFolderFiles("name-desc"), icon: ArrowUpAZ },
                { label: t("sqlLibrary.sortDateDesc"), action: () => handleSortAllFolderFiles("updated-desc"), icon: Clock },
                { label: t("sqlLibrary.sortDateAsc"), action: () => handleSortAllFolderFiles("updated-asc"), icon: Calendar },
              ],
            },
          ]
        : []),
      { label: "", separator: true },
      { label: t("sqlLibrary.openStorageDirectory"), action: openSqlStorageDirectory, icon: LocateFixed },
      { label: t("sqlLibrary.chooseSyncDirectory"), action: chooseSyncDirectory, icon: FolderCog },
      {
        label: t("sqlLibrary.disableSyncDirectory"),
        action: disableSyncDirectory,
        icon: X,
        visible: !!settingsStore.desktopSettings.saved_sql_sync_dir,
      },
    ];
  }
  if ("sql" in target) {
    return [
      { label: t("savedSql.open"), action: () => openFile(target), icon: FileText },
      {
        label: t("sqlLibrary.openInCurrentDatabase"),
        action: () => openFile(target, "current"),
        icon: Play,
        disabled: !hasCurrentSavedSqlExecutionTarget.value,
      },
      { label: t("sqlLibrary.changeTarget", { count: 1 }), action: () => openChangeTarget([target.id]), icon: ArrowRightLeft },
      { label: t("savedSql.copyFile"), action: () => copyLibraryFiles([target.id]), icon: Copy, shortcut: shortcutCopyFile.value },
      {
        label: t("savedSql.pasteFile"),
        action: () => pasteLibraryFiles(target),
        icon: Clipboard,
        shortcut: shortcutPasteFile.value,
        disabled: connectionStore.treeClipboard?.kind !== "saved-sql-copy",
      },
      { label: t("sqlLibrary.exportFile"), action: () => exportSingleFile(target), icon: Upload },
      { label: t("sqlLibrary.moveToFolder"), icon: FolderClosed, children: folderMoveMenuItems([target.id]) },
      { label: "", separator: true },
      { label: t("savedSql.renameFile"), action: () => startRenameFile(target), icon: Pencil },
      { label: "", separator: true },
      {
        label: t("savedSql.deleteFile"),
        action: () => confirmDeleteFile(target),
        icon: Trash2,
        variant: "destructive",
      },
    ];
  }
  const folderFiles = allFilesInFolderBranch(target.id);
  const directFiles = savedSqlStore.filesInFolder(target.id);
  const directFolders = childFolders(target.id);
  return [
    { label: t("savedSql.newSubfolder"), action: () => openNewFolderInput(target.id), icon: FolderPlus },
    { label: t("savedSql.newQuery"), action: () => openNewQueryInFolder(target), icon: FilePlus2 },
    {
      label: t("savedSql.pasteFile"),
      action: () => pasteLibraryFiles(target),
      icon: Clipboard,
      shortcut: shortcutPasteFile.value,
      disabled: connectionStore.treeClipboard?.kind !== "saved-sql-copy",
    },
    {
      label: t("sqlLibrary.changeTarget", { count: folderFiles.length }),
      action: () => openChangeTarget(folderFiles.map((f) => f.id)),
      icon: ArrowRightLeft,
      disabled: folderFiles.length === 0,
    },
    { label: t("sqlLibrary.importIntoFolder"), action: () => importDirectoryIntoLibrary(target), icon: Download },
    { label: t("sqlLibrary.exportFolder"), action: () => exportFolderContents(target), icon: Upload },
    { label: "", separator: true },
    {
      label: t("sqlLibrary.sortFiles"),
      icon: ArrowDownAZ,
      disabled: directFiles.length <= 1,
      children: [
        { label: t("sqlLibrary.sortNameAsc"), action: () => handleSortFolderFiles(target.id, "name-asc"), icon: ArrowDownAZ },
        { label: t("sqlLibrary.sortNameDesc"), action: () => handleSortFolderFiles(target.id, "name-desc"), icon: ArrowUpAZ },
        { label: t("sqlLibrary.sortDateDesc"), action: () => handleSortFolderFiles(target.id, "updated-desc"), icon: Clock },
        { label: t("sqlLibrary.sortDateAsc"), action: () => handleSortFolderFiles(target.id, "updated-asc"), icon: Calendar },
      ],
    },
    {
      label: t("sqlLibrary.sortSubfolders"),
      icon: FolderClosed,
      visible: directFolders.length > 1,
      children: [
        { label: t("sqlLibrary.sortNameAsc"), action: () => handleSortFolderChildren(target.id, "name-asc"), icon: ArrowDownAZ },
        { label: t("sqlLibrary.sortNameDesc"), action: () => handleSortFolderChildren(target.id, "name-desc"), icon: ArrowUpAZ },
      ],
    },
    { label: "", separator: true },
    { label: t("savedSql.renameFolder"), action: () => startRenameFolder(target), icon: Pencil },
    { label: "", separator: true },
    {
      label: t("savedSql.deleteFolder"),
      action: () => confirmDeleteFolder(target),
      icon: Trash2,
      variant: "destructive",
    },
  ];
});

function clearContextTarget() {
  contextTarget.value = null;
}

const dragState = reactive<{
  active: boolean;
  draggedId: string | null;
  draggedType: DragItemType | null;
  targetId: string | null;
  targetType: DragItemType | null;
  dropPosition: DropPosition | null;
}>({
  active: false,
  draggedId: null,
  draggedType: null,
  targetId: null,
  targetType: null,
  dropPosition: null,
});

let pendingDrag: {
  id: string;
  type: DragItemType;
  startX: number;
  startY: number;
  sourceEl: HTMLElement | null;
  canMove: boolean;
  startContentPoint: MarqueePoint | null;
} | null = null;

interface MarqueeSession {
  start: MarqueePoint;
  pointer: MarqueePoint;
  previousFiles: Set<string>;
  previousFolders: Set<string>;
  previousActiveId: string | null;
  previousActiveType: "file" | "folder" | null;
  previousFocus: string | null;
  previousRangeAnchor: number | null;
  previousClickKey: string | null;
}

let marqueeSession: MarqueeSession | null = null;
let marqueeFrame: number | null = null;
const marqueeOverlay = ref<MarqueeBounds | null>(null);
let dragBodyStyle: { cursor: string; userSelect: string } | null = null;

function setDragBodyStyle(cursor: string) {
  if (!dragBodyStyle) dragBodyStyle = { cursor: document.body.style.cursor, userSelect: document.body.style.userSelect };
  document.body.style.cursor = cursor;
  document.body.style.userSelect = "none";
}

function marqueeViewport(tree: HTMLElement): MarqueeBounds {
  const rect = tree.getBoundingClientRect();
  const left = rect.left + tree.clientLeft;
  const top = rect.top + tree.clientTop;
  return { left, top, right: left + tree.clientWidth, bottom: top + tree.clientHeight };
}

function marqueeContentPoint(tree: HTMLElement, point: MarqueePoint): MarqueePoint {
  const viewport = marqueeViewport(tree);
  return {
    x: Math.max(viewport.left, Math.min(viewport.right, point.x)) - viewport.left + tree.scrollLeft,
    y: Math.max(viewport.top, Math.min(viewport.bottom, point.y)) - viewport.top + tree.scrollTop,
  };
}

function startMarquee(drag: NonNullable<typeof pendingDrag>, event: MouseEvent) {
  if (!drag.startContentPoint) return;
  marqueeSession = {
    start: drag.startContentPoint,
    pointer: { x: event.clientX, y: event.clientY },
    previousFiles: new Set(selectedFileIds.value),
    previousFolders: new Set(selectedFolderIds.value),
    previousActiveId: activeItemId.value,
    previousActiveType: activeItemType.value,
    previousFocus: focusedItemKey,
    previousRangeAnchor: lastClickedItemIndex.value,
    previousClickKey: lastClickedKey,
  };
  selectedFolderIds.value = new Set();
  setActiveItem(drag.id, "file");
  focusedItemKey = `file:${drag.id}`;
  lastClickedKey = null;
  lastClickedItemIndex.value = allSelectableItems.value.findIndex((item) => item.type === "file" && item.id === drag.id);
  focusLibraryTree();
  setDragBodyStyle("crosshair");
  updateMarquee();
  scheduleMarqueeScroll();
}

function updateMarquee() {
  const tree = libraryTree.value;
  const session = marqueeSession;
  if (!tree || !session) return;
  const viewport = marqueeViewport(tree);
  const bounds = savedSqlMarqueeBounds(session.start, marqueeContentPoint(tree, session.pointer));
  const offsetX = viewport.left - tree.scrollLeft;
  const offsetY = viewport.top - tree.scrollTop;
  const viewportBounds = { left: bounds.left + offsetX, top: bounds.top + offsetY, right: bounds.right + offsetX, bottom: bounds.bottom + offsetY };
  marqueeOverlay.value = {
    left: Math.max(viewport.left, viewportBounds.left),
    top: Math.max(viewport.top, viewportBounds.top),
    right: Math.min(viewport.right, viewportBounds.right),
    bottom: Math.min(viewport.bottom, viewportBounds.bottom),
  };
  const next = new Set<string>();
  for (const row of tree.querySelectorAll<HTMLElement>("[data-sql-library-file]")) {
    if (row.dataset.sqlLibraryFile && savedSqlMarqueeIntersects(viewportBounds, row.getBoundingClientRect())) next.add(row.dataset.sqlLibraryFile);
  }
  if (next.size !== selectedFileIds.value.size || [...next].some((id) => !selectedFileIds.value.has(id))) selectedFileIds.value = next;
}

function scheduleMarqueeScroll() {
  if (marqueeFrame !== null || !marqueeSession) return;
  const tree = libraryTree.value;
  if (!tree) return;
  const viewport = marqueeViewport(tree);
  if (!savedSqlMarqueeScrollStep(marqueeSession.pointer.y, viewport.top, viewport.bottom)) return;
  marqueeFrame = requestAnimationFrame(() => {
    marqueeFrame = null;
    if (!marqueeSession || !libraryTree.value) return;
    const tree = libraryTree.value;
    const viewport = marqueeViewport(tree);
    const step = savedSqlMarqueeScrollStep(marqueeSession.pointer.y, viewport.top, viewport.bottom);
    const previousScroll = tree.scrollTop;
    tree.scrollTop = Math.max(0, Math.min(tree.scrollHeight - tree.clientHeight, previousScroll + step));
    if (tree.scrollTop !== previousScroll) {
      updateMarquee();
      scheduleMarqueeScroll();
    }
  });
}

function stopMarquee(cancel: boolean) {
  if (marqueeFrame !== null) cancelAnimationFrame(marqueeFrame);
  marqueeFrame = null;
  if (marqueeSession && cancel) {
    selectedFileIds.value = marqueeSession.previousFiles;
    selectedFolderIds.value = marqueeSession.previousFolders;
    activeItemId.value = marqueeSession.previousActiveId;
    activeItemType.value = marqueeSession.previousActiveType;
    focusedItemKey = marqueeSession.previousFocus;
    lastClickedItemIndex.value = marqueeSession.previousRangeAnchor;
    lastClickedKey = marqueeSession.previousClickKey;
  }
  marqueeSession = null;
  marqueeOverlay.value = null;
}
let dragGhostEl: HTMLElement | null = null;
let clearSuppressTimer: number | undefined;
let dragListenersAttached = false;
const suppressNextRowClick = ref(false);

function releaseSuppressedClickOnMouseUp(event: MouseEvent) {
  if (event.button !== 0) return;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  markSuppressedClick();
}

function clearSuppressedClick() {
  window.clearTimeout(clearSuppressTimer);
  clearSuppressTimer = undefined;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  suppressNextRowClick.value = false;
}

function markSuppressedClick(waitForRelease = false) {
  window.clearTimeout(clearSuppressTimer);
  clearSuppressTimer = undefined;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  suppressNextRowClick.value = true;
  if (waitForRelease) {
    document.addEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
    return;
  }
  clearSuppressTimer = window.setTimeout(() => {
    clearSuppressTimer = undefined;
    suppressNextRowClick.value = false;
  }, 0);
}

function attachDragListeners() {
  if (dragListenersAttached) return;
  document.addEventListener("mousemove", onDocumentMouseMove, true);
  document.addEventListener("mouseup", onDocumentMouseUp, true);
  document.addEventListener("keydown", onDocumentDragKeydown, true);
  document.addEventListener("pointercancel", onDragInterrupted, true);
  document.addEventListener("contextmenu", onDragInterrupted, true);
  window.addEventListener("blur", onDragInterrupted);
  dragListenersAttached = true;
}

function detachDragListeners() {
  if (!dragListenersAttached) return;
  document.removeEventListener("mousemove", onDocumentMouseMove, true);
  document.removeEventListener("mouseup", onDocumentMouseUp, true);
  document.removeEventListener("keydown", onDocumentDragKeydown, true);
  document.removeEventListener("pointercancel", onDragInterrupted, true);
  document.removeEventListener("contextmenu", onDragInterrupted, true);
  window.removeEventListener("blur", onDragInterrupted);
  dragListenersAttached = false;
}

function resetDragState(cancelMarquee = true) {
  detachDragListeners();
  stopMarquee(cancelMarquee);
  dragState.active = false;
  dragState.draggedId = null;
  dragState.draggedType = null;
  dragState.targetId = null;
  dragState.targetType = null;
  dragState.dropPosition = null;
  pendingDrag = null;
  if (dragGhostEl) {
    dragGhostEl.remove();
    dragGhostEl = null;
  }
  if (dragBodyStyle) {
    document.body.style.cursor = dragBodyStyle.cursor;
    document.body.style.userSelect = dragBodyStyle.userSelect;
    dragBodyStyle = null;
  }
}

function createDragGhost(sourceEl: HTMLElement, x: number, y: number) {
  const ghost = document.createElement("div");
  const textNode = sourceEl.querySelector(".dbx-sql-library-drag-label");
  ghost.textContent = textNode?.textContent || "";
  ghost.style.cssText = `
    position: fixed;
    pointer-events: none;
    z-index: 9999;
    opacity: 0.9;
    box-shadow: 0 2px 8px rgba(0,0,0,0.12);
    border-radius: var(--dbx-radius-fixed-4);
    background: var(--background, #fff);
    border: 1px solid var(--border, #e5e7eb);
    max-width: 220px;
    height: 24px;
    padding: 0 8px;
    font-size: 13px;
    line-height: 24px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    left: ${x + 8}px;
    top: ${y - 12}px;
  `;
  document.body.appendChild(ghost);
  return ghost;
}

function moveDragGhost(x: number, y: number) {
  if (!dragGhostEl) return;
  dragGhostEl.style.left = `${x + 8}px`;
  dragGhostEl.style.top = `${y - 12}px`;
}

function onDocumentMouseMove(event: MouseEvent) {
  if (!pendingDrag && !dragState.active && !marqueeSession) return;

  if (!isPrimaryDragButtonHeld(event)) {
    resetDragState();
    return;
  }

  if (marqueeSession) {
    event.preventDefault();
    marqueeSession.pointer = { x: event.clientX, y: event.clientY };
    updateMarquee();
    scheduleMarqueeScroll();
    return;
  }

  if (pendingDrag && !dragState.active) {
    const drag = pendingDrag;
    const intent = savedSqlDragIntent({ x: drag.startX, y: drag.startY }, { x: event.clientX, y: event.clientY }, drag.type === "file" && !!drag.startContentPoint);
    if (intent === "pending") return;
    if (intent === "marquee") {
      event.preventDefault();
      pendingDrag = null;
      startMarquee(drag, event);
      return;
    }
    if (!drag.canMove) {
      resetDragState();
      return;
    }

    dragState.active = true;
    dragState.draggedId = drag.id;
    dragState.draggedType = drag.type;
    setDragBodyStyle("grabbing");
    if (drag.sourceEl) {
      dragGhostEl = createDragGhost(drag.sourceEl, event.clientX, event.clientY);
    }
    pendingDrag = null;
  }

  if (dragState.active) {
    moveDragGhost(event.clientX, event.clientY);
  }
}

async function performDrop() {
  const draggedId = dragState.draggedId;
  const draggedType = dragState.draggedType;
  const targetId = dragState.targetId;
  const targetType = dragState.targetType;
  const dropPosition = dragState.dropPosition;
  if (!draggedId || !draggedType || !targetId || !targetType || !dropPosition) return;
  if (sortMode.value !== "folder" && dropPosition !== "inside") return;

  if (draggedType === "folder" && targetType === "folder" && dropPosition !== "inside") {
    await savedSqlStore.reorderFolders(draggedId, targetId, dropPosition);
    return;
  }

  if (draggedType === "folder" && targetType === "folder" && dropPosition === "inside") {
    await savedSqlStore.moveFolderToFolder(draggedId, targetId);
    return;
  }

  if (draggedType !== "file") return;

  if (targetType === "folder") {
    await savedSqlStore.moveFileToFolder(draggedId, targetId);
    return;
  }

  if (targetType === "unfiled") {
    await savedSqlStore.moveFileToFolder(draggedId, undefined);
    return;
  }

  if (targetType === "file" && dropPosition !== "inside") {
    await savedSqlStore.reorderFiles(draggedId, targetId, dropPosition);
  }
}

function onDocumentMouseUp(event: MouseEvent) {
  if (event.button !== 0) return;
  if (marqueeSession) {
    marqueeSession.pointer = { x: event.clientX, y: event.clientY };
    updateMarquee();
    markSuppressedClick();
    resetDragState(false);
    return;
  }
  const hadActiveDrag = dragState.active;
  const dropPromise = hadActiveDrag ? performDrop() : Promise.resolve();
  if (hadActiveDrag) markSuppressedClick();
  resetDragState();
  void dropPromise.catch((error) => toast(t("sqlLibrary.moveFailed", { message: savedSqlErrorMessage(error, t) }), 5000));
}

function onDocumentDragKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || (!pendingDrag && !dragState.active && !marqueeSession)) return;
  event.preventDefault();
  event.stopPropagation();
  if (dragState.active || marqueeSession) markSuppressedClick(true);
  resetDragState();
}

function onDragInterrupted() {
  if (!pendingDrag && !dragState.active && !marqueeSession) return;
  if (marqueeSession) markSuppressedClick();
  resetDragState();
}

onMounted(() => {
  window.addEventListener("keydown", onWindowLibraryKeydown, true);
  window.addEventListener("copy", onWindowLibraryCopy, true);
  window.addEventListener("paste", onWindowLibraryPaste, true);
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onWindowLibraryKeydown, true);
  window.removeEventListener("copy", onWindowLibraryCopy, true);
  window.removeEventListener("paste", onWindowLibraryPaste, true);
  clearSuppressedClick();
  cancelPendingRenameBlur();
  resetDragState();
});

function handleDragMouseDown(event: MouseEvent, id: string, type: Extract<DragItemType, "folder" | "file">) {
  clearSuppressedClick();
  if (!isPrimaryDragStartEvent(event)) return;
  // Existing batch selections must not become accidental file moves. They may
  // still start a new rectangle selection from a file row.
  if (hasDragBlockingModifier(event) || (hasSelection.value && type === "folder")) return;
  if (isInteractiveDragExclusionTarget(event.target)) return;
  resetDragState();
  pendingDrag = {
    id,
    type,
    startX: event.clientX,
    startY: event.clientY,
    sourceEl: event.currentTarget as HTMLElement,
    canMove: !hasSelection.value,
    startContentPoint: type === "file" && libraryTree.value ? marqueeContentPoint(libraryTree.value, { x: event.clientX, y: event.clientY }) : null,
  };
  attachDragListeners();
}

function updateDropTarget(event: MouseEvent, targetId: string, targetType: DragItemType) {
  if (!dragState.active || !dragState.draggedId || !dragState.draggedType) return;
  if (dragState.draggedId === targetId) {
    clearDropTarget(targetId);
    return;
  }

  let nextPosition: DropPosition | null = null;
  if (dragState.draggedType === "folder" && targetType === "folder") {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const y = event.clientY - rect.top;
    const third = rect.height / 3;
    nextPosition = y > third && y < rect.height - third ? "inside" : y < rect.height / 2 ? "before" : "after";
  } else if (dragState.draggedType === "file" && targetType === "file") {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    nextPosition = event.clientY - rect.top < rect.height / 2 ? "before" : "after";
  } else if (dragState.draggedType === "file" && (targetType === "folder" || targetType === "unfiled")) {
    nextPosition = "inside";
  }

  if (sortMode.value !== "folder" && nextPosition !== "inside") nextPosition = null;
  dragState.targetId = nextPosition ? targetId : null;
  dragState.targetType = nextPosition ? targetType : null;
  dragState.dropPosition = nextPosition;
}

function clearDropTarget(targetId: string) {
  if (dragState.targetId !== targetId) return;
  dragState.targetId = null;
  dragState.targetType = null;
  dragState.dropPosition = null;
}

function isDraggingItem(id: string) {
  return dragState.active && dragState.draggedId === id;
}

function showDropBefore(targetId: string) {
  return dragState.active && dragState.targetId === targetId && dragState.dropPosition === "before";
}

function showDropAfter(targetId: string) {
  return dragState.active && dragState.targetId === targetId && dragState.dropPosition === "after";
}

function showDropInside(targetId: string) {
  return dragState.active && dragState.targetId === targetId && dragState.dropPosition === "inside";
}

defineExpose({
  locateFile,
  locateCurrentFile,
  searchInput,
});
</script>

<template>
  <div class="h-full flex flex-col overflow-hidden border-l bg-background select-none">
    <input v-if="!isTauriRuntime()" ref="directoryInput" type="file" class="hidden" :webkitdirectory="''" multiple @change="importBrowserDirectory" />
    <div class="h-9 flex items-center gap-1 px-2 border-b shrink-0 bg-muted/20">
      <span class="text-[13px] font-medium">{{ t("sqlLibrary.title") }}</span>
      <SqlLibraryStorageHelp />
      <span v-if="hasSelection" class="text-[12px] text-muted-foreground ml-1">({{ selectedCount }})</span>
      <span class="flex-1" />
      <LightTooltip :text="t('sqlLibrary.undoFileOperation')" side="bottom" :delay="0" nowrap :disabled="!savedSqlStore.canUndoFileOperation">
        <Button variant="ghost" size="icon" class="h-5 w-5" :aria-label="t('sqlLibrary.undoFileOperation')" :disabled="!savedSqlStore.canUndoFileOperation" @click="undoFileOperation">
          <Undo2 class="h-3 w-3" />
        </Button>
      </LightTooltip>
      <LightTooltip :text="t('sqlLibrary.collapseAll')" side="bottom" :delay="0" :close-delay="0" nowrap :disabled="!hasAnyFolder()">
        <Button variant="ghost" size="icon" class="h-5 w-5" :disabled="!hasAnyFolder()" @click="collapseAllFolders">
          <ChevronsDownUp class="h-3 w-3" />
        </Button>
      </LightTooltip>
      <DropdownMenu v-model:open="sortMenuOpen">
        <LightTooltip :text="currentSortOption.label" side="bottom" :delay="0" :close-delay="0" nowrap :disabled="sortMenuOpen">
          <DropdownMenuTrigger as-child>
            <Button data-sql-library-sort-btn variant="ghost" size="icon" class="h-5 w-5" :aria-label="currentSortOption.label">
              <component :is="currentSortOption.icon" class="h-3 w-3" :class="{ 'text-primary': sortMode !== 'folder' }" />
            </Button>
          </DropdownMenuTrigger>
        </LightTooltip>
        <DropdownMenuContent align="end" class="w-max max-w-[calc(100vw-16px)]">
          <DropdownMenuRadioGroup :model-value="sortMode" @update:model-value="sortMode = $event as SavedSqlTreeSortMode">
            <DropdownMenuRadioItem v-for="option in sortOptions" :key="option.mode" :value="option.mode">
              <component :is="option.icon" class="h-3.5 w-3.5" />
              {{ option.label }}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <LightTooltip :text="t('sqlFileTree.locateActiveFile')" side="bottom" :delay="0" :close-delay="0" nowrap>
        <SidebarLocateButton class="disabled:pointer-events-none disabled:opacity-50" :label="t('sqlFileTree.locateActiveFile')" :disabled="!currentSavedSqlFile" @locate="locateCurrentFile" />
      </LightTooltip>
      <LightTooltip :text="t('sqlFileTree.panelSettings')" side="bottom" :delay="0" :close-delay="0" nowrap>
        <Button variant="ghost" size="icon" class="h-5 w-5" @click="openInteractionSettings">
          <Settings class="h-3 w-3" />
        </Button>
      </LightTooltip>
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" size="icon" class="h-5 w-5" :aria-label="t('common.more')" :title="t('common.more')">
            <MoreHorizontal class="h-3.5 w-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" class="w-44">
          <DropdownMenuItem @select="openNewFolderInput()">
            <FolderPlus class="h-3.5 w-3.5" />
            {{ t("savedSql.newFolder") }}
          </DropdownMenuItem>
          <DropdownMenuItem @select="importDirectoryIntoLibrary()">
            <Download class="h-3.5 w-3.5" />
            {{ t("sqlLibrary.importDirectory") }}
          </DropdownMenuItem>
          <DropdownMenuItem @select="exportFolderContents()">
            <Upload class="h-3.5 w-3.5" />
            {{ t("sqlLibrary.exportLibrary") }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <LightTooltip :text="t('common.close')" side="bottom" :delay="0" :close-delay="0" nowrap>
        <Button variant="ghost" size="icon" class="h-5 w-5" @click="emit('close')">
          <X class="h-3 w-3" />
        </Button>
      </LightTooltip>
    </div>

    <div class="border-b shrink-0 px-2 py-1">
      <SqlPanelSearch ref="searchInput" v-model:mode="searchMode" panel="library" @query="typedSearchQuery = $event" @pending="searchInputPending = $event" />
      <p v-if="searchInputPending || (contentSearchActive && loadingSearchContent)" class="mt-1 text-xs text-muted-foreground" role="status" aria-live="polite">{{ t("sqlFileTree.searching") }}</p>
      <p v-else-if="contentSearchActive && unloadedSearchFiles.length" class="mt-1 text-xs text-destructive" role="status">
        {{ t("sqlLibrary.searchContentIncomplete", { count: unloadedSearchFiles.length }) }}
        <button type="button" class="underline" @click="loadSearchContent">{{ t("common.retry") }}</button>
      </p>
    </div>

    <div ref="libraryTree" data-sql-library-select-all tabindex="0" @keydown="onLibraryTreeKeydown" class="min-h-0 flex-1 overflow-y-auto py-1 focus:outline-none" @mouseenter="pointerInsideLibraryTree = true" @mouseleave="pointerInsideLibraryTree = false" @scroll="updateMarquee">
      <CustomContextMenu :items="() => contextMenuItems" @close="clearContextTarget">
        <template #default="{ onContextMenu }">
          <div
            class="h-full"
            @click.self="clearPanelSelection"
            @contextmenu.capture="contextTarget = 'panel'"
            @contextmenu.prevent="
              contextTarget = 'panel';
              onContextMenu($event);
            "
          >
            <div
              v-if="dragState.draggedType === 'file'"
              class="relative px-2 py-1 text-[10px] font-medium uppercase text-muted-foreground"
              :class="showDropInside(UNFILED_DROP_TARGET_ID) ? 'ring-1 ring-primary/50 bg-primary/5' : ''"
              @mousemove="updateDropTarget($event, UNFILED_DROP_TARGET_ID, 'unfiled')"
              @mouseleave="clearDropTarget(UNFILED_DROP_TARGET_ID)"
            >
              {{ t("sqlLibrary.unfiled") }}
            </div>

            <div v-for="row in displayRows" :key="row.type === 'connection' ? row.key : row.type + '-' + (row.type === 'folder' ? row.folder.id : row.file.id)">
              <button
                v-if="row.type === 'connection'"
                type="button"
                class="relative flex w-full items-center gap-1 py-1.5 pr-2 text-left text-[13px] group hover:bg-accent/40 focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-ring"
                :data-sql-library-connection="row.connectionId || 'unassociated'"
                :aria-expanded="isConnectionExpanded(row.connectionId)"
                @click="toggleConnection(row.connectionId)"
              >
                <ChevronRight v-if="!isConnectionExpanded(row.connectionId)" class="h-4 w-4 shrink-0 text-muted-foreground" />
                <ChevronDown v-else class="h-4 w-4 shrink-0 text-muted-foreground" />
                <Database class="h-4 w-4 shrink-0" :style="{ color: connectionColor(row.connectionId) }" />
                <span class="min-w-0 flex-1 truncate font-medium">{{ row.label }}</span>
                <span class="shrink-0 text-muted-foreground">({{ row.fileCount }})</span>
              </button>
              <div
                v-else-if="row.type === 'folder'"
                class="relative flex cursor-default items-center gap-1 py-1.5 pr-2 text-[13px] group"
                :data-sql-library-folder="row.folder.id"
                :style="{ paddingLeft: `${8 + row.depth * 16}px` }"
                :class="[showDropInside(row.folder.id) ? 'ring-1 ring-primary/50 bg-primary/5' : folderRowClass(row.folder.id), isDraggingItem(row.folder.id) ? 'opacity-50' : '']"
                @mousedown="handleDragMouseDown($event, row.folder.id, 'folder')"
                @mousemove="updateDropTarget($event, row.folder.id, 'folder')"
                @mouseleave="clearDropTarget(row.folder.id)"
                @click="handleFolderClick(row.folder, $event)"
                @dblclick.stop="handleFolderDoubleClick(row.folder, $event)"
                @contextmenu.capture="contextTarget = row.folder"
                @contextmenu.prevent="
                  contextTarget = row.folder;
                  onContextMenu($event);
                "
              >
                <div v-if="showDropBefore(row.folder.id)" class="absolute left-2 right-2 top-0 border-t-2 border-primary" />
                <div v-if="showDropAfter(row.folder.id)" class="absolute left-2 right-2 bottom-0 border-b-2 border-primary" />
                <component :is="isFolderExpanded(row.folder) ? FolderOpen : FolderClosed" class="h-4 w-4 text-amber-500 shrink-0" />
                <template v-if="isRenamingFolder(row.folder.id)">
                  <input
                    :ref="setRenameInputRef"
                    v-model="renameValue"
                    data-preserve-editor-focus
                    data-no-drag="true"
                    class="min-w-0 flex-1 rounded border border-primary/50 bg-transparent px-1 text-[13px] outline-none"
                    @keydown.enter="handleRenameEnter"
                    @compositionstart="startRenameComposition"
                    @compositionend="endRenameComposition"
                    @keyup="clearRenameCompositionEnd"
                    @keydown.escape="handleRenameEscape"
                    @focus="handleRenameInputFocus"
                    @blur="handleRenameInputBlur"
                    @mousedown.stop
                    @click.stop
                  />
                </template>
                <span v-else class="dbx-sql-library-drag-label min-w-0 flex-1 truncate">
                  {{ row.folder.name }}
                  <span class="ml-1 text-muted-foreground">({{ folderFileCount(row.folder.id) }})</span>
                </span>
                <span v-if="connectionColor(row.folder.connectionId)" data-sql-library-connection-color class="size-1.5 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor(row.folder.connectionId) }" aria-hidden="true" />
                <LightTooltip v-if="!isRenamingFolder(row.folder.id)" :text="t('savedSql.newSubfolder')" side="left" :delay="0" :close-delay="0" nowrap>
                  <button
                    type="button"
                    data-no-drag="true"
                    class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    :aria-label="t('savedSql.newSubfolder')"
                    @mousedown.stop
                    @click.stop="openNewFolderInput(row.folder.id)"
                  >
                    <FolderPlus class="h-3.5 w-3.5" />
                  </button>
                </LightTooltip>
              </div>

              <template v-else>
                <div
                  class="relative flex cursor-default items-center gap-1 py-1.5 pr-2 text-[13px] group"
                  :style="{ paddingLeft: `${8 + row.depth * 16}px` }"
                  :data-sql-library-file="row.file.id"
                  :class="[fileRowClass(row.file.id), isDraggingItem(row.file.id) ? 'opacity-50' : '']"
                  @mousedown="handleDragMouseDown($event, row.file.id, 'file')"
                  @mousemove="updateDropTarget($event, row.file.id, 'file')"
                  @mouseleave="clearDropTarget(row.file.id)"
                  @click="handleFileClick(row.file, $event)"
                  @dblclick.stop="handleFileDoubleClick(row.file, $event)"
                  @contextmenu.capture="contextTarget = row.file"
                  @contextmenu.prevent="
                    contextTarget = row.file;
                    onContextMenu($event);
                  "
                >
                  <div v-if="showDropBefore(row.file.id)" class="absolute left-2 right-2 top-0 border-t-2 border-primary" />
                  <div v-if="showDropAfter(row.file.id)" class="absolute left-2 right-2 bottom-0 border-b-2 border-primary" />
                  <FileText class="h-3.5 w-3.5 text-blue-400 shrink-0" />
                  <span v-if="isFileDirty(row.file)" aria-hidden="true" class="dirty-sql-library-marker">*</span>
                  <template v-if="isRenamingFile(row.file.id)">
                    <input
                      :ref="setRenameInputRef"
                      v-model="renameValue"
                      data-preserve-editor-focus
                      data-no-drag="true"
                      class="min-w-0 flex-1 rounded border border-primary/50 bg-transparent px-1 text-[13px] outline-none"
                      @keydown.enter="handleRenameEnter"
                      @compositionstart="startRenameComposition"
                      @compositionend="endRenameComposition"
                      @keyup="clearRenameCompositionEnd"
                      @keydown.escape="handleRenameEscape"
                      @focus="handleRenameInputFocus"
                      @blur="handleRenameInputBlur"
                      @mousedown.stop
                      @click.stop
                    />
                  </template>
                  <span v-else class="dbx-sql-library-drag-label min-w-0 flex-1 truncate" :title="fileTitleLabel(row.file)" :style="fileTitleStyle(row.file)">{{ row.file.name }}</span>
                  <span v-if="connectionColor(row.file.connectionId)" data-sql-library-connection-color class="size-1.5 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor(row.file.connectionId) }" aria-hidden="true" />
                  <span class="min-w-0 max-w-[45%] shrink truncate text-[13px]" :class="fileMetaClass(row.file.id)" :title="fileLocationLabel(row.file)">[{{ fileLocationLabel(row.file) }}]</span>
                </div>
                <SqlSearchMatchSnippet v-if="todoMode" :matches="todoMatchesByFile.get(row.file.id)?.matches ?? []" :total-matches="todoMatchesByFile.get(row.file.id)?.totalMatches ?? 0" :query="searchQuery" :depth="row.depth" @select-match="(match) => handleMatchClick(row.file, match)" />
                <SqlLibrarySearchSnippet v-else-if="contentSearchActive" :file="row.file" :query="searchQuery" :depth="row.depth" @select-match="(match) => handleMatchClick(row.file, match)" />
              </template>
            </div>

            <div v-if="savedSqlStore.loadState === 'idle' || savedSqlStore.loadState === 'loading'" class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground" role="status" aria-live="polite">
              <Loader2 class="h-6 w-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <p class="text-[13px]">{{ t("common.loading") }}</p>
            </div>

            <div v-else-if="!hasAnyVisibleItem && !(searchInputPending || (contentSearchActive && (loadingSearchContent || unloadedSearchFiles.length)))" class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
              <Library class="h-8 w-8 opacity-30" />
              <p class="text-[13px]">{{ t(searchQuery ? "grid.noSearchResults" : "sqlLibrary.empty") }}</p>
            </div>
          </div>
        </template>
      </CustomContextMenu>
    </div>

    <Teleport to="body">
      <div
        v-if="marqueeOverlay"
        data-sql-library-marquee
        aria-hidden="true"
        class="pointer-events-none fixed z-[9999] border border-primary/60 bg-primary/10"
        :style="{ left: `${marqueeOverlay.left}px`, top: `${marqueeOverlay.top}px`, width: `${Math.max(0, marqueeOverlay.right - marqueeOverlay.left)}px`, height: `${Math.max(0, marqueeOverlay.bottom - marqueeOverlay.top)}px` }"
      />
    </Teleport>

    <SqlFileInteractionSettingsDialog
      v-model:open="interactionSettingsOpen"
      v-model:open-mode="openModeDraft"
      v-model:display-mode="displayModeDraft"
      open-mode-id="sql-library-open-mode"
      display-mode-id="sql-library-display-mode"
      :display-mode-label="t('sqlLibrary.displayMode')"
      :display-mode-folder-label="t('sqlLibrary.displayModeFolder')"
      :display-mode-connection-label="t('sqlLibrary.displayModeConnection')"
      @save="saveInteractionSettings"
    />

    <Dialog v-model:open="showDeleteConfirm">
      <DialogContent class="sm:max-w-[380px]">
        <DialogHeader>
          <DialogTitle v-if="deleteTarget?.type === 'folder'">{{ t("savedSql.deleteFolder") }}</DialogTitle>
          <DialogTitle v-else>{{ t("savedSql.deleteFile") }}</DialogTitle>
          <DialogDescription v-if="deleteTarget?.type === 'folder'">
            {{ t("savedSql.deleteFolderConfirm", { name: deleteTarget?.name || "" }) }}
          </DialogDescription>
          <DialogDescription v-else>
            {{ t("savedSql.deleteFileConfirm", { name: deleteTarget?.name || "" }) }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" @click="showDeleteConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button variant="destructive" size="sm" @click="executeDelete">{{ t("dangerDialog.deleteConfirm") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog :open="showChangeTargetDialog" @update:open="(open) => (open ? (showChangeTargetDialog = true) : cancelChangeTarget())">
      <DialogContent class="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{{ t("sqlLibrary.changeTargetTitle") }}</DialogTitle>
          <DialogDescription>{{ t("sqlLibrary.changeTargetDescription", { count: changeTargetFileIds.length }) }}</DialogDescription>
        </DialogHeader>
        <div v-if="changeTargetConnections.length" class="space-y-4 py-2">
          <div class="space-y-1.5">
            <label class="text-sm font-medium">{{ t("sqlLibrary.targetConnection") }}</label>
            <ConnectionTreeSelect
              :model-value="changeTargetConnectionId"
              :connections="changeTargetConnections"
              :layout="connectionStore.sidebarLayout"
              :placeholder="t('editor.selectConnection')"
              :search-placeholder="t('editor.searchConnection')"
              :empty-text="t('grid.noSearchResults')"
              :disabled="changingTarget"
              trigger-class="h-8 w-full max-w-none justify-between border border-input bg-background px-2.5 text-sm"
              list-class="w-[410px] max-w-[calc(100vw-2rem)]"
              @update:model-value="resetChangeTargetConnection"
            />
          </div>
          <div v-if="showChangeTargetCatalog" class="space-y-1.5">
            <label class="text-sm font-medium">{{ t("sqlLibrary.targetCatalog") }}</label>
            <SearchableSelect
              object-kind="CATALOG"
              :model-value="changeTargetCatalog"
              :options="changeTargetCatalogNames"
              :placeholder="t('editor.selectCatalog')"
              :search-placeholder="t('editor.searchCatalog')"
              :empty-text="t('grid.noSearchResults')"
              :loading-text="t('common.loading')"
              :loading="loadingCatalogOptions[changeTargetConnectionId] || false"
              :disabled="changingTarget"
              @update:model-value="selectChangeTargetCatalog"
              @update:open="(open: boolean) => open && loadChangeTargetCatalogs()"
            >
              <template #trigger-label="{ label, loading }">
                <span class="truncate">{{ loading ? t("common.loading") : label }}</span>
              </template>
            </SearchableSelect>
          </div>
          <div v-if="showChangeTargetDatabase" class="space-y-1.5">
            <label class="text-sm font-medium">{{ t("sqlLibrary.targetDatabase") }}</label>
            <SearchableSelect
              object-kind="DATABASE"
              :model-value="changeTargetDatabase"
              :options="changeTargetDatabaseNames"
              :placeholder="t('editor.selectDatabase')"
              :search-placeholder="t('editor.searchDatabase')"
              :empty-text="t('grid.noSearchResults')"
              :loading-text="t('common.loading')"
              :loading="changeTargetDatabaseLoading"
              :disabled="changingTarget || !changeTargetConnection"
              :display-name="changeTargetDatabaseLabel"
              @update:model-value="(database) => (changeTargetDatabase = database)"
              @update:open="(open: boolean) => open && loadChangeTargetDatabases()"
            >
              <template #trigger-label="{ label, loading }">
                <span class="truncate">{{ loading ? t("common.loading") : label }}</span>
              </template>
            </SearchableSelect>
          </div>
        </div>
        <p v-else class="py-4 text-sm text-muted-foreground">{{ t("sqlLibrary.noTargetConnection") }}</p>
        <DialogFooter>
          <Button variant="outline" size="sm" :disabled="changingTarget" @click="cancelChangeTarget">{{ t("dangerDialog.cancel") }}</Button>
          <Button size="sm" :disabled="!canConfirmChangeTarget" @click="executeChangeTarget">
            <Loader2 v-if="changingTarget" class="mr-1.5 h-3.5 w-3.5 animate-spin" />
            {{ t("sqlLibrary.changeTargetConfirm") }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Batch Delete Confirmation Dialog -->
    <Dialog :open="showBatchDeleteConfirm" @update:open="(open) => (showBatchDeleteConfirm = open)">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ t("sqlLibrary.batchDelete") }}</DialogTitle>
          <DialogDescription>
            {{ t("sqlLibrary.batchDeleteConfirm", { count: selectedCount }) }}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="sm" @click="showBatchDeleteConfirm = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button variant="destructive" size="sm" @click="executeBatchDelete">{{ t("dangerDialog.deleteConfirm") }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>

<style scoped>
.dirty-sql-library-marker {
  display: inline-flex;
  width: 0.5rem;
  height: 0.75rem;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  color: currentColor;
  font-size: 13px;
  font-weight: 700;
  line-height: 12px;
  opacity: 0.9;
  transform: translateY(2px);
}
</style>

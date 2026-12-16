<script setup lang="ts">
import { refreshSavedSqlEditorPositions } from "@/lib/app/savedSqlEditorPosition";
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import type { CSSProperties } from "vue";
import { useI18n } from "vue-i18n";
import { BookMarked, ChevronDown, ChevronRight, FileText, FolderClosed, FolderOpen, FolderPlus, Loader2, Pencil, Play, Search, Trash2, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import HelpTooltip from "@/components/ui/tooltip/HelpTooltip.vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { useToast } from "@/composables/useToast";
import { uuid } from "@/lib/common/utils";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { loadSavedSqlFavorites, saveSavedSqlFavorites, type SavedSqlFavoriteFolder } from "@/lib/savedSql/savedSqlFavorites";
import { hasDragBlockingModifier, hasExceededTreeNodeDragThreshold, isInteractiveDragExclusionTarget, isPrimaryDragButtonHeld, isPrimaryDragStartEvent } from "@/lib/ui/treeNodeDragGuard";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import type { SavedSqlFile } from "@/types/database";

const FAVORITES_ROOT_DROP_ID = "__saved-sql-favorites-root__";

const { t } = useI18n();
const { toast } = useToast();
const savedSqlStore = useSavedSqlStore();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const emit = defineEmits<{
  close: [];
}>();

const persisted = loadSavedSqlFavorites();
const favoriteFolders = ref<SavedSqlFavoriteFolder[]>(persisted.folders);
const fileFolderMap = ref<Record<string, string>>(persisted.assignments);
const collapsedFolderIds = ref<Set<string>>(new Set());
const searchQuery = ref("");
const activeFileId = ref<string | null>(null);

type FavoriteRow =
  | { type: "folder"; key: string; folder: SavedSqlFavoriteFolder }
  | { type: "empty-folder"; key: string; folder: SavedSqlFavoriteFolder }
  | { type: "root"; key: string; label: string; count: number }
  | { type: "file"; key: string; file: SavedSqlFile; depth: number; folderId?: string };

function persistFavorites() {
  saveSavedSqlFavorites({ folders: favoriteFolders.value, assignments: { ...fileFolderMap.value } });
}

function favoriteFolderIdForFile(fileId: string): string | undefined {
  const folderId = fileFolderMap.value[fileId];
  if (!folderId) return undefined;
  return favoriteFolders.value.some((folder) => folder.id === folderId) ? folderId : undefined;
}

function filesInFavoriteFolder(folderId: string) {
  return savedSqlStore.allFiles.filter((file) => favoriteFolderIdForFile(file.id) === folderId);
}

function fileMatchesQuery(file: SavedSqlFile) {
  const q = searchQuery.value.trim().toLowerCase();
  return !q || file.name.toLowerCase().includes(q);
}

function folderFileCount(folderId: string) {
  return filesInFavoriteFolder(folderId).filter(fileMatchesQuery).length;
}

const sortedFavorites = computed(() => [...favoriteFolders.value].sort((a, b) => a.orderIndex - b.orderIndex || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })));

function isFolderExpanded(folder: SavedSqlFavoriteFolder) {
  if (searchQuery.value.trim() && filesInFavoriteFolder(folder.id).some(fileMatchesQuery)) return true;
  return !collapsedFolderIds.value.has(folder.id);
}

function toggleFolder(folderId: string) {
  if (searchQuery.value.trim()) return;
  const next = new Set(collapsedFolderIds.value);
  if (next.has(folderId)) next.delete(folderId);
  else next.add(folderId);
  collapsedFolderIds.value = next;
}

const visibleRows = computed<FavoriteRow[]>(() => {
  const folders = sortedFavorites.value;
  const files = savedSqlStore.allFiles;
  if (files.length === 0 && folders.length === 0) return [];

  const rows: FavoriteRow[] = [];
  const assignedFileIds = new Set(files.filter((file) => !!favoriteFolderIdForFile(file.id)).map((file) => file.id));
  const searching = !!searchQuery.value.trim();

  for (const folder of folders) {
    const matchedFiles = filesInFavoriteFolder(folder.id).filter(fileMatchesQuery);
    if (searching && matchedFiles.length === 0) continue;
    rows.push({ type: "folder", key: `folder:${folder.id}`, folder });
    if (!isFolderExpanded(folder)) continue;
    if (matchedFiles.length > 0) {
      for (const file of matchedFiles) {
        rows.push({ type: "file", key: `file:${file.id}`, file, depth: 1, folderId: folder.id });
      }
    } else if (!searching) {
      rows.push({ type: "empty-folder", key: `empty:${folder.id}`, folder });
    }
  }

  const ungroupedFiles = files.filter((file) => !assignedFileIds.has(file.id) && fileMatchesQuery(file));
  if (!searching || ungroupedFiles.length > 0) {
    rows.push({
      type: "root",
      key: "root",
      label: t(folders.length > 0 ? "savedSql.favoritesUngrouped" : "savedSql.favoritesAllFiles"),
      count: ungroupedFiles.length,
    });
    for (const file of ungroupedFiles) {
      rows.push({ type: "file", key: `file:${file.id}`, file, depth: 0 });
    }
  }
  return rows;
});

const hasAnyVisibleItem = computed(() => visibleRows.value.length > 0);

function getConnectionLabel(connectionId: string) {
  if (!connectionId) return t("sqlLibrary.unassociated");
  const conn = connectionStore.connections.find((c) => c.id === connectionId);
  return conn?.name || t("sqlLibrary.deletedConnection");
}

function connectionColor(connectionId: string) {
  return connectionStore.getConfig(connectionId)?.color || undefined;
}

function isFileDirty(file: SavedSqlFile) {
  return queryStore.tabs.some((tab) => tab.savedSqlId === file.id && queryStore.isTabDirty(tab));
}

function fileTitleLabel(file: SavedSqlFile) {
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

const renamingFolderId = ref<string | null>(null);
const renameDraft = ref("");
const renameOriginalName = ref("");
const renameInputRef = ref<HTMLInputElement | null>(null);
let renameBlurTimer: number | undefined;

function setRenameInputRef(el: unknown) {
  renameInputRef.value = (el as HTMLInputElement) ?? null;
}

function clearRenameBlurTimer() {
  if (renameBlurTimer === undefined) return;
  window.clearTimeout(renameBlurTimer);
  renameBlurTimer = undefined;
}

async function startRenameFolder(folder: SavedSqlFavoriteFolder) {
  resetDragState();
  clearRenameBlurTimer();
  renamingFolderId.value = folder.id;
  renameDraft.value = folder.name;
  renameOriginalName.value = folder.name;
  await nextTick();
  renameInputRef.value?.focus();
  renameInputRef.value?.select();
}

function confirmRenameFolder() {
  clearRenameBlurTimer();
  const folderId = renamingFolderId.value;
  if (!folderId) return;
  const folder = favoriteFolders.value.find((item) => item.id === folderId);
  if (folder) {
    const nextName = renameDraft.value.trim() || renameOriginalName.value;
    if (nextName !== folder.name) {
      favoriteFolders.value = favoriteFolders.value.map((item) => (item.id === folderId ? { ...item, name: nextName } : item));
      persistFavorites();
    }
  }
  renamingFolderId.value = null;
}

function cancelRenameFolder() {
  clearRenameBlurTimer();
  renamingFolderId.value = null;
}

function handleRenameInputBlur() {
  clearRenameBlurTimer();
  renameBlurTimer = window.setTimeout(() => {
    renameBlurTimer = undefined;
    confirmRenameFolder();
  }, 0);
}

async function createFolder() {
  const base = t("savedSql.favoritesDefaultFolderName");
  const taken = new Set(favoriteFolders.value.map((folder) => folder.name.trim().toLowerCase()));
  let name = base;
  let index = 2;
  while (taken.has(name.toLowerCase())) name = `${base} (${index++})`;
  const orderIndex = favoriteFolders.value.reduce((max, folder) => Math.max(max, folder.orderIndex), -1) + 1;
  const folder: SavedSqlFavoriteFolder = { id: uuid(), name, orderIndex };
  favoriteFolders.value = [...favoriteFolders.value, folder];
  const nextCollapsed = new Set(collapsedFolderIds.value);
  nextCollapsed.delete(folder.id);
  collapsedFolderIds.value = nextCollapsed;
  persistFavorites();
  await startRenameFolder(folder);
}

const showDeleteConfirm = ref(false);
const folderToDelete = ref<SavedSqlFavoriteFolder | null>(null);

function requestDeleteFolder(folder: SavedSqlFavoriteFolder) {
  resetDragState();
  folderToDelete.value = folder;
  showDeleteConfirm.value = true;
}

function confirmDeleteFolder() {
  const folder = folderToDelete.value;
  if (!folder) return;
  favoriteFolders.value = favoriteFolders.value.filter((item) => item.id !== folder.id);
  const nextAssignments: Record<string, string> = {};
  for (const [fileId, folderId] of Object.entries(fileFolderMap.value)) {
    if (folderId !== folder.id) nextAssignments[fileId] = folderId;
  }
  fileFolderMap.value = nextAssignments;
  if (renamingFolderId.value === folder.id) cancelRenameFolder();
  persistFavorites();
  showDeleteConfirm.value = false;
  folderToDelete.value = null;
}

function assignFileToFolder(fileId: string, folderId?: string) {
  const currentFolderId = favoriteFolderIdForFile(fileId);
  if (currentFolderId === folderId) return;
  const next = { ...fileFolderMap.value };
  if (folderId) next[fileId] = folderId;
  else delete next[fileId];
  fileFolderMap.value = next;
  if (folderId) {
    const nextCollapsed = new Set(collapsedFolderIds.value);
    nextCollapsed.delete(folderId);
    collapsedFolderIds.value = nextCollapsed;
  }
  persistFavorites();
}

function removeFileFromFolder(fileId: string) {
  assignFileToFolder(fileId, undefined);
}

async function openFile(file: SavedSqlFile): Promise<string> {
  if (suppressNextClick.value) return "";
  const loadedFile = await savedSqlStore.ensureFileContent(file.id);
  if (!loadedFile) return "";
  await refreshSavedSqlEditorPositions();
  const tabId = queryStore.openSavedSql(loadedFile, { targetMode: "saved" });
  const openedConnectionId = queryStore.tabs.find((tab) => tab.id === tabId)?.connectionId ?? loadedFile.connectionId;
  if (openedConnectionId) connectionStore.activeConnectionId = openedConnectionId;
  void savedSqlStore.recordFileUsage(loadedFile.id);
  return tabId;
}

async function executeFile(file: SavedSqlFile) {
  const tabId = await openFile(file);
  if (!tabId) return;
  await nextTick();
  const tab = queryStore.tabs.find((item) => item.id === tabId);
  const sql = tab?.sql?.trim() ? tab.sql : file.sql;
  if (!sql.trim()) {
    toast(t("sqlLibrary.executeEmpty"), 3000);
    return;
  }
  if (!tab?.connectionId) {
    toast(t("sqlLibrary.executeNoConnection"), 5000);
    return;
  }
  try {
    await queryStore.executeCurrentSql(sql, { tabId });
  } catch (error) {
    toast(t("sqlLibrary.executeFailed", { message: savedSqlErrorMessage(error, t) }), 5000);
  }
}

function handleFileClick(file: SavedSqlFile, event: MouseEvent) {
  if (suppressNextClick.value) return;
  activeFileId.value = file.id;
  if (event.detail > 1) return;
  void openFile(file);
}

// Drag a saved SQL file into a custom favorites folder or back to the ungrouped list.
type DropTargetType = "folder" | "root";

const dragState = reactive<{
  active: boolean;
  fileId: string | null;
  targetId: string | null;
  targetType: DropTargetType | null;
}>({
  active: false,
  fileId: null,
  targetId: null,
  targetType: null,
});

let pendingDrag: {
  fileId: string;
  startX: number;
  startY: number;
  sourceEl: HTMLElement | null;
} | null = null;
let dragGhostEl: HTMLElement | null = null;
let dragListenersAttached = false;
let clearSuppressTimer: number | undefined;
const suppressNextClick = ref(false);

function releaseSuppressedClickOnMouseUp(event: MouseEvent) {
  if (event.button !== 0) return;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  markSuppressedClick();
}

function clearSuppressedClick() {
  window.clearTimeout(clearSuppressTimer);
  clearSuppressTimer = undefined;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  suppressNextClick.value = false;
}

function markSuppressedClick(waitForRelease = false) {
  window.clearTimeout(clearSuppressTimer);
  clearSuppressTimer = undefined;
  document.removeEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
  suppressNextClick.value = true;
  if (waitForRelease) {
    document.addEventListener("mouseup", releaseSuppressedClickOnMouseUp, true);
    return;
  }
  clearSuppressTimer = window.setTimeout(() => {
    clearSuppressTimer = undefined;
    suppressNextClick.value = false;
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

function resetDragState() {
  detachDragListeners();
  dragState.active = false;
  dragState.fileId = null;
  dragState.targetId = null;
  dragState.targetType = null;
  pendingDrag = null;
  if (dragGhostEl) {
    dragGhostEl.remove();
    dragGhostEl = null;
  }
  document.body.style.cursor = "";
  document.body.style.userSelect = "";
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
  if (!pendingDrag && !dragState.active) return;
  if (!isPrimaryDragButtonHeld(event)) {
    resetDragState();
    return;
  }
  if (pendingDrag && !dragState.active) {
    if (!hasExceededTreeNodeDragThreshold(pendingDrag.startX, pendingDrag.startY, event.clientX, event.clientY)) return;
    dragState.active = true;
    dragState.fileId = pendingDrag.fileId;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    if (pendingDrag.sourceEl) dragGhostEl = createDragGhost(pendingDrag.sourceEl, event.clientX, event.clientY);
    pendingDrag = null;
  }
  if (dragState.active) moveDragGhost(event.clientX, event.clientY);
}

function updateFolderDropTarget(folderId: string) {
  if (!dragState.active || !dragState.fileId) return;
  dragState.targetId = folderId;
  dragState.targetType = "folder";
}

function updateRootDropTarget() {
  if (!dragState.active || !dragState.fileId) return;
  dragState.targetId = FAVORITES_ROOT_DROP_ID;
  dragState.targetType = "root";
}

function clearDropTarget(targetId?: string) {
  if (targetId && dragState.targetId !== targetId) return;
  dragState.targetId = null;
  dragState.targetType = null;
}

function onListMouseMove() {
  if (!dragState.active || !dragState.fileId) return;
  updateRootDropTarget();
}

function performDrop() {
  const fileId = dragState.fileId;
  const targetId = dragState.targetId;
  const targetType = dragState.targetType;
  if (!fileId || !targetId || !targetType) return;
  if (targetType === "folder") assignFileToFolder(fileId, targetId);
  else assignFileToFolder(fileId, undefined);
}

function onDocumentMouseUp(event: MouseEvent) {
  if (event.button !== 0) return;
  const hadActiveDrag = dragState.active;
  if (hadActiveDrag) performDrop();
  if (hadActiveDrag) markSuppressedClick();
  resetDragState();
}

function onDocumentDragKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || (!pendingDrag && !dragState.active)) return;
  event.preventDefault();
  event.stopPropagation();
  if (dragState.active) markSuppressedClick(true);
  resetDragState();
}

function onDragInterrupted() {
  if (!pendingDrag && !dragState.active) return;
  resetDragState();
}

function handleFileMouseDown(event: MouseEvent, file: SavedSqlFile) {
  clearSuppressedClick();
  if (!isPrimaryDragStartEvent(event)) return;
  if (hasDragBlockingModifier(event)) return;
  if (isInteractiveDragExclusionTarget(event.target)) return;
  resetDragState();
  pendingDrag = {
    fileId: file.id,
    startX: event.clientX,
    startY: event.clientY,
    sourceEl: event.currentTarget as HTMLElement,
  };
  attachDragListeners();
}

function isDraggingFile(fileId: string) {
  return dragState.active && dragState.fileId === fileId;
}

function showDropInside(folderId: string) {
  return dragState.active && dragState.targetType === "folder" && dragState.targetId === folderId;
}

function showRootDrop() {
  return dragState.active && dragState.targetType === "root" && dragState.targetId === FAVORITES_ROOT_DROP_ID;
}

function fileRowClass(fileId: string) {
  return activeFileId.value === fileId ? "bg-accent text-accent-foreground" : "hover:bg-accent/40";
}

function fileMetaClass(fileId: string) {
  return activeFileId.value === fileId ? "text-accent-foreground" : "text-muted-foreground";
}

watch(
  () => savedSqlStore.allFiles.map((file) => file.id),
  () => {
    if (!activeFileId.value) return;
    if (!savedSqlStore.allFiles.some((file) => file.id === activeFileId.value)) activeFileId.value = null;
  },
);

onBeforeUnmount(() => {
  clearSuppressedClick();
  clearRenameBlurTimer();
  resetDragState();
});
</script>

<template>
  <div class="h-full flex flex-col overflow-hidden border-l bg-background select-none" data-saved-sql-favorites-panel>
    <div class="h-9 flex items-center gap-1 px-2 border-b shrink-0 bg-muted/20">
      <BookMarked class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span data-favorites-title class="text-[13px] font-medium">{{ t("savedSql.explorerMenu") }}</span>
      <HelpTooltip :label="t('savedSql.favoritesHelp')" side="bottom" :side-offset="4" trigger-class="h-4 w-4" content-class="max-w-[320px] whitespace-pre-line">
        {{ t("savedSql.favoritesHelp") }}
      </HelpTooltip>
      <span class="flex-1" />
      <LightTooltip :text="t('savedSql.favoritesNewFolder')" side="bottom" :delay="0" :close-delay="0" nowrap>
        <Button data-favorites-new-folder variant="ghost" size="icon" class="h-5 w-5" :aria-label="t('savedSql.favoritesNewFolder')" @click="createFolder">
          <FolderPlus class="h-3.5 w-3.5" />
        </Button>
      </LightTooltip>
      <LightTooltip :text="t('common.close')" side="bottom" :delay="0" :close-delay="0" nowrap>
        <Button variant="ghost" size="icon" class="h-5 w-5" @click="emit('close')">
          <X class="h-3 w-3" />
        </Button>
      </LightTooltip>
    </div>

    <div class="border-b shrink-0 px-2 py-1">
      <div class="relative">
        <Search class="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
        <input
          v-model="searchQuery"
          data-sql-library-search
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full h-6 pl-7 pr-6 text-[13px] rounded border border-border bg-background focus:outline-none focus:ring-1 focus:ring-ring"
          :placeholder="t('savedSql.favoritesSearchPlaceholder')"
          @keydown.esc="searchQuery = ''"
        />
        <button v-if="searchQuery" type="button" class="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" :aria-label="t('common.clear')" @click="searchQuery = ''">
          <X class="h-3 w-3" />
        </button>
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto py-1" @mousemove="onListMouseMove" @click.self="activeFileId = null">
      <div v-if="savedSqlStore.loadState === 'idle' || savedSqlStore.loadState === 'loading'" class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground" role="status" aria-live="polite">
        <Loader2 class="h-6 w-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        <p class="text-[13px]">{{ t("common.loading") }}</p>
      </div>

      <div v-else-if="!hasAnyVisibleItem" class="flex h-full flex-col items-center justify-center gap-2 text-muted-foreground">
        <BookMarked class="h-8 w-8 opacity-30" />
        <p class="text-[13px]">{{ t(searchQuery.trim() ? "grid.noSearchResults" : "sqlLibrary.empty") }}</p>
      </div>

      <template v-else>
        <template v-for="row in visibleRows" :key="row.key">
          <div
            v-if="row.type === 'folder'"
            :data-favorites-folder="row.folder.id"
            class="relative flex cursor-default items-center gap-1 py-1.5 pl-2 pr-2 text-[13px] group"
            :class="showDropInside(row.folder.id) ? 'ring-1 ring-primary/50 bg-primary/5' : 'hover:bg-accent/40'"
            @mousemove.stop="updateFolderDropTarget(row.folder.id)"
            @mouseleave="clearDropTarget(row.folder.id)"
            @click="toggleFolder(row.folder.id)"
          >
            <ChevronRight v-if="!isFolderExpanded(row.folder)" class="h-4 w-4 shrink-0 text-muted-foreground" />
            <ChevronDown v-else class="h-4 w-4 shrink-0 text-muted-foreground" />
            <component :is="isFolderExpanded(row.folder) ? FolderOpen : FolderClosed" class="h-4 w-4 shrink-0 text-amber-500" />
            <template v-if="renamingFolderId === row.folder.id">
              <input
                :ref="setRenameInputRef"
                v-model="renameDraft"
                data-favorites-rename-input
                data-preserve-editor-focus
                data-no-drag="true"
                class="min-w-0 flex-1 rounded border border-primary/50 bg-transparent px-1 text-[13px] outline-none"
                :placeholder="t('savedSql.favoritesFolderNamePlaceholder')"
                @keydown.enter.prevent="confirmRenameFolder"
                @keydown.escape.prevent="cancelRenameFolder"
                @blur="handleRenameInputBlur"
                @mousedown.stop
                @click.stop
              />
            </template>
            <span v-else class="min-w-0 flex-1 truncate">
              {{ row.folder.name }}
              <span class="ml-1 text-muted-foreground">({{ folderFileCount(row.folder.id) }})</span>
            </span>
            <template v-if="renamingFolderId !== row.folder.id">
              <LightTooltip :text="t('savedSql.favoritesRenameFolder')" side="left" :delay="0" :close-delay="0" nowrap>
                <button
                  type="button"
                  data-favorites-folder-rename
                  data-no-drag="true"
                  class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  :aria-label="t('savedSql.favoritesRenameFolder')"
                  @mousedown.stop
                  @click.stop="startRenameFolder(row.folder)"
                >
                  <Pencil class="h-3 w-3" />
                </button>
              </LightTooltip>
              <LightTooltip :text="t('savedSql.favoritesDeleteFolder')" side="left" :delay="0" :close-delay="0" nowrap>
                <button
                  type="button"
                  data-favorites-folder-delete
                  data-no-drag="true"
                  class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 hover:bg-accent hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  :aria-label="t('savedSql.favoritesDeleteFolder')"
                  @mousedown.stop
                  @click.stop="requestDeleteFolder(row.folder)"
                >
                  <Trash2 class="h-3 w-3" />
                </button>
              </LightTooltip>
            </template>
          </div>

          <div
            v-else-if="row.type === 'empty-folder'"
            :data-favorites-folder-empty="row.folder.id"
            class="px-2 py-1 pl-8 text-xs text-muted-foreground"
            :class="showDropInside(row.folder.id) ? 'ring-1 ring-primary/50 bg-primary/5' : ''"
            @mousemove.stop="updateFolderDropTarget(row.folder.id)"
            @mouseleave="clearDropTarget(row.folder.id)"
          >
            {{ t("savedSql.favoritesEmptyFolder") }}
          </div>

          <div
            v-else-if="row.type === 'root'"
            data-favorites-root
            class="relative flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-muted-foreground"
            :class="showRootDrop() ? 'ring-1 ring-primary/50 bg-primary/5' : ''"
            @mousemove.stop="updateRootDropTarget"
            @mouseleave="clearDropTarget(FAVORITES_ROOT_DROP_ID)"
          >
            <span>{{ row.label }}</span>
            <span v-if="row.count > 0">({{ row.count }})</span>
          </div>

          <div
            v-else
            :data-sql-library-file="row.file.id"
            :data-favorites-folder-id="row.folderId"
            class="relative flex cursor-default items-center gap-1 py-1.5 pr-2 text-[13px] group"
            :style="{ paddingLeft: `${8 + row.depth * 16}px` }"
            :class="[fileRowClass(row.file.id), isDraggingFile(row.file.id) ? 'opacity-50' : '']"
            @mousedown="handleFileMouseDown($event, row.file)"
            @mousemove.stop="clearDropTarget()"
            @click="handleFileClick(row.file, $event)"
          >
            <FileText class="h-3.5 w-3.5 shrink-0 text-blue-400" />
            <span v-if="isFileDirty(row.file)" aria-hidden="true" class="dirty-sql-library-marker">*</span>
            <span class="dbx-sql-library-drag-label min-w-0 flex-1 truncate" :title="fileTitleLabel(row.file)" :style="fileTitleStyle(row.file)">{{ row.file.name }}</span>
            <LightTooltip :text="t('sqlLibrary.executeSql')" side="left" :delay="0" :close-delay="0" nowrap>
              <button
                type="button"
                data-favorites-execute
                data-no-drag="true"
                class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                :aria-label="t('sqlLibrary.executeSql')"
                @mousedown.stop
                @click.stop="executeFile(row.file)"
              >
                <Play class="h-3 w-3" />
              </button>
            </LightTooltip>
            <LightTooltip v-if="row.folderId" :text="t('savedSql.favoritesRemoveFromFolder')" side="left" :delay="0" :close-delay="0" nowrap>
              <button
                type="button"
                data-favorites-remove-from-folder
                data-no-drag="true"
                class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 opacity-0 hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                :aria-label="t('savedSql.favoritesRemoveFromFolder')"
                @mousedown.stop
                @click.stop="removeFileFromFolder(row.file.id)"
              >
                <X class="h-3 w-3" />
              </button>
            </LightTooltip>
            <span v-if="connectionColor(row.file.connectionId)" data-sql-library-connection-color class="size-1.5 shrink-0 rounded-full" :style="{ backgroundColor: connectionColor(row.file.connectionId) }" aria-hidden="true" />
            <span class="min-w-0 max-w-[45%] shrink truncate text-[13px]" :class="fileMetaClass(row.file.id)" :title="getConnectionLabel(row.file.connectionId)">[{{ getConnectionLabel(row.file.connectionId) }}]</span>
          </div>
        </template>
      </template>
    </div>

    <Dialog
      :open="showDeleteConfirm"
      @update:open="
        (open) => {
          if (!open) {
            showDeleteConfirm = false;
            folderToDelete = null;
          }
        }
      "
    >
      <DialogContent class="sm:max-w-[380px]">
        <DialogHeader>
          <DialogTitle>{{ t("savedSql.favoritesDeleteFolder") }}</DialogTitle>
          <DialogDescription>{{ t("savedSql.favoritesDeleteFolderConfirm", { name: folderToDelete?.name || "" }) }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            @click="
              showDeleteConfirm = false;
              folderToDelete = null;
            "
            >{{ t("dangerDialog.cancel") }}</Button
          >
          <Button variant="destructive" size="sm" data-favorites-confirm-delete @click="confirmDeleteFolder">{{ t("dangerDialog.deleteConfirm") }}</Button>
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

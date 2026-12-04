<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { ref, reactive, computed, nextTick } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, Trash2, Eye, EyeOff, ChevronRight, Pencil, Check, X, Lock, Unlock, Layers } from "@lucide/vue";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { Badge } from "@/components/ui/badge";
import { useLayerStore } from "@/lib/diagram/layer-store";
import type { DiagramTable } from "@/lib/diagram/erDiagram";
import { diagramTableId, filterAssignableDiagramTables, isDraftTable } from "@/lib/diagram/erDiagram";
import type { DiagramLayer, LayerLayoutMode } from "@/types/diagram";
import { useToast } from "@/composables/useToast";

const props = defineProps<{
  tables: DiagramTable[];
  recordHistory?: () => void;
  isMultiSchema?: boolean;
  canCreateTables?: boolean;
}>();

const emit = defineEmits<{
  (e: "layer-changed"): void;
  (e: "add-layer"): void;
  (e: "create-table", layerId: string): void;
  (e: "layout-mode-changed", payload: { layerId: string; layoutMode: LayerLayoutMode }): void;
  (e: "focus-layer", layerId: string): void;
  (e: "delete-table", tableName: string): void;
}>();

const store = useLayerStore();
const { toast } = useToast();
const { t } = useI18n();

function beforeMutate() {
  props.recordHistory?.();
}

/* ---------- Tables ---------- */

function tableKey(table: DiagramTable): string {
  return diagramTableId(table, props.isMultiSchema ?? false);
}

const assignableTables = computed(() => filterAssignableDiagramTables(props.tables));

function isInLayer(layer: DiagramLayer, table: DiagramTable): boolean {
  return layer.tableNames.includes(tableKey(table)) || layer.tableNames.includes(table.name);
}

function findLayerForTable(table: DiagramTable): DiagramLayer | undefined {
  return store.layers.find((l) => isInLayer(l, table));
}

const tablesByLayer = computed(() => new Map(store.layers.map((l) => [l.id, assignableTables.value.filter((tbl) => isInLayer(l, tbl))])));

function layerTables(layerId: string): DiagramTable[] {
  return tablesByLayer.value.get(layerId) ?? [];
}

/* ---------- Cochage des tables ---------- */

const queries = reactive<Record<string, string>>({});

function visibleTables(layerId: string): DiagramTable[] {
  const q = (queries[layerId] ?? "").trim().toLowerCase();
  return assignableTables.value.filter((tbl) => !q || tbl.name.toLowerCase().includes(q) || tableKey(tbl).toLowerCase().includes(q));
}

// une table prise par un autre calque est désactivée dans celui-ci
function takenBy(layer: DiagramLayer, table: DiagramTable): DiagramLayer | undefined {
  return isInLayer(layer, table) ? undefined : findLayerForTable(table);
}

// coché = dans ce calque ; une table n'appartient qu'à un seul calque
function toggleTable(layer: DiagramLayer, table: DiagramTable) {
  if (takenBy(layer, table)) return;
  const checked = isInLayer(layer, table);
  const key = tableKey(table);
  beforeMutate();
  for (const l of store.layers) {
    if (!isInLayer(l, table)) continue;
    store.removeTableFromLayer(l.id, key);
    store.removeTableFromLayer(l.id, table.name);
  }
  if (!checked) store.addTableToLayer(layer.id, key);
  emit("layer-changed");
}

/* ---------- Layers ---------- */

const editingLayerId = ref<string | null>(null);
const editingName = ref("");
let renameInput: HTMLInputElement | null = null;

function setRenameInput(el: unknown) {
  renameInput = el as HTMLInputElement | null;
}

async function startRename(layer: DiagramLayer) {
  editingLayerId.value = layer.id;
  editingName.value = layer.name;
  await nextTick();
  const focus = () => {
    renameInput?.focus();
    renameInput?.select();
  };
  focus();
  // le click précédant le dblclick déclenche focus-layer → fitView : on refocus à la frame suivante
  requestAnimationFrame(focus);
}

function cancelRename() {
  editingLayerId.value = null;
  editingName.value = "";
}

function commitRename(layer: DiagramLayer) {
  if (editingLayerId.value !== layer.id) return;
  const name = editingName.value.trim();
  if (!name || name === layer.name) return cancelRename();
  if (name.length > 50) return toast(t("diagram.layerNameTooLong"), 3000);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_\-.\s]*$/u.test(name)) return toast(t("diagram.layerNameInvalid"), 3000);
  if (store.layers.some((l) => l.id !== layer.id && l.name === name)) return toast(t("diagram.layerNameExists"), 3000);
  beforeMutate();
  store.renameLayer(layer.id, name);
  cancelRename();
  emit("layer-changed");
}

function selectLayer(layerId: string) {
  store.setActiveLayer(layerId);
  emit("focus-layer", layerId);
}

function removeLayer(layerId: string) {
  beforeMutate();
  store.removeLayer(layerId);
  emit("layer-changed");
}

const showDeleteLayerConfirm = ref(false);
const layerToDelete = ref<DiagramLayer | null>(null);

function requestDeleteLayer(layer: DiagramLayer) {
  layerToDelete.value = layer;
  showDeleteLayerConfirm.value = true;
}

function confirmDeleteLayer() {
  if (!layerToDelete.value) return;
  removeLayer(layerToDelete.value.id);
  layerToDelete.value = null;
}

const showDeleteConfirm = ref(false);
const tableToDelete = ref<{ name: string; draft: boolean } | null>(null);

function requestDeleteTable(table: DiagramTable) {
  tableToDelete.value = { name: tableKey(table), draft: isDraftTable(table) };
  showDeleteConfirm.value = true;
}

function confirmDeleteTable() {
  if (!tableToDelete.value) return;
  emit("delete-table", tableToDelete.value.name);
  tableToDelete.value = null;
}

function toggleVisibility(layerId: string) {
  beforeMutate();
  store.toggleLayerVisibility(layerId);
  emit("layer-changed");
}

function isLocked(layer: DiagramLayer): boolean {
  return (layer.layoutMode ?? "auto") === "free";
}

function toggleLock(layer: DiagramLayer) {
  emit("layout-mode-changed", { layerId: layer.id, layoutMode: isLocked(layer) ? "auto" : "free" });
}

function changeColor(layerId: string, event: Event) {
  beforeMutate();
  store.setLayerColor(layerId, (event.target as HTMLInputElement).value);
  emit("layer-changed");
}

const iconBtn = "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline focus-visible:outline-1 focus-visible:outline-primary";
</script>

<template>
  <div class="flex h-full max-h-full min-h-0 flex-col border-r border-border bg-background">
    <div class="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
      <h3 class="text-sm font-semibold text-foreground">
        {{ t("diagram.layers") }} <span class="font-normal text-muted-foreground">{{ store.layers.length }}</span>
      </h3>
      <button type="button" :class="iconBtn" :aria-label="t('diagram.addLayer')" v-app-tooltip="t('diagram.addLayer')" @click="emit('add-layer')">
        <Plus class="h-4 w-4" />
      </button>
    </div>

    <div class="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
      <div v-if="store.layers.length === 0" class="flex flex-col items-center gap-3 px-4 py-10 text-center">
        <Layers class="h-8 w-8 text-muted-foreground/50" />
        <p class="text-xs text-muted-foreground">{{ t("diagram.noLayersYet") }}</p>
        <button type="button" class="flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90" @click="emit('add-layer')"><Plus class="h-3.5 w-3.5" />{{ t("diagram.addLayer") }}</button>
      </div>

      <div v-for="layer in store.layers" :key="layer.id" class="rounded-md" :class="store.activeLayerId === layer.id ? 'border-2 border-primary/60 bg-primary/5' : 'border border-border'">
        <div class="group flex h-8 cursor-pointer items-center gap-1 rounded-md px-1 hover:bg-muted/50" @click="selectLayer(layer.id)">
          <button type="button" :class="iconBtn" :aria-expanded="!layer.collapsed" :aria-label="layer.name" @click.stop="store.toggleLayerCollapse(layer.id)">
            <ChevronRight class="h-3.5 w-3.5 transition-transform" :class="!layer.collapsed && 'rotate-90'" />
          </button>
          <label class="relative h-3 w-3 shrink-0 cursor-pointer rounded-full ring-1 ring-border" :style="{ backgroundColor: layer.color }" v-app-tooltip="t('diagram.layerColor')" @click.stop>
            <input type="color" class="absolute inset-0 h-full w-full cursor-pointer opacity-0" :value="layer.color" :aria-label="t('diagram.layerColor')" @change="changeColor(layer.id, $event)" />
          </label>

          <template v-if="editingLayerId === layer.id">
            <input :ref="setRenameInput" v-model="editingName" maxlength="50" class="min-w-0 flex-1 rounded border border-primary bg-background px-1.5 py-0.5 text-xs outline-none" @click.stop @keydown.enter="commitRename(layer)" @keydown.escape="cancelRename" />
            <button type="button" :class="iconBtn" :aria-label="t('diagram.confirm')" @click.stop="commitRename(layer)"><Check class="h-3.5 w-3.5" /></button>
            <button type="button" :class="iconBtn" :aria-label="t('diagram.cancel')" @click.stop="cancelRename"><X class="h-3.5 w-3.5" /></button>
          </template>

          <template v-else>
            <span class="min-w-0 flex-1 truncate px-1 text-xs font-medium" :class="!layer.visible && 'text-muted-foreground'" @dblclick.stop="startRename(layer)">{{ layer.name }}</span>
            <Badge variant="secondary" class="h-5 shrink-0 px-1.5 text-[10px] tabular-nums">{{ layerTables(layer.id).length }}</Badge>
            <button type="button" :class="iconBtn" :aria-label="t('diagram.renameLayer')" v-app-tooltip="t('diagram.renameLayer')" @click.stop="startRename(layer)">
              <Pencil class="h-3.5 w-3.5" />
            </button>
            <button type="button" :class="[iconBtn, 'hover:!text-destructive']" :aria-label="t('diagram.deleteLayer')" v-app-tooltip="t('diagram.deleteLayer')" @click.stop="requestDeleteLayer(layer)">
              <Trash2 class="h-3.5 w-3.5" />
            </button>
            <button type="button" :class="iconBtn" :aria-label="isLocked(layer) ? t('diagram.layerUnlock') : t('diagram.layerLock')" v-app-tooltip="isLocked(layer) ? t('diagram.layerUnlock') : t('diagram.layerLock')" @click.stop="toggleLock(layer)">
              <Lock v-if="isLocked(layer)" class="h-3.5 w-3.5" />
              <Unlock v-else class="h-3.5 w-3.5" />
            </button>
            <button type="button" :class="iconBtn" :aria-label="layer.visible ? t('diagram.hideLayer') : t('diagram.showLayer')" v-app-tooltip="layer.visible ? t('diagram.hideLayer') : t('diagram.showLayer')" @click.stop="toggleVisibility(layer.id)">
              <Eye v-if="layer.visible" class="h-3.5 w-3.5" />
              <EyeOff v-else class="h-3.5 w-3.5" />
            </button>
          </template>
        </div>

        <div v-if="!layer.collapsed" class="mb-1 pl-2 pr-1">
          <input v-model="queries[layer.id]" class="my-1 h-7 w-full rounded border border-border bg-background px-2 text-xs outline-none focus:border-primary" :placeholder="t('diagram.searchTables')" @keydown.escape="queries[layer.id] = ''" />
          <div class="max-h-56 overflow-y-auto">
            <div v-for="table in visibleTables(layer.id)" :key="tableKey(table)" class="group flex h-7 items-center rounded pl-1.5 text-xs hover:bg-muted">
              <label class="flex min-w-0 flex-1 items-center gap-2" :class="takenBy(layer, table) ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'">
                <input type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :checked="isInLayer(layer, table)" :disabled="!!takenBy(layer, table)" @change="toggleTable(layer, table)" />
                <span class="min-w-0 flex-1 truncate" :class="!isInLayer(layer, table) && 'text-muted-foreground'" v-app-tooltip="tableKey(table)">{{ tableKey(table) }}</span>
                <span v-if="takenBy(layer, table)" class="flex max-w-[40%] shrink-0 items-center gap-1 text-[10px]">
                  <span class="h-1.5 w-1.5 shrink-0 rounded-full" :style="{ backgroundColor: takenBy(layer, table)?.color }" />
                  <span class="truncate">{{ takenBy(layer, table)?.name }}</span>
                </span>
              </label>
              <button
                type="button"
                :class="[iconBtn, 'hover:!text-destructive']"
                :aria-label="isDraftTable(table) ? t('diagram.deleteDraftTable') : t('diagram.deleteLiveTable')"
                v-app-tooltip="isDraftTable(table) ? t('diagram.deleteDraftTable') : t('diagram.deleteLiveTable')"
                @click="requestDeleteTable(table)"
              >
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </div>
            <p v-if="visibleTables(layer.id).length === 0" class="py-2 text-center text-xs text-muted-foreground">{{ t("diagram.noMatchingTables") }}</p>
          </div>
          <button
            v-if="canCreateTables"
            type="button"
            class="mt-2 flex h-7 w-full items-center justify-center gap-1 rounded border border-dashed border-border text-xs text-muted-foreground transition hover:border-primary/50 hover:bg-primary/5 hover:text-primary"
            @click="emit('create-table', layer.id)"
          >
            <Plus class="h-3.5 w-3.5" />{{ t("diagram.createTable") }}
          </button>
        </div>
      </div>
    </div>
  </div>
  <DangerConfirmDialog
    v-model:open="showDeleteConfirm"
    :title="tableToDelete?.draft ? t('diagram.deleteDraftTable') : t('diagram.deleteLiveTable')"
    :message="tableToDelete?.draft ? undefined : t('diagram.deleteLiveTableConfirm')"
    :details-text="tableToDelete?.name"
    :confirm-label="tableToDelete?.draft ? t('diagram.deleteDraftTable') : t('diagram.deleteLiveTable')"
    @confirm="confirmDeleteTable"
  />
  <DangerConfirmDialog v-model:open="showDeleteLayerConfirm" :title="t('diagram.deleteLayer')" :message="t('diagram.deleteLayerConfirm')" :details-text="layerToDelete?.name" :confirm-label="t('diagram.deleteLayer')" @confirm="confirmDeleteLayer" />
</template>

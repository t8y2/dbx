<script setup lang="ts">
import { computed, ref, shallowRef, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { CheckSquare, Loader2, Search, Square } from "@lucide/vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useConnectionStore } from "@/stores/connectionStore";
import { filterSchemaNamesForVisiblePicker, normalizeVisibleSchemaSelection, visibleNameMatchesSearch } from "@/lib/database/visibleDatabases";
import { usesTreeSchemaMode } from "@/lib/database/databaseFeatureSupport";
import type { DatabaseType } from "@/types/database";
import * as api from "@/lib/backend/api";
import { initialVisibleSchemaSelection, resolveVisibleSchemaSaveAction, selectVisibleSchemas } from "./visibleSchemasDialogState";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  connectionName: string;
  database: string;
  databaseType?: DatabaseType;
  username?: string;
  /** Draft mode: parent provides schemas/loading/error externally. Component emits events instead of calling store. */
  draftMode?: boolean;
  draftSchemaNames?: string[];
  draftInitialSelection?: string[];
  draftInitialExclusions?: string[];
  draftLoading?: boolean;
  draftError?: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  "draft:save": [selectedNames: string[], exclude?: boolean];
  "draft:showAll": [];
}>();

const { t } = useI18n();
const connectionStore = useConnectionStore();

const schemaNames = shallowRef<string[]>([]);
const selectedNames = shallowRef<Set<string>>(new Set());
const searchText = ref("");
const isLoading = ref(false);
const isSaving = ref(false);
const errorMessage = ref("");
const showSystemSchemas = ref(false);
const excludeSelected = ref(false);
const applyToOtherDatabases = ref(false);
const batchSaveError = ref("");
const databaseScopeHintId = useId();

const isDraftMode = computed(() => props.draftMode);
const isLoadingState = computed(() => (isDraftMode.value ? props.draftLoading : isLoading.value));
const errorMessageState = computed(() => (isDraftMode.value ? props.draftError || "" : errorMessage.value));
const connection = computed(() => (isDraftMode.value ? { db_type: props.databaseType, username: props.username || "" } : connectionStore.getConfig(props.connectionId)));
const showDatabaseScope = computed(() => !isDraftMode.value && !!props.database && usesTreeSchemaMode(connection.value?.db_type));
const allSchemaNames = computed(() => (isDraftMode.value ? props.draftSchemaNames || [] : schemaNames.value));
const listedSchemaNames = computed(() => (showSystemSchemas.value ? allSchemaNames.value : filterSchemaNamesForVisiblePicker(allSchemaNames.value, connection.value)));
const hasSystemSchemas = computed(() => filterSchemaNamesForVisiblePicker(allSchemaNames.value, connection.value).length < allSchemaNames.value.length);

const filteredSchemaNames = computed(() => {
  const query = searchText.value;
  return listedSchemaNames.value.filter((name) => visibleNameMatchesSearch(name, query));
});
const filteredSchemaItems = computed(() => filteredSchemaNames.value.map((name) => ({ name })));
const selectedCount = computed(() => selectedNames.value.size);
const totalCount = computed(() => {
  return listedSchemaNames.value.length;
});
const canSaveSelection = computed(() => excludeSelected.value || selectedNames.value.size > 0);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    applyToOtherDatabases.value = false;
    batchSaveError.value = "";
    if (isDraftMode.value) {
      initDraftMode();
    } else {
      loadSchemas().catch(() => {});
    }
  },
  // Tree-level async hosts mount the dialog with `open` already true.
  { immediate: true },
);

function initDraftMode() {
  searchText.value = "";
  const names = props.draftSchemaNames || [];
  excludeSelected.value = !!props.draftInitialExclusions?.length;
  initializeSelection(names, excludeSelected.value ? props.draftInitialExclusions : props.draftInitialSelection, !excludeSelected.value);
}

async function loadSchemas() {
  isLoading.value = true;
  errorMessage.value = "";
  searchText.value = "";
  try {
    const config = connectionStore.getConfig(props.connectionId);
    const database = props.database || config?.database || "";
    await connectionStore.ensureConnected(props.connectionId);
    const names = await api.listSchemas(props.connectionId, database);
    schemaNames.value = names;
    const exclusions = config?.excluded_schemas?.[database];
    excludeSelected.value = !!exclusions?.length;
    initializeSelection(names, excludeSelected.value ? exclusions : config?.visible_schemas?.[database]);
  } catch (e: any) {
    schemaNames.value = [];
    selectedNames.value = new Set();
    errorMessage.value = String(e?.message || e);
  } finally {
    isLoading.value = false;
  }
}

function initializeSelection(names: string[], configured: string[] | undefined, emptySelectionMeansAll = false) {
  showSystemSchemas.value = false;
  const hasExplicitSelection = configured !== undefined && !(emptySelectionMeansAll && configured.length === 0);
  const initial = hasExplicitSelection ? initialVisibleSchemaSelection(names, configured) : selectVisibleSchemas(filterSchemaNamesForVisiblePicker(names, connection.value));
  const defaultVisible = new Set(filterSchemaNamesForVisiblePicker(names, connection.value));
  selectedNames.value = initial;
  showSystemSchemas.value = hasExplicitSelection && [...initial].some((name) => !defaultVisible.has(name));
}

watch(showSystemSchemas, (show) => {
  if (show) return;
  const visible = new Set(listedSchemaNames.value);
  selectedNames.value = new Set([...selectedNames.value].filter((name) => visible.has(name)));
});

function toggleExclusionMode() {
  excludeSelected.value = !excludeSelected.value;
  selectedNames.value = new Set(listedSchemaNames.value.filter((name) => !selectedNames.value.has(name)));
}

function toggleSchema(schema: string) {
  const next = new Set(selectedNames.value);
  if (next.has(schema)) next.delete(schema);
  else next.add(schema);
  selectedNames.value = next;
}

const isSearching = computed(() => searchText.value.trim().length > 0);

function selectAll() {
  selectedNames.value = selectVisibleSchemas(listedSchemaNames.value);
}

function selectFiltered() {
  // 与可见数据库弹窗一致：直接选中当前搜索结果，省掉“先取消全选再逐个勾选”（#15109）。
  selectedNames.value = new Set(filteredSchemaNames.value);
}

function clearSelection() {
  selectedNames.value = new Set();
}

async function showAllSchemas() {
  if (isSaving.value) return;
  isSaving.value = true;
  if (isDraftMode.value) {
    selectedNames.value = selectVisibleSchemas(props.draftSchemaNames || []);
    emit("draft:showAll");
    emit("update:open", false);
    isSaving.value = false;
    return;
  }
  const config = connectionStore.getConfig(props.connectionId);
  const database = props.database || config?.database || "";
  selectedNames.value = selectVisibleSchemas(schemaNames.value);
  emit("update:open", false);
  try {
    if (config?.visible_schemas?.[database] || config?.excluded_schemas?.[database]) {
      // Match DBeaver's filter dialog: close first, then refresh the navigator asynchronously.
      await connectionStore.clearVisibleSchemas(props.connectionId, database);
    }
  } finally {
    isSaving.value = false;
  }
}

async function saveSelection() {
  if (!canSaveSelection.value || isSaving.value) return;
  const names = listedSchemaNames.value;
  const normalized = normalizeVisibleSchemaSelection([...selectedNames.value], names);
  if (isDraftMode.value) {
    if (excludeSelected.value) {
      emit("draft:save", normalized, true);
    } else {
      emit("draft:save", normalized);
    }
    emit("update:open", false);
    return;
  }
  const config = connectionStore.getConfig(props.connectionId);
  const database = props.database || config?.database || "";
  const exclusions = config?.excluded_schemas?.[database];
  const action = excludeSelected.value ? (normalized.length ? { type: "set" as const, schemaNames: normalized } : { type: "clear" as const }) : resolveVisibleSchemaSaveAction(selectedNames.value, names, exclusions ? [] : config?.visible_schemas?.[database]);
  if (showDatabaseScope.value && applyToOtherDatabases.value) {
    isSaving.value = true;
    batchSaveError.value = "";
    try {
      if (excludeSelected.value) {
        await connectionStore.applyVisibleSchemasToDatabases(props.connectionId, database, normalized, action.type, true);
      } else {
        await connectionStore.applyVisibleSchemasToDatabases(props.connectionId, database, normalized, action.type);
      }
      emit("update:open", false);
    } catch (error) {
      batchSaveError.value = error instanceof Error ? error.message : String(error);
    } finally {
      isSaving.value = false;
    }
    return;
  }
  emit("update:open", false);
  if (action.type === "none") return;

  isSaving.value = true;
  try {
    // Persist only real filter changes; the store refreshes the tree after this dialog closes.
    if (action.type === "clear") {
      await connectionStore.clearVisibleSchemas(props.connectionId, database);
    } else {
      if (excludeSelected.value) {
        await connectionStore.setVisibleSchemas(props.connectionId, database, action.schemaNames, true);
      } else {
        await connectionStore.setVisibleSchemas(props.connectionId, database, action.schemaNames);
      }
    }
  } finally {
    isSaving.value = false;
  }
}
</script>

<template>
  <Dialog
    :open="open"
    @update:open="
      (value: boolean) => {
        if (!isSaving) emit('update:open', value);
      }
    "
  >
    <DialogContent class="flex flex-col overflow-y-auto sm:max-w-[460px]">
      <DialogHeader>
        <DialogTitle>{{ t("visibleSchemas.title") }}</DialogTitle>
        <p v-if="!excludeSelected" class="text-sm text-muted-foreground">
          {{ t("visibleSchemas.description", { connection: connectionName }) }}
        </p>
      </DialogHeader>

      <label class="flex items-center gap-2 text-sm">
        <input type="checkbox" class="h-3.5 w-3.5 accent-primary" :checked="excludeSelected" :disabled="isLoadingState || isSaving || !!errorMessageState" @change="toggleExclusionMode" />
        {{ t("visibleSchemas.excludeSelected") }}
      </label>

      <div class="flex items-center gap-2 rounded-md border bg-background px-2">
        <Search class="h-4 w-4 shrink-0 text-muted-foreground" />
        <Input v-model="searchText" data-visible-schema-search :placeholder="t('visibleSchemas.searchPlaceholder')" class="h-8 border-0 px-0 shadow-none focus-visible:ring-0" :disabled="isLoadingState || isSaving || !!errorMessageState" />
      </div>
      <p class="px-1 text-xs text-muted-foreground" data-visible-schema-search-hint>
        {{ t("visibleSchemas.searchWildcardHint") }}<template v-if="isSearching"> · {{ t("visibleSchemas.searchMatchCount", { count: filteredSchemaNames.length }) }}</template>
      </p>

      <div class="flex items-center justify-between text-xs text-muted-foreground">
        <span>{{ excludeSelected ? t("visibleSchemas.excludedCount", { count: selectedCount }) : t("visibleSchemas.selectedCount", { selected: selectedCount, total: totalCount }) }}</span>
        <div class="flex items-center gap-2">
          <button type="button" class="hover:text-foreground disabled:opacity-50" :disabled="isLoadingState || isSaving" @click="selectAll">
            {{ t("visibleSchemas.selectAll") }}
          </button>
          <button v-if="isSearching" type="button" class="hover:text-foreground disabled:opacity-50" :disabled="isLoadingState || isSaving" @click="selectFiltered">
            {{ t("visibleSchemas.selectFiltered") }}
          </button>
          <button type="button" class="hover:text-foreground disabled:opacity-50" :disabled="isLoadingState || isSaving" @click="clearSelection">
            {{ t("visibleSchemas.clear") }}
          </button>
          <button type="button" class="hover:text-foreground disabled:opacity-50" :disabled="isLoadingState || isSaving" @click="showAllSchemas">
            {{ t("visibleSchemas.showAll") }}
          </button>
        </div>
      </div>
      <p v-if="!isLoadingState && !errorMessageState && !canSaveSelection" class="text-xs text-destructive">
        {{ t("visibleSchemas.emptySelection") }}
      </p>

      <label v-if="hasSystemSchemas" class="flex h-8 items-center gap-2 rounded-md px-1 text-xs text-muted-foreground">
        <input v-model="showSystemSchemas" type="checkbox" class="h-3.5 w-3.5 accent-primary" :disabled="isLoadingState || isSaving || !!errorMessageState" />
        <span>{{ t("visibleSchemas.showSystemSchemas") }}</span>
      </label>

      <div v-if="isLoadingState || errorMessageState || !filteredSchemaItems.length" class="h-72 min-h-24 overflow-y-auto rounded-md border bg-background/50 p-1">
        <div v-if="isLoadingState" class="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("common.loading") }}
        </div>
        <div v-else-if="errorMessageState" class="p-3 text-sm text-destructive">
          {{ t("visibleSchemas.loadFailed", { message: errorMessageState }) }}
        </div>
        <div v-else-if="!filteredSchemaNames.length" class="p-3 text-sm text-muted-foreground">
          {{ t("grid.noSearchResults") }}
        </div>
      </div>
      <RecycleScroller v-else v-slot="{ item }" class="h-72 min-h-24 rounded-md border bg-background/50 p-1" :items="filteredSchemaItems" :item-size="32" key-field="name" :buffer="160">
        <button
          type="button"
          class="flex h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left text-sm hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
          :data-visible-schema-row="item.name"
          :disabled="isSaving"
          @click="toggleSchema(item.name)"
        >
          <CheckSquare v-if="selectedNames.has(item.name)" class="h-4 w-4 shrink-0 text-primary" />
          <Square v-else class="h-4 w-4 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ item.name }}</span>
        </button>
      </RecycleScroller>

      <div v-if="showDatabaseScope" class="space-y-1">
        <label class="flex items-center gap-2 text-sm">
          <input v-model="applyToOtherDatabases" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :aria-describedby="databaseScopeHintId" :disabled="isLoadingState || isSaving || !!errorMessageState" />
          {{ t("visibleSchemas.applyToOtherDatabases") }}
        </label>
        <p :id="databaseScopeHintId" class="pl-5 text-xs text-muted-foreground">{{ t("visibleSchemas.applyToOtherDatabasesHint") }}</p>
        <p v-if="batchSaveError" role="alert" class="text-xs text-destructive">{{ t("visibleSchemas.batchSaveFailed", { message: batchSaveError }) }}</p>
      </div>

      <DialogFooter class="shrink-0">
        <Button type="button" variant="outline" :disabled="isSaving" @click="emit('update:open', false)">{{ t("dangerDialog.cancel") }}</Button>
        <Button type="button" :disabled="isLoadingState || isSaving || !!errorMessageState || !canSaveSelection" @click="saveSelection">
          <Loader2 v-if="isSaving" class="mr-1.5 h-4 w-4 animate-spin" />
          {{ t("visibleSchemas.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Asterisk, Loader2 } from "@lucide/vue";
import VisibleNameTransfer from "@/components/common/VisibleNameTransfer.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useConnectionStore } from "@/stores/connectionStore";
import {
  canSaveVisibleDatabaseSelection,
  connectionUsesVisibleSchemaFilter,
  databaseNameMatchesVisiblePatterns,
  filterDatabaseNamesForVisiblePicker,
  filterSchemaNamesForVisiblePicker,
  MATCH_ALL_VISIBLE_DATABASE_PATTERN,
  normalizeVisibleDatabaseSelection,
  parseVisibleDatabasePatternsInput,
} from "@/lib/database/visibleDatabases";
import { initialVisibleDatabaseDialogSelection, resolveVisibleDatabaseSaveAction, visibleDatabaseFilterShowsNothing, visibleDatabasePatternMatches, visibleDatabasePatternsWithoutMatchAll } from "./visibleDatabasesDialogState";
import * as api from "@/lib/backend/api";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  connectionName: string;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const connectionStore = useConnectionStore();

type FilterMode = "database" | "schema";

// Replaced wholesale, never mutated: shallow refs keep tens of thousands of
// names (ProxySQL) out of deep reactivity.
const objectNames = shallowRef<string[]>([]);
const selectedNames = shallowRef<Set<string>>(new Set());
const patternInput = ref("");
const showSystemDatabases = ref(false);
const excludeSelected = ref(false);
const isLoading = ref(false);
const errorMessage = ref("");

const connection = computed(() => connectionStore.getConfig(props.connectionId));
const filterMode = computed<FilterMode>(() => (connectionUsesVisibleSchemaFilter(connection.value) ? "schema" : "database"));
const databaseKey = computed(() => connection.value?.database || "");
const isSchemaFilterMode = computed(() => filterMode.value === "schema");
const titleKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.title" : "visibleDatabases.title"));
const descriptionKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.description" : "visibleDatabases.description"));
const emptySelectionKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.emptySelection" : "visibleDatabases.emptySelection"));
const loadFailedKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.loadFailed" : "visibleDatabases.loadFailed"));
const showSystemObjectsKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.showSystemSchemas" : "visibleDatabases.showSystemDatabases"));
const searchHintKey = computed(() => (isSchemaFilterMode.value ? "visibleSchemas.searchWildcardHint" : "visibleDatabases.searchWildcardHint"));
const defaultObjectNames = computed(() => {
  if (isSchemaFilterMode.value) return filterSchemaNamesForVisiblePicker(objectNames.value, connection.value);
  return filterDatabaseNamesForVisiblePicker(objectNames.value, connection.value);
});
const listedObjectNames = computed(() => (showSystemDatabases.value ? objectNames.value : defaultObjectNames.value));
const parsedPatterns = computed(() => parseVisibleDatabasePatternsInput(patternInput.value));
const patternMatchCount = computed(() => {
  if (parsedPatterns.value.length === 0) return 0;
  return objectNames.value.filter((name) => databaseNameMatchesVisiblePatterns(name, parsedPatterns.value)).length;
});
const userPatterns = computed(() => visibleDatabasePatternsWithoutMatchAll(parsedPatterns.value));
// Pattern matches are effective independently of manual selection.
const patternMatchedNames = computed(() => visibleDatabasePatternMatches(objectNames.value, userPatterns.value));
const showsNothing = computed(() => !excludeSelected.value && visibleDatabaseFilterShowsNothing(selectedNames.value, userPatterns.value, patternMatchedNames.value));
const canSaveSelection = computed(() => excludeSelected.value || canSaveVisibleDatabaseSelection([...selectedNames.value], userPatterns.value));
const hasSystemObjects = computed(() => defaultObjectNames.value.length < objectNames.value.length);
const showAllDisabled = computed(() => {
  if (isSchemaFilterMode.value) {
    return !connection.value?.visible_schemas?.[databaseKey.value] && !connection.value?.excluded_schemas?.[databaseKey.value];
  }
  return !Array.isArray(connection.value?.visible_databases) && parsedPatterns.value.length === 0;
});

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    loadDatabases().catch(() => {});
  },
  // Tree-level async hosts mount the dialog with `open` already true.
  { immediate: true },
);

watch(showSystemDatabases, (show) => {
  if (show) return;
  const visible = new Set(listedObjectNames.value);
  selectedNames.value = new Set([...selectedNames.value].filter((name) => visible.has(name)));
});

async function loadDatabases() {
  isLoading.value = true;
  errorMessage.value = "";
  try {
    const names = await loadObjectNames();
    connectionStore.recordPrimaryVisibleObjectNames(props.connectionId, names);
    objectNames.value = names;
    showSystemDatabases.value = false;
    const exclusions = isSchemaFilterMode.value ? connection.value?.excluded_schemas?.[databaseKey.value] : undefined;
    excludeSelected.value = !!exclusions?.length;
    const configured = isSchemaFilterMode.value ? (excludeSelected.value ? exclusions : connection.value?.visible_schemas?.[databaseKey.value]) : connection.value?.visible_databases;
    patternInput.value = isSchemaFilterMode.value ? "" : (connection.value?.visible_database_patterns?.join(", ") ?? "");
    const initialSelection = isSchemaFilterMode.value ? (Array.isArray(configured) ? normalizeVisibleDatabaseSelection(configured, names) : listedObjectNames.value) : initialVisibleDatabaseDialogSelection(names, connection.value);
    selectedNames.value = new Set(initialSelection);
    const defaultVisible = new Set(defaultObjectNames.value);
    showSystemDatabases.value = initialSelection.some((name) => !defaultVisible.has(name));
  } catch (e: any) {
    objectNames.value = [];
    selectedNames.value = new Set();
    showSystemDatabases.value = false;
    errorMessage.value = String(e?.message || e);
  } finally {
    isLoading.value = false;
  }
}

async function loadObjectNames(): Promise<string[]> {
  const config = connection.value;
  if (isSchemaFilterMode.value) {
    await connectionStore.ensureConnected(props.connectionId);
    return api.listSchemas(props.connectionId, config?.database || "");
  }
  await connectionStore.ensureConnected(props.connectionId);
  if (config?.db_type === "redis") {
    return (await api.redisListDatabases(props.connectionId)).map((database) => String(database.db));
  }
  if (config?.db_type === "mongodb") {
    return api.mongoListDatabases(props.connectionId);
  }
  return (await api.listDatabases(props.connectionId)).map((database) => database.name);
}

function toggleExclusionMode() {
  excludeSelected.value = !excludeSelected.value;
  selectedNames.value = new Set(listedObjectNames.value.filter((name) => !selectedNames.value.has(name)));
}

async function showAllDatabases() {
  if (isSchemaFilterMode.value) {
    await connectionStore.clearVisibleSchemas(props.connectionId, databaseKey.value);
  } else if (showSystemDatabases.value && hasSystemObjects.value) {
    // 未筛选时系统库默认隐藏；用全匹配通配符保留“显示全部（含系统库）”，
    // 同时不冻结当前库名，之后新建的库仍会自动出现。
    await connectionStore.setVisibleDatabaseFilter(props.connectionId, undefined, [MATCH_ALL_VISIBLE_DATABASE_PATTERN]);
  } else {
    await connectionStore.clearVisibleDatabases(props.connectionId);
  }
  emit("update:open", false);
}

async function saveSelection() {
  if (!canSaveSelection.value) return;
  if (isSchemaFilterMode.value) {
    const names = normalizeVisibleDatabaseSelection([...selectedNames.value], objectNames.value);
    if (!excludeSelected.value) {
      await connectionStore.setVisibleSchemas(props.connectionId, databaseKey.value, names);
    } else if (names.length) {
      await connectionStore.setVisibleSchemas(props.connectionId, databaseKey.value, names, true);
    } else {
      await connectionStore.clearVisibleSchemas(props.connectionId, databaseKey.value);
    }
    emit("update:open", false);
    return;
  }
  // 手动选择与默认可见库一致且没有通配符时等价于不筛选，不能存成当时的库名快照，
  // 否则之后新建的库永远不会出现在侧边栏（用户视角就是"库丢了"）。
  const action = resolveVisibleDatabaseSaveAction({
    selection: selectedNames.value,
    allNames: objectNames.value,
    defaultVisibleNames: defaultObjectNames.value,
    configured: connection.value?.visible_databases,
    configuredPatterns: connection.value?.visible_database_patterns,
    patterns: userPatterns.value,
  });
  if (action.type === "none") {
    emit("update:open", false);
    return;
  }
  if (action.type === "clear") {
    await connectionStore.clearVisibleDatabases(props.connectionId);
  } else {
    await connectionStore.setVisibleDatabaseFilter(props.connectionId, action.databaseNames, action.patterns);
  }
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="open" @update:open="(value: boolean) => emit('update:open', value)">
    <DialogContent class="overflow-y-auto sm:max-w-[720px]">
      <DialogHeader>
        <DialogTitle>{{ t(titleKey) }}</DialogTitle>
        <p v-if="!excludeSelected" class="text-sm text-muted-foreground">
          {{ t(descriptionKey, { connection: connectionName }) }}
        </p>
      </DialogHeader>

      <label v-if="isSchemaFilterMode" class="flex items-center gap-2 text-sm">
        <input type="checkbox" class="h-3.5 w-3.5 accent-primary" :checked="excludeSelected" :disabled="isLoading || !!errorMessage" @change="toggleExclusionMode" />
        {{ t("visibleSchemas.excludeSelected") }}
      </label>

      <!-- 通配符命中的库（含之后新建的）与手动选择取并集，待移动的勾选项不参与计算。 -->
      <div v-if="!isSchemaFilterMode" class="space-y-1">
        <div class="flex items-center gap-2 rounded-md border bg-background px-2" :title="t('visibleDatabases.patternsHint')">
          <Asterisk class="h-4 w-4 shrink-0 text-muted-foreground" />
          <Input v-model="patternInput" data-visible-database-patterns :placeholder="t('visibleDatabases.patternsPlaceholder')" class="h-8 border-0 px-0 shadow-none focus-visible:ring-0" :disabled="isLoading || !!errorMessage" />
        </div>
        <p class="px-1 text-xs text-muted-foreground">
          {{ t("visibleDatabases.patternsHint") }}<template v-if="parsedPatterns.length > 0"> · {{ t("visibleDatabases.patternsMatchCount", { count: patternMatchCount }) }}</template>
        </p>
      </div>

      <p v-if="!isLoading && !errorMessage && !canSaveSelection" class="text-xs text-destructive">
        {{ t(emptySelectionKey) }}
      </p>
      <p v-else-if="!isLoading && !errorMessage && showsNothing" class="text-xs text-amber-600" data-visible-database-no-match>
        {{ t("visibleDatabases.patternsNoMatch") }}
      </p>

      <label v-if="hasSystemObjects" class="flex h-8 items-center gap-2 rounded-md px-1 text-xs text-muted-foreground">
        <input v-model="showSystemDatabases" type="checkbox" class="h-3.5 w-3.5 accent-primary" :disabled="isLoading || !!errorMessage" />
        <span>{{ t(showSystemObjectsKey) }}</span>
      </label>

      <div v-if="isLoading || errorMessage" class="h-72 overflow-hidden rounded-md border bg-background/50 p-1">
        <div v-if="isLoading" class="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 class="h-4 w-4 animate-spin" />
          {{ t("common.loading") }}
        </div>
        <div v-else-if="errorMessage" class="h-full overflow-auto p-3 text-sm text-destructive">
          {{ t(loadFailedKey, { message: errorMessage }) }}
        </div>
      </div>
      <VisibleNameTransfer v-else v-model="selectedNames" :exclude-selected="excludeSelected" :names="listedObjectNames" :pattern-matches="isSchemaFilterMode ? undefined : patternMatchedNames" :search-hint="t(searchHintKey)" />

      <DialogFooter>
        <Button variant="ghost" class="sm:mr-auto" :disabled="isLoading || showAllDisabled" @click="showAllDatabases">{{ t("visibleDatabases.showAll") }}</Button>
        <Button variant="outline" @click="emit('update:open', false)">{{ t("dangerDialog.cancel") }}</Button>
        <Button :disabled="isLoading || !!errorMessage || !canSaveSelection" @click="saveSelection">
          {{ t("visibleDatabases.save") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

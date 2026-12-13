<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeftRight, ArrowRight, Copy, Layers, Link2, Plus, Trash2, Upload, X } from "@lucide/vue";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { SearchableSelect } from "@/components/ui/searchable-select";
import * as api from "@/lib/backend/api";
import {
  exportPortableVirtualForeignKeyBundle,
  formatVirtualForeignKeyEndpoint,
  isVirtualForeignKeyIdentifierCaseSensitive,
  parsePortableVirtualForeignKeyBundle,
  virtualForeignKeyIdentifierKey,
  virtualForeignKeyRuleIsSelfReference,
  virtualForeignKeysTouchingTable,
  type PortableVirtualForeignKeyRule,
  type VirtualForeignKeyEndpoint,
  type VirtualForeignKeyIdentifierCaseInfo,
  type VirtualForeignKeyIdentifierMatchOptions,
  type VirtualForeignKeyRule,
} from "@/lib/dataGrid/virtualForeignKeys";
import { countMatchingNamesForPattern, findFirstMatchingNameForPattern, isValidVirtualForeignKeyPattern, isVirtualForeignKeyPattern, matchVirtualForeignKeyPattern, resolveVirtualForeignKeyPatternTargets, suggestShardPatternFromTableName } from "@/lib/dataGrid/virtualForeignKeyPatterns";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  database?: string;
  schema?: string;
  catalog?: string;
  tableName: string;
  columns: string[];
  initialColumn?: string;
  databaseTreeHierarchy: boolean;
  databaseType?: DatabaseType;
  databaseInfo?: VirtualForeignKeyIdentifierCaseInfo;
  rules: VirtualForeignKeyRule[];
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
  save: [rule: Omit<VirtualForeignKeyRule, "id">];
  remove: [id: string];
  "import-rules": [rules: PortableVirtualForeignKeyRule[]];
  copy: [text: string];
}>();

const { t } = useI18n();

interface ColumnMappingRow {
  sourceColumn: string;
  targetColumn: string;
}

const columnPairs = ref<ColumnMappingRow[]>([{ sourceColumn: "", targetColumn: "" }]);
const sourceScope = ref("");
const sourceTable = ref("");
const targetScope = ref("");
const targetTable = ref("");
const bidirectional = ref(true);
const note = ref("");

const scopeOptions = ref<string[]>([]);
const sourceSiblingTables = ref<string[]>([]);
const tableOptions = ref<string[]>([]);
const columnOptions = ref<string[]>([]);
const scopesLoading = ref(false);
const tablesLoading = ref(false);
const columnsLoading = ref(false);
const metadataError = ref("");

const ruleFilter = ref<"table" | "connection">("table");
const importPanelOpen = ref(false);
const importJsonText = ref("");
const importError = ref("");

let scopeRequestId = 0;
let tableRequestId = 0;
let columnRequestId = 0;

const defaultScope = computed(() => {
  if (props.databaseTreeHierarchy) return props.database || props.schema || "";
  return props.schema || props.database || "";
});

const identifierMatchOptions = computed<VirtualForeignKeyIdentifierMatchOptions>(() => ({
  databaseType: props.databaseType,
  databaseInfo: props.databaseInfo,
}));

const caseSensitive = computed(() => isVirtualForeignKeyIdentifierCaseSensitive(identifierMatchOptions.value));

const sourceTablePatternInvalid = computed(() => {
  const value = sourceTable.value.trim();
  return value.length > 0 && !isValidVirtualForeignKeyPattern(value);
});

const sourceScopePatternInvalid = computed(() => {
  const value = sourceScope.value.trim();
  return value.length > 0 && !isValidVirtualForeignKeyPattern(value);
});

const targetTablePatternInvalid = computed(() => {
  const value = targetTable.value.trim();
  return value.length > 0 && !isValidVirtualForeignKeyPattern(value);
});

const targetScopePatternInvalid = computed(() => {
  const value = targetScope.value.trim();
  return value.length > 0 && !isValidVirtualForeignKeyPattern(value);
});

const hasInvalidPattern = computed(() => sourceTablePatternInvalid.value || sourceScopePatternInvalid.value || targetTablePatternInvalid.value || targetScopePatternInvalid.value);

const sourceTableShardSuggestion = computed(() => suggestShardPatternFromTableName(props.tableName, sourceSiblingTables.value, caseSensitive.value));

const sourceScopeShardSuggestion = computed(() => suggestShardPatternFromTableName(defaultScope.value, scopeOptions.value, caseSensitive.value));

const targetTableShardSuggestion = computed(() => {
  const value = targetTable.value.trim();
  if (!value || isVirtualForeignKeyPattern(value)) return null;
  return suggestShardPatternFromTableName(value, tableOptions.value, caseSensitive.value);
});

const targetScopeShardSuggestion = computed(() => {
  const value = targetScope.value.trim();
  if (!value || isVirtualForeignKeyPattern(value)) return null;
  return suggestShardPatternFromTableName(value, scopeOptions.value, caseSensitive.value);
});

const sourceScopeIsCustom = computed(() => {
  const current = sourceScope.value.trim();
  return current.length > 0 && current !== defaultScope.value.trim();
});

const hasAnyShardPattern = computed(() => isVirtualForeignKeyPattern(sourceTable.value) || isVirtualForeignKeyPattern(sourceScope.value) || isVirtualForeignKeyPattern(targetTable.value) || isVirtualForeignKeyPattern(targetScope.value));

const shardMatchCount = computed(() => {
  const value = sourceTable.value.trim();
  if (!isVirtualForeignKeyPattern(value) || !isValidVirtualForeignKeyPattern(value)) return 0;
  return countMatchingNamesForPattern(value, sourceSiblingTables.value, caseSensitive.value);
});

const SHARD_PATTERN_EXAMPLES = "${0..15}, $->{0..15}, ${a,b}";

const shardResolutionPreview = computed(() => {
  if (!hasAnyShardPattern.value || hasInvalidPattern.value) return "";
  const srcTable = sourceTable.value.trim();
  const tgtTable = targetTable.value.trim();
  if (!srcTable || !tgtTable) return "";
  const tableMatch = matchVirtualForeignKeyPattern(srcTable, props.tableName, caseSensitive.value);
  if (!tableMatch) return "";
  const resolvedTables = resolveVirtualForeignKeyPatternTargets(tgtTable, tableMatch.captures, { caseSensitive: caseSensitive.value });
  if (resolvedTables.length === 0) return "";

  const srcScopeRaw = sourceScope.value.trim() || defaultScope.value.trim();
  const tgtScopeRaw = targetScope.value.trim();
  let resolvedScope = tgtScopeRaw;
  if (tgtScopeRaw && isVirtualForeignKeyPattern(tgtScopeRaw)) {
    const scopeMatch = srcScopeRaw && defaultScope.value.trim() ? matchVirtualForeignKeyPattern(srcScopeRaw, defaultScope.value.trim(), caseSensitive.value) : null;
    const resolvedScopes = resolveVirtualForeignKeyPatternTargets(tgtScopeRaw, scopeMatch?.captures ?? [], { caseSensitive: caseSensitive.value });
    if (resolvedScopes.length === 0) return "";
    resolvedScope = resolvedScopes[0]!;
  }

  const fromLabel = defaultScope.value ? `${defaultScope.value}.${props.tableName}` : props.tableName;
  const targetFirst = resolvedScope ? `${resolvedScope}.${resolvedTables[0]!}` : resolvedTables[0]!;
  const suffix = resolvedTables.length > 1 ? ` (+${resolvedTables.length - 1})` : "";
  return `${fromLabel} → ${targetFirst}${suffix}`;
});

const normalizedColumnPairs = computed(() =>
  columnPairs.value.map((pair) => ({
    sourceColumn: pair.sourceColumn.trim(),
    targetColumn: pair.targetColumn.trim(),
  })),
);

const allPairsComplete = computed(() => normalizedColumnPairs.value.length > 0 && normalizedColumnPairs.value.every((pair) => !!pair.sourceColumn && !!pair.targetColumn));

const hasDuplicateColumns = computed(() => {
  const seenSource = new Set<string>();
  const seenTarget = new Set<string>();
  for (const pair of normalizedColumnPairs.value) {
    if (pair.sourceColumn) {
      const key = virtualForeignKeyIdentifierKey(pair.sourceColumn, identifierMatchOptions.value);
      if (seenSource.has(key)) return true;
      seenSource.add(key);
    }
    if (pair.targetColumn) {
      const key = virtualForeignKeyIdentifierKey(pair.targetColumn, identifierMatchOptions.value);
      if (seenTarget.has(key)) return true;
      seenTarget.add(key);
    }
  }
  return false;
});

const sourceEndpoint = computed<VirtualForeignKeyEndpoint | null>(() => {
  const table = sourceTable.value.trim();
  if (!table || !isValidVirtualForeignKeyPattern(table) || !allPairsComplete.value) return null;
  const cols = normalizedColumnPairs.value.map((pair) => pair.sourceColumn);
  const scope = sourceScope.value.trim();
  if (scope && !isValidVirtualForeignKeyPattern(scope)) return null;
  if (props.databaseTreeHierarchy) {
    return {
      ...(scope ? { database: scope } : props.database ? { database: props.database } : {}),
      table,
      columns: cols,
    };
  }
  return {
    ...(props.database ? { database: props.database } : {}),
    ...(scope ? { schema: scope } : props.schema ? { schema: props.schema } : {}),
    table,
    columns: cols,
  };
});

const targetEndpoint = computed<VirtualForeignKeyEndpoint | null>(() => {
  const table = targetTable.value.trim();
  if (!table || !isValidVirtualForeignKeyPattern(table) || !allPairsComplete.value) return null;
  const cols = normalizedColumnPairs.value.map((pair) => pair.targetColumn);
  const scope = targetScope.value.trim();
  if (scope && !isValidVirtualForeignKeyPattern(scope)) return null;
  if (props.databaseTreeHierarchy) {
    return {
      ...(scope ? { database: scope } : props.database ? { database: props.database } : {}),
      table,
      columns: cols,
    };
  }
  return {
    ...(props.database ? { database: props.database } : {}),
    ...(scope ? { schema: scope } : {}),
    table,
    columns: cols,
  };
});

const isSelfReference = computed(() => !!sourceEndpoint.value && !!targetEndpoint.value && virtualForeignKeyRuleIsSelfReference(sourceEndpoint.value, targetEndpoint.value, identifierMatchOptions.value));

const canSave = computed(() => !!props.connectionId && !!sourceEndpoint.value && !!targetEndpoint.value && !hasInvalidPattern.value && !hasDuplicateColumns.value && !isSelfReference.value);

const canAddColumnPair = computed(() => props.columns.length === 0 || columnPairs.value.length < props.columns.length);

const tableScopedRules = computed(() =>
  virtualForeignKeysTouchingTable(props.rules, {
    connectionId: props.connectionId,
    database: props.database,
    schema: props.schema,
    tableName: props.tableName,
    databaseTreeHierarchy: props.databaseTreeHierarchy,
    databaseType: props.databaseType,
    databaseInfo: props.databaseInfo,
  }),
);

const displayedRules = computed(() => (ruleFilter.value === "table" ? tableScopedRules.value : props.rules));

async function loadScopes() {
  const reqId = ++scopeRequestId;
  scopesLoading.value = true;
  metadataError.value = "";
  const fallback = defaultScope.value;
  try {
    let names: string[] = [];
    if (props.connectionId) {
      if (props.databaseTreeHierarchy) {
        const databases = await api.listDatabases(props.connectionId);
        names = databases.map((db) => db.name);
      } else {
        names = await api.listSchemas(props.connectionId, props.database || "");
      }
    }
    if (reqId !== scopeRequestId || !props.open) return;
    const unique = [...new Set([fallback, ...names].filter(Boolean))].sort((a, b) => a.localeCompare(b));
    scopeOptions.value = unique;
    if (!targetScope.value) targetScope.value = fallback || unique[0] || "";
  } catch (error: any) {
    if (reqId !== scopeRequestId) return;
    scopeOptions.value = fallback ? [fallback] : [];
    if (!targetScope.value) targetScope.value = fallback;
    metadataError.value = String(error?.message || error);
  } finally {
    if (reqId === scopeRequestId) scopesLoading.value = false;
  }
  if (reqId === scopeRequestId && props.open) {
    await loadTables();
  }
}

function resolveConcreteScopeForMetadata(rawScope: string): string {
  const trimmed = rawScope.trim();
  if (!trimmed) return defaultScope.value;
  if (!isVirtualForeignKeyPattern(trimmed)) return trimmed;
  return findFirstMatchingNameForPattern(trimmed, scopeOptions.value, caseSensitive.value) ?? defaultScope.value;
}

function resolveConcreteTableForMetadata(rawTable: string): string {
  const trimmed = rawTable.trim();
  if (!trimmed) return "";
  if (!isVirtualForeignKeyPattern(trimmed)) return trimmed;
  return findFirstMatchingNameForPattern(trimmed, tableOptions.value, caseSensitive.value) ?? "";
}

async function loadTables() {
  const reqId = ++tableRequestId;
  tableOptions.value = [];
  tablesLoading.value = true;
  metadataError.value = "";
  try {
    if (!props.connectionId) return;
    const concreteScope = resolveConcreteScopeForMetadata(targetScope.value);
    const targetDb = props.databaseTreeHierarchy ? concreteScope || props.database || "" : props.database || "";
    const targetSch = props.databaseTreeHierarchy ? "" : concreteScope || props.schema || "";
    const tables = await api.listTables(props.connectionId, targetDb, targetSch, undefined, undefined, undefined, undefined, props.catalog);
    if (reqId !== tableRequestId || !props.open) return;
    const names = [...new Set(tables.map((item) => item.name))].sort((a, b) => a.localeCompare(b));
    if (concreteScope === defaultScope.value && sourceSiblingTables.value.length === 0) {
      sourceSiblingTables.value = names;
    }
    const listWithSelected = [...names];
    if (targetTable.value && !listWithSelected.includes(targetTable.value)) listWithSelected.unshift(targetTable.value);
    tableOptions.value = listWithSelected;
  } catch (error: any) {
    if (reqId !== tableRequestId) return;
    metadataError.value = String(error?.message || error);
  } finally {
    if (reqId === tableRequestId) tablesLoading.value = false;
  }
}

async function loadTargetColumns() {
  const reqId = ++columnRequestId;
  columnOptions.value = [];
  if (!props.connectionId || !targetTable.value.trim()) return;
  const concreteTable = resolveConcreteTableForMetadata(targetTable.value);
  if (!concreteTable) return;
  columnsLoading.value = true;
  metadataError.value = "";
  try {
    const concreteScope = resolveConcreteScopeForMetadata(targetScope.value);
    const targetDb = props.databaseTreeHierarchy ? concreteScope || props.database || "" : props.database || "";
    const targetSch = props.databaseTreeHierarchy ? concreteScope || props.database || "" : concreteScope || props.schema || "";
    const columns = await api.getColumns(props.connectionId, targetDb, targetSch, concreteTable, props.catalog);
    if (reqId !== columnRequestId || !props.open) return;
    const names = columns.map((col) => col.name);
    for (const pair of columnPairs.value) {
      if (pair.targetColumn && !names.includes(pair.targetColumn)) names.unshift(pair.targetColumn);
    }
    columnOptions.value = names;
    if (columnPairs.value.length === 1 && !columnPairs.value[0]!.targetColumn) {
      const pk = columns.find((col) => col.is_primary_key)?.name;
      columnPairs.value[0]!.targetColumn = pk ?? names[0] ?? "";
    }
  } catch (error: any) {
    if (reqId !== columnRequestId) return;
    metadataError.value = String(error?.message || error);
  } finally {
    if (reqId === columnRequestId) columnsLoading.value = false;
  }
}

function applySourceTableShardSuggestion() {
  if (!sourceTableShardSuggestion.value) return;
  sourceTable.value = sourceTableShardSuggestion.value.pattern;
}

function applySourceScopeShardSuggestion() {
  if (!sourceScopeShardSuggestion.value) return;
  sourceScope.value = sourceScopeShardSuggestion.value.pattern;
}

function resetSourceScope() {
  sourceScope.value = defaultScope.value;
}

function applyTargetScopeShardSuggestion() {
  if (!targetScopeShardSuggestion.value) return;
  targetScope.value = targetScopeShardSuggestion.value.pattern;
  if (targetTable.value) void loadTargetColumns();
}

function applyTargetTableShardSuggestion() {
  if (!targetTableShardSuggestion.value) return;
  const pattern = targetTableShardSuggestion.value.pattern;
  targetTable.value = pattern;
  if (!tableOptions.value.includes(pattern)) {
    tableOptions.value = [pattern, ...tableOptions.value];
  }
  void loadTargetColumns();
}

function onSelectScope(value: unknown) {
  targetScope.value = String(value ?? "");
  targetTable.value = "";
  columnPairs.value = columnPairs.value.map((pair) => ({ ...pair, targetColumn: "" }));
  columnOptions.value = [];
  void loadTables();
}

function onSelectTargetTable(value: unknown) {
  targetTable.value = String(value ?? "");
  columnPairs.value = columnPairs.value.map((pair) => ({ ...pair, targetColumn: "" }));
  void loadTargetColumns();
}

function updatePairSourceColumn(index: number, value: unknown) {
  const pair = columnPairs.value[index];
  if (pair) pair.sourceColumn = String(value ?? "");
}

function updatePairTargetColumn(index: number, value: unknown) {
  const pair = columnPairs.value[index];
  if (pair) pair.targetColumn = String(value ?? "");
}

function addColumnPair() {
  const usedSource = new Set(columnPairs.value.map((pair) => virtualForeignKeyIdentifierKey(pair.sourceColumn, identifierMatchOptions.value)).filter(Boolean));
  const usedTarget = new Set(columnPairs.value.map((pair) => virtualForeignKeyIdentifierKey(pair.targetColumn, identifierMatchOptions.value)).filter(Boolean));
  const nextSource = props.columns.find((col) => !usedSource.has(virtualForeignKeyIdentifierKey(col, identifierMatchOptions.value))) ?? "";
  const nextSourceKey = virtualForeignKeyIdentifierKey(nextSource, identifierMatchOptions.value);
  const matchingTarget = nextSourceKey ? columnOptions.value.find((col) => virtualForeignKeyIdentifierKey(col, identifierMatchOptions.value) === nextSourceKey && !usedTarget.has(nextSourceKey)) : undefined;
  columnPairs.value.push({
    sourceColumn: nextSource,
    targetColumn: matchingTarget ?? "",
  });
}

function removeColumnPair(index: number) {
  if (columnPairs.value.length <= 1) return;
  columnPairs.value.splice(index, 1);
}

function submitRule() {
  if (!canSave.value || !sourceEndpoint.value || !targetEndpoint.value) return;
  emit("save", {
    connectionId: props.connectionId,
    source: sourceEndpoint.value,
    target: targetEndpoint.value,
    bidirectional: bidirectional.value,
    ...(note.value.trim() ? { note: note.value.trim() } : {}),
  });
  const keepSource = columnPairs.value[0]?.sourceColumn || props.initialColumn || props.columns[0] || "";
  targetTable.value = "";
  columnPairs.value = [{ sourceColumn: keepSource, targetColumn: "" }];
  columnOptions.value = [];
  note.value = "";
}

function copyExportJson() {
  emit("copy", exportPortableVirtualForeignKeyBundle(props.rules));
}

function applyImportJson() {
  importError.value = "";
  const parsed = parsePortableVirtualForeignKeyBundle(importJsonText.value, identifierMatchOptions.value);
  if (parsed.error) {
    importError.value = parsed.error;
    return;
  }
  if (parsed.rules.length === 0) {
    importError.value = t("grid.virtualForeignKeyImportEmpty");
    return;
  }
  emit("import-rules", parsed.rules);
  importJsonText.value = "";
  importPanelOpen.value = false;
}

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      scopeRequestId += 1;
      tableRequestId += 1;
      columnRequestId += 1;
      return;
    }
    columnPairs.value = [{ sourceColumn: props.initialColumn || props.columns[0] || "", targetColumn: "" }];
    sourceScope.value = defaultScope.value;
    sourceTable.value = props.tableName;
    sourceSiblingTables.value = [];
    targetScope.value = defaultScope.value;
    targetTable.value = "";
    bidirectional.value = true;
    note.value = "";
    importPanelOpen.value = false;
    importJsonText.value = "";
    importError.value = "";
    metadataError.value = "";
    ruleFilter.value = "table";
    void loadScopes();
  },
  { immediate: true },
);
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent data-virtual-fk-dialog class="sm:max-w-[580px] max-h-[85vh] flex flex-col">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <Link2 class="h-4 w-4 text-primary" />
          {{ t("grid.virtualForeignKeyDialogTitle") }}
        </DialogTitle>
        <DialogDescription>
          {{ t("grid.virtualForeignKeyDialogDescription") }}
        </DialogDescription>
      </DialogHeader>

      <div class="min-h-0 flex-1 space-y-4 overflow-y-auto py-1 pr-0.5">
        <!-- Create relation section -->
        <div class="space-y-3 rounded-md border bg-muted/20 p-3">
          <div class="grid grid-cols-3 gap-2">
            <div class="min-w-0 space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("grid.virtualForeignKeySourceTable") }}</Label>
              <Input v-model="sourceTable" data-virtual-fk-source-table class="h-8 font-mono text-xs" :placeholder="tableName" :title="sourceTable || tableName" />
            </div>
            <div class="min-w-0 space-y-1.5">
              <Label class="text-xs text-muted-foreground">
                {{ databaseTreeHierarchy ? t("grid.virtualForeignKeyTargetDatabase") : t("grid.formatterForeignKeySchema") }}
              </Label>
              <SearchableSelect
                data-virtual-fk-target-scope
                :model-value="targetScope"
                :options="scopeOptions"
                :allow-custom="true"
                :placeholder="scopesLoading ? t('common.loading') : t('grid.formatterForeignKeySchemaPlaceholder')"
                :search-placeholder="t('grid.formatterForeignKeySearchSchema')"
                :empty-text="t('grid.formatterForeignKeyNoSchemas')"
                :loading-text="t('common.loading')"
                :loading="scopesLoading"
                :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                @update:model-value="onSelectScope"
              />
            </div>
            <div class="min-w-0 space-y-1.5">
              <Label class="text-xs text-muted-foreground">{{ t("grid.formatterForeignKeyTable") }}</Label>
              <SearchableSelect
                data-virtual-fk-target-table
                :model-value="targetTable"
                :options="tableOptions"
                :allow-custom="true"
                :placeholder="tablesLoading ? t('common.loading') : t('grid.formatterForeignKeyTablePlaceholder')"
                :search-placeholder="t('grid.formatterForeignKeySearchTable')"
                :empty-text="t('grid.formatterForeignKeyNoTables')"
                :loading-text="t('common.loading')"
                :loading="tablesLoading"
                :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                @update:model-value="onSelectTargetTable"
              />
            </div>
          </div>

          <div v-if="sourceTableShardSuggestion || sourceScopeShardSuggestion || targetScopeShardSuggestion || targetTableShardSuggestion || sourceScopeIsCustom || hasAnyShardPattern" class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-1.5">
              <button
                v-if="sourceTableShardSuggestion && sourceTable.trim() !== sourceTableShardSuggestion.pattern"
                type="button"
                data-virtual-fk-apply-source-shard
                class="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/5 px-2 py-0.5 font-mono text-[11px] text-primary transition-colors hover:bg-primary/10"
                @click="applySourceTableShardSuggestion"
              >
                <Layers class="h-3 w-3 shrink-0" />
                {{ t("grid.virtualForeignKeyApplyShardPattern", { pattern: sourceTableShardSuggestion.pattern, count: sourceTableShardSuggestion.matchedCount }) }}
              </button>
              <button
                v-if="sourceScopeShardSuggestion && sourceScope.trim() !== sourceScopeShardSuggestion.pattern"
                type="button"
                data-virtual-fk-apply-source-scope-shard
                class="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/5 px-2 py-0.5 font-mono text-[11px] text-primary transition-colors hover:bg-primary/10"
                @click="applySourceScopeShardSuggestion"
              >
                <Layers class="h-3 w-3 shrink-0" />
                {{ t("grid.virtualForeignKeyApplySourceScopeShard", { pattern: sourceScopeShardSuggestion.pattern, count: sourceScopeShardSuggestion.matchedCount }) }}
              </button>
              <span v-if="sourceScopeIsCustom" data-virtual-fk-source-scope-badge class="inline-flex items-center gap-1 rounded border bg-background px-2 py-0.5 font-mono text-[11px] text-foreground">
                {{ t("grid.virtualForeignKeySourceScopeActive", { scope: sourceScope.trim() }) }}
                <button type="button" class="text-muted-foreground hover:text-foreground" :title="t('common.clear')" @click="resetSourceScope">
                  <X class="h-3 w-3" />
                </button>
              </span>
              <button
                v-if="targetScopeShardSuggestion"
                type="button"
                data-virtual-fk-apply-target-scope-shard
                class="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/5 px-2 py-0.5 font-mono text-[11px] text-primary transition-colors hover:bg-primary/10"
                @click="applyTargetScopeShardSuggestion"
              >
                <Layers class="h-3 w-3 shrink-0" />
                {{ t("grid.virtualForeignKeyApplyTargetScopeShard", { pattern: targetScopeShardSuggestion.pattern, count: targetScopeShardSuggestion.matchedCount }) }}
              </button>
              <button
                v-if="targetTableShardSuggestion"
                type="button"
                data-virtual-fk-apply-target-shard
                class="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/5 px-2 py-0.5 font-mono text-[11px] text-primary transition-colors hover:bg-primary/10"
                @click="applyTargetTableShardSuggestion"
              >
                <Layers class="h-3 w-3 shrink-0" />
                {{ t("grid.virtualForeignKeyApplyTargetShard", { pattern: targetTableShardSuggestion.pattern, count: targetTableShardSuggestion.matchedCount }) }}
              </button>
            </div>
            <div v-if="hasAnyShardPattern && !hasInvalidPattern" data-virtual-fk-shard-preview class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
              <span v-if="shardMatchCount > 0">{{ t("grid.virtualForeignKeyShardMatchedCount", { count: shardMatchCount }) }}</span>
              <span v-if="shardResolutionPreview" class="font-mono text-foreground">{{ t("grid.virtualForeignKeyShardPreview", { preview: shardResolutionPreview }) }}</span>
              <span>{{ t("grid.virtualForeignKeyShardHint", { examples: SHARD_PATTERN_EXAMPLES }) }}</span>
            </div>
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <Label class="text-xs text-muted-foreground">{{ t("grid.virtualForeignKeyColumnMappings") }}</Label>
              <Button data-virtual-fk-add-pair variant="ghost" size="sm" class="h-6 gap-1 px-2 text-[11px]" :disabled="!canAddColumnPair" @click="addColumnPair">
                <Plus class="h-3 w-3" />
                {{ t("grid.virtualForeignKeyAddColumnPair") }}
              </Button>
            </div>
            <div class="space-y-1.5">
              <div v-for="(pair, index) in columnPairs" :key="index" data-virtual-fk-pair-row class="flex items-center gap-2">
                <div class="min-w-0 flex-1">
                  <SearchableSelect
                    data-virtual-fk-source-column
                    :model-value="pair.sourceColumn"
                    :options="columns"
                    :placeholder="t('grid.virtualForeignKeySourceColumn')"
                    :search-placeholder="t('grid.searchColumn')"
                    :empty-text="t('grid.noColumnsFound')"
                    :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                    item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                    @update:model-value="(value: unknown) => updatePairSourceColumn(index, value)"
                  />
                </div>
                <ArrowRight class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <div class="min-w-0 flex-1">
                  <SearchableSelect
                    data-virtual-fk-target-column
                    :model-value="pair.targetColumn"
                    :options="columnOptions"
                    :placeholder="columnsLoading ? t('common.loading') : t('grid.formatterForeignKeyReferenceColumn')"
                    :search-placeholder="t('grid.searchColumn')"
                    :empty-text="t('grid.noColumnsFound')"
                    :loading-text="t('common.loading')"
                    :loading="columnsLoading"
                    :trigger-class="['border border-input h-8 pl-2.5 text-xs']"
                    item-class="h-auto min-h-8 px-2 py-1.5 text-xs"
                    @update:model-value="(value: unknown) => updatePairTargetColumn(index, value)"
                  />
                </div>
                <Button v-if="columnPairs.length > 1" data-virtual-fk-remove-pair variant="ghost" size="icon" class="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive" :title="t('grid.virtualForeignKeyRemoveColumnPair')" @click="removeColumnPair(index)">
                  <Trash2 class="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label class="flex cursor-pointer items-center gap-2 text-xs">
              <Switch v-model="bidirectional" size="sm" />
              <span>{{ t("grid.virtualForeignKeyBidirectional") }}</span>
            </label>
            <div class="flex min-w-[200px] flex-1 items-center gap-2">
              <Input v-model="note" maxlength="200" class="h-7 text-xs" :placeholder="t('grid.virtualForeignKeyNotePlaceholder')" />
              <Button data-virtual-fk-add size="sm" class="h-7 shrink-0 gap-1 px-2.5 text-xs" :disabled="!canSave" @click="submitRule">
                <Plus class="h-3.5 w-3.5" />
                {{ t("grid.virtualForeignKeyAdd") }}
              </Button>
            </div>
          </div>

          <div v-if="hasInvalidPattern" data-virtual-fk-pattern-error class="text-[11px] text-destructive">
            {{ t("grid.virtualForeignKeyPatternInvalid", { examples: SHARD_PATTERN_EXAMPLES }) }}
          </div>
          <div v-if="hasDuplicateColumns" class="text-[11px] text-destructive">
            {{ t("grid.virtualForeignKeyDuplicateColumnError") }}
          </div>
          <div v-if="isSelfReference" class="text-[11px] text-destructive">
            {{ t("grid.virtualForeignKeySelfReferenceError") }}
          </div>
          <div v-if="metadataError" class="rounded border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive">
            {{ metadataError }}
          </div>
        </div>

        <!-- Saved rules list -->
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1 rounded-md border bg-muted/30 p-0.5 text-xs">
              <button type="button" class="rounded px-2 py-0.5 transition-colors" :class="ruleFilter === 'table' ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'" @click="ruleFilter = 'table'">
                {{ t("grid.virtualForeignKeyCurrentTable", { count: tableScopedRules.length }) }}
              </button>
              <button type="button" class="rounded px-2 py-0.5 transition-colors" :class="ruleFilter === 'connection' ? 'bg-background font-medium text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'" @click="ruleFilter = 'connection'">
                {{ t("grid.virtualForeignKeyAllConnection", { count: rules.length }) }}
              </button>
            </div>
            <div class="flex items-center gap-1.5">
              <Button variant="outline" size="sm" class="h-7 gap-1 px-2 text-xs" :disabled="rules.length === 0" @click="copyExportJson">
                <Copy class="h-3 w-3" />
                {{ t("grid.virtualForeignKeyExportJson") }}
              </Button>
              <Button variant="outline" size="sm" class="h-7 gap-1 px-2 text-xs" @click="importPanelOpen = !importPanelOpen">
                <Upload class="h-3 w-3" />
                {{ t("grid.virtualForeignKeyImportJson") }}
              </Button>
            </div>
          </div>

          <div v-if="importPanelOpen" class="space-y-2 rounded-md border bg-muted/20 p-2.5">
            <textarea v-model="importJsonText" data-virtual-fk-import-input rows="5" spellcheck="false" class="w-full rounded border bg-background p-2 font-mono text-xs outline-none focus:border-primary" :placeholder="t('grid.virtualForeignKeyImportPlaceholder')" />
            <div v-if="importError" class="text-[11px] text-destructive">{{ importError }}</div>
            <div class="flex justify-end gap-2">
              <Button variant="ghost" size="sm" class="h-7 text-xs" @click="importPanelOpen = false">
                {{ t("dangerDialog.cancel") }}
              </Button>
              <Button data-virtual-fk-import-submit size="sm" class="h-7 text-xs" :disabled="!importJsonText.trim()" @click="applyImportJson">
                {{ t("grid.virtualForeignKeyImportApply") }}
              </Button>
            </div>
          </div>

          <div v-if="displayedRules.length === 0" class="rounded-md border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
            {{ t("grid.virtualForeignKeyEmpty") }}
          </div>
          <div v-else class="max-h-56 space-y-1.5 overflow-y-auto">
            <div v-for="rule in displayedRules" :key="rule.id" data-virtual-fk-rule-row class="flex items-center justify-between gap-2 rounded-md border bg-background px-2.5 py-2 text-xs">
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center gap-1.5 font-mono">
                  <span class="truncate" :title="formatVirtualForeignKeyEndpoint(rule.source)">{{ formatVirtualForeignKeyEndpoint(rule.source) }}</span>
                  <ArrowLeftRight v-if="rule.bidirectional" class="h-3 w-3 shrink-0 text-primary" />
                  <ArrowRight v-else class="h-3 w-3 shrink-0 text-muted-foreground" />
                  <span class="truncate" :title="formatVirtualForeignKeyEndpoint(rule.target)">{{ formatVirtualForeignKeyEndpoint(rule.target) }}</span>
                </div>
                <div v-if="rule.note" class="truncate text-[11px] text-muted-foreground">{{ rule.note }}</div>
              </div>
              <Button variant="ghost" size="icon" class="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive" :title="t('grid.virtualForeignKeyRemove')" @click="emit('remove', rule.id)">
                <Trash2 class="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" @click="emit('update:open', false)">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

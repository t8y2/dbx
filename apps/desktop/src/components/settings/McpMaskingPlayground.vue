<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Database, FlaskConical, Loader2, Pencil, Play, Plus, RefreshCw, RotateCcw, ShieldCheck, ShieldOff, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import * as api from "@/lib/backend/api";
import type { ConnectionConfig } from "@/types/database";
import {
  MCP_BUILTIN_PRESETS,
  builtinPresetSampleValue,
  describeCustomRuleTarget,
  doesRuleCoverTarget,
  evaluateTabularPreview,
  isRuleSkippedOnTarget,
  isTargetExempt,
  normalizeDataMaskingChannelProfile,
  normalizeMaskingScopeTargets,
  sampleValueForCustomRule,
  scopeTargetMatches,
  wildcardMatchCaseInsensitive,
  type DataMaskingChannel,
  type DataMaskingChannelProfile,
  type MaskingSampleStrings,
  type MaskingVisibleConnectionItem,
  type McpBuiltinMaskingRule,
  type McpBuiltinRuleId,
  type McpCustomMaskingRule,
  type McpMaskingScopeTarget,
  type McpMaskingSqlPreviewSnapshot,
} from "@/lib/mcp/mcpMasking";

const DB_BATCH_SIZE = 100;

const props = withDefaults(
  defineProps<{
    masking: DataMaskingChannelProfile;
    editingChannel?: "unified" | DataMaskingChannel;
    visibleConnections: readonly MaskingVisibleConnectionItem[];
    savedVisibleConnections?: readonly MaskingVisibleConnectionItem[];
    disabled?: boolean;
    syncHighlight?: boolean;
    hasUnsaved?: boolean;
    loadDatabases?: (connection: ConnectionConfig) => Promise<string[]>;
    databaseCache?: Map<string, string[]>;
    stableHashes?: Readonly<Record<string, string>>;
  }>(),
  {
    editingChannel: "unified",
    savedVisibleConnections: undefined,
    disabled: false,
    syncHighlight: false,
    hasUnsaved: undefined,
    loadDatabases: undefined,
    databaseCache: undefined,
    stableHashes: undefined,
  },
);

const emit = defineEmits<{
  "update:masking": [policy: DataMaskingChannelProfile];
  "update:syncHighlight": [enabled: boolean];
  "update:target": [target: { connectionId: string; database: string }];
  "locate-rule": [ruleKey: string];
  "open-rule-dialog": [prefill: Partial<McpCustomMaskingRule>, editRule?: McpCustomMaskingRule];
}>();

const { t } = useI18n();

const expanded = ref(true);
const targetConnectionId = ref("");
const targetDatabase = ref("");

// Target database searchable & 100-batch dropdown state
const dbPickerOpen = ref(false);
const dbPickerSearch = ref("");
const dbPickerLimit = ref(DB_BATCH_SIZE);
const dbPickerScrollRef = ref<HTMLDivElement | null>(null);
const dbPickerLoading = ref(false);
const dbPickerError = ref("");
const localDbCache = reactive(new Map<string, string[]>());
const dbCache = computed(() => props.databaseCache ?? localDbCache);
const dbCacheVersion = ref(0);
let dbLoadRevision = 0;
let tableLoadRevision = 0;

onBeforeUnmount(() => {
  ++dbLoadRevision;
  ++tableLoadRevision;
});

// Playground revert snapshot (captured on first Playground-initiated rule tweak for the current editing channel)
const playgroundSnapshotBaseline = ref<DataMaskingChannelProfile | null>(null);

watch(
  () => props.editingChannel,
  () => {
    playgroundSnapshotBaseline.value = null;
  },
);

watch(
  () => props.hasUnsaved,
  (dirty) => {
    if (dirty === false) {
      playgroundSnapshotBaseline.value = null;
    }
  },
);

const editingChannelBadgeLabel = computed(() => {
  if (props.editingChannel === "mcp") return t("settings.mcpMasking.channelMcpLabel");
  if (props.editingChannel === "ai_chat") return t("settings.mcpMasking.channelAiLabel");
  return t("settings.mcpMasking.modeUnified");
});

// Pull-in rule menu & global-rule action menu
const pullMenuOpen = ref(false);
const globalCapsuleMenuKey = ref<string | null>(null);

// Data source mode: "sample" | "sql"
const sourceMode = ref<"sample" | "sql">("sample");
const outputView = ref<"compare" | "ai_only" | "mcp_json">("compare");

// Sample mode custom editable values & extra test fields
const sampleOverrides = ref<Record<string, string>>({});
const extraSampleFields = ref<Array<{ id: string; table: string; column: string; value: string }>>([]);
const newExtraColumn = ref("");
const newExtraValue = ref("");

// Live SQL read-only dry-run state
const sqlInput = ref("SELECT * FROM users LIMIT 5");
const sqlRunning = ref(false);
const sqlError = ref("");
const sqlSnapshot = ref<McpMaskingSqlPreviewSnapshot | null>(null);
const lastExecutedSignature = ref("");
const activePreviewRowIndex = ref(0);

// On-demand table selector for SQL mode
const tableMenuOpen = ref(false);
const tableLoading = ref(false);
const loadedTables = ref<string[]>([]);
const tableLoadedForKey = ref("");

const activeConnItem = computed(() => props.visibleConnections.find((item) => item.connection.id === targetConnectionId.value) ?? null);

watch(
  () => props.visibleConnections,
  (items) => {
    if (!items.length) {
      targetConnectionId.value = "";
      targetDatabase.value = "";
      return;
    }
    if (!items.some((item) => item.connection.id === targetConnectionId.value)) {
      const first = items[0];
      targetConnectionId.value = first.connection.id;
      targetDatabase.value = first.databaseScope === "selected" && first.allowedDatabases.length > 0 ? first.allowedDatabases[0] : first.connection.database?.trim() || "default";
    }
  },
  { immediate: true },
);

watch(targetConnectionId, (connId) => {
  const item = props.visibleConnections.find((c) => c.connection.id === connId);
  if (item) {
    if (item.databaseScope === "selected" && item.allowedDatabases.length > 0) {
      if (!item.allowedDatabases.includes(targetDatabase.value)) {
        targetDatabase.value = item.allowedDatabases[0];
      }
    } else if (!targetDatabase.value) {
      targetDatabase.value = item.connection.database?.trim() || "default";
    }
  }
  dbPickerOpen.value = false;
  tableMenuOpen.value = false;
});

watch(
  [targetConnectionId, targetDatabase],
  ([connectionId, database]) => {
    tableMenuOpen.value = false;
    loadedTables.value = [];
    tableLoadedForKey.value = "";
    tableLoading.value = false;
    ++tableLoadRevision;
    emit("update:target", { connectionId, database });
  },
  { immediate: true },
);

watch(dbPickerSearch, () => {
  dbPickerLimit.value = DB_BATCH_SIZE;
  if (dbPickerScrollRef.value) dbPickerScrollRef.value.scrollTop = 0;
});

const candidateDatabases = computed<string[]>(() => {
  void dbCacheVersion.value;
  const item = activeConnItem.value;
  if (!item) return [];
  const cached = dbCache.value.get(item.connection.id);
  if (cached) return cached;
  if (item.allowedDatabases.length > 0) return [...item.allowedDatabases].sort((a, b) => a.localeCompare(b));
  return [];
});

const filteredTargetDatabases = computed<string[]>(() => {
  const q = dbPickerSearch.value.trim().toLocaleLowerCase();
  if (!q) return candidateDatabases.value;
  return candidateDatabases.value.filter((db) => db.toLocaleLowerCase().includes(q));
});

const visibleTargetDatabases = computed(() => filteredTargetDatabases.value.slice(0, dbPickerLimit.value));

async function loadTargetDatabases(force = false) {
  const item = activeConnItem.value;
  if (!item || !props.loadDatabases) return;
  if (!force && dbCache.value.has(item.connection.id)) return;
  const connId = item.connection.id;
  const revision = ++dbLoadRevision;
  dbPickerLoading.value = true;
  dbPickerError.value = "";
  try {
    const list = await props.loadDatabases(item.connection);
    if (revision !== dbLoadRevision) return;
    dbCache.value.set(
      connId,
      [...new Set(list.map((s) => s.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    );
    ++dbCacheVersion.value;
  } catch (error) {
    if (revision === dbLoadRevision) {
      dbPickerError.value = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (revision === dbLoadRevision) {
      dbPickerLoading.value = false;
    }
  }
}

function toggleDbPicker() {
  dbPickerOpen.value = !dbPickerOpen.value;
  if (dbPickerOpen.value) {
    tableMenuOpen.value = false;
    pullMenuOpen.value = false;
    globalCapsuleMenuKey.value = null;
    dbPickerSearch.value = "";
    dbPickerLimit.value = DB_BATCH_SIZE;
    void loadTargetDatabases(false);
  }
}

async function showMoreTargetDatabases() {
  const el = dbPickerScrollRef.value;
  const prevTop = el?.scrollTop ?? 0;
  dbPickerLimit.value += DB_BATCH_SIZE;
  await nextTick();
  if (dbPickerScrollRef.value) {
    dbPickerScrollRef.value.scrollTop = prevTop;
  }
}

function selectTargetDatabase(db: string) {
  targetDatabase.value = db.trim();
  dbPickerOpen.value = false;
}

// ---------------------------------------------------------------------------
// Rule Console Helpers (0ms draft sync + 1-click revert)
// ---------------------------------------------------------------------------

function builtinRuleLabel(id: McpBuiltinRuleId): string {
  return t(`settings.mcpMasking.builtin.${id}.title`);
}

function ruleNameLookup(kind: "builtin" | "custom", id: string): string {
  if (kind === "builtin") return builtinRuleLabel(id as McpBuiltinRuleId);
  const found = props.masking.customRules.find((r) => r.id === id);
  return found ? describeCustomRuleTarget(found).compactLabel : id;
}

function mutateMaskingFromPlayground(mutator: (current: DataMaskingChannelProfile) => DataMaskingChannelProfile) {
  if (props.disabled) return;
  if (!playgroundSnapshotBaseline.value) {
    playgroundSnapshotBaseline.value = normalizeDataMaskingChannelProfile(JSON.parse(JSON.stringify(props.masking)));
  }
  const next = normalizeDataMaskingChannelProfile(mutator(props.masking));
  emit("update:masking", next);
}

function revertPlaygroundChanges() {
  if (!playgroundSnapshotBaseline.value || props.disabled) return;
  const snapshot = playgroundSnapshotBaseline.value;
  playgroundSnapshotBaseline.value = null;
  emit("update:masking", normalizeDataMaskingChannelProfile(snapshot));
}

const targetExempt = computed(() => isTargetExempt(props.masking, targetConnectionId.value, targetDatabase.value));

interface ConsoleCapsule {
  key: string;
  kind: "custom" | "builtin";
  id: string;
  label: string;
  tooltipText: string;
  isGlobalScope: boolean;
  active: boolean;
  skippedHere: boolean;
  whitelisted: boolean;
  customRule?: McpCustomMaskingRule;
}

const consoleCapsules = computed<ConsoleCapsule[]>(() => {
  const connId = targetConnectionId.value;
  const db = targetDatabase.value;
  const items: ConsoleCapsule[] = [];

  for (const rule of props.masking.customRules) {
    const skippedHere = isRuleSkippedOnTarget(rule, connId, db);
    const covers = doesRuleCoverTarget(rule, connId, db);
    const explicitlyBoundHere = rule.scopeMode === "selected" && rule.scopes.some((s) => scopeTargetMatches(s, connId, db));
    if ((rule.enabled && covers) || skippedHere || (!rule.enabled && explicitlyBoundHere)) {
      const desc = describeCustomRuleTarget(rule);
      items.push({
        key: `custom:${rule.id}`,
        kind: "custom",
        id: rule.id,
        label: desc.compactLabel,
        tooltipText: rule.name ? `${rule.name} · ${desc.compactTarget}` : desc.compactTarget,
        isGlobalScope: rule.scopeMode === "all",
        active: rule.enabled && covers,
        skippedHere,
        whitelisted: rule.action.type === "allow",
        customRule: rule,
      });
    }
  }

  for (const rule of props.masking.builtinRules) {
    const skippedHere = isRuleSkippedOnTarget(rule, connId, db);
    const covers = doesRuleCoverTarget(rule, connId, db);
    const explicitlyBoundHere = rule.scopeMode === "selected" && rule.scopes.some((s) => scopeTargetMatches(s, connId, db));
    if ((rule.enabled && covers) || skippedHere || (!rule.enabled && explicitlyBoundHere)) {
      const title = builtinRuleLabel(rule.id);
      items.push({
        key: `builtin:${rule.id}`,
        kind: "builtin",
        id: rule.id,
        label: title,
        tooltipText: title,
        isGlobalScope: rule.scopeMode === "all",
        active: rule.enabled && covers,
        skippedHere,
        whitelisted: false,
      });
    }
  }

  return items;
});

const pullableRules = computed(() => {
  const activeKeys = new Set(consoleCapsules.value.filter((c) => c.active).map((c) => c.key));
  const list: Array<{ key: string; kind: "custom" | "builtin"; id: string; label: string }> = [];
  for (const rule of props.masking.customRules) {
    const key = `custom:${rule.id}`;
    if (!activeKeys.has(key)) {
      list.push({
        key,
        kind: "custom",
        id: rule.id,
        label: `${t("settings.mcpMasking.customBadge")}: ${describeCustomRuleTarget(rule).compactLabel}`,
      });
    }
  }
  for (const rule of props.masking.builtinRules) {
    const key = `builtin:${rule.id}`;
    if (!activeKeys.has(key)) {
      list.push({
        key,
        kind: "builtin",
        id: rule.id,
        label: `${t("settings.mcpMasking.builtinBadge")}: ${builtinRuleLabel(rule.id)}`,
      });
    }
  }
  return list;
});

function addCurrentTargetToScopes(scopes: readonly McpMaskingScopeTarget[]): McpMaskingScopeTarget[] {
  const connId = targetConnectionId.value;
  const db = targetDatabase.value.trim();
  if (!connId) return [...scopes];
  const next: McpMaskingScopeTarget = db ? { connectionId: connId, databaseMode: "selected", databases: [db] } : { connectionId: connId, databaseMode: "all", databases: [] };
  return normalizeMaskingScopeTargets([...scopes, next]);
}

function removeCurrentTargetFromScopes(scopes: readonly McpMaskingScopeTarget[] | undefined): McpMaskingScopeTarget[] {
  const connId = targetConnectionId.value;
  const db = targetDatabase.value.trim();
  if (!scopes?.length || !connId) return [];
  const out: McpMaskingScopeTarget[] = [];
  for (const s of scopes) {
    if (s.connectionId !== connId) {
      out.push(s);
      continue;
    }
    if (s.databaseMode === "all") {
      continue;
    }
    const remaining = s.databases.filter((d) => !wildcardMatchCaseInsensitive(d, db) && d.trim().toLowerCase() !== db.toLowerCase());
    if (remaining.length > 0) {
      out.push({ ...s, databases: remaining });
    }
  }
  return normalizeMaskingScopeTargets(out);
}

function onCapsuleToggleClick(capsule: ConsoleCapsule) {
  if (props.disabled) return;
  if (capsule.skippedHere) {
    // Resume on current target
    mutateMaskingFromPlayground((curr) => ({
      ...curr,
      builtinRules: capsule.kind === "builtin" ? curr.builtinRules.map((r) => (r.id === capsule.id ? { ...r, enabled: true, skipScopes: removeCurrentTargetFromScopes(r.skipScopes) } : r)) : curr.builtinRules,
      customRules: capsule.kind === "custom" ? curr.customRules.map((r) => (r.id === capsule.id ? { ...r, enabled: true, skipScopes: removeCurrentTargetFromScopes(r.skipScopes) } : r)) : curr.customRules,
    }));
    globalCapsuleMenuKey.value = null;
    return;
  }

  if (capsule.active && capsule.isGlobalScope && targetConnectionId.value) {
    // Let user pick "Skip on current DB only" vs "Disable globally"
    globalCapsuleMenuKey.value = globalCapsuleMenuKey.value === capsule.key ? null : capsule.key;
    return;
  }

  // Targeted rule: toggle enabled directly!
  mutateMaskingFromPlayground((curr) => ({
    ...curr,
    builtinRules: capsule.kind === "builtin" ? curr.builtinRules.map((r) => (r.id === capsule.id ? { ...r, enabled: !capsule.active } : r)) : curr.builtinRules,
    customRules: capsule.kind === "custom" ? curr.customRules.map((r) => (r.id === capsule.id ? { ...r, enabled: !capsule.active } : r)) : curr.customRules,
  }));
}

function skipGlobalRuleOnCurrentDb(capsule: ConsoleCapsule) {
  globalCapsuleMenuKey.value = null;
  mutateMaskingFromPlayground((curr) => ({
    ...curr,
    builtinRules: capsule.kind === "builtin" ? curr.builtinRules.map((r) => (r.id === capsule.id ? { ...r, skipScopes: addCurrentTargetToScopes(r.skipScopes ?? []) } : r)) : curr.builtinRules,
    customRules: capsule.kind === "custom" ? curr.customRules.map((r) => (r.id === capsule.id ? { ...r, skipScopes: addCurrentTargetToScopes(r.skipScopes ?? []) } : r)) : curr.customRules,
  }));
}

function disableRuleGlobally(capsule: ConsoleCapsule) {
  globalCapsuleMenuKey.value = null;
  mutateMaskingFromPlayground((curr) => ({
    ...curr,
    builtinRules: capsule.kind === "builtin" ? curr.builtinRules.map((r) => (r.id === capsule.id ? { ...r, enabled: false } : r)) : curr.builtinRules,
    customRules: capsule.kind === "custom" ? curr.customRules.map((r) => (r.id === capsule.id ? { ...r, enabled: false } : r)) : curr.customRules,
  }));
}

function pullRuleIntoCurrentDb(item: { kind: "custom" | "builtin"; id: string }) {
  pullMenuOpen.value = false;
  mutateMaskingFromPlayground((curr) => {
    const patchRule = <T extends McpBuiltinMaskingRule | McpCustomMaskingRule>(r: T): T => {
      const cleanedSkips = removeCurrentTargetFromScopes(r.skipScopes);
      if (r.scopeMode === "all") {
        return { ...r, enabled: true, skipScopes: cleanedSkips };
      }
      return {
        ...r,
        enabled: true,
        scopes: addCurrentTargetToScopes(r.scopes),
        skipScopes: cleanedSkips,
      };
    };
    return {
      ...curr,
      enabled: true,
      builtinRules: item.kind === "builtin" ? curr.builtinRules.map((r) => (r.id === item.id ? patchRule(r) : r)) : curr.builtinRules,
      customRules: item.kind === "custom" ? curr.customRules.map((r) => (r.id === item.id ? patchRule(r) : r)) : curr.customRules,
    };
  });
}

function removeCurrentTargetExemption() {
  mutateMaskingFromPlayground((curr) => ({
    ...curr,
    exemptScopes: removeCurrentTargetFromScopes(curr.exemptScopes),
  }));
}

function createNewRuleForCurrentTarget(prefill?: { table?: string | null; column?: string }) {
  const scopes: McpMaskingScopeTarget[] = targetConnectionId.value ? [targetDatabase.value.trim() ? { connectionId: targetConnectionId.value, databaseMode: "selected", databases: [targetDatabase.value.trim()] } : { connectionId: targetConnectionId.value, databaseMode: "all", databases: [] }] : [];
  emit("open-rule-dialog", {
    scopeMode: scopes.length ? "selected" : "all",
    scopes,
    tablePattern: prefill?.table || undefined,
    matchMode: "column_wildcard",
    pattern: prefill?.column || "",
    action: { type: "partial_mask", prefixKeep: 3, suffixKeep: 4, maskChar: "*" },
  });
}

function exemptColumnInOneClick(sourceTable: string | null, columnName: string) {
  const scopes: McpMaskingScopeTarget[] = targetConnectionId.value ? [targetDatabase.value.trim() ? { connectionId: targetConnectionId.value, databaseMode: "selected", databases: [targetDatabase.value.trim()] } : { connectionId: targetConnectionId.value, databaseMode: "all", databases: [] }] : [];
  const newRule: McpCustomMaskingRule = {
    id: `allow-${Date.now().toString(36)}`,
    name: `${t("settings.mcpMasking.actionAllow")}: ${sourceTable ? `${sourceTable}.${columnName}` : columnName}`,
    enabled: true,
    scopeMode: scopes.length ? "selected" : "all",
    scopes,
    ...(sourceTable ? { tablePattern: sourceTable } : {}),
    matchMode: "column_wildcard",
    pattern: columnName,
    action: { type: "allow" },
  };
  mutateMaskingFromPlayground((curr) => ({
    ...curr,
    customRules: [newRule, ...curr.customRules],
  }));
}

// ---------------------------------------------------------------------------
// Sample Mode Snapshot Generation (1:1 dynamically generated from active rules)
// ---------------------------------------------------------------------------

const localizedSamples = computed<MaskingSampleStrings>(() => ({
  fullName: t("settings.mcpMasking.sampleFullName"),
  address: t("settings.mcpMasking.sampleAddress"),
  memo: t("settings.mcpMasking.sampleMemo"),
  memoShort: t("settings.mcpMasking.sampleMemoShort"),
  generic: t("settings.mcpMasking.sampleGenericSensitive"),
}));

const syntheticSampleSnapshot = computed<McpMaskingSqlPreviewSnapshot>(() => {
  const cols: string[] = [];
  const types: string[] = [];
  const row: unknown[] = [];
  const lineages: McpMaskingSqlPreviewSnapshot["columnLineages"] = [];
  const usedKeys = new Set<string>();
  const samplesObj = localizedSamples.value;

  const pushSample = (key: string, table: string | null, column: string, defaultVal: string) => {
    if (usedKeys.has(key)) return;
    usedKeys.add(key);
    cols.push(column);
    types.push("varchar");
    row.push(sampleOverrides.value[key] ?? defaultVal);
    lineages.push({
      resultName: column,
      sourceTable: table,
      sourceColumn: column,
      isDirect: true,
      isPureCount: false,
      isConstant: false,
    });
  };

  for (const cap of consoleCapsules.value) {
    if (!cap.active) continue;
    if (cap.kind === "custom" && cap.customRule) {
      const sample = sampleValueForCustomRule(cap.customRule, samplesObj);
      pushSample(cap.key, sample.table, sample.column, sample.value);
    } else if (cap.kind === "builtin") {
      const preset = MCP_BUILTIN_PRESETS.find((p) => p.id === cap.id);
      if (preset) {
        pushSample(cap.key, null, preset.sampleColumn, builtinPresetSampleValue(preset.id, samplesObj));
      }
    }
  }

  for (const extra of extraSampleFields.value) {
    pushSample(`extra:${extra.id}`, extra.table || null, extra.column, extra.value);
  }

  return {
    columns: cols,
    columnTypes: types,
    rows: cols.length > 0 ? [row] : [],
    columnLineages: lineages,
    executionTimeMs: 0,
  };
});

function updateSampleCellValue(colIdx: number, nextValue: string) {
  const snapshot = syntheticSampleSnapshot.value;
  const col = snapshot.columns[colIdx];
  const lin = snapshot.columnLineages[colIdx];
  // Match key from consoleCapsules or extra fields
  const extraIdx = colIdx - (snapshot.columns.length - extraSampleFields.value.length);
  if (extraIdx >= 0 && extraSampleFields.value[extraIdx]) {
    extraSampleFields.value[extraIdx].value = nextValue;
    return;
  }
  const key = consoleCapsules.value.filter((c) => c.active)[colIdx]?.key ?? `${lin?.sourceTable ?? ""}.${col}`;
  sampleOverrides.value = { ...sampleOverrides.value, [key]: nextValue };
}

function addExtraSampleField() {
  const rawCol = newExtraColumn.value.trim();
  if (!rawCol) return;
  const [maybeTable, maybeCol] = rawCol.includes(".") ? rawCol.split(".", 2) : ["", rawCol];
  extraSampleFields.value.push({
    id: `${Date.now().toString(36)}`,
    table: maybeTable.trim(),
    column: maybeCol.trim(),
    value: newExtraValue.value.trim() || "13800138000",
  });
  newExtraColumn.value = "";
  newExtraValue.value = "";
}

function removeExtraSampleField(colIdx: number) {
  const offset = syntheticSampleSnapshot.value.columns.length - extraSampleFields.value.length;
  const idx = colIdx - offset;
  if (idx >= 0 && idx < extraSampleFields.value.length) {
    extraSampleFields.value.splice(idx, 1);
  }
}

// ---------------------------------------------------------------------------
// Real SQL Read-Only Dry-Run Execution
// ---------------------------------------------------------------------------

const currentSqlSignature = computed(() => `${targetConnectionId.value}::${targetDatabase.value}::${sqlInput.value.trim()}`);
const sqlNeedsRerun = computed(() => sourceMode.value === "sql" && (!sqlSnapshot.value || lastExecutedSignature.value !== currentSqlSignature.value));

async function runSqlDryRun() {
  if (!targetConnectionId.value || !sqlInput.value.trim() || sqlRunning.value) return;
  sqlRunning.value = true;
  sqlError.value = "";
  try {
    const snapshot = await api.previewDataMaskingSql({
      connectionId: targetConnectionId.value,
      database: targetDatabase.value.trim(),
      sql: sqlInput.value.trim(),
    });
    sqlSnapshot.value = snapshot;
    lastExecutedSignature.value = currentSqlSignature.value;
    activePreviewRowIndex.value = 0;
  } catch (error) {
    sqlError.value = error instanceof Error ? error.message : String(error);
  } finally {
    sqlRunning.value = false;
  }
}

async function openTableQuickFill() {
  tableMenuOpen.value = !tableMenuOpen.value;
  if (!tableMenuOpen.value || !targetConnectionId.value) return;
  dbPickerOpen.value = false;
  pullMenuOpen.value = false;
  globalCapsuleMenuKey.value = null;
  const connId = targetConnectionId.value;
  const dbName = targetDatabase.value.trim();
  const key = `${connId}::${dbName}`;
  if (tableLoadedForKey.value === key && loadedTables.value.length > 0) return;
  const revision = ++tableLoadRevision;
  tableLoading.value = true;
  try {
    const tables = await api.listTables(connId, dbName, "", undefined, 100, 0);
    if (revision !== tableLoadRevision) return;
    loadedTables.value = tables.map((tbl) => tbl.name).filter(Boolean);
    tableLoadedForKey.value = key;
  } catch {
    if (revision === tableLoadRevision) {
      loadedTables.value = [];
    }
  } finally {
    if (revision === tableLoadRevision) {
      tableLoading.value = false;
    }
  }
}

function fillSelectFromTable(tableName: string) {
  tableMenuOpen.value = false;
  sqlInput.value = `SELECT * FROM ${tableName} LIMIT 5`;
}

// ---------------------------------------------------------------------------
// Unified 0ms Evaluation Output
// ---------------------------------------------------------------------------

const activeSnapshot = computed<McpMaskingSqlPreviewSnapshot | null>(() => {
  return sourceMode.value === "sample" ? syntheticSampleSnapshot.value : sqlSnapshot.value;
});

const localHashCache = ref<Record<string, string>>({});
const mergedStableHashes = computed<Record<string, string>>(() => ({
  ...props.stableHashes,
  ...sqlSnapshot.value?.stableHashes,
  ...localHashCache.value,
}));

watch(
  [activeSnapshot, () => props.masking],
  async ([snap, currentMasking]) => {
    if (!snap) return;
    const usesStableHash = currentMasking.builtinRules.some((r) => r.enabled && r.action.type === "stable_hash") || currentMasking.customRules.some((r) => r.enabled && r.action.type === "stable_hash");
    if (!usesStableHash) return;
    const candidates: string[] = [];
    for (const row of snap.rows) {
      for (const cell of row) {
        if (cell !== null && cell !== undefined) {
          candidates.push(typeof cell === "string" ? cell : JSON.stringify(cell));
        }
      }
    }
    const missing = [...new Set(candidates.filter((s) => Boolean(s) && !mergedStableHashes.value[s]))];
    if (!missing.length) return;
    try {
      const resolved = await api.computeDataMaskingHashes(missing);
      if (resolved && Object.keys(resolved).length > 0) {
        localHashCache.value = { ...localHashCache.value, ...resolved };
      }
    } catch {
      // Offline/unit-test environments fall back cleanly
    }
  },
  { immediate: true, deep: true },
);

const evaluated = computed(() => {
  if (!activeSnapshot.value) return null;
  return evaluateTabularPreview(props.masking, targetConnectionId.value, targetDatabase.value, activeSnapshot.value, ruleNameLookup, mergedStableHashes.value);
});

const safeRowIdx = computed(() => {
  const max = (evaluated.value?.originalRows.length ?? 1) - 1;
  return Math.max(0, Math.min(max, activePreviewRowIndex.value));
});

function isNullCell(val: unknown): boolean {
  return val === null || val === undefined;
}

function formatCellDisplay(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

function compareRowTintClass(col: { matchedRuleKey: string | null; whitelisted: boolean; removed: boolean }): string {
  if (col.whitelisted) return "bg-emerald-500/[0.035] hover:bg-emerald-500/[0.065] dark:bg-emerald-500/[0.06] dark:hover:bg-emerald-500/[0.09]";
  if (col.removed) return "bg-amber-500/[0.045] hover:bg-amber-500/[0.075] dark:bg-amber-500/[0.07] dark:hover:bg-amber-500/[0.1]";
  if (col.matchedRuleKey) return "bg-blue-500/[0.03] hover:bg-blue-500/[0.06] dark:bg-blue-500/[0.06] dark:hover:bg-blue-500/[0.09]";
  return "hover:bg-muted/25";
}

function compareLeftAccentClass(col: { matchedRuleKey: string | null; whitelisted: boolean; removed: boolean }): string {
  if (col.whitelisted) return "border-l-2 border-l-emerald-500/50";
  if (col.removed) return "border-l-2 border-l-amber-500/55";
  if (col.matchedRuleKey) return "border-l-2 border-l-blue-500/45";
  return "border-l-2 border-l-transparent";
}

function compareRulePillClass(col: { matchedRuleKey: string | null; removed: boolean }): string {
  if (col.removed) {
    return "border-amber-500/30 bg-amber-500/[0.09] text-amber-800 hover:bg-amber-500/[0.15] dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300";
  }
  if (col.matchedRuleKey?.startsWith("custom:")) {
    return "border-violet-500/25 bg-violet-500/[0.08] text-violet-700 hover:bg-violet-500/[0.14] dark:border-violet-400/30 dark:bg-violet-500/15 dark:text-violet-300";
  }
  return "border-blue-500/25 bg-blue-500/[0.08] text-blue-700 hover:bg-blue-500/[0.14] dark:border-blue-400/30 dark:bg-blue-500/15 dark:text-blue-300";
}

const simulatedMcpJsonPayload = computed<string>(() => {
  if (!evaluated.value) return "{}";
  if (evaluated.value.blockedReason || evaluated.value.strictBlockedReason) {
    return JSON.stringify(
      {
        isError: true,
        content: [{ type: "text", text: evaluated.value.blockedReason || evaluated.value.strictBlockedReason }],
      },
      null,
      2,
    );
  }
  const cols = evaluated.value.visibleColumns.map((c) => c.resultName);
  const rows = evaluated.value.maskedRows;
  const header = cols.join(" | ");
  const divider = cols.map(() => "---").join(" | ");
  const lines = rows.map((r) => r.map((cell) => formatCellDisplay(cell)).join(" | "));
  const markdown = cols.length ? [header, divider, ...lines].join("\n") : "(0 columns)";
  return JSON.stringify(
    {
      content: [{ type: "text", text: markdown }],
      structuredContent: {
        has_more: false,
        result: {
          columns: cols,
          rows,
        },
      },
    },
    null,
    2,
  );
});

function focusPlaygroundForRule(connectionId?: string, database?: string) {
  expanded.value = true;
  if (connectionId && props.visibleConnections.some((c) => c.connection.id === connectionId)) {
    targetConnectionId.value = connectionId;
    if (database) targetDatabase.value = database;
  }
}

defineExpose({ focusPlaygroundForRule });
</script>

<template>
  <section class="rounded-lg border bg-background" data-mcp-masking-playground>
    <!-- Collapsible Header -->
    <div class="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/20 px-4 py-3">
      <button type="button" class="flex min-w-0 items-center gap-2 text-left" @click="expanded = !expanded">
        <ChevronDown v-if="expanded" class="size-4 shrink-0 text-muted-foreground" />
        <ChevronRight v-else class="size-4 shrink-0 text-muted-foreground" />
        <FlaskConical class="size-4 shrink-0 text-primary" />
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-semibold">{{ t("settings.mcpMasking.playgroundTitle") }}</span>
            <Badge
              variant="outline"
              class="text-[10px] font-medium"
              :class="editingChannel === 'ai_chat' ? 'border-violet-500/35 bg-violet-500/[0.06] text-violet-700 dark:text-violet-300' : editingChannel === 'mcp' ? 'border-primary/35 bg-primary/[0.06] text-primary' : 'text-muted-foreground'"
              data-mcp-masking-playground-channel-badge
            >
              {{ t("settings.mcpMasking.playgroundChannelBadge", { channel: editingChannelBadgeLabel }) }}
            </Badge>
          </div>
          <p class="text-xs text-muted-foreground">{{ t("settings.mcpMasking.playgroundSubtitle") }}</p>
        </div>
      </button>

      <div class="flex flex-wrap items-center gap-2">
        <label class="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <input type="checkbox" class="m-0 size-3.5" :checked="syncHighlight" @change="emit('update:syncHighlight', ($event.target as HTMLInputElement).checked)" />
          {{ t("settings.mcpMasking.playgroundSyncHighlight") }}
        </label>
        <Button v-if="playgroundSnapshotBaseline" type="button" variant="outline" size="sm" class="h-7 gap-1 text-xs" :disabled="disabled" data-mcp-masking-playground-revert @click="revertPlaygroundChanges">
          <RotateCcw class="size-3" />
          {{ t("settings.mcpMasking.playgroundRevert") }}
        </Button>
      </div>
    </div>

    <div v-if="expanded" class="space-y-4 p-4">
      <!-- Row 1: Target Connection / Database Selector -->
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span class="font-medium text-muted-foreground">{{ t("settings.mcpMasking.playgroundTargetLabel") }}</span>

        <!-- Connection Select -->
        <select v-model="targetConnectionId" class="h-8 max-w-56 rounded-md border bg-background px-2.5 text-xs" :disabled="!visibleConnections.length" data-mcp-masking-playground-conn>
          <option v-if="!visibleConnections.length" value="">{{ t("settings.mcpMasking.scopeNoVisibleConnections") }}</option>
          <option v-for="item in visibleConnections" :key="item.connection.id" :value="item.connection.id">{{ item.connection.name }} ({{ item.connection.db_type }})</option>
        </select>

        <span class="text-muted-foreground">/</span>

        <!-- High-Capacity Searchable & 100-Batch Database Input + Dropdown -->
        <div class="relative min-w-52">
          <div class="flex items-center gap-1">
            <div class="relative flex-1">
              <Database class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input v-model="targetDatabase" class="h-8 pl-7 pr-7 font-mono text-xs" :placeholder="t('settings.mcpMasking.playgroundDbInputPlaceholder')" :disabled="!targetConnectionId" data-mcp-masking-playground-db />
              <button type="button" class="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground" :disabled="!targetConnectionId" data-mcp-masking-playground-db-picker-trigger @click="toggleDbPicker">
                <ChevronDown class="size-3.5" />
              </button>
            </div>
          </div>

          <!-- Popover Dropdown with On-Demand Load + 100-Batch Downward Append -->
          <div v-if="dbPickerOpen" class="absolute left-0 top-9 z-30 w-72 rounded-md border bg-popover p-2 text-popover-foreground shadow-lg">
            <div class="mb-1.5 flex items-center justify-between gap-1 text-[11px] text-muted-foreground">
              <span>
                <Loader2 v-if="dbPickerLoading" class="mr-1 inline size-3 animate-spin" />
                {{ dbPickerLoading ? t("settings.mcpAccessTreeLoadingDatabases") : t("settings.mcpDatabaseLoaded", { count: candidateDatabases.length }) }}
              </span>
              <div class="flex items-center gap-1">
                <button v-if="loadDatabases" type="button" class="rounded p-1 hover:bg-muted" :disabled="dbPickerLoading" :title="t('settings.mcpDatabaseRefresh')" @click="loadTargetDatabases(true)">
                  <RefreshCw class="size-3" :class="{ 'animate-spin': dbPickerLoading }" />
                </button>
                <button type="button" class="rounded p-1 hover:bg-muted" @click="dbPickerOpen = false">
                  <X class="size-3" />
                </button>
              </div>
            </div>
            <Input v-model="dbPickerSearch" class="mb-1.5 h-7 text-xs" :placeholder="t('settings.mcpDatabaseSearch')" />
            <p v-if="dbPickerError" class="mb-1 text-[11px] text-destructive">{{ dbPickerError }}</p>
            <div ref="dbPickerScrollRef" class="max-h-48 overflow-y-auto">
              <button v-for="db in visibleTargetDatabases" :key="db" type="button" class="flex w-full items-center justify-between rounded px-2 py-1 text-left font-mono text-xs hover:bg-muted" :class="db === targetDatabase ? 'bg-accent font-medium' : ''" @click="selectTargetDatabase(db)">
                <span class="truncate">{{ db }}</span>
                <CheckCircle2 v-if="db === targetDatabase" class="size-3 shrink-0 text-primary" />
              </button>
              <p v-if="!filteredTargetDatabases.length && !dbPickerLoading" class="p-2 text-center text-[11px] text-muted-foreground">
                {{ t("settings.mcpAccessTreeNoMatch") }}
              </p>
              <Button v-if="filteredTargetDatabases.length > dbPickerLimit" type="button" variant="outline" size="sm" class="mt-1 h-7 w-full text-xs" @click="showMoreTargetDatabases">
                {{ t("settings.mcpDatabaseShowMore", { shown: Math.min(dbPickerLimit, filteredTargetDatabases.length), total: filteredTargetDatabases.length }) }}
              </Button>
            </div>
          </div>
        </div>
      </div>

      <!-- Alert if Master Switch is Disabled or Target is Exempt -->
      <div v-if="!masking.enabled" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <div class="flex items-center gap-2">
          <ShieldOff class="size-4 shrink-0" />
          <span>{{ t("settings.mcpMasking.playgroundGlobalDisabledNotice") }}</span>
        </div>
        <Button type="button" variant="outline" size="sm" class="h-7 text-xs" :disabled="disabled" @click="mutateMaskingFromPlayground((c) => ({ ...c, enabled: true }))">
          {{ t("settings.mcpMasking.playgroundEnableMasterNow") }}
        </Button>
      </div>

      <div v-else-if="targetExempt" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <div class="flex items-center gap-2">
          <ShieldOff class="size-4 shrink-0" />
          <span>{{ t("settings.mcpMasking.playgroundTargetExemptNotice") }}</span>
        </div>
        <Button type="button" variant="outline" size="sm" class="h-7 text-xs" :disabled="disabled" @click="removeCurrentTargetExemption">
          {{ t("settings.mcpMasking.playgroundRemoveExemption") }}
        </Button>
      </div>

      <!-- Row 2: Current Database Live Rule Console -->
      <div class="space-y-2.5 rounded-md border bg-muted/20 p-3" data-mcp-masking-rule-console>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-medium">
            {{ t("settings.mcpMasking.playgroundConsoleTitle", { count: consoleCapsules.filter((c) => c.active).length }) }}
          </span>
          <div class="flex flex-wrap items-center gap-1.5">
            <!-- Pull existing rule into this database -->
            <div class="relative">
              <Button type="button" variant="outline" size="sm" class="h-7 gap-1 text-xs" :disabled="disabled || !pullableRules.length" data-mcp-masking-pull-rule-btn @click="pullMenuOpen = !pullMenuOpen">
                <Plus class="size-3" />
                {{ t("settings.mcpMasking.playgroundPullExistingRule", { count: pullableRules.length }) }}
                <ChevronDown class="size-3" />
              </Button>
              <div v-if="pullMenuOpen && pullableRules.length" class="absolute right-0 top-8 z-30 max-h-56 w-64 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-lg">
                <button v-for="item in pullableRules" :key="item.key" type="button" class="flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs hover:bg-muted" @click="pullRuleIntoCurrentDb(item)">
                  <span class="truncate">{{ item.label }}</span>
                  <Plus class="size-3 shrink-0 text-primary" />
                </button>
              </div>
            </div>

            <Button type="button" variant="outline" size="sm" class="h-7 gap-1 text-xs" :disabled="disabled" @click="createNewRuleForCurrentTarget()">
              <Plus class="size-3" />
              {{ t("settings.mcpMasking.playgroundCreateRuleForDb") }}
            </Button>
          </div>
        </div>

        <div v-if="consoleCapsules.length" class="flex flex-wrap gap-1.5">
          <div
            v-for="capsule in consoleCapsules"
            :key="capsule.key"
            class="relative inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors"
            :class="capsule.active ? (capsule.whitelisted ? 'border-emerald-500/40 bg-emerald-500/10 text-foreground' : 'border-primary/40 bg-background text-foreground') : 'border-dashed bg-muted/40 text-muted-foreground'"
          >
            <!-- 0ms Toggle Button -->
            <button
              type="button"
              class="flex size-3.5 shrink-0 items-center justify-center rounded-full border transition-colors"
              :class="capsule.active ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50 bg-transparent'"
              :disabled="disabled"
              :title="t('settings.mcpMasking.playgroundToggleRuleHint')"
              :data-mcp-masking-capsule-toggle="capsule.key"
              @click="onCapsuleToggleClick(capsule)"
            >
              <span v-if="capsule.active" class="size-1.5 rounded-full bg-background" />
            </button>

            <LightTooltip :text="capsule.tooltipText" side="top" :side-offset="8" :delay="150" content-class="max-w-[360px] break-all">
              <button type="button" class="max-w-56 truncate text-left font-medium hover:underline" @click="emit('locate-rule', capsule.key)">
                {{ capsule.kind === "builtin" ? t("settings.mcpMasking.builtinBadge") : capsule.whitelisted ? t("settings.mcpMasking.whitelistBadge") : t("settings.mcpMasking.customBadge") }}:
                {{ capsule.label }}
              </button>
            </LightTooltip>

            <span v-if="capsule.skippedHere" class="text-[10px] text-amber-700 dark:text-amber-300"> ({{ t("settings.mcpMasking.playgroundSkippedOnThisDb") }}) </span>
            <span v-else-if="!capsule.active" class="text-[10px]"> ({{ t("settings.mcpMasking.playgroundRuleOff") }}) </span>

            <button v-if="capsule.customRule" type="button" class="text-muted-foreground hover:text-foreground" :disabled="disabled" :title="t('common.edit')" @click="emit('open-rule-dialog', capsule.customRule, capsule.customRule)">
              <Pencil class="size-3" />
            </button>

            <!-- Choice menu when turning off a Global rule in Playground -->
            <div v-if="globalCapsuleMenuKey === capsule.key" class="absolute left-0 top-8 z-30 w-48 rounded-md border bg-popover p-1 text-popover-foreground shadow-lg">
              <button type="button" class="w-full rounded px-2.5 py-1.5 text-left text-xs hover:bg-muted" @click="skipGlobalRuleOnCurrentDb(capsule)">
                {{ t("settings.mcpMasking.playgroundSkipOnlyCurrentDb") }}
              </button>
              <button type="button" class="w-full rounded px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-muted" @click="disableRuleGlobally(capsule)">
                {{ t("settings.mcpMasking.playgroundDisableGlobally") }}
              </button>
            </div>
          </div>
        </div>

        <p v-else class="text-xs text-muted-foreground">
          {{ t("settings.mcpMasking.playgroundZeroActiveRules") }}
        </p>
      </div>

      <!-- Row 3: Data Source Mode Switcher -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-xs">
          <span class="font-medium text-muted-foreground">{{ t("settings.mcpMasking.playgroundSourceLabel") }}</span>
          <div class="flex rounded-md border p-0.5">
            <button type="button" class="rounded px-2.5 py-1 text-xs transition-colors" :class="sourceMode === 'sample' ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'" @click="sourceMode = 'sample'">
              {{ t("settings.mcpMasking.playgroundSourceSample") }}
            </button>
            <button type="button" class="rounded px-2.5 py-1 text-xs transition-colors" :class="sourceMode === 'sql' ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'" data-mcp-masking-source-sql @click="sourceMode = 'sql'">
              {{ t("settings.mcpMasking.playgroundSourceLiveSql") }}
            </button>
          </div>
        </div>

        <!-- Output View Tabs -->
        <div class="flex rounded-md border p-0.5 text-xs">
          <button v-for="view in ['compare', 'ai_only', 'mcp_json'] as const" :key="view" type="button" class="rounded px-2.5 py-1 transition-colors" :class="outputView === view ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'" @click="outputView = view">
            {{ t(view === "compare" ? "settings.mcpMasking.viewCompare" : view === "ai_only" ? "settings.mcpMasking.viewAiOnly" : "settings.mcpMasking.viewMcpJson") }}
          </button>
        </div>
      </div>

      <!-- Live SQL Read-Only Dry-Run Editor Box -->
      <div v-if="sourceMode === 'sql'" class="space-y-2 rounded-md border bg-muted/15 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="relative">
            <Button type="button" variant="outline" size="sm" class="h-7 gap-1 text-xs" :disabled="!targetConnectionId" data-mcp-masking-playground-table-trigger @click="openTableQuickFill">
              {{ t("settings.mcpMasking.sqlPickTableButton") }}
              <ChevronDown class="size-3" />
            </Button>
            <div v-if="tableMenuOpen" class="absolute left-0 top-8 z-30 max-h-52 w-60 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-lg" data-mcp-masking-playground-table-menu>
              <p v-if="tableLoading" class="p-2 text-xs text-muted-foreground"><Loader2 class="mr-1 inline size-3 animate-spin" />{{ t("common.loading") }}</p>
              <button v-for="tbl in loadedTables" :key="tbl" type="button" class="w-full truncate rounded px-2.5 py-1 text-left font-mono text-xs hover:bg-muted" @click="fillSelectFromTable(tbl)">
                {{ tbl }}
              </button>
              <p v-if="!tableLoading && !loadedTables.length" class="p-2 text-xs text-muted-foreground">
                {{ t("settings.mcpAccessTreeNoMatch") }}
              </p>
            </div>
          </div>
          <span class="text-[11px] text-muted-foreground">{{ t("settings.mcpMasking.sqlReadOnlyLimitBadge") }}</span>
        </div>

        <textarea
          v-model="sqlInput"
          rows="3"
          spellcheck="false"
          class="w-full rounded-md border bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-1 focus:ring-ring"
          :placeholder="t('settings.mcpMasking.sqlPlaceholder')"
          data-mcp-masking-sql-editor
          @keydown.meta.enter.prevent="runSqlDryRun"
          @keydown.ctrl.enter.prevent="runSqlDryRun"
        />

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="text-muted-foreground">
            <span v-if="sqlError" class="text-destructive">{{ sqlError }}</span>
            <span v-else-if="sqlSnapshot && evaluated">
              {{
                t("settings.mcpMasking.sqlRunStats", {
                  ms: sqlSnapshot.executionTimeMs,
                  cols: sqlSnapshot.columns.length,
                  rows: sqlSnapshot.rows.length,
                  hits: evaluated.hitColumnCount,
                })
              }}
              <span v-if="sqlNeedsRerun" class="ml-1.5 text-amber-700 dark:text-amber-300"> · {{ t("settings.mcpMasking.sqlModifiedRerunHint") }} </span>
            </span>
            <span v-else>{{ t("settings.mcpMasking.sqlReadyHint") }}</span>
          </div>

          <Button type="button" size="sm" class="h-7 gap-1.5 text-xs" :variant="sqlNeedsRerun ? 'default' : 'outline'" :disabled="sqlRunning || !targetConnectionId || !sqlInput.trim()" data-mcp-masking-sql-run @click="runSqlDryRun">
            <Loader2 v-if="sqlRunning" class="size-3.5 animate-spin" />
            <Play v-else class="size-3.5" />
            {{ t("settings.mcpMasking.sqlRunButton") }}
          </Button>
        </div>
      </div>

      <!-- Output Render Area -->
      <template v-if="evaluated">
        <!-- Blocked Banner (BlockQuery or StrictMode) -->
        <div v-if="evaluated.blockedReason || evaluated.strictBlockedReason" role="alert" class="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
          <AlertTriangle class="mt-0.5 size-4 shrink-0" />
          <div>
            <p class="font-semibold">{{ t("settings.mcpMasking.queryBlockedTitle") }}</p>
            <p class="mt-0.5 font-mono text-[11px]">{{ evaluated.blockedReason || evaluated.strictBlockedReason }}</p>
          </div>
        </div>

        <!-- View 1: Before vs After Comparison -->
        <div v-else-if="outputView === 'compare'" class="space-y-2">
          <div v-if="sourceMode === 'sql' && evaluated.originalRows.length > 1" class="flex items-center gap-1.5 text-xs">
            <span class="text-muted-foreground">{{ t("settings.mcpMasking.inspectRowLabel") }}</span>
            <button
              v-for="(_, rIdx) in evaluated.originalRows"
              :key="rIdx"
              type="button"
              class="rounded border px-2 py-0.5 text-[11px]"
              :class="safeRowIdx === rIdx ? 'border-primary bg-primary/10 font-medium text-primary' : 'text-muted-foreground hover:bg-muted'"
              @click="activePreviewRowIndex = rIdx"
            >
              #{{ rIdx + 1 }}
            </button>
          </div>

          <div v-if="evaluated.columns.length" class="overflow-x-auto rounded-md border">
            <table class="w-full min-w-[44rem] table-fixed text-xs" data-mcp-masking-compare-table>
              <thead class="bg-muted/45 text-muted-foreground">
                <tr>
                  <th class="w-[22%] px-3 py-2 text-left font-medium">{{ t("settings.mcpMasking.colFieldLineage") }}</th>
                  <th class="w-[26%] px-3 py-2 text-left font-medium">{{ t("settings.mcpMasking.colOriginalValue") }}</th>
                  <th class="w-[21%] px-3 py-2 text-left font-medium">{{ t("settings.mcpMasking.colMatchedRule") }}</th>
                  <th class="w-[31%] px-3 py-2 text-left font-medium">{{ t("settings.mcpMasking.colAiReceivedValue") }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-border/70">
                <tr v-for="col in evaluated.columns" :key="col.columnIndex" class="transition-colors" :class="compareRowTintClass(col)">
                  <td class="px-3 py-2 align-middle" :class="compareLeftAccentClass(col)">
                    <div class="flex items-center justify-between gap-1">
                      <span class="truncate font-mono" :class="col.matchedRuleKey ? 'font-semibold text-foreground' : 'font-medium text-foreground/85'">{{ col.resultName }}</span>
                      <button v-if="sourceMode === 'sample' && col.columnIndex >= evaluated.columns.length - extraSampleFields.length" type="button" class="text-muted-foreground hover:text-destructive" @click="removeExtraSampleField(col.columnIndex)">
                        <X class="size-3" />
                      </button>
                    </div>
                    <p v-if="col.sourceTable || col.sourceColumn" class="mt-0.5 truncate font-mono text-[10px]" :class="col.sourceColumn && col.sourceColumn !== col.resultName ? 'text-blue-600/80 dark:text-blue-400/80' : 'text-muted-foreground/75'">
                      ↳ {{ col.sourceTable ? `${col.sourceTable}.${col.sourceColumn ?? col.resultName}` : col.sourceColumn }}
                    </p>
                  </td>

                  <td class="px-3 py-2 align-middle">
                    <Input v-if="sourceMode === 'sample'" :model-value="formatCellDisplay(evaluated.originalRows[0]?.[col.columnIndex])" class="h-7 font-mono text-xs" @update:model-value="updateSampleCellValue(col.columnIndex, String($event))" />
                    <span v-else-if="isNullCell(evaluated.originalRows[safeRowIdx]?.[col.columnIndex])" class="font-mono text-xs italic text-muted-foreground/50">NULL</span>
                    <code v-else class="inline-block max-w-full break-all font-mono text-xs" :class="col.matchedRuleKey && !col.whitelisted ? 'rounded bg-amber-500/[0.07] px-1.5 py-0.5 text-amber-900/85 dark:bg-amber-500/10 dark:text-amber-200/85' : 'text-muted-foreground'">
                      {{ formatCellDisplay(evaluated.originalRows[safeRowIdx]?.[col.columnIndex]) }}
                    </code>
                  </td>

                  <td class="px-3 py-2 align-middle" data-mcp-masking-compare-rule-cell>
                    <LightTooltip v-if="col.whitelisted" :text="t('settings.mcpMasking.hitWhitelisted', { rule: col.matchedRuleLabel ?? '' })" side="top" :side-offset="8" :delay="150" content-class="max-w-[360px] break-all">
                      <Badge
                        variant="outline"
                        class="max-w-full border-emerald-500/30 bg-emerald-500/[0.08] text-[10px] font-medium text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300"
                        :class="col.matchedRuleKey ? 'cursor-pointer hover:bg-emerald-500/[0.14]' : ''"
                        @click="col.matchedRuleKey && emit('locate-rule', col.matchedRuleKey)"
                      >
                        <span class="truncate">{{ t("settings.mcpMasking.hitWhitelisted", { rule: col.matchedRuleLabel ?? "" }) }}</span>
                      </Badge>
                    </LightTooltip>
                    <LightTooltip v-else-if="col.matchedRuleLabel" :text="t('settings.mcpMasking.hitRuleBadge', { rule: col.matchedRuleLabel })" side="top" :side-offset="8" :delay="150" content-class="max-w-[360px] break-all">
                      <Badge variant="outline" class="max-w-full cursor-pointer text-[10px] font-medium transition-colors" :class="compareRulePillClass(col)" @click="col.matchedRuleKey && emit('locate-rule', col.matchedRuleKey)">
                        <span class="truncate">{{ t("settings.mcpMasking.hitRuleBadge", { rule: col.matchedRuleLabel }) }}</span>
                      </Badge>
                    </LightTooltip>
                    <span v-else class="text-[11px] text-muted-foreground/55">{{ t("settings.mcpMasking.unmatchedBadge") }}</span>
                  </td>

                  <td class="px-3 py-2 align-middle">
                    <div class="flex items-center justify-between gap-2">
                      <div class="min-w-0 flex-1">
                        <span v-if="col.removed" class="inline-block rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] italic text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">
                          {{ t("settings.mcpMasking.previewColumnRemoved") }}
                        </span>
                        <span v-else-if="isNullCell(evaluated.maskedRows[safeRowIdx]?.[evaluated.visibleColumns.findIndex((vc) => vc.columnIndex === col.columnIndex)])" class="font-mono text-xs italic text-muted-foreground/50">NULL</span>
                        <code v-else class="inline-block max-w-full break-all font-mono text-xs" :class="col.matchedRuleKey && !col.whitelisted ? 'rounded bg-emerald-500/[0.08] px-1.5 py-0.5 font-semibold text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300' : 'text-foreground/80'">
                          {{ formatCellDisplay(evaluated.maskedRows[safeRowIdx]?.[evaluated.visibleColumns.findIndex((vc) => vc.columnIndex === col.columnIndex)]) }}
                        </code>
                      </div>

                      <!-- Row-level quick rule actions -->
                      <Button
                        v-if="!col.matchedRuleKey"
                        type="button"
                        variant="outline"
                        size="sm"
                        class="h-6 shrink-0 border-border/60 px-2 text-[11px] text-muted-foreground hover:border-primary/40 hover:bg-primary/5 hover:text-primary"
                        :disabled="disabled"
                        @click="createNewRuleForCurrentTarget({ table: col.sourceTable, column: col.sourceColumn || col.resultName })"
                      >
                        + {{ t("settings.mcpMasking.maskThisColumn") }}
                      </Button>
                      <Button
                        v-else-if="!col.whitelisted"
                        type="button"
                        variant="outline"
                        size="sm"
                        class="h-6 shrink-0 border-border/60 px-2 text-[11px] text-muted-foreground hover:border-emerald-500/40 hover:bg-emerald-500/10 hover:text-emerald-700 dark:hover:text-emerald-300"
                        :disabled="disabled"
                        @click="exemptColumnInOneClick(col.sourceTable, col.sourceColumn || col.resultName)"
                      >
                        - {{ t("settings.mcpMasking.exemptThisColumn") }}
                      </Button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div v-else class="flex items-center gap-2 rounded-md border border-dashed px-4 py-5 text-xs text-muted-foreground">
            <ShieldCheck class="size-4 shrink-0 text-emerald-600" />
            <span>{{ t("settings.mcpMasking.playgroundPassthroughEmptyState") }}</span>
          </div>

          <!-- Extra custom probe row adder in Sample Mode -->
          <div v-if="sourceMode === 'sample'" class="flex flex-wrap items-center gap-2 pt-1">
            <Input v-model="newExtraColumn" class="h-7 w-44 font-mono text-xs" :placeholder="t('settings.mcpMasking.extraColumnPlaceholder')" @keydown.enter.prevent="addExtraSampleField" />
            <Input v-model="newExtraValue" class="h-7 min-w-48 flex-1 font-mono text-xs" :placeholder="t('settings.mcpMasking.extraValuePlaceholder')" @keydown.enter.prevent="addExtraSampleField" />
            <Button type="button" variant="outline" size="sm" class="h-7 text-xs" :disabled="!newExtraColumn.trim()" @click="addExtraSampleField"> + {{ t("settings.mcpMasking.addProbeFieldButton") }} </Button>
          </div>
        </div>

        <!-- View 2: AI Received Result Table Only -->
        <div v-else-if="outputView === 'ai_only'" class="overflow-x-auto rounded-md border">
          <table v-if="evaluated.visibleColumns.length" class="w-full text-xs">
            <thead class="bg-muted/50 font-mono text-muted-foreground">
              <tr>
                <th v-for="col in evaluated.visibleColumns" :key="col.columnIndex" class="px-3 py-2 text-left font-medium">
                  {{ col.resultName }}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y font-mono">
              <tr v-for="(row, rIdx) in evaluated.maskedRows" :key="rIdx">
                <td v-for="(cell, cIdx) in row" :key="cIdx" class="px-3 py-1.5">{{ formatCellDisplay(cell) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="p-4 text-center text-xs text-muted-foreground">
            {{ t("settings.mcpMasking.noColumnsReturned") }}
          </p>
        </div>

        <!-- View 3: Raw MCP Dual-Channel JSON Payload -->
        <pre v-else class="max-h-64 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed">{{ simulatedMcpJsonPayload }}</pre>
      </template>

      <div v-else class="rounded-md border border-dashed p-5 text-center text-xs text-muted-foreground">
        {{ t("settings.mcpMasking.sqlClickRunPrompt") }}
      </div>
    </div>
  </section>
</template>

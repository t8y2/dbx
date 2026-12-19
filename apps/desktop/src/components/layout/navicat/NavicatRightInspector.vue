<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Check, ChevronLeft, ChevronRight, Code2, Columns3, Copy, Database, Info, KeyRound, Loader2, Minimize2, RefreshCw, Search, Server, Table2, WrapText, X } from "@lucide/vue";
import * as api from "@/lib/backend/api";
import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { ddlFormatDialectFor, formatDdlForDisplay } from "@/lib/sql/ddlDisplay";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { useTheme } from "@/composables/useTheme";
import type { ColumnInfo, ConnectionConfig, IndexInfo, ObjectStatistics, QueryTab } from "@/types/database";
import { formatNavicatStatusEndpoint, resolveNavicatText } from "./navicatToolbarContract";
import NavicatIcons from "./NavicatIcons.vue";

const props = defineProps<{
  activeTab?: QueryTab;
  activeConnection?: ConnectionConfig;
}>();

const emit = defineEmits<{
  "insert-snippet": [sql: string];
}>();

const { t, te } = useI18n();
function labelFor(key: string, fallback: string): string {
  return resolveNavicatText(t, te, key, fallback);
}
const { isDark } = useTheme();
const { highlight: highlightSql, sqlHighlighter } = useSqlHighlighter();

const COLLAPSED_STORAGE_KEY = "dbx-navicat-right-inspector-collapsed";
const WIDTH_STORAGE_KEY = "dbx-navicat-right-inspector-width";
const DDL_WRAP_STORAGE_KEY = "dbx-navicat-right-inspector-ddl-wrap";
const DDL_COMPACT_STORAGE_KEY = "dbx-navicat-right-inspector-ddl-compact";
const DEFAULT_INSPECTOR_WIDTH = 280;
const MIN_INSPECTOR_WIDTH = 220;
const MAX_INSPECTOR_WIDTH = 680;

function clampInspectorWidth(width: number): number {
  const viewportMax = typeof window !== "undefined" && window.innerWidth > 0 ? Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, window.innerWidth - 420)) : MAX_INSPECTOR_WIDTH;
  return Math.round(Math.min(viewportMax, Math.max(MIN_INSPECTOR_WIDTH, width)));
}

function readStoredWidth(): number {
  const raw = safeLocalStorageGet(WIDTH_STORAGE_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) ? clampInspectorWidth(parsed) : DEFAULT_INSPECTOR_WIDTH;
}

const collapsed = ref(safeLocalStorageGet(COLLAPSED_STORAGE_KEY) === "1");
const panelWidth = ref<number>(readStoredWidth());
const isResizing = ref(false);
const ddlWordWrap = ref(safeLocalStorageGet(DDL_WRAP_STORAGE_KEY) === "1");
const ddlCompact = ref(safeLocalStorageGet(DDL_COMPACT_STORAGE_KEY) === "1");

function setCollapsed(next: boolean) {
  collapsed.value = next;
  safeLocalStorageSet(COLLAPSED_STORAGE_KEY, next ? "1" : "0");
}

function toggleDdlWordWrap() {
  ddlWordWrap.value = !ddlWordWrap.value;
  safeLocalStorageSet(DDL_WRAP_STORAGE_KEY, ddlWordWrap.value ? "1" : "0");
}

function toggleDdlCompact() {
  ddlCompact.value = !ddlCompact.value;
  safeLocalStorageSet(DDL_COMPACT_STORAGE_KEY, ddlCompact.value ? "1" : "0");
}

// ──────────── Left-edge drag resize ────────────
let resizeStartX = 0;
let resizeStartWidth = DEFAULT_INSPECTOR_WIDTH;

function onResizePointerMove(event: PointerEvent) {
  if (!isResizing.value) return;
  const delta = resizeStartX - event.clientX;
  panelWidth.value = clampInspectorWidth(resizeStartWidth + delta);
}

function stopResizing() {
  if (!isResizing.value) return;
  isResizing.value = false;
  safeLocalStorageSet(WIDTH_STORAGE_KEY, String(panelWidth.value));
  if (typeof window !== "undefined") {
    window.removeEventListener("pointermove", onResizePointerMove);
    window.removeEventListener("pointerup", stopResizing);
    window.removeEventListener("pointercancel", stopResizing);
  }
  if (typeof document !== "undefined") {
    document.body.style.removeProperty("cursor");
    document.body.style.removeProperty("user-select");
  }
}

function startResizing(event: PointerEvent) {
  if (event.button !== 0 || collapsed.value) return;
  event.preventDefault();
  isResizing.value = true;
  resizeStartX = event.clientX;
  resizeStartWidth = panelWidth.value;
  if (typeof document !== "undefined") {
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pointermove", onResizePointerMove);
    window.addEventListener("pointerup", stopResizing);
    window.addEventListener("pointercancel", stopResizing);
  }
}

function resetPanelWidth() {
  panelWidth.value = clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH);
  safeLocalStorageSet(WIDTH_STORAGE_KEY, String(panelWidth.value));
}

function onWindowResize() {
  panelWidth.value = clampInspectorWidth(panelWidth.value);
}

if (typeof window !== "undefined") {
  window.addEventListener("resize", onWindowResize);
}

interface TableTarget {
  connectionId: string;
  database: string;
  schema: string;
  catalog?: string;
  tableName: string;
}

const activeTableTarget = computed<TableTarget | null>(() => {
  const tab = props.activeTab;
  if (!tab || !tab.connectionId) return null;
  if (tab.mode === "data" && tab.tableMeta?.tableName) {
    return {
      connectionId: tab.connectionId,
      database: tab.database || "",
      schema: tab.schema || "",
      catalog: tab.catalog,
      tableName: tab.tableMeta.tableName,
    };
  }
  if (tab.mode === "structure" && tab.structureTableName) {
    return {
      connectionId: tab.connectionId,
      database: tab.database || "",
      schema: tab.schema || "",
      catalog: tab.catalog,
      tableName: tab.structureTableName,
    };
  }
  return null;
});

const isQueryContext = computed(() => !activeTableTarget.value && props.activeTab?.mode === "query");

type InspectorTab = "info" | "ddl" | "columns" | "snippets";
const activeInspectorTab = ref<InspectorTab>("info");

watch(
  [activeTableTarget, isQueryContext],
  ([tableTarget, queryCtx]) => {
    if (tableTarget) {
      if (activeInspectorTab.value === "snippets") {
        activeInspectorTab.value = "info";
      }
    } else if (queryCtx) {
      activeInspectorTab.value = "snippets";
    } else if (activeInspectorTab.value === "ddl" || activeInspectorTab.value === "columns") {
      activeInspectorTab.value = "info";
    }
  },
  { immediate: true },
);

const loadingMeta = ref(false);
const loadingDdl = ref(false);
const stats = ref<ObjectStatistics | null>(null);
const columns = ref<ColumnInfo[]>([]);
const indexes = ref<IndexInfo[]>([]);
const tableComment = ref<string | null>(null);
const ddlText = ref<string>("");
const formattedDdlText = ref<string>("");
const ddlCopied = ref(false);
let ddlCopyTimer: ReturnType<typeof setTimeout> | undefined;
let metaRequestToken = 0;
let ddlRequestToken = 0;
let ddlFormatToken = 0;
let loadedMetaKey = "";
let loadedDdlKey = "";

onBeforeUnmount(() => {
  stopResizing();
  if (ddlCopyTimer) clearTimeout(ddlCopyTimer);
  if (typeof window !== "undefined") {
    window.removeEventListener("resize", onWindowResize);
  }
});

function targetKey(target: TableTarget | null): string {
  if (!target) return "";
  return `${target.connectionId}|${target.database}|${target.schema}|${target.catalog ?? ""}|${target.tableName}`;
}

async function loadTableMetadata(target: TableTarget) {
  const key = targetKey(target);
  const token = ++metaRequestToken;
  loadingMeta.value = true;
  stats.value = null;
  columns.value = [];
  indexes.value = [];
  tableComment.value = null;

  try {
    const [statRows, colRows, idxRows, commentVal] = await Promise.all([
      api.listObjectStatistics(target.connectionId, target.database, target.schema).catch(() => [] as ObjectStatistics[]),
      api.getColumns(target.connectionId, target.database, target.schema, target.tableName, target.catalog).catch(() => [] as ColumnInfo[]),
      api.listIndexes(target.connectionId, target.database, target.schema, target.tableName, target.catalog).catch(() => [] as IndexInfo[]),
      api.getTableComment(target.connectionId, target.database, target.schema, target.tableName, target.catalog).catch(() => null),
    ]);
    if (token !== metaRequestToken) return;
    const lowerName = target.tableName.toLowerCase();
    stats.value = statRows.find((row) => row.name === target.tableName) ?? statRows.find((row) => row.name.toLowerCase() === lowerName) ?? null;
    columns.value = Array.isArray(colRows) ? colRows : [];
    indexes.value = Array.isArray(idxRows) ? idxRows : [];
    tableComment.value = commentVal ?? null;
    loadedMetaKey = key;
  } finally {
    if (token === metaRequestToken) {
      loadingMeta.value = false;
    }
  }
}

async function loadTableDdl(target: TableTarget) {
  const key = targetKey(target);
  const token = ++ddlRequestToken;
  loadingDdl.value = true;
  ddlText.value = "";
  try {
    const raw = await api.getTableDdl(target.connectionId, target.database, target.schema, target.tableName, undefined, target.catalog);
    if (token !== ddlRequestToken) return;
    ddlText.value = typeof raw === "string" ? raw : "";
    loadedDdlKey = key;
  } catch {
    if (token === ddlRequestToken) ddlText.value = "";
  } finally {
    if (token === ddlRequestToken) {
      loadingDdl.value = false;
    }
  }
}

function ensureActiveInspectorData() {
  if (collapsed.value) return;
  const target = activeTableTarget.value;
  if (!target) return;
  const key = targetKey(target);
  if ((activeInspectorTab.value === "info" || activeInspectorTab.value === "columns") && loadedMetaKey !== key && !loadingMeta.value) {
    void loadTableMetadata(target);
  } else if (activeInspectorTab.value === "ddl" && loadedDdlKey !== key && !loadingDdl.value) {
    void loadTableDdl(target);
  }
}

watch(
  () => targetKey(activeTableTarget.value),
  () => {
    const target = activeTableTarget.value;
    // Always invalidate cached metadata and DDL when switching tables so stale data is never shown.
    metaRequestToken += 1;
    ddlRequestToken += 1;
    ddlFormatToken += 1;
    loadingMeta.value = false;
    loadingDdl.value = false;
    loadedMetaKey = "";
    loadedDdlKey = "";
    stats.value = null;
    columns.value = [];
    indexes.value = [];
    tableComment.value = null;
    ddlText.value = "";
    formattedDdlText.value = "";

    if (!target) return;
    ensureActiveInspectorData();
  },
  { immediate: true },
);

watch([activeInspectorTab, collapsed], () => {
  ensureActiveInspectorData();
});

function stripVerboseColumnCharsetClauses(sql: string, dbType: ConnectionConfig["db_type"] | undefined): string {
  if (dbType && ddlFormatDialectFor({ databaseType: dbType }) !== "mysql") {
    return sql;
  }
  // Remove redundant inline column-level CHARACTER SET / COLLATE noise while preserving
  // table-level DEFAULT CHARSET and COMMENT string literals.
  return sql.replace(/\s+(?:CHARACTER\s+SET\s+[A-Za-z0-9_]+(?:\s+COLLATE\s+[A-Za-z0-9_]+)?|COLLATE\s+[A-Za-z0-9_]+)(?=\s+(?:NOT\s+NULL|NULL|DEFAULT|AUTO_INCREMENT|PRIMARY\s+KEY|UNIQUE|COMMENT|ON\s+UPDATE|GENERATED|AS\b)|[,)])/gi, "");
}

watch(
  [ddlText, ddlCompact, () => props.activeConnection?.db_type, () => targetKey(activeTableTarget.value)],
  async () => {
    const token = ++ddlFormatToken;
    const raw = ddlText.value.trim();
    if (!raw) {
      formattedDdlText.value = "";
      return;
    }
    const dbType = props.activeConnection?.db_type;
    const preFiltered = ddlCompact.value ? stripVerboseColumnCharsetClauses(raw, dbType) : raw;
    // Show synchronous pre-filtered text immediately while async SQL formatting runs.
    try {
      formattedDdlText.value = applyDdlTextPreferences(preFiltered, dbType, {
        includeDdlStorage: !ddlCompact.value,
        compactDdlSql: ddlCompact.value,
      });
    } catch {
      formattedDdlText.value = preFiltered;
    }

    try {
      const dialect = ddlFormatDialectFor({ databaseType: dbType });
      const target = activeTableTarget.value;
      const pretty = await formatDdlForDisplay(preFiltered, {
        dialect,
        databaseType: dbType,
        database: target?.database,
        catalog: target?.catalog,
        includeDatabaseName: false,
        quoteIdentifiers: true,
        excludeDdlStorage: ddlCompact.value,
        compactDdlSql: ddlCompact.value,
      });
      if (token === ddlFormatToken && pretty.trim()) {
        formattedDdlText.value = pretty.trim();
      }
    } catch {
      // Keep synchronous fallback on unsupported dialect or syntax edge cases.
    }
  },
  { immediate: true },
);

const highlightedDdlLines = computed(() => {
  // Depend on both sqlHighlighter and theme appearance so Shiki re-renders cleanly on load & Dark/Light switch.
  void sqlHighlighter.value;
  void isDark.value;
  const text = formattedDdlText.value;
  if (!text) return [] as string[];
  return text.split(/\r?\n/).map((line) => (line.length > 0 ? highlightSql(line) : "&nbsp;"));
});

function refreshInspector() {
  const target = activeTableTarget.value;
  if (!target) return;
  if (activeInspectorTab.value === "ddl") {
    loadedDdlKey = "";
    void loadTableDdl(target);
  } else {
    loadedMetaKey = "";
    void loadTableMetadata(target);
  }
}

async function copyDdl() {
  const text = formattedDdlText.value || ddlText.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    ddlCopied.value = true;
    if (ddlCopyTimer) clearTimeout(ddlCopyTimer);
    ddlCopyTimer = setTimeout(() => {
      ddlCopied.value = false;
    }, 1800);
  } catch {
    // Ignore clipboard write restrictions
  }
}

function formatByteSize(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return "--";
  if (bytes === 0) return "0 bytes (0)";
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const formatted = unitIdx === 0 ? `${Math.round(value)}` : value.toFixed(2);
  return `${formatted} ${units[unitIdx]} (${bytes.toLocaleString()})`;
}

const resolvedRowCount = computed(() => {
  if (stats.value?.estimated_rows != null) return stats.value.estimated_rows.toLocaleString();
  const rows = props.activeTab?.result?.rows?.length;
  if (typeof rows === "number") return rows.toLocaleString();
  return "--";
});

const resolvedIndexBytes = computed(() => {
  if (stats.value?.total_bytes != null && stats.value?.data_length != null) {
    return Math.max(0, stats.value.total_bytes - stats.value.data_length);
  }
  return null;
});

const infoRows = computed(() => [
  { label: labelFor("navicat.inspectorRows", "Rows"), value: resolvedRowCount.value },
  { label: labelFor("navicat.inspectorEngine", "Engine"), value: stats.value?.engine || "--" },
  { label: labelFor("navicat.inspectorRowFormat", "Row Format"), value: stats.value?.row_format || "--" },
  { label: labelFor("navicat.inspectorCreated", "Created"), value: stats.value?.created_at || "--" },
  { label: labelFor("navicat.inspectorModified", "Modified"), value: stats.value?.updated_at || "--" },
  { label: labelFor("navicat.inspectorIndexLength", "Index Length"), value: formatByteSize(resolvedIndexBytes.value) },
  { label: labelFor("navicat.inspectorDataLength", "Data Length"), value: formatByteSize(stats.value?.data_length) },
  { label: labelFor("navicat.inspectorTotalSize", "Total Size"), value: formatByteSize(stats.value?.total_bytes) },
  { label: labelFor("navicat.inspectorCollation", "Collation"), value: stats.value?.collation || "--" },
  { label: labelFor("navicat.inspectorColumnsIndexes", "Columns / Indexes"), value: `${columns.value.length} / ${indexes.value.length}` },
  { label: labelFor("navicat.inspectorComment", "Comment"), value: tableComment.value?.trim() || "--" },
]);

interface SqlSnippetCard {
  id: string;
  title: string;
  category: string;
  description: string;
  sql: string;
}

const sqlSnippets = computed<SqlSnippetCard[]>(() => [
  {
    id: "select",
    title: "SELECT Syntax",
    category: "DML",
    description: "Retrieve rows selected from one or more tables",
    sql: "SELECT *\nFROM table_name\nWHERE condition\nORDER BY id DESC\nLIMIT 100;",
  },
  {
    id: "insert",
    title: "INSERT Syntax",
    category: "DML",
    description: "Insert new rows into an existing table",
    sql: "INSERT INTO table_name (col1, col2)\nVALUES ('val1', 'val2');",
  },
  {
    id: "update",
    title: "UPDATE Syntax",
    category: "DML",
    description: "Updates columns of existing rows in the named table",
    sql: "UPDATE table_name\nSET col1 = 'new_value'\nWHERE id = 1;",
  },
  {
    id: "delete",
    title: "DELETE Syntax",
    category: "DML",
    description: "Delete rows matching a condition from a table",
    sql: "DELETE FROM table_name\nWHERE id = 1;",
  },
  {
    id: "case",
    title: "CASE",
    category: labelFor("navicat.snippetCategoryFlow", "Control Flow"),
    description: "Create a conditional expression",
    sql: "CASE\n  WHEN condition1 THEN result1\n  WHEN condition2 THEN result2\n  ELSE default_result\nEND",
  },
  {
    id: "join",
    title: "LEFT JOIN",
    category: "DML",
    description: "Combine rows from two tables with left outer join",
    sql: "SELECT a.*, b.*\nFROM table_a a\nLEFT JOIN table_b b ON a.id = b.a_id\nWHERE a.status = 1;",
  },
  {
    id: "group-by",
    title: "GROUP BY / HAVING",
    category: labelFor("navicat.snippetCategoryAggregate", "Aggregate"),
    description: "Aggregate rows by group with count and filter",
    sql: "SELECT category, COUNT(*) AS total\nFROM table_name\nGROUP BY category\nHAVING COUNT(*) > 1\nORDER BY total DESC;",
  },
  {
    id: "cte",
    title: "WITH (CTE)",
    category: "DML",
    description: "Define a reusable common table expression",
    sql: "WITH temp_cte AS (\n  SELECT id, name\n  FROM table_name\n  WHERE status = 'ACTIVE'\n)\nSELECT * FROM temp_cte;",
  },
  {
    id: "create-table",
    title: "CREATE TABLE",
    category: "DDL",
    description: "Create a new table with primary key and timestamps",
    sql: "CREATE TABLE new_table (\n  id BIGINT NOT NULL AUTO_INCREMENT,\n  name VARCHAR(128) NOT NULL,\n  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,\n  PRIMARY KEY (id)\n);",
  },
  {
    id: "alter-table",
    title: "ALTER TABLE ADD",
    category: "DDL",
    description: "Add a new column to an existing table",
    sql: "ALTER TABLE table_name\nADD COLUMN new_col VARCHAR(64) NULL COMMENT '';",
  },
  {
    id: "create-index",
    title: "CREATE INDEX",
    category: "DDL",
    description: "Create an index on one or more table columns",
    sql: "CREATE INDEX idx_table_col\nON table_name (col1, col2);",
  },
  {
    id: "transaction",
    title: "TRANSACTION",
    category: labelFor("navicat.snippetCategoryTransaction", "Transaction"),
    description: "Wrap statements inside a safe transaction block",
    sql: "BEGIN;\n-- statements here\nCOMMIT;",
  },
]);

const snippetSearch = ref("");
const filteredSnippets = computed(() => {
  const q = snippetSearch.value.trim().toLowerCase();
  if (!q) return sqlSnippets.value;
  return sqlSnippets.value.filter((s) => s.title.toLowerCase().includes(q) || s.category.toLowerCase().includes(q) || s.description.toLowerCase().includes(q));
});
</script>

<template>
  <aside data-navicat-right-inspector class="navicat-right-inspector relative flex h-full shrink-0 flex-col border-l bg-[var(--navicat-sidebar-bg,var(--sidebar))] text-[var(--foreground)] select-none" :class="collapsed ? 'w-7' : ''" :style="collapsed ? undefined : { width: `${panelWidth}px` }">
    <!-- Left-edge drag resize handle -->
    <div
      v-if="!collapsed"
      data-navicat-inspector-resizer
      role="separator"
      aria-orientation="vertical"
      :aria-label="labelFor('navicat.inspectorResizeAria', 'Drag to resize inspector (double-click to reset)')"
      :title="labelFor('navicat.inspectorResizeHint', 'Drag to resize (double-click to reset)')"
      class="absolute inset-y-0 -left-[3px] z-20 w-[6px] cursor-col-resize transition-colors"
      :class="isResizing ? 'bg-[var(--primary)]/50' : 'hover:bg-[var(--primary)]/35'"
      @pointerdown="startResizing"
      @dblclick="resetPanelWidth"
    />

    <!-- Collapsed thin rail -->
    <div v-if="collapsed" class="flex h-full flex-col items-center py-2 gap-2">
      <button type="button" class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]" :title="labelFor('navicat.inspectorExpand', 'Expand Inspector')" @click="setCollapsed(false)">
        <ChevronLeft class="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
        :title="labelFor('navicat.inspectorInfoFull', 'Object Info')"
        @click="
          activeInspectorTab = 'info';
          setCollapsed(false);
        "
      >
        <Info class="h-3.5 w-3.5" />
      </button>
      <button
        v-if="activeTableTarget"
        type="button"
        class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
        title="DDL"
        @click="
          activeInspectorTab = 'ddl';
          setCollapsed(false);
        "
      >
        <Code2 class="h-3.5 w-3.5" />
      </button>
      <button
        v-if="activeTableTarget"
        type="button"
        class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
        :title="labelFor('navicat.inspectorColumns', 'Columns')"
        @click="
          activeInspectorTab = 'columns';
          setCollapsed(false);
        "
      >
        <Columns3 class="h-3.5 w-3.5" />
      </button>
      <button
        v-if="isQueryContext"
        type="button"
        class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
        :title="labelFor('navicat.inspectorSnippets', 'SQL Snippets')"
        @click="
          activeInspectorTab = 'snippets';
          setCollapsed(false);
        "
      >
        <Code2 class="h-3.5 w-3.5" />
      </button>
    </div>

    <!-- Expanded Navicat 17 Inspector -->
    <template v-else>
      <!-- Top icon tab strip -->
      <div class="flex h-8 shrink-0 items-center justify-between border-b border-[var(--navicat-border-subtle,var(--border))] bg-[var(--navicat-menubar-bg,var(--dbx-chrome))] px-2">
        <div class="flex min-w-0 items-center gap-1">
          <button
            type="button"
            class="flex h-6 shrink-0 items-center gap-1 rounded-[2px] px-1.5 text-[11px] transition-colors"
            :class="activeInspectorTab === 'info' ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)] font-medium' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
            :title="labelFor('navicat.inspectorInfoFull', 'Object Info')"
            @click="activeInspectorTab = 'info'"
          >
            <Info class="h-3.5 w-3.5" />
            <span>{{ labelFor("navicat.inspectorInfo", "Info") }}</span>
          </button>

          <button
            v-if="activeTableTarget"
            type="button"
            class="flex h-6 shrink-0 items-center gap-1 rounded-[2px] px-1.5 text-[11px] transition-colors"
            :class="activeInspectorTab === 'ddl' ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)] font-medium' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
            title="DDL"
            @click="activeInspectorTab = 'ddl'"
          >
            <Code2 class="h-3.5 w-3.5" />
            <span>DDL</span>
          </button>

          <button
            v-if="activeTableTarget"
            type="button"
            class="flex h-6 shrink-0 items-center gap-1 rounded-[2px] px-1.5 text-[11px] transition-colors"
            :class="activeInspectorTab === 'columns' ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)] font-medium' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
            :title="labelFor('navicat.inspectorColumns', 'Columns')"
            @click="activeInspectorTab = 'columns'"
          >
            <Columns3 class="h-3.5 w-3.5" />
            <span>{{ labelFor("navicat.inspectorColumnsShort", "Cols") }}</span>
          </button>

          <button
            v-if="isQueryContext"
            type="button"
            class="flex h-6 shrink-0 items-center gap-1 rounded-[2px] px-1.5 text-[11px] transition-colors"
            :class="activeInspectorTab === 'snippets' ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)] font-medium' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
            :title="labelFor('navicat.inspectorSnippets', 'SQL Snippets')"
            @click="activeInspectorTab = 'snippets'"
          >
            <Code2 class="h-3.5 w-3.5" />
            <span>{{ labelFor("navicat.inspectorSnippetsShort", "Snippets") }}</span>
          </button>
        </div>

        <div class="flex shrink-0 items-center gap-0.5">
          <button
            v-if="activeTableTarget"
            type="button"
            class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
            :title="labelFor('navicat.inspectorRefresh', 'Refresh')"
            @click="refreshInspector"
          >
            <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': loadingMeta || loadingDdl }" />
          </button>
          <button
            type="button"
            class="flex h-6 w-6 items-center justify-center rounded-[2px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]"
            :title="labelFor('navicat.inspectorCollapse', 'Collapse Inspector')"
            @click="setCollapsed(true)"
          >
            <ChevronRight class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <!-- Tab 1: Table / Connection Info -->
      <div v-if="activeInspectorTab === 'info'" class="min-h-0 flex-1 overflow-y-auto px-3 py-3 text-[12px]">
        <template v-if="activeTableTarget">
          <div class="flex items-start gap-2.5 pb-3 border-b border-[var(--navicat-border-subtle,var(--border))]">
            <NavicatIcons name="tables" :size="36" />
            <div class="min-w-0 flex-1">
              <div class="truncate font-semibold text-[13px] text-[var(--foreground)]" :title="activeTableTarget.tableName">
                {{ activeTableTarget.tableName }}
              </div>
              <div class="mt-0.5 text-[11px] text-[var(--muted-foreground)]">
                {{ labelFor("navicat.inspectorTable", "Table") }}
              </div>
            </div>
          </div>

          <div class="space-y-1.5 py-2.5 border-b border-[var(--navicat-border-subtle,var(--border))] text-[11px] text-[var(--muted-foreground)]">
            <div class="flex items-center gap-1.5 truncate">
              <Server class="h-3.5 w-3.5 shrink-0 text-[#29A85B]" />
              <span class="truncate text-[var(--foreground)]">{{ activeConnection?.name || activeTableTarget.connectionId }}</span>
            </div>
            <div class="flex items-center gap-1.5 truncate">
              <Database class="h-3.5 w-3.5 shrink-0 text-[#0078D7]" />
              <span class="truncate text-[var(--foreground)]">
                {{ activeTableTarget.schema ? `${activeTableTarget.database} / ${activeTableTarget.schema}` : activeTableTarget.database || "--" }}
              </span>
            </div>
          </div>

          <div v-if="loadingMeta && !stats" class="flex items-center gap-2 py-4 text-[11px] text-[var(--muted-foreground)]">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            <span>{{ labelFor("navicat.inspectorLoadingMeta", "Loading table metadata...") }}</span>
          </div>
          <dl v-else class="mt-2.5 space-y-2.5">
            <div v-for="row in infoRows" :key="row.label" class="leading-tight">
              <dt class="text-[11px] text-[var(--muted-foreground)]">{{ row.label }}</dt>
              <dd class="mt-0.5 break-all text-[12px] text-[var(--foreground)] select-text">{{ row.value }}</dd>
            </div>
          </dl>
        </template>

        <template v-else-if="activeConnection">
          <div class="flex items-start gap-2.5 pb-3 border-b border-[var(--navicat-border-subtle,var(--border))]">
            <NavicatIcons name="connection" :size="34" />
            <div class="min-w-0 flex-1">
              <div class="truncate font-semibold text-[13px] text-[var(--foreground)]">{{ activeConnection.name }}</div>
              <div class="mt-0.5 text-[11px] uppercase text-[var(--muted-foreground)]">{{ activeConnection.db_type }}</div>
            </div>
          </div>
          <dl class="mt-2.5 space-y-2.5">
            <div>
              <dt class="text-[11px] text-[var(--muted-foreground)]">{{ labelFor("navicat.host", "Host") }}</dt>
              <dd class="mt-0.5 break-all text-[12px] text-[var(--foreground)] select-text">
                {{ formatNavicatStatusEndpoint(activeConnection.host, undefined) !== "—" ? formatNavicatStatusEndpoint(activeConnection.host, undefined) : activeConnection.database || "--" }}
              </dd>
            </div>
            <div>
              <dt class="text-[11px] text-[var(--muted-foreground)]">{{ labelFor("navicat.inspectorPort", "Port") }}</dt>
              <dd class="mt-0.5 text-[12px] text-[var(--foreground)]">{{ activeConnection.port || "--" }}</dd>
            </div>
            <div>
              <dt class="text-[11px] text-[var(--muted-foreground)]">{{ labelFor("navicat.inspectorDefaultDatabase", "Database") }}</dt>
              <dd class="mt-0.5 break-all text-[12px] text-[var(--foreground)]">{{ activeTab?.database || activeConnection.database || "--" }}</dd>
            </div>
          </dl>
        </template>

        <div v-else class="flex h-full flex-col items-center justify-center gap-2 text-center text-[11px] text-[var(--muted-foreground)]">
          <Table2 class="h-6 w-6 opacity-40" />
          <p>{{ labelFor("navicat.inspectorEmptyState", "Open a table or query tab to inspect details") }}</p>
        </div>
      </div>

      <!-- Tab 2: Syntax-Highlighted & Formatted DDL Preview -->
      <div v-else-if="activeInspectorTab === 'ddl'" class="flex min-h-0 flex-1 flex-col bg-[var(--navicat-content-bg,var(--background))]">
        <div class="flex shrink-0 items-center justify-between gap-1 border-b border-[var(--navicat-border-subtle,var(--border))] bg-[var(--navicat-sidebar-bg,var(--sidebar))] px-2 py-1 text-[11px]">
          <span class="min-w-0 truncate font-medium text-[var(--muted-foreground)]" :title="`${activeTableTarget?.tableName} DDL`">
            {{ activeTableTarget?.tableName }}
          </span>
          <div class="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              class="inline-flex h-5 items-center gap-0.5 rounded-[2px] px-1.5 text-[11px] transition-colors"
              :class="ddlCompact ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)] font-medium' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
              :title="labelFor('navicat.inspectorCompactHint', 'Compact DDL (hide charset/storage clauses)')"
              @click="toggleDdlCompact"
            >
              <Minimize2 class="h-3 w-3" />
              <span>{{ labelFor("navicat.inspectorCompact", "Compact") }}</span>
            </button>
            <button
              type="button"
              class="inline-flex h-5 w-5 items-center justify-center rounded-[2px] transition-colors"
              :class="ddlWordWrap ? 'bg-[var(--navicat-selected-bg,var(--accent))] text-[var(--primary)]' : 'text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]'"
              :title="labelFor('navicat.inspectorWordWrap', 'Toggle Word Wrap')"
              @click="toggleDdlWordWrap"
            >
              <WrapText class="h-3 w-3" />
            </button>
            <button type="button" class="inline-flex h-5 items-center gap-0.5 rounded-[2px] px-1.5 text-[11px] text-[var(--muted-foreground)] hover:bg-[var(--navicat-hover-bg,var(--accent))] hover:text-[var(--foreground)]" :disabled="!formattedDdlText" @click="copyDdl">
              <Check v-if="ddlCopied" class="h-3 w-3 text-[#006746] dark:text-[#76DCAC]" />
              <Copy v-else class="h-3 w-3" />
              <span>{{ ddlCopied ? labelFor("navicat.inspectorCopied", "Copied") : labelFor("navicat.inspectorCopy", "Copy") }}</span>
            </button>
          </div>
        </div>
        <div class="min-h-0 flex-1 overflow-auto py-2">
          <div v-if="loadingDdl" class="flex items-center gap-2 px-3 py-2 text-[11px] text-[var(--muted-foreground)]">
            <Loader2 class="h-3.5 w-3.5 animate-spin" />
            <span>{{ labelFor("navicat.inspectorLoadingDdl", "Loading DDL...") }}</span>
          </div>
          <div v-else-if="highlightedDdlLines.length > 0" data-navicat-ddl-code class="font-mono text-[11.5px] leading-[1.6] select-text" :class="ddlWordWrap ? 'w-full' : 'w-max min-w-full'">
            <div v-for="(htmlLine, idx) in highlightedDdlLines" :key="idx" class="flex items-start px-2 hover:bg-[var(--navicat-hover-bg,var(--accent))]/45">
              <span class="mr-2.5 w-6 shrink-0 select-none text-right text-[10px] leading-[1.85] text-[var(--muted-foreground)]/60 tabular-nums">
                {{ idx + 1 }}
              </span>
              <code class="min-w-0 flex-1 font-mono" :class="ddlWordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'" v-html="htmlLine" />
            </div>
          </div>
          <p v-else class="px-3 py-2 text-[11px] text-[var(--muted-foreground)]">{{ labelFor("navicat.inspectorNoDdl", "No DDL available") }}</p>
        </div>
      </div>

      <!-- Tab 3: Columns list -->
      <div v-else-if="activeInspectorTab === 'columns'" class="min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--navicat-border-subtle,var(--border))]/50 text-[12px]">
        <div v-for="col in columns" :key="col.name" class="px-2.5 py-1.5 hover:bg-[var(--navicat-hover-bg,var(--accent))]">
          <div class="flex items-center gap-1.5">
            <KeyRound v-if="col.is_primary_key" class="h-3 w-3 shrink-0 text-amber-500" />
            <span class="truncate font-medium text-[var(--foreground)] select-text">{{ col.name }}</span>
            <span class="ml-auto shrink-0 font-mono text-[10px] text-[var(--muted-foreground)]">{{ col.data_type }}</span>
          </div>
          <div v-if="col.comment" class="mt-0.5 truncate text-[11px] text-[var(--muted-foreground)]" :title="col.comment">
            {{ col.comment }}
          </div>
        </div>
        <div v-if="!loadingMeta && columns.length === 0" class="px-3 py-4 text-center text-[11px] text-[var(--muted-foreground)]">
          {{ labelFor("navicat.inspectorNoColumns", "No columns found") }}
        </div>
      </div>

      <!-- Tab 4: SQL Snippets -->
      <div v-else class="flex min-h-0 flex-1 flex-col">
        <div class="min-h-0 flex-1 overflow-y-auto divide-y divide-[var(--navicat-border-subtle,var(--border))]/40">
          <button
            v-for="snippet in filteredSnippets"
            :key="snippet.id"
            type="button"
            class="flex w-full items-start gap-2 px-2.5 py-2 text-left transition-colors hover:bg-[var(--navicat-hover-bg,var(--accent))]"
            :title="labelFor('navicat.inspectorInsertSnippetHint', 'Click to insert into SQL editor')"
            @click="emit('insert-snippet', snippet.sql)"
          >
            <NavicatIcons name="snippet" :size="20" class="mt-0.5" />
            <div class="min-w-0 flex-1">
              <div class="flex items-baseline gap-1.5">
                <span class="truncate text-[12px] font-medium text-[var(--foreground)]">{{ snippet.title }}</span>
                <span class="shrink-0 text-[10px] text-[var(--muted-foreground)]">{{ snippet.category }}</span>
              </div>
              <p class="mt-0.5 line-clamp-2 text-[11px] leading-snug text-[var(--muted-foreground)]">
                {{ snippet.description }}
              </p>
            </div>
          </button>
        </div>

        <div class="shrink-0 border-t border-[var(--navicat-border-subtle,var(--border))] bg-[var(--navicat-menubar-bg,var(--dbx-chrome))] px-2 py-1.5">
          <div class="relative flex items-center">
            <Search class="pointer-events-none absolute left-2 h-3 w-3 text-[var(--muted-foreground)]" />
            <input
              v-model="snippetSearch"
              type="text"
              :placeholder="labelFor('navicat.inspectorSearchSnippets', 'Search snippets...')"
              class="h-6 w-full rounded-[2px] border border-[var(--navicat-border-subtle,var(--border))] bg-[var(--background)] pl-6 pr-6 text-[11px] text-[var(--foreground)] outline-none focus:border-[var(--primary)]"
            />
            <button v-if="snippetSearch" type="button" class="absolute right-1.5 text-[var(--muted-foreground)] hover:text-[var(--foreground)]" @click="snippetSearch = ''">
              <X class="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>
    </template>
  </aside>
</template>

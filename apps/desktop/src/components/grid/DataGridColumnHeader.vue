<script setup lang="ts">
import { computed, type CSSProperties, type HTMLAttributes } from "vue";
import { Copy, KeyRound, Hash, Highlighter, Filter } from "@lucide/vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { columnIndexColorClass, type ColumnIndexKind } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { useUiShell } from "@/composables/useUiShell";

const props = defineProps<{
  name: string;
  actualColumnIndex: number;
  visibleColumnIndex: number;
  selected?: boolean;
  searchMatch?: boolean;
  searchCurrentMatch?: boolean;
  dark?: boolean;
  frozen?: boolean;
  frozenSeparator?: boolean;
  tooltipDisabled?: boolean;
  columnType?: string;
  columnComment?: string;
  tooltipColumnType?: string;
  tooltipColumnComment?: string;
  /** `schema.table.column` of the column this result column came from, when known. */
  tooltipColumnSource?: string;
  columnNullability?: "nullable" | "required";
  showTypeLine?: boolean;
  showCommentLine?: boolean;
  typeClass?: HTMLAttributes["class"];
  dragClass?: HTMLAttributes["class"];
  columnStyle?: CSSProperties;
  copyColumnNameLabel: string;
  /** 与 nullableLabel 等同属「按条件渲染」的文案，未传时按钮 title 为空。 */
  copyColumnCommentLabel?: string;
  columnNameLabel: string;
  columnTypeLabel: string;
  columnCommentLabel: string;
  columnSourceLabel: string;
  nullableLabel?: string;
  yesLabel?: string;
  noLabel?: string;
  columnIndexLabel: string;
  columnPrimaryIndexLabel: string;
  columnUniqueIndexLabel: string;
  columnRegularIndexLabel: string;
  columnPrimaryIndexHint?: string;
  columnUniqueIndexHint?: string;
  columnRegularIndexHint?: string;
  /** 该列的索引类型，undefined 时不显示标识 */
  columnIndexKind?: ColumnIndexKind;
  /** 该列当前展示值应用了格式化规则。 */
  formatterActive?: boolean;
  formatterLabel?: string;
  /** 该列当前启用了重复值或空值高亮。 */
  highlightActive?: boolean;
  highlightLabel?: string;
  /** 该列存在生效中的结构化筛选规则（#14969）。 */
  filterActive?: boolean;
  filterLabel?: string;
  /** Resolved CSS background for a structural column color (primary key / NOT NULL); painted as an overlay under the content. */
  columnColor?: string;
}>();

function columnIndexText(kind: ColumnIndexKind): string {
  if (kind === "primary") return props.columnPrimaryIndexLabel;
  if (kind === "unique") return props.columnUniqueIndexLabel;
  if (kind === "index") return props.columnRegularIndexLabel;
  return "";
}

function columnIndexTooltip(kind: ColumnIndexKind): string {
  if (kind === "primary") return props.columnPrimaryIndexHint ?? props.columnPrimaryIndexLabel;
  if (kind === "unique") return props.columnUniqueIndexHint ?? props.columnUniqueIndexLabel;
  if (kind === "index") return props.columnRegularIndexHint ?? props.columnRegularIndexLabel;
  return "";
}

const { isNavicatShell } = useUiShell();
const navicatInlineComment = computed(() => (props.columnComment || props.tooltipColumnComment || "").trim());

const emit = defineEmits<{
  pointerdown: [event: PointerEvent];
  clickCapture: [event: MouseEvent];
  click: [event: MouseEvent];
  contextmenu: [event: MouseEvent];
  resizeStart: [event: MouseEvent];
  autoFit: [];
  copyName: [];
  copyComment: [];
}>();
</script>

<template>
  <div
    class="data-grid-header-cell shrink-0 px-2 py-1.5 border-r border-border whitespace-nowrap hover:bg-gray-200 dark:hover:bg-gray-800 select-none relative overflow-hidden"
    :class="[
      dark && 'data-grid-header-cell--dark',
      selected && 'data-grid-header-cell--selected',
      frozen && 'data-grid-header-cell--frozen',
      frozenSeparator && 'data-grid-header-cell--frozen-separator',
      searchMatch && 'data-grid-header-cell--search-match',
      searchCurrentMatch && 'data-grid-header-cell--search-current-match',
      dragClass,
    ]"
    :style="columnStyle"
    :data-grid-column-index="actualColumnIndex"
    :data-visible-col-index="visibleColumnIndex"
    :data-search-match="searchCurrentMatch ? 'current' : searchMatch ? 'match' : undefined"
    @pointerdown="emit('pointerdown', $event)"
    @click.capture="emit('clickCapture', $event)"
    @click="emit('click', $event)"
    @contextmenu="emit('contextmenu', $event)"
  >
    <!-- Column color tint: selection and search marks keep their own backgrounds, so the tint steps aside for them. -->
    <!-- The tint is a positioned overlay that paints above unpositioned blocks, so every content row after it must stay `relative`. -->
    <span v-if="columnColor && !selected && !searchMatch" data-column-color-tint aria-hidden="true" class="pointer-events-none absolute inset-0" :style="{ backgroundColor: columnColor }" />
    <span class="relative flex min-w-0 items-center gap-1 overflow-hidden">
      <!-- 索引标识：显示在列名左侧 -->
      <LightTooltip v-if="columnIndexKind && columnIndexKind !== 'none'" :text="columnIndexTooltip(columnIndexKind)" side="bottom" :side-offset="4" :delay="150" :disabled="tooltipDisabled">
        <span class="inline-flex shrink-0 cursor-help items-center justify-center">
          <KeyRound v-if="columnIndexKind === 'primary'" data-column-index-icon :data-index-kind="columnIndexKind" class="h-3 w-3" :class="columnIndexColorClass(columnIndexKind)" :aria-label="columnIndexTooltip(columnIndexKind)" />
          <Hash v-else data-column-index-icon :data-index-kind="columnIndexKind" class="h-3 w-3" :class="columnIndexColorClass(columnIndexKind)" :aria-label="columnIndexTooltip(columnIndexKind)" />
        </span>
      </LightTooltip>
      <LightTooltip :text="name" side="bottom" :side-offset="4" :disabled="tooltipDisabled" surface="popover" content-class="border border-border shadow-md">
        <span data-column-tooltip-trigger class="min-w-0 flex-1 truncate leading-4">{{ name }}</span>
        <template #content>
          <div class="dbx-column-info-tooltip grid min-w-56 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 px-3 py-2">
            <span class="text-muted-foreground">{{ columnNameLabel }}</span>
            <span class="flex min-w-0 items-center gap-2">
              <span class="min-w-0 flex-1 truncate font-mono">{{ name }}</span>
              <button data-column-header-copy-name type="button" class="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-accent hover:text-accent-foreground" :title="copyColumnNameLabel" @click.stop="emit('copyName')">
                <Copy class="h-3 w-3" />
              </button>
            </span>
            <template v-if="tooltipColumnType ?? columnType">
              <span class="text-muted-foreground">{{ columnTypeLabel }}</span>
              <span :class="typeClass">{{ tooltipColumnType ?? columnType }}</span>
            </template>
            <template v-if="tooltipColumnSource">
              <span class="text-muted-foreground">{{ columnSourceLabel }}</span>
              <span class="min-w-0 break-all font-mono">{{ tooltipColumnSource }}</span>
            </template>
            <template v-if="tooltipColumnComment ?? columnComment">
              <span class="text-muted-foreground">{{ columnCommentLabel }}</span>
              <span class="flex min-w-0 items-start gap-2">
                <span class="min-w-0 flex-1 break-words">{{ tooltipColumnComment ?? columnComment }}</span>
                <button data-column-header-copy-comment type="button" class="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-accent hover:text-accent-foreground" :title="copyColumnCommentLabel" @click.stop="emit('copyComment')">
                  <Copy class="h-3 w-3" />
                </button>
              </span>
            </template>
            <template v-if="columnNullability">
              <span class="text-muted-foreground">{{ nullableLabel }}</span>
              <span>{{ columnNullability === "nullable" ? yesLabel : noLabel }}</span>
            </template>
            <template v-if="columnIndexKind && columnIndexKind !== 'none'">
              <span class="text-muted-foreground">{{ columnIndexLabel }}</span>
              <span class="flex items-center gap-1">
                <KeyRound v-if="columnIndexKind === 'primary'" class="h-3 w-3" :class="columnIndexColorClass(columnIndexKind)" />
                <Hash v-else class="h-3 w-3" :class="columnIndexColorClass(columnIndexKind)" />
                <span :class="columnIndexColorClass(columnIndexKind)">{{ columnIndexText(columnIndexKind) }}</span>
              </span>
            </template>
          </div>
        </template>
      </LightTooltip>
      <span v-if="formatterActive" data-column-formatter-indicator class="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-violet-600 text-[10px] font-bold leading-none text-white shadow-sm dark:bg-violet-500" :title="formatterLabel" :aria-label="formatterLabel">F</span>
      <span v-if="highlightActive" data-column-highlight-indicator class="inline-flex h-4 w-4 shrink-0 items-center justify-center text-amber-500 dark:text-amber-400" :title="highlightLabel" :aria-label="highlightLabel">
        <Highlighter class="h-3 w-3" />
      </span>
      <span v-if="filterActive" data-column-filter-indicator class="inline-flex h-4 w-4 shrink-0 items-center justify-center text-sky-600 dark:text-sky-400" :title="filterLabel" :aria-label="filterLabel">
        <Filter class="h-3 w-3" />
      </span>
      <span data-column-header-actions class="contents"><slot name="actions" /></span>
    </span>

    <span v-if="showTypeLine || showCommentLine || (isNavicatShell && navicatInlineComment)" class="relative min-w-0" :class="isNavicatShell ? 'flex h-3.5 items-center gap-1 overflow-hidden' : 'block'">
      <span
        v-if="showTypeLine && (!isNavicatShell || columnType || !navicatInlineComment)"
        data-grid-header-type-line
        class="relative block text-[10px] font-normal leading-3.5"
        :class="[isNavicatShell ? (navicatInlineComment ? 'shrink-0 max-w-[65%] truncate' : 'min-w-0 flex-1 truncate') : 'h-3.5 truncate', typeClass, { invisible: !columnType }]"
        :title="columnType || undefined"
        :aria-hidden="columnType ? undefined : true"
        >{{ columnType }}</span
      >
      <span
        v-if="showCommentLine || (isNavicatShell && navicatInlineComment)"
        data-grid-header-comment-line
        class="relative block truncate text-[10px] font-normal text-muted-foreground"
        :class="[isNavicatShell ? 'min-w-0 flex-1 leading-3.5 opacity-85' : 'h-3 leading-3', { invisible: !(isNavicatShell ? navicatInlineComment : columnComment) }]"
        :title="(isNavicatShell ? navicatInlineComment : columnComment) || undefined"
        :aria-hidden="(isNavicatShell ? navicatInlineComment : columnComment) ? undefined : true"
        >{{ isNavicatShell ? navicatInlineComment : columnComment }}</span
      >
    </span>
    <div data-column-resize-handle class="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-primary/30" @mousedown.stop="emit('resizeStart', $event)" @click.stop.prevent @dblclick.stop="emit('autoFit')" />
  </div>
</template>

<style scoped>
.data-grid-header-cell {
  background-color: rgb(239, 239, 239);
}

.data-grid-header-cell--dark {
  background-color: rgb(32, 32, 34) !important;
}

.data-grid-header-cell--dark:hover {
  background-color: rgb(46, 47, 51) !important;
}

.data-grid-header-cell--selected {
  background-color: var(--data-grid-cell-selected-single-bg, rgb(191, 219, 254)) !important;
}

.data-grid-header-cell--dark.data-grid-header-cell--selected {
  background-color: var(--data-grid-cell-selected-single-bg, rgb(30, 64, 96)) !important;
  color: rgb(244, 244, 245) !important;
}

.data-grid-header-cell--frozen {
  background-color: rgb(220, 225, 232) !important;
}

.data-grid-header-cell--frozen-separator {
  border-right: 2px solid rgb(100, 116, 139) !important;
}

.data-grid-header-cell--dark.data-grid-header-cell--frozen {
  background-color: rgb(40, 42, 48) !important;
}

.data-grid-header-cell--dark.data-grid-header-cell--frozen-separator {
  border-right: 2px solid rgb(100, 116, 139) !important;
}

.data-grid-header-cell--search-match {
  background-color: var(--data-grid-cell-search-bg, rgb(253, 245, 184)) !important;
  box-shadow: inset 0 0 0 1px rgba(234, 179, 8, 0.45);
}

.data-grid-header-cell--dark.data-grid-header-cell--search-match {
  background-color: var(--data-grid-cell-search-bg, rgb(72, 57, 8)) !important;
  box-shadow: inset 0 0 0 1px rgba(239, 177, 0, 0.45);
}

.data-grid-header-cell--search-current-match {
  background-color: var(--data-grid-cell-current-search-bg, rgb(254, 240, 138)) !important;
  box-shadow: inset 0 0 0 2px var(--data-grid-cell-current-search-border, rgba(234, 179, 8, 0.9));
}

.data-grid-header-cell--dark.data-grid-header-cell--search-current-match {
  background-color: var(--data-grid-cell-current-search-bg, rgb(116, 87, 0)) !important;
  box-shadow: inset 0 0 0 2px var(--data-grid-cell-current-search-border, rgb(239, 177, 0));
  color: rgb(254, 249, 195);
}
</style>

<style>
html.dbx-legacy-webview [data-column-header-copy-name]:hover {
  background-color: rgba(255, 255, 255, 0.1);
}

html.dbx-legacy-webview.dark [data-column-header-copy-name]:hover {
  background-color: rgba(0, 0, 0, 0.1);
}
</style>

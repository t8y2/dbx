<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { computed } from "vue";
import { Handle, Position } from "@vue-flow/core";
import { Table2, KeyRound, Link2, ChevronDown, ChevronUp } from "@lucide/vue";
import { Badge } from "@/components/ui/badge";
import type { DiagramTable, DiagramRelationship } from "@/lib/diagram/erDiagram";
import { isDraftTable } from "@/lib/diagram/erDiagram";
import type { InferredRelationship } from "@/types/diagram";
import { useLayerStore } from "@/lib/diagram/layer-store";
import { selfRelationshipColumnHandle } from "@/lib/diagram/vue-flow-adapter";
import { CARD_WIDTH, COLUMN_TYPE_WIDTH, COLUMN_NAME_MAX_CHARS, COLUMN_TYPE_MAX_CHARS, TABLE_NAME_MAX_CHARS, EDGE_HANDLE_OUTSET, diagramCardColumns } from "@/lib/diagram/diagram-constants";

const layerStore = useLayerStore();

const props = defineProps<{
  data: {
    table: DiagramTable;
    relationships?: (DiagramRelationship | InferredRelationship)[];
    isMultiSchema?: boolean;
    selfReferenceColumns?: Set<string>;
    fieldsExpanded?: boolean;
    toggleFields?: () => void;
    fieldsToggleLabel?: string;
  };
  selected?: boolean;
}>();
const emit = defineEmits<{
  (e: "dblclick", event: MouseEvent): void;
}>();

const isDraft = computed(() => isDraftTable(props.data.table));
const columns = computed(() => diagramCardColumns(props.data.table, !props.data.toggleFields || !!props.data.fieldsExpanded));

/** Comments are optional metadata; blank/whitespace-only values render nothing. */
function commentText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function isForeignKeyColumn(table: DiagramTable, columnName: string): boolean {
  return table.foreignKeys.some((fk) => fk.column === columnName);
}

function isRelationshipColumn(table: DiagramTable, columnName: string): boolean {
  if (!props.data.relationships) return false;
  const tableId = props.data.isMultiSchema && table.schema ? `${table.schema}.${table.name}` : table.name;
  return props.data.relationships.some(
    (relationship) => ((relationship.sourceTable === tableId || relationship.sourceTable === table.name) && relationship.sourceColumn === columnName) || ((relationship.targetTable === tableId || relationship.targetTable === table.name) && relationship.targetColumn === columnName),
  );
}

function truncateLabel(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

const tableIdentifier = computed(() => (props.data.isMultiSchema && props.data.table.schema ? `${props.data.table.schema}.${props.data.table.name}` : props.data.table.name));

const layerColor = computed(() => layerStore.getLayerColor(tableIdentifier.value) || layerStore.getLayerColor(props.data.table.name));

const handleOffsetStyle = computed(() =>
  EDGE_HANDLE_OUTSET > 0
    ? {
        left: { left: `-${EDGE_HANDLE_OUTSET}px` },
        right: { right: `-${EDGE_HANDLE_OUTSET}px` },
        top: { top: `-${EDGE_HANDLE_OUTSET}px` },
        bottom: { bottom: `-${EDGE_HANDLE_OUTSET}px` },
      }
    : { left: undefined, right: undefined, top: undefined, bottom: undefined },
);
</script>

<template>
  <div class="relative rounded-md border bg-background shadow-sm" :class="selected ? 'border-primary ring-1 ring-primary/30' : 'border-border'" :style="{ width: `${CARD_WIDTH}px`, borderLeft: `3px solid ${layerColor}` }" @dblclick.stop="emit('dblclick', $event)">
    <Handle id="left" type="source" :position="Position.Left" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.left" />
    <Handle id="left-target" type="target" :position="Position.Left" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.left" />
    <Handle id="right" type="source" :position="Position.Right" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.right" />
    <Handle id="right-target" type="target" :position="Position.Right" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.right" />
    <Handle id="top" type="source" :position="Position.Top" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.top" />
    <Handle id="top-target" type="target" :position="Position.Top" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.top" />
    <Handle id="bottom" type="source" :position="Position.Bottom" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.bottom" />
    <Handle id="bottom-target" type="target" :position="Position.Bottom" class="!h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0" :style="handleOffsetStyle.bottom" />
    <div class="overflow-hidden rounded-[inherit]">
      <div class="flex h-11 cursor-grab items-center gap-2 border-b bg-muted/40 px-3 active:cursor-grabbing">
        <Table2 class="h-4 w-4 shrink-0 text-muted-foreground" />
        <div class="min-w-0 flex-1 flex flex-col justify-center">
          <span v-if="data.isMultiSchema && data.table.schema" class="truncate text-[10px] text-muted-foreground font-mono leading-none mb-0.5" v-app-tooltip="data.table.schema">
            {{ data.table.schema }}
          </span>
          <span class="min-w-0 truncate text-sm font-medium leading-tight" v-app-tooltip="data.isMultiSchema && data.table.schema ? `${data.table.schema}.${data.table.name}` : data.table.name">
            {{ truncateLabel(data.table.name, TABLE_NAME_MAX_CHARS) }}
          </span>
        </div>
        <Badge v-if="isDraft" variant="outline" class="h-5 shrink-0 px-1.5 text-[10px] border-amber-500/50 text-amber-700 dark:text-amber-400">Draft</Badge>
        <Badge variant="outline" class="h-5 px-1.5 text-[10px]">{{ columns.total }}</Badge>
      </div>
      <div v-if="commentText(data.table.comment)" class="flex h-4 items-center gap-1.5 border-b border-border/40 bg-muted/20 px-3">
        <span class="min-w-0 flex-1 truncate text-[10px] leading-none text-muted-foreground" v-app-tooltip="commentText(data.table.comment)">{{ commentText(data.table.comment) }}</span>
      </div>
      <div>
        <div v-for="column in columns.rows" :key="column.name" class="border-b border-border/40 last:border-b-0">
          <div class="relative flex h-6 min-w-0 items-center gap-1.5 px-3 text-xs">
            <template v-if="data.selfReferenceColumns?.has(column.name)">
              <Handle
                v-for="type in ['source', 'target'] as const"
                :id="selfRelationshipColumnHandle(column.name, type)"
                :key="type"
                :type="type"
                :position="Position.Right"
                :connectable="false"
                class="!pointer-events-none !h-2 !w-2 !min-h-0 !min-w-0 !border-0 !bg-transparent !opacity-0"
                :style="handleOffsetStyle.right"
              />
            </template>
            <KeyRound v-if="column.is_primary_key" class="h-3 w-3 shrink-0 text-amber-500" />
            <Link2 v-else-if="isForeignKeyColumn(data.table, column.name)" class="h-3 w-3 shrink-0 text-primary" />
            <Link2 v-else-if="isRelationshipColumn(data.table, column.name)" class="h-3 w-3 shrink-0 text-muted-foreground" />
            <span v-else class="h-3 w-3 shrink-0" />
            <span class="min-w-0 flex-1 truncate font-mono" v-app-tooltip="column.name">
              {{ truncateLabel(column.name, COLUMN_NAME_MAX_CHARS) }}
            </span>
            <span class="shrink-0 truncate text-right text-[10px] text-muted-foreground" :style="{ width: `${COLUMN_TYPE_WIDTH}px` }" v-app-tooltip="column.data_type">
              {{ truncateLabel(column.data_type, COLUMN_TYPE_MAX_CHARS) }}
            </span>
          </div>
          <div v-if="commentText(column.comment)" class="flex h-4 items-center pb-0.5 pl-[18px] pr-3">
            <span class="min-w-0 flex-1 truncate text-[10px] leading-none text-muted-foreground" v-app-tooltip="commentText(column.comment)">{{ commentText(column.comment) }}</span>
          </div>
        </div>
        <button v-if="data.toggleFields && columns.canToggle" type="button" class="nodrag nopan flex h-6 w-full items-center justify-center gap-1 border-t text-xs text-muted-foreground hover:bg-accent" :aria-expanded="!!data.fieldsExpanded" @click.stop="data.toggleFields()" @dblclick.stop>
          <component :is="data.fieldsExpanded ? ChevronUp : ChevronDown" class="h-3.5 w-3.5" />
          {{ data.fieldsToggleLabel }}
        </button>
      </div>
    </div>
  </div>
</template>

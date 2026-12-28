<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { ChevronDown, ChevronUp, ChevronsDown, ChevronsUp, ClipboardCopy, Copy, Search, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import JsonTree from "@/components/common/JsonTree.vue";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { countJsonTreeNodes, createJsonTreeRoot, parseJsonPointer, type JsonTreeEditPart, type JsonTreeNode } from "@/lib/common/jsonTree";
import { findJsonTreeMatches, type JsonTreeSearchMatch } from "@/lib/common/jsonTreeSearch";
import { nextTextContentSearchMatchIndex, textContentSearchStatus } from "@/lib/common/textContentSearch";
import { copyToClipboard } from "@/lib/common/clipboard";
import { useToast } from "@/composables/useToast";

const props = withDefaults(
  defineProps<{
    value: unknown;
    searchable?: boolean;
    copyable?: boolean;
    /** Show the full-document copy button in the toolbar; node copy in the context menu follows `copyable`. */
    copyButton?: boolean;
    initialExpandedDepth?: number;
    /** Inline editing hooks for object keys and scalar values; omit to keep the tree read-only. */
    editText?: (node: JsonTreeNode, part: JsonTreeEditPart) => string;
    canEdit?: (node: JsonTreeNode, part: JsonTreeEditPart) => boolean;
    /** Node context menu entries in addition to the built-in copy actions. */
    contextMenuItems?: (node: JsonTreeNode) => ContextMenuItem[];
  }>(),
  {
    searchable: true,
    copyable: true,
    copyButton: true,
    initialExpandedDepth: 2,
    editText: undefined,
    canEdit: undefined,
    contextMenuItems: undefined,
  },
);

const emit = defineEmits<{
  "edit-commit": [node: JsonTreeNode, part: JsonTreeEditPart, text: string];
}>();

const { t } = useI18n();
const { toast } = useToast();
const treeRef = ref<InstanceType<typeof JsonTree>>();
const searchInputRef = ref<InstanceType<typeof Input>>();
const query = ref("");
const activeMatchIndex = ref(0);

/** Flattened row ceiling: beyond this, "expand all" would lock the browser instead of helping. */
const MAX_EXPANDED_ROWS = 20_000;
const contextNode = ref<JsonTreeNode | null>(null);
const totalNodeCount = computed(() => countJsonTreeNodes(createJsonTreeRoot(props.value), MAX_EXPANDED_ROWS + 1));
const expandAllDisabled = computed(() => totalNodeCount.value > MAX_EXPANDED_ROWS);

const matches = computed<JsonTreeSearchMatch[]>(() => (props.searchable && query.value.trim() ? findJsonTreeMatches(props.value, query.value.trim()) : []));
const status = computed(() => textContentSearchStatus(activeMatchIndex.value, matches.value.length));

watch(matches, () => {
  activeMatchIndex.value = 0;
});

watch(query, () => {
  activeMatchIndex.value = 0;
});

function treeSearchInput() {
  return searchInputRef.value?.$el as HTMLInputElement | undefined;
}

function moveMatch(delta: -1 | 1) {
  if (matches.value.length === 0) return;
  activeMatchIndex.value = nextTextContentSearchMatchIndex(activeMatchIndex.value, delta, matches.value.length);
}

function clearSearch() {
  query.value = "";
  treeSearchInput()?.focus();
}

function focusSearch(): boolean {
  if (!props.searchable) return false;
  void nextTick(() => treeSearchInput()?.focus());
  return true;
}

function expandAll() {
  if (expandAllDisabled.value) return;
  treeRef.value?.expandAll();
}

async function copyText(text: string) {
  try {
    if (!text) return;
    await copyToClipboard(text);
    toast(t("grid.copied"), 1500);
  } catch (error: unknown) {
    toast(t("grid.copyFailed", { message: error instanceof Error ? error.message : String(error) }), 3000);
  }
}

async function copyValue() {
  await copyText(JSON.stringify(props.value, null, 2) ?? "");
}

function nodeValueText(node: JsonTreeNode): string {
  if (node.value !== null && typeof node.value === "object") return JSON.stringify(node.value, null, 2) ?? "";
  return node.value === undefined ? "" : JSON.stringify(node.value);
}

function nodeCopyItems(node: JsonTreeNode): ContextMenuItem[] {
  if (node.parentKind === "root") return [{ label: t("grid.jsonTreeCopyNode"), icon: ClipboardCopy, action: () => void copyValue() }];
  const segments = parseJsonPointer(node.path);
  const key = segments[segments.length - 1] ?? "";
  return [{ label: t("grid.jsonTreeCopyNode"), icon: ClipboardCopy, action: () => void copyText(nodeValueText(node)) }, ...(node.parentKind === "array" ? [] : [{ label: t("grid.jsonTreeCopyKey"), icon: Copy, action: () => void copyText(key) }])];
}

function contextMenuItemsFor(node: JsonTreeNode): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  if (props.contextMenuItems) items.push(...props.contextMenuItems(node));
  if (props.copyable) {
    if (items.length > 0) items.push({ label: "", separator: true });
    items.push(...nodeCopyItems(node));
  }
  return items;
}

function onNodeContextMenu(event: MouseEvent, node: JsonTreeNode, openContextMenu: (event: MouseEvent, itemsOverride?: ContextMenuItem[]) => void) {
  contextNode.value = node;
  const items = contextMenuItemsFor(node);
  if (items.length === 0) return;
  openContextMenu(event, items);
}

const contextMenuEntries = computed<ContextMenuItem[]>(() => (contextNode.value ? contextMenuItemsFor(contextNode.value) : []));

defineExpose({ focusSearch, expandAll, collapseAll: () => treeRef.value?.collapseAll() });
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 select-text flex-col" data-json-tree-viewer>
    <div v-if="searchable || copyButton" class="flex h-8 shrink-0 items-center gap-1 border-b bg-muted/20 px-2 select-none">
      <div v-if="searchable" class="relative flex min-w-0 flex-1 items-center">
        <Search class="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
        <Input ref="searchInputRef" v-model="query" class="h-6 w-full min-w-0 pr-7 pl-7 text-xs" :placeholder="t('grid.jsonTreeSearch')" :aria-label="t('grid.jsonTreeSearch')" @keydown.enter.prevent="moveMatch($event.shiftKey ? -1 : 1)" />
        <button v-if="query" type="button" class="absolute right-1.5 flex h-4 w-4 items-center justify-center text-muted-foreground hover:text-foreground" :aria-label="t('grid.jsonTreeClearSearch')" @click="clearSearch">
          <X class="h-3 w-3" />
        </button>
      </div>
      <span v-if="searchable && query.trim()" class="min-w-12 shrink-0 text-center text-[11px] tabular-nums text-muted-foreground" data-json-tree-search-status>
        {{ matches.length === 0 ? t("grid.jsonTreeNoMatch") : status }}
      </span>
      <span v-if="!searchable && copyButton" class="flex-1" />
      <Button v-if="searchable" variant="ghost" size="icon" class="h-5 w-5 shrink-0" :disabled="matches.length === 0" :title="t('grid.jsonTreePreviousMatch')" :aria-label="t('grid.jsonTreePreviousMatch')" @click="moveMatch(-1)">
        <ChevronUp class="h-3 w-3" />
      </Button>
      <Button v-if="searchable" variant="ghost" size="icon" class="h-5 w-5 shrink-0" :disabled="matches.length === 0" :title="t('grid.jsonTreeNextMatch')" :aria-label="t('grid.jsonTreeNextMatch')" @click="moveMatch(1)">
        <ChevronDown class="h-3 w-3" />
      </Button>
      <span v-if="searchable" class="mx-0.5 h-4 w-px shrink-0 bg-border" />
      <Button variant="ghost" size="icon" class="h-5 w-5 shrink-0" :disabled="expandAllDisabled" :title="expandAllDisabled ? t('grid.jsonTreeExpandAllTooLarge', { count: MAX_EXPANDED_ROWS }) : t('grid.jsonTreeExpandAll')" :aria-label="t('grid.jsonTreeExpandAll')" @click="expandAll">
        <ChevronsUp class="h-3 w-3" />
      </Button>
      <Button variant="ghost" size="icon" class="h-5 w-5 shrink-0" :title="t('grid.jsonTreeCollapseAll')" :aria-label="t('grid.jsonTreeCollapseAll')" @click="treeRef?.collapseAll()">
        <ChevronsDown class="h-3 w-3" />
      </Button>
      <Button v-if="copyButton" variant="ghost" size="icon" class="h-5 w-5 shrink-0" :title="t('grid.copyJson')" :aria-label="t('grid.copyJson')" @click="copyValue">
        <Copy class="h-3 w-3" />
      </Button>
    </div>
    <div class="min-h-0 flex-1 overflow-hidden">
      <CustomContextMenu :items="contextMenuEntries" v-slot="{ onContextMenu }">
        <JsonTree
          ref="treeRef"
          :value="value"
          :initial-expanded-depth="initialExpandedDepth"
          :max-visible-nodes="MAX_EXPANDED_ROWS"
          :search-matches="matches"
          :active-search-index="activeMatchIndex"
          :edit-text="editText"
          :can-edit="canEdit"
          virtualized
          @edit-commit="(node, part, text) => emit('edit-commit', node, part, text)"
          @node-contextmenu="(node, event) => onNodeContextMenu(event, node, onContextMenu)"
        />
      </CustomContextMenu>
    </div>
  </div>
</template>

<style scoped>
:deep(.document-search-match) {
  border-radius: 2px;
  background: #fde68a;
  color: inherit;
  padding: 0;
}

:deep(.document-search-match-active) {
  background: #f59e0b;
  color: #111827;
  outline: 1px solid #d97706;
}

:global(.dark) :deep(.document-search-match) {
  background: #854d0e;
}

:global(.dark) :deep(.document-search-match-active) {
  background: #fbbf24;
  color: #111827;
}
</style>

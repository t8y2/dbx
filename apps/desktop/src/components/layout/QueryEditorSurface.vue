<script setup lang="ts">
import { computed, onActivated, onDeactivated, provide, ref } from "vue";
import { QUERY_SEARCH_EDITOR_ACTIVE } from "@/composables/useQuerySearchScope";
import ContentArea from "./ContentArea.vue";
import { createContentSurfaceEventForwarders } from "@/lib/tabs/contentSurfaceEvents";
import type { ContentAreaSurfaceEmits, ContentAreaSurfaceProps, QueryEditorSurfaceHandle, StatementRange } from "./querySurfaces";
import type { AiConversationBinding } from "@/lib/ai/aiConversationBinding";
import type { TableInfoTab } from "@/types/database";

const props = defineProps<ContentAreaSurfaceProps & { autoFocus?: boolean; showResults?: boolean }>();
const emit = defineEmits<ContentAreaSurfaceEmits & { openResultFullscreen: [button: HTMLElement] }>();
const surfaceProps = computed<ContentAreaSurfaceProps>(() => ({
  activeTab: props.activeTab,
  activeConnection: props.activeConnection,
  hasExecutableSql: props.hasExecutableSql,
  activeOutputView: props.activeOutputView,
  formatSqlRequest: props.formatSqlRequest,
  compressSqlRequest: props.compressSqlRequest,
  keywordCaseRequest: props.keywordCaseRequest,
  blockDangerousRedisCommands: props.blockDangerousRedisCommands,
}));
const contentEmits = createContentSurfaceEventForwarders(emit);
const bindings = computed(() => ({ ...surfaceProps.value, ...contentEmits }));
const contentAreaRef = ref<InstanceType<typeof ContentArea> | null>(null);
// The async editor may finish mounting while this cached surface is inactive.
const searchEditorActive = ref(false);
provide(QUERY_SEARCH_EDITOR_ACTIVE, searchEditorActive);
onActivated(() => (searchEditorActive.value = true));
onDeactivated(() => (searchEditorActive.value = false));

defineExpose<QueryEditorSurfaceHandle>({
  copyActiveResult: (isValid) => contentAreaRef.value?.copyActiveResult(isValid) ?? false,
  focusResultGrid: () => contentAreaRef.value?.focusResultGrid() ?? false,
  cancelResultGridFocus: () => contentAreaRef.value?.cancelResultGridFocus(),
  focusSqlEditor: () => contentAreaRef.value?.focusSqlEditor() ?? false,
  focusSearch: (target: Element | null = null) => contentAreaRef.value?.focusSearch(target) ?? false,
  focusWhere: () => contentAreaRef.value?.focusWhere() ?? false,
  openGoToColumn: () => contentAreaRef.value?.openGoToColumn() ?? false,
  openTableStructureEditor: (initialTab?: TableInfoTab) => contentAreaRef.value?.openTableStructureEditor?.(initialTab) ?? false,
  refreshData: () => contentAreaRef.value?.refreshData() ?? false,
  toggleResultsPane: () => contentAreaRef.value?.toggleResultsPane() ?? false,
  refreshQueryEditorCompletionCache: () => contentAreaRef.value?.refreshQueryEditorCompletionCache() ?? false,
  handleModRTarget: (target: Element) => contentAreaRef.value?.handleModRTarget(target) ?? false,
  requestQueryEditorExecute: () => contentAreaRef.value?.requestQueryEditorExecute() ?? false,
  requestQueryEditorExecuteAll: () => contentAreaRef.value?.requestQueryEditorExecuteAll() ?? false,
  captureQueryEditorExecutionSnapshot: () => contentAreaRef.value?.captureQueryEditorExecutionSnapshot(),
  requestQueryEditorExecuteInNewResultTab: () => contentAreaRef.value?.requestQueryEditorExecuteInNewResultTab() ?? false,
  requestQueryEditorPreviewChanges: (stackSql?: string) => Promise.resolve(contentAreaRef.value?.requestQueryEditorPreviewChanges(stackSql) ?? false),
  shouldBlockQueryEditorExecutionShortcut: (event: KeyboardEvent) => contentAreaRef.value?.shouldBlockQueryEditorExecutionShortcut(event) ?? false,
  cancelQueryEditorExecutionViewport: (requestId: number) => contentAreaRef.value?.cancelQueryEditorExecutionViewport(requestId) ?? false,
  acceptQueryEditorExecutionViewport: (requestId: number) => contentAreaRef.value?.acceptQueryEditorExecutionViewport(requestId) ?? false,
  pasteClipboardAsSqlInCondition: () => contentAreaRef.value?.pasteClipboardAsSqlInCondition() ?? Promise.resolve(false),
  applyTableStructureChanges: () => contentAreaRef.value?.applyTableStructureChanges() ?? Promise.resolve(false),
  insertRedisCommand: (command: string, target: AiConversationBinding) => contentAreaRef.value?.insertRedisCommand(command, target) ?? Promise.resolve(false),
  executeRedisCommand: (command: string, target: AiConversationBinding) => contentAreaRef.value?.executeRedisCommand(command, target) ?? Promise.resolve(false),
  isRedisConsoleReady: (target: AiConversationBinding) => contentAreaRef.value?.isRedisConsoleReady(target) ?? false,
  previewStatementRange: (range: StatementRange | null) => contentAreaRef.value?.previewStatementRange(range) ?? false,
  focusStatementRange: (range: StatementRange | null) => contentAreaRef.value?.focusStatementRange(range) ?? false,
  focusErrorPosition: (offset: number) => contentAreaRef.value?.focusErrorPosition(offset) ?? false,
  foldAll: () => contentAreaRef.value?.foldAll() ?? false,
  toggleLineComment: () => contentAreaRef.value?.toggleLineComment() ?? false,
  unfoldAll: () => contentAreaRef.value?.unfoldAll() ?? false,
});
</script>

<template>
  <ContentArea ref="contentAreaRef" v-bind="bindings" :editor-only="!props.showResults" :auto-focus="props.autoFocus" @toggle-result-fullscreen="emit('openResultFullscreen', $event)" />
</template>

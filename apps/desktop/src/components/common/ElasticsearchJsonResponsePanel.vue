<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Code2, Copy, Search } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import TextContentSearchBar from "@/components/common/TextContentSearchBar.vue";
import RedisJsonEditor from "@/components/redis/RedisJsonEditor.vue";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { formatJsonSource, stringifyJsonPreservingLargeNumbers } from "@/lib/common/safeJsonFormat";
import { elasticsearchDocumentHitsFromBody, type ElasticsearchDocumentHit } from "@/lib/elasticsearch/elasticsearchDocumentHits";
import { TEXT_CONTENT_SEARCH_MATCH_LIMIT, canFullHighlightTextContent, findTextContentMatches, nextTextContentSearchMatchIndex, renderTextContentMatchesHtml, textContentSearchStatus, type TextContentMatch } from "@/lib/common/textContentSearch";

type ResponseView = "raw" | "json" | "document";

const props = withDefaults(
  defineProps<{
    status: number;
    body: string;
    /** When true, render a "Table" button to switch back to the grid view. */
    canShowTable?: boolean;
    /** Controlled view; omit it to let the panel own the raw/json/document switch. */
    view?: ResponseView;
    /** Hide the built-in view switch when a result toolbar drives the view. */
    hideViewSwitch?: boolean;
    /** Pagination is offered only when the caller can re-run the query for it. */
    canPaginate?: boolean;
    pageOffset?: number;
    pageLimit?: number;
    loading?: boolean;
  }>(),
  { loading: false, canPaginate: false, pageOffset: 0, pageLimit: 0 },
);

const emit = defineEmits<{
  showTable: [];
  paginate: [offset: number, limit: number];
  "update:view": [view: ResponseView];
}>();

const { t } = useI18n();
const { toast } = useToast();

const internalView = ref<ResponseView>("json");
const responseView = computed<ResponseView>(() => props.view ?? internalView.value);
const responsePanelRef = ref<HTMLElement>();
const rawPreRef = ref<HTMLPreElement>();
const jsonEditorRef = ref<{ openSearch: () => boolean }>();
const listRef = ref<HTMLElement>();
const responseSearchBarRef = ref<{ focusInput: (select?: boolean) => void }>();
const responseSearchOpen = ref(false);
const responseSearchQuery = ref("");
const responseSearchMatchIndex = ref(0);
const responseSearchHasNavigated = ref(false);
const filterQuery = ref("");

const formattedBody = computed(() => {
  try {
    // Match Redis JSON rendering: a lossless, read-only CodeMirror JSON view.
    return { valid: true, text: formatJsonSource(props.body, 2) };
  } catch {
    return { valid: false, text: "" };
  }
});
// The same parser gates the Kibana-style document view in the result area, so
// both surfaces agree on which response bodies carry documents.
const documentHits = computed<ElasticsearchDocumentHit[]>(() => elasticsearchDocumentHitsFromBody(props.body));
const selectedIndex = ref(0);
const filteredDocuments = computed(() => {
  const needle = filterQuery.value.trim().toLowerCase();
  if (!needle) return documentHits.value.map((document, index) => ({ document, index }));
  return documentHits.value.flatMap((document, index) => {
    const matchesLabel = document.label.toLowerCase().includes(needle);
    const matchesIndex = (document.index ?? "").toLowerCase().includes(needle);
    return matchesLabel || matchesIndex ? [{ document, index }] : [];
  });
});
// Only the visible (filtered) documents may back the detail pane, so a
// selection that the filter hid can never keep showing or copying a stale hit.
const selectedDocument = computed(() => filteredDocuments.value.find((entry) => entry.index === selectedIndex.value)?.document);
// Keep raw records and stringify only the selected hit, so a large hit list
// does not hold a formatted copy of every document in memory at once.
const selectedDocumentText = computed(() => (selectedDocument.value ? stringifyJsonPreservingLargeNumbers(selectedDocument.value.record, 2) : ""));

const statusClass = computed(() => {
  if (props.status >= 500) return "border-destructive/40 bg-destructive/10 text-destructive";
  if (props.status >= 400) return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  if (props.status >= 300) return "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300";
  return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
});

const statusLabel = computed(() => `HTTP ${props.status}`);
const rawSearchMatches = computed(() => findTextContentMatches(props.body, responseSearchQuery.value));
const responseSearchActiveIndex = computed(() => {
  const count = rawSearchMatches.value.length;
  if (count === 0) return 0;
  return Math.min(responseSearchMatchIndex.value, count - 1);
});
const responseSearchLimited = computed(() => rawSearchMatches.value.length >= TEXT_CONTENT_SEARCH_MATCH_LIMIT);
const responseSearchStatus = computed(() => textContentSearchStatus(responseSearchActiveIndex.value, rawSearchMatches.value.length, responseSearchLimited.value));
const canHighlightRawSearch = computed(() => responseSearchOpen.value && Boolean(responseSearchQuery.value) && canFullHighlightTextContent(props.body.length));
const highlightedRawResponse = computed(() => renderTextContentMatchesHtml(props.body, rawSearchMatches.value, { activeMatchIndex: responseSearchActiveIndex.value }));

const pageStart = computed(() => (documentHits.value.length === 0 ? 0 : props.pageOffset + 1));
const pageEnd = computed(() => props.pageOffset + documentHits.value.length);
const canGoPrevious = computed(() => props.canPaginate && props.pageOffset > 0 && !props.loading);
const canGoNext = computed(() => props.canPaginate && props.pageLimit > 0 && documentHits.value.length >= props.pageLimit && !props.loading);
const pageRangeLabel = computed(() => t("esResult.range", { start: pageStart.value, end: pageEnd.value }));

watch(
  () => props.body,
  () => {
    resetResponseSearch();
    filterQuery.value = "";
    selectedIndex.value = documentHits.value.length > 0 ? 0 : -1;
    if (props.view === undefined) internalView.value = documentHits.value.length > 0 ? "document" : formattedBody.value.valid ? "json" : "raw";
  },
  { immediate: true },
);
// Keep the detail pane in sync with the visible list: when the selection is
// filtered out, move to the first match (or clear the detail when none match).
watch(filterQuery, () => {
  if (filteredDocuments.value.some((entry) => entry.index === selectedIndex.value)) return;
  selectedIndex.value = filteredDocuments.value[0]?.index ?? -1;
});
// A new page (or a new result set) must not keep pointing at a stale index.
watch(
  () => props.pageOffset,
  () => {
    selectedIndex.value = filteredDocuments.value[0]?.index ?? -1;
  },
);

watch(responseSearchQuery, () => {
  responseSearchMatchIndex.value = 0;
  responseSearchHasNavigated.value = false;
  if (responseSearchOpen.value) void scrollResponseSearchMatchIntoView();
});

async function copyResponse() {
  const text = responseView.value === "document" ? selectedDocumentText.value : props.body;
  if (!text) return;
  try {
    await copyToClipboard(text);
    toast(t("grid.copied"), 2000);
  } catch (error: any) {
    toast(t("grid.copyFailed", { message: error?.message || String(error) }), 5000);
  }
}

function handleResponsePanelPointerDown() {
  // The read-only editor manages its own focus. The plain raw response needs a
  // focus target so the global Cmd/Ctrl+F shortcut can be routed here.
  if (responseView.value === "raw") responsePanelRef.value?.focus({ preventScroll: true });
}

function focusSearch(): boolean {
  if (!responsePanelRef.value?.contains(document.activeElement)) return false;

  if (responseView.value !== "raw") {
    void nextTick(() => jsonEditorRef.value?.openSearch());
    return true;
  }

  responseSearchOpen.value = true;
  responseSearchHasNavigated.value = false;
  void nextTick(() => responseSearchBarRef.value?.focusInput(true));
  return true;
}

function resetResponseSearch(restoreFocus = false) {
  const wasOpen = responseSearchOpen.value;
  responseSearchOpen.value = false;
  responseSearchQuery.value = "";
  responseSearchMatchIndex.value = 0;
  responseSearchHasNavigated.value = false;
  // Resetting after a new response or a view switch must not steal focus.
  if (restoreFocus && wasOpen) void nextTick(() => responsePanelRef.value?.focus({ preventScroll: true }));
}

function closeResponseSearch() {
  resetResponseSearch(true);
}

function switchResponseView(view: ResponseView) {
  if (view === "document" && !documentHits.value.length) return;
  if (responseView.value === view) return;
  if (props.view === undefined) internalView.value = view;
  else emit("update:view", view);
  if (view !== "raw") resetResponseSearch();
}

function selectDocument(index: number) {
  selectedIndex.value = index;
  void nextTick(() => listRef.value?.querySelector<HTMLElement>('[data-document-active="true"]')?.scrollIntoView({ block: "nearest" }));
}

function goToPreviousPage() {
  const limit = props.pageLimit > 0 ? props.pageLimit : documentHits.value.length;
  if (!canGoPrevious.value || limit <= 0) return;
  emit("paginate", Math.max(0, props.pageOffset - limit), limit);
}

function goToNextPage() {
  const limit = props.pageLimit > 0 ? props.pageLimit : documentHits.value.length;
  if (!canGoNext.value || limit <= 0) return;
  emit("paginate", props.pageOffset + limit, limit);
}

function moveResponseSearchMatch(delta: -1 | 1) {
  const count = rawSearchMatches.value.length;
  if (count === 0) return;
  responseSearchMatchIndex.value = nextTextContentSearchMatchIndex(responseSearchActiveIndex.value, delta, count);
  responseSearchHasNavigated.value = true;
  void scrollResponseSearchMatchIntoView();
}

function activateResponseSearchMatch(delta: -1 | 1) {
  if (rawSearchMatches.value.length === 0) return;
  if (!responseSearchHasNavigated.value) {
    responseSearchHasNavigated.value = true;
    void scrollResponseSearchMatchIntoView();
    return;
  }
  moveResponseSearchMatch(delta);
}

async function scrollResponseSearchMatchIntoView() {
  await nextTick();

  const activeMark = rawPreRef.value?.querySelector<HTMLElement>('[data-document-search-active="true"]');
  if (activeMark) {
    activeMark.scrollIntoView({ block: "center", inline: "nearest" });
    return;
  }

  const match = rawSearchMatches.value[responseSearchActiveIndex.value];
  if (match) scrollRawTextRangeIntoView(match);
}

function scrollRawTextRangeIntoView(match: TextContentMatch) {
  const pre = rawPreRef.value;
  const textNode = [...(pre?.childNodes ?? [])].find((node) => node.nodeType === Node.TEXT_NODE);
  if (!pre || !textNode || typeof document.createRange !== "function") return;

  const start = Math.min(match.start, textNode.textContent?.length ?? 0);
  const end = Math.min(match.end, textNode.textContent?.length ?? 0);
  if (end <= start) return;

  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  const rangeRect = range.getBoundingClientRect();
  const preRect = pre.getBoundingClientRect();
  pre.scrollTop = Math.max(0, pre.scrollTop + rangeRect.top - preRect.top - pre.clientHeight / 2);
  pre.scrollLeft = Math.max(0, pre.scrollLeft + rangeRect.left - preRect.left - pre.clientWidth / 2);
}

defineExpose({ focusSearch });
</script>

<template>
  <section ref="responsePanelRef" data-elasticsearch-json-response-root tabindex="-1" class="relative flex h-full min-h-0 flex-col bg-background" :aria-label="t('redis.jsonView')" @pointerdown="handleResponsePanelPointerDown">
    <TextContentSearchBar
      v-if="responseSearchOpen"
      ref="responseSearchBarRef"
      v-model="responseSearchQuery"
      :status="responseSearchStatus"
      :match-count="rawSearchMatches.length"
      :show-navigation="true"
      :placeholder="t('editor.search.find')"
      @activate="activateResponseSearchMatch"
      @prev="moveResponseSearchMatch(-1)"
      @next="moveResponseSearchMatch(1)"
      @close="closeResponseSearch"
    />
    <header class="flex min-h-11 shrink-0 items-center gap-2 border-b bg-muted/25 px-3 py-1.5 text-xs">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground shadow-sm" aria-hidden="true">
          <Code2 class="h-3.5 w-3.5" />
        </span>
        <div v-if="!hideViewSwitch" class="inline-flex h-7 items-center rounded-md border bg-muted/45 p-0.5">
          <button type="button" class="h-6 rounded-[4px] px-2 text-xs transition-colors" :class="responseView === 'raw' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'" :aria-pressed="responseView === 'raw'" @click="switchResponseView('raw')">
            {{ t("redis.rawContent") }}
          </button>
          <button
            type="button"
            class="h-6 rounded-[4px] px-2 text-xs transition-colors"
            :class="responseView === 'json' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
            :aria-pressed="responseView === 'json'"
            :disabled="!formattedBody.valid"
            @click="switchResponseView('json')"
          >
            {{ t("redis.jsonView") }}
          </button>
          <button
            v-if="documentHits.length"
            type="button"
            class="h-6 rounded-[4px] px-2 text-xs transition-colors"
            :class="responseView === 'document' ? 'bg-background font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'"
            :aria-pressed="responseView === 'document'"
            @click="switchResponseView('document')"
          >
            {{ t("mongo.documentView") }}
          </button>
          <button v-if="canShowTable" type="button" class="h-6 rounded-[4px] px-2 text-xs transition-colors bg-background font-medium text-foreground shadow-sm" @click="emit('showTable')">
            {{ t("tabs.tableData") }}
          </button>
        </div>
      </div>
      <span class="shrink-0 rounded-full border px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums" :class="statusClass" role="status" :aria-label="statusLabel">
        {{ statusLabel }}
      </span>
      <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="t('grid.copyJson')" :aria-label="t('grid.copyJson')" :disabled="responseView === 'document' && !selectedDocumentText" @click="copyResponse">
        <Copy class="h-3.5 w-3.5" />
      </Button>
    </header>
    <div class="min-h-0 flex-1 overflow-hidden bg-background">
      <pre v-if="responseView === 'raw' && canHighlightRawSearch" ref="rawPreRef" class="m-0 h-full overflow-auto bg-transparent p-4 font-mono text-sm leading-6 whitespace-pre" v-html="highlightedRawResponse" />
      <pre v-else-if="responseView === 'raw'" ref="rawPreRef" class="m-0 h-full overflow-auto bg-transparent p-4 font-mono text-sm leading-6 whitespace-pre">{{ body }}</pre>
      <div v-else-if="responseView === 'document'" class="flex h-full min-h-0">
        <aside class="flex w-56 shrink-0 flex-col border-r bg-muted/10 p-1.5">
          <div class="relative shrink-0 px-1 py-1">
            <Search class="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input v-model="filterQuery" class="h-7 pl-7 text-xs" :placeholder="t('esResult.filterPlaceholder')" :aria-label="t('esResult.filterPlaceholder')" />
          </div>
          <div ref="listRef" class="min-h-0 flex-1 overflow-y-auto" role="listbox" :aria-label="t('esResult.listTitle')">
            <p v-if="documentHits.length === 0" class="px-2 py-6 text-center text-xs text-muted-foreground">{{ t("esResult.empty") }}</p>
            <p v-else-if="filteredDocuments.length === 0" class="px-2 py-6 text-center text-xs text-muted-foreground">{{ t("esResult.emptyFilter") }}</p>
            <button
              v-for="entry in filteredDocuments"
              :key="`${entry.document.label}:${entry.index}`"
              type="button"
              role="option"
              :data-document-active="selectedIndex === entry.index ? 'true' : undefined"
              :aria-selected="selectedIndex === entry.index"
              class="flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left transition-colors"
              :class="selectedIndex === entry.index ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'"
              @click="selectDocument(entry.index)"
            >
              <span class="w-full truncate font-mono text-xs">{{ entry.document.label }}</span>
              <span v-if="entry.document.index" class="w-full truncate text-[10px] text-muted-foreground">{{ entry.document.index }}</span>
            </button>
          </div>
          <div v-if="props.canPaginate" class="flex shrink-0 items-center gap-1 border-t px-1 pt-1.5 text-[11px] text-muted-foreground">
            <Button variant="ghost" size="sm" class="h-6 px-1.5 text-xs" :disabled="!canGoPrevious" @click="goToPreviousPage">{{ t("esResult.previous") }}</Button>
            <span class="min-w-0 flex-1 truncate text-center tabular-nums">{{ pageRangeLabel }}</span>
            <Button variant="ghost" size="sm" class="h-6 px-1.5 text-xs" :disabled="!canGoNext" @click="goToNextPage">{{ t("esResult.next") }}</Button>
          </div>
        </aside>
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          <div v-if="selectedDocument" class="flex min-h-9 shrink-0 items-center gap-2 border-b bg-muted/25 px-3 py-1.5">
            <span class="min-w-0 flex-1 truncate font-mono text-xs">{{ selectedDocument.label }}</span>
          </div>
          <RedisJsonEditor v-if="selectedDocument" ref="jsonEditorRef" :key="`${selectedDocument.label}:${selectedIndex}`" :model-value="selectedDocumentText" read-only class="min-h-0 min-w-0 flex-1" />
          <div v-else class="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
            {{ props.loading ? t("esResult.loading") : t("esResult.detailEmpty") }}
          </div>
        </div>
      </div>
      <RedisJsonEditor v-else-if="formattedBody.valid" ref="jsonEditorRef" :model-value="formattedBody.text" read-only class="min-h-0 flex-1" />
    </div>
  </section>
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

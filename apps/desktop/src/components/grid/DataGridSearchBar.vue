<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { uiMotionEnabled } from "@/lib/app/appMotion";
import { useEventListener, useResizeObserver } from "@vueuse/core";
import { CaseSensitive, ChevronDown, ChevronRight, ChevronUp, GripVertical, Search, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { vNamingStyleSupport } from "@/directives/vNamingStyleSupport";
import type { DataGridSearchTarget } from "@/lib/dataGrid/dataGridColumnSearch";
import type { DataGridReplaceScope } from "@/lib/dataGrid/dataGridReplace";
import { isReplaceAllShortcut } from "@/lib/editor/replaceAllShortcut";
import { formatShortcutDisplay } from "@/lib/editor/shortcutDisplay";

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    open: boolean;
    suggestions: string[];
    suggestionIndex: number;
    matchCount: number;
    currentMatchIndex: number;
    hasDeferredSearchText: boolean;
    replaceAvailable?: boolean;
    replaceBusy?: boolean;
    replaceMatchCount?: number;
    canReplaceCurrent?: boolean;
    columns?: string[];
    switchToSql?: () => void;
  }>(),
  { replaceAvailable: undefined },
);

const searchText = defineModel<string>("text", { default: "" });
const searchTarget = defineModel<DataGridSearchTarget>("searchTarget", { default: "data" });
const replaceOpen = defineModel<boolean>("replaceOpen", { default: false });
const replacementText = defineModel<string>("replacementText", { default: "" });
const replaceScope = defineModel<DataGridReplaceScope>("replaceScope", { default: "loaded" });
const caseSensitive = defineModel<boolean>("caseSensitive", { default: false });
const replaceColumn = defineModel<number>("replaceColumn", { default: -1 });
const emit = defineEmits<{
  keydown: [event: KeyboardEvent];
  close: [];
  navigate: [delta: number];
  acceptSuggestion: [index: number];
  hoverSuggestion: [index: number];
  replaceCurrent: [];
  replaceAll: [];
}>();

const searchInput = ref<HTMLInputElement>();
const overlay = ref<HTMLElement>();
const overlayParent = computed(() => overlay.value?.parentElement);
const position = ref<{ x: number; y: number }>();
const overlayStyle = computed(() => (position.value ? { left: `${position.value.x}px`, top: `${position.value.y}px`, right: "auto" } : undefined));
let drag: { pointerId: number; startX: number; startY: number; x: number; y: number } | undefined;

function moveOverlay(x: number, y: number) {
  const el = overlay.value;
  const parent = overlayParent.value;
  if (!el || !parent) return;
  const bounds = parent.getBoundingClientRect();
  const maxX = Math.min(parent.clientWidth, window.innerWidth - bounds.left - parent.clientLeft) - el.offsetWidth;
  const maxY = Math.min(parent.clientHeight, window.innerHeight - bounds.top - parent.clientTop) - el.offsetHeight;
  position.value = {
    x: Math.max(0, Math.min(x, maxX)),
    y: Math.max(0, Math.min(y, maxY)),
  };
}

function keepOverlayVisible() {
  if (position.value) moveOverlay(position.value.x, position.value.y);
}

useResizeObserver([overlay, overlayParent], keepOverlayVisible);
useEventListener("resize", keepOverlayVisible);

watch(
  () => props.open,
  (open) => {
    if (open) return;
    drag = undefined;
    position.value = undefined;
  },
);

function startDrag(event: PointerEvent) {
  const el = overlay.value;
  if (!el || event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: el.offsetLeft, y: el.offsetTop };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function updateDrag(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return;
  moveOverlay(drag.x + event.clientX - drag.startX, drag.y + event.clientY - drag.startY);
}

function endDrag(event: PointerEvent) {
  if (drag?.pointerId === event.pointerId) drag = undefined;
}

function nudgeOverlay(dx: number, dy: number) {
  const el = overlay.value;
  if (el) moveOverlay(el.offsetLeft + dx, el.offsetTop + dy);
}

function onSuggestionMouseDown(event: MouseEvent, index: number) {
  event.preventDefault();
  emit("acceptSuggestion", index);
}

function keepSearchInputFocused(event: MouseEvent) {
  // Pointer navigation should not move focus away from the search input; keyboard activation still uses click.
  event.preventDefault();
}

function setSearchTarget(target: DataGridSearchTarget) {
  searchTarget.value = target;
  if (target === "columns" && replaceOpen.value) replaceOpen.value = false;
  searchInput.value?.focus();
}

function toggleReplaceOpen() {
  const next = !replaceOpen.value;
  if (next && searchTarget.value !== "data") searchTarget.value = "data";
  replaceOpen.value = next;
}

/** Same gates as the Replace All button, mirrored for its keyboard accelerator. */
function canReplaceAll(): boolean {
  return !!props.replaceAvailable && !props.replaceBusy && !!props.replaceMatchCount;
}

/**
 * WebKit (Tauri's WKWebView on macOS) ends a composition right before it
 * dispatches the Enter that committed it: that keydown arrives with
 * `isComposing === false` and `keyCode === 13`, so the live-composition checks
 * alone let it through to "navigate match" / "replace current". The same grace
 * window QuickOpenDialog and the grid filter / sort builders use keeps the
 * committing Enter out of the grid.
 */
const IME_COMPOSITION_END_GRACE_MS = 100;
let compositionActive = false;
let compositionEndedAt: number | undefined;

function startComposition(): void {
  compositionActive = true;
  compositionEndedAt = undefined;
}

function endComposition(): void {
  compositionActive = false;
  compositionEndedAt = performance.now();
}

function clearCompositionEnd(): void {
  compositionEndedAt = undefined;
}

/**
 * Whether an input method still owns this keydown. Only Enter is held back
 * after `compositionend`: the committing key is swallowed once, and a later
 * Enter (after its keyup, or outside the grace window) behaves as usual.
 */
function imeOwnsKeydown(event: KeyboardEvent): boolean {
  if (compositionActive || event.isComposing || event.key === "Process" || event.keyCode === 229) return true;
  if (event.key !== "Enter") return false;
  const commitsComposition = compositionEndedAt !== undefined && performance.now() - compositionEndedAt < IME_COMPOSITION_END_GRACE_MS;
  compositionEndedAt = undefined;
  return commitsComposition;
}

function onSearchInputKeydown(event: KeyboardEvent) {
  // An IME composition (Chinese/Japanese pinyin, still uncommitted) owns Tab,
  // Enter and the arrow keys: committing a candidate must not fall through to
  // "accept suggestion" / "navigate match", which would also fight the input
  // method for the key. The composed text is not in `searchText` yet — Vue's
  // v-model drops input events while `composing` — so acting on it would
  // search the *previous* query.
  if (imeOwnsKeydown(event)) return;
  if (isReplaceAllShortcut(event)) {
    // Handled here: the forwarded keydown would run Enter = navigate-next in
    // the grid host. A closed replace row must not fire with hidden (possibly
    // stale) replacement text — swallow the combo either way.
    event.preventDefault();
    if (replaceOpen.value && canReplaceAll()) emit("replaceAll");
    return;
  }
  emit("keydown", event);
}

function onReplacementKeydown(event: KeyboardEvent) {
  // Same IME gate as the search input: the Enter that commits a composition
  // must not trigger Replace Current.
  if (imeOwnsKeydown(event)) return;
  if (isReplaceAllShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (canReplaceAll()) emit("replaceAll");
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    if (props.replaceAvailable && !props.replaceBusy && props.canReplaceCurrent) emit("replaceCurrent");
  }
}

function onEscapeKeydown(event: KeyboardEvent): void {
  // Esc while an input method owns the keys dismisses its candidate list, not
  // the search bar (Vue's `.esc` modifier does not consult `isComposing`).
  if (imeOwnsKeydown(event)) return;
  emit("close");
}

defineExpose({
  focus: (select = false) => {
    searchInput.value?.focus();
    if (select) searchInput.value?.select();
  },
});
</script>

<template>
  <Transition :css="uiMotionEnabled" enter-active-class="transition-opacity duration-150" leave-active-class="transition-opacity duration-100" enter-from-class="opacity-0" leave-to-class="opacity-0">
    <div v-if="props.open" ref="overlay" data-grid-search-bar class="absolute top-1 right-2 z-20 w-max max-w-[calc(100%-1rem)] px-2 py-1 bg-background focus-within:bg-background-solid border rounded-md shadow-md" :style="overlayStyle" @keydown.esc.stop.prevent="onEscapeKeydown">
      <div class="flex items-center gap-1 min-w-0">
        <button
          type="button"
          class="flex h-5 w-4 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded text-muted-foreground hover:text-foreground active:cursor-grabbing"
          :title="t('editor.structurePeek.drag')"
          :aria-label="t('editor.structurePeek.drag')"
          @pointerdown.stop="startDrag"
          @pointermove.stop="updateDrag"
          @pointerup.stop="endDrag"
          @pointercancel="endDrag"
          @lostpointercapture="endDrag"
          @keydown.left.stop.prevent="nudgeOverlay(-16, 0)"
          @keydown.right.stop.prevent="nudgeOverlay(16, 0)"
          @keydown.up.stop.prevent="nudgeOverlay(0, -16)"
          @keydown.down.stop.prevent="nudgeOverlay(0, 16)"
        >
          <GripVertical class="h-3.5 w-3.5" />
        </button>
        <button
          v-if="props.replaceAvailable !== undefined"
          data-grid-replace-toggle
          type="button"
          class="shrink-0 text-muted-foreground hover:text-foreground"
          :disabled="!props.replaceAvailable"
          :title="t(replaceOpen ? 'editor.search.collapseReplace' : 'editor.search.expandReplace')"
          :aria-label="t(replaceOpen ? 'editor.search.collapseReplace' : 'editor.search.expandReplace')"
          :aria-expanded="replaceOpen"
          @click="toggleReplaceOpen"
        >
          <ChevronDown v-if="replaceOpen" class="w-3.5 h-3.5" />
          <ChevronRight v-else class="w-3.5 h-3.5" />
        </button>
        <div data-grid-search-target role="radiogroup" :aria-label="t('grid.searchTarget')" class="inline-flex shrink-0 items-center rounded border border-border bg-muted/40 p-0.5 text-[11px] leading-none">
          <button
            data-grid-search-target-data
            type="button"
            role="radio"
            :aria-checked="searchTarget === 'data'"
            class="rounded-sm px-1.5 py-0.5 transition-colors"
            :class="searchTarget === 'data' ? 'bg-background text-foreground font-medium shadow-xs' : 'text-muted-foreground hover:text-foreground'"
            @mousedown="keepSearchInputFocused"
            @click="setSearchTarget('data')"
          >
            {{ t("grid.searchTargetData") }}
          </button>
          <button
            data-grid-search-target-columns
            type="button"
            role="radio"
            :aria-checked="searchTarget === 'columns'"
            class="rounded-sm px-1.5 py-0.5 transition-colors"
            :class="searchTarget === 'columns' ? 'bg-background text-foreground font-medium shadow-xs' : 'text-muted-foreground hover:text-foreground'"
            @mousedown="keepSearchInputFocused"
            @click="setSearchTarget('columns')"
          >
            {{ t("grid.searchTargetColumns") }}
          </button>
        </div>
        <Search class="w-3.5 h-3.5 text-muted-foreground shrink-0" />
        <input
          ref="searchInput"
          v-model="searchText"
          v-naming-style-support
          type="search"
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
          class="w-48 h-5 min-w-0 flex-1 text-xs bg-transparent outline-none placeholder:text-muted-foreground"
          :placeholder="searchTarget === 'columns' ? t('grid.searchColumnsPlaceholder') : t('grid.search')"
          @keydown="onSearchInputKeydown"
          @compositionstart="startComposition"
          @compositionend="endComposition"
          @keyup="clearCompositionEnd"
        />
        <button
          v-if="replaceOpen || searchTarget === 'columns'"
          data-grid-replace-case
          type="button"
          class="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
          :class="caseSensitive ? 'bg-accent text-accent-foreground' : ''"
          :title="t('editor.search.caseSensitive')"
          :aria-label="t('editor.search.caseSensitive')"
          :aria-pressed="caseSensitive"
          @mousedown="keepSearchInputFocused"
          @click="caseSensitive = !caseSensitive"
        >
          <CaseSensitive class="w-3.5 h-3.5" />
        </button>
        <div v-if="props.suggestions.length > 0" class="absolute top-full right-0 mt-0.5 z-50 min-w-[180px] rounded-md border bg-popover text-popover-foreground shadow-md">
          <div
            v-for="(suggestion, index) in props.suggestions"
            :key="suggestion"
            class="flex items-center px-3 py-1.5 text-xs cursor-pointer"
            :class="index === props.suggestionIndex ? 'bg-accent text-accent-foreground' : 'hover:bg-gray-200 dark:hover:bg-gray-800'"
            @mousedown="onSuggestionMouseDown($event, index)"
            @mouseenter="emit('hoverSuggestion', index)"
          >
            <Search class="w-3 h-3 mr-2 text-muted-foreground shrink-0" />
            <span>{{ suggestion }}</span>
          </div>
        </div>
        <span v-if="props.matchCount > 0" data-grid-search-count class="text-xs text-muted-foreground tabular-nums shrink-0">{{ props.currentMatchIndex + 1 }}/{{ props.matchCount }}</span>
        <span v-else-if="props.hasDeferredSearchText" data-grid-search-count class="text-xs text-muted-foreground tabular-nums shrink-0">0/0</span>
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:pointer-events-none shrink-0"
          :disabled="props.matchCount === 0"
          :title="t('editor.search.prevMatch')"
          :aria-label="t('editor.search.prevMatch')"
          @mousedown="keepSearchInputFocused"
          @click="emit('navigate', -1)"
        >
          <ChevronUp class="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:pointer-events-none shrink-0"
          :disabled="props.matchCount === 0"
          :title="t('editor.search.nextMatch')"
          :aria-label="t('editor.search.nextMatch')"
          @mousedown="keepSearchInputFocused"
          @click="emit('navigate', 1)"
        >
          <ChevronDown class="w-3.5 h-3.5" />
        </button>
        <button v-if="props.switchToSql" type="button" class="shrink-0 rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" @click="props.switchToSql()">
          {{ t("editor.search.switchToSql") }}
        </button>
        <button type="button" class="text-muted-foreground hover:text-foreground shrink-0" :title="t('editor.search.close')" :aria-label="t('editor.search.close')" @click="emit('close')">
          <X class="w-3.5 h-3.5" />
        </button>
      </div>
      <div v-if="replaceOpen" class="flex flex-wrap items-center gap-1 mt-1 border-t pt-1">
        <input
          v-model="replacementText"
          data-grid-replacement-input
          type="text"
          autocomplete="off"
          spellcheck="false"
          class="h-6 min-w-0 w-48 flex-1 text-xs bg-transparent outline-none border rounded px-1.5"
          :placeholder="t('grid.replaceText')"
          :aria-label="t('grid.replaceText')"
          @keydown="onReplacementKeydown"
          @compositionstart="startComposition"
          @compositionend="endComposition"
          @keyup="clearCompositionEnd"
        />
        <button data-grid-replace-current type="button" class="h-6 border rounded px-2 text-xs disabled:opacity-40" :disabled="!props.replaceAvailable || props.replaceBusy || !props.canReplaceCurrent" :title="t('grid.replaceCurrentCell')" @click="emit('replaceCurrent')">
          {{ t("editor.search.replace") }}
        </button>
        <button
          data-grid-replace-all
          type="button"
          class="h-6 border rounded px-2 text-xs disabled:opacity-40"
          :disabled="!props.replaceAvailable || props.replaceBusy || !props.replaceMatchCount"
          :title="`${t('editor.search.replaceAll')} (${formatShortcutDisplay('Mod+Alt+Enter')})`"
          @click="emit('replaceAll')"
        >
          {{ t("editor.search.replaceAll") }}
        </button>
      </div>
      <div v-if="replaceOpen" class="flex flex-wrap items-center gap-1 mt-1 text-xs">
        <select v-model="replaceScope" data-grid-replace-scope class="min-w-0 h-6 max-w-full rounded border bg-background focus:bg-background-solid px-1" :aria-label="t('grid.replaceScope')">
          <option value="loaded">{{ t("grid.replaceLoadedResults") }}</option>
          <option value="column">{{ t("grid.replaceCurrentColumn") }}</option>
          <option value="selection">{{ t("grid.replaceSelectedCells") }}</option>
        </select>
        <select v-if="replaceScope === 'column'" v-model.number="replaceColumn" data-grid-replace-column class="h-6 min-w-0 flex-1 max-w-48 rounded border bg-background focus:bg-background-solid px-1" :aria-label="t('grid.replaceCurrentColumn')">
          <option :value="-1" disabled>{{ t("grid.replaceChooseColumn") }}</option>
          <option v-for="(column, index) in props.columns" :key="index" :value="index">{{ column }}</option>
        </select>
        <span class="text-muted-foreground" aria-live="polite">{{ t("grid.replaceMatchedCells", { count: props.replaceMatchCount ?? 0 }) }}</span>
      </div>
    </div>
  </Transition>
</template>

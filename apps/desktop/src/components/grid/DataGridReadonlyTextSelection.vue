<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps<{
  value: string;
  expanded: boolean;
}>();

const emit = defineEmits<{
  close: [];
  escape: [];
}>();

const inputRef = ref<HTMLInputElement | HTMLTextAreaElement>();
let resizeObserver: ResizeObserver | null = null;

function resizeExpandedTextarea() {
  const textarea = inputRef.value;
  if (!(textarea instanceof HTMLTextAreaElement) || !props.expanded) return;
  const anchor = textarea.parentElement?.getBoundingClientRect();
  if (!anchor) return;
  const root = textarea.closest("[data-grid-root]")?.getBoundingClientRect();
  const scroller = textarea.closest(".data-grid-scroller, .transpose-grid-scroller")?.getBoundingClientRect();
  const visibleTop = Math.max(0, root?.top ?? 0, scroller?.top ?? 0);
  const visibleBottom = Math.min(window.innerHeight, root?.bottom ?? window.innerHeight, scroller?.bottom ?? window.innerHeight);
  const style = window.getComputedStyle(textarea);
  const lineHeight = Number.parseFloat(style.lineHeight) || 18;
  const chrome = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0) + (Number.parseFloat(style.borderTopWidth) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0);
  const naturalHeight = Math.ceil(Math.max(1, textarea.value.split(/\r\n|\r|\n/).length) * lineHeight + chrome);
  const preferredHeight = Math.min(Math.ceil(lineHeight * 9.5 + chrome), Math.max(64, naturalHeight));
  const below = Math.max(0, Math.floor(visibleBottom - anchor.top - 10));
  const above = Math.max(0, Math.floor(anchor.bottom - visibleTop - 10));
  const placeAbove = below < preferredHeight && above > below;
  const maxHeight = Math.max(36, placeAbove ? above : below);
  const height = Math.min(preferredHeight, maxHeight);
  const width = Math.min(anchor.width - 14, window.innerWidth - 14);
  const left = Math.min(Math.max(7, anchor.left + 7), Math.max(7, window.innerWidth - width - 7));
  const top = placeAbove ? Math.max(visibleTop, anchor.bottom - height) : anchor.top;
  textarea.style.left = `${left}px`;
  textarea.style.width = `${width}px`;
  textarea.style.height = `${height}px`;
  textarea.style.top = `${top}px`;
  // Virtualized grids can make fixed-position descendants use the scroller's
  // coordinate system. Correct the rendered rectangle back to viewport space.
  const rendered = textarea.getBoundingClientRect();
  textarea.style.left = `${left + (left - rendered.left)}px`;
  textarea.style.top = `${top + (top - rendered.top)}px`;
}

onMounted(() => {
  inputRef.value?.focus({ preventScroll: true });
  inputRef.value?.select();
  if (!props.expanded) return;
  nextTick(() => {
    if (!inputRef.value) return;
    resizeExpandedTextarea();
    if (typeof ResizeObserver === "undefined") return;
    resizeObserver = new ResizeObserver(resizeExpandedTextarea);
    const textarea = inputRef.value;
    const root = textarea?.closest("[data-grid-root]");
    if (textarea) resizeObserver.observe(textarea);
    if (root) resizeObserver.observe(root);
  });
});

onBeforeUnmount(() => resizeObserver?.disconnect());

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  emit("escape");
}
</script>

<template>
  <textarea
    v-if="props.expanded"
    ref="inputRef"
    :value="props.value"
    readonly
    data-native-clipboard
    data-readonly-cell-selection="true"
    rows="1"
    spellcheck="false"
    class="cell-readonly-input cell-readonly-input--expanded fixed left-0 top-0 z-10 px-2.5 py-1 leading-[18px] outline-none"
    @blur="emit('close')"
    @mousedown.stop
    @click.stop
    @dblclick.stop
    @keydown.stop="onKeydown"
    @paste.prevent.stop
  />
  <input
    v-else
    ref="inputRef"
    :value="props.value"
    readonly
    data-native-clipboard
    data-readonly-cell-selection="true"
    spellcheck="false"
    class="cell-readonly-input absolute inset-0 z-10 h-full px-2.5 py-0 leading-[calc(var(--dbx-table-row-height)-4px)] outline-none"
    @blur="emit('close')"
    @mousedown.stop
    @click.stop
    @dblclick.stop
    @keydown.stop="onKeydown"
    @paste.prevent.stop
  />
</template>

<style scoped>
.cell-readonly-input {
  border: 2px solid var(--primary);
  background-color: var(--background);
  color: var(--foreground);
  font-family: inherit;
  font-size: var(--dbx-table-font-size, 13px);
  cursor: text;
  user-select: text;
}

.cell-readonly-input--expanded {
  left: 7px;
  width: calc(100% - 14px);
  min-height: 36px;
  overflow: auto;
  resize: none;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-width: 1px;
  border-color: color-mix(in oklab, var(--primary) 62%, var(--border));
  border-radius: var(--dbx-radius-fixed-6);
  box-shadow: 0 12px 30px rgb(0 0 0 / 24%);
}
</style>

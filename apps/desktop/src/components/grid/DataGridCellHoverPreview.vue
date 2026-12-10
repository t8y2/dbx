<script setup lang="ts">
import { ref, watch, type CSSProperties } from "vue";
import { Copy, Info } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import type { FloatingRect } from "@/lib/common/floatingViewportPosition";
import { resolveCellHoverPreviewMaxSize, resolveCellHoverPreviewPosition, type CellHoverPreviewContent } from "@/lib/dataGrid/cellHoverPreview";

const props = defineProps<{
  preview: CellHoverPreviewContent | null;
  anchor: FloatingRect | null;
}>();

const emit = defineEmits<{
  pointerenter: [];
  pointerleave: [];
  copy: [];
  openDetails: [];
}>();

const { t } = useI18n();
const popoverRef = ref<HTMLElement | null>(null);
const style = ref<CSSProperties>({ visibility: "hidden" });
const placement = ref<"bottom" | "top">("bottom");

function updatePosition() {
  const el = popoverRef.value;
  const anchor = props.anchor;
  if (!el || !anchor || !props.preview || typeof window === "undefined") return;
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const { maxWidth, maxHeight } = resolveCellHoverPreviewMaxSize(viewport);
  // Constrain before measuring so wrapped text and narrow viewports report actual size.
  el.style.maxWidth = `${maxWidth}px`;
  el.style.maxHeight = `${maxHeight}px`;
  const rect = el.getBoundingClientRect();
  const next = resolveCellHoverPreviewPosition({
    anchor,
    popoverSize: { width: rect.width, height: rect.height },
    viewport,
  });
  placement.value = next.placement;
  style.value = {
    left: `${next.left}px`,
    top: `${next.top}px`,
    maxWidth: `${next.maxWidth}px`,
    maxHeight: `${next.maxHeight}px`,
  };
}

watch([popoverRef, () => props.preview, () => props.anchor], updatePosition, { flush: "post" });

watch(
  popoverRef,
  (el, _, onCleanup) => {
    if (!el || typeof window === "undefined") {
      style.value = { visibility: "hidden" };
      return;
    }
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    observer?.observe(el);
    window.addEventListener("resize", updatePosition);
    onCleanup(() => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
    });
  },
  { flush: "post" },
);
</script>

<template>
  <Teleport to="body">
    <div
      v-if="preview && anchor"
      ref="popoverRef"
      data-grid-cell-hover-preview
      :data-placement="placement"
      data-native-clipboard
      role="tooltip"
      class="fixed z-(--dbx-floating-layer-z-index) flex min-w-44 flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
      :style="style"
      @mouseenter="emit('pointerenter')"
      @mouseleave="emit('pointerleave')"
      @mousedown.stop
      @wheel.stop
    >
      <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-2.5 py-1">
        <span class="min-w-0 truncate text-[11px] font-medium text-muted-foreground" :title="preview.column">{{ preview.column }}</span>
        <div class="flex shrink-0 items-center gap-0.5">
          <button type="button" data-hover-preview-copy class="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('grid.copyValue')" :aria-label="t('grid.copyValue')" @click.stop="emit('copy')">
            <Copy class="h-3 w-3" />
          </button>
          <button type="button" data-hover-preview-details class="flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" :title="t('grid.cellDetails')" :aria-label="t('grid.cellDetails')" @click.stop="emit('openDetails')">
            <Info class="h-3 w-3" />
          </button>
        </div>
      </div>
      <pre class="dbx-data-grid-value-font m-0 min-h-0 flex-1 overflow-auto px-2.5 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words select-text">{{ preview.text }}</pre>
      <div v-if="preview.isTruncated" data-hover-preview-truncated class="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-2.5 py-1 text-[11px] text-muted-foreground">
        <span class="min-w-0 truncate">{{ t("grid.cellHoverPreviewTruncated", { count: preview.displayedLength.toLocaleString() }) }}</span>
        <button type="button" class="shrink-0 font-medium text-primary hover:underline" @click.stop="emit('openDetails')">
          {{ t("grid.cellDetails") }}
        </button>
      </div>
    </div>
  </Teleport>
</template>

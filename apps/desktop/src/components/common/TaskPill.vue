<script setup lang="ts">
import { AlertTriangle, CheckCircle2, Loader2, Maximize2, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";

// Shared visual shell for the minimize-to-background task pill (bottom-right
// floating pill of a long-running dialog task). The component owns the whole
// LOOK — root style, state icons (deliberately NOT slotted: the icons are a
// global visual contract and must stay identical everywhere) — while the
// inner CONTENT and ACTIONS stay customizable through scoped slots, and all
// task logic/lifecycle stays in the consumer (in-dialog ref or
// module-singleton composable — see OracleDatapumpTaskIndicator /
// TableImportDialog). Two usage levels:
//   1. Props path (simplest): pass state/label/detail and listen to
//      restore/close — the defaults render a complete pill.
//   2. Slot path (content customization): override label/detail/actions per
//      region; each slot receives { state } (and detail where relevant).
// Dragging is owned by the consumer via useViewportDrag: pass the handle
// class, drag style and a pointerdown handler and they fall through onto the
// root element. i18n stays in the consumer: all visible strings arrive as
// props or slot content.

const props = withDefaults(
  defineProps<{
    /** Icon state: running spinner, success check or error triangle. */
    state: "running" | "success" | "error";
    /** Default label text (used by the default label slot). */
    label?: string;
    /** Default file name text (used by the default detail slot). */
    detail?: string;
    /** title tooltip on the root while the task is running. */
    warningTitle?: string;
    restoreLabel?: string;
    closeLabel?: string;
    /** Show the restore button (default true). */
    showRestore?: boolean;
    /** Show the close button (default false; only when the task may be left behind). */
    showClose?: boolean;
  }>(),
  { showRestore: true, showClose: false },
);

const emit = defineEmits<{ restore: []; close: [] }>();

// Button clicks must not also fire the consumer's root @click (click-to-open),
// so propagation is stopped before emitting. The payload type varies (native
// event here, component-emitted or absent in tests) — treat it as unknown and
// stop propagation only when a real event object came through.
function onAction(kind: "restore" | "close", event?: unknown) {
  const click = event as MouseEvent | undefined;
  click?.stopPropagation?.();
  // Typed emits only accept literal event names (no union argument).
  if (kind === "restore") emit("restore");
  else emit("close");
}
</script>

<template>
  <div class="flex items-center gap-2 rounded-md border bg-popover px-3 py-2 text-popover-foreground shadow-lg" :title="props.warningTitle">
    <!-- 状态图标是全局统一的视觉契约，故意不开放 slot。 -->
    <Loader2 v-if="props.state === 'running'" class="h-4 w-4 shrink-0 animate-spin text-primary" />
    <CheckCircle2 v-else-if="props.state === 'success'" class="h-4 w-4 shrink-0 text-emerald-600" />
    <AlertTriangle v-else class="h-4 w-4 shrink-0 text-destructive" />
    <slot name="label" :state="props.state">
      <span class="min-w-0 truncate text-xs">{{ props.label }}</span>
    </slot>
    <slot name="detail" :state="props.state" :detail="props.detail">
      <span v-if="props.detail" class="max-w-44 truncate font-mono text-xs text-muted-foreground" :title="props.detail">{{ props.detail }}</span>
    </slot>
    <slot name="actions" :state="props.state">
      <!-- 按钮的 click 不冒泡到药丸根部：消费者会在根上挂 @click（点击打开），
           不拦住的话点关闭会顺带触发一次打开。 -->
      <Button v-if="props.showRestore" variant="ghost" size="icon-sm" :aria-label="props.restoreLabel" :title="props.restoreLabel" @click="onAction('restore', $event)">
        <Maximize2 class="h-4 w-4" />
      </Button>
      <Button v-if="props.showClose" variant="ghost" size="icon-sm" :aria-label="props.closeLabel" :title="props.closeLabel" @click="onAction('close', $event)">
        <X class="h-4 w-4" />
      </Button>
    </slot>
  </div>
</template>

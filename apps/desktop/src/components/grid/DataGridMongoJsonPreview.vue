<script setup lang="ts">
import { Copy, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import JsonTreeViewer from "@/components/common/JsonTreeViewer.vue";

const props = defineProps<{
  value: unknown;
  hasValue: boolean;
  panelStyle?: Record<string, string>;
  resizing: boolean;
}>();
const scope = defineModel<"selected" | "page">("scope", { required: true });

const emit = defineEmits<{
  copy: [];
  close: [];
  resizeStart: [event: MouseEvent];
  contextMenu: [event: MouseEvent];
}>();

const { t } = useI18n();
</script>

<template>
  <div class="relative col-start-4 row-start-1 flex min-w-0 flex-col border-l bg-background" :class="{ 'detail-drawer-resizing': resizing }" :style="panelStyle" @contextmenu="emit('contextMenu', $event)">
    <div class="absolute bottom-0 left-0 top-0 z-20 w-1.5 -translate-x-1/2 cursor-col-resize hover:bg-primary/30" @mousedown.prevent="emit('resizeStart', $event)" />
    <div class="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/20 px-3">
      <span class="min-w-0 flex-1 truncate text-xs font-medium">{{ t("grid.mongoJsonPreview") }}</span>
      <Button variant="ghost" size="icon" class="h-5 w-5" :disabled="!hasValue" :title="t('grid.copyJson')" @click="emit('copy')"><Copy class="h-3 w-3" /></Button>
      <Button variant="ghost" size="icon" class="h-5 w-5" :aria-label="t('common.close')" @click="emit('close')"><X class="h-3 w-3" /></Button>
    </div>
    <div class="flex shrink-0 flex-wrap gap-1 border-b p-1.5" role="group" :aria-label="t('grid.mongoJsonPreview')">
      <Button :variant="scope === 'selected' ? 'secondary' : 'ghost'" size="sm" class="h-6 text-xs" :aria-pressed="scope === 'selected'" @click="scope = 'selected'">
        {{ t("grid.mongoJsonPreviewSelected") }}
      </Button>
      <Button :variant="scope === 'page' ? 'secondary' : 'ghost'" size="sm" class="h-6 text-xs" :aria-pressed="scope === 'page'" @click="scope = 'page'">
        {{ t("grid.mongoJsonPreviewPage") }}
      </Button>
    </div>
    <JsonTreeViewer v-if="hasValue" :value="value" :copy-button="false" class="min-h-0 flex-1" />
    <div v-else class="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">{{ t("grid.mongoJsonPreviewEmpty") }}</div>
  </div>
</template>

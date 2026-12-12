<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { useVueFlow } from "@vue-flow/core";
import { Button } from "@/components/ui/button";
import { ZoomIn, ZoomOut, Maximize2, RotateCcw, Undo2, Redo2, Map } from "@lucide/vue";
import { useI18n } from "vue-i18n";

defineProps<{
  canUndo?: boolean;
  canRedo?: boolean;
  showMiniMap?: boolean;
}>();

const emit = defineEmits<{
  (e: "undo"): void;
  (e: "redo"): void;
  (e: "toggle-mini-map"): void;
}>();

const { t } = useI18n();
const { zoomIn: vfZoomIn, zoomOut: vfZoomOut, fitView } = useVueFlow();

const FIT_OPTIONS = { padding: 0.15, duration: 150, minZoom: 0.05, maxZoom: 2 } as const;

function zoomIn() {
  vfZoomIn({ duration: 150 });
}

function zoomOut() {
  vfZoomOut({ duration: 150 });
}

function resetZoom() {
  void fitView({ ...FIT_OPTIONS });
}

function fitToView() {
  void fitView({ ...FIT_OPTIONS });
}
</script>

<template>
  <div class="absolute bottom-3 left-3 z-50 flex flex-col items-center gap-1">
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.undo')" :disabled="!canUndo" @click="emit('undo')">
      <Undo2 class="h-3.5 w-3.5" />
    </Button>
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.redo')" :disabled="!canRedo" @click="emit('redo')">
      <Redo2 class="h-3.5 w-3.5" />
    </Button>
    <div class="w-px h-1 bg-border my-1" />
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.zoomIn')" @click="zoomIn">
      <ZoomIn class="h-3.5 w-3.5" />
    </Button>
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.zoomOut')" @click="zoomOut">
      <ZoomOut class="h-3.5 w-3.5" />
    </Button>
    <div class="w-px h-1 bg-border my-1" />
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.fitView')" @click="fitToView">
      <Maximize2 class="h-3.5 w-3.5" />
    </Button>
    <Button variant="outline" size="icon" class="h-7 w-7" v-app-tooltip="t('diagram.resetZoom')" @click="resetZoom">
      <RotateCcw class="h-3.5 w-3.5" />
    </Button>
    <div class="w-px h-1 bg-border my-1" />
    <Button
      variant="outline"
      size="icon"
      class="h-7 w-7"
      v-app-tooltip="showMiniMap ? t('diagram.hideMiniMap') : t('diagram.showMiniMap')"
      :aria-label="showMiniMap ? t('diagram.hideMiniMap') : t('diagram.showMiniMap')"
      :aria-pressed="!!showMiniMap"
      :class="showMiniMap ? 'bg-primary/10 border-primary text-primary' : ''"
      @click="emit('toggle-mini-map')"
    >
      <Map class="h-3.5 w-3.5" />
    </Button>
  </div>
</template>

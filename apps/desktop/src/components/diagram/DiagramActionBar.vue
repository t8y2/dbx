<script setup lang="ts">
import { vAppTooltip } from "@/directives/app-tooltip";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Download, Loader2, Maximize2, Minimize2, RefreshCw, DatabaseZap } from "@lucide/vue";
import type { DiagramExportFormat } from "@/lib/export/diagramFormats";

const props = defineProps<{
  loadingDiagram: boolean;
  tablesCount: number;
  diagramReady: boolean;
  isFullscreen: boolean;
  draftTableCount: number;
  canSyncStructure: boolean;
}>();

const emit = defineEmits<{
  (e: "export-format", format: DiagramExportFormat): void;
  (e: "refresh"): void;
  (e: "toggle-fullscreen"): void;
  (e: "sync-to-database"): void;
}>();

const { t } = useI18n();
const exportFormats: DiagramExportFormat[] = ["svg", "png", "json", "dbml", "mermaid"];

function exportFormatLabel(format: DiagramExportFormat): string {
  switch (format) {
    case "svg":
      return t("diagram.exportSvg");
    case "png":
      return t("diagram.exportPng");
    case "json":
      return t("diagram.exportJson");
    case "dbml":
      return t("diagram.exportDbml");
    case "mermaid":
      return t("diagram.exportMermaid");
  }
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-1 sm:gap-2">
    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <Button variant="outline" size="sm" class="h-8 w-8 shrink-0 px-0 md:w-auto md:px-2 text-xs" :disabled="loadingDiagram || tablesCount === 0" v-app-tooltip="t('diagram.export')" :aria-label="t('diagram.export')">
          <Download class="h-3.5 w-3.5 md:mr-1" />
          <span class="hidden md:inline">{{ t("diagram.export") }}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" class="w-44">
        <DropdownMenuItem v-for="format in exportFormats" :key="format" @click="emit('export-format', format)">
          {{ exportFormatLabel(format) }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <Button variant="outline" size="sm" class="h-8 w-8 shrink-0 px-0 md:w-auto md:px-2 text-xs" :disabled="!diagramReady || loadingDiagram" v-app-tooltip="t('diagram.refresh')" :aria-label="t('diagram.refresh')" @click="emit('refresh')">
      <Loader2 v-if="loadingDiagram" class="h-3.5 w-3.5 animate-spin md:mr-1" />
      <RefreshCw v-else class="h-3.5 w-3.5 md:mr-1" />
      <span class="hidden md:inline">{{ t("diagram.refresh") }}</span>
    </Button>

    <Button variant="outline" size="sm" class="h-8 w-8 shrink-0 px-0 md:w-auto md:px-2 text-xs" v-app-tooltip="isFullscreen ? t('diagram.exitFullscreen') : t('diagram.fullscreen')" :aria-label="isFullscreen ? t('diagram.exitFullscreen') : t('diagram.fullscreen')" @click="emit('toggle-fullscreen')">
      <Minimize2 v-if="isFullscreen" class="h-3.5 w-3.5 md:mr-1" />
      <Maximize2 v-else class="h-3.5 w-3.5 md:mr-1" />
      <span class="hidden md:inline">{{ isFullscreen ? t("diagram.exitFullscreen") : t("diagram.fullscreen") }}</span>
    </Button>

    <Button
      variant="outline"
      size="sm"
      class="h-8 min-w-0 shrink-0 px-1.5 text-xs md:px-2"
      :disabled="!diagramReady || !draftTableCount || !canSyncStructure"
      v-app-tooltip="!canSyncStructure ? t('diagram.structureSyncNotSupported') : t('diagram.syncToDatabase')"
      :aria-label="!canSyncStructure ? t('diagram.structureSyncNotSupported') : t('diagram.syncToDatabase')"
      :class="draftTableCount > 0 ? 'bg-primary/10 border-primary text-primary' : ''"
      @click="emit('sync-to-database')"
    >
      <DatabaseZap class="h-3.5 w-3.5 md:mr-1" />
      <span class="hidden max-w-28 truncate md:inline">{{ t("diagram.syncToDatabase") }}</span>
      <Badge v-if="draftTableCount > 0" variant="outline" class="ml-1 h-4 border-amber-500/30 px-1.5 text-[10px] text-amber-800 dark:text-amber-200">{{ draftTableCount }}</Badge>
    </Button>
  </div>
</template>

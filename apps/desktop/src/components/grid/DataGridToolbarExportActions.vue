<script setup lang="ts">
import { ChevronsDown } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import type { LightDropdownItem } from "@/components/ui/LightDropdown.vue";
import DataGridExportMenu from "./DataGridExportMenu.vue";

export interface DataGridExportActionsHandle {
  exportToolbarVisible: boolean;
  exportMenuItems: LightDropdownItem[];
  exportWarning: string;
  exportAllResultsHint?: string;
  selectExportMenuItem: (value: string) => void;
  loadAllToolbarState: { visible: boolean; disabled: boolean };
  loadAllRowsAndGoToLast: () => void;
}

defineProps<{ grid: DataGridExportActionsHandle; compact: boolean }>();
const { t } = useI18n();
</script>

<template>
  <DataGridExportMenu v-if="grid.exportToolbarVisible" :items="grid.exportMenuItems" :warning="grid.exportWarning" :all-results-hint="grid.exportAllResultsHint" :label="t('grid.export')" :compact="compact" :on-select="grid.selectExportMenuItem" />
  <Button
    v-if="grid.loadAllToolbarState?.visible"
    type="button"
    variant="ghost"
    size="sm"
    class="h-6 shrink-0 text-xs"
    :class="compact ? 'w-6 gap-0 px-0' : 'gap-1 px-2'"
    :disabled="grid.loadAllToolbarState.disabled"
    :title="t('grid.loadAllAndGoToLastRow')"
    :aria-label="t('grid.loadAllAndGoToLastRow')"
    @click="grid.loadAllRowsAndGoToLast()"
  >
    <ChevronsDown class="h-3.5 w-3.5" aria-hidden="true" /><span v-if="!compact">{{ t("grid.loadAllRows") }}</span>
  </Button>
</template>

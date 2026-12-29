<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { HelpTooltip } from "@/components/ui/tooltip";
import { normalizeExportBatchSize, normalizeTableExportConcurrency } from "@/lib/export/exportReadOptions";

const props = withDefaults(defineProps<{ defaultBatchSize?: number; tableCount?: number; initiallyOpen?: boolean }>(), { tableCount: 1 });
const batchSize = defineModel<number>({ required: true });
const concurrency = defineModel<number>("concurrency", { default: 1 });
const { t } = useI18n();
const id = useId();
const normalizedBatchSize = computed(() => (props.defaultBatchSize === undefined ? undefined : normalizeExportBatchSize(batchSize.value, props.defaultBatchSize)));
const batchChanged = computed(() => normalizedBatchSize.value !== props.defaultBatchSize);
const tableConcurrency = computed(() => normalizeTableExportConcurrency(concurrency.value, props.tableCount));

function reset() {
  if (props.defaultBatchSize !== undefined) batchSize.value = props.defaultBatchSize;
  concurrency.value = 1;
}
</script>

<template>
  <details :open="initiallyOpen" class="border-t border-border pt-3" data-export-advanced>
    <summary class="cursor-pointer rounded-sm text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      {{ t("databaseExport.advancedSettings") }}
      <span v-if="batchChanged && normalizedBatchSize !== undefined" class="ms-2 font-normal text-muted-foreground">{{ t("databaseExport.batchSummary", { count: normalizedBatchSize.toLocaleString() }) }}</span>
      <span v-if="tableConcurrency > 1" class="ms-2 font-normal text-muted-foreground">{{ t("databaseExport.concurrentSummary", { count: tableConcurrency }) }}</span>
    </summary>
    <div class="space-y-3 pt-3">
      <div v-if="defaultBatchSize !== undefined" class="flex items-center justify-between gap-3">
        <span class="flex min-w-0 items-center gap-1">
          <Label :for="id">{{ t("settings.exportBatchSize") }}</Label>
          <HelpTooltip :label="t('settings.exportBatchSizeDescription')" />
        </span>
        <Input :id="id" v-model.number="batchSize" type="number" min="100" max="100000" step="1" :aria-describedby="`${id}-batch-hint`" class="h-8 w-28 shrink-0" @blur="batchSize = normalizedBatchSize ?? batchSize" />
        <span :id="`${id}-batch-hint`" hidden>{{ t("settings.exportBatchSizeDescription") }}</span>
      </div>
      <div v-if="tableCount > 1" class="flex items-center justify-between gap-3">
        <Label :for="`${id}-concurrency`">{{ t("databaseExport.concurrentTables") }}</Label>
        <Input :id="`${id}-concurrency`" v-model.number="concurrency" type="number" min="1" :max="tableCount" step="1" class="h-8 w-28 shrink-0" @blur="concurrency = tableConcurrency" />
      </div>
      <slot />
      <div v-if="batchChanged || tableConcurrency > 1" class="flex justify-end">
        <Button type="button" variant="ghost" size="sm" @click="reset">{{ t("databaseExport.restoreDefaults") }}</Button>
      </div>
    </div>
  </details>
</template>

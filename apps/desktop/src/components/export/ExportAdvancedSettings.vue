<script setup lang="ts">
import { computed, useId } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeExportBatchSize } from "@/lib/export/exportReadOptions";

const { t } = useI18n();
const id = useId();
const props = defineProps<{ defaultBatchSize: number }>();
const batchSize = defineModel<number>({ required: true });
const changed = computed(() => batchSize.value !== props.defaultBatchSize);
</script>

<template>
  <details class="group border-t border-border pt-3" data-export-advanced>
    <summary class="cursor-pointer rounded-sm text-xs font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      {{ t("databaseExport.advancedSettings") }}
      <span v-if="changed" class="ml-2 font-normal text-muted-foreground">{{ t("databaseExport.batchSummary", { count: batchSize.toLocaleString() }) }}</span>
    </summary>
    <div class="space-y-3 pt-3">
      <div class="flex items-center justify-between gap-3">
        <Label :for="id" class="text-xs">{{ t("settings.exportBatchSize") }}</Label>
        <div class="flex items-center gap-2">
          <Input :id="id" v-model.number="batchSize" type="number" min="100" max="100000" step="100" class="h-8 w-28 text-xs" @blur="batchSize = normalizeExportBatchSize(batchSize, defaultBatchSize)" />
        </div>
      </div>
      <div v-if="changed" class="flex justify-end">
        <Button type="button" variant="ghost" size="sm" class="h-8 text-xs" @click="batchSize = defaultBatchSize">{{ t("databaseExport.restoreDefaults") }}</Button>
      </div>
      <slot />
    </div>
  </details>
</template>

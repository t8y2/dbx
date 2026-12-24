<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowRight, Zap } from "@lucide/vue";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { MYSQL_EXPORT_LIMIT, type MysqlExportPlan } from "@/lib/export/mysqlExportPlan";

defineProps<{ plan: MysqlExportPlan }>();
const emit = defineEmits<{ choose: [choice: "original" | "optimized" | "cancel"] }>();
const { t } = useI18n();
const preview = ref<HTMLElement>();
onMounted(() => {
  const box = preview.value;
  if (box) box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight);
});
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && emit('choose', 'cancel')">
    <DialogContent class="sm:max-w-xl overflow-y-auto p-5 gap-5" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2"><Zap class="size-4 text-primary" />{{ t("grid.mysqlPlanTitle") }}</DialogTitle>
        <DialogDescription class="text-left leading-relaxed">{{ t("grid.mysqlPlanReason", { count: plan.probes.toLocaleString() }) }}</DialogDescription>
      </DialogHeader>
      <div class="rounded-lg border border-border bg-muted/30 p-4">
        <p class="mb-3 text-xs text-muted-foreground">{{ t("grid.mysqlPlanReads") }}</p>
        <div class="grid grid-cols-[1fr_auto_1fr] items-center gap-4">
          <div>
            <p class="text-sm">{{ t("grid.mysqlPlanOriginal") }}</p>
            <p class="mt-1 text-xl font-semibold tabular-nums">{{ plan.originalReads.toLocaleString() }}</p>
          </div>
          <ArrowRight class="size-4 text-muted-foreground" />
          <div>
            <p class="text-sm">{{ t("grid.mysqlPlanMaterialize") }}</p>
            <p class="mt-1 text-xl font-semibold tabular-nums text-primary">{{ plan.optimizedReads.toLocaleString() }}</p>
          </div>
        </div>
      </div>
      <div class="min-w-0 space-y-2">
        <p class="text-sm font-medium">{{ t("grid.mysqlPlanPreview") }}</p>
        <pre
          ref="preview"
          class="max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs leading-5"
        ><code>{{ plan.original.slice(0, plan.offset) }} <mark class="rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">{{ MYSQL_EXPORT_LIMIT }}</mark>{{ plan.original.slice(plan.offset) }}</code></pre>
        <p class="text-xs leading-relaxed text-muted-foreground">{{ t("grid.mysqlPlanCaution") }}</p>
      </div>
      <DialogFooter>
        <Button variant="ghost" @click="emit('choose', 'cancel')">{{ t("common.cancel") }}</Button>
        <Button variant="outline" @click="emit('choose', 'original')">{{ t("grid.mysqlPlanKeep") }}</Button>
        <Button @click="emit('choose', 'optimized')">{{ t("grid.mysqlPlanApply") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

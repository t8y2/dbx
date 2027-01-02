<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { History } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCompareSyncHistory, syncStateLabels } from "./compareSyncHistory";

const { t } = useI18n();
const history = useCompareSyncHistory();
const open = ref(false);
</script>

<template>
  <Button variant="outline" size="sm" class="h-7 gap-1 text-xs" data-compare-history @click="open = true"><History class="size-3.5" />{{ t("diff.syncHistory") }}</Button>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>{{ t("diff.syncHistory") }}</DialogTitle>
        <p class="text-xs text-muted-foreground">{{ t("diff.syncHistoryHint") }}</p>
      </DialogHeader>
      <div class="max-h-[60vh] space-y-2 overflow-y-auto">
        <p v-if="!history.runs.length" class="p-4 text-center text-sm text-muted-foreground">{{ t("history.empty") }}</p>
        <section v-for="run in history.runs" :key="run.id" :data-status="run.state" data-compare-run class="space-y-2 rounded-md border p-3 text-sm">
          <div class="flex flex-wrap items-center gap-2">
            <strong>{{ t(run.kind === "data" ? "dataCompare.title" : "diff.title") }}</strong>
            <span v-if="run.kind === 'rollback'">{{ t("toolbar.rollback") }}</span>
            <span class="text-xs text-muted-foreground"
              >{{ new Date(run.started).toLocaleString() }}<template v-if="run.ended"> · {{ run.ended - run.started }} ms</template></span
            >
            <span class="ml-auto rounded bg-muted px-2 py-1 text-xs font-medium" :class="{ 'text-destructive': run.state === 'failed' || run.state === 'unknown' }">{{ t(syncStateLabels[run.state]) }}</span>
          </div>
          <div class="break-all">{{ run.source || "—" }} → {{ run.target || "—" }}</div>
          <div class="flex items-center gap-3 text-xs tabular-nums">
            <span v-if="run.processed != null">{{ t("diff.syncProcessed") }} {{ run.processed }}/{{ run.total ?? "—" }}</span>
            <span v-if="run.failures" class="text-destructive">{{ t("common.failed") }} {{ run.failures }}</span>
          </div>
        </section>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="!history.runs.some((run) => run.ended)" @click="history.clear()">{{ t("history.clear") }}</Button>
        <Button @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

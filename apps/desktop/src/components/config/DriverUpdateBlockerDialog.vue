<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { AlertTriangle, Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { AgentUpdateBlocker } from "@/lib/backend/tauri";

const props = withDefaults(
  defineProps<{
    open: boolean;
    blockers: AgentUpdateBlocker[];
    busy?: boolean;
  }>(),
  { busy: false },
);

const emit = defineEmits<{
  "update:open": [value: boolean];
  confirm: [];
}>();

const { t } = useI18n();

const dialogOpen = computed({
  get: () => props.open,
  set: (value) => {
    if (props.busy && !value) return;
    emit("update:open", value);
  },
});

function confirm() {
  if (props.busy) return;
  emit("confirm");
}
</script>

<template>
  <Dialog v-model:open="dialogOpen">
    <DialogContent data-testid="driver-update-blocker-dialog" class="sm:max-w-[480px]">
      <DialogHeader>
        <DialogTitle class="flex items-center gap-2">
          <AlertTriangle class="h-5 w-5 text-amber-500" />
          {{ t("driverStore.driverUpdateBlockedDialogTitle") }}
        </DialogTitle>
        <DialogDescription>{{ t("driverStore.driverUpdateBlockedDialogDescription") }}</DialogDescription>
      </DialogHeader>

      <div class="space-y-3 py-1">
        <ul class="max-h-60 space-y-2 overflow-auto">
          <li v-for="blocker in blockers" :key="blocker.db_type" data-testid="driver-update-blocker-entry" class="rounded-md border px-3 py-2">
            <div class="text-sm font-medium">{{ blocker.label }}</div>
            <div class="mt-1 flex flex-wrap gap-1.5">
              <span v-for="(connection, index) in blocker.connections" :key="blocker.connection_ids?.[index] ?? `${index}-${connection}`" class="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{{ connection }}</span>
            </div>
          </li>
        </ul>
        <p class="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
          <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0" />
          <span>{{ t("driverStore.driverUpdateBlockedDialogWarning") }}</span>
        </p>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" data-testid="driver-update-blocker-cancel" :disabled="busy" @click="dialogOpen = false">
          {{ t("common.cancel") }}
        </Button>
        <Button type="button" data-testid="driver-update-blocker-confirm" :disabled="busy" @click="confirm">
          <Loader2 v-if="busy" class="mr-1.5 h-4 w-4 animate-spin" />
          {{ busy ? t("driverStore.driverUpdateBlockedDialogDisconnecting") : t("driverStore.driverUpdateBlockedDialogConfirm") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

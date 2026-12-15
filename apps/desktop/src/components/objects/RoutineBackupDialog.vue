<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { RoutineBackupObjectType } from "@/lib/routine/routineBackup";

const props = defineProps<{
  open: boolean;
  initialName: string;
  sourceLabel: string;
  objectType: RoutineBackupObjectType;
  busy: boolean;
  error: string;
}>();
const emit = defineEmits<{
  "update:open": [value: boolean];
  confirm: [name: string];
}>();
const { t } = useI18n();

const name = ref(props.initialName);
watch(
  () => [props.open, props.initialName] as const,
  ([open, initialName]) => {
    if (open) name.value = initialName;
  },
);

function confirm() {
  emit("confirm", name.value);
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-[min(90vw,520px)]">
      <DialogHeader>
        <DialogTitle>{{ t("objects.routineBackupTitle", { type: t(objectType === "PROCEDURE" ? "objects.procedure" : "objects.function") }) }}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-3">
        <p class="text-xs text-muted-foreground" data-routine-backup-source>{{ sourceLabel }}</p>
        <p class="text-sm text-muted-foreground">{{ t("objects.routineBackupHint") }}</p>
        <label class="grid gap-1.5">
          <span class="text-sm font-medium">{{ t("objects.routineBackupNameLabel") }}</span>
          <Input v-model="name" data-routine-backup-name :disabled="busy" @keydown.enter="confirm" />
        </label>
        <p v-if="error" role="alert" class="text-sm text-destructive" data-routine-backup-error>{{ error }}</p>
      </div>
      <DialogFooter>
        <Button variant="outline" :disabled="busy" @click="emit('update:open', false)">{{ t("common.cancel") }}</Button>
        <Button :disabled="busy || !name.trim()" data-routine-backup-confirm @click="confirm">{{ t("common.confirm") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

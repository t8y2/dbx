<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { DraftPersistFailure } from "@/lib/app/appClosePersistence";

defineProps<{ failure: DraftPersistFailure }>();
const emit = defineEmits<{ cancel: []; discard: [] }>();
const { t } = useI18n();
const discardLabels = {
  quit: "settings.appCloseDiscardDraftsQuit",
  window: "settings.appCloseDiscardDraftsWindow",
  hide: "settings.appCloseHideWithoutSaving",
};
</script>

<template>
  <Dialog open @update:open="!$event && emit('cancel')">
    <DialogContent class="sm:max-w-[480px]" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle class="pr-6">{{ t("settings.appCloseDraftPersistTitle") }}</DialogTitle>
        <DialogDescription class="max-h-[40vh] overflow-y-auto whitespace-pre-wrap select-text">{{ t("settings.appCloseDraftPersistFailed", { message: failure.message }) }}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" @click="emit('cancel')">{{ t("common.cancel") }}</Button>
        <Button type="button" variant="destructive" class="h-auto py-1.5 whitespace-normal" @click="emit('discard')">{{ t(discardLabels[failure.action]) }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

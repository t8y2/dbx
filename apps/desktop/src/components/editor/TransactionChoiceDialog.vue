<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useTransactionChoiceStore } from "@/stores/transactionChoiceStore";

const { t } = useI18n();
const choices = useTransactionChoiceStore();
const cancelButton = ref<HTMLButtonElement>();
const open = computed({
  get: () => !!choices.pending,
  set: (value: boolean) => {
    if (!value && choices.pending) choices.choose("cancel");
  },
});

function focusCancel(event?: Event) {
  event?.preventDefault();
  cancelButton.value?.focus();
}
watch(
  () => choices.pending,
  async () => {
    await nextTick();
    focusCancel();
  },
);
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-[420px]" :show-close-button="false" @open-auto-focus="focusCancel">
      <DialogHeader>
        <DialogTitle>{{ t("toolbar.transactionChoiceTitle") }}</DialogTitle>
        <DialogDescription>{{ t("toolbar.transactionChoiceMessage", { target: choices.pending?.targetName ?? "" }) }}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button as-child variant="outline"
          ><button ref="cancelButton" type="button" @click="choices.choose('cancel')">{{ t("common.cancel") }}</button></Button
        >
        <Button type="button" variant="outline" @click="choices.choose('rollback')">{{ t("toolbar.rollback") }}</Button>
        <Button type="button" variant="outline" @click="choices.choose('commit')">{{ t("toolbar.commit") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

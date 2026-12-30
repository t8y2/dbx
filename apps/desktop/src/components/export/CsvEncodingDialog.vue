<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CSV_ENCODINGS, type CsvEncoding } from "@/lib/export/csvEncoding";

const props = defineProps<{ initialEncoding: CsvEncoding }>();
const emit = defineEmits<{ finish: [encoding: CsvEncoding | null] }>();
const { t } = useI18n();
const encoding = ref(props.initialEncoding);
</script>

<template>
  <Dialog :open="true" @update:open="(open) => !open && emit('finish', null)">
    <DialogContent class="sm:max-w-xs" @interact-outside.prevent>
      <DialogHeader>
        <DialogTitle>{{ t("settings.csvEncoding") }}</DialogTitle>
      </DialogHeader>
      <form class="grid gap-4" @submit.prevent="emit('finish', encoding)">
        <div role="radiogroup" :aria-label="t('settings.csvEncoding')" class="grid gap-1">
          <label v-for="option in CSV_ENCODINGS" :key="option.value" class="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2 hover:bg-accent" :class="{ 'bg-accent': encoding === option.value }">
            <input v-model="encoding" type="radio" name="csv-encoding" :value="option.value" class="size-4 accent-primary" />
            {{ option.label }}
          </label>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" @click="emit('finish', null)">{{ t("common.cancel") }}</Button>
          <Button type="submit">{{ t("grid.export") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>

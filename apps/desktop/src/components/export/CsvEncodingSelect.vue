<script setup lang="ts">
import { useI18n } from "vue-i18n";
import { CSV_ENCODINGS, type CsvEncoding } from "@/lib/export/csvEncoding";

const { t } = useI18n();
const encoding = defineModel<CsvEncoding>({ required: true });
</script>

<template>
  <label class="flex items-center justify-between gap-2">
    <span>{{ t("settings.csvEncoding") }}</span>
    <select v-model="encoding" class="h-7 shrink-0 rounded-md border border-input bg-background px-1.5 text-xs text-foreground focus-visible:outline-2 focus-visible:outline-ring" @keydown.stop>
      <option v-for="option in CSV_ENCODINGS" :key="option.value" :value="option.value">{{ option.label }}</option>
    </select>
  </label>
</template>

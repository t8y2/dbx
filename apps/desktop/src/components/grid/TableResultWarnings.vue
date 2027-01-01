<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import type { QueryMessage } from "@/types/database";

const props = defineProps<{ messages?: QueryMessage[] }>();
const { t } = useI18n();
const warnings = computed(() => props.messages?.filter((entry) => /^warn(?:ing)?$/i.test(entry.severity.trim())) ?? []);
</script>
<template>
  <details v-if="warnings.length" class="max-h-32 shrink-0 overflow-auto border-b bg-amber-500/10 px-3 py-1 text-xs">
    <summary class="cursor-pointer font-medium">
      <span aria-live="polite" aria-atomic="true">{{ t("grid.tableServerWarnings", { count: warnings.length }) }}</span>
    </summary>
    <ul class="mt-1 space-y-1">
      <li v-for="(warning, i) in warnings" :key="i" class="select-text whitespace-pre-wrap break-all">
        <strong v-if="warning.code">{{ warning.code }} </strong>{{ warning.message }}
        <div v-if="warning.detail" class="mt-0.5 text-muted-foreground">{{ warning.detail }}</div>
        <div v-if="warning.hint" class="mt-0.5 text-muted-foreground">{{ warning.hint }}</div>
      </li>
    </ul>
  </details>
</template>

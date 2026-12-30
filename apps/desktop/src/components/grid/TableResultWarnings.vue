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
    <summary class="cursor-pointer font-medium" role="status">{{ t("grid.tableServerWarnings", { count: warnings.length }) }}</summary>
    <ul class="mt-1 space-y-1">
      <li v-for="(warning, i) in warnings" :key="i" class="select-text whitespace-pre-wrap break-all">
        <strong v-if="warning.code">{{ warning.code }} </strong>{{ warning.message }}
      </li>
    </ul>
  </details>
</template>

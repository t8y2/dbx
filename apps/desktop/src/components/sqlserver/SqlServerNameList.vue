<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";

const props = defineProps<{ names: string[]; label: string; emptyText?: string; compact?: boolean }>();

const { t } = useI18n();
const filter = ref("");
/** A handful of names needs no search. */
const searchable = computed(() => !props.compact && props.names.length > 8);
const visible = computed(() => props.names.filter((name) => name.toLowerCase().includes(filter.value.trim().toLowerCase())));
</script>

<template>
  <div :class="compact ? 'flex min-h-0 flex-col gap-2' : 'space-y-2'">
    <Input v-if="searchable" v-model="filter" class="w-full" :placeholder="t('sqlServerSecurity.search')" :aria-label="t('sqlServerSecurity.search')" data-field="filter" @keydown.enter.prevent />
    <ul class="overflow-y-auto rounded-md border text-xs" :class="compact ? 'min-h-0' : 'max-h-[20rem]'" :aria-label="label">
      <li v-for="name in visible" :key="name" class="truncate border-b px-3 py-2 last:border-b-0" :title="name">{{ name }}</li>
      <li v-if="!visible.length" class="px-3 py-2 text-muted-foreground">{{ names.length ? t("sqlServerSecurity.create.noNames") : (emptyText ?? t("sqlServerSecurity.none")) }}</li>
    </ul>
  </div>
</template>

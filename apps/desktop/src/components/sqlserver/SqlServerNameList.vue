<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";

const props = defineProps<{ names: string[]; label: string; emptyText?: string; compact?: boolean }>();

const { t } = useI18n();
const filter = ref("");
const visible = computed(() => props.names.filter((name) => name.toLowerCase().includes(filter.value.trim().toLowerCase())));
</script>

<template>
  <div class="space-y-2">
    <Input v-if="!compact && names.length" v-model="filter" class="w-full" :placeholder="t('sqlServerSecurity.search')" :aria-label="t('sqlServerSecurity.search')" />
    <ul class="overflow-y-auto rounded-md border p-1 text-sm" :class="compact ? 'max-h-32' : 'max-h-[23rem]'" :aria-label="label">
      <li v-for="name in visible" :key="name" class="truncate px-2 py-1" :title="name">{{ name }}</li>
      <li v-if="!visible.length" class="px-2 py-1 text-muted-foreground">{{ names.length ? t("sqlServerSecurity.create.noNames") : (emptyText ?? t("sqlServerSecurity.none")) }}</li>
    </ul>
  </div>
</template>

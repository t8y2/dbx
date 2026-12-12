<script setup lang="ts">
import { ChevronDown } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

defineProps<{ filters: string[] }>();
const emit = defineEmits<{ open: []; select: [filter: string] }>();
const { t } = useI18n();
</script>

<template>
  <DropdownMenu @update:open="(open) => open && emit('open')">
    <DropdownMenuTrigger as-child>
      <button type="button" class="flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground" :title="t('grid.mongoFilterHistory')" :aria-label="t('grid.mongoFilterHistory')">
        <ChevronDown class="h-3 w-3" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" class="max-h-64 w-72 max-w-[calc(100vw-32px)] overflow-y-auto">
      <p v-if="filters.length === 0" class="px-2 py-1.5 text-xs text-muted-foreground">{{ t("grid.conditionHistoryEmpty") }}</p>
      <DropdownMenuItem v-for="filter in filters" :key="filter" @select="emit('select', filter)">
        <span class="truncate font-mono text-xs" :title="filter">{{ filter }}</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

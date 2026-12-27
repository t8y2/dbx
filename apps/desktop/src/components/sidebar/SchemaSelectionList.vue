<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ChevronDown, ChevronRight } from "@lucide/vue";
import VisibleNameTransfer from "@/components/common/VisibleNameTransfer.vue";
import { isSystemSchemaName } from "@/lib/database/visibleDatabases";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  names: string[];
  databaseType?: DatabaseType;
  systemNames?: ReadonlySet<string>;
  disabled?: boolean;
}>();
const selection = defineModel<Set<string>>({ required: true });
const { t } = useI18n();
const isSystem = (name: string) => props.systemNames?.has(name) ?? isSystemSchemaName(props.databaseType, name);
const expanded = ref({ ordinary: true, system: props.names.some((name) => isSystem(name) && selection.value.has(name)) });
const groups = computed(() => {
  const ordinary: string[] = [];
  const system: string[] = [];
  for (const name of props.names) (isSystem(name) ? system : ordinary).push(name);
  return [
    { key: "ordinary" as const, label: t("visibleSchemas.ordinaryGroup"), names: ordinary },
    { key: "system" as const, label: t("visibleSchemas.systemGroup"), names: system },
  ].filter((group) => group.names.length);
});
const collapsedNames = computed(() => new Set(groups.value.flatMap((group) => (expanded.value[group.key] ? [] : group.names))));
const groupChoices = computed(() => groups.value.map((group) => ({ ...group, selected: group.names.filter((name) => selection.value.has(name)).length })));

function toggleGroup(names: string[], checked: boolean) {
  const next = new Set(selection.value);
  for (const name of names) {
    if (checked) next.add(name);
    else next.delete(name);
  }
  selection.value = next;
}
</script>

<template>
  <div class="min-w-0 space-y-2">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <div v-for="group in groupChoices" :key="group.key" class="flex min-w-0 items-center gap-1" :data-schema-group="group.key">
        <input
          type="checkbox"
          class="h-3.5 w-3.5 shrink-0 accent-primary"
          :aria-label="`${t('visibleSchemas.selectAll')} · ${group.label}`"
          :checked="group.selected === group.names.length"
          :indeterminate.prop="group.selected > 0 && group.selected < group.names.length"
          :disabled="disabled"
          @change="toggleGroup(group.names, ($event.target as HTMLInputElement).checked)"
        />
        <button type="button" class="flex h-7 min-w-0 items-center gap-1 rounded-sm hover:text-primary focus-visible:outline-2 focus-visible:outline-ring" :disabled="disabled" :aria-expanded="expanded[group.key]" @click="expanded[group.key] = !expanded[group.key]">
          <ChevronDown v-if="expanded[group.key]" class="h-4 w-4 shrink-0" /><ChevronRight v-else class="h-4 w-4 shrink-0" />
          <span class="truncate">{{ group.label }}</span>
          <span class="text-muted-foreground">{{ group.selected }}/{{ group.names.length }}</span>
        </button>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-3">
        <button type="button" class="hover:text-primary" :disabled="disabled" @click="selection = new Set(names)">{{ t("visibleSchemas.selectAll") }}</button>
        <button type="button" class="hover:text-primary" :disabled="disabled" @click="selection = new Set()">{{ t("visibleSchemas.clear") }}</button>
      </div>
    </div>
    <VisibleNameTransfer v-model="selection" :names="names" :collapsed-names="collapsedNames" :search-hint="t('visibleSchemas.searchWildcardHint')" :disabled="disabled" />
  </div>
</template>

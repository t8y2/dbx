<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Input } from "@/components/ui/input";

const props = defineProps<{
  options: string[];
  label: string;
  compact?: boolean;
  /** Selected names that cannot be cleared here. */
  locked?: string[];
}>();
const selected = defineModel<string[]>({ required: true });

const { t } = useI18n();
const filter = ref("");
const typed = computed(() => filter.value.trim());
// A typed name stays visible although the server list does not contain it.
const names = computed(() => [...props.options, ...selected.value.filter((name) => !props.options.includes(name))]);
const visible = computed(() => names.value.filter((name) => name.toLowerCase().includes(typed.value.toLowerCase())));
const canAdd = computed(() => !!typed.value && !names.value.includes(typed.value));

function toggle(name: string) {
  selected.value = selected.value.includes(name) ? selected.value.filter((item) => item !== name) : [...selected.value, name];
}

function add() {
  if (!canAdd.value) return;
  selected.value = [...selected.value, typed.value];
  filter.value = "";
}
</script>

<template>
  <div :class="compact ? 'flex min-h-0 flex-col gap-2' : 'space-y-2'">
    <Input v-model="filter" class="w-full shrink-0" :placeholder="t('sqlServerSecurity.create.filter')" :aria-label="t('sqlServerSecurity.create.filter')" @keydown.enter.prevent="add" />
    <div class="overflow-y-auto rounded-md border p-1" :class="compact ? 'min-h-0' : 'max-h-[23rem]'" role="group" :aria-label="label">
      <label v-for="name in visible" :key="name" class="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-accent has-disabled:cursor-default">
        <input type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" :checked="selected.includes(name)" :disabled="locked?.includes(name)" :data-name="name" @change="toggle(name)" />
        <span class="min-w-0 truncate" :title="name">{{ name }}</span>
      </label>
      <button v-if="canAdd" type="button" class="w-full rounded px-2 py-1 text-left text-xs text-primary hover:bg-accent" data-action="add-name" @click="add">{{ t("sqlServerSecurity.create.addName", { name: typed }) }}</button>
      <p v-else-if="!visible.length" class="px-2 py-1 text-xs text-muted-foreground">{{ t("sqlServerSecurity.create.noNames") }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { DatabaseZap, Loader2 } from "@lucide/vue";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { useConnectionStore } from "@/stores/connectionStore";
import { readOracleScope, saveOracleScope, type OracleLevel } from "@/lib/metadata/oracleIntrospection";
import { oracleIntrospectionMessages } from "@/i18n/locales/oracleIntrospection";

const props = defineProps<{ id: string; database: string; schemas: string[] }>();
const store = useConnectionStore();
const { t: globalT } = useI18n();
const { t } = useI18n({ useScope: "local", messages: oracleIntrospectionMessages });
const state = computed(() => store.oracleIntrospection.status(props.id, props.database));
const main = ref<OracleLevel | 0>(2);
const extra = ref(new Map<string, OracleLevel>());
const search = ref("");
const failed = ref(false);
const levels = ["demand", "tables", "columns", "comments"] as const;
const schemas = computed(() => [...new Set([...extra.value.keys(), ...props.schemas])].filter((name) => name !== state.value?.main && name.toLowerCase().includes(search.value.trim().toLowerCase())));

function reset(open: boolean) {
  if (!open) return;
  const scope = readOracleScope(props.id, props.database);
  main.value = scope.main;
  extra.value = new Map(scope.extra);
  search.value = "";
  failed.value = false;
}
function setLevel(schema: string, event: Event) {
  const level = Number((event.target as HTMLSelectElement).value);
  if (level) extra.value.set(schema, level as OracleLevel);
  else extra.value.delete(schema);
}
function refresh() {
  const { id, database } = props;
  failed.value = false;
  try {
    saveOracleScope(id, database, { main: main.value, extra: [...extra.value].filter(([name]) => name !== state.value?.main) });
    store.invalidateCompletionCache(id, database);
    void store.oracleIntrospection.warm(id, database);
  } catch {
    failed.value = true;
  }
}
</script>

<template>
  <Popover @update:open="reset">
    <PopoverTrigger as-child>
      <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="t('title')" :aria-label="t('title')">
        <Loader2 v-if="state?.pending" class="h-4 w-4 animate-spin" />
        <DatabaseZap v-else class="h-4 w-4" :class="{ 'text-amber-600': state?.failed }" />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="end" class="w-96 space-y-3 text-xs">
      <h3 class="font-semibold">{{ t("title") }}</h3>
      <label class="flex items-center justify-between gap-2">
        <span class="truncate">{{ t("main") }} {{ state?.main }}</span>
        <select v-model.number="main" class="max-w-[60%] rounded border bg-background p-1">
          <option v-for="(label, n) in levels" :key="label" :value="n">{{ n || "" }} {{ t(label) }}</option>
        </select>
      </label>
      <input v-model="search" type="search" class="w-full rounded border bg-background px-2 py-1" :placeholder="globalT('editor.searchSchema')" :aria-label="globalT('editor.searchSchema')" />
      <div class="max-h-60 space-y-1 overflow-y-auto">
        <label v-for="name in schemas" :key="name" class="flex items-center justify-between gap-2">
          <span class="truncate" :title="name">{{ name }}</span>
          <select :value="extra.get(name) ?? 0" class="max-w-[60%] rounded border bg-background p-1" @change="setLevel(name, $event)">
            <option v-for="(label, n) in levels" :key="label" :value="n">{{ n || "" }} {{ t(label) }}</option>
          </select>
        </label>
      </div>
      <p v-if="failed || state?.failed" class="text-destructive" role="alert">{{ t("error") }}</p>
      <Button size="sm" class="w-full" :disabled="!!state?.pending || !store.connectedIds.has(id)" @click="refresh">{{ state?.pending ? globalT("common.loading") : t("refresh") }}</Button>
    </PopoverContent>
  </Popover>
</template>

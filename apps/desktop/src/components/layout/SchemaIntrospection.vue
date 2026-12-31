<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { DatabaseZap, Loader2 } from "@lucide/vue";
import { Dialog, DialogContent, DialogTrigger, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useConnectionStore } from "@/stores/connectionStore";
import { validMinutes, type IntrospectionEngine, readIntrospectionScope, saveIntrospectionScope, type IntrospectionLevel } from "@/lib/metadata/schemaIntrospection";
import { schemaIntrospectionMessages } from "@/i18n/locales/schemaIntrospection";

const props = defineProps<{ id: string; database: string; schemas: string[]; engine: IntrospectionEngine; standalone?: boolean; selectedSchema?: string }>();
const emit = defineEmits<{ close: [] }>();
const store = useConnectionStore();
const { t: globalT } = useI18n();
const { t } = useI18n({ useScope: "local", messages: schemaIntrospectionMessages });
const state = computed(() => store.schemaIntrospection?.status(props.id, props.database));
const title = computed(() => t("title"));
const never = ref(true);
const ttl = ref(1440);
const automatic = ref(false);
const interval = ref(30);
const invalid = computed(() => (!never.value && !validMinutes(ttl.value)) || (automatic.value && !validMinutes(interval.value)));
const searchLabel = computed(() => globalT(props.engine === "mysql" ? "editor.searchDatabase" : "editor.searchSchema"));
const main = ref<IntrospectionLevel | 0>(2);
const extra = ref(new Map<string, IntrospectionLevel>());
const search = ref("");
const failed = ref(false);
const levels = ["demand", "tables", "columns", "comments"] as const;
const schemas = computed(() => [...new Set([props.selectedSchema ?? "", ...extra.value.keys(), ...props.schemas])].filter((name) => name && name !== state.value?.main && name.toLowerCase().includes(search.value.trim().toLowerCase())));

function reset(open: boolean) {
  if (!open) {
    if (props.standalone) emit("close");
    return;
  }
  const scope = readIntrospectionScope(props.id, props.database);
  never.value = !validMinutes(scope.ttlMinutes);
  ttl.value = scope.ttlMinutes || 1440;
  automatic.value = validMinutes(scope.autoMinutes);
  interval.value = scope.autoMinutes || 30;
  main.value = scope.main;
  extra.value = new Map(scope.extra);
  search.value = props.selectedSchema ?? "";
  failed.value = false;
}
if (props.standalone) reset(true);
function setLevel(schema: string, event: Event) {
  const level = Number((event.target as HTMLSelectElement).value);
  if (level) extra.value.set(schema, level as IntrospectionLevel);
  else extra.value.delete(schema);
}
function refresh() {
  if (invalid.value) return;
  const { id, database } = props;
  failed.value = false;
  try {
    saveIntrospectionScope(id, database, { ttlMinutes: never.value ? 0 : ttl.value, autoMinutes: automatic.value ? interval.value : 0, main: main.value, extra: [...extra.value].filter(([name]) => name && name !== state.value?.main) });
    store.invalidateCompletionCache(id, database);
    void store.schemaIntrospection.warm(id, database, true);
  } catch {
    failed.value = true;
  }
}
</script>

<template>
  <Dialog :default-open="standalone" @update:open="reset">
    <DialogTrigger v-if="!standalone" as-child>
      <Button variant="ghost" size="icon" class="h-7 w-7 shrink-0" :title="title" :aria-label="title">
        <Loader2 v-if="state?.pending" class="h-4 w-4 animate-spin" />
        <DatabaseZap v-else class="h-4 w-4" :class="{ 'text-amber-600': state?.failed }" />
      </Button>
    </DialogTrigger>
    <DialogContent class="max-w-lg max-h-[90vh] overflow-y-auto gap-3 text-xs">
      <DialogTitle>{{ title }}</DialogTitle>
      <DialogDescription class="truncate">{{ store.getConfig?.(id)?.name }} {{ database }}</DialogDescription>
      <label class="flex items-center justify-between gap-2">
        <span class="truncate">{{ engine === "mysql" ? globalT("editor.defaultDatabase") : t("main") }} {{ state?.main }}</span>
        <select v-model.number="main" class="max-w-[60%] rounded border bg-background p-1">
          <option v-for="(label, n) in levels" :key="label" :value="n">{{ n || "" }} {{ t(label) }}</option>
        </select>
      </label>
      <input v-model="search" type="search" class="w-full rounded border bg-background px-2 py-1" :placeholder="searchLabel" :aria-label="searchLabel" />
      <div class="max-h-60 space-y-1 overflow-y-auto">
        <label v-for="name in schemas" :key="name" class="flex items-center justify-between gap-2">
          <span class="truncate" :title="name">{{ name }}</span>
          <select :value="extra.get(name) ?? 0" class="max-w-[60%] rounded border bg-background p-1" @change="setLevel(name, $event)">
            <option v-for="(label, n) in levels" :key="label" :value="n">{{ n || "" }} {{ t(label) }}</option>
          </select>
        </label>
      </div>
      <div class="grid gap-3 border-t pt-3">
        <div class="flex items-center justify-between gap-2">
          <label class="flex items-center gap-2"><input v-model="never" type="checkbox" />{{ t("never") }}</label>
          <label class="flex items-center gap-2"
            >{{ t("ttl") }}
            <input v-model.number="ttl" type="number" min="1" max="5256000" step="1" required :disabled="never" class="w-24 rounded border bg-background p-1 disabled:opacity-50 invalid:border-destructive" />
          </label>
        </div>
        <div class="flex items-center justify-between gap-2">
          <label class="flex items-center gap-2"><input v-model="automatic" type="checkbox" />{{ t("auto") }}</label>
          <input v-model.number="interval" type="number" min="1" max="5256000" step="1" required :aria-label="t('auto')" :disabled="!automatic" class="w-24 rounded border bg-background p-1 disabled:opacity-50 invalid:border-destructive" />
        </div>
        <p class="text-muted-foreground">{{ t("connected") }}</p>
      </div>
      <p v-if="failed || state?.failed" class="text-destructive" role="alert">{{ t("error") }}</p>
      <Button size="sm" class="w-full" :disabled="invalid || !!state?.pending || !store.connectedIds.has(id)" @click="refresh">{{ state?.pending ? globalT("common.loading") : t("refresh") }}</Button>
    </DialogContent>
  </Dialog>
</template>

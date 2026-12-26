<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Loader2 } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { useToast } from "@/composables/useToast";
import { useSettingsStore } from "@/stores/settingsStore";
import { listConstraints, listTriggers } from "@/lib/backend/api";
import { oracleTriggerReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { tableReads } from "@/lib/metadata/tableMetadataReads";
import { loadObjectDdl } from "@/lib/metadata/objectDdlCache";
import { loadObjectMetadataFacet, type ObjectMetadataRequest } from "@/lib/metadata/objectMetadataCache";
import { applyDdlTextPreferences } from "@/lib/sql/ddlPreferences";
import { copyToClipboard } from "@/lib/common/clipboard";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  facet: "indexes" | "constraints" | "foreignKeys" | "triggers" | "ddl";
  request: ObjectMetadataRequest;
  databaseType?: string;
}>();

const { t } = useI18n();
const { toast } = useToast();
const settings = useSettingsStore();
const rows = ref<{ name: string; detail: string }[]>([]);
const ddl = ref("");
const loading = ref(true);
const error = ref("");

const metadataReaders = {
  indexes: async (request: ObjectMetadataRequest) => {
    const args = metadataArgs(request);
    const { value } = await loadObjectMetadataFacet(request, "indexes", () => tableReads.listIndexes(...args, request.exactIdentity));
    return value.map((index) => ({ name: index.name, detail: [index.index_type, index.columns.join(", "), index.filter].filter(Boolean).join(" · ") }));
  },
  constraints: async (request: ObjectMetadataRequest) => {
    const args = metadataArgs(request);
    const { value } = await loadObjectMetadataFacet(request, "constraints", () => listConstraints(...args, request.exactIdentity));
    return value.map((constraint) => ({ name: constraint.name, detail: constraint.definition || constraint.constraint_type }));
  },
  foreignKeys: async (request: ObjectMetadataRequest) => {
    const args = metadataArgs(request);
    const { value } = await loadObjectMetadataFacet(request, "foreign-keys", () => tableReads.listForeignKeys(...args, request.exactIdentity));
    return value.map((key) => ({ name: key.name, detail: `${key.column} → ${[key.ref_schema, key.ref_table, key.ref_column].filter(Boolean).join(".")}` }));
  },
  triggers: async (request: ObjectMetadataRequest) => {
    const args = metadataArgs(request);
    const readOptions = oracleTriggerReadOptions(props.databaseType as DatabaseType | undefined, request.catalog);
    const cacheRequest = readOptions ? { ...request, oracleTriggerContract: 1 as const } : request;
    const { value } = await loadObjectMetadataFacet(cacheRequest, "triggers", () => listTriggers(...args, readOptions ?? (request.exactIdentity || undefined)));
    return value.map((trigger) => ({ name: trigger.name, detail: [trigger.timing, trigger.event, trigger.level].filter(Boolean).join(" ") }));
  },
};

function metadataArgs(request: ObjectMetadataRequest) {
  return [request.connectionId, request.database, request.schema, request.tableName, request.catalog] as const;
}

watch(
  () => [props.facet, props.request] as const,
  async ([facet, request], _previous, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    loading.value = true;
    error.value = "";
    try {
      if (facet === "ddl") {
        const result = await loadObjectDdl(request);
        if (current) ddl.value = applyDdlTextPreferences(result.ddl, props.databaseType as DatabaseType | undefined, settings.editorSettings);
      } else {
        const items = await metadataReaders[facet](request);
        if (current) rows.value = items;
      }
    } catch (cause) {
      if (current) error.value = cause instanceof Error ? cause.message : String(cause);
      console.warn("[DBX] Failed to load a table structure preview", { facet, database: request.database, schema: request.schema, table: request.tableName, error: cause });
    } finally {
      if (current) loading.value = false;
    }
  },
  { immediate: true },
);

async function copyDdl() {
  try {
    await copyToClipboard(ddl.value);
    toast(t("contextMenu.ddlCopied"), 2000);
  } catch (cause) {
    toast(t("grid.copyFailed", { message: cause instanceof Error ? cause.message : String(cause) }), 5000);
  }
}
</script>

<template>
  <div v-if="loading" class="flex h-40 items-center justify-center" :aria-label="t('common.loading')" role="status"><Loader2 class="h-4 w-4 animate-spin text-muted-foreground" /></div>
  <div v-else-if="error" class="p-4 text-xs text-destructive" role="alert">{{ error }}</div>
  <template v-else-if="facet === 'ddl' && ddl">
    <div class="border-b px-3 py-1">
      <Button variant="ghost" size="sm" class="h-7 text-xs" @click="copyDdl">{{ t("grid.copyDdl") }}</Button>
    </div>
    <pre class="m-0 select-text px-4 py-3 font-mono text-xs leading-relaxed">{{ ddl }}</pre>
  </template>
  <dl v-else-if="facet !== 'ddl' && rows.length" class="grid grid-cols-[minmax(max-content,1fr)_2fr] text-xs">
    <template v-for="(row, index) in rows" :key="index">
      <dt class="border-b px-3 py-2 font-medium">{{ row.name }}</dt>
      <dd class="border-b px-3 py-2 font-mono text-muted-foreground">{{ row.detail }}</dd>
    </template>
  </dl>
  <div v-else class="p-6 text-center text-xs text-muted-foreground">{{ t("grid.tableInfoEmpty") }}</div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Clipboard, ExternalLink, Loader2, RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useTheme } from "@/composables/useTheme";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import { loadDatabaseDdl } from "@/lib/database/databaseDdl";
import { createShikiSqlHighlighter, type SqlHighlighter } from "@/lib/sql/sqlHighlighter";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { DatabaseType } from "@/types/database";

const props = defineProps<{
  open: boolean;
  connectionId: string;
  database: string;
  catalog?: string;
  schema?: string;
  databaseType: DatabaseType | undefined;
  driverProfile?: string | null;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const { t } = useI18n();
const { toast } = useToast();
const { isDark } = useTheme();
const connectionStore = useConnectionStore();
const queryStore = useQueryStore();

const ddl = ref("");
const loading = ref(false);
const error = ref("");
const highlighter = ref<SqlHighlighter | null>(null);
let requestId = 0;

const title = computed(() => `${props.database} - ${t("contextMenu.viewDdl")}`);
const highlighted = computed(() => (highlighter.value && ddl.value ? highlighter.value(ddl.value, isDark.value ? "dark" : "light") : ""));

async function load() {
  const current = ++requestId;
  loading.value = true;
  error.value = "";
  try {
    await connectionStore.ensureConnected(props.connectionId);
    const text = await loadDatabaseDdl({ connectionId: props.connectionId, database: props.database, catalog: props.catalog, schema: props.schema, databaseType: props.databaseType, driverProfile: props.driverProfile });
    if (current !== requestId) return;
    ddl.value = text;
  } catch (e: any) {
    if (current !== requestId) return;
    ddl.value = "";
    error.value = e?.message || String(e);
  } finally {
    if (current === requestId) loading.value = false;
  }
}

watch(
  () => [props.open, props.connectionId, props.database, props.catalog, props.schema] as const,
  ([open]) => {
    if (open) void load();
    else requestId += 1;
  },
  { immediate: true },
);

onMounted(async () => {
  highlighter.value = await createShikiSqlHighlighter({ appearance: () => (isDark.value ? "dark" : "light") });
});

async function copyDdl() {
  if (!ddl.value) return;
  try {
    await copyToClipboard(ddl.value);
    toast(t("grid.copied"), 2000);
  } catch (e: any) {
    toast(e?.message || String(e), 5000);
  }
}

// Always a fresh tab: reusing a same-titled tab would overwrite SQL the user typed there.
function openInNewTab() {
  if (!ddl.value) return;
  // Seed the tab with its complete SQL so createTab records the same text as
  // originalSql. This keeps the read-only DDL tab clean when it is closed.
  queryStore.createTab(props.connectionId, props.database, title.value, "query", props.schema, ddl.value, props.catalog, { forceNew: true, forceWordWrap: true, schemaQualifiesSql: true });
  emit("update:open", false);
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="flex max-h-[min(80vh,640px)] min-w-0 max-w-[min(860px,calc(100vw-32px))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(860px,calc(100vw-32px))]">
      <DialogHeader class="shrink-0 border-b px-4 py-3 pr-11">
        <DialogTitle class="min-w-0 truncate text-sm">{{ title }}</DialogTitle>
      </DialogHeader>

      <div class="min-h-32 flex-1 overflow-auto p-4">
        <div v-if="loading" class="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 class="h-3.5 w-3.5 animate-spin" />
          {{ t("common.loading") }}
        </div>
        <p v-else-if="error" class="break-words text-xs text-destructive" role="alert">{{ error }}</p>
        <pre v-else-if="highlighted" class="whitespace-pre-wrap break-words rounded border bg-muted/30 p-3 font-mono text-xs" data-testid="database-ddl" v-html="highlighted"></pre>
        <pre v-else class="whitespace-pre-wrap break-words rounded border bg-muted/30 p-3 font-mono text-xs" data-testid="database-ddl">{{ ddl }}</pre>
      </div>

      <DialogFooter class="shrink-0 flex-wrap gap-2 border-t px-4 py-3 sm:justify-end">
        <Button variant="outline" @click="emit('update:open', false)">{{ t("common.close") }}</Button>
        <Button variant="outline" :disabled="loading || !!error || !ddl" :title="t('contextMenu.openDdlInNewTab')" @click="openInNewTab">
          <ExternalLink class="h-4 w-4" />
          {{ t("contextMenu.openDdlInNewTab") }}
        </Button>
        <Button variant="outline" :disabled="loading" :title="t('structureEditor.refresh')" @click="load">
          <RefreshCw class="h-4 w-4" />
          {{ t("structureEditor.refresh") }}
        </Button>
        <Button variant="outline" :disabled="loading || !!error || !ddl" @click="copyDdl">
          <Clipboard class="h-4 w-4" />
          {{ t("grid.copyDdl") }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

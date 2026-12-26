<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { RefreshCw } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createSessionDiagnosticReader, type SessionDiagnosticReader } from "@/lib/database/sessionDiagnosticReader";
import { translateBackendError } from "@/i18n/backend-errors";
import { loadSqlServerReplicaHealth, type SqlServerReplicaHealth } from "@/lib/sqlserver/sqlServerReplicaHealth";

const props = defineProps<{ connectionId: string; connectionName: string }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const result = shallowRef<SqlServerReplicaHealth>();
const loading = ref(false);
const error = ref("");
const columns = ["group", "primary", "replica", "role", "connected", "database", "synchronization", "health", "sendQueue", "redoQueue"] as const;
let closed = false;
let activeReader: SessionDiagnosticReader | undefined;
onBeforeUnmount(() => {
  closed = true;
  activeReader?.stop();
});

async function refresh() {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  // Keep the switch to master out of the JDBC pool shared by metadata requests.
  const reader = createSessionDiagnosticReader({ connectionId: props.connectionId, database: "master" });
  activeReader = reader;
  try {
    const data = await loadSqlServerReplicaHealth((sql, maxRows) => reader.query(sql, maxRows, 15));
    if (!closed) result.value = data;
  } catch (cause) {
    if (!closed) {
      result.value = undefined;
      error.value = translateBackendError(t, cause);
    }
  } finally {
    reader.close();
    activeReader = undefined;
    if (!closed) loading.value = false;
  }
}
void refresh();
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="flex max-h-[80vh] flex-col gap-3 sm:max-w-[min(70rem,calc(100vw-2rem))]">
      <DialogHeader>
        <DialogTitle>{{ t("sqlServerReplicaHealth.title") }}</DialogTitle>
        <DialogDescription>{{ connectionName }}</DialogDescription>
      </DialogHeader>
      <div class="flex items-center justify-between gap-2">
        <div class="text-xs text-muted-foreground" role="status">
          <template v-if="loading">{{ t("common.loading") }}</template>
          <template v-else-if="result?.status === 'ready' && result.partial">{{ t("sqlServerReplicaHealth.partial") }}</template>
        </div>
        <Button variant="outline" size="sm" :disabled="loading" @click="refresh"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />{{ t("common.refresh") }}</Button>
      </div>
      <p v-if="error" role="alert" class="break-words text-sm text-destructive">{{ error }}</p>
      <p v-else-if="result && result.status !== 'ready'" role="status" class="py-5 text-sm text-muted-foreground">{{ t(`sqlServerReplicaHealth.${result.status}`) }}</p>
      <template v-else-if="result?.status === 'ready'">
        <p v-if="result.limited" role="status" class="text-xs text-muted-foreground">{{ t("sqlServerReplicaHealth.limited") }}</p>
        <div class="min-h-0 overflow-auto rounded-md border">
          <table class="w-full border-collapse text-left text-xs" :aria-label="t('sqlServerReplicaHealth.title')">
            <thead class="sticky top-0 bg-muted">
              <tr>
                <th v-for="column in columns" :key="column" scope="col" class="whitespace-nowrap px-2 py-2 font-medium" :class="{ 'text-right': column.endsWith('Queue') }">{{ t(`sqlServerReplicaHealth.columns.${column}`) }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in result.rows" :key="index" class="border-t hover:bg-muted/40">
                <td
                  v-for="column in columns"
                  :key="column"
                  class="whitespace-nowrap px-2 py-1.5"
                  :class="{ 'text-right tabular-nums': column.endsWith('Queue'), 'text-muted-foreground': !row[column], 'text-destructive': (column === 'connected' && row[column] === 'DISCONNECTED') || (column === 'health' && row[column] === 'NOT_HEALTHY') }"
                >
                  {{ row[column] || "–" }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </DialogContent>
  </Dialog>
</template>

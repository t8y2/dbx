<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { useConnectionStore } from "@/stores/connectionStore";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { collectSqlServerSnapshot, saveSqlServerSnapshot } from "@/lib/export/sqlServerSchemaSnapshot";

const props = defineProps<{ connectionId: string; database: string }>();
const { t } = useI18n();
const store = useConnectionStore();
const snapshot = shallowRef<Awaited<ReturnType<typeof collectSqlServerSnapshot>>>();
const count = computed(() => Object.keys(snapshot.value?.files ?? {}).length);
const reading = ref(false);
const progress = ref("");
const saving = ref(false);
const error = ref("");
const saved = ref(false);
let generation = 0;

function clear() {
  generation++;
  reading.value = false;
  progress.value = "";
  saving.value = false;
  error.value = "";
  saved.value = false;
  snapshot.value = undefined;
}

watch(
  [
    () => props.connectionId,
    () => props.database,
    () => {
      const config = store.getConfig(props.connectionId);
      return config && connectionConfigFingerprint(config);
    },
  ],
  clear,
  { flush: "sync" },
);
onBeforeUnmount(clear);

async function read() {
  clear();
  const connection = store.getConfig(props.connectionId);
  if (connection?.db_type !== "sqlserver") return;
  const current = generation;
  reading.value = true;
  try {
    const result = await collectSqlServerSnapshot(
      connection,
      props.database,
      () => current === generation,
      (schema, position, total) => {
        progress.value = schema + " · " + position + " / " + total;
      },
    );
    if (current === generation) snapshot.value = result;
  } catch (e) {
    if (current === generation) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (current === generation) reading.value = false;
  }
}

async function save() {
  if (!snapshot.value || saving.value) return;
  const current = generation;
  saving.value = true;
  error.value = "";
  try {
    const success = await saveSqlServerSnapshot(snapshot.value.files, () => current === generation);
    if (success && current === generation) {
      clear();
      saved.value = true;
    }
  } catch (e) {
    if (current === generation) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (current === generation) saving.value = false;
  }
}
</script>
<template>
  <div class="space-y-2 rounded-md border p-3 text-xs">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="font-medium">{{ t("databaseExport.sqlServerSnapshot") }} · {{ database }}</div>
        <p class="mt-1 text-muted-foreground">{{ t("databaseExport.sqlServerSnapshotScope") }}</p>
      </div>
      <Button size="sm" variant="outline" class="shrink-0" :disabled="reading || saving" @click="read">{{ t(reading ? "common.loading" : snapshot ? "common.refresh" : "databaseExport.sqlServerSnapshot") }}</Button>
    </div>
    <div v-if="reading || snapshot" class="flex items-center gap-2">
      <span v-if="reading" class="mr-auto truncate" role="status">{{ progress }}</span>
      <span v-if="snapshot" class="mr-auto">{{ t("databaseExport.sqlServerSnapshotResult", { count, skipped: snapshot.skipped.length }) }}</span>
      <Button size="sm" variant="outline" :disabled="saving" @click="clear">{{ t("common.cancel") }}</Button>
      <Button v-if="count" size="sm" :disabled="saving" @click="save">{{ t("common.save") }} ZIP</Button>
    </div>
    <ul v-if="snapshot?.skipped.length" class="max-h-24 overflow-auto break-all text-destructive">
      <li v-for="item in snapshot.skipped" :key="item">{{ item }}</li>
    </ul>
    <p v-if="error" role="alert" class="break-all text-destructive">{{ error }}</p>
    <p v-if="saved" role="status">{{ t("databaseExport.exportSuccess") }}</p>
  </div>
</template>

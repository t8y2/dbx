<script setup lang="ts">
import { shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import * as api from "@/lib/backend/api";

const props = defineProps<{ target: { connectionId: string; database: string; schema: string; name: string; catalog?: string } }>();
const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const values = shallowRef<string[]>();
const error = shallowRef("");
const fields = ["LAST_NUMBER", "minValue", "maxValue", "increment", "cacheSize", "cycle"];
watch(
  () => props.target,
  async (target, _, onCleanup) => {
    values.value = undefined;
    error.value = "";
    let current = true;
    onCleanup(() => {
      current = false;
    });
    // Read the stored cache boundary without advancing the sequence. Cast before
    // crossing the RPC boundary to preserve Oracle NUMBER precision.
    const sql = `SELECT TO_CHAR(LAST_NUMBER), TO_CHAR(MIN_VALUE), TO_CHAR(MAX_VALUE), TO_CHAR(INCREMENT_BY), TO_CHAR(CACHE_SIZE), CYCLE_FLAG
FROM SYS.ALL_SEQUENCES WHERE SEQUENCE_OWNER = '${target.schema.replaceAll("'", "''")}' AND SEQUENCE_NAME = '${target.name.replaceAll("'", "''")}'`;
    try {
      const result = await api.executeQuery(target.connectionId, target.database, sql, undefined, undefined, { catalog: target.catalog, maxRows: 2 });
      if (!current) return;
      if (result.execution_error) throw new Error(String(result.rows[0]?.[0] ?? t("postgresSequence.queryFailed")));
      if (result.rows.length !== 1 || result.rows[0]?.length !== fields.length) throw new Error(t("postgresSequence.errors.missingSequence"));
      values.value = result.rows[0].map((cell) => String(cell ?? "—"));
    } catch (e) {
      if (current) error.value = e instanceof Error ? e.message : String(e);
    }
  },
  { immediate: true },
);
</script>
<template>
  <Dialog
    :open="true"
    @update:open="
      (open) => {
        if (!open) emit('close');
      }
    "
  >
    <DialogContent class="max-h-[80vh] overflow-auto">
      <DialogHeader>
        <DialogTitle class="break-all">{{ t("postgresSequence.title") }} · {{ target.schema }}.{{ target.name }}</DialogTitle>
        <DialogDescription>{{ t("postgresSequence.stateHint") }}</DialogDescription>
      </DialogHeader>
      <p v-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
      <p v-else-if="!values" role="status">{{ t("common.loading") }}</p>
      <dl v-else class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
        <template v-for="(field, index) in fields" :key="field">
          <dt class="text-muted-foreground">{{ field === "LAST_NUMBER" ? field : t("postgresSequence." + field) }}</dt>
          <dd class="select-text break-all text-right font-mono">{{ values[index] }}</dd>
        </template>
      </dl>
    </DialogContent>
  </Dialog>
</template>

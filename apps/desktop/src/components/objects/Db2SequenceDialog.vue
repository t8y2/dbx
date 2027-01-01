<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { db2SequenceQuery, db2SequenceChange, type Db2Sequence } from "@/lib/database/db2Sequence";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";

const props = defineProps<{ target: { connectionId: string; database: string; schema: string; catalog?: string } }>();
const emit = defineEmits<{ close: []; preview: [sql: string] }>();
const { t } = useI18n();
const sequences = shallowRef<Db2Sequence[]>([]);
const selected = ref("");
const draft = ref<Db2Sequence>();
const error = ref("");
const loading = ref(false);
const base = computed(() => sequences.value.find((seq) => seq.name === selected.value));
watch(base, (seq) => {
  draft.value = seq ? { ...seq } : undefined;
});
const changes = computed(() => (base.value && draft.value ? db2SequenceChange(props.target.schema, base.value, draft.value) : undefined));
const fields = ["minValue", "maxValue", "increment"] as const;
watch(
  () => props.target,
  async (target, _, onCleanup) => {
    sequences.value = [];
    selected.value = "";
    error.value = "";
    loading.value = true;
    let current = true;
    onCleanup(() => {
      current = false;
    });
    try {
      const result = await api.executeQuery(target.connectionId, target.database, db2SequenceQuery(target.schema), undefined, undefined, { catalog: target.catalog, maxRows: 5000 });
      if (!current) return;
      if (result.error || result.execution_error) {
        error.value = result.error ? translateBackendError(t, result.error) : String(result.rows[0]?.[0] ?? t("postgresSequence.queryFailed"));
        return;
      }
      if (result.truncated || result.has_more) throw new Error(t("objectDependencies.partial"));
      if (!result.rows.length) return;
      sequences.value = result.rows.map(([name, minValue, maxValue, increment, cycle, precision, dataType]) => {
        if (typeof dataType !== "string" || typeof name !== "string" || typeof minValue !== "string" || typeof maxValue !== "string" || typeof increment !== "string" || !["Y", "N"].includes(String(cycle))) throw new Error(t("postgresSequence.errors.invalidMetadata"));
        return { name, dataType: dataType.trim().toUpperCase(), precision: Number(precision), minValue: minValue.trim(), maxValue: maxValue.trim(), increment: increment.trim(), cycle: cycle === "Y" };
      });
      selected.value = sequences.value[0]!.name;
    } catch (e) {
      if (current) error.value = translateBackendError(t, e);
    } finally {
      if (current) loading.value = false;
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
        <DialogTitle>{{ t("postgresSequence.title") }} · {{ target.schema }}</DialogTitle>
        <DialogDescription>{{ t("contextMenu.openInSqlEditor") }}</DialogDescription>
      </DialogHeader>
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <p v-else-if="loading">{{ t("common.loading") }}</p>
      <p v-else-if="!draft">{{ t("common.noResults") }}</p>
      <template v-else>
        <SearchableSelect v-model="selected" :options="sequences.map((s) => s.name)" :placeholder="t('objects.sequence')" :search-placeholder="t('objects.search')" :empty-text="t('common.noResults')" />
        <label v-for="field in fields" :key="field" class="grid grid-cols-[8rem_1fr] items-center gap-2 text-sm">{{ t("postgresSequence." + field) }}<Input v-model="draft[field]" /></label>
        <label class="flex items-center gap-2 text-sm"><input v-model="draft.cycle" type="checkbox" />{{ t("postgresSequence.cycle") }}</label>
        <p v-if="changes?.error" role="alert" class="text-sm text-destructive">{{ t("postgresSequence.errors." + changes.error) }}</p>
        <pre v-else-if="changes?.sql" class="select-text whitespace-pre-wrap break-all rounded border p-3 text-xs">{{ changes.sql }}</pre>
        <DialogFooter
          ><Button :disabled="!changes?.sql" @click="changes?.sql && emit('preview', changes.sql)">{{ t("contextMenu.openInSqlEditor") }}</Button></DialogFooter
        >
      </template>
    </DialogContent>
  </Dialog>
</template>

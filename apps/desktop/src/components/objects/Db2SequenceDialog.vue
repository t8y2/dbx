<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { db2SequenceQuery, db2SequenceChange, type Db2Sequence } from "@/lib/database/db2Sequence";
import * as api from "@/lib/backend/api";

const props = defineProps<{ target: { connectionId: string; database: string; schema: string; catalog?: string } }>();
const emit = defineEmits<{ close: []; preview: [sql: string] }>();
const { t } = useI18n();
const sequences = shallowRef<Db2Sequence[]>([]);
const selected = ref("");
const draft = ref<Db2Sequence>();
const error = ref("");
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
    let current = true;
    onCleanup(() => {
      current = false;
    });
    try {
      const result = await api.executeQuery(target.connectionId, target.database, db2SequenceQuery(target.schema), undefined, undefined, { catalog: target.catalog, maxRows: 5000 });
      if (!current) return;
      if (result.execution_error) throw new Error(String(result.rows[0]?.[0] ?? t("postgresSequence.queryFailed")));
      if (!result.rows.length) throw new Error(t("postgresSequence.errors.missingSequence"));
      sequences.value = result.rows.map(([name, minValue, maxValue, increment, cycle]) => {
        if (typeof name !== "string" || typeof minValue !== "string" || typeof maxValue !== "string" || typeof increment !== "string" || !["Y", "N"].includes(String(cycle))) throw new Error(t("postgresSequence.errors.invalidMetadata"));
        return { name, minValue: minValue.trim(), maxValue: maxValue.trim(), increment: increment.trim(), cycle: cycle === "Y" };
      });
      selected.value = sequences.value[0]!.name;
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
        <DialogTitle>{{ t("postgresSequence.title") }} · {{ target.schema }}</DialogTitle>
        <DialogDescription>{{ t("contextMenu.openInSqlEditor") }}</DialogDescription>
      </DialogHeader>
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <p v-else-if="!draft">{{ t("common.loading") }}</p>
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

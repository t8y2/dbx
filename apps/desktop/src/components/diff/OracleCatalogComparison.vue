<script setup lang="ts">
import { ref, computed, watch, onScopeDispose } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { loadOracleCatalog, oracleCatalogDifferences, ORACLE_COMPARE_LIMIT, type CatalogDifference, type OracleCatalogKind } from "@/lib/schema/oracleCatalogComparison";
type Endpoint = { connectionId: string; database: string; schema: string };
const props = defineProps<{ source: Endpoint; target: Endpoint; disabled: boolean }>();
const { t } = useI18n();
const store = useConnectionStore();
const kind = ref<OracleCatalogKind>("synonyms");
const busy = ref(false);
const failed = ref(false);
const limited = ref(false);
const differences = ref<CatalogDifference[]>();
const shown = ref(50);
let generation = 0;
const ready = computed(() => [props.source, props.target].every((x) => x.connectionId && x.database && x.schema.trim()));
function reset() {
  generation++;
  busy.value = false;
  failed.value = false;
  limited.value = false;
  differences.value = undefined;
  shown.value = 50;
}
watch(() => JSON.stringify([props.source, props.target, kind.value]), reset, { flush: "sync" });
onScopeDispose(reset);
async function compare() {
  if (!ready.value || busy.value || props.disabled) return;
  reset();
  const token = generation,
    selected = kind.value;
  busy.value = true;
  async function load(side: Endpoint) {
    const { connectionId, database, schema } = side;
    await store.ensureConnected(connectionId);
    if (token !== generation) return;
    return loadOracleCatalog(schema, selected, async (sql) => {
      if (token !== generation) return;
      return api.executeQuery(connectionId, database, sql, schema, undefined, { maxRows: ORACLE_COMPARE_LIMIT + 1 });
    });
  }
  try {
    const [source, target] = await Promise.all([load(props.source), load(props.target)]);
    if (token !== generation) return;
    if (!source || !target) {
      failed.value = true;
      return;
    }
    limited.value = source.limited || target.limited;
    differences.value = oracleCatalogDifferences(source.entries, target.entries);
  } catch {
    if (token === generation) failed.value = true;
  } finally {
    if (token === generation) busy.value = false;
  }
}
</script>
<template>
  <section class="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs">
    <div class="flex flex-wrap items-center gap-2">
      <strong>{{ t("diff.oracleVisibleObjects") }}</strong>
      <select v-model="kind" class="h-8 rounded-md border bg-background px-2" :aria-label="t('diff.oracleVisibleObjects')" :disabled="busy || disabled">
        <option value="synonyms">{{ t("diff.oracleSynonyms") }}</option>
        <option value="grants">{{ t("diff.oracleGrants") }}</option>
      </select>
      <Button type="button" variant="outline" size="sm" class="ml-auto" :disabled="busy || !ready || disabled" @click="compare">{{ busy ? t("common.loading") : t("diff.oracleReadCompare") }}</Button>
    </div>
    <p :role="limited ? 'alert' : undefined" :class="limited ? 'font-medium text-amber-700 dark:text-amber-400' : 'text-muted-foreground'">{{ t("diff.oracleVisibleScope") }}</p>
    <p v-if="failed" role="alert" class="text-destructive">{{ t("diff.oracleIncomplete", { limit: ORACLE_COMPARE_LIMIT }) }}</p>
    <template v-else-if="differences">
      <p v-if="!limited || differences.length" role="status">{{ t("diff.oracleDifferenceCount", { count: differences.length }) }}</p>
      <div v-if="differences.length" class="max-h-56 overflow-auto rounded border">
        <table class="w-full text-left">
          <thead class="sticky top-0 bg-muted">
            <tr>
              <th class="p-2">{{ kind === "synonyms" ? t("diff.oracleSynonyms") : t("diff.oracleGrants") }}</th>
              <th class="p-2">{{ t("diff.source") }} · {{ source.schema }}</th>
              <th class="p-2">{{ t("diff.target") }} · {{ target.schema }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in differences.slice(0, shown)" :key="i" class="border-t align-top font-mono break-all">
              <td class="p-2">{{ row.label }}</td>
              <td class="p-2">{{ row.source ?? t("diff.oracleNotVisible") }}</td>
              <td class="p-2">{{ row.target ?? t("diff.oracleNotVisible") }}</td>
            </tr>
          </tbody>
        </table>
        <Button v-if="shown < differences.length" type="button" variant="ghost" size="sm" @click="shown += 50">{{ t("common.more") }}</Button>
      </div>
    </template>
  </section>
</template>

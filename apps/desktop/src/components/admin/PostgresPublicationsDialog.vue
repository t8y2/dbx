<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { executeQuery } from "@/lib/backend/api";
import { BackendErrorException, formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { quotePostgresIdentifier, quoteSqlString } from "@/lib/database/databaseUserAdmin";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryStore } from "@/stores/queryStore";
import type { ConnectionConfig } from "@/types/database";

const props = defineProps<{ connection: ConnectionConfig; database: string; schema: string; table: string }>();
const open = defineModel<boolean>("open", { required: true });
const { t } = useI18n();
const store = useConnectionStore();
const query = useQueryStore();
const qualified = computed(() => `${quotePostgresIdentifier(props.schema)}.${quotePostgresIdentifier(props.table)}`);
const name = ref("");
const pageSize = 40;
const page = ref(0);
const hasMore = ref(false);
const busy = ref(false);
const error = ref("");
const eligible = ref(false);
const readonly = computed(() => connectionIsEffectivelyReadOnly(props.connection));
const canName = computed(() => !!name.value.trim() && !name.value.includes("\0") && new TextEncoder().encode(name.value).length <= 63);
interface Publication {
  name: string;
  scope: string;
  changes: string;
  single: boolean;
}
const rows = ref<Publication[]>([]);
let generation = 0;

async function load(index: number) {
  const current = ++generation;
  busy.value = true;
  error.value = "";
  eligible.value = false;
  rows.value = [];
  hasMore.value = false;
  const { connection, database, schema, table } = props;
  const literal = (text: string) => `E${quoteSqlString(text.replaceAll("\\", "\\\\"))}`;
  try {
    await store.ensureConnected(connection.id);
    if (current !== generation) return;
    // 仅处理普通持久表。分区和继承关系可能间接发布子表，不能依靠直接成员判断。
    const sql = `WITH target AS (
  SELECT c.oid, n.oid AS schema_id
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${literal(schema)} AND c.relname = ${literal(table)}
    AND c.relkind = 'r' AND c.relpersistence = 'p'
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)
)
SELECT p.pubname::text AS publication,
       CASE WHEN p.puballtables THEN 'ALL TABLES'
            WHEN ns.oid IS NOT NULL THEN 'TABLES IN SCHEMA'
            WHEN r.oid IS NOT NULL THEN 'TABLE' ELSE '' END AS scope,
       pg_catalog.concat_ws(', ', CASE WHEN p.pubinsert THEN 'INSERT' END, CASE WHEN p.pubupdate THEN 'UPDATE' END,
         CASE WHEN p.pubdelete THEN 'DELETE' END, CASE WHEN p.pubtruncate THEN 'TRUNCATE' END) AS changes,
       CASE WHEN r.oid IS NOT NULL AND NOT p.puballtables
             AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_publication_namespace x WHERE x.pnpubid = p.oid)
             AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_publication_rel x WHERE x.prpubid = p.oid AND x.prrelid <> t.oid)
            THEN 1 ELSE 0 END AS single_table
FROM target t LEFT JOIN pg_catalog.pg_publication p ON true
LEFT JOIN pg_catalog.pg_publication_rel r ON r.prpubid = p.oid AND r.prrelid = t.oid
LEFT JOIN pg_catalog.pg_publication_namespace ns ON ns.pnpubid = p.oid AND ns.pnnspid = t.schema_id
ORDER BY p.pubname LIMIT ${pageSize + 1} OFFSET ${index * pageSize}`;
    const result = await executeQuery(connection.id, database, sql, undefined, undefined, { maxRows: pageSize + 1 });
    if (current !== generation) return;
    if (result.execution_error) throw new BackendErrorException(result.error ?? String(result.rows[0]?.[0] ?? ""));
    page.value = index;
    eligible.value = result.rows.length > 0;
    hasMore.value = result.rows.length > pageSize;
    rows.value = result.rows.slice(0, pageSize).flatMap(([publication, scope, changes, single]) => (typeof publication === "string" ? [{ name: publication, scope: String(scope), changes: String(changes), single: single === 1 }] : []));
  } catch (reason) {
    if (current === generation) error.value = formatError(reason);
  } finally {
    if (current === generation) busy.value = false;
  }
}

watch(
  () => [open.value, props.connection.id, connectionConfigFingerprint(props.connection), props.database, props.schema, props.table],
  () => {
    generation++;
    name.value = "";
    page.value = 0;
    if (open.value) void load(0);
  },
  { immediate: true },
);
onBeforeUnmount(() => generation++);

function draft(action: "create" | "add" | "rename" | "drop", row?: Publication) {
  if (!open.value || busy.value || readonly.value || !eligible.value || (row && !rows.value.includes(row))) return;
  const publication = quotePostgresIdentifier(row?.name ?? name.value);
  let sql: string;
  if (action === "create" && canName.value) sql = `CREATE PUBLICATION ${publication} FOR TABLE ONLY ${qualified.value};`;
  else if (action === "add" && row?.scope === "") sql = `ALTER PUBLICATION ${publication} ADD TABLE ONLY ${qualified.value};`;
  else if (action === "rename" && row?.single && canName.value && name.value !== row.name) sql = `ALTER PUBLICATION ${publication} RENAME TO ${quotePostgresIdentifier(name.value)};`;
  else if (action === "drop" && row?.single) sql = `DROP PUBLICATION ${publication};`;
  else return;
  query.createTab(props.connection.id, props.database, t("grid.postgresPublications"), "query", props.schema, sql, undefined, { forceNew: true });
  open.value = false;
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>{{ t("grid.postgresPublications") }}</DialogTitle>
        <DialogDescription class="break-all font-mono">{{ connection.name }} / {{ database }} / {{ qualified }}</DialogDescription>
      </DialogHeader>
      <p class="text-xs text-muted-foreground">{{ t("grid.postgresPublicationHint") }}</p>
      <div v-if="!readonly && eligible" class="flex items-center gap-2">
        <Input v-model="name" data-publication-name :aria-invalid="!!name && !canName" :aria-label="t('grid.postgresPublicationName')" :placeholder="t('grid.postgresPublicationName')" />
        <Button size="sm" data-publication-create :disabled="!canName" @click="draft('create')">CREATE PUBLICATION</Button>
      </div>
      <p v-if="error" class="break-words text-xs text-destructive" role="alert">{{ error }}</p>
      <p v-else-if="busy" role="status">{{ t("common.loading") }}</p>
      <p v-else-if="!eligible && page === 0" class="text-sm text-muted-foreground" role="status">{{ t("grid.postgresPublicationUnavailable") }}</p>
      <p v-else-if="!rows.length" class="text-sm text-muted-foreground">{{ t("common.noResults") }}</p>
      <div v-else class="max-h-72 overflow-auto divide-y rounded-md border">
        <div v-for="row in rows" :key="row.name" data-publication class="flex flex-wrap items-center gap-2 p-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="break-all font-mono font-semibold">{{ row.name }}</div>
            <div class="text-muted-foreground">{{ row.changes }}</div>
          </div>
          <span v-if="row.scope" class="rounded bg-muted px-2 py-1 font-mono">{{ row.scope }}</span>
          <Button v-else-if="!readonly" size="sm" variant="outline" data-publication-add @click="draft('add', row)">ADD TABLE ONLY</Button>
          <template v-if="!readonly && row.single">
            <Button variant="outline" size="sm" :disabled="!canName || name === row.name" data-publication-rename @click="draft('rename', row)">RENAME TO</Button>
            <Button variant="outline" size="sm" class="text-destructive" data-publication-drop @click="draft('drop', row)">DROP PUBLICATION</Button>
          </template>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" size="sm" :disabled="busy" @click="load(0)">{{ t("common.refresh") }}</Button>
        <Button v-if="page" variant="outline" size="sm" :disabled="busy" @click="load(page - 1)">{{ t("nativeJobs.previousPage") }}</Button>
        <Button v-if="hasMore" variant="outline" size="sm" :disabled="busy" @click="load(page + 1)">{{ t("nativeJobs.nextPage") }}</Button>
        <Button size="sm" @click="open = false">{{ t("common.close") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

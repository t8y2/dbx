<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Plus, Table2, Eye, X } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { listForeignKeys, listSchemas, listTables } from "@/lib/backend/api";
import { formatError } from "@/lib/backend/errorUtils";
import { loadTableColumns } from "@/lib/metadata/tableMetadataCache";
import { buildVisualSelect, filterOperators, selectFields, suggestedJoin, type BuilderDialect, type SelectDraft, type SelectTable } from "@/lib/query/visualSelect";
import { isViewTableType } from "@/lib/table/tableEditing";
import { useSettingsStore } from "@/stores/settingsStore";
import type { TableInfo } from "@/types/database";

const props = defineProps<{ connectionId: string; database: string; schema?: string; catalog?: string; dialect: BuilderDialect }>();
const emit = defineEmits<{ close: []; openQuery: [sql: string] }>();
const { t } = useI18n();
const settings = useSettingsStore();
const schemaAware = props.dialect === "postgres" || props.dialect === "sqlserver";
const schemas = ref<string[]>([]);
const selectedSchema = ref("");
const search = ref("");
const objects = ref<TableInfo[]>([]);
const loading = ref(false);
const adding = ref(false);
const more = ref(false);
const error = ref("");
const draft = reactive<SelectDraft>({ tables: [], filters: [], order: [], limit: "100" });
const fields = computed(() => selectFields(draft.tables));
const preview = computed(() => buildVisualSelect(draft, props.dialect, settings.editorSettings.generateSqlQuoteIdentifiers, settings.editorSettings.generateSqlIncludeDatabaseName));
const pageSize = 100;
let generation = 0;
let nextId = 1;
let dragged: TableInfo | undefined;

async function loadPage(append = false) {
  const request = ++generation;
  loading.value = true;
  error.value = "";
  try {
    const rows = await listTables(props.connectionId, props.database, selectedSchema.value, search.value.trim() || undefined, pageSize, append ? objects.value.length : 0, ["TABLE", "VIEW"], props.catalog, undefined, true);
    if (request !== generation) return;
    objects.value = append ? objects.value.concat(rows) : rows;
    more.value = rows.length === pageSize;
  } catch (e) {
    if (request === generation) error.value = formatError(e);
  } finally {
    if (request === generation) loading.value = false;
  }
}

async function initialize() {
  if (!schemaAware) return loadPage();
  const request = ++generation;
  loading.value = true;
  error.value = "";
  try {
    const names = await listSchemas(props.connectionId, props.database, true);
    if (request !== generation) return;
    schemas.value = names;
    const preferred = props.schema || (props.dialect === "postgres" ? "public" : "dbo");
    selectedSchema.value = names.includes(preferred) ? preferred : (names[0] ?? "");
  } catch (e) {
    if (request === generation) error.value = formatError(e);
  } finally {
    if (request === generation) loading.value = false;
  }
}

onMounted(initialize);
watch([selectedSchema, search], ([name, term], [, previous], invalidate) => {
  generation++;
  dragged = undefined;
  objects.value = [];
  more.value = false;
  if (schemaAware && !name) return;
  loading.value = true;
  const timer = setTimeout(() => void loadPage(), term !== previous ? 220 : 0);
  invalidate(() => clearTimeout(timer));
});
onUnmounted(() => generation++);

async function addTable(object?: TableInfo) {
  if (!object || adding.value || !objects.value.includes(object)) return;
  const request = generation;
  const owner = selectedSchema.value;
  adding.value = true;
  error.value = "";
  try {
    const { columns } = await loadTableColumns({ connectionId: props.connectionId, database: props.database, schema: owner, currentSchema: props.schema, catalog: props.catalog, tableName: object.name, tableType: object.table_type, databaseType: props.dialect, exactIdentity: true });
    if (request !== generation) return;
    if (!columns.length) {
      error.value = t("grid.noColumnsFound");
      return;
    }
    const table: SelectTable = { id: nextId++, name: object.name, schema: props.dialect === "mysql" ? props.database : owner, columns: columns.map(({ name, data_type }) => ({ name, data_type })), foreignKeys: [], join: "INNER", on: [] };
    if (!isViewTableType(object.table_type)) {
      try {
        table.foreignKeys = await listForeignKeys(props.connectionId, props.database, owner, object.name, props.catalog, true);
      } catch (e) {
        // 没有读取外键的权限时保留手动选列入口，不能把失败当成已确认的关联。
        if (request === generation) error.value = formatError(e);
      }
    }
    if (request !== generation) return;
    if (draft.tables.length) {
      table.on = suggestedJoin(draft.tables, table);
      if (!table.on.length) table.on.push({ left: "", right: "" });
    }
    draft.tables.push(table);
  } catch (e) {
    if (request === generation) error.value = formatError(e);
  } finally {
    adding.value = false;
  }
}

function dropTable() {
  void addTable(dragged);
  dragged = undefined;
}

function handOff() {
  if (!adding.value && preview.value.sql) emit("openQuery", preview.value.sql);
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[min(90vh,50rem)] flex-col gap-3 sm:max-w-[min(94vw,72rem)]">
      <DialogHeader>
        <DialogTitle>{{ t("visualSelect.title") }} · {{ database }}</DialogTitle>
        <DialogDescription>{{ t("visualSelect.hint") }}</DialogDescription>
      </DialogHeader>
      <div class="builder grid min-h-0 flex-1 grid-rows-[9rem_minmax(0,1fr)] gap-3 text-xs sm:grid-cols-[13rem_minmax(0,1fr)] sm:grid-rows-1">
        <aside class="flex min-h-0 flex-col gap-2 rounded-md border bg-muted/20 p-2">
          <select v-if="schemas.length" v-model="selectedSchema" :aria-label="t('common.schema')">
            <option v-for="name in schemas" :key="name" :value="name">{{ name }}</option>
          </select>
          <input type="search" :disabled="schemaAware && !selectedSchema" v-model="search" :placeholder="t('grid.search')" :aria-label="t('grid.search')" />
          <div class="min-h-0 overflow-auto">
            <button
              v-for="object in objects"
              :key="object.name"
              type="button"
              class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent"
              draggable="true"
              :disabled="adding"
              :title="object.name"
              @dragstart="dragged = object"
              @dragend="dragged = undefined"
              @click="addTable(object)"
            >
              <component :is="isViewTableType(object.table_type) ? Eye : Table2" class="size-3.5 shrink-0 text-muted-foreground" />
              <span class="truncate">{{ object.name }}</span>
            </button>
            <span v-if="loading || adding">{{ t("common.loading") }}</span>
            <Button v-else-if="more" variant="outline" size="sm" @click="loadPage(true)">{{ t("tree.loadMore") }}</Button>
            <span v-else-if="!objects.length">{{ t("common.noResults") }}</span>
          </div>
        </aside>
        <section class="min-w-0 space-y-3 overflow-auto pr-1" @dragover.prevent @drop.prevent="dropTable">
          <div v-if="error" role="alert" class="flex items-center gap-2 text-destructive">
            {{ error }}
            <Button v-if="!objects.length" size="sm" variant="outline" @click="selectedSchema ? loadPage() : initialize()">{{ t("common.retry") }}</Button>
          </div>
          <div v-if="!draft.tables.length" class="grid min-h-32 place-items-center rounded-md border border-dashed text-muted-foreground">{{ t("visualSelect.hint") }}</div>
          <div class="grid gap-2 lg:grid-cols-2">
            <article v-for="(table, index) in draft.tables" :key="table.id" class="min-w-0 rounded-md border p-2">
              <header class="mb-2 flex items-center gap-2 font-medium">
                <span class="rounded bg-primary/10 px-1.5 py-1 text-primary">t{{ table.id }}</span>
                <span class="truncate" :title="table.name">{{ [table.schema, table.name].filter(Boolean).join(".") }}</span>
                <Button class="ml-auto size-6" variant="ghost" size="icon" :aria-label="t('common.remove')" @click="draft.tables.splice(index, 1)"><X /></Button>
              </header>
              <div class="max-h-40 overflow-auto">
                <div v-for="col in table.columns" :key="col.name" class="flex min-h-7 items-center gap-2">
                  <label class="flex min-w-0 flex-1 items-center gap-2">
                    <input type="checkbox" v-model="col.selected" />
                    <span class="truncate" :title="col.name">{{ col.name }}</span>
                  </label>
                  <input v-if="col.selected" v-model="col.alias" class="w-2/5" placeholder="AS" :aria-label="'AS ' + col.name" />
                  <span v-else class="truncate text-muted-foreground">{{ col.data_type }}</span>
                </div>
              </div>
              <template v-if="index">
                <div class="mt-2 flex items-center gap-2 border-t pt-2">
                  <select aria-label="JOIN" v-model="table.join">
                    <option>INNER</option>
                    <option>LEFT</option>
                  </select>
                  <span>JOIN</span>
                  <Button variant="outline" size="sm" class="ml-auto h-6" @click="table.on.push({ left: '', right: '' })"><Plus /> ON</Button>
                </div>
                <div v-for="(pair, p) in table.on" :key="p" class="mt-1 flex items-center gap-1">
                  <select aria-label="ON" class="flex-1" v-model="pair.left">
                    <option v-for="f in fields.filter((f) => f.table.id < table.id)" :key="f.key" :value="f.key">t{{ f.table.id }}.{{ f.column.name }}</option>
                  </select>
                  =
                  <select :aria-label="'ON t' + table.id" class="flex-1" v-model="pair.right">
                    <option v-for="(col, i) in table.columns" :key="i" :value="table.id + ':' + i">{{ col.name }}</option>
                  </select>
                  <Button class="size-6" variant="ghost" size="icon" :aria-label="t('common.remove')" @click="table.on.splice(p, 1)"><X /></Button>
                </div>
              </template>
            </article>
          </div>
          <div v-if="fields.length" class="space-y-2 rounded-md border p-2">
            <div class="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" @click="draft.filters.push({ field: '', op: '=', value: '', combine: 'AND' })"><Plus /> WHERE</Button>
              <Button size="sm" variant="outline" @click="draft.order.push({ field: '', direction: 'ASC' })"><Plus /> ORDER BY</Button>
              <label class="ml-auto flex items-center gap-2">{{ dialect === "sqlserver" ? "TOP" : "LIMIT" }}<input class="w-20" inputmode="numeric" v-model="draft.limit" /></label>
            </div>
            <div class="flex flex-wrap items-center gap-2" v-for="(filter, i) in draft.filters" :key="i">
              <select aria-label="AND / OR" v-if="i" v-model="filter.combine">
                <option>AND</option>
                <option>OR</option>
              </select>
              <span v-else>WHERE</span>
              <select aria-label="WHERE" class="flex-1" v-model="filter.field">
                <option v-for="f in fields" :key="f.key" :value="f.key">t{{ f.table.id }}.{{ f.column.name }}</option>
              </select>
              <select :aria-label="t('grid.filter')" v-model="filter.op">
                <option v-for="op in filterOperators" :key="op">{{ op }}</option>
              </select>
              <input v-if="!filter.op.startsWith('IS ')" class="w-1/3" :aria-label="t('grid.value')" v-model="filter.value" />
              <Button class="size-6" variant="ghost" size="icon" :aria-label="t('common.remove')" @click="draft.filters.splice(i, 1)"><X /></Button>
            </div>
            <div class="flex items-center gap-2" v-for="(item, i) in draft.order" :key="i">
              ORDER BY
              <select aria-label="ORDER BY" class="flex-1" v-model="item.field">
                <option v-for="f in fields" :key="f.key" :value="f.key">t{{ f.table.id }}.{{ f.column.name }}</option>
              </select>
              <select :aria-label="t('grid.sort')" v-model="item.direction">
                <option>ASC</option>
                <option>DESC</option>
              </select>
              <Button class="size-6" variant="ghost" size="icon" :aria-label="t('common.remove')" @click="draft.order.splice(i, 1)"><X /></Button>
            </div>
          </div>
        </section>
      </div>
      <div class="text-sm font-medium">{{ t("structureEditor.sqlPreview") }}</div>
      <pre v-if="preview.sql" class="max-h-[24vh] min-h-20 select-text overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs">{{ preview.sql }}</pre>
      <div v-else role="status" class="rounded-md bg-muted p-3 text-sm text-muted-foreground">{{ t("visualSelect." + preview.error) }}</div>
      <DialogFooter>
        <Button variant="outline" @click="emit('close')">{{ t("common.cancel") }}</Button>
        <Button :disabled="!preview.sql || adding" @click="handOff">{{ t("grid.openSqlInNewQuery") }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.builder :is(input:not([type="checkbox"]), select) {
  min-width: 0;
  height: 1.75rem;
  border: 1px solid var(--input);
  border-radius: 0.3rem;
  padding-inline: 0.4rem;
  background: var(--background);
}
</style>

<script setup lang="ts">
import { computed, nextTick, ref, watch, onBeforeUnmount, shallowRef } from "vue";
import { useI18n } from "vue-i18n";
import { ArrowLeft, Copy, Layers, Pencil, Plus, RefreshCw, Search } from "@lucide/vue";
import * as api from "@/lib/backend/api";
import { describe, formatValues, hashed, keyLabel, matchesPreview, newEdit, sameTarget, toDraft, type Edit, type Draft, type Target, type Snapshot, type Preview } from "@/lib/table/mysqlPartition";
import type { BuildTableStructureChangeSqlOptions, MysqlTableCharsetChange } from "@/lib/table/tableStructureEditorSql";
import MysqlPartitionForm from "./MysqlPartitionForm.vue";
const { t } = useI18n();
const props = defineProps<{ target: Target; connectionName: string; options?: BuildTableStructureChangeSqlOptions; charset?: MysqlTableCharsetChange; busy: boolean; mixed: boolean; save: (draft: Draft, preview: Preview, typed: string) => Promise<boolean> }>();
const emit = defineEmits<{ copySql: [sql: string] }>();
const edit = defineModel<Edit>();
const snapshot = shallowRef<Snapshot>();
const plan = shallowRef<{ preview: Preview; draft: Draft }>();
const typed = ref("");
const search = ref("");
const selected = ref<string[]>([]);
const error = ref("");
const pending = ref(false);
const editor = ref<HTMLElement>();
const review = ref<HTMLElement>();
const overview = ref<HTMLElement>();
let epoch = 0;
let disposed = false;
let opener: HTMLElement | null = null;
const columns = computed(() => props.options?.columns.filter((c) => !c.markedForDrop).map((c) => c.name) || snapshot.value?.dependencies.columns.map((c) => c.name) || []);
const layout = computed(() => snapshot.value?.layout);
const definition = computed(() => snapshot.value?.definition);
const strategyLabel = computed(() => (definition.value ? keyLabel(definition.value.strategy) : `${layout.value?.method} (${layout.value?.expression ?? ""})`));
const isHash = computed(() => !!definition.value && hashed(definition.value.strategy.method));
const stale = computed(() => !!edit.value && (!sameTarget(edit.value.target, props.target) || edit.value.revision !== snapshot.value?.revision));
const blocked = computed(() => !snapshot.value || snapshot.value.readOnly || snapshot.value.state === "unsupported" || props.busy || props.mixed || pending.value || stale.value || edit.value?.locked);
// Keep the opener mounted while the separate review view is requesting a ticket.
const showActions = computed(() => !!snapshot.value && !snapshot.value.readOnly && snapshot.value.state !== "unsupported" && !props.mixed && !props.busy);
const destructive = computed(() => edit.value?.kind === "drop" || edit.value?.kind === "truncate");
const entries = computed(() => {
  const term = search.value.trim().toLowerCase();
  return (
    layout.value?.entries
      .map((entry, i) => {
        const item = definition.value?.items[i];
        return { ...entry, bound: item ? formatValues(item) : entry.description, comment: item?.comment || entry.comment };
      })
      .filter((e) => !term || [e.name, e.bound, e.comment, ...e.children.map((c) => c.name)].some((v) => v?.toLowerCase().includes(term))) ?? []
  );
});
function invalidate() {
  epoch++;
  plan.value = undefined;
  typed.value = "";
  pending.value = false;
  error.value = "";
}
async function read(afterSave = false) {
  invalidate();
  snapshot.value = undefined;
  selected.value = [];
  search.value = "";
  if (!props.target.table || !props.target.database) return;
  const version = epoch;
  pending.value = true;
  try {
    const data = await api.getMysqlPartitionDesign({ ...props.target });
    if (
      (data.state === "partitioned" && (!data.definition || !data.layout?.entries.length)) ||
      (data.state !== "unsupported" && (data.state === "new") !== props.target.creating) ||
      data.contract !== 1 ||
      !data.revision ||
      !sameTarget(data.target, props.target) ||
      !["new", "ordinary", "partitioned", "unsupported"].includes(data.state)
    )
      throw Error(t("mysqlPartition.stale"));
    if (version === epoch) snapshot.value = data;
  } catch (e) {
    if (version === epoch) error.value = afterSave ? `${t("mysqlPartition.refreshFailed")} ${String(e)}` : String(e);
  } finally {
    if (version === epoch) pending.value = false;
  }
}
watch(
  () => JSON.stringify(props.target),
  () => read(),
  { immediate: true },
);
watch(
  () => [edit.value, props.options, props.charset, props.mixed],
  () => {
    if (snapshot.value) invalidate();
  },
  { deep: true, flush: "sync" },
);
onBeforeUnmount(() => {
  disposed = true;
  invalidate();
});
async function begin(kind: Edit["kind"], name = "", sources = selected.value) {
  if (blocked.value || !snapshot.value || edit.value) return;
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  edit.value = newEdit(snapshot.value, kind, sources, name);
  await nextTick();
  editor.value?.querySelector<HTMLElement>("select,input,button")?.focus({ preventScroll: true });
}
async function cancel() {
  invalidate();
  edit.value = undefined;
  await nextTick();
  if (opener && overview.value?.contains(opener)) opener.focus({ preventScroll: true });
  else overview.value?.focus({ preventScroll: true });
  opener = null;
}
async function preview() {
  if (!edit.value || blocked.value) return;
  invalidate();
  const version = epoch;
  pending.value = true;
  try {
    const draft = toDraft(edit.value, props.options, props.charset);
    const result = await api.previewMysqlPartitionChange(draft);
    if (version !== epoch) return;
    if (!matchesPreview(result, draft)) throw Error(t("mysqlPartition.stale"));
    plan.value = { preview: result, draft };
    await nextTick();
    // Do not focus the execute button: a repeated Enter must never run DDL.
    review.value?.focus({ preventScroll: true });
  } catch (e) {
    if (version === epoch) error.value = String(e);
  } finally {
    if (version === epoch) pending.value = false;
  }
}
async function apply() {
  const current = plan.value;
  if (!current || blocked.value || !edit.value || (destructive.value && typed.value !== edit.value.name)) return;
  plan.value = undefined;
  pending.value = true;
  const version = epoch;
  try {
    if ((await props.save(current.draft, current.preview, typed.value)) && !disposed && sameTarget(current.draft.target, props.target)) await read(true);
  } catch (e) {
    if (version === epoch) error.value = String(e);
  } finally {
    if (version === epoch) pending.value = false;
  }
}
</script>
<template>
  <div class="mysql-partition" data-mysql-partitions :aria-busy="pending || busy">
    <header class="bar rounded-md bg-muted/50 px-3 py-2" data-partition-summary>
      <Layers class="size-4 shrink-0 text-primary" aria-hidden="true" />
      <span class="font-medium">{{ t("structureEditor.partitionKind") }}</span>
      <template v-if="layout">
        <code class="max-w-full truncate rounded border bg-background px-2 py-1 font-semibold text-primary" :title="strategyLabel">{{ strategyLabel }}</code>
        <code v-if="definition?.subpartition" class="max-w-full truncate" :title="keyLabel(definition.subpartition)">{{ t("structureEditor.partitionSubPartitionBadge") }} · {{ keyLabel(definition.subpartition) }}</code>
        <span class="text-muted-foreground"
          >{{ t("structureEditor.partitionCount") }} <b class="tabular-nums text-foreground">{{ layout.entries.length }}</b></span
        >
      </template>
      <span v-else-if="snapshot?.state === 'ordinary'">{{ t("structureEditor.partitionsEmpty") }}</span>
      <span v-if="pending || (edit?.locked && busy)" role="status">{{ t("common.loading") }}</span>
      <button v-if="!edit || stale || edit.locked" type="button" class="ml-auto" :disabled="busy || pending" :title="t('structureEditor.refresh')" @click="read()"><RefreshCw class="size-3.5" />{{ t("structureEditor.refresh") }}</button>
    </header>
    <div class="messages" aria-live="polite">
      <p v-if="!target.table">{{ t("mysqlPartition.nameFirst") }}</p>
      <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
      <p v-if="edit?.locked && !busy" role="alert" class="text-destructive">{{ t("mysqlPartition.unknown") }}</p>
      <p v-else-if="stale && snapshot && !edit?.locked" role="alert">{{ t("mysqlPartition.stale") }}</p>
      <p v-if="mixed" role="alert">{{ t("mysqlPartition.mixed") }}</p>
      <p v-if="snapshot && (snapshot.blockedReason || snapshot.readOnly)" role="alert">{{ snapshot.blockedReason || t("mysqlPartition.readOnly") }}</p>
    </div>
    <div v-show="!edit" ref="overview" tabindex="-1" class="workspace" data-partition-overview>
      <div v-if="showActions" class="bar" data-partition-actions>
        <button v-if="!definition" type="button" class="primary" @click="begin(target.creating ? 'create' : 'enable')"><Plus class="size-4" />{{ t("structureEditor.partitionEnable") }}</button>
        <template v-else>
          <button type="button" class="primary" @click="begin('repartition')"><Pencil class="size-3.5" />{{ t("mysqlPartition.repartition") }}</button>
          <button v-if="isHash" type="button" @click="begin('resize')">{{ t("mysqlPartition.resize") }}</button>
          <template v-else>
            <button type="button" @click="begin('add')"><Plus class="size-3.5" />{{ t("structureEditor.partitionAdd") }}</button>
            <button type="button" :disabled="!selected.length" @click="begin('reorganize')">{{ t("mysqlPartition.reorganize") }} ({{ selected.length }})</button>
          </template>
          <button type="button" class="ml-auto" @click="begin('remove')">{{ t("mysqlPartition.remove") }}</button>
        </template>
      </div>
      <template v-if="layout">
        <div class="bar justify-between text-muted-foreground">
          <label class="relative min-w-0"><Search class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2" /><input v-model="search" type="search" :aria-label="t('dorisLayout.searchPlaceholder')" :placeholder="t('dorisLayout.searchPlaceholder')" /></label>
          <span>{{ t("mysqlPartition.estimate") }}</span>
        </div>
        <div class="viewport rounded-md border" data-partition-list tabindex="0" :aria-label="t('structureEditor.partitions')">
          <p v-if="!entries.length" class="p-4 text-center text-muted-foreground">{{ t("common.noMatches") }}</p>
          <section v-for="entry in entries" :key="entry.name" class="border-b px-3 py-1.5 last:border-b-0 hover:bg-muted/40" :class="{ 'bg-primary/5': selected.includes(entry.name) }">
            <div class="bar">
              <label class="inline-flex min-w-24 items-center gap-2 font-semibold"><input v-if="showActions && definition && !isHash" v-model="selected" type="checkbox" :value="entry.name" />{{ entry.name }}</label>
              <code v-if="entry.bound">{{ entry.bound }}</code
              ><span class="text-muted-foreground">{{ entry.comment }}</span>
              <span class="ml-auto tabular-nums">≈ {{ entry.estimatedRows ?? "—" }}</span>
              <template v-if="showActions && definition">
                <button v-if="!isHash" type="button" class="row-action" :aria-label="`${t('common.edit')} ${entry.name}`" @click="begin('reorganize', '', [entry.name])">{{ t("common.edit") }}</button>
                <button v-if="!isHash && layout.entries.length > 1" type="button" class="row-action" :aria-label="`${t('structureEditor.partitionDrop')} ${entry.name}`" @click="begin('drop', entry.name)">{{ t("structureEditor.partitionDrop") }}</button>
                <button type="button" class="row-action" :aria-label="`${t('structureEditor.partitionTruncate')} ${entry.name}`" @click="begin('truncate', entry.name)">{{ t("structureEditor.partitionTruncate") }}</button>
              </template>
            </div>
            <details v-if="entry.children.length" class="pl-5">
              <summary class="cursor-pointer text-muted-foreground">{{ t("structureEditor.partitionChildCount", { count: entry.children.length }) }}</summary>
              <div v-for="child in entry.children" :key="child.name" class="bar py-1">
                <code>{{ child.name }}</code
                >{{ child.comment }}<span class="ml-auto tabular-nums">≈ {{ child.estimatedRows ?? "—" }}</span
                ><button v-if="showActions" type="button" class="row-action" :aria-label="`${t('structureEditor.partitionTruncate')} ${child.name}`" @click="begin('truncate', child.name)">{{ t("structureEditor.partitionTruncate") }}</button>
              </div>
            </details>
          </section>
        </div>
      </template>
    </div>
    <div v-if="edit" class="workspace" data-partition-editor>
      <div class="bar border-b pb-2">
        <button v-if="plan" type="button" :disabled="busy" @click="invalidate"><ArrowLeft class="size-4" />{{ t("common.back") }}</button>
        <strong>{{ t(`mysqlPartition.${edit.kind}`) }}</strong>
        <span class="min-w-0 flex-1 truncate font-mono" :title="edit.sources.join(', ')">{{ edit.name || edit.sources.join(" · ") }}</span>
        <button type="button" :disabled="busy" @click="cancel">{{ t("common.cancel") }}</button>
      </div>
      <template v-if="!edit.locked && !stale">
        <div v-show="!plan" ref="editor" class="viewport">
          <fieldset :disabled="blocked" class="grid min-w-0 gap-2"><MysqlPartitionForm v-model="edit" :columns="columns" /></fieldset>
          <p v-if="destructive" class="text-destructive">{{ t(edit.kind === "drop" ? "mysqlPartition.drop" : "structureEditor.partitionTruncateWarning") }} · {{ edit.name }}</p>
          <p v-if="edit.kind === 'remove'">{{ t("mysqlPartition.rebuild") }}</p>
        </div>
        <div v-if="plan" ref="review" tabindex="-1" class="viewport space-y-2" data-partition-review>
          <div class="bar">
            <b>{{ t("structureEditor.partitionSqlPreview") }}</b
            ><button type="button" class="ml-auto" @click="emit('copySql', plan.preview.sql)"><Copy class="size-3.5" />{{ t("structureEditor.copySql") }}</button>
          </div>
          <div class="rounded-md border border-amber-500/30 bg-amber-500/10 p-2">
            <p>{{ t("mysqlPartition.implicit") }}</p>
            <p v-if="plan.preview.impact === 'rebuild' || plan.preview.impact === 'redistribute'">{{ t("mysqlPartition.rebuild") }}</p>
          </div>
          <pre>{{ plan.preview.sql }}</pre>
          <fieldset v-if="destructive" :disabled="blocked" class="min-w-0 space-y-2 text-destructive">
            <p>{{ t(edit.kind === "drop" ? "mysqlPartition.drop" : "structureEditor.partitionTruncateWarning") }}</p>
            <label>{{ t("mysqlPartition.typeName", { name: edit.name }) }} <input v-model="typed" autocomplete="off" /></label>
          </fieldset>
          <div class="comparison">
            <pre>{{ "− " + (plan.preview.before ? describe(plan.preview.before) : "—") }}</pre>
            <pre>{{ "+ " + (plan.preview.after ? describe(plan.preview.after) : "—") }}</pre>
          </div>
        </div>
        <footer class="bar border-t pt-2">
          <span class="min-w-0 flex-1 truncate text-muted-foreground" :title="`${connectionName} · ${target.database} / ${target.table}`">{{ connectionName }} · {{ target.database }} / {{ target.table }}</span>
          <button v-if="!plan" type="button" class="primary" :disabled="blocked" @click="preview">{{ t("structureEditor.sqlPreview") }}</button>
          <button v-else type="button" class="primary" :class="{ danger: destructive }" :disabled="blocked || (destructive && typed !== edit.name)" @click="apply">{{ t("mysqlPartition.confirm") }}</button>
        </footer>
      </template>
    </div>
  </div>
</template>
<style scoped>
.mysql-partition,
.workspace {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.mysql-partition {
  height: 100%;
  font-size: var(--structure-font-size, 13px);
}
.workspace,
.viewport {
  min-height: 0;
  flex: 1;
}
.viewport {
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 2px;
}
.messages {
  max-height: 25%;
  overflow: auto;
  flex: none;
}
.messages:empty {
  display: none;
}
.bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  flex: none;
}
.mysql-partition :deep(button),
.mysql-partition :deep(select),
.mysql-partition :deep(input:not([type="checkbox"])) {
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 4px 8px;
  max-width: 100%;
  min-height: 28px;
  min-width: 0;
}
.mysql-partition input[type="search"] {
  padding-left: 28px;
}
.mysql-partition :deep(button) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
}
.mysql-partition :deep(button:disabled) {
  opacity: 0.5;
  cursor: not-allowed;
}
.mysql-partition :deep(button:not(:disabled):hover) {
  background: var(--accent);
  color: var(--accent-foreground);
}
.mysql-partition button.primary {
  background: var(--primary);
  border-color: transparent;
  color: var(--primary-foreground);
  font-weight: 500;
}
.mysql-partition button.primary.danger {
  background: var(--destructive);
  color: var(--destructive-foreground, white);
}
.mysql-partition button.primary:not(:disabled):hover {
  filter: brightness(0.92);
}
.mysql-partition button.row-action {
  border-color: transparent;
  color: var(--muted-foreground);
}
.mysql-partition button.row-action:hover {
  color: var(--destructive);
}
.mysql-partition :deep(option) {
  background: var(--background);
  color: var(--foreground);
}
.mysql-partition :deep(:focus-visible) {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
.comparison {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr));
  gap: 8px;
}
.mysql-partition pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--muted);
  border-radius: 6px;
  padding: 10px;
  max-height: 230px;
  overflow: auto;
  font-size: 12px;
  user-select: text;
}
</style>

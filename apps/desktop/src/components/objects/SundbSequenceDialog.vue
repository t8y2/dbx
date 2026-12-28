<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Copy, RefreshCw, Undo2, ExternalLink, ListOrdered } from "@lucide/vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import * as api from "@/lib/backend/api";
import { BackendErrorException } from "@/lib/backend/errorUtils";
import { copyToClipboard } from "@/lib/common/clipboard";
import { uuid } from "@/lib/common/utils";
import { connectionIsEffectivelyReadOnly } from "@/lib/database/readOnlyWriteAccess";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { hasRestartEdit, loadSundbSequence, sameSundbDefinition, SequenceError, sequenceDraft, sundbChanges, type SundbSequence, type SundbSequenceDraft } from "@/lib/database/sundbSequence";
import { useConnectionStore } from "@/stores/connectionStore";
import { useProductionSafetyStore } from "@/stores/productionSafetyStore";
import { useQueryStore } from "@/stores/queryStore";
import { useToast } from "@/composables/useToast";

const props = defineProps<{ open: boolean; connectionId: string; database: string; schema: string; name: string; initialDdl?: boolean }>();
const emit = defineEmits<{ "update:open": [boolean]; saved: [] }>();
const { t } = useI18n();
const { toast } = useToast();
const store = useConnectionStore();
const safety = useProductionSafetyStore();
const tabs = useQueryStore();
const config = computed(() => store.getConfig(props.connectionId));
const scopeId = "sundb-sequence-" + uuid();
const base = shallowRef<SundbSequence>();
const draft = ref<SundbSequenceDraft>();
const loading = ref(false),
  saving = ref(false),
  needsReload = ref(false),
  preview = ref(false),
  confirming = ref(false);
const uncertain = ref(false);
const error = ref(""),
  updated = ref(""),
  ddl = ref(""),
  ddlError = ref(""),
  showDdl = ref(false),
  ddlLoading = ref(false);
const fields = ["minValue", "maxValue", "increment", "cacheSize"] as const;
const busy = computed(() => loading.value || saving.value);
const readOnly = computed(() => config.value?.db_type !== "sundb" || connectionIsEffectivelyReadOnly(config.value));
const dirty = computed(() => !!base.value && !!draft.value && JSON.stringify(sequenceDraft(base.value)) !== JSON.stringify(draft.value));
const blocked = computed(() => readOnly.value || needsReload.value || busy.value || confirming.value);
const key = computed(() => JSON.stringify([props.open, props.connectionId, props.database, props.schema, props.name, config.value?.db_type, config.value?.host, config.value?.port, config.value?.database, config.value?.username, config.value?.read_only, config.value?.is_production]));
let generation = 0;
function message(e: unknown) {
  if (e instanceof SequenceError) {
    if (e.code === "invalidIncrement" || e.code === "invalidCacheSize") return t("sundbSequence." + e.code);
    return t("postgresSequence.errors." + e.code);
  }
  return e instanceof Error ? e.message : String(e);
}
const changes = computed(() => {
  try {
    if (base.value && draft.value) return { ...sundbChanges(props, base.value, draft.value), error: "" };
  } catch (e) {
    return { sql: "", restart: false, statements: [], error: message(e) };
  }
  return { sql: "", restart: false, statements: [], error: "" };
});
function current(id: number) {
  return id === generation && props.open && config.value?.db_type === "sundb";
}
async function query(sql: string, id: number) {
  if (!current(id)) throw new Error(t("postgresSequence.conflict"));
  const result = await api.executeQuery(props.connectionId, props.database, sql, undefined, undefined, { maxRows: 2 });
  if (result.execution_error) throw new BackendErrorException(result.error || t("postgresSequence.queryFailed"));
  return result;
}
function read(id: number) {
  return loadSundbSequence({ schema: props.schema, name: props.name }, (sql) => query(sql, id));
}
function undo() {
  if (base.value) draft.value = sequenceDraft(base.value);
  preview.value = confirming.value = false;
}
function undoField<K extends keyof SundbSequenceDraft>(field: K) {
  if (base.value && draft.value) draft.value[field] = base.value[field];
}
async function refresh(force = false) {
  if (busy.value || confirming.value) return;
  if (!force && needsReload.value && dirty.value && !window.confirm(t("postgresSequence.discardChanges"))) return;
  const id = ++generation;
  loading.value = true;
  ddl.value = ddlError.value = error.value = "";
  ddlLoading.value = false;
  confirming.value = false;
  try {
    await store.ensureConnected(props.connectionId);
    if (!current(id)) return;
    const latest = await read(id);
    if (!current(id)) return;
    if (dirty.value && !needsReload.value && base.value && draft.value) {
      if (!sameSundbDefinition(base.value, latest)) {
        needsReload.value = true;
        throw new Error(t("postgresSequence.conflict"));
      }
      // A refresh must never turn an ordinary parameter edit into a restart.
      if (!hasRestartEdit(base.value.value, draft.value.value)) draft.value.value = latest.value;
      else if (!latest.value) throw new Error(t("sundbSequence.noValue"));
      base.value = latest;
    } else {
      base.value = latest;
      undo();
    }
    needsReload.value = uncertain.value = false;
    updated.value = new Date().toLocaleTimeString();
  } catch (e) {
    if (current(id)) {
      error.value = message(e);
    }
  } finally {
    if (current(id)) {
      loading.value = false;
      if (showDdl.value) void loadDdl();
    }
  }
}
async function loadDdl() {
  if (ddl.value || ddlLoading.value || loading.value) return;
  const id = generation;
  ddlLoading.value = true;
  ddlError.value = "";
  try {
    await store.ensureConnected(props.connectionId);
    if (!current(id)) return;
    const source = await api.getObjectSource(props.connectionId, props.database, props.schema, props.name, "SEQUENCE");
    if (!current(id)) return;
    // Only split the controlled clauses after the quoted identifier, never its contents.
    ddl.value = source.source.replace(/^(CREATE SEQUENCE "(?:[^"]|"")*"\."(?:[^"]|"")*")( .*)$/, (_, name: string, body: string) => name + body.replace(/ (START WITH -?\d+|INCREMENT BY|MINVALUE|MAXVALUE|(?:NO )?CYCLE|(?:NO )?CACHE)\b/g, "\n  $1"));
  } catch (e) {
    if (current(id)) ddlError.value = message(e);
  } finally {
    if (current(id)) ddlLoading.value = false;
  }
}
async function copy(text: string) {
  try {
    await copyToClipboard(text);
    toast(t("dorisLayout.copied"));
  } catch (e) {
    toast(message(e));
  }
}
function openQuery() {
  if (!ddl.value || !close()) return;
  tabs.createTab(props.connectionId, props.database, props.name, "query", props.schema, ddl.value, undefined, { forceNew: true });
}
async function save(confirmed = false) {
  const baseline = base.value;
  const plan = changes.value;
  const connection = config.value;
  if (!connection || !baseline || !draft.value || !plan.sql || readOnly.value || busy.value || needsReload.value) return;
  if (plan.restart && !confirmed) {
    confirming.value = preview.value = true;
    return;
  }
  if (confirmed && !confirming.value) return;
  const id = generation;
  const database = props.database;
  const schema = props.schema;
  let issued = false;
  confirming.value = false;
  saving.value = true;
  error.value = "";
  try {
    const applied = await executeWithProductionSqlGuard({
      connection,
      database,
      sql: plan.sql,
      source: t("postgresSequence.title"),
      scopeId,
      execute: async () => {
        if (!current(id) || readOnly.value) return false;
        await store.ensureConnected(connection.id);
        if (!current(id)) return false;
        const latest = await read(id);
        if (!current(id)) return false;
        if (!sameSundbDefinition(baseline, latest) || (plan.restart && latest.value !== baseline.value)) {
          needsReload.value = true;
          throw new Error(t("sundbSequence.conflict"));
        }
        for (const sql of plan.statements) {
          if (!current(id) || readOnly.value || changes.value.sql !== plan.sql) throw new Error(t("postgresSequence.conflict"));
          issued = true;
          await query(sql, id);
        }
        return true;
      },
    });
    if (applied && current(id)) {
      draft.value = undefined;
      base.value = undefined;
      toast(t("postgresSequence.saved"));
      store.invalidateMetadataCache(connection.id, database, schema);
      issued = false;
      emit("saved");
      saving.value = false;
      await refresh(true);
    }
  } catch (e) {
    if (current(id)) {
      error.value = message(e);
      if (issued) {
        needsReload.value = uncertain.value = true;
        ddl.value = "";
      }
    }
  } finally {
    if (issued) store.invalidateMetadataCache(connection.id, database, schema);
    if (current(id)) saving.value = false;
  }
}
function close() {
  if (saving.value || (dirty.value && !window.confirm(t("postgresSequence.discardChanges")))) return false;
  emit("update:open", false);
  return true;
}
function shortcut(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s" || event.altKey || event.shiftKey) return;
  event.stopPropagation();
  event.preventDefault();
  if (!event.repeat && !confirming.value && !showDdl.value) void save();
}
function cancel() {
  ++generation;
  safety.cancelScope(scopeId);
}
watch(
  key,
  () => {
    cancel();
    base.value = draft.value = undefined;
    updated.value = error.value = ddl.value = ddlError.value = "";
    loading.value = saving.value = needsReload.value = uncertain.value = preview.value = confirming.value = false;
    showDdl.value = !!props.initialDdl;
    if (props.open && config.value?.db_type === "sundb") void refresh();
  },
  { immediate: true, flush: "sync" },
);
onBeforeUnmount(cancel);
</script>

<template>
  <Dialog :open="open" @update:open="!$event && close()">
    <DialogContent class="grid-rows-[auto_auto_minmax(0,1fr)_auto] sm:max-w-2xl" :show-close-button="!saving" @interact-outside.prevent @keydown="shortcut">
      <DialogHeader
        ><DialogTitle class="flex items-center gap-2 break-all pr-7"><ListOrdered class="size-4 shrink-0 text-emerald-600" />{{ schema }}.{{ name }} <span v-if="dirty" class="text-primary">*</span></DialogTitle></DialogHeader
      >
      <div class="flex items-center gap-1 border-b pb-2">
        <Button size="sm" :variant="showDdl ? 'ghost' : 'secondary'" :aria-pressed="!showDdl" @click="showDdl = false">{{ t("sundbSequence.properties") }}</Button>
        <Button
          size="sm"
          :variant="showDdl ? 'secondary' : 'ghost'"
          :aria-pressed="showDdl"
          :disabled="confirming"
          @click="
            showDdl = true;
            loadDdl();
          "
          >DDL</Button
        >
        <span class="ml-auto text-xs text-muted-foreground">{{ updated }}</span>
        <Button size="sm" variant="ghost" :disabled="busy || confirming" @click="refresh()"><RefreshCw :class="{ 'animate-spin': loading }" />{{ t("common.refresh") }}</Button>
      </div>
      <div class="min-h-0 space-y-3 overflow-auto px-1 py-1">
        <template v-if="showDdl">
          <p v-if="ddlError" role="alert" class="break-all text-destructive">{{ ddlError }}</p>
          <pre v-else class="rounded-md bg-muted p-3 font-mono text-sm whitespace-pre-wrap break-all select-text">{{ ddl || t("common.loading") }}</pre>
        </template>
        <template v-else>
          <p v-if="error" role="alert" class="break-all text-destructive">{{ error }}</p>
          <p v-if="uncertain" class="text-destructive">{{ t("postgresSequence.refreshAfterError") }}</p>
          <p v-if="loading && !base">{{ t("common.loading") }}</p>
          <template v-if="base && draft">
            <div class="space-y-2 rounded-md bg-muted/60 p-3">
              <div class="flex flex-wrap items-center gap-2">
                <label class="font-medium" for="sun-seq-value">{{ t("sundbSequence.value") }}</label>
                <span class="text-xs text-muted-foreground">LAST_NUMBER</span>
                <span v-if="readOnly || !base.canAlter" class="ml-auto text-xs">{{ t("connection.readOnlyBadge") }}</span>
              </div>
              <div class="flex items-center gap-2">
                <Input id="sun-seq-value" v-model="draft.value" :readonly="blocked || !base.canAlter || !base.value" placeholder="—" class="h-10 bg-background font-mono md:text-lg" :class="{ 'border-primary': draft.value !== base.value }" />
                <Button v-if="draft.value !== base.value" variant="ghost" size="icon-sm" :disabled="blocked" :aria-label="t('diagram.undo')" @click="undoField('value')"><Undo2 /></Button>
                <Button variant="outline" size="icon" :disabled="!draft.value" :aria-label="t('common.copy')" @click="copy(draft.value)"><Copy /></Button>
              </div>
              <p class="text-xs text-muted-foreground">{{ base.value ? t("postgresSequence.stateHint") : t("sundbSequence.noValue") }}</p>
              <p v-if="changes.restart" class="text-xs font-medium text-destructive">{{ t("sundbSequence.restart", { from: base.value, to: draft.value }) }}</p>
            </div>
            <div class="grid grid-cols-1 gap-x-5 gap-y-3 sm:grid-cols-2">
              <div v-for="field in fields" :key="field" class="space-y-1">
                <div class="flex h-5 items-center gap-2">
                  <label :for="'sun-' + field">{{ t("postgresSequence." + field) }}</label>
                  <small v-if="field === 'cacheSize'" class="text-muted-foreground">{{ t("sundbSequence.cache") }}</small>
                  <Button v-if="draft[field] !== base[field]" class="ml-auto" variant="ghost" size="icon-xs" :disabled="blocked" :aria-label="t('diagram.undo') + ' ' + t('postgresSequence.' + field)" @click="undoField(field)"><Undo2 /></Button>
                </div>
                <Input :id="'sun-' + field" v-model="draft[field]" :readonly="blocked || !base.canAlter" class="font-mono" :class="{ 'border-primary': draft[field] !== base[field] }" />
              </div>
              <div class="flex items-center justify-between gap-3">
                <label class="flex items-center gap-2" :class="{ 'text-primary': draft.cycle !== base.cycle }"><input type="checkbox" v-model="draft.cycle" :disabled="blocked || !base.canAlter" />{{ t("postgresSequence.cycle") }}</label>
                <span class="text-muted-foreground">{{ t("sundbSequence.ordered") }} · {{ base.ordered == null ? "—" : t(base.ordered ? "postgresSequence.yes" : "postgresSequence.no") }}</span>
              </div>
              <div class="flex items-center justify-between gap-2 text-muted-foreground">
                <span>{{ t("postgresSequence.startValue") }}</span
                ><span class="font-mono select-text">{{ base.startValue || "—" }}</span>
              </div>
            </div>
            <div class="space-y-1">
              <div class="flex h-5 items-center">
                <label for="sun-comment">{{ t("objects.comment") }}</label> <Button v-if="draft.comment !== base.comment" variant="ghost" size="icon-xs" :aria-label="t('diagram.undo') + ' ' + t('objects.comment')" :disabled="blocked" @click="undoField('comment')"><Undo2 /></Button>
              </div>
              <textarea id="sun-comment" v-model="draft.comment" class="w-full rounded-md border border-input bg-background px-2 py-1 text-sm" :class="{ 'border-primary': draft.comment !== base.comment }" rows="2" maxlength="1024" :readonly="blocked || !base.canComment" />
            </div>
            <p v-if="changes.error" role="alert" class="text-destructive">{{ changes.error }}</p>
            <div v-if="preview && changes.sql" class="space-y-1">
              <div class="flex items-center justify-between">
                <span>{{ t("postgresSequence.sqlPreview") }}</span
                ><Button variant="ghost" size="icon-xs" :aria-label="t('common.copy')" @click="copy(changes.sql)"><Copy /></Button>
              </div>
              <pre class="rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-all select-text">{{ changes.sql }}</pre>
            </div>
            <p v-if="changes.statements.length > 1" class="text-xs text-muted-foreground">{{ t("sundbSequence.partial") }}</p>
          </template>
        </template>
      </div>
      <DialogFooter class="flex-wrap">
        <template v-if="showDdl">
          <Button variant="outline" :disabled="!ddl" @click="copy(ddl)"><Copy />{{ t("common.copy") }}</Button>
          <Button :disabled="!ddl" @click="openQuery"><ExternalLink />{{ t("contextMenu.openInSqlEditor") }}</Button>
        </template>
        <template v-else-if="confirming">
          <Button variant="outline" @click="confirming = false">{{ t("common.cancel") }}</Button>
          <Button variant="destructive" @click="save(true)">{{ t("common.confirm") }} · {{ t("postgresSequence.restart") }}</Button>
        </template>
        <template v-else>
          <Button variant="outline" :disabled="!dirty || busy" @click="undo"><Undo2 />{{ t("sundbSequence.undo") }}</Button>
          <Button variant="outline" :disabled="!changes.sql || busy" :aria-pressed="preview" @click="preview = !preview">{{ preview ? t("common.collapse") : t("toolbar.previewSql") }}</Button>
          <Button :disabled="blocked || !changes.sql" @click="save()">{{ t("common.save") }}</Button>
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>

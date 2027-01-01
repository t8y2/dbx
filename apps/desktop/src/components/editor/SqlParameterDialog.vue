<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { Braces, Copy } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import TruncatedTextTooltip from "@/components/ui/TruncatedTextTooltip.vue";
import { clearSqlParameterHistory, loadSqlParameterHistory, rememberSqlParameterValues } from "@/lib/sql/sqlParameterHistory";
import { resultListLiteral } from "@/lib/sql/sqlResultList";
import { useSqlResultListStore } from "@/stores/sqlResultListStore";
import { sqlInListParameterKeys, extractSqlParameterDescriptors, hasQuotedBracedSqlParameters, substituteSqlParameters, type SqlParameterDescriptor, type SqlParameterInput, type SqlParameterSyntax, type SqlParameterValueKind } from "@/lib/sql/sqlParameters";
import { useDialogEditorFocusRestore } from "@/composables/useDialogEditorFocusRestore";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { useToast } from "@/composables/useToast";
import { copyToClipboard } from "@/lib/common/clipboard";
import type { DatabaseType } from "@/types/database";

const { t } = useI18n();
const { highlight } = useSqlHighlighter();
const { toast } = useToast();

const open = defineModel<boolean>("open", { default: false });
const formRef = ref<HTMLFormElement | null>(null);

const props = defineProps<{
  sql: string;
  parameters: SqlParameterDescriptor[];
  databaseType?: DatabaseType;
  enabledSyntaxes?: SqlParameterSyntax[];
}>();

const emit = defineEmits<{
  execute: [sql: string];
}>();

const values = ref<Record<string, SqlParameterInput>>({});
const histories = ref<Record<string, SqlParameterInput[]>>({});
const activeHistoryName = ref("");
const preserveQuotedBracedParameters = ref(false);
let closeHistoryTimer: ReturnType<typeof setTimeout> | undefined;

const { onCloseAutoFocus: onSqlParameterDialogCloseAutoFocus } = useDialogEditorFocusRestore(open);

const parameterKinds: SqlParameterValueKind[] = ["string", "number", "boolean", "null", "raw"];

const syntaxLabels: Record<SqlParameterSyntax, string> = {
  positional: "?",
  named: ":name",
  shell: "${name}",
  "bracketed-shell": "[${name}]",
  mybatis: "#{name}",
  sqlserver: "@name",
  substitution: "&name",
};

function syntaxLabel(parameter: SqlParameterDescriptor): string {
  return parameter.collection ? "<foreach>" : syntaxLabels[parameter.syntax];
}

const baseParameterOptions = computed(() => ({ databaseType: props.databaseType, enabledSyntaxes: props.enabledSyntaxes }));
const showPreserveQuotedParameters = computed(() => hasQuotedBracedSqlParameters(props.sql, baseParameterOptions.value));
const parameterOptions = computed(() => ({ ...baseParameterOptions.value, preserveQuotedBracedParameters: preserveQuotedBracedParameters.value }));
const activeParameters = computed(() => (preserveQuotedBracedParameters.value ? extractSqlParameterDescriptors(props.sql, parameterOptions.value) : props.parameters));
const resultList = useSqlResultListStore();
const listKey = ref("");
const listKeys = computed(() => (resultList.list ? sqlInListParameterKeys(props.sql, parameterOptions.value) : new Set<string>()));
const resolvedSql = computed(() => {
  const list = resultList.list;
  if (!listKey.value || !list) return substituteSqlParameters(props.sql, values.value, parameterOptions.value);
  return substituteSqlParameters(props.sql, { ...values.value, [listKey.value]: resultListLiteral(list, props.databaseType) }, parameterOptions.value);
});

// 参数窗口允许后台继续操作表格，不能在确认前悄悄替换已选的列表。
watch(
  () => resultList.list,
  () => {
    if (listKey.value) open.value = false;
    listKey.value = "";
  },
  { flush: "sync" },
);

watch(preserveQuotedBracedParameters, () => (listKey.value = ""));

function clearResultList() {
  listKey.value = "";
  resultList.list = undefined;
}
const highlightedSql = computed(() => highlight(resolvedSql.value));

watch(
  () => [open.value, props.parameters] as const,
  ([isOpen]) => {
    listKey.value = "";
    if (!isOpen) return;
    const next: Record<string, SqlParameterInput> = {};
    const nextHistories: Record<string, SqlParameterInput[]> = {};
    for (const parameter of props.parameters) {
      const history = loadSqlParameterHistory(parameter.key);
      nextHistories[parameter.key] = history;
      next[parameter.key] = values.value[parameter.key] ?? history[0] ?? { kind: "string", value: "" };
    }
    values.value = next;
    histories.value = nextHistories;
  },
  { immediate: true },
);

function updateKind(name: string, kind: SqlParameterValueKind) {
  const current = values.value[name] ?? { value: "" };
  const value = kind === "null" ? "NULL" : current.kind === "null" ? "" : current.value;
  values.value[name] = { ...current, kind, value };
}

function setAllParametersToRaw() {
  listKey.value = "";
  const next = { ...values.value };
  for (const parameter of activeParameters.value) {
    const current = next[parameter.key] ?? { kind: "string", value: "" };
    next[parameter.key] = { ...current, kind: "raw" };
  }
  values.value = next;
}

function clearParameterValues() {
  listKey.value = "";
  const next = { ...values.value };
  for (const parameter of activeParameters.value) {
    const current = next[parameter.key] ?? { kind: "string", value: "" };
    next[parameter.key] = { ...current, value: "" };
  }
  activeHistoryName.value = "";
  values.value = next;
}

/** Drop every remembered parameter value, in storage and in this dialog's copy (#14894). */
function clearParameterHistory() {
  clearSqlParameterHistory();
  histories.value = {};
  activeHistoryName.value = "";
}

function ignoreParameters() {
  open.value = false;
  emit("execute", props.sql);
}

function updateValue(name: string, value: string) {
  const matchedHistory = histories.value[name]?.find((entry) => entry.value === value);
  values.value[name] = { ...(values.value[name] ?? { kind: "string" }), ...(matchedHistory ? { kind: matchedHistory.kind } : {}), value };
}

function filteredSqlParameterHistory(name: string): SqlParameterInput[] {
  const history = histories.value[name] ?? [];
  const query = values.value[name]?.value?.trim().toLowerCase() ?? "";
  if (!query) return history;
  return history.filter((entry) => entry.value.toLowerCase().includes(query));
}

function focusParameterInput(name: string, event: FocusEvent) {
  if (closeHistoryTimer) clearTimeout(closeHistoryTimer);
  activeHistoryName.value = name;
  const input = event.target as HTMLInputElement;
  void nextTick(() => input.focus());
}

function closeParameterHistory(name: string) {
  closeHistoryTimer = setTimeout(() => {
    if (activeHistoryName.value === name) activeHistoryName.value = "";
  }, 120);
}

function selectHistoryEntry(name: string, entry: SqlParameterInput) {
  if (closeHistoryTimer) clearTimeout(closeHistoryTimer);
  values.value[name] = { ...entry };
  activeHistoryName.value = "";
}

// Enter in any parameter field submits the form -> Execute. Initial focus
// goes to the first parameter input, not the header's "Clear values" button.
function focusFirstParameterInputOnOpen(event: Event) {
  const input = formRef.value?.querySelector<HTMLInputElement>("input[data-form-type='other']:not(:disabled)");
  if (!input) return;
  event.preventDefault();
  input.focus();
  input.select();
}

function execute() {
  if (listKey.value && !listKeys.value.has(listKey.value)) return;
  const usedValues = Object.fromEntries(activeParameters.value.flatMap(({ key }) => (key !== listKey.value && values.value[key] ? [[key, values.value[key]]] : [])));
  histories.value = { ...histories.value, ...rememberSqlParameterValues(usedValues) };
  open.value = false;
  emit("execute", resolvedSql.value);
}

async function copyResolvedSql() {
  try {
    await copyToClipboard(resolvedSql.value);
    toast(t("grid.copied"));
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}
</script>

<template>
  <!-- Modeless: no overlay/focus trap/aria-hiding, so the SQL editor behind
       stays interactive — text can be selected and copied while the dialog is
       open. Reka's DismissableLayer would still close a non-modal dialog on
       outside pointerdown unless the event is prevented, hence
       @interact-outside.prevent; Escape/Cancel/Execute still close it. -->
  <Dialog :modal="false" v-model:open="open">
    <DialogContent class="max-h-[86vh] border border-border !bg-background-solid text-foreground shadow-2xl !backdrop-blur-none sm:max-w-[720px]" @open-auto-focus="focusFirstParameterInputOnOpen" @close-auto-focus="onSqlParameterDialogCloseAutoFocus" @interact-outside.prevent>
      <!-- Form wrapper so Enter in any field submits (implicit submission → Execute). -->
      <form ref="formRef" class="grid grid-cols-[minmax(0,1fr)] gap-4" @submit.prevent="execute">
        <DialogHeader>
          <DialogTitle class="flex items-center gap-2">
            <Braces class="h-5 w-5 text-primary" />
            {{ t("sqlParameters.title") }}
          </DialogTitle>
        </DialogHeader>

        <div class="grid max-h-[calc(86vh-8rem)] gap-4 overflow-y-auto pr-1">
          <div class="flex flex-wrap items-center gap-2">
            <p class="min-w-0 flex-1 text-sm text-muted-foreground">{{ t("sqlParameters.description") }}</p>
            <Button type="button" size="sm" variant="outline" class="shrink-0" data-testid="sql-parameters-clear-values" :disabled="!activeParameters.length" @click="clearParameterValues">
              {{ t("sqlParameters.clearValues") }}
            </Button>
            <Button type="button" size="sm" variant="outline" class="shrink-0" data-testid="sql-parameters-clear-history" @click="clearParameterHistory">
              {{ t("sqlParameters.clearHistory") }}
            </Button>
            <Button type="button" size="sm" variant="outline" class="ml-auto shrink-0" data-testid="sql-parameters-use-raw-all" :disabled="!activeParameters.length" @click="setAllParametersToRaw">
              {{ t("sqlParameters.useRawForAll") }}
            </Button>
          </div>

          <div v-if="resultList.list && listKeys.size" class="flex items-center gap-2 text-xs">
            <span class="min-w-0 truncate">{{ t("grid.inVariable", { column: resultList.list.column, count: resultList.list.items.length }) }}</span>
            <Button type="button" size="sm" variant="outline" @click="clearResultList">{{ t("grid.clearInVariable") }}</Button>
          </div>

          <label v-if="showPreserveQuotedParameters" class="flex w-fit items-center gap-2 text-xs">
            <input v-model="preserveQuotedBracedParameters" type="checkbox" class="h-3.5 w-3.5 shrink-0 accent-primary" />
            {{ t("sqlParameters.preserveQuotedBracedParameters") }}
          </label>

          <div v-if="activeParameters.length" class="relative z-20 max-h-[302px] overflow-auto rounded-md border bg-background">
            <div class="min-w-[680px]">
              <div class="sticky top-0 z-10 grid grid-cols-[minmax(140px,1fr)_104px_132px_minmax(180px,1.5fr)] border-b bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
                <div>{{ t("sqlParameters.name") }}</div>
                <div>{{ t("sqlParameters.syntax") }}</div>
                <div>{{ t("sqlParameters.type") }}</div>
                <div>{{ t("sqlParameters.value") }}</div>
              </div>
              <div v-for="parameter in activeParameters" :key="parameter.key" class="grid grid-cols-[minmax(140px,1fr)_104px_132px_minmax(180px,1.5fr)] items-center gap-2 border-b px-3 py-2 text-sm last:border-b-0">
                <TruncatedTextTooltip :text="parameter.name" class="min-w-0 font-mono text-xs" tooltip-class="break-all font-mono" :delay="150" />
                <div class="min-w-0 truncate font-mono text-[11px] text-muted-foreground">{{ syntaxLabel(parameter) }}</div>
                <span v-if="listKey === parameter.key" class="font-mono text-xs">IN (…)</span>
                <Select v-else :model-value="values[parameter.key]?.kind || 'string'" @update:model-value="(value) => updateKind(parameter.key, value as SqlParameterValueKind)">
                  <SelectTrigger class="h-8 bg-background text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="kind in parameterKinds" :key="kind" :value="kind">
                      {{ t(`sqlParameters.kind.${kind}`) }}
                    </SelectItem>
                  </SelectContent>
                </Select>
                <div class="relative min-w-0">
                  <Button v-if="listKeys.has(parameter.key)" type="button" size="sm" :variant="listKey === parameter.key ? 'default' : 'outline'" class="mb-1 h-7 w-full text-xs" :aria-pressed="listKey === parameter.key" @click="listKey = listKey === parameter.key ? '' : parameter.key">
                    {{ t("grid.useInVariable") }}
                  </Button>
                  <!-- update:open=false routes reka's dismissal (Escape etc.)
                       back into the controlled open state; without it the
                       popover would stay the topmost dismissable layer forever
                       and swallow every Escape before it reaches the dialog. -->
                  <Popover
                    v-if="listKey !== parameter.key"
                    :open="activeHistoryName === parameter.key && filteredSqlParameterHistory(parameter.key).length > 0"
                    @update:open="
                      (value) => {
                        if (!value) closeParameterHistory(parameter.key);
                      }
                    "
                  >
                    <PopoverAnchor as-child>
                      <Input
                        :model-value="values[parameter.key]?.value || ''"
                        class="h-8 bg-background font-mono text-xs"
                        :disabled="values[parameter.key]?.kind === 'null'"
                        autocomplete="off"
                        data-lpignore="true"
                        data-form-type="other"
                        :placeholder="parameter.collection ? t('sqlParameters.collectionValuePlaceholder') : t('sqlParameters.valuePlaceholder')"
                        @focus="focusParameterInput(parameter.key, $event)"
                        @blur="closeParameterHistory(parameter.key)"
                        @update:model-value="(value) => updateValue(parameter.key, String(value))"
                      />
                    </PopoverAnchor>
                    <PopoverContent align="start" side="bottom" class="z-[80] w-[var(--reka-popover-trigger-width)] max-h-40 gap-0 overflow-auto p-1" @open-auto-focus.prevent>
                      <button
                        v-for="entry in filteredSqlParameterHistory(parameter.key)"
                        :key="`${entry.kind}:${entry.value}`"
                        type="button"
                        class="flex w-full min-w-0 items-center justify-between gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground"
                        @mousedown.prevent="selectHistoryEntry(parameter.key, entry)"
                      >
                        <TruncatedTextTooltip :text="entry.value" class="min-w-0 flex-1 font-mono" side="top" :delay="150" />
                        <span class="shrink-0 text-[10px] uppercase text-muted-foreground">{{ t(`sqlParameters.kind.${entry.kind}`) }}</span>
                      </button>
                    </PopoverContent>
                  </Popover>
                </div>
              </div>
            </div>
          </div>

          <div class="relative z-10 grid gap-2">
            <div class="text-xs font-medium text-muted-foreground">{{ t("sqlParameters.preview") }}</div>
            <pre class="max-h-48 min-w-0 overflow-auto rounded-md bg-muted px-3 py-3 text-xs font-mono whitespace-pre" v-html="highlightedSql" />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" data-testid="sql-parameters-ignore" @click="ignoreParameters">
            {{ t("sqlParameters.ignore") }}
          </Button>
          <Button type="button" variant="outline" @click="open = false">{{ t("dangerDialog.cancel") }}</Button>
          <Button type="button" variant="outline" @click="copyResolvedSql">
            <Copy class="mr-1.5 h-4 w-4" />
            {{ t("grid.copy") }}
          </Button>
          <Button type="submit">{{ t("sqlParameters.execute") }}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>

import { computed, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from "vue";
import { filterModeNeedsValue, filterModeUsesRange } from "@/lib/dataGrid/dataGridColumnFilter";
import type { DataGridContextFilterMode } from "@/lib/dataGrid/dataGridSql";
import { matchesIdentifierSearch } from "@/lib/sql/identifierSearch";
import { uuid } from "@/lib/common/utils";

export type DataGridStructuredFilterRule = {
  id: string;
  columnName: string;
  mode: DataGridContextFilterMode;
  rawValue: string;
  rawEndValue: string;
  conjunction: "AND" | "OR";
  disabled?: boolean;
};

export type UseDataGridFilterBuilderOptions = {
  columns: MaybeRefOrGetter<readonly string[]>;
  defaultMode?: MaybeRefOrGetter<DataGridContextFilterMode | undefined>;
  commentByColumn?: MaybeRefOrGetter<ReadonlyMap<string, string>>;
  createId?: () => string;
  isComplete: (rule: DataGridStructuredFilterRule) => boolean;
  buildCondition: (rule: DataGridStructuredFilterRule) => Promise<string | undefined>;
  /** Live WHERE text typed in the quick bar, for the builder-open import (#15320). */
  currentWhere?: MaybeRefOrGetter<string>;
  /** Parses the quick-bar WHERE into rules; null keeps the builder untouched. */
  importFromWhere?: (where: string, columns: readonly string[]) => DataGridStructuredFilterRule[] | null;
};

export function buildDataGridStructuredWhere(items: Array<{ rule: DataGridStructuredFilterRule; condition: string }>): string {
  if (!items.length) return "";
  let result = items[0].condition;
  for (let index = 1; index < items.length; index++) {
    result = `(${result}) ${items[index].rule.conjunction} (${items[index].condition})`;
  }
  return result;
}

export function moveDataGridStructuredFilterRule(rules: readonly DataGridStructuredFilterRule[], ruleId: string, targetIndex: number): DataGridStructuredFilterRule[] {
  const sourceIndex = rules.findIndex((rule) => rule.id === ruleId);
  if (sourceIndex < 0 || rules.length < 2) return [...rules];
  const nextIndex = Math.min(rules.length - 1, Math.max(0, Math.trunc(targetIndex)));
  if (sourceIndex === nextIndex) return [...rules];
  const nextRules = [...rules];
  const [rule] = nextRules.splice(sourceIndex, 1);
  nextRules.splice(nextIndex, 0, rule);
  return nextRules;
}

export function createDataGridFilterConditionCache() {
  const entries = new Map<string, { signature: string; condition: Promise<string | null> }>();

  function resolve(ruleId: string, signature: string, build: () => Promise<string | null>): Promise<string | null> {
    const cached = entries.get(ruleId);
    if (cached?.signature === signature) return cached.condition;

    let condition: Promise<string | null>;
    condition = Promise.resolve()
      .then(build)
      .catch((error) => {
        if (entries.get(ruleId)?.condition === condition) entries.delete(ruleId);
        throw error;
      });
    entries.set(ruleId, { signature, condition });
    return condition;
  }

  function retain(ruleIds: readonly string[]) {
    const retained = new Set(ruleIds);
    for (const ruleId of entries.keys()) {
      if (!retained.has(ruleId)) entries.delete(ruleId);
    }
  }

  return { resolve, retain };
}

/**
 * What happened to the filter rules when the WHERE box was rewritten in code:
 * - `independent`: the rules did not describe the box, so they were left alone;
 * - `reimported`: they did, and were parsed again from the new text;
 * - `cleared`: they did, but the new text can't be parsed into rules, so the
 *   link was cut; the caller must reset the rules.
 */
export type DataGridWhereRewriteResult = "independent" | "reimported" | "cleared";

/**
 * Replaces the WHERE box text while keeping imported rules in step with it.
 * Rules imported from the box must keep describing it, or editing them later
 * would AND them onto the old text.
 */
export function rewriteDataGridImportedWhere(builder: Pick<ReturnType<typeof useDataGridFilterBuilder>, "importedWhereInput" | "importTypedWhere">, box: Ref<string>, where: string): DataGridWhereRewriteResult {
  const imported = builder.importedWhereInput.value;
  const rulesFollowBox = imported !== undefined && imported === box.value.trim();
  box.value = where;
  if (!rulesFollowBox) return "independent";
  if (builder.importTypedWhere(true)) return "reimported";
  builder.importedWhereInput.value = undefined;
  return "cleared";
}

export function useDataGridFilterBuilder(options: UseDataGridFilterBuilderOptions) {
  const rules = ref<DataGridStructuredFilterRule[]>([]);
  const open = ref(false);
  const columnSearch = ref("");
  const appliedWhereInput = ref("");
  const importedWhereInput = ref<string>();
  const filteredColumns = computed(() => {
    const query = columnSearch.value.trim();
    const comments = toValue(options.commentByColumn);
    return query ? toValue(options.columns).filter((column) => matchesIdentifierSearch(column, query) || matchesIdentifierSearch(comments?.get(column) ?? comments?.get(column.toLowerCase()) ?? "", query)) : [...toValue(options.columns)];
  });
  const activeCount = computed(() => rules.value.filter((rule) => !rule.disabled && rule.columnName && options.isComplete(rule)).length);

  function defaultRule(): DataGridStructuredFilterRule {
    return { id: options.createId?.() ?? uuid(), columnName: "", mode: toValue(options.defaultMode) ?? "equals", rawValue: "", rawEndValue: "", conjunction: "AND" };
  }
  function ensureRule() {
    if (!rules.value.length && toValue(options.columns).length) rules.value = [defaultRule()];
  }
  function addRule(patch?: Partial<Omit<DataGridStructuredFilterRule, "id">>): DataGridStructuredFilterRule {
    const rule = { ...defaultRule(), ...patch };
    rules.value = [...rules.value, rule];
    return rule;
  }
  function removeRule(id: string) {
    rules.value = rules.value.filter((rule) => rule.id !== id);
    if (!rules.value.length) appliedWhereInput.value = "";
  }
  function updateRule(id: string, patch: Partial<DataGridStructuredFilterRule>) {
    rules.value = rules.value.map((rule) => {
      if (rule.id !== id) return rule;
      const next = { ...rule, ...patch };
      if (!filterModeNeedsValue(next.mode)) next.rawValue = next.rawEndValue = "";
      else if (!filterModeUsesRange(next.mode)) next.rawEndValue = "";
      return next;
    });
  }
  function enableOnlyRule(id: string) {
    if (!rules.value.some((rule) => rule.id === id)) return;
    rules.value = rules.value.map((rule) => ({ ...rule, disabled: rule.id !== id }));
  }
  function moveRule(id: string, targetIndex: number) {
    rules.value = moveDataGridStructuredFilterRule(rules.value, id, targetIndex);
  }
  function reset() {
    appliedWhereInput.value = "";
    rules.value = toValue(options.columns).length ? [defaultRule()] : [];
  }
  async function buildWhere() {
    const items = (await Promise.all(rules.value.map(async (rule) => ({ rule, condition: !rule.disabled && rule.columnName && options.isComplete(rule) ? await options.buildCondition(rule) : undefined })))).filter(
      (item): item is { rule: DataGridStructuredFilterRule; condition: string } => !!item.condition,
    );
    return buildDataGridStructuredWhere(items);
  }
  async function apply() {
    appliedWhereInput.value = await buildWhere();
    open.value = false;
    return appliedWhereInput.value;
  }

  function rulesArePristine(): boolean {
    return rules.value.every((rule) => !rule.columnName && !rule.rawValue && !rule.rawEndValue && !rule.disabled);
  }

  function importTypedWhere(replaceRules = false): boolean {
    if (!options.importFromWhere || (!replaceRules && !rulesArePristine())) return false;
    const where = toValue(options.currentWhere)?.trim() ?? "";
    if (!where) return false;
    // An operator-only draft still owns the row when a cell filter changes WHERE.
    if (!replaceRules && rules.value.length) {
      const defaultMode = defaultRule().mode;
      if (rules.value.some((rule) => rule.mode !== defaultMode)) return false;
    }
    const parsed = options.importFromWhere(where, toValue(options.columns));
    if (!parsed?.length) return false;
    importedWhereInput.value = where;
    rules.value = parsed;
    return true;
  }

  watch(open, (value) => {
    if (!value) {
      columnSearch.value = "";
      return;
    }
    if (!appliedWhereInput.value) importTypedWhere();
  });
  watch(
    () => [...toValue(options.columns)],
    (columns) => {
      if (!columns.length) rules.value = [];
      else rules.value = rules.value.map((rule) => (!rule.columnName || columns.includes(rule.columnName) ? rule : { ...rule, columnName: columns[0] }));
    },
  );

  return { rules, open, columnSearch, appliedWhereInput, filteredColumns, activeCount, defaultRule, ensureRule, addRule, removeRule, updateRule, enableOnlyRule, moveRule, reset, buildWhere, apply, rulesArePristine, importTypedWhere, importedWhereInput };
}

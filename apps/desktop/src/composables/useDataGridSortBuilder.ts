import { computed, ref, toValue, watch, type MaybeRefOrGetter } from "vue";
import { uuid } from "@/lib/common/utils";
import type { DataGridSortDirection } from "@/lib/dataGrid/dataGridSort";

export type DataGridStructuredSortRule = {
  id: string;
  columnName: string;
  direction: DataGridSortDirection;
  disabled?: boolean;
};

type DataGridSortBuilderCacheEntry = {
  appliedOrderBy: string;
  rules: DataGridStructuredSortRule[];
};

type UseDataGridSortBuilderOptions = {
  columns: MaybeRefOrGetter<readonly string[]>;
  cacheKey: MaybeRefOrGetter<string>;
  scopeKey: MaybeRefOrGetter<string>;
  createId?: () => string;
};

const SORT_BUILDER_CACHE_MAX_ENTRIES = 128;
const sortBuilderCache = new Map<string, DataGridSortBuilderCacheEntry>();

function saveCacheEntry(key: string, entry: DataGridSortBuilderCacheEntry) {
  sortBuilderCache.delete(key);
  sortBuilderCache.set(key, { appliedOrderBy: entry.appliedOrderBy, rules: cloneRules(entry.rules) });
  while (sortBuilderCache.size > SORT_BUILDER_CACHE_MAX_ENTRIES) {
    const oldest = sortBuilderCache.keys().next().value;
    if (oldest === undefined) break;
    sortBuilderCache.delete(oldest);
  }
}

export function copyDataGridSortBuilderStatesForTab(sourceTabId: string, targetTabId: string) {
  if (sourceTabId === targetTabId) return;
  for (const [key, entry] of [...sortBuilderCache.entries()]) {
    const { cacheKey, scopeKey } = JSON.parse(key) as { cacheKey: string; scopeKey: string };
    if (cacheKey === sourceTabId || cacheKey.startsWith(`${sourceTabId}-`)) {
      saveCacheEntry(JSON.stringify({ cacheKey: `${targetTabId}${cacheKey.slice(sourceTabId.length)}`, scopeKey }), entry);
    }
  }
}

function cloneRules(rules: readonly DataGridStructuredSortRule[]): DataGridStructuredSortRule[] {
  return rules.map((rule) => ({ ...rule }));
}

function normalizedOrderBy(value: string | undefined): string {
  return value?.trim() ?? "";
}

function splitTopLevelOrderByTerms(clause: string): string[] {
  const terms: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: "'" | '"' | "`" | "[" | null = null;
  for (let i = 0; i < clause.length; i += 1) {
    const ch = clause[i]!;
    if (quote) {
      if (quote === "[") {
        if (ch === "]") {
          if (clause[i + 1] === "]") i += 1;
          else quote = null;
        }
      } else if (ch === quote) {
        if (clause[i + 1] === quote) i += 1;
        else quote = null;
      } else if (ch === "\\" && (quote === "'" || (quote === "`" && clause[i + 1] === "`")) && i + 1 < clause.length) {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      const term = clause.slice(start, i).trim();
      if (term) terms.push(term);
      start = i + 1;
    }
  }
  const tail = clause.slice(start).trim();
  if (tail) terms.push(tail);
  return terms;
}

function orderByTermKey(term: string): string {
  const expr = term
    .trim()
    .replace(/\s+NULLS\s+(?:FIRST|LAST)$/i, "")
    .replace(/\s+(?:ASC|DESC)$/i, "")
    .trim();
  if (/^(?:n\.)?(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])+\])$/i.test(expr)) {
    return expr.replace(/^n\./i, "n.");
  }
  return expr.replace(/\s+/g, " ").toLowerCase();
}

export function combineDataGridOrderByInputs(manualOrderBy: string | undefined, structuredOrderBy: string | undefined): string | undefined {
  const manual = normalizedOrderBy(manualOrderBy);
  const structured = normalizedOrderBy(structuredOrderBy);
  if (!manual && !structured) return undefined;
  // Preserve manual terms verbatim (free-form expressions may differ only by
  // string-literal case, e.g. COALESCE(x,'A') vs COALESCE(x,'a')), and only
  // dedupe the structured terms — the sort builder can hold more than one rule
  // for the same column, which previously produced a duplicated
  // `ORDER BY col DESC, col DESC` in the final clause (#16978).
  const manualTerms = splitTopLevelOrderByTerms(manual);
  const seen = new Set(manualTerms.map(orderByTermKey));
  const terms = [...manualTerms];
  for (const term of splitTopLevelOrderByTerms(structured)) {
    const key = orderByTermKey(term);
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  return terms.join(", ") || undefined;
}

export function buildDataGridStructuredOrderBy(rules: readonly DataGridStructuredSortRule[], quoteColumn: (columnName: string) => string): string | undefined {
  const activeRules = rules.filter((rule) => !rule.disabled);
  if (activeRules.some((rule) => !rule.columnName)) return undefined;
  return activeRules.map((rule) => `${quoteColumn(rule.columnName)} ${rule.direction.toUpperCase()}`).join(", ");
}

export function moveDataGridStructuredSortRule(rules: readonly DataGridStructuredSortRule[], ruleId: string, targetIndex: number): DataGridStructuredSortRule[] {
  const sourceIndex = rules.findIndex((rule) => rule.id === ruleId);
  if (sourceIndex < 0 || rules.length < 2) return cloneRules(rules);
  const nextIndex = Math.min(rules.length - 1, Math.max(0, Math.trunc(targetIndex)));
  if (sourceIndex === nextIndex) return cloneRules(rules);
  const nextRules = cloneRules(rules);
  const [rule] = nextRules.splice(sourceIndex, 1);
  nextRules.splice(nextIndex, 0, rule!);
  return nextRules;
}

export function useDataGridSortBuilder(options: UseDataGridSortBuilderOptions) {
  const rules = ref<DataGridStructuredSortRule[]>([]);
  const open = ref(false);
  const appliedOrderByInput = ref("");
  const activeRuleCount = computed(() => rules.value.filter((rule) => !rule.disabled && !!rule.columnName).length);

  function defaultRule(): DataGridStructuredSortRule {
    return { id: options.createId?.() ?? uuid(), columnName: "", direction: "asc" };
  }

  function entryKey(): string | undefined {
    const cacheKey = toValue(options.cacheKey);
    if (!cacheKey) return undefined;
    return JSON.stringify({ cacheKey, scopeKey: toValue(options.scopeKey) });
  }

  function persist() {
    const key = entryKey();
    if (!key) return;
    saveCacheEntry(key, { appliedOrderBy: appliedOrderByInput.value, rules: rules.value });
  }

  function restore() {
    const key = entryKey();
    const cached = key ? sortBuilderCache.get(key) : undefined;
    if (cached) {
      rules.value = cloneRules(cached.rules);
      appliedOrderByInput.value = cached.appliedOrderBy;
      if (open.value && !rules.value.length && toValue(options.columns).length) rules.value = [defaultRule()];
      return;
    }
    rules.value = open.value && toValue(options.columns).length ? [defaultRule()] : [];
    appliedOrderByInput.value = "";
    persist();
  }

  function setOpen(value: boolean) {
    if (value && !rules.value.length && toValue(options.columns).length) rules.value = [defaultRule()];
    open.value = value;
  }

  function addRule() {
    if (!toValue(options.columns).length) return;
    rules.value = [...rules.value, defaultRule()];
  }

  function removeRule(id: string) {
    rules.value = rules.value.filter((rule) => rule.id !== id);
  }

  function updateRule(id: string, patch: Partial<DataGridStructuredSortRule>) {
    rules.value = rules.value.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule));
  }

  function moveRule(id: string, targetIndex: number) {
    rules.value = moveDataGridStructuredSortRule(rules.value, id, targetIndex);
  }

  function enableOnlyRule(id: string) {
    if (!rules.value.some((rule) => rule.id === id)) return;
    rules.value = rules.value.map((rule) => ({ ...rule, disabled: rule.id !== id }));
  }

  function reset() {
    rules.value = toValue(options.columns).length ? [defaultRule()] : [];
  }

  function clear() {
    appliedOrderByInput.value = "";
    reset();
    persist();
  }

  function markApplied(orderBy: string) {
    appliedOrderByInput.value = normalizedOrderBy(orderBy);
    persist();
  }

  watch(rules, persist, { deep: true });
  watch([() => toValue(options.cacheKey), () => toValue(options.scopeKey)], restore, { immediate: true });

  return {
    rules,
    open,
    appliedOrderByInput,
    activeRuleCount,
    setOpen,
    addRule,
    removeRule,
    updateRule,
    moveRule,
    enableOnlyRule,
    reset,
    clear,
    markApplied,
    restore,
  };
}

export function clearDataGridSortBuilderMemoryCache() {
  sortBuilderCache.clear();
}

import { normalizeWhereInput } from "@/lib/table/tableSelectSql";
import { shallowRef, watch, type Ref } from "vue";
import { appendColumnValueFilterCondition, removeColumnValueFilterCondition } from "@/lib/dataGrid/dataGridColumnFilter";
import type { DataGridCachedServerColumnFilter } from "@/lib/dataGrid/dataGridFilterBuilderPersistence";
type Paused = { columnIndex: number; labels: string[] } & ({ mode: "local"; values: Set<string> } | { mode: "server"; filter: DataGridCachedServerColumnFilter; remaining: string });
type Mode = Paused["mode"];

// Keep inactive values out of the row matcher and the SQL/cache. A new
// selection for the same column supersedes its previous suspended values.
export function useColumnConditionPanel({ local, server, scope, where, run }: { local: Ref<Record<number, Set<string>>>; server: Ref<Record<number, DataGridCachedServerColumnFilter>>; scope: Readonly<Ref<string>>; where: Ref<string>; run: () => void }) {
  const paused = shallowRef<Paused[]>([]);
  function reset(columnIndex?: number) {
    paused.value = columnIndex === undefined ? [] : paused.value.filter((row) => row.columnIndex !== columnIndex);
  }
  watch(scope, () => reset(), { flush: "sync" });
  watch(
    [local, server],
    () => {
      if (paused.value.length) paused.value = paused.value.filter((row) => !(row.mode === "local" ? local.value : server.value)[row.columnIndex]);
    },
    { flush: "sync" },
  );
  function forget(columnIndex: number, mode: Mode) {
    const held = paused.value.find((item) => item.columnIndex === columnIndex && item.mode === mode);
    if (held) paused.value = paused.value.filter((item) => item !== held);
    return held;
  }
  function deactivate(columnIndex: number, mode: Mode, hold: boolean, labels: string[]) {
    if (mode === "local") {
      const values = local.value[columnIndex];
      if (!values) return;
      const next = { ...local.value };
      delete next[columnIndex];
      local.value = next;
      if (hold) paused.value = [...paused.value, { columnIndex, mode, labels, values }];
    } else {
      const filter = server.value[columnIndex];
      if (!filter) return;
      const remaining = removeColumnValueFilterCondition(where.value, filter.condition);
      // A manually edited predicate may no longer match. Never broaden an
      // expression by reconstructing it from the visible labels.
      if (remaining === normalizeWhereInput(where.value)) return;
      const next = { ...server.value };
      delete next[columnIndex];
      server.value = next;
      where.value = remaining;
      if (hold) paused.value = [...paused.value, { columnIndex, mode, labels: filter.labels, filter, remaining }];
      run();
    }
  }
  function toggle(columnIndex: number, mode: Mode, labels: string[] = []) {
    const held = forget(columnIndex, mode);
    if (!held) return deactivate(columnIndex, mode, true, labels);
    if (held.mode === "local") local.value = { ...local.value, [columnIndex]: held.values };
    else {
      // Preserve a duplicate that already existed when paused, but never adopt a new manual condition.
      const condition = held.filter.condition;
      if (removeColumnValueFilterCondition(held.remaining, condition) === normalizeWhereInput(held.remaining) && removeColumnValueFilterCondition(where.value, condition) !== normalizeWhereInput(where.value)) return;
      where.value = appendColumnValueFilterCondition(where.value, condition);
      server.value = { ...server.value, [columnIndex]: held.filter };
      run();
    }
  }
  function remove(columnIndex: number, mode: Mode) {
    if (!forget(columnIndex, mode)) deactivate(columnIndex, mode, false, []);
  }
  return { paused, reset, toggle, remove };
}

// The WHERE editor includes the generated predicates. Keep them out of the
// parser's input so opening the rule editor can't turn one selection into two.
export function withoutColumnConditions(where: string, filters: Record<number, DataGridCachedServerColumnFilter>) {
  return Object.values(filters).reduce((text, row) => removeColumnValueFilterCondition(text, row.condition), where.trim());
}
export function withColumnConditions(where: string, filters: Record<number, DataGridCachedServerColumnFilter>) {
  return Object.values(filters).reduce((text, row) => appendColumnValueFilterCondition(text, row.condition), where.trim());
}
export function matchingColumnConditions(where: string, filters: Record<number, DataGridCachedServerColumnFilter>) {
  return Object.fromEntries(Object.entries(filters).filter(([, row]) => removeColumnValueFilterCondition(where, row.condition) !== normalizeWhereInput(where)));
}

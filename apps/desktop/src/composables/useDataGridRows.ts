import { computed, type ComputedRef } from "vue";
import type { DisplayRowRef, GridRowModel } from "@/lib/dataGrid/gridDisplayRows";

// Canvas and DOM resolve the same row at read time. RecycleScroller requires
// an array; only its primitive IDs are retained when the DOM renderer is used.
export function useDataGridRows<T>(model: ComputedRef<GridRowModel>, project: (ref: DisplayRowRef) => T) {
  const displayRowCount = computed(() => model.value.length);
  const domRowIds = computed(() => model.value.ids());

  function displayItemAt(index: number): T | undefined {
    const ref = model.value.at(index);
    return ref && project(ref);
  }

  function domRowAt(index: number, id: number): T[] {
    // A recycled slot can briefly point at the old item during a filter change.
    const ref = model.value.at(index);
    return ref && ref.id === id ? [project(ref)] : [];
  }

  return { displayRowCount, domRowIds, displayItemAt, domRowAt };
}

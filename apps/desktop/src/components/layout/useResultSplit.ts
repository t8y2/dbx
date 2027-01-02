import { computed, ref, watch, type ComputedRef } from "vue";
import type { QueryTab, QueryResult } from "@/types/database";

export function useResultSplit<T extends { index: number; result: QueryResult }>(activeTab: () => Pick<QueryTab, "id" | "activeResultRunId" | "activeResultIndex" | "result">, items: ComputedRef<T[]>, eligible: () => boolean) {
  const splitResults = ref(false);
  const comparedIndex = ref<number>();
  const otherResults = computed(() => items.value.filter((item) => item.index !== (activeTab().activeResultIndex ?? 0) && item.result !== activeTab().result));
  const canSplitResults = computed(() => eligible() && otherResults.value.length > 0);
  const companion = computed(() => (splitResults.value && canSplitResults.value ? (otherResults.value.find((item) => item.index === comparedIndex.value) ?? otherResults.value[0]) : undefined));
  // A fallback becomes the actual lower-pane selection. Keep it when the
  // previously selected result becomes available again in a later render.
  watch(companion, (item) => {
    if (item) comparedIndex.value = item.index;
  });
  watch([() => activeTab().id, () => activeTab().activeResultRunId], () => {
    splitResults.value = false;
    comparedIndex.value = undefined;
  });
  watch(
    () => otherResults.value.length,
    (n) => {
      if (!n) {
        splitResults.value = false;
        comparedIndex.value = undefined;
      }
    },
  );
  return { splitResults, comparedIndex, otherResults, canSplitResults, companion };
}

import { computed, effectScope, nextTick, reactive, ref } from "vue";
import { it, expect } from "vitest";
import { useResultSplit } from "../useResultSplit";

it("keeps the lower selection when moving the upper result, then resets for a new tab or run", async () => {
  const tab = reactive({ id: "tab", activeResultRunId: "run", activeResultIndex: 0 });
  const visible = ref([0, 2, 7]);
  const items = computed(() => visible.value.map((index) => ({ index, result: { columns: ["n"], rows: [[index]], affected_rows: 0, execution_time_ms: 0 } })));
  const scope = effectScope();
  const { splitResults, comparedIndex, companion, canSplitResults } = scope.run(() =>
    useResultSplit(
      () => tab,
      items,
      () => true,
    ),
  )!;
  try {
    expect(companion.value).toBeUndefined();
    expect(canSplitResults.value).toBe(true);
    splitResults.value = true;
    expect(companion.value?.index).toBe(2);
    comparedIndex.value = 7;
    await nextTick();
    expect(companion.value?.index).toBe(7);
    tab.activeResultIndex = 7;
    await nextTick();
    expect(companion.value?.index).toBe(0);
    tab.activeResultIndex = 2;
    await nextTick();
    expect(companion.value?.index).toBe(0);
    splitResults.value = false;
    expect(companion.value).toBeUndefined();
    for (const key of ["id", "activeResultRunId"] as const) {
      splitResults.value = true;
      comparedIndex.value = 7;
      await nextTick();
      tab[key] += "-new";
      await nextTick();
      expect(splitResults.value).toBe(false);
      expect(comparedIndex.value).toBeUndefined();
    }
    splitResults.value = true;
    visible.value = [2];
    await nextTick();
    expect(canSplitResults.value).toBe(false);
    expect(splitResults.value).toBe(false);
  } finally {
    scope.stop();
  }
});

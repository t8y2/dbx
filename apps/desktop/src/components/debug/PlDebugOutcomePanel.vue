<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { usePlDebugStore } from "@/stores/plDebugStore";
import type { RoutinePageReader, RoutineResultReference } from "@/lib/debug/plDebugResults";
import type { PlDebugCursorPreview } from "@/lib/backend/pl-debug-tauri";
import RoutineResultsView from "@/components/objects/RoutineResultsView.vue";

/**
 * OUT 参数与函数返回值（目标**正常跑完后**才由 agent 报出）。
 *
 * 刻意与用户变量分开：变量是「当前帧里现在能看到什么」，在一次停顿时就有；OUT/返回值
 * 是「这次运行的结果」，只在目标结束时出现一次。混进变量表会让「程序运行中，暂无可见
 * 变量」与结论文本互相矛盾。
 *
 */
const { t } = useI18n();
const store = usePlDebugStore();
const debugRowsOwner = computed(() => {
  const session = store.sessionRef;
  const generation = store.publicSnapshot?.generation;
  return session && generation !== undefined ? JSON.stringify([session, generation]) : "";
});
const debugRowsReader = computed<RoutinePageReader | undefined>(() => {
  const session = store.sessionRef;
  const generation = store.publicSnapshot?.generation;
  if (!session || generation === undefined) return undefined;
  const reference = { ...session };
  return (request) => store.readResultPage(reference, generation, request);
});
const outParams = computed(() => store.status?.outParams ?? []);
const returnValue = computed(() => store.status?.returnValue ?? null);

interface OutcomeRow {
  key: string;
  name: string;
  mode: string;
  type: string;
  value: string | null;
  state?: string;
  error?: unknown;
  resultRef?: RoutineResultReference;
  cursorPreview?: PlDebugCursorPreview;
}

const rows = computed<OutcomeRow[]>(() => {
  const collected: OutcomeRow[] = outParams.value.map((param, index) => ({
    key: `param-${index}-${param.name}`,
    name: param.name,
    mode: param.mode,
    type: param.type,
    value: param.value,
    state: param.state,
    error: param.error,
    resultRef: param.resultRef,
    cursorPreview: param.cursorPreview,
  }));
  const returned = returnValue.value;
  if (returned) {
    collected.push({
      key: "return",
      name: t("plDebug.outcome.returnLabel"),
      // DBMS_DEBUG has no mode for a return value; the column stays readable.
      mode: "RETURN",
      type: returned.type ?? "",
      value: returned.value ?? null,
      state: returned.state,
      error: returned.error,
      resultRef: returned.resultRef,
      cursorPreview: returned.cursorPreview,
    });
  }
  return collected;
});
</script>

<template>
  <div class="h-full min-h-0 overflow-auto p-2">
    <RoutineResultsView :rows="rows" :result-owner="debugRowsOwner" :read-page="debugRowsReader" :execution-stopped="store.publicSnapshot?.executionStopped === true" />
  </div>
</template>

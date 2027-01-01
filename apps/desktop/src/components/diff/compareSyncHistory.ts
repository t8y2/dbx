import { defineStore } from "pinia";
import { shallowReactive, shallowRef } from "vue";

export const syncStateLabels = {
  running: "multiDbExecute.running",
  pendingCommit: "multiDbExecute.pendingCommit",
  committed: "oceanbasePrimaryKey.committed",
  rolledBack: "multiDbExecute.rolledBack",
  failed: "common.failed",
  unknown: "oceanbasePrimaryKey.unknown",
  done: "common.done",
} as const;

type SyncState = keyof typeof syncStateLabels;

export interface CompareSyncRun {
  id: number;
  kind: "data" | "schema" | "rollback";
  source: string;
  target: string;
  started: number;
  ended?: number;
  state: SyncState;
  processed?: number;
  total?: number;
  failures?: number;
}

// 只在本次会话保留执行摘要，SQL、行值和驱动异常可能包含敏感内容。
export const useCompareSyncHistory = defineStore("compareSyncHistory", () => {
  const runs = shallowRef<CompareSyncRun[]>([]);
  let sequence = 0;
  function start(kind: CompareSyncRun["kind"], endpoints: { source: string; target: string }, total?: number) {
    const run = shallowReactive<CompareSyncRun>({
      id: ++sequence,
      kind,
      source: endpoints.source,
      target: endpoints.target,
      state: "running",
      started: Date.now(),
      total,
      processed: total === undefined ? undefined : 0,
    });
    runs.value = [run, ...runs.value.filter((item, index) => index < 49 || !item.ended)];
    return run;
  }

  function clear() {
    runs.value = runs.value.filter((item) => !item.ended);
  }

  return { runs, start, clear };
});

export function finishSyncRun(run: CompareSyncRun, state: Exclude<SyncState, "running" | "pendingCommit">) {
  run.state = state;
  run.ended = Date.now();
}

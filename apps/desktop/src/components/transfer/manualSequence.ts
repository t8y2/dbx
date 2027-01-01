import type { TransferTask } from "@/types/database";
import type { TransferRequest } from "@/lib/backend/api";

export interface SequenceStep {
  taskId: string;
  approval: string;
  name: string;
  file?: string;
}

export function sequenceRequest(task: TransferTask, id: string): TransferRequest | null {
  const c = task.config;
  const tables = c.objects.TABLE ?? [];
  if (
    !tables.length ||
    c.content !== "dataOnly" ||
    c.mode !== "append" ||
    c.dropTargetBeforeCreate ||
    c.createTargetDatabase ||
    c.oraclePackageDrafts?.length ||
    !c.targetDatabase ||
    !c.sourceDatabase ||
    (c.targetConnectionId === c.sourceConnectionId && c.targetDatabase === c.sourceDatabase) ||
    Object.keys(c.tableFilters ?? {}).length ||
    Object.keys(c.targetTableNames ?? {}).length ||
    c.targetTableNameCase !== "preserve" ||
    Object.entries(c.objects).some(([kind, names]) => kind !== "TABLE" && names?.length)
  )
    return null;
  return {
    transferId: id,
    sourceConnectionId: c.sourceConnectionId,
    sourceDatabase: c.sourceDatabase,
    sourceSchema: c.sourceSchema || c.sourceDatabase,
    sourceCatalog: c.sourceCatalog,
    targetConnectionId: c.targetConnectionId,
    targetDatabase: c.targetDatabase,
    targetSchema: c.targetSchema || c.targetDatabase,
    targetCatalog: c.targetCatalog,
    mode: "append",
    content: "dataOnly",
    tables: [...tables],
    objects: [],
    batchSize: c.batchSize,
    targetTableNameCase: "preserve",
    targetColumnNameCase: c.targetColumnNameCase,
    quoteTargetColumnNames: c.quoteTargetColumnNames,
    transactionPerTable: c.transactionPerTable,
    operationTimeoutSecs: c.operationTimeoutSecs,
    dropTargetBeforeCreate: false,
    dropTargetConfirmed: false,
    createTable: false,
    ownershipPolicy: "preserve",
  };
}

export type SequenceOutcome = "done" | "cancelled" | "changed" | "failed";

export async function runManualSequence(
  steps: readonly SequenceStep[],
  options: {
    current: (step: SequenceStep) => string;
    approve: (step: SequenceStep, index: number) => Promise<boolean>;
    execute: (step: SequenceStep) => Promise<SequenceOutcome>;
    stopped: () => boolean;
  },
) {
  const snapshot = steps.map((step) => ({ ...step }));
  let completed = 0;
  try {
    for (const step of snapshot) {
      if (options.stopped()) return { completed, status: "cancelled" };
      if (!step.approval || options.current(step) !== step.approval) return { completed, status: "changed" };
      if (!(await options.approve(step, completed)) || options.stopped()) return { completed, status: "cancelled" };
      if (options.current(step) !== step.approval) return { completed, status: "changed" };
      const status = await options.execute(step);
      if (status !== "done") return { completed, status };
      completed++;
    }
    return { completed, status: "done" };
  } catch (reason) {
    // A thrown read/transport error must not put successful append steps back on the queue.
    return { completed, status: "failed", error: String(reason) };
  }
}

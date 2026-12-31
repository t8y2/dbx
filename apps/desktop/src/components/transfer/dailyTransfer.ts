import type { TransferRequest } from "@/lib/backend/api";
import type { TransferTaskConfig } from "@/types/database";

export function nextLocalTransfer(time: string, now = new Date()) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const [hours, minutes] = time.split(":").map(Number);
  // Construct each day independently. A nonexistent spring-forward hour may
  // normalize on that date, but must not shift the schedule on the next day.
  const at = (day: number) => new Date(now.getFullYear(), now.getMonth(), day, hours, minutes);
  const today = at(now.getDate());
  return today > now ? today : at(now.getDate() + 1);
}

// Only data-only, non-destructive tasks can be approved for unattended runs.
// Never carry a saved DDL approval or SQL filter into a scheduled transfer.
export function scheduledAppend(c: TransferTaskConfig, id: string): TransferRequest | null {
  const tables = c.objects.TABLE ?? [];
  if (
    !tables.length ||
    c.createTargetDatabase ||
    c.content !== "dataOnly" ||
    c.mode !== "append" ||
    c.dropTargetBeforeCreate ||
    c.oraclePackageDrafts?.length ||
    Object.keys(c.tableFilters ?? {}).length ||
    Object.keys(c.targetTableNames ?? {}).length ||
    c.targetTableNameCase !== "preserve" ||
    !c.sourceDatabase ||
    !c.targetDatabase ||
    (c.sourceConnectionId === c.targetConnectionId && c.sourceDatabase === c.targetDatabase) ||
    new Set(tables.map((t) => t.toLowerCase())).size !== tables.length ||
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
    tables: [...tables],
    objects: [],
    createTable: false,
    mode: "append",
    content: "dataOnly",
    dropTargetBeforeCreate: false,
    dropTargetConfirmed: false,
    batchSize: c.batchSize,
    quoteTargetColumnNames: c.quoteTargetColumnNames,
    targetTableNameCase: "preserve",
    targetColumnNameCase: c.targetColumnNameCase,
    transactionPerTable: c.transactionPerTable,
    operationTimeoutSecs: c.operationTimeoutSecs,
    ownershipPolicy: "preserve",
  };
}

export type DailyPlan = { enabled: boolean; time: string; approved: string; next: number; running: boolean; status: string; details: string; last: number };
export async function tickTransfer(plan: DailyPlan, now: number, current: () => string, run: () => Promise<string>) {
  if (!plan.enabled) return;
  if (!plan.approved || current() !== plan.approved) {
    plan.enabled = false;
    plan.status = "changed";
    return;
  }
  if (now < plan.next) return;
  const due = plan.next;
  const next = nextLocalTransfer(plan.time, new Date(now));
  if (!next) {
    plan.enabled = false;
    plan.status = "changed";
    return;
  }
  plan.next = next.getTime();
  if (plan.running) {
    plan.status = "busy";
    return;
  }
  // Tolerate background throttling without replaying an old append after a long sleep.
  if (now - due >= 15 * 60_000) {
    plan.status = "missed";
    return;
  }
  plan.running = true;
  plan.status = "running";
  plan.details = "";
  plan.last = now;
  try {
    const result = await run();
    if (plan.enabled || current() === plan.approved || result === "changed") plan.status = result;
  } catch (error) {
    if (plan.enabled || current() === plan.approved) plan.status = "failed";
    plan.details = String(error);
  } finally {
    plan.running = false;
  }
}

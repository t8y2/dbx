import { shallowReactive, toRaw } from "vue";
import { uuid } from "@/lib/common/utils";
import { useHistoryStore } from "@/stores/historyStore";
import type { HistoryEntry } from "@/lib/backend/api";
import type { QueryTab } from "@/types/database";

interface TransactionHistory {
  session: string;
  target: string;
  connection_id: string;
  connection_name: string;
  database: string;
  count: number;
  statements: string[];
}

// View-only data. Never serialize a backend session handle or SQL previews
// into saved workspaces. History remains authoritative for full statement text.
const transactions = shallowReactive(new WeakMap<QueryTab, TransactionHistory>());
const maxPreviews = 100;
const previewLength = 2000;

export function transactionHistory(tab: QueryTab) {
  if (tab.mode !== "query" || tab.autoCommit !== false || !tab.txnSessionId) return;
  const group = transactions.get(toRaw(tab));
  return group?.session === tab.txnSessionId ? group : undefined;
}

export function recordTransactionSql(tab: QueryTab, resultTab: QueryTab, connectionName: string, statements: { sql: string }[]) {
  const session = tab.txnSessionId;
  if (tab.mode !== "query" || tab.autoCommit !== false || !session || !statements.length) return;
  const results = resultTab.results?.length ? resultTab.results : resultTab.result ? [resultTab.result] : [];
  // Only count requests dispatched to this exact manual session. Stale
  // completions, client rejections and commands with no SQL stay ungrouped.
  if (!results.some((r) => r.manual_transaction_session_id === session && !r.manual_transaction_no_statement)) return;
  const failure = results.find((r) => r.execution_error);
  if (failure) {
    if (failure.statement_index == null || failure.statement_index < 0) return;
    statements = statements.slice(0, failure.statement_index + 1);
  }
  let group = transactionHistory(tab);
  if (!group) {
    group = shallowReactive({
      session,
      target: "Tx:" + uuid(),
      connection_id: tab.connectionId,
      connection_name: connectionName,
      database: tab.database,
      count: 0,
      statements: shallowReactive<string[]>([]),
    });
    transactions.set(toRaw(tab), group);
  }
  group.count += statements.length;
  for (const { sql } of statements.slice(-maxPreviews)) {
    group.statements.push(sql.length > previewLength ? sql.slice(0, previewLength) + "…" : sql);
  }
  group.statements.splice(0, Math.max(0, group.statements.length - maxPreviews));
  // Existing search indexes 'target' on desktop and web.
  return { target: group.target };
}

// The server confirms a finish separately from query execution. Append a
// searchable receipt instead of rewriting (or resurrecting deleted) SQL rows.
// Capture before rollback detaches the tab, even when a replacement opens.
export function captureTransactionFinish(tab: QueryTab, session: string) {
  const group = transactionHistory(tab);
  if (!group || group.session !== session) return;
  const { target, connection_id, connection_name, database } = group;
  const started = Date.now();
  return (operation: "COMMIT" | "ROLLBACK") => {
    if (transactions.get(toRaw(tab)) === group) transactions.delete(toRaw(tab));
    const receipt: Omit<HistoryEntry, "id" | "executed_at"> = {
      connection_id,
      connection_name,
      database,
      target,
      operation,
      sql: "-- " + operation + " " + target,
      activity_kind: "query",
      success: true,
      execution_time_ms: Math.max(0, Date.now() - started),
    };
    void saveReceipt(receipt).catch((error) => console.warn("[DBX][history:transaction]", error));
  };
}

async function saveReceipt(receipt: Omit<HistoryEntry, "id" | "executed_at">) {
  await useHistoryStore().add(receipt);
}

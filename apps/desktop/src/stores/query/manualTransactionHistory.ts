import { shallowReactive, toRaw } from "vue";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import { uuid } from "@/lib/common/utils";
import { useHistoryStore } from "@/stores/historyStore";
import type { HistoryEntry } from "@/lib/backend/api";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import type { DatabaseType, QueryTab } from "@/types/database";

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

function explicitFinish(sql: string, dialect: string) {
  if (!/\b(?:commit|rollback|end|abort)\b/i.test(sql)) return;
  const command = tokenizeSqlSemantic(sql, dialect)
    .filter((t) => t.kind !== "comment")
    .map((t) => t.normalized)
    .join(" ");
  // ROLLBACK TO [SAVEPOINT] and Oracle FORCE leave the current transaction open.
  if (dialect === "oracle" && /^commit(?: work)? (?:comment .+|write(?: .+)?)(?: ;)?$/s.test(command)) return "COMMIT";
  const match = /^(commit|rollback|end|abort)(?: (?:work|transaction|tran))?(?: and (?:no )?chain)?(?: (?:no )?release)?(?: ;)?$/.exec(command);
  if (!match) return;
  if ((match[1] === "end" || match[1] === "abort") && dialect !== "postgres") return;
  return match[1] === "commit" || match[1] === "end" ? "COMMIT" : "ROLLBACK";
}

export function recordTransactionSql(tab: QueryTab, resultTab: QueryTab, connectionName: string, statements: { sql: string; from?: number }[], databaseType: DatabaseType = "mysql") {
  if (tab.mode !== "query" || tab.autoCommit !== false || !statements.length) return;
  const results = resultTab.results?.length ? resultTab.results : resultTab.result ? [resultTab.result] : [];
  const failure = results.find((r) => r.execution_error);
  // queryStore detaches the session before publishing an ended batch. Only
  // recover the server-tagged handle from that batch, never a stale live result.
  const ended = failure?.manual_transaction_session_ended === true;
  const session = tab.txnSessionId ?? (ended ? failure.manual_transaction_session_id : undefined);
  if (!session || (ended && failure.manual_transaction_session_id !== session)) return;
  if (!results.some((r) => r.manual_transaction_session_id === session && !r.manual_transaction_no_statement)) return;
  if (failure) {
    const failedIndex = failure.statement_index ?? (statements.length === 1 ? 0 : -1);
    if (!Number.isInteger(failedIndex) || failedIndex < 0 || failedIndex >= statements.length) return;
    statements = statements.slice(0, failedIndex + 1);
  }
  const key = toRaw(tab);
  let group = transactions.get(key);
  if (group && group.session !== session) {
    if (!tab.txnSessionId) return;
    group = undefined;
  }
  const dialect = resolveSqlDialectId({ databaseType });
  const boundaries: { target: string; end: number }[] = [];
  let target: string | undefined;
  for (const [index, statement] of statements.entries()) {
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
      transactions.set(key, group);
    }
    target = group.target;
    group.count++;
    const { sql } = statement;
    group.statements.push(sql.length > previewLength ? sql.slice(0, previewLength) + "…" : sql);
    if (group.statements.length > maxPreviews) group.statements.shift();
    const last = index === statements.length - 1;
    const finish = last && failure ? undefined : explicitFinish(sql, dialect);
    if (finish || (last && ended)) {
      const end = statements[index + 1]?.from;
      if (end !== undefined) boundaries.push({ target, end });
      transactions.delete(key);
      // A detached handle alone never proves the server rolled back.
      if (finish) receiptFor(group)(finish);
      else if (failure?.error?.transactionOutcome === "rolled_back") receiptFor(group)("ROLLBACK");
      group = undefined;
    }
  }
  if (target) return { target, boundaries };
}

// The server confirms a finish separately from query execution. Append a
// searchable receipt instead of rewriting (or resurrecting deleted) SQL rows.
// Capture before rollback detaches the tab, even when a replacement opens.
export function captureTransactionFinish(tab: QueryTab, session: string) {
  const group = transactionHistory(tab);
  if (!group || group.session !== session) return;
  const receipt = receiptFor(group);
  return (operation: "COMMIT" | "ROLLBACK") => {
    if (transactions.get(toRaw(tab)) === group) transactions.delete(toRaw(tab));
    receipt(operation);
  };
}

function receiptFor(group: TransactionHistory) {
  const { target, connection_id, connection_name, database } = group;
  const started = Date.now();
  return (operation: "COMMIT" | "ROLLBACK") => {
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

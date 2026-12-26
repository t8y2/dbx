import { sqlOnCommitDropTableNames, sqlTableDdlInvalidationNames, sqlTemporaryTableDdlChanges, sqlTransactionBoundary } from "@/lib/sql/sqlMetadataRefresh";

const pendingOnCommitDropTables = new Map<string, Set<string>>();
const pendingTransactionalTempTables = new Map<string, Set<string>>();
const sessionTempTables = new Map<string, Map<string, string>>();
const openTransactions = new Map<string, boolean>();

function sessionKey(connectionId: string, clientSessionId?: string | null): string {
  return `${connectionId}:${clientSessionId?.trim() || "_"}`;
}

function addNames(store: Map<string, Set<string>>, key: string, names: string[]) {
  if (names.length === 0) return;
  const pending = store.get(key) ?? new Set<string>();
  for (const name of names) pending.add(name);
  store.set(key, pending);
}

function takeNames(store: Map<string, Set<string>>, key: string): string[] {
  const pending = store.get(key);
  store.delete(key);
  return pending ? [...pending] : [];
}

export function rememberOnCommitDropTables(connectionId: string, clientSessionId: string | undefined, sql: string): string[] {
  const names = sqlOnCommitDropTableNames(sql);
  addNames(pendingOnCommitDropTables, sessionKey(connectionId, clientSessionId), names);
  return names;
}

export function takeOnCommitDropTables(connectionId: string, clientSessionId?: string | null, kind: "commit" | "rollback" = "commit"): string[] {
  const key = sessionKey(connectionId, clientSessionId);
  openTransactions.delete(key);
  const dropped = takeNames(pendingOnCommitDropTables, key);
  const transactional = takeNames(pendingTransactionalTempTables, key);
  const removed = kind === "rollback" ? [...new Set([...dropped, ...transactional])] : dropped;
  forgetSessionTempTables(key, removed);
  return removed;
}

export function pendingOnCommitDropTableNames(connectionId: string, clientSessionId?: string | null): string[] {
  return [...(pendingOnCommitDropTables.get(sessionKey(connectionId, clientSessionId)) ?? [])];
}

function splitStatements(sql: string): string[] {
  return sql
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/**
 * Tables whose completion cache must be dropped after a successful statement.
 * CREATE/DROP names are always included. ON COMMIT DROP tables stay pending
 * until COMMIT/ROLLBACK. Other temp tables created in an open transaction are
 * invalidated on ROLLBACK.
 */
export function completionInvalidationNamesAfterSql(options: { connectionId: string; clientSessionId?: string | null; sql: string; ddlNames: string[]; transactionStillOpen: boolean }): string[] {
  const key = sessionKey(options.connectionId, options.clientSessionId);
  let open = openTransactions.get(key) ?? options.transactionStillOpen;
  const names = new Set(options.ddlNames);
  let ended: "commit" | "rollback" | undefined;

  for (const statement of splitStatements(options.sql)) {
    const boundary = sqlTransactionBoundary(statement);
    if (boundary?.action === "begin") {
      open = true;
      continue;
    }
    if (boundary?.action === "commit" || boundary?.action === "rollback") {
      ended = boundary.action;
      open = boundary.open;
      continue;
    }
    if (/^rollback\s+to\b/i.test(statement)) {
      ended = "rollback";
      continue;
    }
    const created = sqlTableDdlInvalidationNames(statement);
    if (open) addNames(pendingTransactionalTempTables, key, created);
    addNames(pendingOnCommitDropTables, key, sqlOnCommitDropTableNames(statement));
  }

  openTransactions.set(key, open);
  const removed: string[] = [];
  if (ended === "rollback") {
    removed.push(...takeNames(pendingTransactionalTempTables, key), ...takeNames(pendingOnCommitDropTables, key));
  } else if (ended === "commit" || !open) {
    takeNames(pendingTransactionalTempTables, key);
    removed.push(...takeNames(pendingOnCommitDropTables, key));
  }
  for (const name of removed) names.add(name);
  forgetSessionTempTables(key, removed);
  if (!open) openTransactions.delete(key);
  return [...names];
}

function forgetSessionTempTables(key: string, names: string[]) {
  const tables = sessionTempTables.get(key);
  if (!tables) return;
  for (const name of names) tables.delete(name.toLowerCase());
  if (tables.size === 0) sessionTempTables.delete(key);
}

export function rememberSessionTempTablesAfterSql(connectionId: string, clientSessionId: string | undefined, sql: string): string[] {
  const key = sessionKey(connectionId, clientSessionId);
  const tables = sessionTempTables.get(key) ?? new Map<string, string>();
  for (const change of sqlTemporaryTableDdlChanges(sql)) {
    if (change.action === "drop") tables.delete(change.name.toLowerCase());
    else tables.set(change.name.toLowerCase(), change.name);
  }
  if (tables.size > 0) sessionTempTables.set(key, tables);
  else sessionTempTables.delete(key);
  return [...tables.values()];
}

export function sessionTempTableNames(connectionId: string, clientSessionId?: string | null): string[] {
  return [...(sessionTempTables.get(sessionKey(connectionId, clientSessionId))?.values() ?? [])];
}

export function isSessionTempTable(connectionId: string, clientSessionId: string | null | undefined, table: string): boolean {
  return sessionTempTables.get(sessionKey(connectionId, clientSessionId))?.has(table.toLowerCase()) ?? false;
}

/** Temp tables die with their session; omit the session to clear every session on the connection. */
export function clearSessionTempTables(connectionId: string, clientSessionId?: string | null) {
  if (clientSessionId != null) {
    sessionTempTables.delete(sessionKey(connectionId, clientSessionId));
    return;
  }
  for (const key of sessionTempTables.keys()) {
    if (key.startsWith(`${connectionId}:`)) sessionTempTables.delete(key);
  }
}

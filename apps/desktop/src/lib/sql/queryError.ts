import type { BackendError } from "@/lib/backend/errorUtils";

const QUERY_TIMEOUT_STAGES = new Set(["execute", "fetch"]);
const CONNECTION_TIMEOUT_STAGES = new Set(["connect", "connection"]);

export function isConnectionTimeoutErrorMessage(message: string, backendError?: BackendError): boolean {
  if (backendError?.messageKey === "backendErrors.jdbc.operationTimedOut") {
    const stage = String(backendError.messageParams.stage ?? "").toLowerCase();
    return CONNECTION_TIMEOUT_STAGES.has(stage);
  }

  const lower = message.toLowerCase();
  if (/\btimeout occurred while creating a new object\b/.test(lower)) return true;
  if (/\b(?:pool\s+checkout|checkout|metadata|loading|health check|cancel request)\b/.test(lower)) return false;
  if (/\b(?:connection|connect|handshake)\b[\s\S]{0,80}\b(?:timed out|timeout expired|timeout exceeded|time-out)\b/.test(lower)) return true;
  return /\b(?:timed out|timeout expired|timeout exceeded|time-out)\b[\s\S]{0,80}\b(?:connection attempt|connect|handshake)\b/.test(lower);
}

export function isQueryTimeoutErrorMessage(message: string, backendError?: BackendError): boolean {
  if (backendError?.messageKey === "backendErrors.jdbc.operationTimedOut") {
    const stage = String(backendError.messageParams.stage ?? "").toLowerCase();
    return QUERY_TIMEOUT_STAGES.has(stage);
  }
  const lower = message.toLowerCase();
  if (lower.includes("query timed out") || lower.includes("查询超时") || lower.includes("查詢逾時") || lower.includes("请求执行超时") || lower.includes("請求執行逾時")) return true;
  // Agent RPC client-side timeout (tokio::time::timeout in agent_driver.rs). This is the
  // fallback when JDBC setQueryTimeout never fires (unsupported/unresponsive driver), so the
  // backend already treats it as a query timeout (is_agent_rpc_timeout_error in query.rs) —
  // surface the same action here to stay consistent with the backend. Connection and other
  // infrastructure stages must be excluded first because their messages can share this prefix.
  const agentTimeout = /\bagent rpc call timed out(?: at ([a-z_]+))?\b/.exec(lower);
  if (agentTimeout) {
    const stage = agentTimeout[1];
    return stage === undefined || QUERY_TIMEOUT_STAGES.has(stage);
  }
  if (/\b(?:canceling|cancelling|canceled|cancelled)\b[\s\S]{0,80}\bstatement\b[\s\S]{0,80}\btimeout\b/.test(lower)) return true;
  if (/\b(?:connection|connect|pool|checkout|metadata|loading|health check|cancel request|ssh|tunnel)\b/.test(lower)) return false;
  return (
    /\b(?:query|statement|sql|execution|execute|executing)\b[\s\S]{0,80}\b(?:timed out|timeout expired|timeout exceeded|time-out)\b/.test(lower) ||
    /\b(?:timed out|timeout expired|timeout exceeded|time-out)\b[\s\S]{0,80}\b(?:query|statement|sql|execution|execute|executing)\b/.test(lower) ||
    /\bquery\b[\s\S]{0,80}\bexceeded\b[\s\S]{0,80}\b(?:execution\s+)?time\b/.test(lower)
  );
}

// The DBX envelope uses a generic SQL error code. Native MySQL keeps the
// server number in the detail even when the rest of the error is localized.
export function isMysqlCollationError(message: string, backendError?: BackendError): boolean {
  return /\bERROR\s+(?:1267|1270|1271)\b(?:\s*\(HY000\))?\s*:/i.test(backendError?.detail || message);
}

// 只解释驱动返回的首个错误，避免把 SQL 文本或后续调用栈中的错误号当成原因。
export function oracleQueryErrorHint(message: string, summaries: readonly string[] = []) {
  const start = summaries.find((summary) => message.startsWith(summary))?.length ?? 0;
  const title = /^(?:Agent RPC error \(-?\d+\):\s*)?(?:java\.sql\.SQL\w*Exception:\s*)?(ORA-\d{5})[:：]/.exec(message.slice(start, start + 256).trimStart())?.[1];
  switch (title) {
    case "ORA-00955":
      return { title, messageKey: "editor.oracleNameInUse" };
    case "ORA-00942":
      return { title, messageKey: "editor.oracleMissingTable" };
    case "ORA-00904":
      return { title, messageKey: "editor.oracleInvalidIdentifier" };
    case "ORA-00001":
      return { title, messageKey: "editor.oracleDuplicateKey" };
    default:
      return undefined;
  }
}

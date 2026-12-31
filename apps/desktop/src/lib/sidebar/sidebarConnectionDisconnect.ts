import { runSidebarConnectionBatch } from "./sidebarConnectionBatch";

export interface SidebarConnectionDisconnectFailure {
  connectionId: string;
  error: unknown;
}

export interface SidebarConnectionDisconnectResult {
  succeeded: number;
  failed: number;
  firstError?: unknown;
  failures: SidebarConnectionDisconnectFailure[];
}

/** “名称: 错误”列表，供批量断开后逐条展示失败原因。 */
export function sidebarDisconnectFailureDetail(failures: readonly SidebarConnectionDisconnectFailure[], nameOf: (connectionId: string) => string): string {
  return failures.map(({ connectionId, error }) => `${nameOf(connectionId)}: ${error instanceof Error ? error.message : String(error)}`).join("; ");
}

export interface SidebarDisconnectToast {
  key: string;
  values: Record<string, number | string>;
  timeout: number;
}

/** 批量断开的提示文案：全部成功只报数量，部分/全部失败逐条列出失败连接与原因。 */
export function sidebarDisconnectToast(result: SidebarConnectionDisconnectResult, requestedCount: number, nameOf: (connectionId: string) => string): SidebarDisconnectToast {
  if (!result.failed) {
    return requestedCount > 1 ? { key: "connection.disconnectedSelected", values: { count: requestedCount }, timeout: 2000 } : { key: "connection.disconnected", values: {}, timeout: 2000 };
  }
  const failures = sidebarDisconnectFailureDetail(result.failures, nameOf);
  if (result.succeeded > 0) {
    return { key: "connection.disconnectSelectedPartialFailures", values: { succeeded: result.succeeded, failed: result.failed, failures }, timeout: 6000 };
  }
  return { key: "connection.disconnectAllFailed", values: { failures }, timeout: 6000 };
}

export async function disconnectSidebarConnections(connectionIds: readonly string[], disconnect: (connectionId: string) => Promise<unknown>): Promise<SidebarConnectionDisconnectResult> {
  const results = await runSidebarConnectionBatch(connectionIds, disconnect, "contextMenu.closeConnection");
  const failures: SidebarConnectionDisconnectFailure[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") failures.push({ connectionId: connectionIds[index], error: result.reason });
  });

  return {
    succeeded: results.length - failures.length,
    failed: failures.length,
    firstError: failures[0]?.error,
    failures,
  };
}

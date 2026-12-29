export interface ConnectionGroupConnectionCounts {
  connected: number;
  total: number;
}

/**
 * Counts the connections of a sidebar group (including nested subgroups).
 * `connectionIds` is the group's connection id list, `connectedIds` the ids
 * currently held by an open connection pool, so the label can read "1/5".
 */
export function connectionGroupConnectionCounts(connectionIds: readonly string[], connectedIds: ReadonlySet<string>): ConnectionGroupConnectionCounts {
  const uniqueIds = new Set(connectionIds);
  let connected = 0;
  for (const connectionId of uniqueIds) {
    if (connectedIds.has(connectionId)) connected += 1;
  }
  return { connected, total: uniqueIds.size };
}

export function connectionGroupCountLabel(counts: ConnectionGroupConnectionCounts): string {
  return `${counts.connected}/${counts.total}`;
}

/** 分组行徽标文案：仅分组行且开关开启时返回 connected/total，其余情况不渲染。 */
export function sidebarGroupConnectionCountLabel(nodeType: string, enabled: boolean, connectionIds: readonly string[], connectedIds: ReadonlySet<string>): string | undefined {
  if (nodeType !== "connection-group" || !enabled) return undefined;
  return connectionGroupCountLabel(connectionGroupConnectionCounts(connectionIds, connectedIds));
}

/** 分组批量断开目标：跳过未连接的连接并去重，保持分组内的展示顺序。 */
export function connectionGroupDisconnectTargets(connectionIds: readonly string[], connectedIds: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const connectionId of connectionIds) {
    if (seen.has(connectionId) || !connectedIds.has(connectionId)) continue;
    seen.add(connectionId);
    targets.push(connectionId);
  }
  return targets;
}

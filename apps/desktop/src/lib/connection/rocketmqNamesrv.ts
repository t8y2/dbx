const ROCKETMQ_NAMESRV_SEPARATOR = /[\s,;，；]+/u;

function isValidNamesrvServer(server: string): boolean {
  // 驱动按主机和端口拆分原文，URL 解析器会忽略空的查询、片段和用户信息。
  if (/[/?#@\\]/.test(server)) return false;
  try {
    const parsed = new URL(`rocketmq://${server}`);
    return !!parsed.hostname && Number(parsed.port) > 0;
  } catch {
    return false;
  }
}

export function inspectRocketmqNamesrvAddr(value: string) {
  const servers = value.split(ROCKETMQ_NAMESRV_SEPARATOR).filter(Boolean);
  const invalidIndex = servers.findIndex((server) => !isValidNamesrvServer(server));
  return { servers, invalidIndex };
}

export function normalizeRocketmqNamesrvAddr(value: string): string {
  const { servers, invalidIndex } = inspectRocketmqNamesrvAddr(value);
  if (!servers.length) throw new Error("RocketMQ NameServer address is required");
  if (invalidIndex >= 0) {
    if (servers[invalidIndex]!.includes("://")) {
      throw new Error("RocketMQ NameServer addresses must be host:port values without a URL scheme");
    }
    throw new Error("RocketMQ NameServer addresses are invalid");
  }
  return servers.join(";");
}

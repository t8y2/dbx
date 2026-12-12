/**
 * 深链/凭据更新路径的诊断日志。
 *
 * 堡垒机把一次性令牌放在 user 字段里，日志里绝不能出现原文；只输出稳定的短哈希，
 * 用来判断“保存的连接”和“实际发起连接的配置”用的是不是同一份凭据。
 */
const TAG = "[DBX][deep-link]";

export function credentialTag(value: string | undefined | null): string {
  if (!value) return "<empty>";
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function deepLinkLog(event: string, fields: Record<string, unknown>): void {
  console.info(TAG, event, {
    at: new Date().toISOString(),
    ...fields,
  });
}

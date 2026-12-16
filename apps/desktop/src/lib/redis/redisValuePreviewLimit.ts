// 默认预览上限从 64 KiB 提高到 1 MiB：Redis 字符串值（缓存内容等）常超过
// 64 KiB，旧默认会让长值默认被截断、界面上显示不全（issue #16236）。1 MiB
// 覆盖绝大多数长字符串，同时仍保留上限保护，避免一次性把超大值拉进 IPC。
export const REDIS_VALUE_PREVIEW_LIMIT_KIB_DEFAULT = 1024;
export const REDIS_VALUE_PREVIEW_LIMIT_KIB_MIN = 1;
export const REDIS_VALUE_PREVIEW_LIMIT_KIB_MAX = 65_536;
export const REDIS_VALUE_PREVIEW_LIMIT_KIB_OPTIONS = [64, 256, 1024, 4096, 16_384, 65_536] as const;

export function normalizeRedisValuePreviewLimitKiB(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return REDIS_VALUE_PREVIEW_LIMIT_KIB_DEFAULT;
  return Math.min(REDIS_VALUE_PREVIEW_LIMIT_KIB_MAX, Math.max(REDIS_VALUE_PREVIEW_LIMIT_KIB_MIN, Math.round(value)));
}

export function redisValuePreviewLimitBytes(value: unknown): number {
  return normalizeRedisValuePreviewLimitKiB(value) * 1024;
}

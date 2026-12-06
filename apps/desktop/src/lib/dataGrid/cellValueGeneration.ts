import { uuid } from "@/lib/common/utils";

export type CellValueGenerationKind = "empty" | "null" | "datetime" | "datetime-ms" | "date" | "timestamp-seconds" | "timestamp-ms" | "uuid" | "uuid-v7" | "uuid-compact" | "uuid-v7-compact" | "increment" | "snowflake";

export interface SnowflakeIdGenerator {
  next(nowMs?: number): string;
}

const SNOWFLAKE_EPOCH_MS = 1_609_459_200_000;
const SNOWFLAKE_MAX_SEQUENCE = 4095n;

export function createSnowflakeIdGenerator(options: { workerId?: number; now?: () => number } = {}): SnowflakeIdGenerator {
  const workerId = options.workerId ?? Math.floor(Math.random() * 1024);
  if (!Number.isInteger(workerId) || workerId < 0 || workerId > 1023) throw new RangeError("Snowflake workerId must be between 0 and 1023");

  const now = options.now ?? Date.now;
  let lastTimestampMs = -1;
  let sequence = 0n;

  return {
    next(nowMs = now()) {
      let timestampMs = Math.max(Math.trunc(nowMs), SNOWFLAKE_EPOCH_MS);
      if (timestampMs < lastTimestampMs) timestampMs = lastTimestampMs;
      if (timestampMs === lastTimestampMs) {
        sequence += 1n;
        if (sequence > SNOWFLAKE_MAX_SEQUENCE) {
          timestampMs += 1;
          sequence = 0n;
        }
      } else {
        sequence = 0n;
      }
      lastTimestampMs = timestampMs;
      return (((BigInt(timestampMs) - BigInt(SNOWFLAKE_EPOCH_MS)) << 22n) | (BigInt(workerId) << 12n) | sequence).toString();
    },
  };
}

const defaultSnowflakeIdGenerator = createSnowflakeIdGenerator();

export interface CellValueGenerationOptions {
  now?: Date;
  startValue?: bigint;
  padLength?: number;
  prefix?: string;
  suffix?: string;
  uuidFactory?: () => string;
  snowflakeGenerator?: SnowflakeIdGenerator;
}

export function generateCellValues(kind: CellValueGenerationKind, count: number, options: CellValueGenerationOptions = {}): Array<string | null> {
  const size = Math.max(0, Math.trunc(count));
  const now = options.now ?? new Date();
  const uuidFactory = options.uuidFactory ?? uuid;
  const snowflakeGenerator = options.snowflakeGenerator ?? defaultSnowflakeIdGenerator;

  return Array.from({ length: size }, (_, index) => {
    if (kind === "null") return null;
    if (kind === "empty") return "";
    if (kind === "datetime") return localDateTimeText(now);
    if (kind === "datetime-ms") return localDateTimeMillisecondText(now);
    if (kind === "date") return localDateText(now);
    if (kind === "timestamp-seconds") return Math.floor(now.getTime() / 1000).toString();
    if (kind === "timestamp-ms") return now.getTime().toString();
    // Issue #16036: 32-hex columns (MySQL CHAR(32), legacy IDs) reuse the canonical UUID,
    // so the compact variants only change the output format and keep v7 time ordering intact.
    if (kind === "uuid" || kind === "uuid-compact") {
      const value = uuidFactory();
      return kind === "uuid-compact" ? compactUuid(value) : value;
    }
    if (kind === "uuid-v7" || kind === "uuid-v7-compact") {
      // RFC 9562: 48-bit Unix milliseconds, version 7, then 74 random bits and the UUID variant.
      // A v4 UUID already supplies the random bits and variant in the same positions.
      const timestamp = now.getTime().toString(16).padStart(12, "0");
      const value = `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${uuidFactory().slice(15)}`;
      return kind === "uuid-v7-compact" ? compactUuid(value) : value;
    }
    if (kind === "increment") {
      const num = (options.startValue ?? 1n) + BigInt(index);
      const isNegative = num < 0n;
      const absStr = (isNegative ? -num : num).toString();
      const rawPad = options.padLength;
      const padLength = typeof rawPad === "number" && Number.isFinite(rawPad) && rawPad > 0 ? Math.min(Math.trunc(rawPad), 64) : 0;
      const padded = padLength > 0 ? absStr.padStart(padLength, "0") : absStr;
      const numStr = isNegative ? `-${padded}` : padded;
      const prefix = options.prefix ?? "";
      const suffix = options.suffix ?? "";
      return `${prefix}${numStr}${suffix}`;
    }
    return snowflakeGenerator.next(now.getTime());
  });
}

function compactUuid(value: string): string {
  return value.replace(/-/g, "").toLowerCase();
}

function padDatePart(value: number): string {
  return String(value).padStart(2, "0");
}

function localDateTimeText(date: Date): string {
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())} ${padDatePart(date.getHours())}:${padDatePart(date.getMinutes())}:${padDatePart(date.getSeconds())}`;
}

/**
 * 带毫秒的本地日期时间文本（issue #11602），例如 2026-07-16 09:08:07.123。
 * 毫秒固定补足 3 位，避免 7 毫秒被写成 .7 而与存量数据的 3 位格式不一致。
 */
function localDateTimeMillisecondText(date: Date): string {
  return `${localDateTimeText(date)}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function localDateText(date: Date): string {
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())}`;
}

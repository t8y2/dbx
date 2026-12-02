import type { RedisValue } from "@/lib/backend/api";
import { escapeCsvField } from "@/lib/export/csvQuoteMode";
import { isRedisBlob, redisBlobRawText } from "./redisValuePresentation";

function csvCell(input: unknown): string {
  const value = input === null || input === undefined ? "" : isRedisBlob(input) ? redisBlobRawText(input) : typeof input === "string" ? input : (JSON.stringify(input) ?? "");
  const text = /^[\t\r\n]|^\s*[=+@＝＋＠－-]/.test(value) ? "'" + value : value;
  return escapeCsvField(text, "all");
}

function csvScore(score: string): string {
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(score) ? escapeCsvField(score, "all") : csvCell(score);
}

function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(",");
}

export function buildRedisKeyCsv(entry: RedisValue): string {
  switch (entry.data.kind) {
    case "hash":
      return ["field,value", ...entry.data.items.map((item) => csvRow([item.field, item.value]))].join("\r\n");
    case "list":
      return ["index,value", ...entry.data.items.map((item) => csvRow([item.index, item.value]))].join("\r\n");
    case "set":
      return ["value", ...entry.data.items.map((item) => csvRow([item.member]))].join("\r\n");
    case "zset":
      return ["member,score", ...entry.data.items.map((item) => [csvCell(item.member), csvScore(item.score)].join(","))].join("\r\n");
    case "stream":
      return ["id,fields", ...entry.data.entries.map((streamEntry) => csvRow([streamEntry.id, streamEntry.fields]))].join("\r\n");
    case "string":
      return ["value", csvRow([entry.data.content])].join("\r\n");
    case "json":
      return ["value", csvRow([entry.data.value])].join("\r\n");
    case "bitmap":
      return ["value", csvRow([entry.data.content])].join("\r\n");
    case "hyperloglog":
      return ["count", csvRow([entry.data.count])].join("\r\n");
    case "unknown":
      return ["type", csvRow([entry.data.redis_type])].join("\r\n");
  }
}

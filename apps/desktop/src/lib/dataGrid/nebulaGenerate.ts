import type { QueryResult } from "@/types/database";
import { quoteNebulaValue } from "@/lib/graph/nebulaGraph";

// Shared across the selected tags and edges for a single generation run.
// Keep only serializable data here: the preview is cloned into a background session.
export interface NebulaVidSequence {
  readonly start: number;
  readonly stringCapacity: number | null;
}

export function nebulaVidSequence(result: Pick<QueryResult, "columns" | "rows">): NebulaVidSequence {
  if (result.rows.length !== 1) throw new Error("Expected one NebulaGraph space for VID lookup");
  const index = result.columns.findIndex((name) => /^vid[ _]?type$/i.test(name.trim()));
  const type = String(result.rows[0]?.[index] ?? "")
    .trim()
    .toUpperCase();
  const start = Math.floor(Math.random() * 2 ** 52);
  if (type === "INT64") return { start, stringCapacity: null };
  const match = /^FIXED_STRING\((\d+)\)$/.exec(type);
  if (!match || !Number(match[1])) throw new Error("Missing or unsupported NebulaGraph VID type");
  // Ten base-36 digits fit in a safe JS integer, even with the largest batch offset.
  const stringCapacity = 36 ** Math.min(10, Number(match[1]));
  return { start: start % stringCapacity, stringCapacity };
}

export function nebulaInsertPlan(sequence: NebulaVidSequence | undefined, tableType: string | undefined, rowCount: number, properties: string[]) {
  if (!sequence) throw new Error("Missing NebulaGraph VID type");
  const { start, stringCapacity } = sequence;
  if (stringCapacity !== null && rowCount > stringCapacity) throw new Error(`NebulaGraph VID length only allows ${stringCapacity} distinct generated IDs`);
  const vid = (index: number) => (stringCapacity === null ? start + index : ((start + index) % stringCapacity).toString(36));
  const label = (name: string, expression: string) => (properties.includes(name) ? expression : name);
  // The Nebula agent exposes tags as tables and edge types as views. Neither
  // DESCRIBE TAG nor DESCRIBE EDGE includes the keys in the property list.
  switch (tableType?.trim().toUpperCase()) {
    case "TABLE":
      return { kind: "VERTEX", keyColumns: [label("VID", "id(vertex)")], keysAt: (i: number) => [vid(i)] };
    case "VIEW":
      return { kind: "EDGE", keyColumns: [label("SRC", "src(edge)"), label("DST", "dst(edge)")], keysAt: (i: number) => [vid(i), vid((i + 1) % rowCount)] };
    default:
      throw new Error("Unknown NebulaGraph tag or edge type");
  }
}

// 预览和流式写入都在创建列生成器时校验类型，避免前几行恰好为 NULL 时延迟到写入中途才报错
export function nebulaPropertyType(dataType?: string) {
  const type = dataType?.trim().toLowerCase() ?? "";
  const fixed = /^fixed_string\s*\(\s*(\d+)\s*\)$/.exec(type);
  if (fixed && Number(fixed[1]) > 0) return { type: "string", limit: { length: Number(fixed[1]), bytes: true } };
  if (/^int(?:8|16|32|64)?$/.test(type)) return { type: "int" };
  if (type === "float" || type === "double") return { type: "float" };
  if (["bool", "date", "time", "datetime", "timestamp", "string"].includes(type)) return { type };
  throw new Error(`Unsupported NebulaGraph property type ${dataType?.trim() || "(unknown)"}`);
}

export function formatNebulaProperty(value: unknown, dataType?: string): string {
  const { type } = nebulaPropertyType(dataType);
  const text = String(value);
  if (type === "bool") {
    if (/^(1|true)$/i.test(text)) return "true";
    if (/^(0|false)$/i.test(text)) return "false";
    throw new Error("Invalid NebulaGraph boolean value");
  }
  if (type === "date") return `date(${JSON.stringify(text.split(/[ T]/)[0])})`;
  if (type === "time") return `time(${JSON.stringify(text)})`;
  if (type === "datetime" || type === "timestamp") return `${type}(${JSON.stringify(text.replace(" ", "T"))})`;
  return quoteNebulaValue(type, text);
}

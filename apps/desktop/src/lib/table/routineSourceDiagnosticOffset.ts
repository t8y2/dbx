import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { ObjectSourceKind } from "@/types/database";

function dictionaryName(token: { kind: string; text: string }) {
  return token.kind === "quoted_identifier" ? token.text.slice(1, -1).replaceAll('""', '"') : token.text.toUpperCase();
}

export function oracleCompilationHeader(sql: string) {
  const tokens = tokenizeSqlSemantic(sql, "oracle").filter((token) => token.kind !== "comment");
  if (tokens[0]?.normalized !== "create") return null;
  let index = 1;
  if (tokens[index]?.normalized === "or" && tokens[index + 1]?.normalized === "replace") index += 2;
  while (["force", "noforce", "editioning", "editionable", "noneditionable"].includes(tokens[index]?.normalized ?? "") || (tokens[index]?.normalized === "no" && tokens[index + 1]?.normalized === "force")) {
    index += tokens[index]?.normalized === "no" ? 2 : 1;
  }
  const unit = tokens[index];
  if (unit?.kind !== "word" || !/^(?:procedure|function|package|type|trigger|view)$/.test(unit.normalized)) return null;
  index++;
  const isBody = ["package", "type"].includes(unit.normalized) && tokens[index]?.normalized === "body";
  if (isBody) index++;
  const first = tokens[index];
  const conditional = first?.normalized === "if" && tokens[index + 1]?.normalized === "not" && tokens[index + 2]?.normalized === "exists";
  if (conditional) index += 3;
  const qualifiedName = tokens[index];
  if (tokens[index + 1]?.text === ".") index += 2;
  const name = tokens[index];
  if (!first || !qualifiedName || !name || !["word", "quoted_identifier"].includes(name.kind) || !["word", "quoted_identifier"].includes(qualifiedName.kind)) return null;
  const objectType = (unit.normalized.toUpperCase() + (isBody ? "_BODY" : "")) as ObjectSourceKind;
  const owner = qualifiedName === name ? undefined : dictionaryName(qualifiedName);
  return { objectType, owner, name: dictionaryName(name), start: unit.span.start, prefixStart: first.span.start, qualifiedStart: qualifiedName.span.start, nameStart: name.span.start, conditional };
}

export function oracleDeclarationDiagnosticOffset(sql: string, message: { line: number; position: number }, detail: string, header = oracleCompilationHeader(sql)): number | null {
  if (!header) return null;
  const body = sql.slice(header.start);
  const raw = routineDiagnosticOffset(body, message);
  // OceanBase retains the owner; Oracle pads it to the same byte width.
  if (!header.conditional) return raw == null ? null : header.start + raw;
  // Some releases omit CREATE-only clauses from the stored declaration. Where
  // candidate positions differ, require the token named by this diagnostic.
  const candidates = new Set<number | null>();
  for (const cut of [header.prefixStart, header.qualifiedStart, header.nameStart]) {
    const prefix = sql.slice(header.start, header.prefixStart);
    const offset = routineDiagnosticOffset(prefix + sql.slice(cut), message);
    candidates.add(offset == null ? null : header.start + offset + (offset >= prefix.length ? cut - header.prefixStart : 0));
  }
  if (candidates.size === 1) return [...candidates][0] ?? null;
  const names = Array.from(detail.matchAll(/["']([^"'\r\n]+)["']/g), (match) => match[1].toUpperCase());
  const matches = tokenizeSqlSemantic(sql, "oracle").filter((token) => candidates.has(token.span.start) && names.includes(token.text.replace(/^"|"$/g, "").toUpperCase()));
  return matches.length === 1 ? matches[0].span.start : null;
}

/** Convert dictionary columns to UTF-16 without accepting a partial encoded character. */
export function routineDiagnosticOffset(source: string, message: { line: number; position: number }, columnUnit: "utf8" | "character" = "utf8"): number | null {
  if (!Number.isInteger(message.line) || !Number.isInteger(message.position) || message.line < 1 || message.position < 1) return null;
  const lines = source.split("\n");
  const line = lines[message.line - 1]?.replace(/\r$/, "");
  if (line === undefined) return null;
  let units = 0;
  let utf16 = 0;
  for (const character of line) {
    if (units >= message.position - 1) break;
    const point = character.codePointAt(0)!;
    units += columnUnit === "character" ? 1 : point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    utf16 += character.length;
  }
  if (units !== message.position - 1) return null;
  return lines.slice(0, message.line - 1).reduce((offset, text) => offset + text.length + 1, 0) + utf16;
}

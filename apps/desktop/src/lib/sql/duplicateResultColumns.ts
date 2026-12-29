import { sqlSemanticDialectFor } from "./semantic/dialect";
import { tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "./semantic/tokens";
import type { SqlSemanticBuildOptions, SqlSemanticToken } from "./semantic/types";
import { isReservedImplicitAlias } from "./sqlAnalysis";
import type { SqlTextRange } from "./sqlStatementRanges";

const projectionEnd = new Set(["from", "into", "where", "group", "having", "window", "qualify", "order", "limit", "offset", "fetch", "union", "except", "intersect", "minus", "for"]);

function columnReference(tokens: SqlSemanticToken[]) {
  return tokens.length % 2 === 1 && tokens.every((token, index) => (index % 2 ? token.text === "." : tokenIsIdentifier(token)));
}

// Only infer labels with a known location. Stars and unaliased expressions
// depend on server metadata and are covered by the result grid instead.
function labelToken(item: SqlSemanticToken[]) {
  const last = item[item.length - 1];
  const previous = item[item.length - 2];
  if (!last || last.closed === false) return;
  if (previous?.normalized === "as" && last.kind === "string" && last.quote === "'") return { ...last, kind: "quoted_identifier" as const };
  if (!tokenIsIdentifier(last)) return;
  if (previous?.normalized === "as" && item.length > 2) return last;
  if (last.kind === "word" && isReservedImplicitAlias(last.text)) return;
  if (columnReference(item)) return last;
  if (!previous || previous.span.end >= last.span.start) return;
  if (previous.text === ")" || previous.normalized === "end" || columnReference(item.slice(0, -1))) return last;
  if (item.length === 2 && (previous.kind === "number" || previous.kind === "string")) return last;
}

export interface DuplicateResultColumn {
  name: string;
  from: number;
  to: number;
}

export function duplicateResultColumns(ranges: readonly SqlTextRange[], options: SqlSemanticBuildOptions): DuplicateResultColumn[] {
  const dialect = sqlSemanticDialectFor(options);
  const duplicates: DuplicateResultColumn[] = [];
  for (const range of ranges) {
    if (!range.sql.includes(",")) continue;
    const tokens = tokenizeSqlSemantic(range.sql, dialect.id, { parameterOptions: options.parameterOptions, mysqlBackslashEscape: dialect.id === "mysql" }).filter((token) => token.depth === 0 && token.kind !== "comment");
    if (tokens[0]?.normalized !== "select" && tokens[0]?.normalized !== "with") continue;
    const select = tokens.findIndex((token) => token.normalized === "select");
    if (select < 0) continue;
    let start = select + 1;
    if (tokens[start]?.normalized === "distinct" || tokens[start]?.normalized === "all") start++;
    if (dialect.id === "sqlserver" && tokens[start]?.normalized === "top") {
      // Nested tokens were filtered above, so TOP (expression) leaves just ().
      let afterTop = start;
      if (tokens[start + 1]?.kind === "number") afterTop += 2;
      else if (tokens[start + 1]?.text === "(" && tokens[start + 2]?.text === ")") afterTop += 3;
      if (afterTop > start) {
        start = afterTop;
        if (tokens[start]?.normalized === "percent") start++;
        if (tokens[start]?.normalized === "with" && tokens[start + 1]?.normalized === "ties") start += 2;
      }
    }
    const seen = new Set<string>();
    for (let i = start; i <= tokens.length; i++) {
      const token = tokens[i];
      const end = !token || token.text === ";" || (token.kind === "word" && projectionEnd.has(token.normalized));
      if (!end && token.text !== ",") continue;
      const label = labelToken(tokens.slice(start, i));
      if (label) {
        const name = dialect.normalizeIdentifier(unquoteSqlSemanticIdentifier(label), label.kind === "quoted_identifier");
        if (seen.has(name)) duplicates.push({ name, from: range.from + label.span.start, to: range.from + label.span.end });
        seen.add(name);
      }
      if (end) break;
      start = i + 1;
    }
  }
  return duplicates;
}

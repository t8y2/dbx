import { resolveSqlStatementWindow } from "./sqlStatementWindow";
import { resolveSqlDialectId } from "./semantic/dialect";
import { tokenIsIdentifier, tokenizeSqlSemantic } from "./semantic/tokens";
import type { SqlSemanticBuildOptions, SqlSemanticToken } from "./semantic/types";

export type JoinContinuation = "table" | "alias" | "on" | "condition";
export interface UpdateContinuation {
  includeSet: boolean;
  column: string;
  comparisons: string[];
}

// A single named relation, optionally schema-qualified and aliased. Reject
// expressions, joins, hints and unfinished AS clauses rather than guessing.
function relation(tokens: SqlSemanticToken[]) {
  if (!tokenIsIdentifier(tokens[0])) return;
  let i = 1;
  while (tokens[i]?.text === "." && tokenIsIdentifier(tokens[i + 1])) i += 2;
  const path = tokens.slice(0, i);
  if (i === tokens.length) return { path, alias: undefined };
  if (tokens[i]?.normalized === "as") i++;
  const alias = tokens[i];
  if (i + 1 !== tokens.length || !tokenIsIdentifier(alias) || /^(as|on|using|where|set|join|left|right|inner|outer|cross|natural|full|group|order|limit|offset|union|having|returning)$/.test(alias.normalized)) return;
  return { path, alias };
}

export function joinContinuation(tokens: SqlSemanticToken[], afterSpace: boolean): JoinContinuation | undefined {
  const end = tokens.length - 1;
  const on = tokens[end]?.normalized === "on";
  if (!on && !afterSpace) return;
  let join = end;
  while (join >= 0 && tokens[join]!.normalized !== "join") join--;
  if (join < 1 || tokens[join]!.depth !== 0) return;
  let modifier = join - 1;
  while (modifier >= 0 && /^(left|right|full|outer|inner)$/.test(tokens[modifier]!.normalized)) modifier--;
  if (["cross", "natural"].includes(tokens[modifier]?.normalized ?? "")) return;
  const target = relation(tokens.slice(join + 1, on ? end : end + 1));
  if (!target) return;
  if (on) return afterSpace ? "condition" : "on";
  return target.alias ? "alias" : "table";
}

// Only reuse a complete predicate from the immediately preceding SELECT.
// Never copy a partial WHERE (e.g. dropping a limit, subquery or OR branch)
// and never interpret literals from the document as CodeMirror snippet fields.
export function updateContinuation(sql: string, start: number, tokens: SqlSemanticToken[], options: SqlSemanticBuildOptions): UpdateContinuation | undefined {
  if (tokens[0]?.normalized !== "update" || !start || tokens.length > 10 || tokens.some((token) => token.closed === false)) return;
  const includeSet = tokens[tokens.length - 1]?.normalized !== "set";
  const target = relation(tokens.slice(1, includeSet ? tokens.length : -1));
  if (!target) return;
  let delimiter = start - 1;
  while (delimiter >= 0 && /\s/.test(sql[delimiter]!)) delimiter--;
  if (sql[delimiter] !== ";" || delimiter === 0) return;
  const dialect = resolveSqlDialectId(options);
  const window = resolveSqlStatementWindow(sql, delimiter - 1, options.editorState, dialect, options.parameterOptions);
  if (delimiter - window.from > 8192) return;
  const previous = sql.slice(window.from, delimiter);
  const query = tokenizeSqlSemantic(previous, dialect, { mysqlDoubleQuoteIsString: dialect === "mysql", parameterOptions: options.parameterOptions });
  if (query[0]?.normalized !== "select" || query.some((t) => t.kind === "comment" || t.closed === false || t.text === ";")) return;
  const from = query.findIndex((t) => t.depth === 0 && t.normalized === "from");
  const where = query.findIndex((t) => t.depth === 0 && t.normalized === "where");
  if (from < 2 || where <= from + 1 || query.slice(1, from).some((t) => t.normalized === "select" || t.normalized === "union" || t.normalized === "top")) return;
  const source = relation(query.slice(from + 1, where));
  if (!source || source.path.length !== target.path.length) return;
  const sameName = (a: SqlSemanticToken, b: SqlSemanticToken) => (dialect === "mysql" ? a.text === b.text : a.normalized === b.normalized);
  if (!source.path.every((part, i) => sameName(part, target.path[i]!))) return;

  const comparisons: string[] = [];
  let column = "";
  let i = where + 1;
  while (i < query.length) {
    if (comparisons.length && query[i++]?.normalized !== "and") return;
    if (query[i + 1]?.text === ".") {
      if (!sameName(query[i]!, source.alias ?? source.path[source.path.length - 1]!)) return;
      i += 2;
    }
    const field = query[i++];
    if (!tokenIsIdentifier(field) || query[i++]?.text !== "=") return;
    const value = query[i++];
    if (!value || !((value.kind === "number" && /^\d+(?:\.\d+)?$/.test(value.text)) || (value.kind === "string" && /^'(?:[^'\\\r\n]|'')*'$/.test(value.text)))) return;
    column ||= field.text;
    comparisons.push((target.alias ? target.alias.text + "." : "") + field.text + " = " + value.text);
  }
  const predicate = comparisons.join(" AND ");
  if (!column || predicate.length > 512 || /[{}\\\r\n]/.test(predicate)) return;
  return { includeSet, column, comparisons };
}

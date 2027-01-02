import type { DataGridStructuredSortRule } from "@/composables/useDataGridSortBuilder";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";

type SortRule = Omit<DataGridStructuredSortRule, "id">;

function resolveSortColumnName(token: SqlSemanticToken | undefined, columns: readonly string[]): string | undefined {
  if (!tokenIsIdentifier(token) || token.closed === false) return undefined;
  const name = unquoteSqlSemanticIdentifier(token);
  if (token.kind === "quoted_identifier") return columns.includes(name) ? name : undefined;
  const matches = columns.filter((column) => column.toLowerCase() === name.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Parses a simple comma-separated ORDER BY clause (`col [ASC|DESC], ...`) into
 * structured sort rules so the sort builder, ORDER BY editor, and column header
 * arrow stay synchronized. Complex expressions return undefined and remain intact
 * in the text input.
 */
export function parseDataGridOrderByInput(input: string, columns: readonly string[], dialect = "mysql"): SortRule[] | undefined {
  if (!input.trim()) return [];
  const tokens = tokenizeSqlSemantic(input, dialect);
  if (tokens.some((token) => token.kind === "comment" || token.closed === false)) return undefined;
  const rules: SortRule[] = [];
  let start = 0;
  for (const index of [...tokens.flatMap((token, tokenIndex) => (token.text === "," && token.depth === 0 ? [tokenIndex] : [])), tokens.length]) {
    let term = tokens.slice(start, index);
    if (dialect === "neo4j" && term[0]?.text === "n" && term[1]?.text === ".") term = term.slice(2);
    const column = resolveSortColumnName(term[0], columns);
    const direction = term[1]?.text.toLowerCase() ?? "asc";
    if (!column || term.length > 2 || !["asc", "desc"].includes(direction)) return undefined;
    rules.push({ columnName: column, direction: direction as "asc" | "desc" });
    start = index + 1;
  }
  return rules;
}

/** Shift-click keeps existing precedence and toggles a matching key in place. */
export function extendDataGridOrderBy(rules: readonly SortRule[], columnName: string): SortRule[] {
  const position = rules.findIndex((rule) => rule.columnName === columnName);
  if (position < 0) return [...rules, { columnName, direction: "asc" }];
  return rules.map((rule, index) => (index === position ? { ...rule, direction: rule.direction === "asc" ? "desc" : "asc" } : rule));
}

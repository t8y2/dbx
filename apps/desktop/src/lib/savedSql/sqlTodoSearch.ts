import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SavedSqlLineMatch, SavedSqlSearchMatchResult } from "./savedSqlSearch";

export function findSqlTodoComments(sql: string, maxMatches = 100, dialect = "mysql"): SavedSqlSearchMatchResult {
  const matches: SavedSqlLineMatch[] = [];
  const marker = /(^|[^\p{L}\p{N}_])(todo)(?![\p{L}\p{N}_])/giu;
  let totalMatches = 0;
  let lineNumber = 1;
  let lineStart = 0;
  let nextBreak = sql.indexOf("\n");
  let previousMatchLine = 0;

  if (!/todo/i.test(sql)) return { matches, totalMatches };
  const mysqlLike = dialect === "mysql" || dialect === "doris";
  const tokens = tokenizeSqlSemantic(sql, dialect, { mysqlBackslashEscape: mysqlLike, mysqlDashCommentRequiresWhitespace: mysqlLike });
  for (const token of tokens) {
    if (token.kind !== "comment") continue;
    for (const match of token.text.matchAll(marker)) {
      // The leading separator is consumed instead of using a lookbehind on older WebKit.
      const offset = token.span.start + match.index + match[1]!.length;
      const label = match[2]!;
      while (nextBreak >= 0 && nextBreak < offset) {
        lineStart = nextBreak + 1;
        nextBreak = sql.indexOf("\n", lineStart);
        lineNumber++;
      }
      if (lineNumber === previousMatchLine) continue;
      previousMatchLine = lineNumber;
      totalMatches++;
      if (matches.length >= maxMatches) continue;

      const end = Math.min(token.span.end, nextBreak === -1 ? sql.length : nextBreak);
      const suffix = sql.slice(offset + label.length, Math.min(end, offset + 96)).trimEnd() + (end > offset + 96 ? "..." : "");
      matches.push({
        lineNumber,
        column: offset - lineStart + 1,
        lineText: label + suffix,
        segments: [
          { text: label, matched: true },
          { text: suffix, matched: false },
        ],
      });
    }
  }
  return { matches, totalMatches };
}

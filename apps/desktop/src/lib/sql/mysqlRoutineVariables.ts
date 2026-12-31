import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { sqlSemanticQueryBlockSources } from "@/lib/sql/semantic/model";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";

type Scope = { kind: string; depth: number; variables: string[]; declaration?: string };
const CONTROL_BLOCKS = new Set(["if", "loop", "while", "repeat"]);
const OTHER_CREATE_OBJECTS = new Set(["table", "view", "trigger", "event", "database", "schema", "index", "user", "role"]);

function identifier(token: SqlSemanticToken | undefined): string | undefined {
  if (!token || (token.kind !== "word" && !(token.kind === "quoted_identifier" && token.quote === "`"))) return undefined;
  if (token.text.startsWith("@")) return undefined;
  return token.kind === "quoted_identifier" ? token.text.slice(1, -1).replaceAll("``", "`") : token.text;
}

function declarationNames(tokens: SqlSemanticToken[], start: number): string[] {
  const names: string[] = [];
  let index = start;
  while (index < tokens.length) {
    const name = identifier(tokens[index]);
    if (!name) return [];
    names.push(name);
    index += 1;
    if (tokens[index]?.text !== ",") break;
    index += 1;
  }
  const type = tokens[index];
  // Cursor, condition and handler declarations share DECLARE's prefix, but do
  // not introduce scalar values that can be used in SQL expressions.
  if (type?.kind !== "word" || ["condition", "cursor", "handler"].includes(type.normalized) || ["continue", "exit", "undo"].includes(tokens[start]?.normalized ?? "")) return [];
  return names;
}

/** Values visible at the cursor in a MySQL procedure or function definition. */
export function collectMysqlRoutineVariables(sql: string, cursor: number): string[] {
  const routine = visibleRoutineVariables(sql, cursor);
  if (!routine) return [];
  // Innermost declarations shadow outer names, including routine parameters.
  const visible = new Map<string, string>();
  for (const name of [...routine.parameters, ...routine.scopes.flatMap((scope) => scope.variables)]) visible.set(name.toLowerCase(), name);
  return [...visible.values()];
}

export function mysqlRoutineVariableDeclaration(sql: string, end: number, name: string): string | undefined {
  if (!/\bdeclare\b/i.test(sql.slice(0, end)) || /^\s*\(/.test(sql.slice(end))) return undefined;
  return visibleRoutineVariables(sql, end, name.toLowerCase())
    ?.scopes.reverse()
    .find((scope) => scope.declaration)?.declaration;
}

function visibleRoutineVariables(sql: string, cursor: number, hoveredName?: string) {
  let beforeCursor = sql.slice(0, Math.max(0, Math.min(cursor, sql.length)));
  if (!/\b(?:procedure|function)\b/i.test(beforeCursor)) return undefined;
  // Client delimiters such as END$$ are not SQL words. Let the execution
  // splitter isolate the current definition instead of tokenizing its suffix.
  if (/^\s*delimiter(?:[ \t]|;)/im.test(beforeCursor)) {
    const statements = splitSqlStatementRanges(beforeCursor, "mysql");
    const statement = statements[statements.length - 1];
    if (!statement || beforeCursor.slice(statement.to).trim()) return undefined;
    beforeCursor = beforeCursor.slice(statement.from, statement.to);
  }
  const tokens = tokenizeSqlSemantic(beforeCursor, "mysql", { mysqlDoubleQuoteIsString: true }).filter((token) => token.kind !== "comment");
  if (hoveredName) {
    const token = tokens[tokens.length - 1];
    const previous = tokens[tokens.length - 2];
    if (token?.span.end !== beforeCursor.length || identifier(token)?.toLowerCase() !== hoveredName) return undefined;
    if (previous && [".", "@", "from", "join", "update", "table", "call", "as", "declare", "procedure", "function"].includes(previous.normalized)) return undefined;
    // 当前语句中，SELECT / FETCH INTO 写入变量，INSERT INTO 后跟的是表和目标列。
    let start = tokens.length - 2;
    while (start >= 0 && tokens[start]?.text !== ";") start -= 1;
    const words = tokens
      .slice(start + 1, -1)
      .filter((item) => item.depth === 0 && item.kind === "word")
      .map((item) => item.normalized);
    if (previous?.normalized === "into" && !words.includes("select") && !words.includes("fetch")) return undefined;
    let queryStart = tokens.length - 2;
    while (queryStart > start && tokens[queryStart]!.depth >= token.depth) queryStart -= 1;
    // Query sources and their aliases are declarations, including comma-separated tables.
    const sources = sqlSemanticQueryBlockSources(tokens.slice(queryStart + 1), { databaseType: "mysql" });
    if (previous?.normalized !== "into" && sources.some((source) => source.qualifiedName?.span.start === token.span.start || source.aliasSpan?.start === token.span.start)) return undefined;
    const inserting = words.includes("insert") || words.includes("replace");
    if (inserting && token.depth > 0 && !words.some((word) => ["values", "value", "select", "set"].includes(word))) return undefined;
    // 更新列表中的赋值左侧是列名，单独的 SET 语句仍可给局部变量赋值。
    if ((inserting || words.includes("update")) && (previous?.normalized === "set" || previous?.text === ",") && /^\s*=/.test(sql.slice(cursor))) return undefined;
  }
  let parameters: string[] | undefined;
  const scopes: Scope[] = [];
  let startedBody = false;
  let statementStart = false;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const word = token.kind === "word" && tokens[index - 1]?.text !== "." ? token.normalized : "";
    if (!parameters && token.depth === 0 && word === "create") {
      let routine = index + 1;
      while (routine < tokens.length) {
        const current = tokens[routine]!;
        if (current.text === ";" || (current.kind === "word" && OTHER_CREATE_OBJECTS.has(current.normalized))) break;
        if (current.depth === 0 && current.kind === "word" && ["procedure", "function"].includes(current.normalized)) break;
        routine += 1;
      }
      if (!["procedure", "function"].includes(tokens[routine]?.normalized ?? "")) continue;
      let open = routine + 1;
      if (!identifier(tokens[open])) continue;
      open += 1;
      if (tokens[open]?.text === ".") {
        if (!identifier(tokens[open + 1])) continue;
        open += 2;
      }
      if (tokens[open]?.text !== "(") continue;
      let close = open + 1;
      while (close < tokens.length && !(tokens[close]?.text === ")" && tokens[close]?.depth === 0)) close += 1;
      if (close === tokens.length) continue;
      parameters = [];
      for (let parameter = open + 1; parameter < close; parameter += 1) {
        if (parameter !== open + 1 && !(tokens[parameter - 1]?.text === "," && tokens[parameter - 1]?.depth === 1)) continue;
        if (["in", "out", "inout"].includes(tokens[parameter]?.normalized ?? "")) parameter += 1;
        const name = identifier(tokens[parameter]);
        if (name && tokens[parameter + 1]?.kind === "word") parameters.push(name);
      }
      startedBody = false;
      statementStart = true;
      index = close;
      continue;
    }
    if (!parameters) continue;

    if (word === "end") {
      const scope = scopes[scopes.length - 1];
      if (scope?.depth === token.depth) {
        scopes.pop();
        if (scopes.length === 0 && startedBody) parameters = undefined;
        // END IF / END CASE / END LOOP are one closing construct; their second
        // keyword must not open another block. Expression CASE uses bare END.
        const suffix = tokens[index + 1];
        if (suffix?.kind === "word" && suffix.normalized === scope.kind) index += 1;
      }
      statementStart = false;
      continue;
    }
    if ((word === "begin" && token.depth === 0) || word === "case" || (statementStart && token.depth === 0 && CONTROL_BLOCKS.has(word))) {
      scopes.push({ kind: word, depth: token.depth, variables: [] });
      if (word === "begin") startedBody = true;
      statementStart = word === "begin" || word === "loop" || word === "repeat";
      continue;
    }
    const declarationScope = scopes[scopes.length - 1];
    if (statementStart && word === "declare" && declarationScope?.kind === "begin") {
      const names = declarationNames(tokens, index + 1);
      declarationScope.variables.push(...names);
      if (hoveredName && names.some((name) => name.toLowerCase() === hoveredName)) {
        // 保留源码中的类型和初始表达式，不求值，也不把后续赋值当成当前值。
        let end = index + 1;
        while (end < tokens.length && tokens[end]?.text !== ";") end += 1;
        if (end < tokens.length) declarationScope.declaration = beforeCursor.slice(token.span.start, tokens[end]!.span.start).trimEnd();
      }
    }
    if (token.text === ";" && token.depth === 0) {
      // A routine with a single RETURN / SELECT body has no BEGIN..END pair.
      if (!startedBody) parameters = undefined;
      statementStart = true;
    } else {
      statementStart = token.depth === 0 && (token.text === ":" || ["then", "else", "do"].includes(word));
    }
  }
  if (!parameters) return undefined;
  return { parameters, scopes };
}

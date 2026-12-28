import type { DialectOptions } from "sql-formatter/dist/esm/dialect.js";
import type { Token, TokenType } from "sql-formatter/dist/esm/lexer/token.js";

const dialects = new WeakMap<DialectOptions, DialectOptions>();
const expressionEnds = new Set(["IDENTIFIER", "QUOTED_IDENTIFIER", "STRING", "NUMBER", "CLOSE_PAREN", "END", "RESERVED_DATA_TYPE", "RESERVED_FUNCTION_NAME"]);

function canEndExpression(token: Token | undefined): boolean {
  return !!token && (expressionEnds.has(token.type) || token.type.endsWith("_PARAMETER"));
}

// ?- 在两个表达式之间是几何运算符，在参数位置则是 ? 后接减号。
// 在分词后判断上下文，避免改写字符串、注释和禁用格式化的片段
function separateSubtraction(tokens: Token[]): Token[] {
  if (!tokens.some((token) => token.type === "OPERATOR" && token.raw === "?-")) return tokens;
  const result: Token[] = [];
  let previous: Token | undefined;
  for (const token of tokens) {
    if (token.type === "OPERATOR" && token.raw === "?-" && !canEndExpression(previous)) {
      result.push({ ...token, type: "CUSTOM_PARAMETER" as TokenType, raw: "?", text: "?", key: "?" });
      result.push({ ...token, raw: "-", text: "-", start: token.start + 1, precedingWhitespace: "" });
    } else {
      result.push(token);
    }
    if (token.type !== "LINE_COMMENT" && token.type !== "BLOCK_COMMENT") previous = token;
  }
  return result;
}

export function postgresParameterDialect(base: DialectOptions, positional = true): DialectOptions {
  if (!positional) return base;
  const cached = dialects.get(base);
  if (cached) return cached;
  const options = base.tokenizerOptions;
  const dialect = {
    ...base,
    tokenizerOptions: { ...options, postProcess: (tokens: Token[]) => separateSubtraction(options.postProcess?.(tokens) ?? tokens) },
  };
  dialects.set(base, dialect);
  return dialect;
}

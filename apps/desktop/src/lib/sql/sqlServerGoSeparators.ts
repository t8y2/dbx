type SqlServerBatchQuote = "none" | "single" | "double" | "bracket";

interface SqlServerBatchScanState {
  blockCommentDepth: number;
  quote: SqlServerBatchQuote;
}

export function sqlServerGoSeparatorRanges(sql: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  const state: SqlServerBatchScanState = { blockCommentDepth: 0, quote: "none" };
  let lineStart = 0;
  while (lineStart <= sql.length) {
    const newline = sql.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? sql.length : newline;
    const line = sql.slice(lineStart, lineEnd);
    if (state.blockCommentDepth === 0 && state.quote === "none" && isSqlServerGoSeparatorLine(line)) {
      ranges.push({ from: lineStart, to: newline < 0 ? lineEnd : lineEnd + 1 });
    } else {
      updateSqlServerBatchScanState(line, state);
    }
    if (newline < 0) break;
    lineStart = newline + 1;
  }
  return ranges;
}

function isSqlServerGoSeparatorLine(line: string): boolean {
  let index = 0;
  while (index < line.length && /\s/.test(line[index] ?? "")) index += 1;
  if (line.slice(index, index + 2).toUpperCase() !== "GO") return false;
  index += 2;
  if (index < line.length && !/\s/.test(line[index] ?? "") && !line.startsWith("--", index) && !line.startsWith("/*", index)) return false;

  let sawWhitespace = false;
  while (index < line.length && /\s/.test(line[index] ?? "")) {
    sawWhitespace = true;
    index += 1;
  }
  if (sawWhitespace && /\d/.test(line[index] ?? "")) {
    while (index < line.length && /\d/.test(line[index] ?? "")) index += 1;
  }

  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index] ?? "")) index += 1;
    if (index >= line.length || line.startsWith("--", index)) return true;
    if (!line.startsWith("/*", index)) return false;

    let depth = 1;
    index += 2;
    while (index < line.length && depth > 0) {
      if (line.startsWith("/*", index)) {
        depth += 1;
        index += 2;
      } else if (line.startsWith("*/", index)) {
        depth -= 1;
        index += 2;
      } else {
        index += 1;
      }
    }
    if (depth > 0) return false;
  }
  return true;
}

function updateSqlServerBatchScanState(line: string, state: SqlServerBatchScanState) {
  let index = 0;
  while (index < line.length) {
    if (state.blockCommentDepth > 0) {
      if (line.startsWith("/*", index)) {
        state.blockCommentDepth += 1;
        index += 2;
      } else if (line.startsWith("*/", index)) {
        state.blockCommentDepth -= 1;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }

    if (state.quote !== "none") {
      const quote = state.quote === "single" ? "'" : state.quote === "double" ? '"' : "]";
      if (line[index] !== quote) {
        index += 1;
      } else if (line[index + 1] === quote) {
        index += 2;
      } else {
        state.quote = "none";
        index += 1;
      }
      continue;
    }

    if (line.startsWith("--", index)) break;
    if (line.startsWith("/*", index)) {
      state.blockCommentDepth = 1;
      index += 2;
    } else if (line[index] === "'") {
      state.quote = "single";
      index += 1;
    } else if (line[index] === '"') {
      state.quote = "double";
      index += 1;
    } else if (line[index] === "[") {
      state.quote = "bracket";
      index += 1;
    } else {
      index += 1;
    }
  }
}

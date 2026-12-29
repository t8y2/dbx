export type CellValue = string | number | boolean | null;

export const DATA_GRID_CELL_DISPLAY_MAX_LENGTH = 256;
export const SQLSERVER_DATA_GRID_CELL_DISPLAY_MAX_LENGTH = 8_000;

export function displayCellValue(value: CellValue): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function clipboardCellValue(value: CellValue): string {
  return value === null ? "" : displayCellValue(value);
}

export function firstLineCellDisplayValue(value: string, flatteningMultiLine: boolean, showZeroWidthChars = false): string {
  const lineBreakPattern = /\r\n|\r|\n/g;
  if (flatteningMultiLine) {
    return value && value.replaceAll(lineBreakPattern, "¶");
  } else {
    const firstLineBreak = lineBreakPattern.exec(value);
    if (!firstLineBreak) return value;

    const firstLine = value.slice(0, firstLineBreak.index);
    // BOM 在 JavaScript 中属于空白，开启标记时不能跳过只含 BOM 的行。
    const visibleContent = showZeroWidthChars ? /[\S\uFEFF]/u : /\S/u;
    if (visibleContent.test(firstLine)) return firstLine;

    let lineStart = lineBreakPattern.lastIndex;

    while (lineStart <= value.length) {
      const lineBreak = lineBreakPattern.exec(value);
      const lineEnd = lineBreak?.index ?? value.length;
      const line = value.slice(lineStart, lineEnd);
      if (visibleContent.test(line)) return line;
      if (!lineBreak) return value;
      lineStart = lineBreakPattern.lastIndex;
    }

    return value;
  }
}

export function limitDataGridCellDisplay(value: string, maxLength = DATA_GRID_CELL_DISPLAY_MAX_LENGTH): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}...`;
}

/** Visual-only cell text; never use whitespace markers for editing or serialization. */
export function gridCellDisplayValue(value: string, flatteningMultiLine: boolean, showWhitespace: boolean, showZeroWidthChars = false): string {
  const text = firstLineCellDisplayValue(value, flatteningMultiLine, showZeroWidthChars);
  // Map one space to one marker so monospace fonts preserve the original cell width.
  return showWhitespace ? text.replace(/[ \t]/g, (character) => (character === " " ? "·" : "→")) : text;
}

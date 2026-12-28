export interface BoundedTextPreviewOptions {
  maxCharacters: number;
  maxLines: number;
}

export interface BoundedTextPreview {
  head: string;
  tail: string;
  truncated: boolean;
  omittedCharacters: number;
  omittedLines: number;
  totalCharacters: number;
  totalLines: number;
}

function lineBreakLength(text: string, index: number): number {
  if (text[index] === "\r") return text[index + 1] === "\n" ? 2 : 1;
  return text[index] === "\n" && text[index - 1] !== "\r" ? 1 : 0;
}

function countLines(text: string): number {
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (lineBreakLength(text, index)) lines += 1;
  }
  return lines;
}

function splitsPair(text: string, index: number): boolean {
  const previous = text.charCodeAt(index - 1);
  const current = text.charCodeAt(index);
  return (previous === 13 && current === 10) || (previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff);
}

function headBoundary(text: string, maxCharacters: number, maxLines: number): number {
  const characterBoundary = Math.min(text.length, maxCharacters);
  let lines = 1;
  for (let index = 0; index < characterBoundary; index += 1) {
    if (!lineBreakLength(text, index)) continue;
    lines += 1;
    if (lines > maxLines) return index;
  }
  return splitsPair(text, characterBoundary) ? characterBoundary - 1 : characterBoundary;
}

function tailBoundary(text: string, maxCharacters: number, maxLines: number): number {
  const characterBoundary = Math.max(0, text.length - maxCharacters);
  let lines = 1;
  for (let index = text.length - 1; index >= characterBoundary; index -= 1) {
    const length = lineBreakLength(text, index);
    if (!length) continue;
    lines += 1;
    if (lines > maxLines) return index + length;
  }
  return splitsPair(text, characterBoundary) ? characterBoundary + 1 : characterBoundary;
}

export function createBoundedTextPreview(text: string, options: BoundedTextPreviewOptions): BoundedTextPreview {
  const maxCharacters = Math.max(2, Math.floor(options.maxCharacters));
  const maxLines = Math.max(2, Math.floor(options.maxLines));
  const totalLines = countLines(text);

  if (text.length <= maxCharacters && totalLines <= maxLines) {
    return {
      head: text,
      tail: "",
      truncated: false,
      omittedCharacters: 0,
      omittedLines: 0,
      totalCharacters: text.length,
      totalLines,
    };
  }

  const headEnd = headBoundary(text, Math.ceil(maxCharacters / 2), Math.ceil(maxLines / 2));
  const tailStart = Math.max(headEnd, tailBoundary(text, Math.floor(maxCharacters / 2), Math.floor(maxLines / 2)));
  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const visibleLines = countLines(head) + (tail ? countLines(tail) : 0);

  return {
    head,
    tail,
    truncated: true,
    omittedCharacters: tailStart - headEnd,
    omittedLines: Math.max(0, totalLines - visibleLines),
    totalCharacters: text.length,
    totalLines,
  };
}

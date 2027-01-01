// 只标记零宽字符和不可见格式控制符，空格、制表符仍由空白字符设置控制。
export const ZERO_WIDTH_PATTERN = /\u034F|[\u00AD\u061C\u115F\u1160\u17B4-\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFA0\uFFF9-\uFFFB]/u;
const allZeroWidthChars = new RegExp(ZERO_WIDTH_PATTERN, "gu");

export interface ZeroWidthSegment {
  raw: string;
  code?: string;
}

export function zeroWidthCode(raw: string): string {
  return "U+" + raw.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
}

// 普通单元格不创建分段数组，也不把展示标签写回单元格内容或格式化缓存。
export function splitZeroWidthText(text: string): ZeroWidthSegment[] | null {
  if (!ZERO_WIDTH_PATTERN.test(text)) return null;
  const segments: ZeroWidthSegment[] = [];
  let start = 0;
  for (const match of text.matchAll(allZeroWidthChars)) {
    const index = match.index!;
    if (start < index) segments.push({ raw: text.slice(start, index) });
    const raw = match[0];
    segments.push({ raw, code: zeroWidthCode(raw) });
    start = index + raw.length;
  }
  if (start < text.length) segments.push({ raw: text.slice(start) });
  return segments;
}

// 仅供列宽采样和溢出判断使用，方括号近似标记两侧的留白。
export function zeroWidthMeasureText(text: string): string {
  return text.replace(allZeroWidthChars, (raw) => "[" + zeroWidthCode(raw) + "]");
}

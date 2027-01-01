export const CSV_ENCODINGS = [
  { value: "utf8Bom", label: "UTF-8 (BOM)" },
  { value: "utf8", label: "UTF-8" },
  { value: "gbk", label: "GBK" },
] as const;

export type CsvEncoding = (typeof CSV_ENCODINGS)[number]["value"];

export function normalizeCsvEncoding(value: unknown, legacyWithoutBom?: unknown): CsvEncoding {
  return CSV_ENCODINGS.find((item) => item.value === value)?.value ?? (legacyWithoutBom === true ? "utf8" : "utf8Bom");
}

export const CSV_GBK_ERROR = "CSV contains characters not supported by GBK. Export as UTF-8 instead.";

// 浏览器只提供 GBK 解码器。首次导出时批量反查双字节表，避免上传本地查询结果。
let gbkCodes: Uint16Array | undefined;
function buildGbkCodes(): Uint16Array {
  const decoder = new TextDecoder("gbk", { fatal: true });
  const codes = new Uint16Array(65536);
  codes[0x20ac] = 0x80;
  const pairs = new Uint8Array(190 * 2);
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let i = 0; i < 190; i++) {
      pairs[2 * i] = lead;
      pairs[2 * i + 1] = i < 63 ? 0x40 + i : 0x41 + i;
    }
    const chars = decoder.decode(pairs);
    for (let i = 0; i < 190; i++) {
      const code = chars.charCodeAt(i);
      if (code !== 0xfffd && code !== 0xe5e5 && !codes[code]) codes[code] = (lead << 8) | pairs[2 * i + 1];
    }
  }
  // WHATWG GB18030 编码器为旧私用区字符保留的单向映射，不能从解码表反推。
  // https://encoding.spec.whatwg.org/#gb18030-encoder
  codes.set([0xa6d9, 0xa6da, 0xa6db, 0xa6dc, 0xa6dd, 0xa6de, 0xa6df, 0xa6ec, 0xa6ed, 0xa6f3], 0xe78d);
  for (const [code, pair] of [
    [0xe81e, 0xfe59],
    [0xe826, 0xfe61],
    [0xe82b, 0xfe66],
    [0xe82c, 0xfe67],
    [0xe832, 0xfe6d],
    [0xe843, 0xfe7e],
    [0xe854, 0xfe90],
    [0xe864, 0xfea0],
  ])
    codes[code] = pair;
  return codes;
}

export function csvBlob(content: string, encoding: CsvEncoding): Blob {
  if (encoding !== "gbk") return new Blob([encoding === "utf8Bom" ? "\uFEFF" : "", content], { type: "text/csv;charset=utf-8" });
  const codes = (gbkCodes ??= buildGbkCodes());
  const bytes = new Uint8Array(content.length * 2);
  let offset = 0;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code < 0x80) {
      bytes[offset++] = code;
      continue;
    }
    const encoded = codes[code];
    if (!encoded) throw new Error(CSV_GBK_ERROR);
    if (encoded > 0xff) bytes[offset++] = encoded >> 8;
    bytes[offset++] = encoded & 0xff;
  }
  return new Blob([bytes.subarray(0, offset)], { type: "text/csv;charset=gbk" });
}

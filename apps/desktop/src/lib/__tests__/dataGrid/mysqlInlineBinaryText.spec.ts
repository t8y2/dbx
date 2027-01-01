import { it, expect } from "vitest";
import { mysqlInlineBinaryText, encodeMysqlBinaryText, binaryCellBytesToHexValue } from "@/lib/dataGrid/binaryCellDownload";
it.each(["", "A\nB", "dsh-cab15cfeda174680aad35139728b1012", "6c5a26cd9c1444c9bb48ab79b87bc7d3", "你好"])("round trips %s without switching representation", (text) => {
  const raw = binaryCellBytesToHexValue(new TextEncoder().encode(text)).toUpperCase().replace("0X", "0x");
  for (const type of ["VARBINARY(64)", "binary(36)"]) {
    const mode = mysqlInlineBinaryText(raw, type, "mysql", text);
    expect(mode?.text).toBe(text);
    expect(mode?.input).toBe(text);
    expect(mode?.expanded).toBe(text.includes("\n"));
    expect(encodeMysqlBinaryText(mode!, text)).toBe(raw);
    expect(encodeMysqlBinaryText(mode!, "0x41")).toBe("0x30783431");
    expect(encodeMysqlBinaryText(mode!, "好")).toBe("0xe5a5bd");
  }
});
it("leaves non-reversible bytes, other types and explicit raw representations alone", () => {
  expect(mysqlInlineBinaryText("0x410d0a42", "varbinary", "mysql", "A\r\nB")).toBeNull();
  for (const hex of ["0x4100", "0xefbbbf41", "0xff", "0xd6d0", "0x41..."]) expect(mysqlInlineBinaryText(hex, "binary", "mysql", "A")).toBeNull();
  expect(mysqlInlineBinaryText("0x41", "varbinary", "mysql", "0x41")).toBeNull();
  expect(mysqlInlineBinaryText("0x41", "varbinary", "sqlserver", "A")).toBeNull();
  expect(mysqlInlineBinaryText("0x41", "blob", "mysql", "A")).toBeNull();
});

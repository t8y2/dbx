import { describe, expect, it } from "vitest";
import { createI18n } from "vue-i18n";
import en from "@/i18n/locales/en";
import zhCN from "@/i18n/locales/zh-CN";
import { formatSqlText } from "@/lib/sql/sqlFormatter";
import { formatSqlFormatErrorReason, formatSqlFormatErrorToast, isFullWidthPunctuation, parseSqlFormatError } from "@/lib/sql/sqlFormatError";

function makeTranslator(locale: "en" | "zh-CN") {
  const i18n = createI18n({
    legacy: false,
    locale,
    messages: { en, "zh-CN": zhCN },
    missingWarn: false,
    fallbackWarn: false,
  });
  return (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {});
}

describe("sqlFormatError", () => {
  const tEn = makeTranslator("en");
  const tZh = makeTranslator("zh-CN");

  it("identifies a full-width comma from real sql-formatter lexer errors (#16320)", async () => {
    const sql = ["SELECT GH.MENZH 住院号,", "       YB.JIESCZY 结账id，", "       dm.daimmc 医疗类别", "FROM GHXX GH;"].join("\n");

    let caught: unknown;
    try {
      await formatSqlText(sql, "oracle");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const detail = parseSqlFormatError(caught);
    expect(detail).toMatchObject({
      kind: "unexpected-character",
      token: "，",
      line: 2,
      column: 23,
    });
    expect(isFullWidthPunctuation(detail.token!)).toBe(true);
    expect(formatSqlFormatErrorToast(detail, tZh)).toBe('SQL 格式化失败（第 2 行，第 23 列）：存在全角字符 "，"');
    expect(formatSqlFormatErrorToast(detail, tEn)).toBe('Failed to format SQL (line 2, col 23): unexpected full-width character "，"');
    expect(formatSqlFormatErrorReason(detail, tZh)).toBe('第 2 行，第 23 列：存在全角字符 "，"');
  });

  it("isolates a single full-width punctuation character even when followed by code on the same line", () => {
    const err = new Error('Parse error: Unexpected "（a, b） FRO" at line 1 column 14.\nSQL dialect used: "mysql".');
    const detail = parseSqlFormatError(err);

    expect(detail).toMatchObject({
      kind: "unexpected-character",
      token: "（",
      line: 1,
      column: 14,
    });
    expect(formatSqlFormatErrorToast(detail, tZh)).toBe('SQL 格式化失败（第 1 行，第 14 列）：存在全角字符 "（"');
  });

  it("keeps the first line snippet for non-full-width lexer errors such as unclosed strings", async () => {
    let caught: unknown;
    try {
      await formatSqlText("SELECT 'hello\nFROM t", "oracle");
    } catch (error) {
      caught = error;
    }

    const detail = parseSqlFormatError(caught);
    expect(detail).toMatchObject({
      kind: "unexpected-character",
      token: "'hello",
      line: 1,
      column: 8,
    });
    expect(formatSqlFormatErrorToast(detail, tZh)).toBe('SQL 格式化失败（第 1 行，第 8 列）：无法解析 "\'hello"');
    expect(formatSqlFormatErrorToast(detail, tEn)).toBe('Failed to format SQL (line 1, col 8): unexpected "\'hello"');
  });

  it("strips Nearley state-machine dumps for unexpected syntax tokens", async () => {
    let caught: unknown;
    try {
      await formatSqlText("SELECT 1) FROM t", "mysql");
    } catch (error) {
      caught = error;
    }

    const detail = parseSqlFormatError(caught);
    expect(detail).toMatchObject({
      kind: "unexpected-token",
      token: ")",
      line: 1,
      column: 9,
    });
    const toast = formatSqlFormatErrorToast(detail, tZh);
    expect(toast).toBe('SQL 格式化失败（第 1 行，第 9 列）：意外的语法标记 ")"');
    expect(toast).not.toContain("Instead, I was expecting");
  });

  it("reports unexpected EOF as an incomplete statement", async () => {
    let caught: unknown;
    try {
      await formatSqlText("SELECT (1 + 2 FROM t", "mysql");
    } catch (error) {
      caught = error;
    }

    const detail = parseSqlFormatError(caught);
    expect(detail).toMatchObject({
      kind: "unexpected-eof",
      line: 1,
      column: 21,
    });
    expect(formatSqlFormatErrorToast(detail, tZh)).toBe("SQL 格式化失败（第 1 行，第 21 列）：SQL 语句不完整或意外结束");
    expect(formatSqlFormatErrorToast(detail, tEn)).toBe("Failed to format SQL (line 1, col 21): incomplete SQL or unexpected end of statement");
  });

  it("maps selection-relative line and column numbers back to document coordinates", () => {
    const firstLineErr = new Error('Parse error: Unexpected "，b" at line 1 column 5.');
    expect(parseSqlFormatError(firstLineErr, { lineOffset: 9, firstLineColumnOffset: 4 })).toMatchObject({
      kind: "unexpected-character",
      token: "，",
      line: 10,
      column: 9,
    });

    const laterLineErr = new Error('Parse error: Unexpected "，\n c" at line 3 column 7.');
    expect(parseSqlFormatError(laterLineErr, { lineOffset: 9, firstLineColumnOffset: 4 })).toMatchObject({
      kind: "unexpected-character",
      token: "，",
      line: 12,
      column: 7,
    });
  });

  it("handles oversized SQL, invalid SQL, ambiguous grammar, and generic errors cleanly", () => {
    expect(formatSqlFormatErrorToast(parseSqlFormatError(new Error("SQL is too large to format safely.")), tZh)).toBe("SQL 格式化失败：SQL 内容过长，无法安全格式化");

    const ambiguous = new Error('Parse error: Ambiguous grammar\n[{"type":"statement","huge":true}]');
    expect(formatSqlFormatErrorToast(parseSqlFormatError(ambiguous), tEn)).toBe("Failed to format SQL: invalid SQL syntax");

    const generic = parseSqlFormatError(new Error("Custom error line 1\nstack trace line 2"));
    expect(formatSqlFormatErrorToast(generic, tEn)).toBe("Failed to format SQL: Custom error line 1");

    const empty = parseSqlFormatError(new Error(""));
    expect(formatSqlFormatErrorToast(empty, tEn)).toBe("Failed to format SQL");
  });
});

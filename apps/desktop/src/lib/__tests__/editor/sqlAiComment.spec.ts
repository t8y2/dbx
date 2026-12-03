import { describe, expect, it } from "vitest";
import { extractGeneratedSql, parseAiCommentTrigger } from "../../editor/sqlAiComment";

function line(text: string, from = 0) {
  return { text, from, to: from + text.length };
}

describe("parseAiCommentTrigger", () => {
  it("解析注释整行并返回指令与行尾位置", () => {
    const current = line("-- ? 查询昨天新增用户数");
    expect(parseAiCommentTrigger(current, 5)).toEqual({ instruction: "查询昨天新增用户数", lineTo: current.to });
  });

  it("支持紧凑写法与行首空格", () => {
    expect(parseAiCommentTrigger(line("--?xxx"), 3)?.instruction).toBe("xxx");
    expect(parseAiCommentTrigger(line("-- ?xxx"), 4)?.instruction).toBe("xxx");
    expect(parseAiCommentTrigger(line("  -- ? 带前导空格"), 8)?.instruction).toBe("带前导空格");
  });

  it("拒绝无指令、普通注释、后置注释与块注释", () => {
    expect(parseAiCommentTrigger(line("-- ?"), 4)).toBeNull();
    expect(parseAiCommentTrigger(line("-- ?   "), 7)).toBeNull();
    expect(parseAiCommentTrigger(line("-- 普通注释"), 3)).toBeNull();
    expect(parseAiCommentTrigger(line("SELECT 1 -- ? xxx"), 3)).toBeNull();
    expect(parseAiCommentTrigger(line("/* ? xxx */"), 3)).toBeNull();
  });

  it("拒绝光标落在行外", () => {
    const current = line("-- ? 指令");
    expect(parseAiCommentTrigger(current, current.to + 1)).toBeNull();
    expect(parseAiCommentTrigger({ ...current, from: 10 }, 1)).toBeNull();
  });

  it("拒绝光标落在 -- 标记之前（行首拆行场景）", () => {
    const current = line("-- ? 指令");
    expect(parseAiCommentTrigger(current, 0)).toBeNull();
    expect(parseAiCommentTrigger(current, 1)).toBeNull();
    expect(parseAiCommentTrigger(current, 2)).toEqual({ instruction: "指令", lineTo: current.to });
    expect(parseAiCommentTrigger(line("  -- ? 指令"), 1)).toBeNull();
    expect(parseAiCommentTrigger(line("  -- ? 指令"), 4)).toEqual({ instruction: "指令", lineTo: line("  -- ? 指令").to });
  });

  it("保留指令中的问号与中文，并去掉行尾空白", () => {
    const current = line("-- ? 为什么 ? 这样写  ");
    expect(parseAiCommentTrigger(current, current.to)).toEqual({ instruction: "为什么 ? 这样写", lineTo: current.to });
  });
});

describe("extractGeneratedSql", () => {
  it("提取 sql 标签代码块并 trim 首尾空白", () => {
    expect(extractGeneratedSql("说明文字\n```sql\nSELECT 1;\n```\n结尾")).toBe("SELECT 1;");
  });

  it("标签大小写不敏感并覆盖方言（postgres）", () => {
    expect(extractGeneratedSql("```PostgreSQL\nSELECT 2;\n```")).toBe("SELECT 2;");
    expect(extractGeneratedSql("```postgres\nSELECT 3;\n```")).toBe("SELECT 3;");
  });

  it("接受无标签代码块并取第一个匹配块", () => {
    expect(extractGeneratedSql("```\nSELECT 4;\n```")).toBe("SELECT 4;");
    expect(extractGeneratedSql("```mysql\nSELECT a;\n```\n```sql\nSELECT b;\n```")).toBe("SELECT a;");
  });

  it("拒绝非 SQL 标签与纯文本澄清回复", () => {
    expect(extractGeneratedSql("```text\nSELECT 5;\n```")).toBe("");
    expect(extractGeneratedSql("您想查询哪个表？")).toBe("");
    expect(extractGeneratedSql("分析\n```python\nSELECT 6;\n```\n```sql\nSELECT 7;\n```")).toBe("SELECT 7;");
  });
});

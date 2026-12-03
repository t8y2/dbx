import { describe, expect, it } from "vitest";
import { parseAiCommentTrigger } from "../../editor/sqlAiComment";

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

  it("保留指令中的问号与中文，并去掉行尾空白", () => {
    const current = line("-- ? 为什么 ? 这样写  ");
    expect(parseAiCommentTrigger(current, current.to)).toEqual({ instruction: "为什么 ? 这样写", lineTo: current.to });
  });
});

// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { RedisValue } from "@/lib/backend/api";
import { buildRedisKeyCsv } from "./redisExport";

function blob(text: string) {
  return {
    raw_base64: btoa(text),
    encoding: "utf8" as const,
  };
}

function value(data: RedisValue["data"]): RedisValue {
  return {
    key_display: "key",
    key_raw: "key",
    ttl: -1,
    redis_type: data.kind,
    data,
  };
}

describe("buildRedisKeyCsv", () => {
  it("maps RedisBlob fields and members to decoded CSV values", () => {
    expect(
      buildRedisKeyCsv(
        value({
          kind: "hash",
          items: [{ field: blob("first,field"), value: blob('value "quoted"') }],
          total: 1,
        }),
      ),
    ).toBe('field,value\r\n"first,field","value ""quoted"""');

    expect(
      buildRedisKeyCsv(
        value({
          kind: "set",
          items: [{ member: blob("member") }],
          total: 1,
        }),
      ),
    ).toBe('value\r\n"member"');
  });

  it("uses the actual list and sorted-set fields", () => {
    expect(
      buildRedisKeyCsv(
        value({
          kind: "list",
          items: [{ index: 3, value: blob("item") }],
          total: 1,
        }),
      ),
    ).toBe('index,value\r\n"3","item"');

    expect(
      buildRedisKeyCsv(
        value({
          kind: "zset",
          items: [{ member: blob("member"), score: "4.5" }],
          total: 1,
        }),
      ),
    ).toBe('member,score\r\n"member","4.5"');
  });

  it("maps stream entries to the fields column", () => {
    expect(
      buildRedisKeyCsv(
        value({
          kind: "stream",
          entries: [
            {
              id: "1710000000000-0",
              fields: [
                { field: "name", value: "Ada" },
                { field: "city", value: "New York" },
              ],
            },
          ],
          total: 1,
        }),
      ),
    ).toBe('id,fields\r\n"1710000000000-0","[{""field"":""name"",""value"":""Ada""},{""field"":""city"",""value"":""New York""}]"');
  });

  it("keeps formula-like Redis text literal when opened in a spreadsheet", () => {
    const hash = value({ kind: "hash", items: [{ field: blob("=1+1"), value: blob(' \t+"text"') }], total: 1 });
    expect(buildRedisKeyCsv(hash)).toBe('field,value\r\n"\'=1+1","\' \t+""text"""');
    expect(buildRedisKeyCsv(value({ kind: "string", content: blob("\tplain text") }))).toBe('value\r\n"\'\tplain text"');
  });

  it("preserves negative sorted-set scores as numbers while protecting member text", () => {
    const sortedSet = value({ kind: "zset", items: [{ member: blob("-123"), score: "-4.5e-2" }], total: 1 });
    expect(buildRedisKeyCsv(sortedSet)).toBe('member,score\r\n"\'-123","-4.5e-2"');
  });

  it("exports scalar Redis values through the same CSV cell encoding", () => {
    expect(buildRedisKeyCsv(value({ kind: "string", content: blob("raw value") }))).toBe('value\r\n"raw value"');
    expect(buildRedisKeyCsv(value({ kind: "json", value: '{"ok":true}' }))).toBe('value\r\n"{""ok"":true}"');
  });
});

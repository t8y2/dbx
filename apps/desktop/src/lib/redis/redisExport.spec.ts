// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { RedisCollectionPage, RedisStreamPage, RedisValue } from "@/lib/backend/api";
import { buildRedisKeyCsv, buildRedisKeyJson, fetchFullRedisValue, isRedisExportAbort, RedisExportLimitError, redisExportFileNameSuffix, type RedisFullValueFetchers } from "./redisExport";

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

function fetchers(collectionPages: RedisCollectionPage[] = [], streamPages: RedisStreamPage[] = []) {
  const collectionPage = vi.fn<RedisFullValueFetchers["collectionPage"]>();
  for (const page of collectionPages) collectionPage.mockResolvedValueOnce(page);
  const streamPage = vi.fn<RedisFullValueFetchers["streamPage"]>();
  for (const page of streamPages) streamPage.mockResolvedValueOnce(page);
  return { collectionPage, streamPage };
}

describe("fetchFullRedisValue", () => {
  it("walks list offsets from zero until the cursor runs out", async () => {
    const source = fetchers([
      { kind: "list", items: [{ index: 0, value: blob("a") }], scan_cursor: 1 },
      { kind: "list", items: [{ index: 1, value: blob("b") }] },
    ]);
    const progress: number[] = [];
    const full = await fetchFullRedisValue(value({ kind: "list", items: [{ index: 0, value: blob("a") }], total: 2, scan_cursor: 1 }), source, { onProgress: (count) => progress.push(count) });

    expect(source.collectionPage.mock.calls).toEqual([
      ["list", 0, 1000],
      ["list", 1, 1000],
    ]);
    expect(full.data).toEqual({
      kind: "list",
      items: [
        { index: 0, value: blob("a") },
        { index: 1, value: blob("b") },
      ],
      total: 2,
      scan_cursor: undefined,
    });
    expect(progress).toEqual([1, 2]);
  });

  it("drops set members that SSCAN returns twice", async () => {
    const source = fetchers([
      { kind: "set", items: [{ member: blob("a") }, { member: blob("b") }], scan_cursor: 9 },
      { kind: "set", items: [{ member: blob("b") }, { member: blob("c") }] },
    ]);
    const full = await fetchFullRedisValue(value({ kind: "set", items: [], total: 3, scan_cursor: 9 }), source);
    expect(full.data.kind === "set" && full.data.items.map((item) => atob(item.member.raw_base64))).toEqual(["a", "b", "c"]);
  });

  it("follows stream cursors from the first entry", async () => {
    const entry = (id: string) => ({ id, fields: [{ field: "k", value: id }] });
    const source = fetchers([], [{ entries: [entry("1-0")], next_cursor: "2-0" }, { entries: [entry("2-0")] }]);
    const full = await fetchFullRedisValue(value({ kind: "stream", entries: [entry("1-0")], total: 2, next_cursor: "2-0" }), source);

    expect(source.streamPage.mock.calls).toEqual([[undefined], ["2-0"]]);
    expect(full.data).toEqual({ kind: "stream", entries: [entry("1-0"), entry("2-0")], total: 2, next_cursor: undefined });
  });

  it("stops once the item limit is exceeded", async () => {
    const source = fetchers([
      {
        kind: "zset",
        items: [
          { member: blob("a"), score: "1" },
          { member: blob("b"), score: "2" },
        ],
        scan_cursor: 2,
      },
    ]);
    await expect(fetchFullRedisValue(value({ kind: "zset", items: [], total: 5, scan_cursor: 2 }), source, { maxItems: 1 })).rejects.toBeInstanceOf(RedisExportLimitError);
    expect(source.collectionPage).toHaveBeenCalledTimes(1);
  });

  it("rejects with an abort error after cancellation", async () => {
    const controller = new AbortController();
    const source = fetchers();
    source.collectionPage.mockImplementationOnce(async () => {
      controller.abort();
      return { kind: "hash", items: [], scan_cursor: 5 };
    });
    const error = await fetchFullRedisValue(value({ kind: "hash", items: [], total: 1, scan_cursor: 5 }), source, { signal: controller.signal }).catch((reason: unknown) => reason);
    expect(isRedisExportAbort(error)).toBe(true);
    expect(source.collectionPage).toHaveBeenCalledTimes(1);
  });

  it.each(["hash", "exhash---", "TairHash-"])("uses the %s type for every hash page that shares a buffered cursor", async (redisType) => {
    const first = { field: blob("f1"), value: blob("v1") };
    const second = { field: blob("f2"), value: blob("v2") };
    const third = { field: blob("f3"), value: blob("v3") };
    const source = fetchers([
      { kind: "hash", items: [first], scan_cursor: 9 },
      { kind: "hash", items: [second], scan_cursor: 9 },
      { kind: "hash", items: [third] },
    ]);
    const full = await fetchFullRedisValue({ ...value({ kind: "hash", items: [], total: 3, scan_cursor: 9 }), redis_type: redisType }, source);
    expect(source.collectionPage.mock.calls).toEqual([
      [redisType, 0, 1000],
      [redisType, 9, 1000],
      [redisType, 9, 1000],
    ]);
    expect(full.data).toMatchObject({ kind: "hash", items: [first, second, third], scan_cursor: undefined });
  });

  it("fails instead of looping when a cursor does not advance", async () => {
    const source = fetchers([
      { kind: "list", items: [{ index: 0, value: blob("a") }], scan_cursor: 1 },
      { kind: "list", items: [], scan_cursor: 1 },
    ]);
    await expect(fetchFullRedisValue(value({ kind: "list", items: [], total: 2, scan_cursor: 1 }), source)).rejects.toThrow("did not advance");
  });

  it("returns scalar values unchanged", async () => {
    const scalar = value({ kind: "string", content: blob("raw") });
    expect(await fetchFullRedisValue(scalar, fetchers())).toBe(scalar);
  });
});

describe("export metadata", () => {
  it("adds the summary next to the value in JSON exports", () => {
    const listValue = value({ kind: "list", items: [], total: 9, scan_cursor: 3 });
    expect(JSON.parse(buildRedisKeyJson(listValue, { scope: "loaded", complete: false, exported: 3, total: 9 }))).toEqual({ ...listValue, export: { scope: "loaded", complete: false, exported: 3, total: 9 } });
    expect(JSON.parse(buildRedisKeyJson(listValue))).toEqual(listValue);
  });

  it("marks only incomplete exports in the file name", () => {
    expect(redisExportFileNameSuffix({ scope: "loaded", complete: false, exported: 200, total: 5000 })).toBe("-loaded-200-of-5000");
    expect(redisExportFileNameSuffix({ scope: "loaded", complete: false, exported: 200 })).toBe("-loaded-200");
    expect(redisExportFileNameSuffix({ scope: "full", complete: true, exported: 5000, total: 5000 })).toBe("");
    expect(redisExportFileNameSuffix(undefined)).toBe("");
  });
});

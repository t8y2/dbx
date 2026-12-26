import { describe, expect, it } from "vitest";
import { elasticsearchDocumentHitsFromBody } from "../../elasticsearch/elasticsearchDocumentHits";

function body(hits: unknown): string {
  return JSON.stringify({ took: 3, hits: { total: { value: hits instanceof Array ? hits.length : 0 }, hits } });
}

describe("elasticsearchDocumentHitsFromBody", () => {
  it("keeps every field of a search hit", () => {
    const hits = [
      {
        _index: "logs-2026",
        _id: "doc-1",
        _source: { message: "hello", count: 42 },
        highlight: { message: ["<em>hello</em>"] },
        inner_hits: { children: { hits: { hits: [] } } },
      },
    ];

    expect(elasticsearchDocumentHitsFromBody(body(hits))).toEqual([{ label: "doc-1", index: "logs-2026", record: hits[0] }]);
  });

  it("falls back to a positional label when a hit has no _id", () => {
    const hits = [{ _source: { a: 1 } }, { _source: { a: 2 } }];

    expect(elasticsearchDocumentHitsFromBody(body(hits)).map((hit) => hit.label)).toEqual(["1", "2"]);
  });

  it("returns an empty list for unusable bodies instead of throwing", () => {
    expect(elasticsearchDocumentHitsFromBody("not json")).toEqual([]);
    expect(elasticsearchDocumentHitsFromBody("")).toEqual([]);
    expect(elasticsearchDocumentHitsFromBody(undefined)).toEqual([]);
    expect(elasticsearchDocumentHitsFromBody(JSON.stringify({ hits: "nope" }))).toEqual([]);
    expect(elasticsearchDocumentHitsFromBody(JSON.stringify({ hits: { hits: "nope" } }))).toEqual([]);
    expect(elasticsearchDocumentHitsFromBody(JSON.stringify([1, 2]))).toEqual([]);
  });

  it("skips hits that are not objects", () => {
    expect(elasticsearchDocumentHitsFromBody(body([null, 3, { _id: "ok" }])).map((hit) => hit.label)).toEqual(["ok"]);
  });
});

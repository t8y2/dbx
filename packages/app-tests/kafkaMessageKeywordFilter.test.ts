import assert from "node:assert/strict";
import { test } from "vitest";

import { buildKafkaMessageSearchText, kafkaMessageSearchTextMatches, normalizeKafkaMessageSearchQuery } from "../../apps/desktop/src/lib/mq/kafkaMessageSearch.ts";
import { normalizePeekKeyword, parseNonNegativeSafeInteger } from "../../apps/desktop/src/lib/mq/mqPeekFilters.ts";

test("normalizes server-side Kafka peek keywords and omits whitespace-only inputs", () => {
  assert.equal(normalizePeekKeyword(""), undefined);
  assert.equal(normalizePeekKeyword("   \t\n "), undefined);
  assert.equal(normalizePeekKeyword("  order-9527  "), "order-9527");
  assert.equal(normalizePeekKeyword("已支付"), "已支付");
});

test("keeps non-negative integer filter parsing strict alongside keyword normalization", () => {
  assert.equal(parseNonNegativeSafeInteger("0"), 0);
  assert.equal(parseNonNegativeSafeInteger("42"), 42);
  assert.equal(parseNonNegativeSafeInteger("-1"), null);
  assert.equal(parseNonNegativeSafeInteger("2.5"), null);
});

test("matches loaded Kafka messages case-insensitively across key, headers, and payload", () => {
  const searchText = buildKafkaMessageSearchText({
    position: 1,
    messageId: "305",
    key: "Order-9527",
    publishTime: "1734000000000",
    properties: { partition: "2" },
    headers: { "X-Trace-Id": "TRACE-XYZ" },
    payloadBase64: "",
    payloadText: '{"status":"PAID","customer":"张三"}',
  });

  for (const keyword of ["order-9527", "trace-xyz", "x-trace-id", "paid", "张三"]) {
    assert.equal(kafkaMessageSearchTextMatches(searchText, normalizeKafkaMessageSearchQuery(keyword)), true, keyword);
  }
  assert.equal(kafkaMessageSearchTextMatches(searchText, normalizeKafkaMessageSearchQuery("not-present")), false);
});

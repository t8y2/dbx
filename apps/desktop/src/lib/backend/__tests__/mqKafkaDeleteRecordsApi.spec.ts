import { afterEach, expect, it, vi } from "vitest";
import { mqDeleteKafkaRecords as httpDelete } from "@/lib/backend/mq-http";
import { mqDeleteKafkaRecords as tauriDelete } from "@/lib/backend/mq-tauri";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
afterEach(() => vi.unstubAllGlobals());

it("sends the exact same reviewed Kafka offsets over both transports", async () => {
  const request = {
    topic: "orders",
    topicId: "kafka-id",
    connectionGeneration: "7",
    partitionCount: 2,
    ranges: [{ partition: 0, beginOffset: "2", beforeOffset: "9007199254740993" }],
  };
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => null });
  vi.stubGlobal("fetch", fetch);
  await httpDelete("c", request);
  await tauriDelete("c", request);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/mq/topics/delete-kafka-records", expect.objectContaining({ method: "POST", body: JSON.stringify({ connectionId: "c", request }) }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("mq_delete_kafka_records", { connectionId: "c", request });
});

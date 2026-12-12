package com.dbx.agent.kafka;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.MockConsumer;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;
import org.apache.kafka.common.PartitionInfo;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.header.internals.RecordHeader;
import org.apache.kafka.common.header.internals.RecordHeaders;
import org.apache.kafka.common.record.TimestampType;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;

class KafkaScanSessionTest {

    @Test
    @SuppressWarnings("unchecked")
    void openAndFetchBatchRespectsBudgetWithoutDroppingRecords() {
        String topic = "orders";
        TopicPartition tp0 = new TopicPartition(topic, 0);
        MockConsumer<byte[], byte[]> consumer = new MockConsumer<>(OffsetResetStrategy.EARLIEST);
        consumer.updatePartitions(topic, List.of(
            new PartitionInfo(topic, 0, null, null, null)
        ));
        consumer.updateBeginningOffsets(Map.of(tp0, 0L));
        consumer.updateEndOffsets(Map.of(tp0, 3L));

        RecordHeaders headers = new RecordHeaders();
        headers.add(new RecordHeader("x-dup", "first".getBytes(StandardCharsets.UTF_8)));
        headers.add(new RecordHeader("x-dup", "second".getBytes(StandardCharsets.UTF_8)));
        headers.add(new RecordHeader("x-bin", new byte[]{(byte) 0xFF, (byte) 0x00, (byte) 0xAB}));

        ConsumerRecord<byte[], byte[]> r0 = new ConsumerRecord<>(
            topic, 0, 0L, 1_700_000_000_000L, TimestampType.CREATE_TIME, 0, 0,
            new byte[]{(byte) 0xFF, (byte) 0xFE},
            "{\"id\":0}".getBytes(StandardCharsets.UTF_8),
            headers,
            Optional.empty()
        );
        ConsumerRecord<byte[], byte[]> r1 = new ConsumerRecord<>(
            topic, 0, 1L, 1_700_000_001_000L, TimestampType.CREATE_TIME, 0, 0,
            "k1".getBytes(StandardCharsets.UTF_8),
            "{\"id\":1}".getBytes(StandardCharsets.UTF_8),
            new RecordHeaders(),
            Optional.empty()
        );
        ConsumerRecord<byte[], byte[]> r2 = new ConsumerRecord<>(
            topic, 0, 2L, 1_700_000_002_000L, TimestampType.CREATE_TIME, 0, 0,
            "k2".getBytes(StandardCharsets.UTF_8),
            "{\"id\":2}".getBytes(StandardCharsets.UTF_8),
            new RecordHeaders(),
            Optional.empty()
        );

        KafkaScanSession.OpenResult opened = KafkaScanSession.openWithConsumer(
            topic, null, null, null, Duration.ofSeconds(5), consumer, null
        );
        try (KafkaScanSession session = opened.session) {
            assertEquals(1, opened.payload.get("partitionCount"));
            assertNotNull(opened.payload.get("scanId"));

            // MockConsumer delivers records added during poll after assign().
            consumer.schedulePollTask(() -> {
                consumer.addRecord(r0);
                consumer.addRecord(r1);
                consumer.addRecord(r2);
            });
            // Fetch max 1 record per batch to verify seek-back preserves buffered records.
            JsonObject req1 = fetchParams(session.scanId(), 0, 0, 3, 1);
            Map<String, Object> res1 = session.fetchBatch(req1);
            List<Map<String, Object>> recs1 = (List<Map<String, Object>>) res1.get("records");
            assertEquals(1, recs1.size());
            assertEquals(0L, recs1.get(0).get("offset"));
            // Verify non-UTF-8 key preserved losslessly in base64.
            assertArrayEquals(
                new byte[]{(byte) 0xFF, (byte) 0xFE},
                Base64.getDecoder().decode((String) recs1.get(0).get("keyBase64"))
            );
            // Verify duplicate and binary headers keep order.
            List<Map<String, Object>> hdrs = (List<Map<String, Object>>) recs1.get(0).get("headers");
            assertEquals(3, hdrs.size());
            assertEquals("x-dup", hdrs.get(0).get("k"));
            assertEquals("x-dup", hdrs.get(1).get("k"));
            assertEquals("x-bin", hdrs.get(2).get("k"));
            assertEquals(1L, ((Map<String, Long>) res1.get("positions")).get("0"));
            assertEquals(false, ((Map<String, Boolean>) res1.get("exhausted")).get("0"));

            // Second batch starting from offset 1 must not lose record 1 or 2.
            consumer.schedulePollTask(() -> {
                consumer.addRecord(r1);
                consumer.addRecord(r2);
            });
            JsonObject req2 = fetchParams(session.scanId(), 0, 1, 3, 10);
            Map<String, Object> res2 = session.fetchBatch(req2);
            List<Map<String, Object>> recs2 = (List<Map<String, Object>>) res2.get("records");
            assertEquals(2, recs2.size());
            assertEquals(1L, recs2.get(0).get("offset"));
            assertEquals(2L, recs2.get(1).get("offset"));
            assertEquals(3L, ((Map<String, Long>) res2.get("positions")).get("0"));
            assertEquals(true, ((Map<String, Boolean>) res2.get("exhausted")).get("0"));
        }
    }

    @Test
    void consumerPropertiesEnforceReadCommittedAndByteArrayDeserializers() {
        JsonObject conn = new JsonObject();
        conn.addProperty("bootstrap_servers", "localhost:9092");
        var props = KafkaScanSession.consumerProperties(conn, "localhost:9092");
        assertEquals("read_committed", props.getProperty("isolation.level"));
        assertEquals("org.apache.kafka.common.serialization.ByteArrayDeserializer", props.getProperty("key.deserializer"));
        assertEquals("org.apache.kafka.common.serialization.ByteArrayDeserializer", props.getProperty("value.deserializer"));
        assertEquals("false", props.getProperty("enable.auto.commit"));
    }

    private static JsonObject fetchParams(String scanId, int partition, long start, long end, int maxRecords) {
        JsonObject obj = new JsonObject();
        obj.addProperty("scanId", scanId);
        obj.addProperty("maxRecords", maxRecords);
        obj.addProperty("batchTimeoutMs", 500);
        JsonArray ranges = new JsonArray();
        JsonObject range = new JsonObject();
        range.addProperty("partition", partition);
        range.addProperty("startOffset", start);
        range.addProperty("endOffset", end);
        ranges.add(range);
        obj.add("ranges", ranges);
        return obj;
    }
}

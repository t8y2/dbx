package com.dbx.agent.kafka;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import org.apache.kafka.clients.admin.AdminClient;
import org.apache.kafka.clients.admin.Config;
import org.apache.kafka.clients.admin.ConfigEntry;
import org.apache.kafka.clients.admin.DescribeConfigsOptions;
import org.apache.kafka.clients.admin.DescribeTopicsOptions;
import org.apache.kafka.clients.admin.TopicDescription;
import org.apache.kafka.clients.consumer.Consumer;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndTimestamp;
import org.apache.kafka.common.PartitionInfo;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.Uuid;
import org.apache.kafka.common.config.ConfigResource;
import org.apache.kafka.common.header.Header;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * Single-slot stateful Kafka scan session for batched raw record fetching.
 *
 * Keeps one {@link KafkaConsumer} open across {@code mq_kafka_scan_open},
 * repeated {@code mq_kafka_scan_fetch} calls, and {@code mq_kafka_scan_close}
 * so the Rust core can perform unified three-layer filtering, SQLite segment
 * caching, and fast between-batch cancellation without restarting the JVM.
 */
final class KafkaScanSession implements AutoCloseable {

    static final int DEFAULT_BATCH_MAX_RECORDS = 2_000;
    static final int HARD_MAX_BATCH_RECORDS = 10_000;
    static final int DEFAULT_BATCH_MAX_BYTES = 4 * 1024 * 1024;
    static final int HARD_MAX_BATCH_BYTES = 16 * 1024 * 1024;
    static final int HARD_MAX_SINGLE_VALUE_BYTES = 16 * 1024 * 1024;
    static final int DEFAULT_BATCH_TIMEOUT_MS = 1_500;
    static final int MIN_BATCH_TIMEOUT_MS = 100;
    static final int MAX_BATCH_TIMEOUT_MS = 30_000;
    static final long IDLE_TIMEOUT_MS = 60_000L;

    private final String scanId;
    private final String topic;
    private final Consumer<byte[], byte[]> consumer;
    private final Set<TopicPartition> assignedPartitions = new LinkedHashSet<>();
    private volatile long lastActiveMs;
    private boolean closed;

    KafkaScanSession(String scanId, String topic, Consumer<byte[], byte[]> consumer) {
        this.scanId = scanId;
        this.topic = topic;
        this.consumer = consumer;
        this.lastActiveMs = System.currentTimeMillis();
    }

    String scanId() {
        return scanId;
    }

    String topic() {
        return topic;
    }

    boolean isClosed() {
        return closed;
    }

    boolean isIdleExpired(long nowMs) {
        return nowMs - lastActiveMs > IDLE_TIMEOUT_MS;
    }

    void touch() {
        this.lastActiveMs = System.currentTimeMillis();
    }

    static Properties consumerProperties(JsonObject conn, String bootstrapServers) {
        Properties props = new Properties();
        props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers);
        KafkaAgent.applyConnectionProperties(conn, props);
        props.put(ConsumerConfig.GROUP_ID_CONFIG, "dbx-scan-" + UUID.randomUUID());
        props.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.ByteArrayDeserializer");
        props.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.ByteArrayDeserializer");
        props.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, "false");
        props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "none");
        // Strictly read_committed so cached segment boundaries never mirror aborted/uncommitted records.
        props.put(ConsumerConfig.ISOLATION_LEVEL_CONFIG, "read_committed");
        props.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, "500");
        props.put(ConsumerConfig.FETCH_MAX_BYTES_CONFIG, String.valueOf(DEFAULT_BATCH_MAX_BYTES));
        return props;
    }

    static OpenResult open(
        JsonObject params,
        JsonObject conn,
        String bootstrapServers,
        KafkaBrokerRouting routing,
        AdminClient adminClient,
        int defaultTimeoutMs
    ) throws Exception {
        String topic = stringOrEmpty(params, "topic").trim();
        if (topic.isEmpty()) {
            throw new IllegalArgumentException("topic is required");
        }
        int timeoutMs = Math.max(1_000, intOrDefault(params, "timeoutMs", defaultTimeoutMs));
        Duration timeout = Duration.ofMillis(timeoutMs);
        List<Integer> requestedPartitions = parsePartitionList(params.get("partitions"));
        Long sinceMs = longOrNull(params, "sinceMs");
        Long untilMs = longOrNull(params, "untilMs");
        if (sinceMs != null && sinceMs < 0) {
            throw new IllegalArgumentException("sinceMs must be non-negative");
        }
        if (untilMs != null && untilMs < 0) {
            throw new IllegalArgumentException("untilMs must be non-negative");
        }
        if (sinceMs != null && untilMs != null && untilMs < sinceMs) {
            throw new IllegalArgumentException("untilMs must not be earlier than sinceMs");
        }

        Properties props = consumerProperties(conn, bootstrapServers);
        Consumer<byte[], byte[]> consumer = routing.createClient(() -> new KafkaConsumer<>(props));
        try {
            return openWithConsumer(topic, requestedPartitions, sinceMs, untilMs, timeout, consumer, adminClient);
        } catch (Exception e) {
            try {
                consumer.close(Duration.ofSeconds(2));
            } catch (Exception ignored) {
                // Best effort cleanup.
            }
            throw e;
        }
    }

    static OpenResult openWithConsumer(
        String topic,
        List<Integer> requestedPartitions,
        Long sinceMs,
        Long untilMs,
        Duration timeout,
        Consumer<byte[], byte[]> consumer,
        AdminClient adminClient
    ) {
        List<PartitionInfo> allInfos = consumer.partitionsFor(topic, timeout);
        if (allInfos == null || allInfos.isEmpty()) {
            throw new IllegalArgumentException("Topic '" + topic + "' was not found or has no partitions");
        }

        List<Integer> allPartitionIds = new ArrayList<>(allInfos.size());
        Set<Integer> validPartitionSet = new HashSet<>();
        for (PartitionInfo info : allInfos) {
            allPartitionIds.add(info.partition());
            validPartitionSet.add(info.partition());
        }
        Collections.sort(allPartitionIds);

        List<TopicPartition> targetPartitions = new ArrayList<>();
        if (requestedPartitions != null && !requestedPartitions.isEmpty()) {
            for (Integer p : requestedPartitions) {
                if (p == null || p < 0) {
                    throw new IllegalArgumentException("Partition must be a non-negative integer");
                }
                if (!validPartitionSet.contains(p)) {
                    throw new IllegalArgumentException("Partition " + p + " does not exist on topic '" + topic + "'");
                }
                targetPartitions.add(new TopicPartition(topic, p));
            }
        } else {
            for (Integer p : allPartitionIds) {
                targetPartitions.add(new TopicPartition(topic, p));
            }
        }

        Map<TopicPartition, Long> beginningOffsets = consumer.beginningOffsets(targetPartitions, timeout);
        Map<TopicPartition, Long> endOffsets = consumer.endOffsets(targetPartitions, timeout);

        Map<TopicPartition, Long> sinceOffsets = Collections.emptyMap();
        if (sinceMs != null) {
            Map<TopicPartition, Long> query = new LinkedHashMap<>();
            for (TopicPartition tp : targetPartitions) {
                query.put(tp, sinceMs);
            }
            sinceOffsets = extractTimestampOffsets(consumer.offsetsForTimes(query, timeout));
        }

        Map<TopicPartition, Long> untilOffsets = Collections.emptyMap();
        if (untilMs != null) {
            long exclusiveUpper = untilMs == Long.MAX_VALUE ? Long.MAX_VALUE : untilMs + 1;
            Map<TopicPartition, Long> query = new LinkedHashMap<>();
            for (TopicPartition tp : targetPartitions) {
                query.put(tp, exclusiveUpper);
            }
            untilOffsets = extractTimestampOffsets(consumer.offsetsForTimes(query, timeout));
        }

        String topicId = null;
        String cleanupPolicy = null;
        if (adminClient != null) {
            int metaTimeoutMs = (int) Math.min(timeout.toMillis(), 10_000L);
            topicId = probeTopicId(adminClient, topic, metaTimeoutMs);
            cleanupPolicy = probeCleanupPolicy(adminClient, topic, metaTimeoutMs);
        }

        List<Map<String, Object>> partitionMeta = new ArrayList<>(targetPartitions.size());
        for (TopicPartition tp : targetPartitions) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("partition", tp.partition());
            row.put("beginningOffset", beginningOffsets.getOrDefault(tp, 0L));
            row.put("endOffset", endOffsets.getOrDefault(tp, 0L));
            if (sinceMs != null) {
                row.put("sinceOffset", sinceOffsets.get(tp));
            }
            if (untilMs != null) {
                row.put("untilOffset", untilOffsets.get(tp));
            }
            partitionMeta.add(row);
        }

        String scanId = "scan_" + UUID.randomUUID().toString().replace("-", "");
        KafkaScanSession session = new KafkaScanSession(scanId, topic, consumer);

        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("scanId", scanId);
        payload.put("topic", topic);
        payload.put("topicId", topicId);
        payload.put("cleanupPolicy", cleanupPolicy);
        payload.put("partitionCount", allPartitionIds.size());
        payload.put("partitions", partitionMeta);
        return new OpenResult(session, payload);
    }

    Map<String, Object> fetchBatch(JsonObject params) {
        if (closed) {
            throw new IllegalStateException("Kafka scan session is closed");
        }
        touch();

        List<PartitionRange> ranges = parseRanges(params.get("ranges"));
        int maxRecords = clampInt(intOrDefault(params, "maxRecords", DEFAULT_BATCH_MAX_RECORDS), 1, HARD_MAX_BATCH_RECORDS);
        int maxBytes = clampInt(intOrDefault(params, "maxBytes", DEFAULT_BATCH_MAX_BYTES), 1024, HARD_MAX_BATCH_BYTES);
        int batchTimeoutMs = clampInt(
            intOrDefault(params, "batchTimeoutMs", DEFAULT_BATCH_TIMEOUT_MS),
            MIN_BATCH_TIMEOUT_MS,
            MAX_BATCH_TIMEOUT_MS
        );

        Map<Integer, Long> positions = new LinkedHashMap<>();
        Map<Integer, Boolean> exhausted = new LinkedHashMap<>();
        Map<TopicPartition, PartitionRange> activeRanges = new LinkedHashMap<>();

        for (PartitionRange range : ranges) {
            TopicPartition tp = new TopicPartition(topic, range.partition);
            if (range.endOffset <= range.startOffset) {
                positions.put(range.partition, range.startOffset);
                exhausted.put(range.partition, true);
            } else {
                activeRanges.put(tp, range);
                positions.put(range.partition, range.startOffset);
                exhausted.put(range.partition, false);
            }
        }

        List<Map<String, Object>> recordsOut = new ArrayList<>();
        if (activeRanges.isEmpty()) {
            return buildFetchResult(recordsOut, positions, exhausted);
        }

        Set<TopicPartition> neededPartitions = activeRanges.keySet();
        if (!assignedPartitions.equals(neededPartitions)) {
            consumer.assign(new ArrayList<>(neededPartitions));
            assignedPartitions.clear();
            assignedPartitions.addAll(neededPartitions);
            for (Map.Entry<TopicPartition, PartitionRange> entry : activeRanges.entrySet()) {
                consumer.seek(entry.getKey(), entry.getValue().startOffset);
            }
        } else {
            for (Map.Entry<TopicPartition, PartitionRange> entry : activeRanges.entrySet()) {
                TopicPartition tp = entry.getKey();
                long expectedStart = entry.getValue().startOffset;
                if (consumer.position(tp) != expectedStart) {
                    consumer.seek(tp, expectedStart);
                }
            }
        }

        long deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(batchTimeoutMs);
        int collectedBytes = 0;
        int emptyPolls = 0;

        while (System.nanoTime() < deadlineNs) {
            if (allExhausted(activeRanges, exhausted)) {
                break;
            }
            if (recordsOut.size() >= maxRecords || collectedBytes >= maxBytes) {
                break;
            }
            long remainingNs = deadlineNs - System.nanoTime();
            if (remainingNs <= 0) {
                break;
            }
            Duration pollWait = Duration.ofMillis(Math.min(250L, Math.max(10L, TimeUnit.NANOSECONDS.toMillis(remainingNs))));
            ConsumerRecords<byte[], byte[]> polled = consumer.poll(pollWait);

            if (polled.isEmpty()) {
                emptyPolls++;
                updatePositionsFromConsumer(activeRanges, positions, exhausted);
                if (allExhausted(activeRanges, exhausted) || emptyPolls >= 2) {
                    break;
                }
                continue;
            }
            emptyPolls = 0;

            boolean hitBudget = false;
            List<TopicPartition> polledPartitions = new ArrayList<>(polled.partitions());
            polledPartitions.sort(Comparator.comparingInt(TopicPartition::partition));

            for (TopicPartition tp : polledPartitions) {
                PartitionRange range = activeRanges.get(tp);
                if (range == null || Boolean.TRUE.equals(exhausted.get(tp.partition()))) {
                    continue;
                }
                List<ConsumerRecord<byte[], byte[]>> partRecords = polled.records(tp);
                long currentPos = positions.getOrDefault(tp.partition(), range.startOffset);
                boolean partBudgetStopped = false;

                for (ConsumerRecord<byte[], byte[]> record : partRecords) {
                    if (record.offset() < range.startOffset) {
                        continue;
                    }
                    if (record.offset() >= range.endOffset) {
                        currentPos = Math.max(currentPos, range.endOffset);
                        exhausted.put(tp.partition(), true);
                        break;
                    }

                    int recSize = estimatedRawRecordBytes(record);
                    if (!recordsOut.isEmpty() && (recordsOut.size() >= maxRecords || collectedBytes + recSize > maxBytes)) {
                        // Do not drop buffered records: seek consumer back to this unconsumed offset.
                        consumer.seek(tp, record.offset());
                        currentPos = record.offset();
                        hitBudget = true;
                        partBudgetStopped = true;
                        break;
                    }

                    recordsOut.add(encodeRecord(record));
                    collectedBytes += recSize;
                    currentPos = record.offset() + 1;
                    if (currentPos >= range.endOffset) {
                        exhausted.put(tp.partition(), true);
                        break;
                    }
                }

                if (!partBudgetStopped && !Boolean.TRUE.equals(exhausted.get(tp.partition()))) {
                    long consumerPos = consumer.position(tp);
                    if (consumerPos > currentPos) {
                        currentPos = Math.min(consumerPos, range.endOffset);
                    }
                    if (currentPos >= range.endOffset) {
                        exhausted.put(tp.partition(), true);
                    }
                }
                positions.put(tp.partition(), currentPos);
            }

            if (hitBudget) {
                // Ensure any partitions whose polled records were NOT visited because we stopped early
                // also remain aligned to their tracked position.
                for (Map.Entry<TopicPartition, PartitionRange> entry : activeRanges.entrySet()) {
                    TopicPartition tp = entry.getKey();
                    if (!Boolean.TRUE.equals(exhausted.get(tp.partition()))) {
                        long tracked = positions.getOrDefault(tp.partition(), entry.getValue().startOffset);
                        if (consumer.position(tp) != tracked) {
                            consumer.seek(tp, tracked);
                        }
                    }
                }
                break;
            }
        }

        // One final position sync for partitions not stopped mid-batch.
        if (recordsOut.size() < maxRecords && collectedBytes < maxBytes) {
            updatePositionsFromConsumer(activeRanges, positions, exhausted);
        }

        return buildFetchResult(recordsOut, positions, exhausted);
    }

    private void updatePositionsFromConsumer(
        Map<TopicPartition, PartitionRange> activeRanges,
        Map<Integer, Long> positions,
        Map<Integer, Boolean> exhausted
    ) {
        for (Map.Entry<TopicPartition, PartitionRange> entry : activeRanges.entrySet()) {
            TopicPartition tp = entry.getKey();
            int partId = tp.partition();
            if (Boolean.TRUE.equals(exhausted.get(partId))) {
                continue;
            }
            PartitionRange range = entry.getValue();
            long consumerPos = consumer.position(tp);
            long current = positions.getOrDefault(partId, range.startOffset);
            if (consumerPos > current) {
                long clamped = Math.min(consumerPos, range.endOffset);
                positions.put(partId, clamped);
                if (clamped >= range.endOffset) {
                    exhausted.put(partId, true);
                }
            }
        }
    }

    private static boolean allExhausted(
        Map<TopicPartition, PartitionRange> activeRanges,
        Map<Integer, Boolean> exhausted
    ) {
        for (TopicPartition tp : activeRanges.keySet()) {
            if (!Boolean.TRUE.equals(exhausted.get(tp.partition()))) {
                return false;
            }
        }
        return true;
    }

    private Map<String, Object> buildFetchResult(
        List<Map<String, Object>> records,
        Map<Integer, Long> positions,
        Map<Integer, Boolean> exhausted
    ) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("scanId", scanId);
        result.put("records", records);
        Map<String, Long> posMap = new LinkedHashMap<>();
        for (Map.Entry<Integer, Long> e : positions.entrySet()) {
            posMap.put(String.valueOf(e.getKey()), e.getValue());
        }
        Map<String, Boolean> exhMap = new LinkedHashMap<>();
        for (Map.Entry<Integer, Boolean> e : exhausted.entrySet()) {
            exhMap.put(String.valueOf(e.getKey()), e.getValue());
        }
        result.put("positions", posMap);
        result.put("exhausted", exhMap);
        return result;
    }

    static Map<String, Object> encodeRecord(ConsumerRecord<byte[], byte[]> record) {
        Base64.Encoder b64 = Base64.getEncoder();
        Map<String, Object> map = new LinkedHashMap<>();
        map.put("partition", record.partition());
        map.put("offset", record.offset());
        map.put("timestamp", record.timestamp());

        byte[] key = record.key();
        map.put("keyBase64", key == null ? null : b64.encodeToString(key));

        byte[] value = record.value();
        if (value == null) {
            map.put("valueBase64", null);
            map.put("rawValueSize", 0);
            map.put("rawValueTruncated", false);
        } else if (value.length > HARD_MAX_SINGLE_VALUE_BYTES) {
            byte[] slice = new byte[HARD_MAX_SINGLE_VALUE_BYTES];
            System.arraycopy(value, 0, slice, 0, HARD_MAX_SINGLE_VALUE_BYTES);
            map.put("valueBase64", b64.encodeToString(slice));
            map.put("rawValueSize", value.length);
            map.put("rawValueTruncated", true);
        } else {
            map.put("valueBase64", b64.encodeToString(value));
            map.put("rawValueSize", value.length);
            map.put("rawValueTruncated", false);
        }

        List<Map<String, Object>> headers = new ArrayList<>();
        if (record.headers() != null) {
            for (Header header : record.headers()) {
                Map<String, Object> h = new LinkedHashMap<>();
                h.put("k", header.key() == null ? "" : header.key());
                h.put("vBase64", header.value() == null ? "" : b64.encodeToString(header.value()));
                headers.add(h);
            }
        }
        map.put("headers", headers);
        return map;
    }

    private static int estimatedRawRecordBytes(ConsumerRecord<byte[], byte[]> record) {
        int size = 0;
        if (record.key() != null) {
            size += record.key().length;
        }
        if (record.value() != null) {
            size += Math.min(record.value().length, HARD_MAX_SINGLE_VALUE_BYTES);
        }
        if (record.headers() != null) {
            for (Header h : record.headers()) {
                if (h.key() != null) size += h.key().length();
                if (h.value() != null) size += h.value().length;
            }
        }
        return Math.max(1, size);
    }

    private static Map<TopicPartition, Long> extractTimestampOffsets(Map<TopicPartition, OffsetAndTimestamp> located) {
        Map<TopicPartition, Long> out = new LinkedHashMap<>();
        if (located == null) {
            return out;
        }
        located.forEach((tp, oat) -> {
            if (oat != null) {
                out.put(tp, oat.offset());
            }
        });
        return out;
    }

    static String probeTopicId(AdminClient admin, String topic, int timeoutMs) {
        try {
            Map<String, TopicDescription> descs = admin
                .describeTopics(Collections.singletonList(topic), new DescribeTopicsOptions().timeoutMs(timeoutMs))
                .allTopicNames()
                .get(timeoutMs, TimeUnit.MILLISECONDS);
            TopicDescription desc = descs.get(topic);
            if (desc == null || desc.topicId() == null || Uuid.ZERO_UUID.equals(desc.topicId())) {
                return null;
            }
            return desc.topicId().toString();
        } catch (Exception ignored) {
            // Strict cache mode: treat unreadable/unsupported topicId as null (fallback to direct scan).
            return null;
        }
    }

    static String probeCleanupPolicy(AdminClient admin, String topic, int timeoutMs) {
        try {
            ConfigResource resource = new ConfigResource(ConfigResource.Type.TOPIC, topic);
            Map<ConfigResource, Config> configs = admin
                .describeConfigs(Collections.singletonList(resource), new DescribeConfigsOptions().timeoutMs(timeoutMs))
                .all()
                .get(timeoutMs, TimeUnit.MILLISECONDS);
            Config cfg = configs.get(resource);
            if (cfg == null) {
                return null;
            }
            ConfigEntry entry = cfg.get("cleanup.policy");
            return entry == null ? null : entry.value();
        } catch (Exception ignored) {
            // Strict cache mode: treat unreadable cleanup.policy as null (fallback to direct scan).
            return null;
        }
    }

    private static List<Integer> parsePartitionList(JsonElement element) {
        if (element == null || element.isJsonNull()) {
            return null;
        }
        if (!element.isJsonArray()) {
            throw new IllegalArgumentException("partitions must be an array of integers");
        }
        JsonArray arr = element.getAsJsonArray();
        List<Integer> out = new ArrayList<>(arr.size());
        Set<Integer> seen = new LinkedHashSet<>();
        for (JsonElement item : arr) {
            if (item == null || !item.isJsonPrimitive()) {
                throw new IllegalArgumentException("partitions elements must be integers");
            }
            int p = item.getAsInt();
            if (seen.add(p)) {
                out.add(p);
            }
        }
        Collections.sort(out);
        return out;
    }

    private static List<PartitionRange> parseRanges(JsonElement element) {
        if (element == null || !element.isJsonArray()) {
            throw new IllegalArgumentException("ranges array is required");
        }
        JsonArray arr = element.getAsJsonArray();
        List<PartitionRange> ranges = new ArrayList<>(arr.size());
        for (JsonElement item : arr) {
            if (item == null || !item.isJsonObject()) {
                throw new IllegalArgumentException("each range must be an object");
            }
            JsonObject obj = item.getAsJsonObject();
            int partition = intOrRequired(obj, "partition");
            long startOffset = longOrRequired(obj, "startOffset");
            long endOffset = longOrRequired(obj, "endOffset");
            if (partition < 0 || startOffset < 0 || endOffset < 0) {
                throw new IllegalArgumentException("partition and offsets must be non-negative");
            }
            ranges.add(new PartitionRange(partition, startOffset, endOffset));
        }
        ranges.sort(Comparator.comparingInt(r -> r.partition));
        return ranges;
    }

    @Override
    public void close() {
        if (closed) {
            return;
        }
        closed = true;
        assignedPartitions.clear();
        try {
            consumer.close(Duration.ofSeconds(2));
        } catch (Exception ignored) {
            // Best effort shutdown.
        }
    }

    static final class OpenResult {
        final KafkaScanSession session;
        final Map<String, Object> payload;

        OpenResult(KafkaScanSession session, Map<String, Object> payload) {
            this.session = session;
            this.payload = payload;
        }
    }

    static final class PartitionRange {
        final int partition;
        final long startOffset;
        final long endOffset;

        PartitionRange(int partition, long startOffset, long endOffset) {
            this.partition = partition;
            this.startOffset = startOffset;
            this.endOffset = endOffset;
        }
    }

    private static int clampInt(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    private static String stringOrEmpty(JsonObject obj, String key) {
        JsonElement el = obj.get(key);
        return el == null || el.isJsonNull() ? "" : el.getAsString();
    }

    private static int intOrDefault(JsonObject obj, String key, int fallback) {
        JsonElement el = obj.get(key);
        return el == null || el.isJsonNull() ? fallback : el.getAsInt();
    }

    private static int intOrRequired(JsonObject obj, String key) {
        JsonElement el = obj.get(key);
        if (el == null || el.isJsonNull()) {
            throw new IllegalArgumentException(key + " is required");
        }
        return el.getAsInt();
    }

    private static long longOrRequired(JsonObject obj, String key) {
        JsonElement el = obj.get(key);
        if (el == null || el.isJsonNull()) {
            throw new IllegalArgumentException(key + " is required");
        }
        return el.getAsLong();
    }

    private static Long longOrNull(JsonObject obj, String key) {
        JsonElement el = obj.get(key);
        return el == null || el.isJsonNull() ? null : el.getAsLong();
    }
}

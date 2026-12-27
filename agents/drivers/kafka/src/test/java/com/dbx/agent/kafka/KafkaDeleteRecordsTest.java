package com.dbx.agent.kafka;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.DeleteRecordsResult;
import org.apache.kafka.clients.admin.DeletedRecords;
import org.apache.kafka.clients.admin.DescribeTopicsResult;
import org.apache.kafka.clients.admin.ListOffsetsResult;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.admin.RecordsToDelete;
import org.apache.kafka.clients.admin.TopicDescription;
import org.apache.kafka.common.KafkaFuture;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.TopicPartitionInfo;
import org.apache.kafka.common.Uuid;
import org.apache.kafka.common.internals.KafkaFutureImpl;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ExecutionException;

import static org.junit.jupiter.api.Assertions.*;

class KafkaDeleteRecordsTest {
    private final Uuid id = Uuid.randomUuid();
    private final Map<TopicPartition, Long> deleted = new HashMap<>();
    private long start = 2;
    private long end = 12;
    private boolean internal;
    private boolean failSecondPartition;

    private Admin admin() throws Exception {
        var descriptions = DescribeTopicsResult.class.getDeclaredMethod("ofTopicNames", Map.class);
        descriptions.setAccessible(true);
        return (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "describeTopics" -> {
                    var partitions = List.of(new TopicPartitionInfo(0, null, List.of(), List.of()),
                        new TopicPartitionInfo(1, null, List.of(), List.of()));
                    var topic = new TopicDescription("orders", internal, partitions, Set.of(), id);
                    yield descriptions.invoke(null, Map.of("orders", KafkaFuture.completedFuture(topic)));
                }
                case "listOffsets" -> {
                    var offsets = new HashMap<TopicPartition, KafkaFuture<ListOffsetsResult.ListOffsetsResultInfo>>();
                    ((Map<?, ?>) args[0]).forEach((key, spec) -> {
                        long offset = spec instanceof OffsetSpec.EarliestSpec ? start : end;
                        offsets.put((TopicPartition) key, KafkaFuture.completedFuture(
                            new ListOffsetsResult.ListOffsetsResultInfo(offset, -1, Optional.empty())));
                    });
                    yield new ListOffsetsResult(offsets);
                }
                case "deleteRecords" -> {
                    var results = new HashMap<TopicPartition, KafkaFuture<DeletedRecords>>();
                    ((Map<?, ?>) args[0]).forEach((key, range) -> {
                        var tp = (TopicPartition) key;
                        var future = new KafkaFutureImpl<DeletedRecords>();
                        if (failSecondPartition && tp.partition() == 1) {
                            future.completeExceptionally(new IllegalStateException("denied"));
                        } else {
                            long before = ((RecordsToDelete) range).beforeOffset();
                            deleted.put(tp, before);
                            future.complete(new DeletedRecords(before));
                        }
                        results.put(tp, future);
                    });
                    yield new DeleteRecordsResult(results);
                }
                default -> throw new AssertionError("Unexpected Kafka request: " + method.getName());
            });
    }

    private JsonObject request(int partition, String before) {
        var range = Map.of("partition", partition, "beginOffset", "2", "beforeOffset", before);
        return new Gson().toJsonTree(Map.of("topic", "orders", "topicId", id.toString(),
            "partitionCount", 2, "ranges", List.of(range))).getAsJsonObject();
    }

    @Test
    void preservesExactReviewedBoundaryAndOtherPartitionsEvenIfNewRecordsArrive() throws Exception {
        end = 9_007_199_254_740_995L;
        KafkaAgent.deleteKafkaRecords(admin(), request(1, "9007199254740993"));
        assertEquals(Map.of(new TopicPartition("orders", 1), 9_007_199_254_740_993L), deleted);
    }

    @Test
    void rejectsUnsafeCutoffsAndDuplicateOrUnknownPartitionsBeforeDeletingAnything() throws Exception {
        for (String value : List.of("-1", "2", "3.5", "9223372036854775808", "")) {
            assertThrows(IllegalArgumentException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request(0, value)));
        }
        var duplicate = request(1, "3");
        duplicate.getAsJsonArray("ranges").add(request(1, "4").getAsJsonArray("ranges").get(0));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), duplicate));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request(2, "4")));
        assertTrue(deleted.isEmpty());
    }

    @Test
    void rejectsInternalTopicsRecreationAndChangesToTheReviewedRange() throws Exception {
        var request = request(1, "10");
        internal = true;
        assertThrows(IllegalStateException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request));
        internal = false;
        end = 9;
        assertThrows(IllegalStateException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request));
        end = 10;
        start = 3;
        assertThrows(IllegalStateException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request));
        start = 2;
        request.addProperty("topicId", Uuid.randomUuid().toString());
        assertThrows(IllegalStateException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request));
        assertTrue(deleted.isEmpty());
    }

    @Test
    void surfacesPartialFailure() throws Exception {
        failSecondPartition = true;
        var request = request(0, "8");
        request.getAsJsonArray("ranges").add(request(1, "9").getAsJsonArray("ranges").get(0));
        assertThrows(ExecutionException.class, () -> KafkaAgent.deleteKafkaRecords(admin(), request));
        assertEquals(Map.of(new TopicPartition("orders", 0), 8L), deleted);
    }
}

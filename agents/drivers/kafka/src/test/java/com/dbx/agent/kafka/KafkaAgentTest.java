package com.dbx.agent.kafka;

import com.google.gson.JsonObject;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonParser;
import com.google.gson.Gson;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.consumer.OffsetAndTimestamp;
import java.util.LinkedHashMap;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.admin.AlterConfigOp;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.ConsumerGroupListing;
import org.apache.kafka.clients.admin.ListConsumerGroupsResult;
import org.apache.kafka.clients.admin.ListConsumerGroupOffsetsOptions;
import org.apache.kafka.clients.admin.ListConsumerGroupOffsetsResult;
import org.apache.kafka.clients.admin.ListOffsetsResult;
import org.apache.kafka.clients.admin.ListTopicsResult;
import org.apache.kafka.clients.admin.internals.CoordinatorKey;
import org.apache.kafka.clients.admin.ConsumerGroupDescription;
import org.apache.kafka.clients.admin.DescribeConsumerGroupsResult;
import org.apache.kafka.clients.admin.MemberAssignment;
import org.apache.kafka.clients.admin.MemberDescription;
import org.apache.kafka.clients.admin.Config;
import org.apache.kafka.clients.admin.ConfigEntry;
import org.apache.kafka.clients.admin.RaftVoterEndpoint;
import org.apache.kafka.clients.admin.TopicDescription;
import org.apache.kafka.clients.admin.DescribeTopicsResult;
import org.apache.kafka.clients.admin.TopicListing;
import org.apache.kafka.common.KafkaFuture;
import org.apache.kafka.common.ConsumerGroupState;
import org.apache.kafka.common.Node;
import org.apache.kafka.common.PartitionInfo;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.TopicPartitionInfo;
import org.apache.kafka.common.Uuid;
import org.apache.kafka.common.errors.UnsupportedVersionException;
import org.apache.kafka.common.errors.LeaderNotAvailableException;
import org.apache.kafka.common.internals.KafkaFutureImpl;
import org.apache.zookeeper.CreateMode;
import org.apache.zookeeper.Watcher;
import org.apache.zookeeper.ZooDefs;
import org.apache.zookeeper.ZooKeeper;
import org.apache.zookeeper.client.ZKClientConfig;
import org.apache.zookeeper.server.NIOServerCnxnFactory;
import org.apache.zookeeper.server.ZooKeeperServer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.jupiter.api.io.TempDir;

class KafkaAgentTest {
    @Test
    void brokerConfigPreservesModernEntriesWithoutExposingSensitiveValues() throws Exception {
        Config config = new Config(Arrays.asList(
            new ConfigEntry("num.partitions", "4"),
            new ConfigEntry("ssl.keystore.password", "hidden fixture", ConfigEntry.ConfigSource.STATIC_BROKER_CONFIG,
                true, true, Collections.emptyList(), ConfigEntry.ConfigType.PASSWORD, null)
        ));
        var result = new Gson().toJsonTree(KafkaAgent.brokerConfigResult(() -> config)).getAsJsonObject();
        assertFalse(result.has("configSupported"));
        var entries = result.getAsJsonObject("configs");
        assertEquals("4", entries.getAsJsonObject("num.partitions").get("value").getAsString());
        var password = entries.getAsJsonObject("ssl.keystore.password");
        assertTrue(password.get("isSensitive").getAsBoolean());
        assertEquals("STATIC_BROKER_CONFIG", password.get("source").getAsString());
        assertFalse(result.toString().contains("hidden fixture"));
    }

    @Test
    void brokerConfigReturnsAnExplicitUnsupportedMarkerForLegacyBrokers() throws Exception {
        var result = KafkaAgent.brokerConfigResult(() -> {
            throw new ExecutionException(new UnsupportedVersionException("DESCRIBE_CONFIGS is not supported"));
        });

        assertEquals(Map.of(), result.get("configs"));
        assertEquals(false, result.get("configSupported"));
        assertTrue(((String) result.get("unsupportedReason")).contains("DescribeConfigs"));
    }

    @Test
    void brokerConfigPropagatesAuthorizationNetworkAndTimeoutErrors() {
        for (var cause : List.of(
            new org.apache.kafka.common.errors.ClusterAuthorizationException("denied"),
            new org.apache.kafka.common.errors.NetworkException("disconnected"),
            new java.util.concurrent.TimeoutException("timed out")
        )) {
            var failure = new ExecutionException(cause);
            assertEquals(failure, assertThrows(ExecutionException.class, () -> KafkaAgent.brokerConfigResult(() -> {
                throw failure;
            })));
        }
    }
    @TempDir
    Path tempDir;

    @Test
    void consumerGroupSnapshotCalculatesLagAndSortsTopicsAndPartitions() {
        TopicPartition alphaOne = new TopicPartition("alpha", 1);
        TopicPartition alphaZero = new TopicPartition("alpha", 0);
        TopicPartition betaZero = new TopicPartition("beta", 0);

        Map<String, Object> group = KafkaAgent.consumerGroupSnapshotRow(
            "orders-service",
            "STABLE",
            false,
            2,
            Arrays.asList(betaZero, alphaOne, alphaZero),
            Map.of(
                alphaZero, new OffsetAndMetadata(8),
                alphaOne, new OffsetAndMetadata(20),
                betaZero, new OffsetAndMetadata(5)
            ),
            true,
            Map.of(alphaZero, 10L, alphaOne, 24L, betaZero, 6L),
            Map.of(alphaOne, "broker-b.example"),
            Map.of(alphaZero, "10.0.0.5", alphaOne, "10.0.0.6"),
            Collections.emptyList()
        );

        assertEquals(List.of("alpha", "beta"), group.get("topics"));
        assertEquals(7L, group.get("totalLag"));
        assertEquals(true, group.get("lagAvailable"));
        assertEquals(2, group.get("memberCount"));

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> partitions = (List<Map<String, Object>>) group.get("partitions");
        assertEquals(
            List.of("alpha:0", "alpha:1", "beta:0"),
            partitions.stream()
                .map(partition -> partition.get("topic") + ":" + partition.get("partition"))
                .toList()
        );
        assertNull(partitions.get(0).get("leaderHost"));
        assertEquals("broker-b.example", partitions.get(1).get("leaderHost"));
        assertEquals("10.0.0.5", partitions.get(0).get("consumerHost"));
        assertEquals("10.0.0.6", partitions.get(1).get("consumerHost"));
        assertNull(partitions.get(2).get("consumerHost"));
    }

    @Test
    void snapshotConsumerHostsNormalizesMemberHostsAndSkipsEmptyAssignments() {
        var tp0 = new TopicPartition("orders", 0);
        var tp1 = new TopicPartition("orders", 1);
        var tp2 = new TopicPartition("orders", 2);
        var tp3 = new TopicPartition("orders", 3);
        var tp4 = new TopicPartition("orders", 4);
        var description = new ConsumerGroupDescription(
            "orders-service",
            false,
            List.of(
                new MemberDescription("m-0", "c-0", "/10.0.0.5", new MemberAssignment(Set.of(tp0, tp1))),
                new MemberDescription("m-1", "c-1", " 10.0.0.6 ", new MemberAssignment(Set.of(tp2))),
                new MemberDescription("m-2", "c-2", "worker-1/10.0.0.7", new MemberAssignment(Set.of(tp3))),
                new MemberDescription("m-3", "c-3", "/", new MemberAssignment(Set.of(tp4)))
            ),
            "range",
            ConsumerGroupState.STABLE,
            Node.noNode()
        );

        assertEquals(
            Map.of(tp0, "10.0.0.5", tp1, "10.0.0.5", tp2, "10.0.0.6", tp3, "worker-1/10.0.0.7"),
            KafkaAgent.snapshotConsumerHosts(description)
        );
        assertEquals(Map.of(), KafkaAgent.snapshotConsumerHosts(null));
        assertNull(KafkaAgent.normalizeConsumerHost(null));
        assertNull(KafkaAgent.normalizeConsumerHost(""));
        assertNull(KafkaAgent.normalizeConsumerHost("   "));
        assertNull(KafkaAgent.normalizeConsumerHost("/"));
        assertEquals("::1", KafkaAgent.normalizeConsumerHost("/::1"));
    }

    @Test
    void getConsumerGroupSnapshotMapsPerGroupConsumerHostsAlongsideLeaderHosts() throws Exception {
        TopicPartition ordersZero = new TopicPartition("orders", 0);
        TopicPartition ordersOne = new TopicPartition("orders", 1);
        Node leaderZero = new Node(1, "192.0.2.10", 9092);
        Node leaderOne = new Node(2, "192.0.2.11", 9092);
        List<ConsumerGroupListing> listings = List.of(
            new ConsumerGroupListing("orders-a", false),
            new ConsumerGroupListing("orders-b", false),
            new ConsumerGroupListing("orders-empty", false)
        );
        Map<String, KafkaFuture<ConsumerGroupDescription>> descriptions = Map.of(
            "orders-a", KafkaFuture.completedFuture(new ConsumerGroupDescription(
                "orders-a", false,
                List.of(new MemberDescription("m-a", "c-a", "/10.0.1.10", new MemberAssignment(Set.of(ordersZero)))),
                "range", ConsumerGroupState.STABLE, leaderZero
            )),
            "orders-b", KafkaFuture.completedFuture(new ConsumerGroupDescription(
                "orders-b", false,
                List.of(new MemberDescription("m-b", "c-b", "/10.0.2.20", new MemberAssignment(Set.of(ordersZero)))),
                "range", ConsumerGroupState.STABLE, leaderZero
            )),
            "orders-empty", KafkaFuture.completedFuture(new ConsumerGroupDescription(
                "orders-empty", false, List.of(), "", ConsumerGroupState.EMPTY, leaderZero
            ))
        );
        Map<CoordinatorKey, KafkaFuture<Map<TopicPartition, OffsetAndMetadata>>> offsets = Map.of(
            CoordinatorKey.byGroupId("orders-a"), KafkaFuture.completedFuture(Map.of(
                ordersZero, new OffsetAndMetadata(5),
                ordersOne, new OffsetAndMetadata(2)
            )),
            CoordinatorKey.byGroupId("orders-b"), KafkaFuture.completedFuture(Map.of(
                ordersZero, new OffsetAndMetadata(9)
            )),
            CoordinatorKey.byGroupId("orders-empty"), KafkaFuture.completedFuture(Map.of(
                ordersZero, new OffsetAndMetadata(1)
            ))
        );
        TopicDescription topicDescription = new TopicDescription("orders", false, List.of(
            new TopicPartitionInfo(0, leaderZero, List.of(leaderZero), List.of(leaderZero)),
            new TopicPartitionInfo(1, leaderOne, List.of(leaderOne), List.of(leaderOne))
        ));
        Admin admin = (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "listConsumerGroups" -> {
                    var constructor = ListConsumerGroupsResult.class.getDeclaredConstructor(KafkaFuture.class);
                    constructor.setAccessible(true);
                    yield constructor.newInstance(KafkaFuture.completedFuture(listings));
                }
                case "describeConsumerGroups" -> new DescribeConsumerGroupsResult(descriptions);
                case "listConsumerGroupOffsets" -> {
                    var constructor = ListConsumerGroupOffsetsResult.class.getDeclaredConstructor(Map.class);
                    constructor.setAccessible(true);
                    yield constructor.newInstance(offsets);
                }
                case "describeTopics" -> {
                    var constructor = DescribeTopicsResult.class.getDeclaredConstructor(Map.class, Map.class);
                    constructor.setAccessible(true);
                    yield constructor.newInstance(null, Map.of("orders", KafkaFuture.completedFuture(topicDescription)));
                }
                case "listOffsets" -> new ListOffsetsResult(Map.of(
                    ordersZero, KafkaFuture.completedFuture(new ListOffsetsResult.ListOffsetsResultInfo(10, -1, Optional.empty())),
                    ordersOne, KafkaFuture.completedFuture(new ListOffsetsResult.ListOffsetsResultInfo(6, -1, Optional.empty()))
                ));
                default -> throw new UnsupportedOperationException(method.getName());
            });

        JsonObject params = new JsonObject();
        params.addProperty("timeout_ms", 1000);
        var groups = new Gson().toJsonTree(KafkaAgent.getConsumerGroupSnapshot(params, admin))
            .getAsJsonObject()
            .getAsJsonArray("groups");

        var byGroupId = new HashMap<String, JsonObject>();
        for (var element : groups) {
            JsonObject row = element.getAsJsonObject();
            byGroupId.put(row.get("groupId").getAsString(), row);
        }

        var groupAPartitions = byGroupId.get("orders-a").getAsJsonArray("partitions");
        assertEquals("192.0.2.10", groupAPartitions.get(0).getAsJsonObject().get("leaderHost").getAsString());
        assertEquals("10.0.1.10", groupAPartitions.get(0).getAsJsonObject().get("consumerHost").getAsString());
        assertEquals("192.0.2.11", groupAPartitions.get(1).getAsJsonObject().get("leaderHost").getAsString());
        assertFalse(groupAPartitions.get(1).getAsJsonObject().has("consumerHost"));

        var groupBPartitions = byGroupId.get("orders-b").getAsJsonArray("partitions");
        assertEquals("192.0.2.10", groupBPartitions.get(0).getAsJsonObject().get("leaderHost").getAsString());
        assertEquals("10.0.2.20", groupBPartitions.get(0).getAsJsonObject().get("consumerHost").getAsString());

        var emptyPartitions = byGroupId.get("orders-empty").getAsJsonArray("partitions");
        assertEquals("192.0.2.10", emptyPartitions.get(0).getAsJsonObject().get("leaderHost").getAsString());
        assertFalse(emptyPartitions.get(0).getAsJsonObject().has("consumerHost"));
    }

    @Test
    void snapshotLeaderHostsKeepsAvailableTopicsWhenAnotherTopicFailsOrTimesOut() {
        var leader = new Node(1, "192.0.2.10", 9092);
        var ready = new TopicDescription("orders", false, List.of(
            new TopicPartitionInfo(0, leader, List.of(leader), List.of(leader)),
            new TopicPartitionInfo(1, Node.noNode(), List.of(), List.of()),
            new TopicPartitionInfo(2, leader, List.of(leader), List.of(leader))
        ));
        var failed = new KafkaFutureImpl<TopicDescription>();
        failed.completeExceptionally(new org.apache.kafka.common.errors.TopicAuthorizationException("denied"));
        var descriptions = new LinkedHashMap<String, KafkaFuture<TopicDescription>>();
        descriptions.put("pending", new KafkaFutureImpl<>());
        descriptions.put("denied", failed);
        descriptions.put("orders", KafkaFuture.completedFuture(ready));
        var partition = new TopicPartition("orders", 0);

        assertEquals(Map.of(partition, "192.0.2.10"), KafkaAgent.snapshotLeaderHosts(
            descriptions, java.util.Set.of(partition, new TopicPartition("orders", 1)),
            System.currentTimeMillis()
        ));
    }

    @Test
    void consumerGroupSnapshotDoesNotReportUnknownLagAsZero() {
        TopicPartition assignedOnly = new TopicPartition("orders", 0);
        Map<String, Object> group = KafkaAgent.consumerGroupSnapshotRow(
            "new-consumer",
            "EMPTY",
            false,
            0,
            Collections.singletonList(assignedOnly),
            Collections.emptyMap(),
            true,
            Collections.singletonMap(assignedOnly, 42L),
            Map.of(),
            Map.of(),
            Collections.emptyList()
        );

        assertEquals(false, group.get("lagAvailable"));
        assertNull(group.get("totalLag"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> partitions = (List<Map<String, Object>>) group.get("partitions");
        assertNull(partitions.get(0).get("currentOffset"));
        assertNull(partitions.get(0).get("lag"));
    }

    @Test
    void consumerGroupSnapshotPreservesPartialFailuresWithoutInventingLag() {
        TopicPartition partition = new TopicPartition("orders", 0);
        Map<String, Object> group = KafkaAgent.consumerGroupSnapshotRow(
            "orders-service",
            "UNKNOWN",
            false,
            null,
            Collections.emptyList(),
            Collections.singletonMap(partition, new OffsetAndMetadata(9)),
            true,
            Collections.emptyMap(),
            Map.of(),
            Map.of(),
            Collections.singletonList("End offsets unavailable for 1 partition(s)")
        );

        assertEquals(false, group.get("lagAvailable"));
        assertNull(group.get("totalLag"));
        assertNull(group.get("memberCount"));
        assertEquals("End offsets unavailable for 1 partition(s)", group.get("error"));
    }

    @Test
    void groupDescriptionsShareOneDeadlineInsteadOfOneTimeoutPerGroup() {
        // Coordinators that never answer used to cost the full timeout per group (#13122).
        List<String> groupIds = List.of("a", "b", "c", "d", "e");
        Map<String, KafkaFuture<ConsumerGroupDescription>> pending = new HashMap<>();
        for (String groupId : groupIds) pending.put(groupId, new KafkaFutureImpl<>());
        List<String> failed = new ArrayList<>();

        long start = System.currentTimeMillis();
        Map<String, ConsumerGroupDescription> descriptions = KafkaAgent.awaitGroupDescriptions(
            new DescribeConsumerGroupsResult(pending),
            groupIds,
            start + 300,
            (groupId, message) -> failed.add(groupId)
        );
        long elapsed = System.currentTimeMillis() - start;

        assertTrue(descriptions.isEmpty());
        assertEquals(groupIds, failed);
        assertTrue(elapsed < 1000, "waited " + elapsed + "ms; five groups must share one 300ms deadline");
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void consumerGroupQueriesKeepCommittedTopicsWhenManyDescriptionsTimeOut(boolean snapshot) throws Exception {
        TopicPartition partition = new TopicPartition("orders", 0);
        List<ConsumerGroupListing> listings = new ArrayList<>();
        Map<String, KafkaFuture<ConsumerGroupDescription>> descriptions = new LinkedHashMap<>();
        for (int index = 0; index < 197; index++) {
            String groupId = index == 0 ? "orders-service" : String.format("slow-group-%03d", index);
            listings.add(new ConsumerGroupListing(groupId, false));
            descriptions.put(groupId, index == 0
                ? KafkaFuture.completedFuture(new ConsumerGroupDescription(
                    groupId, false, List.of(), "", ConsumerGroupState.EMPTY, Node.noNode()
                ))
                : new KafkaFutureImpl<>());
        }
        AtomicInteger descriptionRequests = new AtomicInteger();
        AtomicInteger offsetRequests = new AtomicInteger();
        ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor();
        try {
            Admin admin = (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
                (proxy, method, args) -> {
                    return switch (method.getName()) {
                        case "listConsumerGroups" -> {
                            var constructor = ListConsumerGroupsResult.class.getDeclaredConstructor(KafkaFuture.class);
                            constructor.setAccessible(true);
                            yield constructor.newInstance(KafkaFuture.completedFuture(listings));
                        }
                        case "describeConsumerGroups" -> {
                            descriptionRequests.incrementAndGet();
                            assertEquals(197, ((java.util.Collection<?>) args[0]).size());
                            yield new DescribeConsumerGroupsResult(descriptions);
                        }
                        case "listConsumerGroupOffsets" -> {
                            offsetRequests.incrementAndGet();
                            assertEquals(197, ((Map<?, ?>) args[0]).size());
                            // Model an offsets response that needs a small amount of network time.
                            // If descriptions consumed the deadline before this request was sent,
                            // the broker cannot return even these independently available offsets.
                            int timeout = ((ListConsumerGroupOffsetsOptions) args[1]).timeoutMs();
                            KafkaFutureImpl<Map<TopicPartition, OffsetAndMetadata>> offsets = new KafkaFutureImpl<>();
                            executor.schedule(() -> {
                                if (timeout < 50) {
                                    offsets.completeExceptionally(new org.apache.kafka.common.errors.TimeoutException("offsets deadline expired"));
                                } else {
                                    offsets.complete(Map.of(partition, new OffsetAndMetadata(3)));
                                }
                            }, Math.min(50, timeout), TimeUnit.MILLISECONDS);
                            var constructor = ListConsumerGroupOffsetsResult.class.getDeclaredConstructor(Map.class);
                            constructor.setAccessible(true);
                            Map<CoordinatorKey, KafkaFuture<Map<TopicPartition, OffsetAndMetadata>>> groupOffsets = new LinkedHashMap<>();
                            for (ConsumerGroupListing listing : listings) {
                                groupOffsets.put(CoordinatorKey.byGroupId(listing.groupId()), offsets);
                            }
                            yield constructor.newInstance(groupOffsets);
                        }
                        case "listOffsets" -> new ListOffsetsResult(Map.of(
                            partition, KafkaFuture.completedFuture(new ListOffsetsResult.ListOffsetsResultInfo(5, -1, Optional.empty()))
                        ));
                        default -> throw new UnsupportedOperationException(method.getName());
                    };
                });
            JsonObject params = new JsonObject();
            params.addProperty("timeout_ms", 300);
            params.addProperty("topic", "orders");
            long start = System.nanoTime();
            Object result = snapshot
                ? KafkaAgent.getConsumerGroupSnapshot(params, admin)
                : KafkaAgent.listConsumerGroups(params, admin);
            long elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
            assertTrue(elapsed < 1_500, "waited " + elapsed + "ms; 197 groups must share one 300ms deadline");
            assertEquals(1, descriptionRequests.get());
            assertEquals(1, offsetRequests.get());
            var groups = new Gson().toJsonTree(result).getAsJsonObject().getAsJsonArray("groups");
            assertEquals(197, groups.size());
            for (var row : groups) {
                JsonObject group = row.getAsJsonObject();
                if (snapshot) {
                    assertEquals(1, group.getAsJsonArray("topics").size(), "committed topic survives description timeout");
                    assertEquals("orders", group.getAsJsonArray("topics").get(0).getAsString());
                    assertEquals(3, group.getAsJsonArray("partitions").get(0).getAsJsonObject().get("currentOffset").getAsInt());
                    if (!group.get("groupId").getAsString().equals("orders-service")) {
                        assertTrue(group.get("error").getAsString().contains("Consumer group details unavailable"));
                        assertFalse(group.has("memberCount"));
                    }
                } else {
                    assertEquals(group.get("groupId").getAsString().equals("orders-service"), group.get("membersAvailable").getAsBoolean());
                    assertEquals(1, group.getAsJsonArray("committedOffsets").size(), "committed offsets survive description timeout");
                    assertEquals("orders", group.getAsJsonArray("committedOffsets").get(0).getAsJsonObject().get("topic").getAsString());
                    assertEquals(3, group.getAsJsonArray("committedOffsets").get(0).getAsJsonObject().get("offset").getAsInt());
                }
            }
        } finally {
            executor.shutdownNow();
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void consumerGroupQueriesShardBothLookupsAcrossIndependentAdmins(boolean snapshot) throws Exception {
        TopicPartition partition = new TopicPartition("orders", 0);
        List<ConsumerGroupListing> listings = new ArrayList<>();
        for (int index = 0; index < 197; index++) {
            listings.add(new ConsumerGroupListing(String.format("group-%03d", index), false));
        }
        Map<String, Integer> offsetOwners = new HashMap<>();
        Map<String, Integer> descriptionOwners = new HashMap<>();
        Map<String, KafkaFutureImpl<Map<TopicPartition, OffsetAndMetadata>>> pendingOffsets = new HashMap<>();
        List<Admin> admins = new ArrayList<>();
        for (int index = 0; index < 12; index++) {
            int owner = index;
            admins.add((Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
                (proxy, method, args) -> switch (method.getName()) {
                    case "listConsumerGroups" -> {
                        assertEquals(0, owner);
                        var constructor = ListConsumerGroupsResult.class.getDeclaredConstructor(KafkaFuture.class);
                        constructor.setAccessible(true);
                        yield constructor.newInstance(KafkaFuture.completedFuture(listings));
                    }
                    case "listConsumerGroupOffsets" -> {
                        Map<?, ?> specs = (Map<?, ?>) args[0];
                        assertTrue(specs.size() <= 17, "197 groups must be split across 12 clients");
                        Map<CoordinatorKey, KafkaFuture<Map<TopicPartition, OffsetAndMetadata>>> offsets = new HashMap<>();
                        for (Object key : specs.keySet()) {
                            String groupId = (String) key;
                            assertNull(offsetOwners.put(groupId, owner), "offsets requested twice for " + groupId);
                            KafkaFutureImpl<Map<TopicPartition, OffsetAndMetadata>> future = new KafkaFutureImpl<>();
                            pendingOffsets.put(groupId, future);
                            offsets.put(CoordinatorKey.byGroupId(groupId), future);
                        }
                        var constructor = ListConsumerGroupOffsetsResult.class.getDeclaredConstructor(Map.class);
                        constructor.setAccessible(true);
                        yield constructor.newInstance(offsets);
                    }
                    case "describeConsumerGroups" -> {
                        java.util.Collection<?> ids = (java.util.Collection<?>) args[0];
                        assertTrue(ids.size() <= 17, "descriptions must use the same shards as offsets");
                        Map<String, KafkaFuture<ConsumerGroupDescription>> descriptions = new HashMap<>();
                        for (Object key : ids) {
                            String groupId = (String) key;
                            assertNull(descriptionOwners.put(groupId, owner), "description requested twice for " + groupId);
                            descriptions.put(groupId, KafkaFuture.completedFuture(new ConsumerGroupDescription(
                                groupId, false, List.of(), "", ConsumerGroupState.EMPTY, Node.noNode()
                            )));
                        }
                        // None of the offset futures completes until every shard was sent.
                        // Waiting on one client before dispatching the others loses its rows.
                        if (offsetOwners.size() == 197 && descriptionOwners.size() == 197) {
                            pendingOffsets.values().forEach(future -> future.complete(Map.of(partition, new OffsetAndMetadata(3))));
                        }
                        yield new DescribeConsumerGroupsResult(descriptions);
                    }
                    case "listOffsets" -> new ListOffsetsResult(Map.of(
                        partition, KafkaFuture.completedFuture(new ListOffsetsResult.ListOffsetsResultInfo(5, -1, Optional.empty()))
                    ));
                    default -> throw new UnsupportedOperationException(method.getName());
                }));
        }
        JsonObject params = new JsonObject();
        params.addProperty("timeout_ms", 300);
        params.addProperty("topic", "orders");
        java.util.function.IntFunction<List<Admin>> provider = count -> {
            assertEquals(197, count);
            return admins;
        };
        Object result = snapshot
            ? KafkaAgent.getConsumerGroupSnapshot(params, admins.get(0), provider)
            : KafkaAgent.listConsumerGroups(params, admins.get(0), provider);
        assertEquals(197, offsetOwners.size());
        assertEquals(offsetOwners, descriptionOwners);
        assertEquals(12, new java.util.HashSet<>(offsetOwners.values()).size());
        var groups = new Gson().toJsonTree(result).getAsJsonObject().getAsJsonArray("groups");
        assertEquals(197, groups.size());
        for (var row : groups) {
            JsonObject group = row.getAsJsonObject();
            if (snapshot) {
                assertEquals(2, group.get("totalLag").getAsInt());
                assertTrue(group.get("lagAvailable").getAsBoolean());
                assertFalse(group.has("error"));
            } else {
                assertTrue(group.get("membersAvailable").getAsBoolean());
                assertEquals(1, group.getAsJsonArray("committedOffsets").size());
                assertEquals(1, group.getAsJsonArray("endOffsets").size());
            }
        }
    }

    @Test
    void consumerGroupListRowsFilterToTheRequestedTopicAndSortByPartition() {
        Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
        offsets.put(new TopicPartition("orders", 2), new OffsetAndMetadata(20));
        offsets.put(new TopicPartition("payments", 0), new OffsetAndMetadata(5));
        offsets.put(new TopicPartition("orders", 0), new OffsetAndMetadata(8));

        List<Map<String, Object>> rows = KafkaAgent.offsetRows(offsets, "orders");

        assertEquals(List.of("orders:0", "orders:2"), rows.stream()
            .map(row -> row.get("topic") + ":" + row.get("partition"))
            .toList());
        assertEquals(8L, rows.get(0).get("offset"));
        assertEquals(20L, rows.get(1).get("offset"));
    }

    @Test
    void consumerGroupListRowsKeepEveryPartitionWithoutATopicFilter() {
        Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
        offsets.put(new TopicPartition("orders", 0), new OffsetAndMetadata(8));
        offsets.put(new TopicPartition("payments", 1), new OffsetAndMetadata(3));

        List<Map<String, Object>> rows = KafkaAgent.offsetRows(offsets, "");

        assertEquals(2, rows.size());
    }

    @Test
    void consumerGroupListEndOffsetRowsSkipPartitionsWithoutResolvedEndOffsets() {
        Map<TopicPartition, OffsetAndMetadata> committed = new HashMap<>();
        committed.put(new TopicPartition("orders", 0), new OffsetAndMetadata(8));
        committed.put(new TopicPartition("orders", 1), new OffsetAndMetadata(20));
        Map<TopicPartition, Long> endOffsets = new HashMap<>();
        endOffsets.put(new TopicPartition("orders", 1), 24L);

        List<Map<String, Object>> rows = KafkaAgent.endOffsetRows(committed, endOffsets, "orders");

        assertEquals(List.of("orders:1"), rows.stream()
            .map(row -> row.get("topic") + ":" + row.get("partition"))
            .toList());
        assertEquals(24L, rows.get(0).get("offset"));
    }

    @Test
    void consumerGroupListEndOffsetRowsFilterToTheRequestedTopic() {
        Map<TopicPartition, OffsetAndMetadata> committed = new HashMap<>();
        committed.put(new TopicPartition("orders", 0), new OffsetAndMetadata(8));
        committed.put(new TopicPartition("payments", 0), new OffsetAndMetadata(4));
        Map<TopicPartition, Long> endOffsets = new HashMap<>();
        endOffsets.put(new TopicPartition("orders", 0), 10L);
        endOffsets.put(new TopicPartition("payments", 0), 9L);

        List<Map<String, Object>> rows = KafkaAgent.endOffsetRows(committed, endOffsets, "orders");

        assertEquals(List.of("orders:0"), rows.stream()
            .map(row -> row.get("topic") + ":" + row.get("partition"))
            .toList());
    }

    @Test
    void explicitConsumerGroupOffsetsAcceptOneBoundedPartitionOffset() {
        JsonObject params = JsonParser.parseString("""
            {"offsets":[{"partition":1,"offset":42}]}
            """).getAsJsonObject();

        assertEquals(
            Map.of(new TopicPartition("events", 1), new org.apache.kafka.clients.consumer.OffsetAndMetadata(42L)),
            KafkaAgent.explicitConsumerGroupOffsets(params, "events")
        );
    }

    @Test
    void explicitConsumerGroupOffsetsRejectMalformedOrNegativeValues() {
        for (String json : List.of(
            "{\"offsets\":[{\"partition\":-1,\"offset\":42}]}",
            "{\"offsets\":[{\"partition\":1,\"offset\":-1}]}",
            "{\"offsets\":[{\"partition\":1.5,\"offset\":42}]}",
            "{\"offsets\":[{\"partition\":1,\"offset\":42.5}]}",
            "{\"offsets\":[{\"partition\":\"1\",\"offset\":42}]}",
            "{\"offsets\":[{\"partition\":1,\"offset\":\"42\"}]}",
            "{\"offsets\":[{\"partition\":1}]}",
            "{\"offsets\":[42]}",
            "{\"offsets\":[{\"partition\":2147483648,\"offset\":42}]}",
            "{\"offsets\":[{\"partition\":1,\"offset\":9223372036854775808}]}",
            "{\"offsets\":[{\"partition\":1,\"offset\":42},{\"partition\":1,\"offset\":43}]}",
            "{\"offsets\":[]}",
            "{\"offsets\":{}}"
        )) {
            JsonObject params = JsonParser.parseString(json).getAsJsonObject();
            assertThrows(IllegalArgumentException.class, () -> KafkaAgent.explicitConsumerGroupOffsets(params, "events"), json);
        }
    }

    @Test
    void topicListingFallsBackWhenDescriptionsAreUnsupported() throws Exception {
        Object result = KafkaAgent.topicListResult(
            Arrays.asList(
                new TopicListing("orders", Uuid.randomUuid(), false),
                new TopicListing("__consumer_offsets", Uuid.randomUuid(), true)
            ),
            names -> {
                throw new ExecutionException(new UnsupportedVersionException("The version of API is not supported."));
            }
        );

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> topics = (List<Map<String, Object>>) ((Map<String, Object>) result).get("topics");
        assertEquals(Arrays.asList("__consumer_offsets", "orders"), topics.stream().map(topic -> topic.get("name")).toList());
        assertEquals(true, topics.get(0).get("internal"));
        assertFalse(topics.get(0).containsKey("partitions"));
        assertFalse(topics.get(1).containsKey("partitions"));
    }

    @Test
    void topicListingFallsBackWhenDescriptionsTimeOut() throws Exception {
        Object result = KafkaAgent.topicListResult(
            Arrays.asList(
                new TopicListing("orders", Uuid.randomUuid(), false),
                new TopicListing("payments", Uuid.randomUuid(), false)
            ),
            names -> {
                throw new java.util.concurrent.TimeoutException("describeTopics timed out");
            }
        );

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> topics = (List<Map<String, Object>>) ((Map<String, Object>) result).get("topics");
        assertEquals(Arrays.asList("orders", "payments"), topics.stream().map(topic -> topic.get("name")).toList());
        assertFalse(topics.get(0).containsKey("partitions"));
        assertFalse(topics.get(1).containsKey("replicationFactor"));
    }

    @Test
    void topicListingPreservesNonVersionDescriptionErrors() {
        IllegalStateException failure = new IllegalStateException("metadata authorization failed");

        IllegalStateException thrown = assertThrows(IllegalStateException.class, () -> KafkaAgent.topicListResult(
            Collections.singletonList(new TopicListing("orders", Uuid.randomUuid(), false)),
            names -> {
                throw failure;
            }
        ));

        assertEquals(failure, thrown);
    }

    @Test
    void topicListingReturnsMetadataWithoutRequestingOffsets() throws Exception {
        Node leader = new Node(1, "broker-1", 9092);
        Node replica = new Node(2, "broker-2", 9092);
        TopicDescription description = new TopicDescription(
            "orders",
            false,
            Collections.singletonList(new TopicPartitionInfo(
                0,
                leader,
                Arrays.asList(leader, replica),
                Collections.singletonList(leader)
            ))
        );

        var listings = ListTopicsResult.class.getDeclaredConstructor(KafkaFuture.class);
        listings.setAccessible(true);
        var descriptions = DescribeTopicsResult.class.getDeclaredMethod("ofTopicNames", Map.class);
        descriptions.setAccessible(true);
        var calls = new ArrayList<String>();
        Admin admin = (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
            (proxy, method, args) -> {
                calls.add(method.getName());
                return switch (method.getName()) {
                    case "listTopics" -> listings.newInstance(KafkaFuture.completedFuture(
                        Map.of("orders", new TopicListing("orders", Uuid.randomUuid(), false))));
                    case "describeTopics" -> {
                        assertEquals(Set.of("orders"), args[0]);
                        yield descriptions.invoke(null, Map.of("orders", KafkaFuture.completedFuture(description)));
                    }
                    default -> throw new AssertionError("Unexpected Kafka request: " + method.getName());
                };
            });
        Object result = KafkaAgent.listTopics(admin, 1000);
        assertEquals(List.of("listTopics", "describeTopics"), calls);

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> topics = (List<Map<String, Object>>) ((Map<String, Object>) result).get("topics");
        assertEquals(1, topics.size());
        assertEquals(1, topics.get(0).get("partitions"));
        assertEquals(2, topics.get(0).get("replicationFactor"));
        assertEquals(false, topics.get(0).get("internal"));
        assertFalse(topics.get(0).containsKey("messageCount"));
    }

    @Test
    void topicMessageCountsPreserveHealthyTopicWhenAnotherDescriptionTimesOut() throws Exception {
        var leader = new Node(1, "broker-1", 9092);
        var partition = new TopicPartitionInfo(0, leader, List.of(leader), List.of(leader));
        var orders = new TopicDescription("orders", false, List.of(partition));
        var ordersPartition = new TopicPartition("orders", 0);
        var topicDescriptions = new LinkedHashMap<String, KafkaFuture<TopicDescription>>();
        topicDescriptions.put("slow", new KafkaFutureImpl<>());
        topicDescriptions.put("orders", KafkaFuture.completedFuture(orders));

        var descriptions = DescribeTopicsResult.class.getDeclaredMethod("ofTopicNames", Map.class);
        descriptions.setAccessible(true);
        var offsetCalls = new AtomicInteger();
        Admin admin = (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "describeTopics" -> {
                    assertEquals(Set.of("slow", "orders"), args[0]);
                    yield descriptions.invoke(null, topicDescriptions);
                }
                case "listOffsets" -> {
                    assertEquals(Set.of(ordersPartition), ((Map<?, ?>) args[0]).keySet());
                    long offset = offsetCalls.getAndIncrement() == 0 ? 20 : 140;
                    yield new ListOffsetsResult(Map.of(ordersPartition, KafkaFuture.completedFuture(
                        new ListOffsetsResult.ListOffsetsResultInfo(offset, -1, Optional.empty()))));
                }
                default -> throw new AssertionError("Unexpected Kafka request: " + method.getName());
            });

        assertEquals(Map.of("orders", 120L),
            KafkaAgent.getTopicMessageCounts(admin, Set.of("slow", "orders"), 1_000));
        assertEquals(2, offsetCalls.get());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void topicMessageCountsPreserveCompletedTopicsWhenAnotherPartitionFails(boolean timesOut) throws Exception {
        var leader = new Node(1, "broker-1", 9092);
        var partition = new TopicPartitionInfo(0, leader, List.of(leader), List.of(leader));
        var secondPartition = new TopicPartitionInfo(1, leader, List.of(leader), List.of(leader));
        var descriptions = List.of(
            new TopicDescription("partial", false, List.of(partition, secondPartition)),
            new TopicDescription("orders", false, List.of(partition)),
            new TopicDescription("empty", false, List.of(partition))
        );
        var calls = new AtomicInteger();
        var unavailable = new KafkaFutureImpl<ListOffsetsResult.ListOffsetsResultInfo>();
        if (!timesOut) unavailable.completeExceptionally(new LeaderNotAvailableException("partition leader unavailable"));
        Admin admin = (Admin) Proxy.newProxyInstance(Admin.class.getClassLoader(), new Class<?>[] {Admin.class},
            (proxy, method, args) -> {
                assertEquals("listOffsets", method.getName());
                assertEquals(Set.of(new TopicPartition("partial", 0), new TopicPartition("partial", 1), new TopicPartition("orders", 0),
                    new TopicPartition("empty", 0)), ((Map<?, ?>) args[0]).keySet());
                boolean earliest = calls.getAndIncrement() == 0;
                return new ListOffsetsResult(Map.of(
                    new TopicPartition("partial", 0), KafkaFuture.completedFuture(
                        new ListOffsetsResult.ListOffsetsResultInfo(earliest ? 0 : 42, -1, Optional.empty())),
                    new TopicPartition("partial", 1), earliest ? KafkaFuture.completedFuture(
                        new ListOffsetsResult.ListOffsetsResultInfo(0, -1, Optional.empty())) : unavailable,
                    new TopicPartition("orders", 0), KafkaFuture.completedFuture(
                        new ListOffsetsResult.ListOffsetsResultInfo(earliest ? 20 : 140, -1, Optional.empty())),
                    new TopicPartition("empty", 0), KafkaFuture.completedFuture(
                        new ListOffsetsResult.ListOffsetsResultInfo(7, -1, Optional.empty()))
                ));
            });

        assertEquals(Map.of("orders", 120L, "empty", 0L),
            KafkaAgent.loadTopicMessageCounts(admin, descriptions, System.currentTimeMillis() + 500));
        assertEquals(2, calls.get());
    }

    @Test
    void legacyStatsFallbackRequiresAnUnsupportedVersionException() {
        assertTrue(KafkaAgent.hasUnsupportedVersionException(new ExecutionException(
            new UnsupportedVersionException(
                "MetadataRequest versions older than 4 don't support the allowAutoTopicCreation field"
            )
        )));
        assertFalse(KafkaAgent.hasUnsupportedVersionException(
            new IllegalStateException("broker reports unsupported version text")
        ));
    }

    @Test
    void legacyTopicStatsRequireAnExistingTopicFromAllTopicMetadata() {
        var error = assertThrows(
            org.apache.kafka.common.errors.UnknownTopicOrPartitionException.class,
            () -> KafkaAgent.requireExistingTopic(Collections.singleton("payments"), "orders")
        );

        assertTrue(error.getMessage().contains("orders"));
    }

    @Test
    void legacyTopicStatsConsumerUsesCompatibleMetadataOnlyForConnectedSessions() {
        assertThrows(IllegalStateException.class, () -> KafkaAgent.topicStatsConsumerProperties(null));

        JsonObject connection = new JsonObject();
        connection.addProperty("bootstrap_servers", "legacy-broker:9092");
        Properties properties = KafkaAgent.topicStatsConsumerProperties(connection);

        assertEquals("true", properties.getProperty("allow.auto.create.topics"));
        assertEquals("false", properties.getProperty("enable.auto.commit"));
    }

    @Test
    void legacyTopicStatsPreserveTheExistingStatsShape() {
        Node leader = new Node(1, "broker-1", 9092);
        Node replica = new Node(2, "broker-2", 9092);
        PartitionInfo partition = new PartitionInfo(
            "orders",
            0,
            leader,
            new Node[] { leader, replica },
            new Node[] { leader }
        );
        TopicPartition topicPartition = new TopicPartition("orders", 0);

        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) KafkaAgent.legacyTopicStatsResult(
            "orders",
            Collections.singletonList(partition),
            Collections.singletonMap(topicPartition, 4L),
            Collections.singletonMap(topicPartition, 10L)
        );

        assertEquals("orders", result.get("name"));
        assertEquals(1, result.get("partitions"));
        assertEquals(2, result.get("replicationFactor"));
        assertEquals(6L, result.get("totalMessages"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> partitionStats = (List<Map<String, Object>>) result.get("partitionStats");
        assertEquals(List.of(1, 2), partitionStats.get(0).get("replicas"));
        assertEquals(Collections.singletonList(1), partitionStats.get(0).get("isr"));
        assertEquals(4L, partitionStats.get(0).get("beginOffset"));
        assertEquals(10L, partitionStats.get(0).get("endOffset"));
    }

    @Test
    void topicConfigReturnsAnExplicitUnsupportedMarkerForLegacyBrokers() throws Exception {
        var result = KafkaAgent.topicConfigResult(() -> {
            throw new ExecutionException(new UnsupportedVersionException(
                "The node does not support DESCRIBE_CONFIGS"
            ));
        });

        assertEquals(Collections.emptyMap(), result.get("configs"));
        assertEquals(false, result.get("configSupported"));
        assertTrue(((String) result.get("unsupportedReason")).contains("DescribeConfigs"));
    }

    @Test
    void topicConfigPreservesModernConfigEntries() throws Exception {
        Config config = new Config(Collections.singletonList(new ConfigEntry("retention.ms", "60000")));

        var result = KafkaAgent.topicConfigResult(() -> config);
        @SuppressWarnings("unchecked")
        Map<String, Map<String, Object>> configs = (Map<String, Map<String, Object>>) result.get("configs");

        assertEquals("60000", configs.get("retention.ms").get("value"));
        assertFalse(result.containsKey("configSupported"));
    }

    @Test
    void topicConfigPreservesNonVersionFailures() {
        IllegalStateException failure = new IllegalStateException("broker reports unsupported version text");

        IllegalStateException thrown = assertThrows(
            IllegalStateException.class,
            () -> KafkaAgent.topicConfigResult(() -> {
                throw failure;
            })
        );

        assertEquals(failure, thrown);
    }

    @Test
    void resolvesBootstrapServersFromKafka11ZooKeeperRegistrationWithChroot() throws Exception {
        Path snapshots = Files.createDirectory(tempDir.resolve("snapshots"));
        Path logs = Files.createDirectory(tempDir.resolve("logs"));
        ZooKeeperServer server = new ZooKeeperServer(snapshots.toFile(), logs.toFile(), 2_000);
        NIOServerCnxnFactory factory = new NIOServerCnxnFactory();
        factory.configure(new InetSocketAddress("127.0.0.1", 0), 10);
        factory.startup(server);

        ZooKeeper client = null;
        String previousSaslSetting = System.getProperty("zookeeper.sasl.client");
        try {
            CountDownLatch connected = new CountDownLatch(1);
            System.setProperty("zookeeper.sasl.client", "false");
            client = new ZooKeeper("127.0.0.1:" + factory.getLocalPort(), 5_000, event -> {
                if (event.getState() == Watcher.Event.KeeperState.SyncConnected) connected.countDown();
            });
            assertTrue(connected.await(5, TimeUnit.SECONDS));
            client.create("/kafka", new byte[0], ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.PERSISTENT);
            client.create("/kafka/brokers", new byte[0], ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.PERSISTENT);
            client.create("/kafka/brokers/ids", new byte[0], ZooDefs.Ids.OPEN_ACL_UNSAFE, CreateMode.PERSISTENT);
            client.create(
                "/kafka/brokers/ids/0",
                "{\"listener_security_protocol_map\":{\"PLAINTEXT\":\"PLAINTEXT\"},\"endpoints\":[\"PLAINTEXT://legacy-broker:9092\"]}".getBytes(StandardCharsets.UTF_8),
                ZooDefs.Ids.OPEN_ACL_UNSAFE,
                CreateMode.EPHEMERAL
            );

            JsonObject connection = new JsonObject();
            connection.addProperty("zookeeper_connect_string", "127.0.0.1:" + factory.getLocalPort() + "/kafka");
            connection.addProperty("security_protocol", "PLAINTEXT");
            connection.addProperty("zookeeper_connection_timeout_ms", 5_000);

            JsonObject resolved = KafkaAgent.resolveBrokerConnection(connection);

            assertEquals("legacy-broker:9092", resolved.get("bootstrap_servers").getAsString());
        } finally {
            if (client != null) client.close();
            factory.shutdown();
            server.shutdown();
            server.getTxnLogFactory().close();
            if (previousSaslSetting == null) {
                System.clearProperty("zookeeper.sasl.client");
            } else {
                System.setProperty("zookeeper.sasl.client", previousSaslSetting);
            }
        }
    }

    @Test
    void zooKeeperClientConfigPreservesSaslAndTlsSystemDefaults() {
        Map<String, String> previous = preserveSystemProperties(
            "zookeeper.sasl.client",
            "zookeeper.sasl.clientconfig",
            "zookeeper.client.secure",
            "zookeeper.clientCnxnSocket",
            "zookeeper.ssl.trustStore.location",
            "java.security.auth.login.config"
        );
        try {
            System.setProperty("zookeeper.sasl.client", "true");
            System.setProperty("zookeeper.sasl.clientconfig", "DbxZooKeeperClient");
            System.setProperty("zookeeper.client.secure", "true");
            System.setProperty("zookeeper.clientCnxnSocket", "org.apache.zookeeper.ClientCnxnSocketNetty");
            System.setProperty("zookeeper.ssl.trustStore.location", "/etc/dbx/zookeeper-truststore.p12");
            System.setProperty("java.security.auth.login.config", "/etc/dbx/zookeeper-jaas.conf");

            ZKClientConfig config = KafkaAgent.zooKeeperClientConfig(new JsonObject());

            assertTrue(config.isSaslClientEnabled());
            assertEquals("DbxZooKeeperClient", config.getProperty("zookeeper.sasl.clientconfig"));
            assertEquals("true", config.getProperty("zookeeper.client.secure"));
            assertEquals(
                "org.apache.zookeeper.ClientCnxnSocketNetty",
                config.getProperty("zookeeper.clientCnxnSocket")
            );
            assertEquals(
                "/etc/dbx/zookeeper-truststore.p12",
                config.getProperty("zookeeper.ssl.trustStore.location")
            );
            assertEquals("/etc/dbx/zookeeper-jaas.conf", config.getJaasConfKey());
        } finally {
            restoreSystemProperties(previous);
        }
    }

    @Test
    void zooKeeperClientConfigAppliesPerConnectionSaslAndTlsOverridesWithoutChangingJvmState() {
        Map<String, String> previous = preserveSystemProperties(
            "zookeeper.sasl.client",
            "zookeeper.sasl.clientconfig",
            "zookeeper.client.secure",
            "zookeeper.clientCnxnSocket",
            "zookeeper.ssl.keyStore.location"
        );
        try {
            System.setProperty("zookeeper.sasl.client", "false");
            System.setProperty("zookeeper.client.secure", "false");

            JsonObject properties = new JsonObject();
            properties.addProperty("zookeeper.sasl.client", "true");
            properties.addProperty("zookeeper.sasl.clientconfig", "DbxZooKeeperClient");
            properties.addProperty("zookeeper.client.secure", "true");
            properties.addProperty("zookeeper.clientCnxnSocket", "org.apache.zookeeper.ClientCnxnSocketNetty");
            properties.addProperty("zookeeper.ssl.keyStore.location", "/etc/dbx/zookeeper-keystore.p12");
            properties.addProperty("security.protocol", "SASL_SSL");
            JsonObject connection = new JsonObject();
            connection.add("properties", properties);

            ZKClientConfig config = KafkaAgent.zooKeeperClientConfig(connection);

            assertTrue(config.isSaslClientEnabled());
            assertEquals("DbxZooKeeperClient", config.getProperty("zookeeper.sasl.clientconfig"));
            assertEquals("true", config.getProperty("zookeeper.client.secure"));
            assertEquals(
                "org.apache.zookeeper.ClientCnxnSocketNetty",
                config.getProperty("zookeeper.clientCnxnSocket")
            );
            assertEquals(
                "/etc/dbx/zookeeper-keystore.p12",
                config.getProperty("zookeeper.ssl.keyStore.location")
            );
            assertNull(config.getProperty("security.protocol"));
            assertEquals("false", System.getProperty("zookeeper.sasl.client"));
            assertEquals("false", System.getProperty("zookeeper.client.secure"));
        } finally {
            restoreSystemProperties(previous);
        }
    }

    @Test
    void brokerEndpointsUseListenerSecurityProtocolMapForNamedListenersAndKeepBrokerOrder() {
        List<JsonObject> registrations = Arrays.asList(
            broker("{\"listener_security_protocol_map\":{\"INTERNAL\":\"PLAINTEXT\",\"CLIENT\":\"SASL_SSL\"},\"endpoints\":[\"INTERNAL://broker-2:9092\",\"CLIENT://public-2:9093\"]}"),
            broker("{\"listener_security_protocol_map\":{\"INTERNAL\":\"PLAINTEXT\",\"CLIENT\":\"SASL_SSL\"},\"endpoints\":[\"CLIENT://public-1:9093\",\"INTERNAL://broker-1:9092\"]}")
        );

        assertEquals("public-2:9093,public-1:9093", KafkaAgent.brokerEndpoints(registrations, "SASL_SSL"));
    }

    @Test
    void kafkaClientPropertiesExcludeZooKeeperSecuritySettings() {
        JsonObject properties = new JsonObject();
        properties.addProperty("client.id", "dbx");
        properties.addProperty("zookeeper.sasl.client", "true");
        properties.addProperty("zookeeper.ssl.trustStore.password", "secret");
        JsonObject connection = new JsonObject();
        connection.add("properties", properties);

        Properties kafkaProperties = new Properties();
        KafkaAgent.applyConnectionProperties(connection, kafkaProperties);

        assertEquals("dbx", kafkaProperties.getProperty("client.id"));
        assertNull(kafkaProperties.getProperty("zookeeper.sasl.client"));
        assertNull(kafkaProperties.getProperty("zookeeper.ssl.trustStore.password"));
    }

    @Test
    void reverseDnsIsSkippedOnlyForSupportedNonKerberosSaslMechanisms() {
        assertTrue(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SASL_PLAINTEXT", "PLAIN")));
        assertTrue(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SASL_SSL", "SCRAM-SHA-512")));
        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SASL_PLAINTEXT", "GSSAPI")));
        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "PLAINTEXT", "PLAIN")));
        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SSL", "PLAIN")));
        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SASL_PLAINTEXT", "CUSTOM")));
        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connectionWithSecurity(
            "SASL_PLAINTEXT", "")));
    }

    @Test
    void explicitKafkaPropertiesControlReverseDnsMode() {
        JsonObject connection = connectionWithSecurity("SASL_PLAINTEXT", "PLAIN");
        JsonObject properties = new JsonObject();
        properties.addProperty("security.protocol", "SASL_SSL");
        properties.addProperty("sasl.mechanism", "GSSAPI");
        connection.add("properties", properties);

        assertFalse(KafkaAgent.shouldAvoidSaslReverseDns(connection));
    }

    @Test
    void producerDefaultsToLegacyCompatibleNonIdempotentDelivery() {
        JsonObject connection = new JsonObject();
        connection.addProperty("bootstrap_servers", "legacy-broker:9092");

        Properties properties = KafkaAgent.producerProperties(connection);

        assertEquals("all", properties.getProperty(ProducerConfig.ACKS_CONFIG));
        assertEquals("false", properties.getProperty(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG));
    }

    private static JsonObject connectionWithSecurity(String protocol, String mechanism) {
        JsonObject connection = new JsonObject();
        connection.addProperty("security_protocol", protocol);
        connection.addProperty("sasl_mechanism", mechanism);
        return connection;
    }

    @Test
    void producerAllowsExplicitIdempotenceForModernBrokers() {
        JsonObject extraProperties = new JsonObject();
        extraProperties.addProperty(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, "true");
        JsonObject connection = new JsonObject();
        connection.addProperty("bootstrap_servers", "modern-broker:9092");
        connection.add("properties", extraProperties);

        Properties properties = KafkaAgent.producerProperties(connection);

        assertEquals("true", properties.getProperty(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG));
    }

    @Test
    void brokerEndpointsFallBackToLegacyHostAndPort() {
        assertEquals("legacy-broker:9092", KafkaAgent.brokerEndpoints(
            Collections.singletonList(broker("{\"host\":\"legacy-broker\",\"port\":9092}")), "PLAINTEXT"));
    }

    @Test
    void brokerEndpointsSkipMalformedRegistrationWhenAnotherBrokerIsUsable() {
        assertEquals("healthy-broker:9092", KafkaAgent.brokerEndpoints(Arrays.asList(
            broker("{\"host\":\"broken\",\"port\":\"not-a-port\"}"),
            broker("{\"host\":\"healthy-broker\",\"port\":9092}")
        ), "PLAINTEXT"));
    }

    @Test
    void brokerEndpointsRejectRegistrationsWithoutUsableAddresses() {
        var error = org.junit.jupiter.api.Assertions.assertThrows(IllegalArgumentException.class,
            () -> KafkaAgent.brokerEndpoints(Collections.singletonList(broker("{\"endpoints\":[]}")), "PLAINTEXT"));
        assertTrue(error.getMessage().contains("usable Kafka broker endpoints"));
    }

    @Test
    void peekConsumerPropertiesReuseResolvedConnection() {
        JsonObject resolved = new JsonObject();
        resolved.addProperty("bootstrap_servers", "legacy-broker:9092");
        resolved.addProperty("security_protocol", "PLAINTEXT");

        Properties properties = KafkaAgent.peekConsumerProperties(resolved, 25);

        assertEquals("legacy-broker:9092", properties.getProperty("bootstrap.servers"));
        assertEquals(25, properties.get("max.poll.records"));
    }

    @Test
    void aclDisabledDetectionOnlyAcceptsKnownAuthorizerErrors() {
        Exception disabled = new RuntimeException(
            "ACL probe failed",
            new IllegalStateException("No Authorizer is configured on the broker")
        );

        assertTrue(KafkaAgent.isAclDisabledError(disabled));
        assertFalse(KafkaAgent.isAclDisabledError(new RuntimeException("Timed out waiting for broker response")));
    }

    @Test
    void metadataQuorumControllerUsesMatchingBrokerEndpoint() {
        Map<String, Object> controller = KafkaAgent.metadataQuorumControllerToMap(
            1,
            Arrays.asList(
                new Node(1, "broker-1", 9092),
                new Node(2, "broker-2", 9092)
            ),
            Collections.emptyMap()
        );

        assertEquals(1, controller.get("id"));
        assertEquals("broker-1", controller.get("host"));
        assertEquals(9092, controller.get("port"));
    }

    @Test
    void metadataQuorumControllerUsesIsolatedControllerEndpoint() {
        Map<String, Object> controller = KafkaAgent.metadataQuorumControllerToMap(
            9,
            Collections.singletonList(new Node(1, "broker-1", 9092)),
            Collections.singletonMap(
                9,
                Collections.singletonList(new RaftVoterEndpoint("CONTROLLER", "controller-9", 19093))
            )
        );

        assertEquals(9, controller.get("id"));
        assertEquals("controller-9", controller.get("host"));
        assertEquals(19093, controller.get("port"));
    }

    @Test
    void metadataQuorumControllerKeepsLeaderIdWithoutEndpoint() {
        Map<String, Object> controller = KafkaAgent.metadataQuorumControllerToMap(
            9,
            Collections.singletonList(new Node(1, "broker-1", 9092)),
            Collections.emptyMap()
        );

        assertEquals(Collections.singletonMap("id", 9), controller);
    }

    @Test
    void metadataQuorumControllerReturnsNullWithoutLeader() {
        assertNull(KafkaAgent.metadataQuorumControllerToMap(
            -1,
            Collections.singletonList(new Node(1, "broker-1", 9092)),
            Collections.emptyMap()
        ));
    }

    @Test
    void legacyTopicConfigAppliesSetAndDeleteWithoutLosingExistingOverrides() {
        Config current = new Config(Arrays.asList(
            new ConfigEntry("cleanup.policy", "delete"),
            new ConfigEntry("retention.ms", "60000"),
            new ConfigEntry(
                "segment.bytes",
                "1073741824",
                ConfigEntry.ConfigSource.DYNAMIC_BROKER_CONFIG,
                false,
                false,
                Collections.emptyList(),
                ConfigEntry.ConfigType.LONG,
                null
            )
        ));
        List<AlterConfigOp> ops = Arrays.asList(
            new AlterConfigOp(new ConfigEntry("retention.ms", "120000"), AlterConfigOp.OpType.SET),
            new AlterConfigOp(new ConfigEntry("cleanup.policy", null), AlterConfigOp.OpType.DELETE)
        );

        Map<String, String> merged = KafkaAgent.legacyTopicConfig(current, ops);

        assertEquals(Collections.singletonMap("retention.ms", "120000"), merged);
    }

    @Test
    void legacyTopicConfigRejectsAppendAndSubtractOperations() {
        Config current = new Config(Collections.singletonList(new ConfigEntry("cleanup.policy", "delete")));
        AlterConfigOp append = new AlterConfigOp(new ConfigEntry("cleanup.policy", "compact"), AlterConfigOp.OpType.APPEND);

        var error = org.junit.jupiter.api.Assertions.assertThrows(IllegalArgumentException.class,
            () -> KafkaAgent.legacyTopicConfig(current, Collections.singletonList(append)));
        assertTrue(error.getMessage().contains("APPEND"));
    }
    @Test
    void normalizesPeekOffsetToEarliestAvailableOffset() {
        assertEquals(5L, KafkaAgent.normalizePeekOffset(0, 5, 10));
    }

    @Test
    void normalizesNegativePeekOffsetToEarliestAvailableOffset() {
        assertEquals(0L, KafkaAgent.normalizePeekOffset(-1, 0, 10));
    }

    @Test
    void keepsPeekOffsetWhenItIsWithinAvailableRange() {
        assertEquals(7L, KafkaAgent.normalizePeekOffset(7, 5, 10));
    }

    @Test
    void returnsNoSeekOffsetWhenRequestedOffsetIsAtOrAfterEnd() {
        assertNull(KafkaAgent.normalizePeekOffset(10, 5, 10));
    }

    @Test
    void returnsNoSeekOffsetWhenTopicHasNoReadableMessages() {
        assertNull(KafkaAgent.normalizePeekOffset(0, 5, 5));
    }

    @Test
    void peekStartPositionDefaultsToEarliestForOlderClients() {
        assertEquals(KafkaAgent.PeekStartPosition.EARLIEST,
            KafkaAgent.peekStartPosition(new JsonObject()));
    }

    @Test
    void peekStartPositionRecognizesEveryExplicitMode() {
        JsonObject latest = new JsonObject();
        latest.addProperty("startPosition", "latest");
        JsonObject earliest = new JsonObject();
        earliest.addProperty("startPosition", "earliest");
        JsonObject offset = new JsonObject();
        offset.addProperty("startPosition", "offset");

        assertEquals(KafkaAgent.PeekStartPosition.LATEST, KafkaAgent.peekStartPosition(latest));
        assertEquals(KafkaAgent.PeekStartPosition.EARLIEST, KafkaAgent.peekStartPosition(earliest));
        assertEquals(KafkaAgent.PeekStartPosition.OFFSET, KafkaAgent.peekStartPosition(offset));
    }

    @Test
    void peekStartPositionRejectsUnknownValues() {
        JsonObject params = new JsonObject();
        params.addProperty("startPosition", "middle");

        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.peekStartPosition(params));
    }

    @Test
    void offsetStartPositionAllowsAllPartitionsButRequiresANonNegativeOffset() {
        assertDoesNotThrow(() ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.OFFSET, true, null, 0L, null, null, null));
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.OFFSET, true, 0, null, null, null, null));
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.OFFSET, true, -1, 0L, null, null, null));
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.OFFSET, true, 0, -1L, null, null, null));
    }

    @Test
    void nonOffsetStartPositionsRejectAnOffset() {
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.LATEST, true, 0, 7L, null, null, null));
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.EARLIEST, true, 0, 7L, null, null, null));
    }

    @Test
    void latestSkipsEmptyPartitions() {
        assertNull(KafkaAgent.requestedPeekOffset(
            KafkaAgent.PeekStartPosition.LATEST, null, false, 5L, 5L
        ));
    }

    @Test
    void everyStartPositionRejectsNegativePartitions() {
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.LATEST, true, -1, null, null, null, null));
        assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.EARLIEST, true, -1, null, null, null, null));
    }

    @Test
    void legacyOffsetWithoutStartPositionKeepsTheExistingReadBehavior() {
        KafkaAgent.validatePeekRequest(KafkaAgent.PeekStartPosition.EARLIEST, false, null, 7L, null, null, null);
        assertEquals(7L, KafkaAgent.requestedPeekOffset(
            KafkaAgent.PeekStartPosition.EARLIEST, 7L, true, 0L, 10L
        ));
    }

    @Test
    void explicitEarliestDoesNotReuseAnOffsetFromAnOlderRequest() {
        assertEquals(0L, KafkaAgent.requestedPeekOffset(
            KafkaAgent.PeekStartPosition.EARLIEST, 7L, false, 0L, 10L
        ));
    }

    @Test
    void offsetSortUsesPartitionAsADeterministicTieBreaker() {
        var messages = new java.util.ArrayList<Map<String, Object>>();
        messages.add(Map.of("partition", 2, "offset", 7L));
        messages.add(Map.of("partition", 1, "offset", 7L));
        messages.add(Map.of("partition", 0, "offset", 8L));

        KafkaAgent.sortPeekedMessages(messages, KafkaAgent.PeekStartPosition.OFFSET);

        assertEquals(1, messages.get(0).get("partition"));
        assertEquals(2, messages.get(1).get("partition"));
        assertEquals(8L, messages.get(2).get("offset"));
    }

    @Test
    void splitsMessageWindowAcrossPartitions() {
        assertEquals(4, KafkaAgent.peekMessagesPerPartition(10, 3));
        assertEquals(10, KafkaAgent.peekMessagesPerPartition(10, 1));
    }

    @Test
    void startsLatestMessageWindowNearThePartitionEnd() {
        assertEquals(90L, KafkaAgent.recentPeekStartOffset(0, 100, 10));
        assertEquals(5L, KafkaAgent.recentPeekStartOffset(5, 8, 10));
    }

    @Test
    void latestPeekReportsWhetherTheGlobalBudgetCanCoverEveryPartitionQuota() {
        assertFalse(KafkaAgent.latestPeekBudgetLimited(20, 50));
        assertTrue(KafkaAgent.latestPeekBudgetLimited(20, 51));
        assertTrue(KafkaAgent.latestPeekBudgetLimited(100, 11));
        assertEquals(4, KafkaAgent.peekMessagesPerPartition(10, 3));
    }

    @Test
    void latestPeekSharesTheGlobalScanBudgetAcrossManyPartitions() {
        assertEquals(20, KafkaAgent.latestPeekMessagesPerPartition(20, 3));
        assertEquals(19, KafkaAgent.latestPeekMessagesPerPartition(20, 51));
        assertEquals(16, KafkaAgent.latestPeekMessagesPerPartition(20, 60));
        assertEquals(10, KafkaAgent.latestPeekMessagesPerPartition(20, 100));
        assertEquals(90, KafkaAgent.latestPeekMessagesPerPartition(100, 11));
        assertEquals(1_000, KafkaAgent.peekScanLimit(
            100, 11, KafkaAgent.PeekStartPosition.LATEST
        ));
    }

    @Test
    void peekWindowCalculationDoesNotOverflow() {
        assertEquals(1, KafkaAgent.peekMessagesPerPartition(
            Integer.MAX_VALUE, Integer.MAX_VALUE
        ));
    }

    @Test
    void latestPeekExpandsBackwardAcrossSparseOffsetGaps() {
        assertEquals(6L, KafkaAgent.recentPeekStartOffset(0L, 11L, 5));
        assertEquals(0L, KafkaAgent.previousLatestPeekStartOffset(0L, 6L, 5L));
        assertEquals(12L, KafkaAgent.previousLatestPeekStartOffset(0L, 32L, 10L));
    }

    @Test
    void latestPeekRetainsTheNewestRecordsFromAnExpandedRange() {
        Deque<Long> latestOffsets = new ArrayDeque<>();
        for (long offset = 86L; offset <= 95L; offset++) {
            KafkaAgent.retainLatestPeekRecord(latestOffsets, offset, 4);
        }

        assertEquals(List.of(92L, 93L, 94L, 95L), new ArrayList<>(latestOffsets));
    }

    @Test
    void peekCountMustStayWithinTheServiceLimit() {
        assertEquals(100, KafkaAgent.validatedPeekCount(100));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatedPeekCount(0));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatedPeekCount(101));
    }

    @Test
    void peekUsesTheConfiguredConsumerRequestTimeout() {
        Properties properties = new Properties();
        properties.put("request.timeout.ms", "1500");

        assertEquals(1_500, KafkaAgent.peekRequestTimeoutMs(new JsonObject(), properties));
    }

    @Test
    void peekRequestTimeoutPrefersTheConnectionOverrideAndRejectsInvalidValues() {
        Properties properties = new Properties();
        properties.put("request.timeout.ms", "1500");
        JsonObject connection = new JsonObject();
        connection.addProperty("request_timeout_ms", 2_500);

        assertEquals(2_500, KafkaAgent.peekRequestTimeoutMs(connection, properties));

        properties.put("request.timeout.ms", "0");
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.peekRequestTimeoutMs(new JsonObject(), properties));
    }

    @Test
    void incompletePeekResultsAreExplicitlyMarked() {
        Map<String, Object> partial = KafkaAgent.peekMessagesResult(List.of(), true);
        Map<String, Object> complete = KafkaAgent.peekMessagesResult(List.of(), false);

        assertEquals(true, partial.get("incomplete"));
        assertEquals(false, complete.get("incomplete"));
    }

    @Test
    void resolvePeekPartitionsUsesSinglePartitionWhenSpecified() {
        var partitions = KafkaAgent.resolvePeekPartitions("events", 2, List.of(0, 1, 2));
        assertEquals(1, partitions.size());
        assertEquals(2, partitions.get(0).partition());
        assertEquals("events", partitions.get(0).topic());
    }

    @Test
    void resolvePeekPartitionsRejectsMissingPartitionBeforeOffsetLookup() {
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.resolvePeekPartitions("events", 5, List.of(0, 1, 2))
        );

        assertEquals(
            "Kafka partition 5 does not exist for topic 'events'. Available partitions: 0, 1, 2",
            error.getMessage()
        );
    }

    @Test
    void resolvePeekPartitionsKeepsRequestedPartitionAfterMetadataLookup() {
        var partitions = KafkaAgent.resolvePeekPartitions("events", 1, List.of(0, 1, 2));

        assertEquals(List.of(1), partitions.stream().map(TopicPartition::partition).toList());
    }

    @Test
    void resolvePeekPartitionsUsesAllPartitionsWhenUnspecified() {
        var partitions = KafkaAgent.resolvePeekPartitions("events", null, List.of(2, 0, 1));
        assertEquals(List.of(0, 1, 2), partitions.stream().map(org.apache.kafka.common.TopicPartition::partition).toList());
    }

    @Test
    void sortPeekedMessagesOrdersByTimestampThenPartitionThenOffset() {
        var messages = new java.util.ArrayList<Map<String, Object>>();
        messages.add(Map.of("timestamp", 20L, "partition", 1, "offset", 1L));
        messages.add(Map.of("timestamp", 10L, "partition", 0, "offset", 5L));
        messages.add(Map.of("timestamp", 10L, "partition", 0, "offset", 2L));
        messages.add(Map.of("timestamp", 10L, "partition", 1, "offset", 0L));
        KafkaAgent.sortPeekedMessages(messages);
        assertEquals(2L, messages.get(0).get("offset"));
        assertEquals(5L, messages.get(1).get("offset"));
        assertEquals(1, messages.get(2).get("partition"));
        assertEquals(20L, messages.get(3).get("timestamp"));
    }

    @Test
    void sortPeekedMessagesCanOrderNewestFirst() {
        var messages = new java.util.ArrayList<Map<String, Object>>();
        messages.add(Map.of("timestamp", 20L, "partition", 1, "offset", 1L));
        messages.add(Map.of("timestamp", 10L, "partition", 0, "offset", 5L));
        messages.add(Map.of("timestamp", 10L, "partition", 0, "offset", 2L));
        messages.add(Map.of("timestamp", 10L, "partition", 1, "offset", 0L));

        KafkaAgent.sortPeekedMessages(messages, KafkaAgent.PeekStartPosition.LATEST);

        assertEquals(20L, messages.get(0).get("timestamp"));
        assertEquals(0, messages.get(1).get("partition"));
        assertEquals(5L, messages.get(1).get("offset"));
        assertEquals(2L, messages.get(2).get("offset"));
        assertEquals(1, messages.get(3).get("partition"));
    }

    @Test
    void latestPeekKeepsTheFullQuotaWhenItFitsTheGlobalScanBudget() {
        assertEquals(1_000, KafkaAgent.peekScanLimit(
            100, 10, KafkaAgent.PeekStartPosition.LATEST
        ));
        assertEquals(100, KafkaAgent.latestPeekMessagesPerPartition(100, 10));
        assertEquals(20, KafkaAgent.latestPeekMessagesPerPartition(20, 50));
    }

    @Test
    void latestPeekRejectsTopicsWhosePartitionCountAloneExceedsTheScanBudget() {
        IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () ->
            KafkaAgent.latestPeekMessagesPerPartition(20, 1_001)
        );

        assertTrue(error.getMessage().contains("select a partition"));
    }

    @Test
    void latestPeekGloballyMergesInterleavedPartitionTimelinesBeforeLimiting() {
        var messages = new java.util.ArrayList<Map<String, Object>>();
        messages.add(Map.of("timestamp", 101L, "partition", 0, "offset", 8L));
        messages.add(Map.of("timestamp", 105L, "partition", 1, "offset", 3L));
        messages.add(Map.of("timestamp", 103L, "partition", 2, "offset", 9L));
        messages.add(Map.of("timestamp", 104L, "partition", 0, "offset", 9L));
        messages.add(Map.of("timestamp", 102L, "partition", 1, "offset", 2L));

        List<Map<String, Object>> latest = KafkaAgent.sortAndLimitPeekedMessages(
            messages, 3, KafkaAgent.PeekStartPosition.LATEST
        );

        assertEquals(List.of(105L, 104L, 103L), latest.stream()
            .map(message -> ((Number) message.get("timestamp")).longValue())
            .toList());
    }

    @Test
    void sortPeekedMessagesOrdersOffsetModeByOffsetAscending() {
        var messages = new java.util.ArrayList<Map<String, Object>>();
        messages.add(Map.of("timestamp", 10L, "partition", 0, "offset", 5L));
        messages.add(Map.of("timestamp", 30L, "partition", 0, "offset", 2L));
        messages.add(Map.of("timestamp", 20L, "partition", 0, "offset", 3L));

        KafkaAgent.sortPeekedMessages(messages, KafkaAgent.PeekStartPosition.OFFSET);

        assertEquals(2L, messages.get(0).get("offset"));
        assertEquals(3L, messages.get(1).get("offset"));
        assertEquals(5L, messages.get(2).get("offset"));
    }

    @Test
    void allPeekPartitionsCaughtUpRequiresEveryPartitionAtEndOffset() {
        TopicPartition p0 = new TopicPartition("events", 0);
        TopicPartition p1 = new TopicPartition("events", 1);
        Map<TopicPartition, Long> endOffsets = Map.of(p0, 10L, p1, 5L);

        assertFalse(KafkaAgent.allPeekPartitionsCaughtUp(
            List.of(p0, p1),
            Map.of(p0, 10L, p1, 4L),
            endOffsets
        ));
        assertTrue(KafkaAgent.allPeekPartitionsCaughtUp(
            List.of(p0, p1),
            Map.of(p0, 10L, p1, 5L),
            endOffsets
        ));
    }

    @Test
    void peekCompletionStopsAfterEachPartitionSuppliesItsQuota() {
        TopicPartition p0 = new TopicPartition("events", 0);
        TopicPartition p1 = new TopicPartition("events", 1);
        List<TopicPartition> partitions = List.of(p0, p1);
        Map<TopicPartition, Long> endOffsets = Map.of(p0, 100L, p1, 100L);

        assertTrue(KafkaAgent.allPeekPartitionsComplete(
            partitions,
            Map.of(p0, 0, p1, 0),
            Map.of(p0, 1L, p1, 1L),
            endOffsets
        ));
        assertFalse(KafkaAgent.allPeekPartitionsComplete(
            partitions,
            Map.of(p0, 0, p1, 1),
            Map.of(p0, 1L, p1, 1L),
            endOffsets
        ));
        assertTrue(KafkaAgent.allPeekPartitionsComplete(
            partitions,
            Map.of(p0, 0, p1, 1),
            Map.of(p0, 1L, p1, 100L),
            endOffsets
        ));
    }

    @Test
    void collectPeekedMessagesRetriesAfterEmptyFirstPoll() {
        TopicPartition tp = new TopicPartition("events", 0);
        ConsumerRecord<String, byte[]> record = new ConsumerRecord<>(
            "events",
            0,
            7L,
            "k",
            "hello".getBytes(StandardCharsets.UTF_8)
        );
        Map<TopicPartition, List<ConsumerRecord<String, byte[]>>> batch = new HashMap<>();
        batch.put(tp, List.of(record));
        ConsumerRecords<String, byte[]> withData = new ConsumerRecords<>(batch);

        AtomicInteger polls = new AtomicInteger();
        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> polls.getAndIncrement() == 0 ? ConsumerRecords.empty() : withData,
            () -> polls.get() >= 2,
            ignored -> true,
            List.of(tp),
            1,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(2, polls.get());
        assertEquals(1, messages.size());
        assertEquals(7L, messages.get(0).get("offset"));
        assertEquals("hello", messages.get(0).get("payloadText"));
    }

    @Test
    void collectPeekedMessagesNewestFirstWalksBackwardBatchByBatch() {
        TopicPartition tp = new TopicPartition("events", 0);
        // 模拟稀疏日志窗口 [0, 1200)：每个 500 条宽的批次里只有少量真实记录，
        // 首批从 700 读起，消费尽后回退到 200，再回退到窗口左端 0 后停止。
        Map<Long, List<Long>> offsetsByBatchStart = new LinkedHashMap<>();
        offsetsByBatchStart.put(700L, List.of(709L, 809L, 909L));
        offsetsByBatchStart.put(200L, List.of(209L, 309L));
        offsetsByBatchStart.put(0L, List.of(9L, 109L));
        Map<Long, Long> batchEndByBatchStart = Map.of(700L, 1200L, 200L, 700L, 0L, 200L);

        AtomicLong position = new AtomicLong(700L);
        List<Long> seekTargets = new ArrayList<>();
        AtomicInteger polls = new AtomicInteger();
        KafkaAgent.PeekRecordPoller poller = timeout -> {
            polls.incrementAndGet();
            long batchStart = position.get();
            List<ConsumerRecord<String, byte[]>> records = new ArrayList<>();
            for (long offset : offsetsByBatchStart.getOrDefault(batchStart, List.of())) {
                records.add(new ConsumerRecord<>(
                    "events", 0, offset, "k", "v".getBytes(StandardCharsets.UTF_8)
                ));
            }
            position.set(batchEndByBatchStart.getOrDefault(batchStart, batchStart));
            return records.isEmpty()
                ? ConsumerRecords.empty()
                : new ConsumerRecords<>(Map.of(tp, records));
        };

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessagesNewestFirst(
            poller,
            partition -> position.get(),
            (partition, offset) -> {
                seekTargets.add(offset);
                position.set(offset);
            },
            record -> true,
            List.of(tp),
            Map.of(tp, 0L),
            Map.of(tp, 1200L),
            8,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(List.of(200L, 0L), seekTargets);
        assertEquals(3, polls.get());
        assertEquals(
            List.of(709L, 809L, 909L, 209L, 309L, 9L, 109L),
            messages.stream().map(message -> message.get("offset")).toList()
        );
    }

    @Test
    void collectPeekedMessagesNewestFirstStopsOnceEveryQuotaIsSatisfied() {
        TopicPartition tp = new TopicPartition("events", 0);
        AtomicLong position = new AtomicLong(700L);
        AtomicInteger polls = new AtomicInteger();
        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessagesNewestFirst(
            timeout -> {
                polls.incrementAndGet();
                position.set(1200L);
                return new ConsumerRecords<>(Map.of(tp, List.of(
                    new ConsumerRecord<>("events", 0, 709L, "k", "v".getBytes(StandardCharsets.UTF_8)),
                    new ConsumerRecord<>("events", 0, 800L, "k", "v".getBytes(StandardCharsets.UTF_8))
                )));
            },
            partition -> position.get(),
            (partition, offset) -> {
                throw new AssertionError("quota was met before any backward seek");
            },
            record -> true,
            List.of(tp),
            Map.of(tp, 0L),
            Map.of(tp, 1200L),
            2,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(1, polls.get());
        assertEquals(List.of(709L, 800L), messages.stream()
            .map(message -> message.get("offset")).toList());
    }

    @Test
    void collectPeekedMessagesNewestFirstStopsAtTheScanLimit() {
        TopicPartition tp = new TopicPartition("events", 0);
        ConsumerRecord<String, byte[]> record =
            new ConsumerRecord<>("events", 0, 900L, "k", "v".getBytes(StandardCharsets.UTF_8));

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessagesNewestFirst(
            timeout -> new ConsumerRecords<>(Map.of(tp, List.of(record, record, record))),
            partition -> 0L,
            (partition, offset) -> { },
            ignored -> true,
            List.of(tp),
            Map.of(tp, 0L),
            Map.of(tp, 1200L),
            100,
            2,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(2, messages.size());
    }

    @Test
    void collectPeekedMessagesDoesNotPollWhenAlreadyCaughtUp() {
        TopicPartition tp = new TopicPartition("events", 0);
        AtomicInteger polls = new AtomicInteger();
        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> {
                polls.incrementAndGet();
                return ConsumerRecords.empty();
            },
            () -> true,
            record -> true,
            List.of(tp),
            10,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(0, polls.get());
        assertTrue(messages.isEmpty());
    }

    @Test
    void collectPeekedMessagesExcludesRecordsPastTheSnapshotEndOffset() {
        TopicPartition tp = new TopicPartition("events", 0);
        ConsumerRecord<String, byte[]> included = new ConsumerRecord<>(
            "events", 0, 9L, "before", "before".getBytes(StandardCharsets.UTF_8)
        );
        ConsumerRecord<String, byte[]> excluded = new ConsumerRecord<>(
            "events", 0, 10L, "after", "after".getBytes(StandardCharsets.UTF_8)
        );
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(tp, List.of(included, excluded)));
        AtomicInteger polls = new AtomicInteger();
        AtomicInteger caughtUpChecks = new AtomicInteger();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> {
                polls.incrementAndGet();
                return batch;
            },
            () -> caughtUpChecks.getAndIncrement() > 0,
            record -> record.offset() < 10L,
            List.of(tp),
            2,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(1, polls.get());
        assertEquals(1, messages.size());
        assertEquals(9L, messages.get(0).get("offset"));
    }

    @Test
    void peekCollectsFromEveryPartitionBeforeTrimming() {
        TopicPartition p0 = new TopicPartition("events", 0);
        TopicPartition p1 = new TopicPartition("events", 1);
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(
            p0, List.of(
                new ConsumerRecord<>("events", 0, 9L, "p0-first", "one".getBytes(StandardCharsets.UTF_8)),
                new ConsumerRecord<>("events", 0, 10L, "p0-second", "two".getBytes(StandardCharsets.UTF_8))
            ),
            p1, List.of(
                new ConsumerRecord<>("events", 1, 7L, "p1-first", "three".getBytes(StandardCharsets.UTF_8))
            )
        ));
        AtomicInteger polls = new AtomicInteger();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> polls.getAndIncrement() == 0 ? batch : ConsumerRecords.empty(),
            () -> polls.get() > 0,
            record -> true,
            List.of(p0, p1),
            1,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(2, messages.size());
        assertTrue(messages.stream().anyMatch(message -> message.get("partition").equals(0)));
        assertTrue(messages.stream().anyMatch(message -> message.get("partition").equals(1)));
    }

    @Test
    void peekWaitsForEveryPartitionWindowWhenOnePartitionRespondsFirst() {
        TopicPartition p0 = new TopicPartition("events", 0);
        TopicPartition p1 = new TopicPartition("events", 1);
        ConsumerRecords<String, byte[]> firstPartition = new ConsumerRecords<>(Map.of(p0, List.of(
            new ConsumerRecord<>("events", 0, 0L, "p0-first", "one".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("events", 0, 1L, "p0-second", "two".getBytes(StandardCharsets.UTF_8))
        )));
        ConsumerRecords<String, byte[]> secondPartition = new ConsumerRecords<>(Map.of(p1, List.of(
            new ConsumerRecord<>("events", 1, 0L, "p1-first", "three".getBytes(StandardCharsets.UTF_8))
        )));
        AtomicInteger polls = new AtomicInteger();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> polls.getAndIncrement() == 0 ? firstPartition : secondPartition,
            () -> polls.get() >= 2,
            ignored -> true,
            List.of(p0, p1),
            1,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(2, polls.get());
        assertEquals(2, messages.size());
        assertTrue(messages.stream().anyMatch(message -> message.get("partition").equals(0)));
        assertTrue(messages.stream().anyMatch(message -> message.get("partition").equals(1)));
    }

    @Test
    void peekRetainsRecordsReadBeforeTheScanLimit() {
        TopicPartition partition = new TopicPartition("events", 0);
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(partition, List.of(
            new ConsumerRecord<>("events", 0, 9L, "first", "one".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("events", 0, 10L, "second", "two".getBytes(StandardCharsets.UTF_8))
        )));

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> batch,
            () -> false,
            record -> true,
            List.of(partition),
            2,
            1,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(1, messages.size());
        assertEquals(9L, messages.get(0).get("offset"));
    }

    @Test
    void peekCountsSparseOffsetsAsRecordsInsteadOfOffsetWindowWidth() {
        TopicPartition partition = new TopicPartition("events", 0);
        // A compacted topic can retain these two records while offsets 1..9 are absent.
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(partition, List.of(
            new ConsumerRecord<>("events", 0, 0L, "first", "one".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("events", 0, 10L, "second", "two".getBytes(StandardCharsets.UTF_8))
        )));
        AtomicInteger polls = new AtomicInteger();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> polls.getAndIncrement() == 0 ? batch : ConsumerRecords.empty(),
            () -> polls.get() > 0,
            record -> true,
            List.of(partition),
            5,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(2, messages.size());
        assertEquals(0L, messages.get(0).get("offset"));
        assertEquals(10L, messages.get(1).get("offset"));
    }

    @Test
    void peekHandlesKafkaHeadersWithNullValues() {
        TopicPartition partition = new TopicPartition("events", 0);
        ConsumerRecord<String, byte[]> record = new ConsumerRecord<>(
            "events", 0, 0L, "key", "value".getBytes(StandardCharsets.UTF_8)
        );
        record.headers().add("tombstone", null);
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(partition, List.of(record)));
        AtomicInteger polls = new AtomicInteger();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> {
                polls.incrementAndGet();
                return batch;
            },
            () -> polls.get() > 0,
            ignored -> true,
            List.of(partition),
            1,
            1_000,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals("", ((Map<?, ?>) messages.get(0).get("headers")).get("tombstone"));
    }

    @Test
    void incompleteCollectCanBeReturnedWithAnExplicitStatus() {
        TopicPartition partition = new TopicPartition("events", 0);
        ConsumerRecords<String, byte[]> batch = new ConsumerRecords<>(Map.of(partition, List.of(
            new ConsumerRecord<>("events", 0, 0L, "only", "one".getBytes(StandardCharsets.UTF_8))
        )));

        List<Map<String, Object>> partial = KafkaAgent.collectPeekedMessages(
            timeout -> batch,
            () -> false,
            record -> true,
            List.of(partition),
            5,
            1_000,
            System.nanoTime() - 1,
            Duration.ofMillis(1)
        );

        assertEquals(0, partial.size());
        Map<String, Object> result = KafkaAgent.peekMessagesResult(partial, true);
        assertEquals(true, result.get("incomplete"));
    }

    @Test
    void appliesKerberosKafkaProperties() {
        Properties props = new Properties();
        KafkaAgent.applyConnectionProperties(JsonParser.parseString("""
            {
              "security_protocol": "SASL_SSL",
              "sasl_mechanism": "GSSAPI",
              "properties": {
                "sasl.jaas.config": "com.sun.security.auth.module.Krb5LoginModule required useKeyTab=true keyTab=\\"/tmp/user.keytab\\" principal=\\"user@EXAMPLE.COM\\";",
                "sasl.kerberos.service.name": "kafka"
              }
            }
            """).getAsJsonObject(), props);

        assertEquals("SASL_SSL", props.getProperty("security.protocol"));
        assertEquals("GSSAPI", props.getProperty("sasl.mechanism"));
        assertEquals("kafka", props.getProperty("sasl.kerberos.service.name"));
        assertEquals(
            "com.sun.security.auth.module.Krb5LoginModule required useKeyTab=true keyTab=\"/tmp/user.keytab\" principal=\"user@EXAMPLE.COM\";",
            props.getProperty("sasl.jaas.config")
        );
    }

    @Test
    void skipTlsVerificationDisablesHostnameAndCertificateChainValidation() throws Exception {
        Properties props = new Properties();
        KafkaAgent.applyConnectionProperties(JsonParser.parseString("""
            {
              "security_protocol": "SASL_SSL",
              "tls_skip_verify": true,
              "properties": {
                "ssl.endpoint.identification.algorithm": "https",
                "ssl.trustmanager.algorithm": "PKIX"
              }
            }
            """).getAsJsonObject(), props);

        assertEquals("", props.getProperty("ssl.endpoint.identification.algorithm"));
        assertEquals(
            DbxInsecureTrustManagerFactory.ALGORITHM,
            props.getProperty("ssl.trustmanager.algorithm")
        );

        TrustManagerFactory factory = TrustManagerFactory.getInstance(DbxInsecureTrustManagerFactory.ALGORITHM);
        factory.init((KeyStore) null);
        X509TrustManager trustManager = (X509TrustManager) factory.getTrustManagers()[0];
        assertDoesNotThrow(() -> trustManager.checkServerTrusted(new X509Certificate[0], "RSA"));
    }

    @Test
    void verifiedTlsKeepsKafkaDefaultTrustAndHostnameValidation() {
        Properties props = new Properties();
        KafkaAgent.applyConnectionProperties(JsonParser.parseString("""
            {
              "security_protocol": "SASL_SSL",
              "tls_skip_verify": false
            }
            """).getAsJsonObject(), props);

        assertNull(props.getProperty("ssl.endpoint.identification.algorithm"));
        assertNull(props.getProperty("ssl.trustmanager.algorithm"));
    }

    @Test
    void pemTlsPathsConfigurePemTruststoreAndInlineClientKeystore(@TempDir Path tempDir) throws Exception {
        Path caCert = tempDir.resolve("ca-chain.pem");
        Path clientCert = tempDir.resolve("client.crt");
        Path clientKey = tempDir.resolve("client.key");
        Files.writeString(caCert, "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n");
        Files.writeString(clientCert, "-----BEGIN CERTIFICATE-----\nCLIENT\n-----END CERTIFICATE-----\n");
        Files.writeString(clientKey, "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n");

        Properties props = new Properties();
        KafkaAgent.applyConnectionProperties(JsonParser.parseString(("""
            {
              "security_protocol": "SASL_SSL",
              "tls_skip_verify": false,
              "tls": {
                "ca_cert_path": "%s",
                "client_cert_path": "%s",
                "client_key_path": "%s"
              }
            }
            """).formatted(caCert, clientCert, clientKey)).getAsJsonObject(), props);

        assertEquals("PEM", props.getProperty("ssl.truststore.type"));
        assertEquals(caCert.toString(), props.getProperty("ssl.truststore.location"));
        assertEquals("PEM", props.getProperty("ssl.keystore.type"));
        assertEquals(Files.readString(clientCert), props.getProperty("ssl.keystore.certificate.chain"));
        assertEquals(Files.readString(clientKey), props.getProperty("ssl.keystore.key"));
        // PEM store 无密码，不应出现密码属性。
        assertNull(props.getProperty("ssl.truststore.password"));
        assertNull(props.getProperty("ssl.keystore.password"));
    }

    @Test
    void pemTlsClientCertWithoutKeyFailsFast() {
        Properties props = new Properties();
        IllegalStateException error = assertThrows(IllegalStateException.class,
            () -> KafkaAgent.applyConnectionProperties(JsonParser.parseString("""
                {
                  "security_protocol": "SSL",
                  "tls": { "client_cert_path": "/certs/client.crt" }
                }
                """).getAsJsonObject(), props));
        assertTrue(error.getMessage().contains("client_key_path"));
    }

    @Test
    void pemTlsUnreadableFileReportsPath() {
        Properties props = new Properties();
        IllegalStateException error = assertThrows(IllegalStateException.class,
            () -> KafkaAgent.applyConnectionProperties(JsonParser.parseString("""
                {
                  "security_protocol": "SSL",
                  "tls": { "ca_cert_path": "/no/such/ca-chain.pem" }
                }
                """).getAsJsonObject(), props));
        assertTrue(error.getMessage().contains("/no/such/ca-chain.pem"));
    }

    @Test
    void appliesAllowedKerberosSystemPropertiesFromConnectionProperties() {
        Map<String, String> previous = KafkaAgent.applyKerberosSystemProperties(JsonParser.parseString("""
            {
              "properties": {
                "java.security.krb5.conf": "/tmp/krb5.conf",
                "sun.security.krb5.debug": "true",
                "custom.system.property": "should-not-leak"
              }
            }
            """).getAsJsonObject());
        try {
            assertEquals("/tmp/krb5.conf", System.getProperty("java.security.krb5.conf"));
            assertEquals("true", System.getProperty("sun.security.krb5.debug"));
            assertNull(System.getProperty("custom.system.property"));
        } finally {
            KafkaAgent.restoreKerberosSystemProperties(previous);
        }
    }

    @Test
    void clearsPreviousKerberosSystemPropertiesForNextConnection() {
        String baseline = System.getProperty("java.security.krb5.conf");
        Map<String, String> previous = KafkaAgent.applyKerberosSystemProperties(JsonParser.parseString("""
            {
              "properties": {
                "java.security.krb5.conf": "/tmp/cluster-a.krb5.conf"
              }
            }
            """).getAsJsonObject());
        try {
            assertEquals("/tmp/cluster-a.krb5.conf", System.getProperty("java.security.krb5.conf"));

            Map<String, String> beforeSecondConnection = KafkaAgent.applyKerberosSystemProperties(JsonParser.parseString("""
                {
                  "properties": {
                    "sasl.kerberos.service.name": "kafka"
                  }
                }
                """).getAsJsonObject());
            try {
                assertEquals(baseline, System.getProperty("java.security.krb5.conf"));
            } finally {
                KafkaAgent.restoreKerberosSystemProperties(beforeSecondConnection);
            }
        } finally {
            KafkaAgent.restoreKerberosSystemProperties(previous);
        }
    }

    @Test
    void restoresKerberosSystemPropertiesWhenTestConnectionClientConstructionFails() {
        String previous = System.getProperty("java.security.krb5.conf");
        try {
            String response = KafkaAgent.handleRequest("""
                {
                  "jsonrpc": "2.0",
                  "id": 42,
                  "method": "test_connection",
                  "params": {
                    "connection": {
                      "bootstrap_servers": "",
                      "properties": {
                        "java.security.krb5.conf": "/tmp/leaked-test-connection.krb5.conf"
                      }
                    }
                  }
                }
                """);

            assertEquals(-1, JsonParser.parseString(response).getAsJsonObject()
                .getAsJsonObject("error").get("code").getAsInt());
            assertEquals(previous, System.getProperty("java.security.krb5.conf"));
        } finally {
            if (previous == null) {
                System.clearProperty("java.security.krb5.conf");
            } else {
                System.setProperty("java.security.krb5.conf", previous);
            }
        }
    }

    private static JsonObject broker(String json) {
        return JsonParser.parseString(json).getAsJsonObject();
    }

    private static Map<String, String> preserveSystemProperties(String... keys) {
        Map<String, String> previous = new HashMap<>();
        for (String key : keys) previous.put(key, System.getProperty(key));
        return previous;
    }

    private static void restoreSystemProperties(Map<String, String> properties) {
        for (Map.Entry<String, String> entry : properties.entrySet()) {
            if (entry.getValue() == null) {
                System.clearProperty(entry.getKey());
            } else {
                System.setProperty(entry.getKey(), entry.getValue());
            }
        }
    }

    @Test
    void peekAcceptsTimestampStartPosition() {
        assertEquals(
            KafkaAgent.PeekStartPosition.TIMESTAMP,
            KafkaAgent.peekStartPosition(JsonParser.parseString("{\"startPosition\":\"timestamp\"}").getAsJsonObject())
        );
        assertDoesNotThrow(() -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null, 1_700_000_000_000L, null, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null, null, null, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null, -1L, null, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.EARLIEST, true, null, null, 1_700_000_000_000L, null, null));
    }

    @Test
    void peekAcceptsAnEndTimestampOnlyInsideATimestampWindow() {
        assertDoesNotThrow(() -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, 1_700_000_060_000L, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, 1_699_999_999_999L, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, -1L, null));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.LATEST, true, null, null, null, 1_700_000_060_000L, null));
    }

    @Test
    void peekAcceptsASortOrderOnlyInsideATimestampWindow() {
        assertDoesNotThrow(() -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, 1_700_000_060_000L, "newest"));
        assertDoesNotThrow(() -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, null, "oldest"));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.TIMESTAMP, true, null, null,
            1_700_000_000_000L, 1_700_000_060_000L, "banana"));
        assertThrows(IllegalArgumentException.class, () -> KafkaAgent.validatePeekRequest(
            KafkaAgent.PeekStartPosition.EARLIEST, true, null, null, null, null, "newest"));
    }

    @Test
    void boundedPeekEndOffsetsClampToTheEndTimestamp() {
        TopicPartition bounded = new TopicPartition("t", 0);
        TopicPartition unbounded = new TopicPartition("t", 1);
        Map<TopicPartition, Long> logEndOffsets = new LinkedHashMap<>();
        logEndOffsets.put(bounded, 100L);
        logEndOffsets.put(unbounded, 50L);
        Map<TopicPartition, Long> timestampEndOffsets = new LinkedHashMap<>();
        timestampEndOffsets.put(bounded, 40L);

        Map<TopicPartition, Long> resolved =
            KafkaAgent.boundedPeekEndOffsets(logEndOffsets, timestampEndOffsets);

        assertEquals(40L, resolved.get(bounded));
        assertEquals(50L, resolved.get(unbounded));
    }

    @Test
    void peekTimestampOffsetsDropsPartitionsWithoutAMatch() {
        // Kafka answers null for a partition whose newest record is older than the requested
        // time. Dropping it keeps a time window from silently showing data from outside itself.
        TopicPartition withData = new TopicPartition("t", 0);
        TopicPartition tooOld = new TopicPartition("t", 1);
        Map<TopicPartition, OffsetAndTimestamp> located = new LinkedHashMap<>();
        located.put(withData, new OffsetAndTimestamp(42L, 1_700_000_000_000L));
        located.put(tooOld, null);

        Map<TopicPartition, Long> resolved = KafkaAgent.peekTimestampOffsets(located);

        assertEquals(42L, resolved.get(withData));
        assertFalse(resolved.containsKey(tooOld));
    }

    @Test
    void normalizePeekKeywordTrimsAndLowercasesBlankToNull() {
        assertNull(KafkaAgent.normalizePeekKeyword(new JsonObject()));
        assertNull(KafkaAgent.normalizePeekKeyword(JsonParser.parseString("{\"keyword\":\"   \"}").getAsJsonObject()));
        assertEquals(
            "order-9527",
            KafkaAgent.normalizePeekKeyword(JsonParser.parseString("{\"keyword\":\"  Order-9527  \"}").getAsJsonObject())
        );
    }

    @Test
    void recordMatchesKeywordSearchesKeyPayloadBase64AndHeadersCaseInsensitively() {
        ConsumerRecord<String, byte[]> utf8Record = new ConsumerRecord<>(
            "orders", 0, 10L, "Order-Alpha", "{\"status\":\"已支付\",\"user\":\"Alice\"}".getBytes(StandardCharsets.UTF_8)
        );
        utf8Record.headers().add("X-Trace-Id", "TRACE-99".getBytes(StandardCharsets.UTF_8));
        utf8Record.headers().add("X-Empty", null);

        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, null));
        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, "order-alpha"));
        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, "alice"));
        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, "已支付"));
        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, "x-trace-id"));
        assertTrue(KafkaAgent.recordMatchesKeyword(utf8Record, "trace-99"));
        assertFalse(KafkaAgent.recordMatchesKeyword(utf8Record, "not-found"));

        // Invalid UTF-8 bytes fall back to Base64 matching, consistent with payload display.
        byte[] binaryPayload = new byte[]{(byte) 0xFF, (byte) 0xFE, 0x01};
        String base64 = Base64.getEncoder().encodeToString(binaryPayload);
        ConsumerRecord<String, byte[]> binaryRecord = new ConsumerRecord<>("orders", 0, 11L, null, binaryPayload);
        assertTrue(KafkaAgent.recordMatchesKeyword(binaryRecord, base64.toLowerCase(Locale.ROOT)));
        assertFalse(KafkaAgent.recordMatchesKeyword(binaryRecord, "missing"));

        ConsumerRecord<String, byte[]> emptyRecord = new ConsumerRecord<>("orders", 0, 12L, null, null);
        assertFalse(KafkaAgent.recordMatchesKeyword(emptyRecord, "anything"));
    }

    @Test
    void peekKeywordRaisesScanAndPollBudgetsWhilePreservingDefaults() {
        JsonObject conn = JsonParser.parseString("{\"bootstrap_servers\":\"broker:9092\"}").getAsJsonObject();
        assertEquals(20, KafkaAgent.peekConsumerProperties(conn, 20).get(ConsumerConfig.MAX_POLL_RECORDS_CONFIG));
        assertEquals(500, KafkaAgent.peekConsumerProperties(conn, 20, true).get(ConsumerConfig.MAX_POLL_RECORDS_CONFIG));
        assertEquals(1_000, KafkaAgent.peekScanLimit(20, 2, KafkaAgent.PeekStartPosition.LATEST, false));
        assertEquals(5_000, KafkaAgent.peekScanLimit(20, 2, KafkaAgent.PeekStartPosition.LATEST, true));

        Map<String, Object> withScanned = KafkaAgent.peekMessagesResult(List.of(), false, 342);
        Map<String, Object> withoutScanned = KafkaAgent.peekMessagesResult(List.of(), false);
        assertEquals(342, withScanned.get("scannedCount"));
        assertFalse(withoutScanned.containsKey("scannedCount"));
    }

    @Test
    void collectPeekedMessagesFiltersBeforeCountingTowardQuota() {
        TopicPartition tp = new TopicPartition("orders", 0);
        List<ConsumerRecord<String, byte[]>> batch = List.of(
            new ConsumerRecord<>("orders", 0, 0L, "k0", "noise-0".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("orders", 0, 1L, "k1", "noise-1".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("orders", 0, 2L, "k2", "target-first".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("orders", 0, 3L, "k3", "noise-3".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("orders", 0, 4L, "k4", "target-second".getBytes(StandardCharsets.UTF_8)),
            new ConsumerRecord<>("orders", 0, 5L, "k5", "target-third".getBytes(StandardCharsets.UTF_8))
        );
        AtomicBoolean polled = new AtomicBoolean(false);
        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessages(
            timeout -> {
                if (polled.compareAndSet(false, true)) {
                    return new ConsumerRecords<>(Map.of(tp, batch));
                }
                return ConsumerRecords.empty();
            },
            polled::get,
            record -> KafkaAgent.recordMatchesKeyword(record, "target"),
            List.of(tp),
            2,
            100,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(List.of(2L, 4L), messages.stream().map(m -> m.get("offset")).toList());
    }

    @Test
    void collectLatestPeekedMessagesWidensBackwardForKeywordMatchesAndPausesExhaustedPartitions() {
        TopicPartition p0 = new TopicPartition("orders", 0);
        TopicPartition p1 = new TopicPartition("orders", 1);
        // p0 has 10 records [0, 10) with no match; p1 has 60 records [0, 60) with matches at offsets 12 and 25.
        Map<TopicPartition, Long> beginningOffsets = Map.of(p0, 0L, p1, 0L);
        Map<TopicPartition, Long> endOffsets = Map.of(p0, 10L, p1, 60L);
        Map<TopicPartition, Long> positions = new HashMap<>(Map.of(p0, 8L, p1, 58L));
        Set<TopicPartition> paused = new HashSet<>();

        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                Map<TopicPartition, List<ConsumerRecord<String, byte[]>>> polled = new LinkedHashMap<>();
                for (TopicPartition tp : List.of(p0, p1)) {
                    if (paused.contains(tp)) {
                        continue;
                    }
                    long pos = positions.get(tp);
                    long end = endOffsets.get(tp);
                    if (pos >= end) {
                        continue;
                    }
                    List<ConsumerRecord<String, byte[]>> recs = new ArrayList<>();
                    long stop = Math.min(end, pos + 20);
                    for (long offset = pos; offset < stop; offset++) {
                        String payload = tp.equals(p1) && (offset == 12L || offset == 25L)
                            ? "{\"orderId\":\"MATCH-42\"}"
                            : "{\"orderId\":\"other-" + offset + "\"}";
                        recs.add(new ConsumerRecord<>("orders", tp.partition(), offset, "k-" + offset,
                            payload.getBytes(StandardCharsets.UTF_8)));
                    }
                    positions.put(tp, stop);
                    polled.put(tp, recs);
                }
                return polled.isEmpty() ? ConsumerRecords.empty() : new ConsumerRecords<>(polled);
            },
            positions::get,
            positions::put,
            paused::add,
            record -> KafkaAgent.recordMatchesKeyword(record, "match-42"),
            List.of(p0, p1),
            beginningOffsets,
            new LinkedHashMap<>(Map.of(p0, 8L, p1, 58L)),
            endOffsets,
            2,
            500,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertFalse(state.incomplete);
        assertTrue(paused.contains(p0), "exhausted partition should be paused so later polls skip it");
        List<Long> matchedOffsets = state.messages.stream()
            .map(m -> ((Number) m.get("offset")).longValue())
            .sorted()
            .toList();
        assertEquals(List.of(12L, 25L), matchedOffsets);
        assertEquals(70, state.scannedRecords,
            "expected exact distinct in-range scan count across both partitions");
    }

    @Test
    void collectPeekedMessagesNewestFirstWalksBackwardToFindKeywordMatches() {
        TopicPartition tp = new TopicPartition("orders", 0);
        AtomicLong position = new AtomicLong(500L);
        List<Long> seekTargets = new ArrayList<>();

        List<Map<String, Object>> messages = KafkaAgent.collectPeekedMessagesNewestFirst(
            timeout -> {
                long pos = position.get();
                if (pos == 500L) {
                    position.set(1000L);
                    return new ConsumerRecords<>(Map.of(tp, List.of(
                        new ConsumerRecord<>("orders", 0, 600L, "k", "noise".getBytes(StandardCharsets.UTF_8))
                    )));
                }
                if (pos == 0L) {
                    position.set(500L);
                    return new ConsumerRecords<>(Map.of(tp, List.of(
                        new ConsumerRecord<>("orders", 0, 120L, "order-777", "match".getBytes(StandardCharsets.UTF_8)),
                        new ConsumerRecord<>("orders", 0, 600L, "order-777", "already-seen".getBytes(StandardCharsets.UTF_8))
                    )));
                }
                return ConsumerRecords.empty();
            },
            partition -> position.get(),
            (partition, offset) -> {
                seekTargets.add(offset);
                position.set(offset);
            },
            record -> KafkaAgent.recordMatchesKeyword(record, "order-777"),
            List.of(tp),
            Map.of(tp, 0L),
            Map.of(tp, 1000L),
            2,
            100,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(List.of(0L), seekTargets);
        assertEquals(List.of(120L), messages.stream().map(m -> m.get("offset")).toList());
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void latestKeywordScanFindsKeyAtTheEdgeOfEachPartitionsBudget(int partitionCount) {
        int scanLimit = KafkaAgent.peekScanLimit(20, partitionCount, KafkaAgent.PeekStartPosition.LATEST, true);
        long end = 10_000L;
        long matchOffset = end - scanLimit / partitionCount;
        List<TopicPartition> partitions = new ArrayList<>();
        Map<TopicPartition, Long> beginnings = new HashMap<>();
        Map<TopicPartition, Long> ends = new HashMap<>();
        Map<TopicPartition, Long> positions = new HashMap<>();
        for (int i = 0; i < partitionCount; i++) {
            TopicPartition tp = new TopicPartition("orders", i);
            partitions.add(tp);
            beginnings.put(tp, 0L);
            ends.put(tp, end);
            positions.put(tp, end - 500);
        }

        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                for (TopicPartition tp : partitions) {
                    long start = positions.get(tp);
                    if (start >= end) {
                        continue;
                    }
                    List<ConsumerRecord<String, byte[]>> records = new ArrayList<>();
                    long stop = Math.min(end, start + 500);
                    for (long offset = start; offset < stop; offset++) {
                        String key = tp.partition() == partitionCount - 1 && offset == matchOffset ? "Order-42" : null;
                        records.add(new ConsumerRecord<>(tp.topic(), tp.partition(), offset, key, null));
                    }
                    positions.put(tp, stop);
                    return new ConsumerRecords<>(Map.of(tp, records));
                }
                return ConsumerRecords.empty();
            },
            positions::get,
            positions::put,
            ignored -> { },
            record -> KafkaAgent.recordMatchesKeyword(record, "order-42"),
            partitions,
            beginnings,
            new HashMap<>(positions),
            ends,
            20,
            scanLimit,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(List.of(matchOffset), state.messages.stream().map(m -> m.get("offset")).toList());
        assertEquals(scanLimit, state.scannedRecords);
        assertTrue(state.incomplete);
    }

    @ParameterizedTest
    @CsvSource({"1, false", "2, false", "2, true"})
    void latestKeywordScanSpendsTheBudgetOnTheNewestRecordsBeforeACompactedGap(int partitionCount, boolean densePeer) {
        int scanLimit = KafkaAgent.peekScanLimit(20, partitionCount, KafkaAgent.PeekStartPosition.LATEST, true);
        long denseEnd = 8_000L;
        long share = scanLimit / partitionCount;
        // 尾部只保留一条记录，紧邻空洞的 7999 和每个分区额度内的最早一条都必须可见。
        long end = partitionCount == 1 ? 20_499L : 13_999L;
        long oldest = denseEnd - share + 1;
        List<TopicPartition> partitions = new ArrayList<>();
        Map<TopicPartition, Long> beginnings = new HashMap<>();
        Map<TopicPartition, Long> ends = new HashMap<>();
        Map<TopicPartition, Long> positions = new HashMap<>();
        for (int i = 0; i < partitionCount; i++) {
            TopicPartition tp = new TopicPartition("orders", i);
            partitions.add(tp);
            beginnings.put(tp, 0L);
            ends.put(tp, end);
            positions.put(tp, end - 500);
        }
        AtomicInteger inspected = new AtomicInteger();
        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                for (TopicPartition tp : partitions) {
                    long pos = positions.get(tp);
                    if (pos >= end) {
                        continue;
                    }
                    boolean compacted = !densePeer || tp.partition() != 0;
                    List<ConsumerRecord<String, byte[]>> records = new ArrayList<>();
                    while (pos < end && records.size() < 500) {
                        if (compacted && pos >= denseEnd) {
                            pos = end - 1;
                        }
                        boolean match = compacted ? pos == denseEnd - 1 || pos == oldest : pos == end - 1 || pos == end - share;
                        String key = match ? "match" : null;
                        records.add(new ConsumerRecord<>(tp.topic(), tp.partition(), pos++, key, null));
                    }
                    positions.put(tp, pos);
                    return new ConsumerRecords<>(Map.of(tp, records));
                }
                return ConsumerRecords.empty();
            },
            positions::get,
            positions::put,
            ignored -> { },
            record -> {
                inspected.incrementAndGet();
                return KafkaAgent.recordMatchesKeyword(record, "match");
            },
            partitions,
            beginnings,
            new HashMap<>(positions),
            ends,
            20,
            scanLimit,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        for (TopicPartition tp : partitions) {
            List<Long> expected = densePeer && tp.partition() == 0 ? List.of(end - share, end - 1) : List.of(oldest, denseEnd - 1);
            assertEquals(expected, state.messages.stream()
                .filter(message -> message.get("partition").equals(tp.partition()))
                .map(message -> (Long) message.get("offset"))
                .sorted()
                .toList());
        }
        assertEquals(scanLimit, inspected.get());
        assertEquals(scanLimit, state.scannedRecords);
        assertTrue(state.incomplete);
    }

    @Test
    void latestKeywordScanReusesTheBudgetOfAnExhaustedSparsePartition() {
        TopicPartition dense = new TopicPartition("orders", 0);
        TopicPartition sparse = new TopicPartition("orders", 1);
        Map<TopicPartition, Long> positions = new LinkedHashMap<>(Map.of(dense, 6L, sparse, 8L));
        Set<TopicPartition> paused = new HashSet<>();
        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                Map<TopicPartition, List<ConsumerRecord<String, byte[]>>> polled = new LinkedHashMap<>();
                List<ConsumerRecord<String, byte[]>> records = new ArrayList<>();
                for (long offset = positions.get(dense); offset < 8; offset++) {
                    records.add(new ConsumerRecord<>(dense.topic(), dense.partition(), offset, offset == 1 ? "match" : null, null));
                }
                positions.put(dense, 8L);
                polled.put(dense, records);
                if (!paused.contains(sparse)) {
                    long offset = positions.get(sparse) == 0L ? 0L : 10L;
                    polled.put(sparse, List.of(new ConsumerRecord<>(sparse.topic(), sparse.partition(), offset, null, null)));
                    positions.put(sparse, 11L);
                }
                return new ConsumerRecords<>(polled);
            },
            positions::get,
            positions::put,
            paused::add,
            record -> "match".equals(record.key()),
            List.of(dense, sparse),
            Map.of(dense, 0L, sparse, 0L),
            new LinkedHashMap<>(positions),
            Map.of(dense, 8L, sparse, 10L),
            2,
            8,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertTrue(paused.contains(sparse));
        assertEquals(List.of(1L), state.messages.stream().map(message -> message.get("offset")).toList());
        assertEquals(8, state.scannedRecords);
        assertTrue(state.incomplete);
    }

    @Test
    void latestKeywordScanStillCrossesCompactedGapsWhenTheBudgetIsSmall() {
        TopicPartition tp = new TopicPartition("orders", 0);
        AtomicLong position = new AtomicLong(999_999L);
        AtomicInteger polls = new AtomicInteger();

        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                assertTrue(polls.incrementAndGet() < 30, "empty ranges should keep widening");
                long offset = position.getAndSet(1_000_000L) == 0 ? 0L : 999_999L;
                String key = offset == 0L ? "target" : "noise";
                return new ConsumerRecords<>(Map.of(tp, List.of(
                    new ConsumerRecord<>(tp.topic(), tp.partition(), offset, key, null)
                )));
            },
            partition -> position.get(),
            (partition, offset) -> position.set(offset),
            ignored -> { },
            record -> KafkaAgent.recordMatchesKeyword(record, "target"),
            List.of(tp),
            Map.of(tp, 0L),
            Map.of(tp, position.get()),
            Map.of(tp, 1_000_000L),
            2,
            2,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertEquals(List.of(0L), state.messages.stream().map(m -> m.get("offset")).toList());
        assertEquals(2, state.scannedRecords);
        assertFalse(state.incomplete);
    }

    @Test
    void collectLatestPeekedMessagesMarksIncompleteWhenKeywordScanLimitIsReached() {
        TopicPartition tp = new TopicPartition("orders", 0);
        Map<TopicPartition, Long> positions = new HashMap<>(Map.of(tp, 90L));

        KafkaAgent.PeekCollectionState state = KafkaAgent.collectLatestPeekedMessages(
            timeout -> {
                long pos = positions.get(tp);
                List<ConsumerRecord<String, byte[]>> recs = new ArrayList<>();
                for (long offset = pos; offset < Math.min(100L, pos + 10); offset++) {
                    recs.add(new ConsumerRecord<>("orders", 0, offset, "k", "noise".getBytes(StandardCharsets.UTF_8)));
                }
                positions.put(tp, pos + recs.size());
                return recs.isEmpty() ? ConsumerRecords.empty() : new ConsumerRecords<>(Map.of(tp, recs));
            },
            positions::get,
            positions::put,
            ignored -> { },
            record -> KafkaAgent.recordMatchesKeyword(record, "never-present"),
            List.of(tp),
            Map.of(tp, 0L),
            new LinkedHashMap<>(Map.of(tp, 90L)),
            Map.of(tp, 100L),
            5,
            15,
            System.nanoTime() + Duration.ofSeconds(5).toNanos(),
            Duration.ofMillis(1)
        );

        assertTrue(state.incomplete);
        assertEquals(15, state.scannedRecords);
        assertTrue(state.messages.isEmpty());
    }
}

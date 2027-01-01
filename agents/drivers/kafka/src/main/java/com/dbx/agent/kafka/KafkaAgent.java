package com.dbx.agent.kafka;

import com.google.gson.*;
import org.apache.kafka.clients.admin.*;
import org.apache.kafka.clients.consumer.*;
import org.apache.kafka.clients.producer.*;
import org.apache.kafka.common.*;
import org.apache.kafka.common.acl.*;
import org.apache.kafka.common.config.ConfigResource;
import org.apache.kafka.common.errors.*;
import org.apache.kafka.common.header.Header;
import org.apache.kafka.common.header.internals.RecordHeader;
import org.apache.kafka.common.resource.PatternType;
import org.apache.kafka.common.resource.ResourcePattern;
import org.apache.kafka.common.resource.ResourcePatternFilter;
import org.apache.kafka.common.resource.ResourceType;
import org.apache.zookeeper.KeeperException;
import org.apache.zookeeper.Watcher;
import org.apache.zookeeper.ZooKeeper;
import org.apache.zookeeper.client.ZKClientConfig;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

/**
 * Kafka admin agent for DBX. Communicates with the Rust bridge via JSON-RPC
 * over stdin/stdout. Uses kafka-clients AdminClient for admin operations and
 * KafkaProducer for message production.
 */
public final class KafkaAgent {

    private static final PrintStream JSON_RPC_OUT = System.out;
    private static final Gson GSON = new GsonBuilder().serializeNulls().create();
    private static final int DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
    // Kafka 3.9 calls Thread.join(timeout) in AdminClient.close. Zero waits indefinitely.
    private static final Duration PROBE_CLOSE_TIMEOUT = Duration.ofMillis(100);
    private static final int MAX_GROUP_QUERY_ADMINS = 12;
    private static final int GROUPS_PER_QUERY_ADMIN = 16;
    private static final int MAX_PEEK_MESSAGE_COUNT = 100;
    private static final int MAX_PEEK_SCAN_RECORDS = 1_000;
    // Keyword search may skip many non-matching records, so allow a wider bounded scan
    // and larger poll batches while still keeping wall-clock and record caps strict.
    private static final int MAX_KEYWORD_PEEK_SCAN_RECORDS = 5_000;
    private static final int KEYWORD_PEEK_POLL_RECORDS = 500;
    // 最新优先回扫时每批向窗口左侧推进的记录数，凑满配额或扫到窗口起点即停。
    private static final int REVERSE_PEEK_BATCH_RECORDS = 500;
    private static final int DEFAULT_SESSION_TIMEOUT_MS = 30_000;
    private static final int DEFAULT_ZOOKEEPER_CONNECTION_TIMEOUT_MS = 10_000;
    private static final String ZOOKEEPER_PROPERTY_PREFIX = "zookeeper.";
    private static final Set<String> SASL_MECHANISMS_WITHOUT_SERVER_NAME = Set.of(
        "PLAIN",
        "SCRAM-SHA-256",
        "SCRAM-SHA-512",
        "OAUTHBEARER"
    );
    private static final Set<String> KERBEROS_SYSTEM_PROPERTY_KEYS = Set.of(
        "java.security.krb5.conf",
        "sun.security.krb5.debug",
        "javax.security.auth.useSubjectCredsOnly"
    );
    private static final Map<String, String> BASELINE_KERBEROS_SYSTEM_PROPERTIES =
        snapshotKerberosSystemProperties();

    private static final List<String> CAPABILITIES = Collections.unmodifiableList(Arrays.asList(
        "mq_connect", "mq_test_connection", "mq_topics", "mq_consumer_groups",
        "mq_messages", "mq_acl", "mq_config", "mq_monitoring", "kafka_bootstrap_broker_routing"
    ));

    private static AdminClient adminClient;
    private static final List<AdminClient> groupQueryAdmins = new ArrayList<>();
    private static KafkaProducer<String, byte[]> producer;
    private static JsonObject activeConnection;
    private static KafkaBrokerRouting activeBrokerRouting;
    private static volatile boolean shutdownRequested;

    private KafkaAgent() {}

    private static Logger logger() {
        // Initialize only after main redirects System.out, so any logging backend
        // that defaults to stdout still cannot write into the JSON-RPC channel.
        return LoggerHolder.INSTANCE;
    }

    private static final class LoggerHolder {
        private static final Logger INSTANCE = LoggerFactory.getLogger(KafkaAgent.class);
    }

    // -----------------------------------------------------------------------
    // Entry point
    // -----------------------------------------------------------------------

    public static void main(String[] args) throws Exception {
        // Keep the original stdout exclusively for JSON-RPC. Redirect accidental
        // System.out writes from dependencies to stderr so they cannot corrupt the protocol.
        System.setOut(System.err);
        System.setProperty("org.slf4j.simpleLogger.logFile", "System.err");
        JSON_RPC_OUT.println("{\"ready\":true}");
        JSON_RPC_OUT.flush();

        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in));
        while (true) {
            String line = reader.readLine();
            if (line == null) break;
            String response = handleRequest(line);
            JSON_RPC_OUT.println(response);
            JSON_RPC_OUT.flush();
            if (shutdownRequested) {
                System.exit(0);
            }
        }
    }

    // -----------------------------------------------------------------------
    // JSON-RPC dispatch
    // -----------------------------------------------------------------------

    static String handleRequest(String line) {
        JsonObject req = JsonParser.parseString(line).getAsJsonObject();
        JsonElement id = req.get("id");
        String method = req.get("method").getAsString();
        JsonObject params = req.has("params") && req.get("params").isJsonObject()
            ? req.getAsJsonObject("params") : new JsonObject();

        JsonObject response = new JsonObject();
        response.addProperty("jsonrpc", "2.0");
        response.add("id", id);

        try {
            Object result = dispatch(method, params);
            response.add("result", GSON.toJsonTree(result));
        } catch (Exception e) {
            logger().warn("Kafka Agent request failed: method={}, id={}", method, id, e);
            JsonObject error = new JsonObject();
            error.addProperty("code", -1);
            error.addProperty("message", normalizeErrorMessage(e));
            response.add("error", error);
        }
        return GSON.toJson(response);
    }

    private static Object dispatch(String method, JsonObject params) throws Exception {
        return switch (method) {
            case "handshake" -> handshakeResult();
            case "connect" -> connect(params);
            case "test_connection" -> testConnection(params);
            case "disconnect" -> {
                closeClients();
                DbxInetAddressResolverProvider.setAvoidReverseDns(false);
                yield Collections.singletonMap("ok", true);
            }
            case "shutdown" -> {
                closeClients();
                DbxInetAddressResolverProvider.setAvoidReverseDns(false);
                shutdownRequested = true;
                yield Collections.singletonMap("ok", true);
            }
            // Topic management
            case "mq_list_topics" -> listTopics(requireAdmin(), requestTimeout(params));
            case "mq_get_topic_message_counts" -> getTopicMessageCounts(params);
            case "mq_create_topic" -> createTopic(params);
            case "mq_delete_topic" -> deleteTopic(params);
            case "mq_delete_kafka_records" -> deleteKafkaRecords(requireAdmin(), params);
            case "mq_update_partitions" -> updatePartitions(params);
            case "mq_get_topic_stats" -> getTopicStats(params);
            case "mq_get_topic_config" -> getTopicConfig(params);
            case "mq_get_broker_config" -> getBrokerConfig(params);
            case "mq_alter_topic_config" -> alterTopicConfig(params);
            // Consumer groups
            case "mq_list_consumer_groups" -> listConsumerGroups(params, requireAdmin(), KafkaAgent::consumerGroupAdmins);
            case "mq_get_consumer_group_snapshot" -> getConsumerGroupSnapshot(params, requireAdmin(), KafkaAgent::consumerGroupAdmins);
            case "mq_describe_consumer_group" -> describeConsumerGroup(params);
            case "mq_delete_consumer_group" -> deleteConsumerGroup(params);
            case "mq_reset_consumer_group_offsets" -> resetConsumerGroupOffsets(params);
            case "mq_list_producers" -> listProducers(params);
            // Messages
            case "mq_peek_messages" -> peekMessages(params);
            case "mq_send_message" -> sendMessage(params);
            // ACLs
            case "mq_list_acls" -> listAcls(params);
            case "mq_create_acls" -> createAcls(params);
            case "mq_delete_acls" -> deleteAcls(params);
            // Cluster / monitoring
            case "mq_describe_cluster" -> describeCluster(params);
            case "mq_get_consumer_lag" -> getConsumerLag(params);
            default -> throw new IllegalArgumentException("Unknown method: " + method);
        };
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    private static Object handshakeResult() {
        return new HandshakeResult(1, 1, CAPABILITIES);
    }

    private static Object connect(JsonObject params) throws Exception {
        JsonObject conn = resolveBrokerConnection(connectionObject(params));
        KafkaBrokerRouting routing = brokerRouting(conn);
        boolean previousReverseDnsMode = DbxInetAddressResolverProvider.setAvoidReverseDns(
            shouldAvoidSaslReverseDns(conn)
        );
        Map<String, String> previousKerberosSystemProperties = applyKerberosSystemProperties(conn);
        AdminClient nextAdmin = null;
        KafkaProducer<String, byte[]> nextProducer = null;
        try {
            nextAdmin = routing.createClient(() -> buildAdminClient(conn));
            int timeout = intOrDefault(conn, "connect_timeout_ms",
                intOrDefault(conn, "request_timeout_ms", DEFAULT_REQUEST_TIMEOUT_MS));
            probeCluster(nextAdmin, routing, timeout);
            routing.stopRecording();
            nextProducer = routing.createClient(() -> buildProducer(conn));
            closeClients();
            applyKerberosSystemProperties(conn);
            adminClient = nextAdmin;
            producer = nextProducer;
            activeConnection = conn.deepCopy();
            activeBrokerRouting = routing;
            return Collections.singletonMap("ok", true);
        } catch (Exception e) {
            if (nextAdmin != null) {
                nextAdmin.close(PROBE_CLOSE_TIMEOUT);
            }
            if (nextProducer != null) {
                nextProducer.close(Duration.ofSeconds(5));
            }
            restoreKerberosSystemProperties(previousKerberosSystemProperties);
            DbxInetAddressResolverProvider.setAvoidReverseDns(previousReverseDnsMode);
            throw e;
        }
    }

    private static Object testConnection(JsonObject params) throws Exception {
        JsonObject conn = resolveBrokerConnection(connectionObject(params));
        KafkaBrokerRouting routing = brokerRouting(conn);
        boolean previousReverseDnsMode = DbxInetAddressResolverProvider.setAvoidReverseDns(
            shouldAvoidSaslReverseDns(conn)
        );
        Map<String, String> previousKerberosSystemProperties = applyKerberosSystemProperties(conn);
        AdminClient probe = null;
        try {
            probe = routing.createClient(() -> buildAdminClient(conn));
            int timeout = intOrDefault(conn, "request_timeout_ms", DEFAULT_REQUEST_TIMEOUT_MS);
            DescribeClusterResult cluster = probeCluster(probe, routing,
                Math.min(timeout, intOrDefault(conn, "connect_timeout_ms", timeout)));
            String clusterId = cluster.clusterId().get();
            Node controller = cluster.controller().get();
            Collection<Node> brokers = cluster.nodes().get();

            // Probe ACL support: try a describe operation and catch security errors.
            boolean aclEnabled = true;
            try {
                probe.describeAcls(AclBindingFilter.ANY)
                    .values().get(timeout, TimeUnit.MILLISECONDS);
            } catch (Exception aclEx) {
                if (isAclDisabledError(aclEx)) {
                    aclEnabled = false;
                    logger().debug("Kafka ACL support is disabled by the broker");
                } else {
                    logger().warn("Kafka ACL capability probe failed; leaving the capability enabled", aclEx);
                }
            }

            Map<String, Object> result = new LinkedHashMap<>();
            result.put("ok", true);
            result.put("clusterId", clusterId);
            result.put("controller", controller != null ? nodeToMap(controller) : null);
            result.put("aclEnabled", aclEnabled);
            List<Map<String, Object>> brokerList = new ArrayList<>();
            for (Node node : brokers) {
                brokerList.add(nodeToMap(node));
            }
            result.put("brokers", brokerList);
            return result;
        } finally {
            if (probe != null) {
                probe.close(PROBE_CLOSE_TIMEOUT);
            }
            restoreKerberosSystemProperties(previousKerberosSystemProperties);
            DbxInetAddressResolverProvider.setAvoidReverseDns(previousReverseDnsMode);
        }
    }

    private static KafkaBrokerRouting brokerRouting(JsonObject conn) {
        if (!boolOrDefault(conn, "use_bootstrap_for_brokers", false)) {
            return new KafkaBrokerRouting(null, true);
        }
        JsonObject properties = connectionProperties(conn);
        String controllers = stringProperty(properties, "bootstrap.controllers");
        if (controllers != null && !controllers.isBlank()) {
            throw new IllegalArgumentException("Using the bootstrap address for broker connections is incompatible with bootstrap.controllers");
        }
        String configured = stringProperty(properties, AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG);
        return new KafkaBrokerRouting(configured == null ? bootstrapServers(conn) : configured, true);
    }

    private static DescribeClusterResult probeCluster(AdminClient client, KafkaBrokerRouting routing, int timeoutMs)
            throws Exception {
        DescribeClusterResult cluster = client.describeCluster(new DescribeClusterOptions().timeoutMs(timeoutMs));
        try {
            routing.validateBrokerCount(cluster.nodes().get(timeoutMs, TimeUnit.MILLISECONDS).size());
            return cluster;
        } catch (java.util.concurrent.TimeoutException e) {
            throw new TimeoutException(routing.timeoutMessage(timeoutMs), e);
        } catch (java.util.concurrent.ExecutionException e) {
            if (e.getCause() instanceof TimeoutException) {
                throw new TimeoutException(routing.timeoutMessage(timeoutMs), e);
            }
            throw e;
        }
    }

    static boolean isAclDisabledError(Throwable error) {
        Throwable cause = error;
        while (cause != null) {
            if (cause.getClass().getSimpleName().contains("SecurityDisabled")
                || (cause.getMessage() != null && cause.getMessage().contains("No Authorizer"))) {
                return true;
            }
            cause = cause.getCause();
        }
        return false;
    }

    private static void closeClients() {
        for (AdminClient groupAdmin : groupQueryAdmins) {
            groupAdmin.close(Duration.ZERO);
        }
        groupQueryAdmins.clear();
        if (adminClient != null) {
            adminClient.close(Duration.ofSeconds(5));
            adminClient = null;
        }
        if (producer != null) {
            producer.close(Duration.ofSeconds(5));
            producer = null;
        }
        activeConnection = null;
        activeBrokerRouting = null;
        restoreKerberosSystemProperties(BASELINE_KERBEROS_SYSTEM_PROPERTIES);
    }

    // -----------------------------------------------------------------------
    // Client builders
    // -----------------------------------------------------------------------

    static AdminClient buildAdminClient(JsonObject conn) {
        Properties props = new Properties();
        props.put(AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers(conn));
        props.put(AdminClientConfig.REQUEST_TIMEOUT_MS_CONFIG,
            intOrDefault(conn, "request_timeout_ms", DEFAULT_REQUEST_TIMEOUT_MS));
        props.put(AdminClientConfig.DEFAULT_API_TIMEOUT_MS_CONFIG,
            intOrDefault(conn, "request_timeout_ms", DEFAULT_REQUEST_TIMEOUT_MS));
        applyConnectionProperties(conn, props);
        return AdminClient.create(props);
    }

    private static KafkaProducer<String, byte[]> buildProducer(JsonObject conn) {
        return new KafkaProducer<>(producerProperties(conn));
    }

    static Properties producerProperties(JsonObject conn) {
        Properties props = new Properties();
        props.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers(conn));
        props.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.StringSerializer");
        props.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.ByteArraySerializer");
        props.put(ProducerConfig.ACKS_CONFIG, "all");
        // Kafka 3.x enables idempotence by default, which rejects pre-0.11 brokers.
        props.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, "false");
        applyConnectionProperties(conn, props);
        return props;
    }

    private static String bootstrapServers(JsonObject conn) {
        String servers = stringOrEmpty(conn, "bootstrap_servers");
        if (servers.isBlank()) {
            servers = stringOrEmpty(conn, "bootstrapServers");
        }
        if (servers.isBlank()) {
            throw new IllegalArgumentException("bootstrap_servers is required");
        }
        return servers;
    }

    static JsonObject resolveBrokerConnection(JsonObject conn) throws Exception {
        String configured = stringOrEmpty(conn, "bootstrap_servers");
        if (configured.isBlank()) configured = stringOrEmpty(conn, "bootstrapServers");
        if (!configured.isBlank()) return conn;

        String connectString = stringOrEmpty(conn, "zookeeper_connect_string");
        if (connectString.isBlank()) connectString = stringOrEmpty(conn, "zookeeperServers");
        if (connectString.isBlank()) {
            throw new IllegalArgumentException("bootstrap_servers or zookeeper_connect_string is required");
        }

        JsonObject resolved = conn.deepCopy();
        resolved.addProperty("bootstrap_servers", discoverBootstrapServers(connectString, securityProtocol(conn), conn));
        return resolved;
    }

    private static String discoverBootstrapServers(String connectString, String securityProtocol, JsonObject conn)
        throws Exception {
        int sessionTimeout = intOrDefault(conn, "zookeeper_session_timeout_ms", DEFAULT_SESSION_TIMEOUT_MS);
        int connectionTimeout = intOrDefault(
            conn,
            "zookeeper_connection_timeout_ms",
            DEFAULT_ZOOKEEPER_CONNECTION_TIMEOUT_MS
        );
        CountDownLatch connected = new CountDownLatch(1);
        ZooKeeper zooKeeper = new ZooKeeper(connectString, sessionTimeout, event -> {
            if (event.getState() == Watcher.Event.KeeperState.SyncConnected) connected.countDown();
        }, zooKeeperClientConfig(conn));
        try {
            if (!connected.await(connectionTimeout, TimeUnit.MILLISECONDS)) {
                throw new IllegalStateException("Timed out connecting to ZooKeeper for Kafka broker discovery");
            }

            List<String> brokerIds;
            try {
                brokerIds = new ArrayList<>(zooKeeper.getChildren("/brokers/ids", false));
            } catch (KeeperException.NoNodeException e) {
                throw new IllegalStateException("ZooKeeper path /brokers/ids does not exist", e);
            }
            brokerIds.sort(KafkaAgent::compareBrokerIds);

            List<JsonObject> registrations = new ArrayList<>();
            for (String brokerId : brokerIds) {
                try {
                    byte[] data = zooKeeper.getData("/brokers/ids/" + brokerId, false, null);
                    registrations.add(JsonParser.parseString(new String(data, StandardCharsets.UTF_8)).getAsJsonObject());
                } catch (KeeperException.NoNodeException e) {
                    // Expected race: a broker may refresh its ephemeral node between list and read.
                    logger().debug("Kafka broker {} disappeared during ZooKeeper discovery", brokerId);
                } catch (RuntimeException e) {
                    logger().warn("Skipping malformed ZooKeeper registration for Kafka broker {}", brokerId, e);
                }
            }
            return brokerEndpoints(registrations, securityProtocol);
        } finally {
            zooKeeper.close();
        }
    }

    static ZKClientConfig zooKeeperClientConfig(JsonObject conn) {
        ZKClientConfig clientConfig = new ZKClientConfig();
        JsonObject properties = connectionProperties(conn);
        if (properties == null) return clientConfig;

        for (Map.Entry<String, JsonElement> entry : properties.entrySet()) {
            if (entry.getKey().startsWith(ZOOKEEPER_PROPERTY_PREFIX)
                && entry.getValue().isJsonPrimitive()) {
                clientConfig.setProperty(entry.getKey(), entry.getValue().getAsString());
            }
        }
        return clientConfig;
    }

    private static int compareBrokerIds(String left, String right) {
        try {
            return Integer.compare(Integer.parseInt(left), Integer.parseInt(right));
        } catch (NumberFormatException e) {
            // Third-party registries may use non-numeric IDs; lexical ordering remains deterministic.
            logger().debug("Sorting non-numeric Kafka broker IDs lexically: left={}, right={}", left, right);
            return left.compareTo(right);
        }
    }

    static String brokerEndpoints(List<JsonObject> registrations, String securityProtocol) {
        String targetProtocol = securityProtocol == null || securityProtocol.isBlank()
            ? "PLAINTEXT"
            : securityProtocol.toUpperCase(Locale.ROOT);
        Set<String> addresses = new LinkedHashSet<>();

        for (JsonObject registration : registrations) {
            int addressCount = addresses.size();
            JsonObject protocolMap = registration.has("listener_security_protocol_map")
                && registration.get("listener_security_protocol_map").isJsonObject()
                ? registration.getAsJsonObject("listener_security_protocol_map")
                : new JsonObject();
            JsonArray endpoints = registration.has("endpoints") && registration.get("endpoints").isJsonArray()
                ? registration.getAsJsonArray("endpoints")
                : new JsonArray();

            for (JsonElement element : endpoints) {
                if (!element.isJsonPrimitive() || !element.getAsJsonPrimitive().isString()) continue;
                String endpoint = element.getAsString();
                int separator = endpoint.indexOf("://");
                if (separator <= 0) continue;
                String listener = endpoint.substring(0, separator).toUpperCase(Locale.ROOT);
                JsonElement mapped = protocolMap.get(listener);
                String mappedProtocol = mapped != null && mapped.isJsonPrimitive()
                    ? mapped.getAsString().toUpperCase(Locale.ROOT)
                    : listener;
                if (!targetProtocol.equals(mappedProtocol)) continue;
                String address = endpointAddress(endpoint);
                if (address != null) addresses.add(address);
            }

            if (addresses.size() == addressCount && endpoints.size() == 0 && registration.has("host") && registration.has("port")) {
                try {
                    String host = registration.get("host").getAsString().trim();
                    int port = registration.get("port").getAsInt();
                    if (!host.isEmpty() && port > 0 && port <= 65535) addresses.add(formatHostPort(host, port));
                } catch (RuntimeException e) {
                    logger().warn("Skipping malformed legacy Kafka broker registration", e);
                }
            }
        }

        if (addresses.isEmpty()) {
            throw new IllegalArgumentException("ZooKeeper did not return any usable Kafka broker endpoints");
        }
        return String.join(",", addresses);
    }

    private static String endpointAddress(String endpoint) {
        try {
            URI uri = URI.create(endpoint);
            String host = uri.getHost();
            int port = uri.getPort();
            if (host == null || host.isBlank() || port <= 0 || port > 65535) return null;
            return formatHostPort(host, port);
        } catch (IllegalArgumentException e) {
            logger().debug("Skipping malformed Kafka broker endpoint", e);
            return null;
        }
    }

    private static String formatHostPort(String host, int port) {
        return host.contains(":") && !host.startsWith("[") ? "[" + host + "]:" + port : host + ":" + port;
    }

    private static String securityProtocol(JsonObject conn) {
        String protocol = stringOrEmpty(conn, "security_protocol");
        if (protocol.isBlank()) protocol = stringOrEmpty(conn, "securityProtocol");
        return protocol.isBlank() ? "PLAINTEXT" : protocol;
    }

    static boolean shouldAvoidSaslReverseDns(JsonObject conn) {
        JsonObject properties = connectionProperties(conn);
        String configuredProtocol = stringProperty(properties, "security.protocol");
        String protocol = configuredProtocol == null || configuredProtocol.isBlank()
            ? securityProtocol(conn)
            : configuredProtocol;
        if (!protocol.trim().toUpperCase(Locale.ROOT).startsWith("SASL_")) {
            return false;
        }

        String mechanism = stringOrEmpty(conn, "sasl_mechanism");
        if (mechanism.isBlank()) mechanism = stringOrEmpty(conn, "saslMechanism");
        String configuredMechanism = stringProperty(properties, "sasl.mechanism");
        if (configuredMechanism != null && !configuredMechanism.isBlank()) {
            mechanism = configuredMechanism;
        }
        return SASL_MECHANISMS_WITHOUT_SERVER_NAME.contains(mechanism.trim().toUpperCase(Locale.ROOT));
    }

    static void applySecurityProperties(JsonObject conn, Properties props) {
        String securityProtocol = stringOrEmpty(conn, "security_protocol");
        if (securityProtocol.isBlank()) {
            securityProtocol = stringOrEmpty(conn, "securityProtocol");
        }
        if (securityProtocol.isBlank()) {
            securityProtocol = "PLAINTEXT";
        }
        props.put("security.protocol", securityProtocol);

        String saslMechanism = stringOrEmpty(conn, "sasl_mechanism");
        if (saslMechanism.isBlank()) {
            saslMechanism = stringOrEmpty(conn, "saslMechanism");
        }
        if (!saslMechanism.isBlank()) {
            props.put("sasl.mechanism", saslMechanism);
        }

        String saslUsername = stringOrEmpty(conn, "sasl_username");
        if (saslUsername.isBlank()) saslUsername = stringOrEmpty(conn, "saslUsername");
        String saslPassword = stringOrEmpty(conn, "sasl_password");
        if (saslPassword.isBlank()) saslPassword = stringOrEmpty(conn, "saslPassword");

        if (!saslUsername.isBlank() && !saslMechanism.isBlank()) {
            String jaasTemplate = switch (saslMechanism.toUpperCase()) {
                case "PLAIN" -> "org.apache.kafka.common.security.plain.PlainLoginModule required "
                    + "username=\"%s\" password=\"%s\";";
                case "SCRAM-SHA-256", "SCRAM-SHA-512" ->
                    "org.apache.kafka.common.security.scram.ScramLoginModule required "
                    + "username=\"%s\" password=\"%s\";";
                default -> null;
            };
            if (jaasTemplate != null) {
                props.put("sasl.jaas.config", String.format(jaasTemplate, jaasValue(saslUsername), jaasValue(saslPassword)));
            }
        }

        // TLS properties
        JsonObject tls = conn.has("tls") && conn.get("tls").isJsonObject()
            ? conn.getAsJsonObject("tls") : null;
        if (tls != null) {
            String truststorePath = stringOrEmpty(tls, "truststore_path");
            if (!truststorePath.isBlank()) {
                props.put("ssl.truststore.location", truststorePath);
                String truststorePassword = stringOrEmpty(tls, "truststore_password");
                if (!truststorePassword.isBlank()) {
                    props.put("ssl.truststore.password", truststorePassword);
                }
            }
            String keystorePath = stringOrEmpty(tls, "keystore_path");
            if (!keystorePath.isBlank()) {
                props.put("ssl.keystore.location", keystorePath);
                String keystorePassword = stringOrEmpty(tls, "keystore_password");
                if (!keystorePassword.isBlank()) {
                    props.put("ssl.keystore.password", keystorePassword);
                }
            }
            // PEM 证书路径由 Rust 桥接透传（snake_case 字段）。kafka-clients >= 2.7 支持
            // PEM truststore（走 location）与 PEM keystore（必须内联内容，没有 location），
            // 两者均无密码，不需要设置 store password。
            String caCertPath = stringOrEmpty(tls, "ca_cert_path");
            if (!caCertPath.isBlank()) {
                // 读取一次仅作 fail-fast 校验（truststore 本身走 location），
                // 让坏路径在配置阶段就带着字段名报错，而不是等到客户端启动后埋在堆栈里。
                readTlsFile(caCertPath, "ca_cert_path");
                props.put("ssl.truststore.type", "PEM");
                props.put("ssl.truststore.location", caCertPath);
            }
            String clientCertPath = stringOrEmpty(tls, "client_cert_path");
            String clientKeyPath = stringOrEmpty(tls, "client_key_path");
            if (!clientCertPath.isBlank() != !clientKeyPath.isBlank()) {
                throw new IllegalStateException(
                    "Kafka TLS client certificate needs both client_cert_path and client_key_path");
            }
            if (!clientCertPath.isBlank()) {
                props.put("ssl.keystore.type", "PEM");
                props.put("ssl.keystore.certificate.chain", readTlsFile(clientCertPath, "client_cert_path"));
                props.put("ssl.keystore.key", readTlsFile(clientKeyPath, "client_key_path"));
            }
        }
    }

    /** 读取 PEM 文件内容并内联到 keystore 属性；失败时带上路径报错，便于用户定位。 */
    static String readTlsFile(String path, String field) {
        try {
            return Files.readString(Path.of(path), StandardCharsets.US_ASCII);
        } catch (IOException | java.nio.file.InvalidPathException e) {
            throw new IllegalStateException("Failed to read Kafka TLS file for " + field + ": " + path, e);
        }
    }

    static void applyConnectionProperties(JsonObject conn, Properties props) {
        applySecurityProperties(conn, props);
        applyExtraProperties(conn, props);
        applyTlsSkipVerification(conn, props);
    }

    private static void applyTlsSkipVerification(JsonObject conn, Properties props) {
        JsonObject tls = conn.has("tls") && conn.get("tls").isJsonObject()
            ? conn.getAsJsonObject("tls") : null;
        boolean skipVerify = boolOrDefault(conn, "tls_skip_verify", false)
            || boolOrDefault(conn, "tlsSkipVerify", false)
            || (tls != null && boolOrDefault(tls, "skip_verify", false));
        if (!skipVerify) return;

        DbxInsecureTrustManagerFactory.ensureRegistered();
        props.put("ssl.endpoint.identification.algorithm", "");
        props.put("ssl.trustmanager.algorithm", DbxInsecureTrustManagerFactory.ALGORITHM);
    }

    static String jaasValue(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    @SuppressWarnings("unchecked")
    private static void applyExtraProperties(JsonObject conn, Properties props) {
        JsonObject properties = conn.has("properties") && conn.get("properties").isJsonObject()
            ? conn.getAsJsonObject("properties") : null;
        if (properties != null) {
            for (Map.Entry<String, JsonElement> entry : properties.entrySet()) {
                if (entry.getValue().isJsonPrimitive()) {
                    String key = entry.getKey();
                    if (key.startsWith(ZOOKEEPER_PROPERTY_PREFIX)) continue;
                    String value = entry.getValue().getAsString();
                    props.put(key, value);
                }
            }
        }
    }

    static Map<String, String> applyKerberosSystemProperties(JsonObject conn) {
        Map<String, String> previous = snapshotKerberosSystemProperties();
        JsonObject properties = connectionProperties(conn);
        for (String key : KERBEROS_SYSTEM_PROPERTY_KEYS) {
            String value = stringProperty(properties, key);
            if (value == null || value.isBlank()) {
                value = BASELINE_KERBEROS_SYSTEM_PROPERTIES.get(key);
            }
            setOrClearSystemProperty(key, value);
        }
        return previous;
    }

    static void restoreKerberosSystemProperties(Map<String, String> values) {
        for (String key : KERBEROS_SYSTEM_PROPERTY_KEYS) {
            setOrClearSystemProperty(key, values.get(key));
        }
    }

    private static Map<String, String> snapshotKerberosSystemProperties() {
        Map<String, String> values = new LinkedHashMap<>();
        for (String key : KERBEROS_SYSTEM_PROPERTY_KEYS) {
            values.put(key, System.getProperty(key));
        }
        return values;
    }

    private static JsonObject connectionProperties(JsonObject conn) {
        return conn.has("properties") && conn.get("properties").isJsonObject()
            ? conn.getAsJsonObject("properties") : null;
    }

    private static String stringProperty(JsonObject properties, String key) {
        if (properties == null || !properties.has(key) || !properties.get(key).isJsonPrimitive()) {
            return null;
        }
        return properties.get(key).getAsString();
    }

    private static void setOrClearSystemProperty(String key, String value) {
        if (value == null || value.isBlank()) {
            System.clearProperty(key);
        } else {
            System.setProperty(key, value);
        }
    }

    // -----------------------------------------------------------------------
    // Topic management
    // -----------------------------------------------------------------------

    static Object listTopics(Admin admin, int timeout) throws Exception {
        long deadline = System.currentTimeMillis() + timeout;
        Collection<TopicListing> listings = admin.listTopics(new ListTopicsOptions().timeoutMs(timeout))
            .listings().get(timeout, TimeUnit.MILLISECONDS);
        return topicListResult(
            listings,
            names -> admin.describeTopics(names).allTopicNames().get(remainingMillis(deadline), TimeUnit.MILLISECONDS)
        );
    }

    static Object topicListResult(
        Collection<TopicListing> listings,
        TopicDescriptionLoader descriptionLoader
    ) throws Exception {
        if (listings.isEmpty()) {
            return Collections.singletonMap("topics", Collections.emptyList());
        }

        List<Map<String, Object>> topics = new ArrayList<>();
        try {
            Set<String> names = listings.stream().map(TopicListing::name).collect(Collectors.toCollection(LinkedHashSet::new));
            Map<String, TopicDescription> descriptions = descriptionLoader.load(names);
            for (TopicDescription desc : descriptions.values()) {
                Map<String, Object> topic = new LinkedHashMap<>();
                topic.put("name", desc.name());
                topic.put("partitions", desc.partitions().size());
                topic.put("replicationFactor", desc.partitions().isEmpty() ? 0
                    : desc.partitions().get(0).replicas().size());
                topic.put("internal", desc.isInternal());
                topics.add(topic);
            }
        } catch (Exception error) {
            if (!isUnsupportedVersionError(error) && !isTimeoutError(error)) {
                throw error;
            }
            if (isTimeoutError(error)) {
                logger().warn(
                    "Kafka topic descriptions timed out; returning topic names without partition metadata",
                    error
                );
            }
            for (TopicListing listing : listings) {
                Map<String, Object> topic = new LinkedHashMap<>();
                topic.put("name", listing.name());
                topic.put("internal", listing.isInternal());
                topics.add(topic);
            }
        }
        topics.sort(Comparator.comparing(m -> (String) m.get("name")));
        return Collections.singletonMap("topics", topics);
    }

    @FunctionalInterface
    interface TopicDescriptionLoader {
        Map<String, TopicDescription> load(Set<String> names) throws Exception;
    }

    private static Map<String, Long> getTopicMessageCounts(JsonObject params) throws Exception {
        Set<String> names = new LinkedHashSet<>();
        for (JsonElement name : params.getAsJsonArray("topicNames")) {
            names.add(name.getAsString());
        }
        if (names.isEmpty() || names.size() > 100) {
            throw new IllegalArgumentException("Expected 1 to 100 Kafka topic names");
        }
        return getTopicMessageCounts(requireAdmin(), names, Math.min(requestTimeout(params), 2_000));
    }

    static Map<String, Long> getTopicMessageCounts(Admin admin, Set<String> names, int timeoutMs)
        throws InterruptedException {
        long start = System.currentTimeMillis();
        long deadline = start + timeoutMs;
        // Keep part of the request budget for offsets even if a topic description never arrives.
        long descriptionDeadline = start + Math.max(1, timeoutMs / 2);
        var futures = admin.describeTopics(names, new DescribeTopicsOptions().timeoutMs((int) remainingMillis(descriptionDeadline)))
            .topicNameValues();
        List<TopicDescription> descriptions = new ArrayList<>();
        for (var future : futures.values()) {
            try {
                descriptions.add(future.get(Math.max(0, descriptionDeadline - System.currentTimeMillis()), TimeUnit.MILLISECONDS));
            } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException error) {
                // Other topics can still have usable metadata.
            }
        }
        return loadTopicMessageCounts(admin, descriptions, deadline);
    }

    static Map<String, Long> loadTopicMessageCounts(
        Admin admin,
        Collection<TopicDescription> descriptions,
        long deadline
    ) throws InterruptedException {
        Map<TopicPartition, OffsetSpec> earliestSpecs = new LinkedHashMap<>();
        Map<TopicPartition, OffsetSpec> latestSpecs = new LinkedHashMap<>();
        for (TopicDescription description : descriptions) {
            for (TopicPartitionInfo partition : description.partitions()) {
                TopicPartition key = new TopicPartition(description.name(), partition.partition());
                earliestSpecs.put(key, OffsetSpec.earliest());
                latestSpecs.put(key, OffsetSpec.latest());
            }
        }
        if (earliestSpecs.isEmpty() || System.currentTimeMillis() >= deadline) return Collections.emptyMap();

        ListOffsetsResult earliest;
        ListOffsetsResult latest;
        try {
            earliest = admin.listOffsets(earliestSpecs, new ListOffsetsOptions().timeoutMs((int) remainingMillis(deadline)));
            latest = admin.listOffsets(latestSpecs, new ListOffsetsOptions().timeoutMs((int) remainingMillis(deadline)));
        } catch (RuntimeException error) {
            logger().debug("Topic message estimates unavailable: {}", normalizeErrorMessage(error));
            return Collections.emptyMap();
        }

        Map<String, Long> counts = new LinkedHashMap<>();
        for (TopicDescription description : descriptions) {
            if (description.partitions().isEmpty()) continue;
            long count = 0;
            boolean complete = true;
            for (TopicPartitionInfo partition : description.partitions()) {
                TopicPartition key = new TopicPartition(description.name(), partition.partition());
                Long begin = readTopicOffset(earliest, key, deadline);
                Long end = readTopicOffset(latest, key, deadline);
                if (begin == null || end == null || begin < 0 || end < begin || end - begin > Long.MAX_VALUE - count) {
                    complete = false;
                    break;
                }
                count += end - begin;
            }
            if (complete) counts.put(description.name(), count);
        }
        return counts;
    }

    private static Long readTopicOffset(ListOffsetsResult result, TopicPartition partition, long deadline)
        throws InterruptedException {
        try {
            return result.partitionResult(partition)
                .get(Math.max(0, deadline - System.currentTimeMillis()), TimeUnit.MILLISECONDS).offset();
        } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException error) {
            return null;
        }
    }

    private static Object createTopic(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");
        int partitions = intOrDefault(params, "partitions", 1);
        short replicationFactor = (short) intOrDefault(params, "replicationFactor", 1);

        NewTopic newTopic = new NewTopic(name, partitions, replicationFactor);

        // Optional configs
        JsonObject configs = params.has("configs") && params.get("configs").isJsonObject()
            ? params.getAsJsonObject("configs") : null;
        if (configs != null) {
            Map<String, String> configMap = new HashMap<>();
            for (Map.Entry<String, JsonElement> entry : configs.entrySet()) {
                configMap.put(entry.getKey(), entry.getValue().getAsString());
            }
            newTopic.configs(configMap);
        }

        admin.createTopics(Collections.singletonList(newTopic))
            .all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    private static Object deleteTopic(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");
        admin.deleteTopics(Collections.singletonList(name))
            .all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    private static Object updatePartitions(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");
        int totalPartitions = intOrDefault(params, "totalPartitions", 1);
        admin.createPartitions(Collections.singletonMap(name, NewPartitions.increaseTo(totalPartitions)))
            .all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    private static Object getTopicStats(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");

        try {
            return modernTopicStats(admin, name, timeout);
        } catch (Exception error) {
            if (!hasUnsupportedVersionException(error)) {
                throw error;
            }
            return legacyTopicStats(name, timeout);
        }
    }

    private static TopicDescription describeTopic(Admin admin, String name, long deadline) throws Exception {
        TopicDescription desc = admin.describeTopics(List.of(name),
            new DescribeTopicsOptions().timeoutMs((int) remainingMillis(deadline)))
            .allTopicNames().get(remainingMillis(deadline), TimeUnit.MILLISECONDS).get(name);
        if (desc == null) {
            throw new UnknownTopicOrPartitionException("Kafka topic does not exist: " + name);
        }
        return desc;
    }

    private static Map<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> topicOffsets(
        Admin admin, Collection<TopicPartition> partitions, OffsetSpec spec, long deadline
    ) throws Exception {
        Map<TopicPartition, OffsetSpec> offsets = new LinkedHashMap<>();
        for (TopicPartition partition : partitions) offsets.put(partition, spec);
        return admin.listOffsets(offsets, new ListOffsetsOptions().timeoutMs((int) remainingMillis(deadline)))
            .all().get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
    }

    // Only use explicit cutoffs reviewed by the user. Kafka's special -1
    // ("latest at execution") would also remove records sent after preview.
    static Object deleteKafkaRecords(Admin admin, JsonObject params) throws Exception {
        long deadline = System.currentTimeMillis() + requestTimeout(params);
        String name = stringOrEmpty(params, "topic");
        String topicId = stringOrEmpty(params, "topicId");
        int count = Integer.parseInt(stringOrEmpty(params, "partitionCount"));
        JsonArray ranges = params.getAsJsonArray("ranges");
        if (name.isBlank() || topicId.isBlank() || ranges == null || ranges.isEmpty() || ranges.size() > count) {
            throw new IllegalArgumentException("Expected a Kafka topic and the reviewed partition ranges");
        }

        Map<TopicPartition, Long> starts = new LinkedHashMap<>();
        Map<TopicPartition, RecordsToDelete> records = new LinkedHashMap<>();
        for (JsonElement element : ranges) {
            JsonObject range = element.getAsJsonObject();
            int partition = Integer.parseInt(stringOrEmpty(range, "partition"));
            long begin = Long.parseLong(stringOrEmpty(range, "beginOffset"));
            long before = Long.parseLong(stringOrEmpty(range, "beforeOffset"));
            TopicPartition key = new TopicPartition(name, partition);
            if (partition < 0 || partition >= count || starts.containsKey(key) || begin < 0 || before <= begin) {
                throw new IllegalArgumentException("Invalid Kafka delete range for " + key);
            }
            starts.put(key, begin);
            records.put(key, RecordsToDelete.beforeOffset(before));
        }

        var earliest = topicOffsets(admin, records.keySet(), OffsetSpec.earliest(), deadline);
        var latest = topicOffsets(admin, records.keySet(), OffsetSpec.latest(), deadline);
        for (TopicPartition key : records.keySet()) {
            if (earliest.get(key).offset() != starts.get(key) || latest.get(key).offset() < records.get(key).beforeOffset()) {
                throw new IllegalStateException("Offsets changed for " + key + ". Review the ranges again.");
            }
        }
        // DeleteRecords is addressed by name. Recheck the broker-assigned ID
        // immediately before dispatch so a recreated topic cannot reuse a preview.
        TopicDescription desc = describeTopic(admin, name, deadline);
        if (desc.isInternal() || Uuid.ZERO_UUID.equals(desc.topicId()) || !topicId.equals(desc.topicId().toString())
                || desc.partitions().size() != count) {
            throw new IllegalStateException("Kafka topic is internal or has changed. Review the topic again.");
        }
        if (System.currentTimeMillis() >= deadline) throw new TimeoutException("Kafka record deletion preview expired");
        var deleted = admin.deleteRecords(records, new DeleteRecordsOptions().timeoutMs((int) remainingMillis(deadline)));
        deleted.all().get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
        return Map.of("ok", true);
    }

    private static Object modernTopicStats(Admin admin, String name, int timeout) throws Exception {
        long deadline = System.currentTimeMillis() + timeout;
        TopicDescription desc = describeTopic(admin, name, deadline);
        var partitions = desc.partitions().stream().map(p -> new TopicPartition(name, p.partition())).toList();
        var endOffsets = topicOffsets(admin, partitions, OffsetSpec.latest(), deadline);
        var beginOffsets = topicOffsets(admin, partitions, OffsetSpec.earliest(), deadline);

        long totalMessages = 0;
        List<Map<String, Object>> partitionStats = new ArrayList<>();
        for (TopicPartitionInfo pi : desc.partitions()) {
            TopicPartition tp = new TopicPartition(name, pi.partition());
            long end = endOffsets.get(tp).offset();
            long begin = beginOffsets.get(tp).offset();
            long count = end - begin;
            totalMessages += count;

            Map<String, Object> ps = new LinkedHashMap<>();
            ps.put("partition", pi.partition());
            ps.put("leader", pi.leader() != null ? pi.leader().id() : -1);
            ps.put("replicas", pi.replicas().stream().map(Node::id).collect(Collectors.toList()));
            ps.put("isr", pi.isr().stream().map(Node::id).collect(Collectors.toList()));
            // Preserve the exact preview boundary beyond Number.MAX_SAFE_INTEGER.
            ps.put("beginOffset", begin > 9_007_199_254_740_991L ? Long.toString(begin) : begin);
            ps.put("endOffset", end > 9_007_199_254_740_991L ? Long.toString(end) : end);
            ps.put("messageCount", count);
            partitionStats.add(ps);
        }

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("name", name);
        if (!desc.isInternal() && !Uuid.ZERO_UUID.equals(desc.topicId())) {
            result.put("topicId", desc.topicId().toString());
        }
        result.put("partitions", desc.partitions().size());
        result.put("replicationFactor", desc.partitions().isEmpty() ? 0
            : desc.partitions().get(0).replicas().size());
        result.put("totalMessages", totalMessages);
        result.put("partitionStats", partitionStats);
        return result;
    }

    private static Object legacyTopicStats(String name, int timeout) {
        Properties props = topicStatsConsumerProperties(activeConnection);
        Duration requestTimeout = Duration.ofMillis(timeout);
        try (KafkaConsumer<String, byte[]> consumer = activeBrokerRouting.createClient(() -> new KafkaConsumer<>(props))) {
            Map<String, List<PartitionInfo>> topics = consumer.listTopics(requestTimeout);
            requireExistingTopic(topics.keySet(), name);
            List<PartitionInfo> partitions = topics.get(name);
            List<TopicPartition> topicPartitions = partitions.stream()
                .map(partition -> new TopicPartition(name, partition.partition()))
                .collect(Collectors.toList());
            Map<TopicPartition, Long> beginningOffsets = consumer.beginningOffsets(topicPartitions, requestTimeout);
            Map<TopicPartition, Long> endOffsets = consumer.endOffsets(topicPartitions, requestTimeout);
            return legacyTopicStatsResult(name, partitions, beginningOffsets, endOffsets);
        }
    }

    static void requireExistingTopic(Collection<String> topicNames, String name) {
        if (!topicNames.contains(name)) {
            throw new UnknownTopicOrPartitionException("Kafka topic does not exist: " + name);
        }
    }

    static Properties topicStatsConsumerProperties(JsonObject conn) {
        if (conn == null) {
            throw new IllegalStateException("Kafka Agent is not connected");
        }
        Properties props = peekConsumerProperties(conn, 1);
        // The fallback discovers the topic through all-topics metadata, which cannot create
        // a topic, before issuing requests for its concrete partitions.
        props.put(ConsumerConfig.ALLOW_AUTO_CREATE_TOPICS_CONFIG, "true");
        return props;
    }

    static Object legacyTopicStatsResult(
        String name,
        List<PartitionInfo> partitions,
        Map<TopicPartition, Long> beginningOffsets,
        Map<TopicPartition, Long> endOffsets
    ) {
        long totalMessages = 0;
        List<Map<String, Object>> partitionStats = new ArrayList<>();
        for (PartitionInfo partition : partitions) {
            TopicPartition topicPartition = new TopicPartition(name, partition.partition());
            long begin = beginningOffsets.get(topicPartition);
            long end = endOffsets.get(topicPartition);
            long count = end - begin;
            totalMessages += count;

            Map<String, Object> stats = new LinkedHashMap<>();
            stats.put("partition", partition.partition());
            stats.put("leader", partition.leader() != null ? partition.leader().id() : -1);
            stats.put("replicas", Arrays.stream(partition.replicas()).map(Node::id).collect(Collectors.toList()));
            stats.put("isr", Arrays.stream(partition.inSyncReplicas()).map(Node::id).collect(Collectors.toList()));
            stats.put("beginOffset", begin);
            stats.put("endOffset", end);
            stats.put("messageCount", count);
            partitionStats.add(stats);
        }

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("name", name);
        result.put("partitions", partitions.size());
        result.put("replicationFactor", partitions.isEmpty() ? 0 : partitions.get(0).replicas().length);
        result.put("totalMessages", totalMessages);
        result.put("partitionStats", partitionStats);
        return result;
    }

    private static Object getTopicConfig(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");

        ConfigResource resource = new ConfigResource(ConfigResource.Type.TOPIC, name);
        return topicConfigResult(() -> admin.describeConfigs(Collections.singletonList(resource))
            .all().get(timeout, TimeUnit.MILLISECONDS).get(resource));
    }

    static Map<String, Object> topicConfigResult(ConfigLoader configLoader) throws Exception {
        return describeConfigResult(configLoader, "Topic");
    }

    static Map<String, Object> brokerConfigResult(ConfigLoader configLoader) throws Exception {
        return describeConfigResult(configLoader, "Broker");
    }

    private static Map<String, Object> describeConfigResult(ConfigLoader configLoader, String resourceLabel) throws Exception {
        Config config;
        try {
            config = configLoader.load();
        } catch (Exception error) {
            if (!hasUnsupportedVersionException(error)) {
                throw error;
            }
            Map<String, Object> unsupported = new LinkedHashMap<>();
            unsupported.put("configs", Collections.emptyMap());
            unsupported.put("configSupported", false);
            unsupported.put(
                "unsupportedReason",
                resourceLabel + " configuration is unavailable because this Kafka broker does not support DescribeConfigs."
            );
            return unsupported;
        }

        return configEntries(config);
    }

    private static Object getBrokerConfig(JsonObject params) throws Exception {
        int id = params.get("brokerId").getAsInt();
        if (id < 0) throw new IllegalArgumentException("Broker ID must be non-negative");
        var resource = new ConfigResource(ConfigResource.Type.BROKER, Integer.toString(id));
        int timeout = requestTimeout(params);
        AdminClient admin = requireAdmin();
        return brokerConfigResult(() -> admin.describeConfigs(Collections.singletonList(resource))
            .all().get(timeout, TimeUnit.MILLISECONDS).get(resource));
    }

    static Map<String, Object> configEntries(Config config) {
        Map<String, Object> configs = new LinkedHashMap<>();
        for (ConfigEntry entry : config.entries()) {
            Map<String, Object> entryMap = new LinkedHashMap<>();
            entryMap.put("value", entry.isSensitive() ? null : entry.value());
            entryMap.put("source", entry.source().name());
            entryMap.put("isSensitive", entry.isSensitive());
            entryMap.put("isReadOnly", entry.isReadOnly());
            entryMap.put("isDefault", entry.isDefault());
            configs.put(entry.name(), entryMap);
        }
        return Collections.singletonMap("configs", configs);
    }

    @FunctionalInterface
    interface ConfigLoader {
        Config load() throws Exception;
    }

    private static Object alterTopicConfig(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String name = stringOrEmpty(params, "name");

        JsonArray entries = params.has("configs") && params.get("configs").isJsonArray()
            ? params.getAsJsonArray("configs") : new JsonArray();

        List<AlterConfigOp> ops = new ArrayList<>();
        for (JsonElement el : entries) {
            JsonObject entry = el.getAsJsonObject();
            String key = entry.get("key").getAsString();
            String value = entry.has("value") && !entry.get("value").isJsonNull()
                ? entry.get("value").getAsString() : null;
            String opStr = stringOrDefault(entry, "op", "set");
            AlterConfigOp.OpType opType = switch (opStr.toLowerCase()) {
                case "delete" -> AlterConfigOp.OpType.DELETE;
                case "append" -> AlterConfigOp.OpType.APPEND;
                case "subtract" -> AlterConfigOp.OpType.SUBTRACT;
                default -> AlterConfigOp.OpType.SET;
            };
            ops.add(new AlterConfigOp(new ConfigEntry(key, value), opType));
        }

        ConfigResource resource = new ConfigResource(ConfigResource.Type.TOPIC, name);
        try {
            admin.incrementalAlterConfigs(Collections.singletonMap(resource, ops))
                .all().get(timeout, TimeUnit.MILLISECONDS);
        } catch (Exception e) {
            if (!isUnsupportedVersionError(e)) throw e;
            logger().info("Kafka broker does not support incrementalAlterConfigs; using legacy alterConfigs for topic {}", name);
            Config current = admin.describeConfigs(Collections.singletonList(resource))
                .all().get(timeout, TimeUnit.MILLISECONDS).get(resource);
            Map<String, String> values = legacyTopicConfig(current, ops);
            Config replacement = new Config(values.entrySet().stream()
                .map(entry -> new ConfigEntry(entry.getKey(), entry.getValue()))
                .collect(Collectors.toList()));
            admin.alterConfigs(Collections.singletonMap(resource, replacement))
                .all().get(timeout, TimeUnit.MILLISECONDS);
        }
        return Collections.singletonMap("ok", true);
    }

    static Map<String, String> legacyTopicConfig(Config current, List<AlterConfigOp> ops) {
        Map<String, String> values = new LinkedHashMap<>();
        for (ConfigEntry entry : current.entries()) {
            boolean topicOverride = entry.source() == ConfigEntry.ConfigSource.DYNAMIC_TOPIC_CONFIG
                || entry.source() == ConfigEntry.ConfigSource.UNKNOWN;
            if (topicOverride && !entry.isReadOnly() && !entry.isSensitive() && entry.value() != null) {
                values.put(entry.name(), entry.value());
            }
        }

        for (AlterConfigOp op : ops) {
            String key = op.configEntry().name();
            switch (op.opType()) {
                case SET -> values.put(key, op.configEntry().value());
                case DELETE -> values.remove(key);
                case APPEND, SUBTRACT -> throw new IllegalArgumentException(
                    "Kafka broker does not support " + op.opType() + " config operations through the legacy alterConfigs API"
                );
            }
        }
        return values;
    }

    // -----------------------------------------------------------------------
    // Consumer groups
    // -----------------------------------------------------------------------

    /** Milliseconds left before {@code deadline}; at least 1 so an already-completed future is still read. */
    static long remainingMillis(long deadline) {
        return Math.max(1, deadline - System.currentTimeMillis());
    }

    /**
     * Await each group's description against one shared deadline. Waiting the full request
     * timeout per group let unreachable group coordinators stack N timeouts, keeping the agent
     * busy long enough that topic requests behind it failed too (#13122).
     */
    static Map<String, ConsumerGroupDescription> awaitGroupDescriptions(
        DescribeConsumerGroupsResult described,
        List<String> groupIds,
        long deadline,
        java.util.function.BiConsumer<String, String> onError
    ) {
        Map<String, ConsumerGroupDescription> descriptions = new HashMap<>();
        for (String groupId : groupIds) {
            try {
                descriptions.put(groupId, described.describedGroups().get(groupId).get(remainingMillis(deadline), TimeUnit.MILLISECONDS));
            } catch (Exception error) {
                onError.accept(groupId, normalizeErrorMessage(error));
            }
        }
        return descriptions;
    }

    private static List<Admin> consumerGroupAdmins(int groupCount) {
        int count = Math.min(MAX_GROUP_QUERY_ADMINS, (groupCount + GROUPS_PER_QUERY_ADMIN - 1) / GROUPS_PER_QUERY_ADMIN);
        while (groupQueryAdmins.size() < count - 1) {
            groupQueryAdmins.add(activeBrokerRouting.createClient(() -> buildAdminClient(activeConnection)));
        }
        List<Admin> admins = new ArrayList<>();
        admins.add(adminClient);
        admins.addAll(groupQueryAdmins.subList(0, count - 1));
        return admins;
    }

    private record ConsumerGroupQueries(
        DescribeConsumerGroupsResult descriptions,
        Map<String, KafkaFuture<Map<TopicPartition, OffsetAndMetadata>>> offsets
    ) {}

    private static ConsumerGroupQueries startConsumerGroupQueries(List<String> groupIds, List<Admin> admins, long deadline) {
        Map<String, KafkaFuture<ConsumerGroupDescription>> descriptions = new LinkedHashMap<>();
        Map<String, KafkaFuture<Map<TopicPartition, OffsetAndMetadata>>> offsets = new LinkedHashMap<>();
        // Older brokers cannot batch coordinator lookups or offset fetches, and
        // Kafka Admin allows one in-flight request per connection. Independent
        // clients bound that otherwise sequential work for large group lists.
        for (int index = 0; index < admins.size(); index++) {
            List<String> shard = new ArrayList<>();
            Map<String, ListConsumerGroupOffsetsSpec> specs = new LinkedHashMap<>();
            for (int groupIndex = index; groupIndex < groupIds.size(); groupIndex += admins.size()) {
                String groupId = groupIds.get(groupIndex);
                shard.add(groupId);
                specs.put(groupId, new ListConsumerGroupOffsetsSpec());
            }
            if (shard.isEmpty()) continue;
            Admin admin = admins.get(index);
            ListConsumerGroupOffsetsResult result = admin.listConsumerGroupOffsets(
                specs, new ListConsumerGroupOffsetsOptions().timeoutMs((int) remainingMillis(deadline))
            );
            descriptions.putAll(admin.describeConsumerGroups(
                shard, new DescribeConsumerGroupsOptions().timeoutMs((int) remainingMillis(deadline))
            ).describedGroups());
            for (String groupId : shard) {
                offsets.put(groupId, result.partitionsToOffsetAndMetadata(groupId));
            }
        }
        return new ConsumerGroupQueries(new DescribeConsumerGroupsResult(descriptions), offsets);
    }

    static Object listConsumerGroups(JsonObject params, Admin admin) throws Exception {
        return listConsumerGroups(params, admin, ignored -> List.of(admin));
    }

    static Object listConsumerGroups(JsonObject params, Admin admin, java.util.function.IntFunction<List<Admin>> groupAdmins) throws Exception {
        int timeout = requestTimeout(params);
        long deadline = System.currentTimeMillis() + timeout;
        String filterTopic = stringOrEmpty(params, "topic");

        Collection<ConsumerGroupListing> groups = admin.listConsumerGroups(
                new ListConsumerGroupsOptions().timeoutMs(timeout))
            .all().get(remainingMillis(deadline), TimeUnit.MILLISECONDS);

        List<String> groupIds = groups.stream()
            .map(ConsumerGroupListing::groupId)
            .sorted()
            .toList();
        if (groupIds.isEmpty()) {
            return Collections.singletonMap("groups", Collections.emptyList());
        }

        ConsumerGroupQueries queries = startConsumerGroupQueries(groupIds, groupAdmins.apply(groupIds.size()), deadline);
        Map<String, Map<TopicPartition, OffsetAndMetadata>> committedOffsets = new HashMap<>();
        for (String groupId : groupIds) {
            try {
                Map<TopicPartition, OffsetAndMetadata> rows = queries.offsets().get(groupId)
                    .get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
                committedOffsets.put(groupId, rows == null ? Collections.emptyMap() : rows);
            } catch (Exception error) {
                committedOffsets.put(groupId, Collections.emptyMap());
                logger().debug("Committed offsets unavailable for {}: {}", groupId, normalizeErrorMessage(error));
            }
        }
        Map<String, ConsumerGroupDescription> descriptions = awaitGroupDescriptions(queries.descriptions(), groupIds, deadline, (groupId, message) -> logger().debug("Consumer group details unavailable for {}: {}", groupId, message));

        // End offsets: one batched Admin request limited to the requested
        // topic's partitions (deduplicated across groups). Without a topic
        // filter no end offsets are resolved, keeping the listing cheap.
        Map<TopicPartition, Long> endOffsets = new HashMap<>();
        if (!filterTopic.isEmpty()) {
            LinkedHashSet<TopicPartition> topicPartitions = new LinkedHashSet<>();
            for (Map<TopicPartition, OffsetAndMetadata> rows : committedOffsets.values()) {
                for (TopicPartition topicPartition : rows.keySet()) {
                    if (topicPartition.topic().equals(filterTopic)) {
                        topicPartitions.add(topicPartition);
                    }
                }
            }
            if (!topicPartitions.isEmpty()) {
                Map<TopicPartition, OffsetSpec> endOffsetSpecs = new LinkedHashMap<>();
                for (TopicPartition topicPartition : topicPartitions) {
                    endOffsetSpecs.put(topicPartition, OffsetSpec.latest());
                }
                try {
                    ListOffsetsResult latestOffsets = admin.listOffsets(
                        endOffsetSpecs,
                        new ListOffsetsOptions().timeoutMs((int) remainingMillis(deadline))
                    );
                    for (TopicPartition topicPartition : topicPartitions) {
                        try {
                            ListOffsetsResult.ListOffsetsResultInfo info = latestOffsets
                                .partitionResult(topicPartition)
                                .get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
                            endOffsets.put(topicPartition, info.offset());
                        } catch (Exception error) {
                            // Leave the partition absent so callers can tell an
                            // unknown end offset (no lag contribution) apart from zero lag.
                            logger().debug("End offset unavailable for {}: {}", topicPartition, normalizeErrorMessage(error));
                        }
                    }
                } catch (Exception error) {
                    logger().debug("End offset batch unavailable: {}", normalizeErrorMessage(error));
                }
            }
        }

        Map<String, ConsumerGroupListing> listingByGroup = groups.stream()
            .collect(Collectors.toMap(ConsumerGroupListing::groupId, listing -> listing));

        List<Map<String, Object>> result = new ArrayList<>();
        for (String groupId : groupIds) {
            ConsumerGroupListing listing = listingByGroup.get(groupId);
            ConsumerGroupDescription description = descriptions.get(groupId);
            Map<TopicPartition, OffsetAndMetadata> committed = committedOffsets.getOrDefault(groupId, Collections.emptyMap());

            Map<String, Object> g = new LinkedHashMap<>();
            g.put("groupId", groupId);
            g.put("state", listing == null ? "UNKNOWN" : listing.state().map(Enum::name).orElse("UNKNOWN"));
            g.put("simpleGroup", listing != null && listing.isSimpleConsumerGroup());
            g.put("membersAvailable", description != null);
            g.put("members", memberMaps(description == null ? Collections.emptyList() : description.members()));
            g.put("committedOffsets", offsetRows(committed, filterTopic));
            g.put("endOffsets", endOffsetRows(committed, endOffsets, filterTopic));
            result.add(g);
        }
        return Collections.singletonMap("groups", result);
    }

    static List<Map<String, Object>> memberMaps(Collection<MemberDescription> members) {
        List<Map<String, Object>> result = new ArrayList<>();
        for (MemberDescription member : members) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("memberId", member.consumerId());
            m.put("clientId", member.clientId());
            m.put("host", member.host());
            List<Map<String, Object>> assignments = new ArrayList<>();
            for (TopicPartition topicPartition : member.assignment().topicPartitions()) {
                Map<String, Object> a = new LinkedHashMap<>();
                a.put("topic", topicPartition.topic());
                a.put("partition", topicPartition.partition());
                assignments.add(a);
            }
            m.put("assignments", assignments);
            result.add(m);
        }
        return result;
    }

    /** Committed offsets as rows, optionally restricted to one topic. */
    static List<Map<String, Object>> offsetRows(Map<TopicPartition, OffsetAndMetadata> offsets, String topic) {
        List<Map<String, Object>> rows = new ArrayList<>();
        for (Map.Entry<TopicPartition, OffsetAndMetadata> entry : offsets.entrySet()) {
            if (!topic.isEmpty() && !entry.getKey().topic().equals(topic)) {
                continue;
            }
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("topic", entry.getKey().topic());
            row.put("partition", entry.getKey().partition());
            row.put("offset", entry.getValue().offset());
            rows.add(row);
        }
        rows.sort(Comparator.comparingInt(row -> (int) row.get("partition")));
        return rows;
    }

    /** End offsets for a group's committed partitions, restricted to one topic. */
    static List<Map<String, Object>> endOffsetRows(
        Map<TopicPartition, OffsetAndMetadata> committed,
        Map<TopicPartition, Long> endOffsets,
        String topic
    ) {
        List<Map<String, Object>> rows = new ArrayList<>();
        for (TopicPartition topicPartition : committed.keySet()) {
            if (!topic.isEmpty() && !topicPartition.topic().equals(topic)) {
                continue;
            }
            Long endOffset = endOffsets.get(topicPartition);
            if (endOffset == null) {
                continue;
            }
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("topic", topicPartition.topic());
            row.put("partition", topicPartition.partition());
            row.put("offset", endOffset);
            rows.add(row);
        }
        rows.sort(Comparator.comparingInt(row -> (int) row.get("partition")));
        return rows;
    }

    static Object getConsumerGroupSnapshot(JsonObject params, Admin admin) throws Exception {
        return getConsumerGroupSnapshot(params, admin, ignored -> List.of(admin));
    }

    static Object getConsumerGroupSnapshot(JsonObject params, Admin admin, java.util.function.IntFunction<List<Admin>> groupAdmins) throws Exception {
        int timeout = requestTimeout(params);
        long deadline = System.currentTimeMillis() + timeout;
        Collection<ConsumerGroupListing> listings = admin.listConsumerGroups(
                new ListConsumerGroupsOptions().timeoutMs(timeout))
            .all().get(remainingMillis(deadline), TimeUnit.MILLISECONDS);

        List<ConsumerGroupListing> sortedListings = new ArrayList<>(listings);
        sortedListings.sort(Comparator.comparing(ConsumerGroupListing::groupId));
        if (sortedListings.isEmpty()) {
            return Collections.singletonMap("groups", Collections.emptyList());
        }

        List<String> groupIds = sortedListings.stream()
            .map(ConsumerGroupListing::groupId)
            .toList();
        Map<String, ConsumerGroupDescription> descriptions = new HashMap<>();
        Map<String, Map<TopicPartition, OffsetAndMetadata>> committedOffsets = new HashMap<>();
        Map<String, Boolean> committedOffsetsAvailable = new HashMap<>();
        Map<String, LinkedHashSet<String>> errors = new HashMap<>();

        ConsumerGroupQueries queries = startConsumerGroupQueries(groupIds, groupAdmins.apply(groupIds.size()), deadline);
        for (String groupId : groupIds) {
            try {
                Map<TopicPartition, OffsetAndMetadata> groupOffsets = queries.offsets().get(groupId)
                    .get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
                committedOffsets.put(groupId, groupOffsets == null ? Collections.emptyMap() : groupOffsets);
                committedOffsetsAvailable.put(groupId, true);
            } catch (Exception error) {
                committedOffsets.put(groupId, Collections.emptyMap());
                committedOffsetsAvailable.put(groupId, false);
                snapshotErrors(errors, groupId).add("Committed offsets unavailable: " + normalizeErrorMessage(error));
            }
        }
        descriptions.putAll(awaitGroupDescriptions(queries.descriptions(), groupIds, deadline, (groupId, message) -> snapshotErrors(errors, groupId).add("Consumer group details unavailable: " + message)));

        Map<String, Set<TopicPartition>> assignedPartitions = new HashMap<>();
        Map<String, Map<TopicPartition, String>> consumerHostsByGroup = new HashMap<>();
        Set<TopicPartition> allPartitions = new LinkedHashSet<>();
        for (String groupId : groupIds) {
            Set<TopicPartition> assigned = new LinkedHashSet<>();
            ConsumerGroupDescription description = descriptions.get(groupId);
            if (description != null) {
                for (MemberDescription member : description.members()) {
                    if (member != null && member.assignment() != null) {
                        assigned.addAll(member.assignment().topicPartitions());
                    }
                }
            }
            assignedPartitions.put(groupId, assigned);
            consumerHostsByGroup.put(groupId, snapshotConsumerHosts(description));
            allPartitions.addAll(assigned);
            allPartitions.addAll(committedOffsets.getOrDefault(groupId, Collections.emptyMap()).keySet());
        }

        Map<TopicPartition, Long> endOffsets = new HashMap<>();
        Map<TopicPartition, String> endOffsetErrors = new HashMap<>();
        Map<String, KafkaFuture<TopicDescription>> topicDescriptions = startSnapshotTopicDescriptions(admin, allPartitions, deadline);
        if (!allPartitions.isEmpty()) {
            Map<TopicPartition, OffsetSpec> endOffsetSpecs = new LinkedHashMap<>();
            for (TopicPartition topicPartition : allPartitions) {
                endOffsetSpecs.put(topicPartition, OffsetSpec.latest());
            }
            try {
                ListOffsetsResult latestOffsets = admin.listOffsets(
                    endOffsetSpecs,
                    new ListOffsetsOptions().timeoutMs((int) remainingMillis(deadline))
                );
                for (TopicPartition topicPartition : allPartitions) {
                    try {
                        ListOffsetsResult.ListOffsetsResultInfo info = latestOffsets
                            .partitionResult(topicPartition)
                            .get(remainingMillis(deadline), TimeUnit.MILLISECONDS);
                        endOffsets.put(topicPartition, info.offset());
                    } catch (Exception error) {
                        endOffsetErrors.put(topicPartition, normalizeErrorMessage(error));
                    }
                }
            } catch (Exception error) {
                String message = normalizeErrorMessage(error);
                for (TopicPartition topicPartition : allPartitions) {
                    endOffsetErrors.put(topicPartition, message);
                }
            }
        }

        Map<TopicPartition, String> leaderHosts = snapshotLeaderHosts(topicDescriptions, allPartitions, deadline);
        List<Map<String, Object>> groups = new ArrayList<>();
        for (ConsumerGroupListing listing : sortedListings) {
            String groupId = listing.groupId();
            ConsumerGroupDescription description = descriptions.get(groupId);
            Set<TopicPartition> groupPartitions = new LinkedHashSet<>(
                assignedPartitions.getOrDefault(groupId, Collections.emptySet())
            );
            groupPartitions.addAll(committedOffsets.getOrDefault(groupId, Collections.emptyMap()).keySet());
            long unavailableEndOffsetCount = groupPartitions.stream()
                .filter(endOffsetErrors::containsKey)
                .count();
            if (unavailableEndOffsetCount > 0) {
                snapshotErrors(errors, groupId).add(
                    "End offsets unavailable for " + unavailableEndOffsetCount + " partition(s)"
                );
            }
            groups.add(consumerGroupSnapshotRow(
                groupId,
                description != null
                    ? description.state().name()
                    : listing.state().map(Enum::name).orElse("UNKNOWN"),
                listing.isSimpleConsumerGroup(),
                description == null ? null : description.members().size(),
                assignedPartitions.getOrDefault(groupId, Collections.emptySet()),
                committedOffsets.getOrDefault(groupId, Collections.emptyMap()),
                committedOffsetsAvailable.getOrDefault(groupId, false),
                endOffsets,
                leaderHosts,
                consumerHostsByGroup.getOrDefault(groupId, Map.of()),
                errors.getOrDefault(groupId, new LinkedHashSet<>())
            ));
        }

        return Collections.singletonMap("groups", groups);
    }

    private static Map<String, KafkaFuture<TopicDescription>> startSnapshotTopicDescriptions(
        Admin admin, Set<TopicPartition> partitions, long deadline
    ) {
        if (partitions.isEmpty() || deadline <= System.currentTimeMillis()) {
            return Map.of();
        }
        Set<String> topics = partitions.stream().map(TopicPartition::topic).collect(Collectors.toSet());
        try {
            return admin.describeTopics(topics, new DescribeTopicsOptions().timeoutMs((int) remainingMillis(deadline)))
                .topicNameValues();
        } catch (RuntimeException error) {
            logger().debug("Partition leaders unavailable: {}", normalizeErrorMessage(error));
            return Map.of();
        }
    }

    static Map<TopicPartition, String> snapshotLeaderHosts(
        Map<String, KafkaFuture<TopicDescription>> descriptions, Set<TopicPartition> partitions, long deadline
    ) {
        Map<TopicPartition, String> hosts = new HashMap<>();
        for (var entry : descriptions.entrySet()) {
            KafkaFuture<TopicDescription> future = entry.getValue();
            long remaining = deadline - System.currentTimeMillis();
            if (remaining <= 0 && !future.isDone()) continue;
            try {
                for (TopicPartitionInfo info : future.get(Math.max(0L, remaining), TimeUnit.MILLISECONDS).partitions()) {
                    TopicPartition partition = new TopicPartition(entry.getKey(), info.partition());
                    Node leader = info.leader();
                    if (partitions.contains(partition) && leader != null && !leader.isEmpty()) {
                        hosts.put(partition, leader.host());
                    }
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                break;
            } catch (Exception error) {
                // A denied or unavailable topic must not discard lag or another topic's leader.
                logger().debug("Partition leaders unavailable for {}: {}", entry.getKey(), normalizeErrorMessage(error));
            }
        }
        return hosts;
    }

    static Map<TopicPartition, String> snapshotConsumerHosts(ConsumerGroupDescription description) {
        if (description == null || description.members() == null) {
            return Map.of();
        }
        Map<TopicPartition, String> hosts = new HashMap<>();
        for (MemberDescription member : description.members()) {
            if (member == null || member.assignment() == null) {
                continue;
            }
            String host = normalizeConsumerHost(member.host());
            if (host == null) {
                continue;
            }
            for (TopicPartition topicPartition : member.assignment().topicPartitions()) {
                hosts.putIfAbsent(topicPartition, host);
            }
        }
        return hosts;
    }

    static String normalizeConsumerHost(String host) {
        if (host == null) {
            return null;
        }
        String trimmed = host.trim();
        // Kafka MemberDescription.host() comes from InetAddress.toString() (e.g. "/10.0.0.5").
        if (trimmed.startsWith("/")) {
            trimmed = trimmed.substring(1).trim();
        }
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static LinkedHashSet<String> snapshotErrors(
        Map<String, LinkedHashSet<String>> errors,
        String groupId
    ) {
        return errors.computeIfAbsent(groupId, ignored -> new LinkedHashSet<>());
    }

    static Map<String, Object> consumerGroupSnapshotRow(
        String groupId,
        String state,
        boolean simpleGroup,
        Integer memberCount,
        Collection<TopicPartition> assignedPartitions,
        Map<TopicPartition, OffsetAndMetadata> committedOffsets,
        boolean committedOffsetsAvailable,
        Map<TopicPartition, Long> endOffsets,
        Map<TopicPartition, String> leaderHosts,
        Map<TopicPartition, String> consumerHosts,
        Collection<String> errors
    ) {
        Set<TopicPartition> topicPartitions = new LinkedHashSet<>(assignedPartitions);
        topicPartitions.addAll(committedOffsets.keySet());
        List<TopicPartition> sortedPartitions = new ArrayList<>(topicPartitions);
        sortedPartitions.sort(Comparator
            .comparing(TopicPartition::topic)
            .thenComparingInt(TopicPartition::partition));

        Set<String> topics = new TreeSet<>();
        List<Map<String, Object>> partitions = new ArrayList<>();
        long totalLag = 0;
        boolean lagAvailable = committedOffsetsAvailable && !sortedPartitions.isEmpty();
        for (TopicPartition topicPartition : sortedPartitions) {
            topics.add(topicPartition.topic());
            OffsetAndMetadata committed = committedOffsets.get(topicPartition);
            Long currentOffset = committed == null ? null : committed.offset();
            Long endOffset = endOffsets.get(topicPartition);
            Long lag = currentOffset == null || endOffset == null
                ? null
                : Math.max(0, endOffset - currentOffset);
            if (lag == null) {
                lagAvailable = false;
            } else {
                totalLag += lag;
            }

            Map<String, Object> partition = new LinkedHashMap<>();
            partition.put("topic", topicPartition.topic());
            partition.put("partition", topicPartition.partition());
            partition.put("leaderHost", leaderHosts.get(topicPartition));
            partition.put("consumerHost", consumerHosts.get(topicPartition));
            partition.put("currentOffset", currentOffset);
            partition.put("endOffset", endOffset);
            partition.put("lag", lag);
            partitions.add(partition);
        }

        Map<String, Object> group = new LinkedHashMap<>();
        group.put("groupId", groupId);
        group.put("state", state);
        group.put("simpleGroup", simpleGroup);
        group.put("memberCount", memberCount);
        group.put("topics", new ArrayList<>(topics));
        group.put("totalLag", lagAvailable ? totalLag : null);
        group.put("lagAvailable", lagAvailable);
        group.put("partitions", partitions);
        group.put("error", errors.isEmpty() ? null : String.join("; ", errors));
        return group;
    }

    private static Object describeConsumerGroup(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String groupId = stringOrEmpty(params, "groupId");

        ConsumerGroupDescription desc = admin.describeConsumerGroups(Collections.singletonList(groupId))
            .all().get(timeout, TimeUnit.MILLISECONDS).get(groupId);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("groupId", desc.groupId());
        result.put("state", desc.state().name());
        result.put("coordinator", nodeToMap(desc.coordinator()));
        result.put("partitionAssignor", desc.partitionAssignor());

        List<Map<String, Object>> members = new ArrayList<>();
        for (MemberDescription member : desc.members()) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("memberId", member.consumerId());
            m.put("clientId", member.clientId());
            m.put("host", member.host());
            List<Map<String, Object>> assignments = new ArrayList<>();
            for (TopicPartition tp : member.assignment().topicPartitions()) {
                Map<String, Object> a = new LinkedHashMap<>();
                a.put("topic", tp.topic());
                a.put("partition", tp.partition());
                assignments.add(a);
            }
            m.put("assignments", assignments);
            members.add(m);
        }
        result.put("members", members);
        return result;
    }

    private static Object listProducers(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String topic = stringOrEmpty(params, "topic");

        try {
            TopicDescription desc = admin.describeTopics(Collections.singletonList(topic))
                .allTopicNames().get(timeout, TimeUnit.MILLISECONDS).get(topic);
            List<TopicPartition> partitions = desc.partitions().stream()
                .map(pi -> new TopicPartition(topic, pi.partition()))
                .collect(Collectors.toList());

            DescribeProducersResult described = admin.describeProducers(
                partitions,
                new DescribeProducersOptions().timeoutMs(timeout));

            Map<Long, Map<String, Object>> byProducer = new LinkedHashMap<>();
            for (TopicPartition tp : partitions) {
                DescribeProducersResult.PartitionProducerState state =
                    described.partitionResult(tp).get(timeout, TimeUnit.MILLISECONDS);
                for (ProducerState producerState : state.activeProducers()) {
                    long producerId = producerState.producerId();
                    Map<String, Object> producer = byProducer.computeIfAbsent(producerId, id -> {
                        Map<String, Object> p = new LinkedHashMap<>();
                        p.put("producerId", id);
                        p.put("producerName", "producer-" + id);
                        p.put("msgRateIn", 0.0);
                        p.put("msgThroughputIn", 0.0);
                        p.put("clientVersion", "Kafka producer");
                        p.put("partitions", new ArrayList<Integer>());
                        p.put("lastTimestamp", producerState.lastTimestamp());
                        return p;
                    });
                    @SuppressWarnings("unchecked")
                    List<Integer> producerPartitions = (List<Integer>) producer.get("partitions");
                    producerPartitions.add(tp.partition());
                    long currentLastTimestamp = (long) producer.get("lastTimestamp");
                    if (producerState.lastTimestamp() > currentLastTimestamp) {
                        producer.put("lastTimestamp", producerState.lastTimestamp());
                    }
                }
            }

            for (Map<String, Object> producer : byProducer.values()) {
                @SuppressWarnings("unchecked")
                List<Integer> producerPartitions = (List<Integer>) producer.get("partitions");
                producerPartitions.sort(Integer::compareTo);
                producer.put(
                    "address",
                    producerPartitions.size() == 1
                        ? "partition " + producerPartitions.get(0)
                        : "partitions " + producerPartitions.stream().map(String::valueOf).collect(Collectors.joining(", "))
                );
            }

            return Collections.singletonMap("producers", new ArrayList<>(byProducer.values()));
        } catch (Exception e) {
            if (isUnsupportedVersionError(e)) {
                logger().info("Kafka broker does not support describeProducers; returning an empty producer list");
                return Collections.singletonMap("producers", Collections.emptyList());
            }
            throw e;
        }
    }

    private static Object deleteConsumerGroup(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String groupId = stringOrEmpty(params, "groupId");
        admin.deleteConsumerGroups(Collections.singletonList(groupId))
            .all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    private static Object resetConsumerGroupOffsets(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String groupId = stringOrEmpty(params, "groupId");
        String topic = stringOrEmpty(params, "topic");

        Map<TopicPartition, OffsetAndMetadata> offsets = explicitConsumerGroupOffsets(params, topic);

        // If no explicit offsets, check for a "position" parameter.
        if (offsets.isEmpty()) {
            String position = stringOrDefault(params, "position", "latest");
            Long timestampMs = params.has("timestampMs") && !params.get("timestampMs").isJsonNull()
                ? params.get("timestampMs").getAsLong() : null;
            TopicDescription desc = admin.describeTopics(Collections.singletonList(topic))
                .allTopicNames().get(timeout, TimeUnit.MILLISECONDS).get(topic);

            Map<TopicPartition, OffsetSpec> specMap = new HashMap<>();
            for (TopicPartitionInfo pi : desc.partitions()) {
                TopicPartition tp = new TopicPartition(topic, pi.partition());
                specMap.put(tp, offsetSpecForPosition(position, timestampMs));
            }
            Map<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> resolved =
                admin.listOffsets(specMap).all().get(timeout, TimeUnit.MILLISECONDS);
            List<TopicPartition> unresolvedTimestampPartitions = new ArrayList<>();
            for (Map.Entry<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> entry : resolved.entrySet()) {
                long offset = entry.getValue().offset();
                if (offset >= 0) {
                    offsets.put(entry.getKey(), new OffsetAndMetadata(offset));
                } else {
                    unresolvedTimestampPartitions.add(entry.getKey());
                }
            }
            if (!unresolvedTimestampPartitions.isEmpty()) {
                Map<TopicPartition, OffsetSpec> latestSpecs = new HashMap<>();
                for (TopicPartition tp : unresolvedTimestampPartitions) {
                    latestSpecs.put(tp, OffsetSpec.latest());
                }
                Map<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> latest =
                    admin.listOffsets(latestSpecs).all().get(timeout, TimeUnit.MILLISECONDS);
                for (Map.Entry<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> entry : latest.entrySet()) {
                    offsets.put(entry.getKey(), new OffsetAndMetadata(entry.getValue().offset()));
                }
            }
        }

        admin.alterConsumerGroupOffsets(groupId, offsets)
            .all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    static Map<TopicPartition, OffsetAndMetadata> explicitConsumerGroupOffsets(JsonObject params, String topic) {
        Map<TopicPartition, OffsetAndMetadata> offsets = new HashMap<>();
        if (!params.has("offsets")) {
            return offsets;
        }
        JsonElement offsetsElement = params.get("offsets");
        if (!offsetsElement.isJsonArray()) {
            throw new IllegalArgumentException("offsets must be an array");
        }
        JsonArray offsetArray = offsetsElement.getAsJsonArray();
        if (offsetArray.isEmpty()) {
            throw new IllegalArgumentException("offsets must contain at least one partition offset");
        }
        for (JsonElement element : offsetArray) {
            if (!element.isJsonObject()) {
                throw new IllegalArgumentException("each offset must be an object");
            }
            JsonObject value = element.getAsJsonObject();
            int partition = nonNegativeExactInt(value, "partition");
            long offset = nonNegativeExactLong(value, "offset");
            TopicPartition topicPartition = new TopicPartition(topic, partition);
            if (offsets.put(topicPartition, new OffsetAndMetadata(offset)) != null) {
                throw new IllegalArgumentException("duplicate partition in offsets: " + partition);
            }
        }
        return offsets;
    }

    private static int nonNegativeExactInt(JsonObject object, String name) {
        long value = nonNegativeExactLong(object, name);
        if (value > Integer.MAX_VALUE) {
            throw new IllegalArgumentException(name + " is outside the supported integer range");
        }
        return (int) value;
    }

    private static long nonNegativeExactLong(JsonObject object, String name) {
        JsonElement element = object.get(name);
        if (element == null || !element.isJsonPrimitive() || !element.getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException(name + " must be a non-negative integer");
        }
        try {
            java.math.BigDecimal decimal = element.getAsBigDecimal();
            if (decimal.signum() < 0 || decimal.stripTrailingZeros().scale() > 0) {
                throw new IllegalArgumentException(name + " must be a non-negative integer");
            }
            return decimal.longValueExact();
        } catch (ArithmeticException error) {
            throw new IllegalArgumentException(name + " is outside the supported integer range", error);
        }
    }

    static OffsetSpec offsetSpecForPosition(String position, Long timestampMs) {
        String normalized = position == null ? "latest" : position.trim().toLowerCase(Locale.ROOT);
        return switch (normalized) {
            case "earliest" -> OffsetSpec.earliest();
            case "latest", "" -> OffsetSpec.latest();
            case "timestamp" -> {
                if (timestampMs == null) {
                    throw new IllegalArgumentException("timestampMs is required when position is timestamp");
                }
                yield OffsetSpec.forTimestamp(timestampMs);
            }
            default -> throw new IllegalArgumentException("Unsupported reset position: " + position);
        };
    }

    // -----------------------------------------------------------------------
    // Messages
    // -----------------------------------------------------------------------

    private static Object peekMessages(JsonObject params) throws Exception {
        String topic = stringOrEmpty(params, "topic");
        Integer partition = integerOrNull(params, "partition");
        Long offset = longOrNull(params, "offset");
        int count = validatedPeekCount(intOrDefault(params, "count", 10));
        PeekStartPosition startPosition = peekStartPosition(params);
        boolean explicitStartPosition = stringOrNull(params, "startPosition") != null;
        Long startTimestamp = longOrNull(params, "timestamp");
        Long endTimestamp = longOrNull(params, "endTimestamp");
        String sortOrder = stringOrNull(params, "sortOrder");
        String normalizedKeyword = normalizePeekKeyword(params);
        boolean hasKeyword = normalizedKeyword != null;
        validatePeekRequest(
            startPosition, explicitStartPosition, partition, offset, startTimestamp, endTimestamp, sortOrder
        );
        // 时间窗口 + 最新优先时，读取方向改为从截止时间一侧倒序回扫。
        boolean newestFirst = startPosition == PeekStartPosition.TIMESTAMP && "newest".equals(sortOrder);
        boolean legacyOffsetRequest = !explicitStartPosition && offset != null;

        JsonObject conn = activeConnection;
        if (conn == null) {
            throw new IllegalStateException("Kafka Agent is not connected");
        }
        Properties props = peekConsumerProperties(conn, count, hasKeyword);
        Duration requestTimeout = Duration.ofMillis(peekRequestTimeoutMs(conn, props));

        try (KafkaConsumer<String, byte[]> consumer = activeBrokerRouting.createClient(() -> new KafkaConsumer<>(props))) {
            List<TopicPartition> candidatePartitions = resolvePeekPartitions(
                consumer, topic, partition, requestTimeout
            );
            if (candidatePartitions.isEmpty()) {
                return peekMessagesResult(Collections.emptyList(), false, hasKeyword ? 0 : null);
            }

            Map<TopicPartition, Long> beginningOffsets =
                consumer.beginningOffsets(candidatePartitions, requestTimeout);
            Map<TopicPartition, Long> endOffsets =
                consumer.endOffsets(candidatePartitions, requestTimeout);

            Map<TopicPartition, Long> timestampOffsets = Collections.emptyMap();
            if (startPosition == PeekStartPosition.TIMESTAMP) {
                Map<TopicPartition, Long> byTime = new LinkedHashMap<>();
                for (TopicPartition tp : candidatePartitions) {
                    byTime.put(tp, startTimestamp);
                }
                timestampOffsets = peekTimestampOffsets(consumer.offsetsForTimes(byTime, requestTimeout));
            }

            // An end timestamp narrows each partition's snapshot boundary to the first
            // record after the requested window, so the read never leaves the time range.
            Map<TopicPartition, Long> timestampEndOffsets = Collections.emptyMap();
            if (endTimestamp != null) {
                Map<TopicPartition, Long> byEndTime = new LinkedHashMap<>();
                for (TopicPartition tp : candidatePartitions) {
                    byEndTime.put(tp, endTimestamp == Long.MAX_VALUE ? Long.MAX_VALUE : endTimestamp + 1);
                }
                timestampEndOffsets = peekTimestampOffsets(consumer.offsetsForTimes(byEndTime, requestTimeout));
            }
            Map<TopicPartition, Long> boundedEndOffsets =
                boundedPeekEndOffsets(endOffsets, timestampEndOffsets);

            List<TopicPartition> readablePartitions = new ArrayList<>();
            Map<TopicPartition, Long> seekOffsets = new LinkedHashMap<>();
            for (TopicPartition tp : candidatePartitions) {
                long beginningOffset = beginningOffsets.getOrDefault(tp, 0L);
                long endOffset = boundedEndOffsets.getOrDefault(tp, beginningOffset);
                Long requestedOffset = startPosition == PeekStartPosition.TIMESTAMP
                    ? timestampOffsets.get(tp)
                    : requestedPeekOffset(
                        startPosition, offset, legacyOffsetRequest, beginningOffset, endOffset
                    );
                if (requestedOffset == null) {
                    continue;
                }
                Long seekOffset = normalizePeekOffset(requestedOffset, beginningOffset, endOffset);
                if (seekOffset == null) {
                    continue;
                }
                readablePartitions.add(tp);
                seekOffsets.put(tp, seekOffset);
            }
            if (readablePartitions.isEmpty()) {
                return peekMessagesResult(Collections.emptyList(), false, hasKeyword ? 0 : null);
            }

            int scanLimit = peekScanLimit(count, readablePartitions.size(), startPosition, hasKeyword);
            int messagesPerPartition = startPosition == PeekStartPosition.LATEST
                ? latestPeekMessagesPerPartition(count, readablePartitions.size(), scanLimit)
                // Key-routed matches often live on one partition; let any partition fill the page.
                : (hasKeyword ? count : peekMessagesPerPartition(count, readablePartitions.size()));
            boolean latestBudgetLimited = startPosition == PeekStartPosition.LATEST
                && messagesPerPartition < count;
            Map<TopicPartition, Long> snapshotEndOffsets = new LinkedHashMap<>();
            if (startPosition == PeekStartPosition.LATEST) {
                int initialLatestWindow = hasKeyword
                    ? Math.max(
                        messagesPerPartition,
                        Math.min(KEYWORD_PEEK_POLL_RECORDS, Math.max(1, scanLimit / readablePartitions.size()))
                    )
                    : messagesPerPartition;
                for (TopicPartition tp : readablePartitions) {
                    long beginningOffset = beginningOffsets.getOrDefault(tp, 0L);
                    long endOffset = boundedEndOffsets.getOrDefault(tp, beginningOffset);
                    seekOffsets.put(tp, recentPeekStartOffset(
                        beginningOffset, endOffset, initialLatestWindow
                    ));
                }
            }
            for (TopicPartition tp : readablePartitions) {
                snapshotEndOffsets.put(tp, boundedEndOffsets.getOrDefault(tp, 0L));
            }

            // 最新优先回扫：初始 seek 挪到窗口右侧靠前的一批，收集阶段按批向左回退。
            Map<TopicPartition, Long> reverseWindowStarts = new LinkedHashMap<>();
            Map<TopicPartition, Long> reverseWindowEnds = new LinkedHashMap<>();
            if (newestFirst) {
                for (TopicPartition tp : readablePartitions) {
                    long floor = seekOffsets.get(tp);
                    long windowEnd = boundedEndOffsets.getOrDefault(tp, floor);
                    reverseWindowStarts.put(tp, floor);
                    reverseWindowEnds.put(tp, windowEnd);
                    seekOffsets.put(tp, Math.max(floor, windowEnd - REVERSE_PEEK_BATCH_RECORDS));
                }
            }

            consumer.assign(readablePartitions);
            for (Map.Entry<TopicPartition, Long> entry : seekOffsets.entrySet()) {
                consumer.seek(entry.getKey(), entry.getValue());
            }

            long deadlineNs = System.nanoTime() + requestTimeout.toNanos();
            Duration pollTimeout = Duration.ofMillis(Math.min(500L, requestTimeout.toMillis()));
            PeekRecordFilter keywordFilter = record -> recordMatchesKeyword(record, normalizedKeyword);
            PeekRecordFilter windowFilter = record -> recordIsBeforeEndOffset(record, snapshotEndOffsets)
                && recordIsWithinEndTimestamp(record, endTimestamp)
                && keywordFilter.include(record);
            PeekPartitionPauser partitionPauser = tp -> consumer.pause(Collections.singleton(tp));
            PeekCollectionState collection;
            if (startPosition == PeekStartPosition.LATEST) {
                collection = collectLatestPeekedMessages(
                    timeout -> consumer.poll(timeout),
                    consumer::position,
                    consumer::seek,
                    partitionPauser,
                    keywordFilter,
                    readablePartitions,
                    beginningOffsets,
                    seekOffsets,
                    snapshotEndOffsets,
                    messagesPerPartition,
                    scanLimit,
                    deadlineNs,
                    pollTimeout
                );
                collection.incomplete = collection.incomplete || latestBudgetLimited;
            } else if (newestFirst) {
                collection = new PeekCollectionState(readablePartitions, messagesPerPartition);
                collection.incomplete = !collectPeekedMessagesNewestFirst(
                    timeout -> consumer.poll(timeout),
                    consumer::position,
                    consumer::seek,
                    partitionPauser,
                    windowFilter,
                    readablePartitions,
                    reverseWindowStarts,
                    reverseWindowEnds,
                    collection,
                    scanLimit,
                    deadlineNs,
                    pollTimeout
                );
            } else {
                PeekCollectionCompletionChecker snapshotComplete = state -> allPeekPartitionsComplete(
                    readablePartitions,
                    state.remainingByPartition,
                    currentPeekPositions(consumer, readablePartitions),
                    snapshotEndOffsets
                );
                collection = new PeekCollectionState(readablePartitions, messagesPerPartition);
                collection.incomplete = !collectPeekedMessages(
                    timeout -> consumer.poll(timeout),
                    snapshotComplete,
                    windowFilter,
                    partitionPauser,
                    collection,
                    scanLimit,
                    deadlineNs,
                    pollTimeout
                );
            }
            List<Map<String, Object>> messages = sortAndLimitPeekedMessages(
                collection.messages, count, newestFirst ? PeekStartPosition.LATEST : startPosition
            );
            return peekMessagesResult(messages, collection.incomplete, hasKeyword ? collection.scannedRecords : null);
        }
    }

    static Map<String, Object> peekMessagesResult(List<Map<String, Object>> messages, boolean incomplete) {
        return peekMessagesResult(messages, incomplete, null);
    }

    static Map<String, Object> peekMessagesResult(
        List<Map<String, Object>> messages,
        boolean incomplete,
        Integer scannedCount
    ) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("messages", messages);
        result.put("incomplete", incomplete);
        if (scannedCount != null) {
            result.put("scannedCount", scannedCount);
        }
        return result;
    }

    static int validatedPeekCount(int count) {
        if (count < 1 || count > MAX_PEEK_MESSAGE_COUNT) {
            throw new IllegalArgumentException(
                "Peek message count must be between 1 and " + MAX_PEEK_MESSAGE_COUNT
            );
        }
        return count;
    }

    static int peekRequestTimeoutMs(JsonObject conn, Properties props) {
        Integer connectionTimeout = integerOrNull(conn, "request_timeout_ms");
        if (connectionTimeout != null) {
            return positiveTimeoutMs("request_timeout_ms", connectionTimeout);
        }
        String configuredTimeout = props.getProperty(
            ConsumerConfig.REQUEST_TIMEOUT_MS_CONFIG,
            String.valueOf(DEFAULT_REQUEST_TIMEOUT_MS)
        );
        try {
            return positiveTimeoutMs(ConsumerConfig.REQUEST_TIMEOUT_MS_CONFIG, Integer.parseInt(configuredTimeout));
        } catch (NumberFormatException error) {
            throw new IllegalArgumentException(
                ConsumerConfig.REQUEST_TIMEOUT_MS_CONFIG + " must be a positive integer", error
            );
        }
    }

    private static int positiveTimeoutMs(String name, int timeoutMs) {
        if (timeoutMs <= 0) {
            throw new IllegalArgumentException(name + " must be a positive integer");
        }
        return timeoutMs;
    }

    static Properties peekConsumerProperties(JsonObject conn, int count) {
        return peekConsumerProperties(conn, count, false);
    }

    static Properties peekConsumerProperties(JsonObject conn, int count, boolean hasKeyword) {
        Properties props = new Properties();
        props.put(ConsumerConfig.BOOTSTRAP_SERVERS_CONFIG, bootstrapServers(conn));
        applyConnectionProperties(conn, props);
        props.put(ConsumerConfig.GROUP_ID_CONFIG, "dbx-peek-" + UUID.randomUUID());
        props.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.StringDeserializer");
        props.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG,
            "org.apache.kafka.common.serialization.ByteArrayDeserializer");
        props.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, "false");
        props.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "none");
        int pollRecords = hasKeyword ? Math.max(count, KEYWORD_PEEK_POLL_RECORDS) : count;
        props.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, pollRecords);
        return props;
    }

    static String normalizePeekKeyword(JsonObject params) {
        String raw = stringOrNull(params, "keyword");
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        return trimmed.isEmpty() ? null : trimmed.toLowerCase(Locale.ROOT);
    }

    /**
     * Case-insensitive substring match against Kafka key, headers (key or UTF-8 value),
     * and payload (UTF-8 text when valid, otherwise Base64 matching message display).
     */
    static boolean recordMatchesKeyword(ConsumerRecord<String, byte[]> record, String normalizedKeyword) {
        if (normalizedKeyword == null || normalizedKeyword.isEmpty()) {
            return true;
        }
        if (containsIgnoreCase(record.key(), normalizedKeyword)) {
            return true;
        }
        if (record.headers() != null) {
            for (Header header : record.headers()) {
                if (containsIgnoreCase(header.key(), normalizedKeyword)) {
                    return true;
                }
                byte[] headerValue = header.value();
                if (headerValue != null && headerValue.length > 0
                    && containsIgnoreCase(new String(headerValue, StandardCharsets.UTF_8), normalizedKeyword)) {
                    return true;
                }
            }
        }
        byte[] value = record.value();
        if (value != null && value.length > 0) {
            String text = tryDecodeUtf8(value);
            String payload = text != null ? text : Base64.getEncoder().encodeToString(value);
            if (containsIgnoreCase(payload, normalizedKeyword)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsIgnoreCase(String candidate, String normalizedKeyword) {
        return candidate != null && candidate.toLowerCase(Locale.ROOT).contains(normalizedKeyword);
    }

    /**
     * Reads until each partition supplies its share of the page or reaches the snapshot boundary.
     * This counts retained records, rather than treating an offset range as a record count.
     */
    static List<Map<String, Object>> collectPeekedMessages(
        PeekRecordPoller poller,
        PeekCaughtUpChecker caughtUpChecker,
        PeekRecordFilter recordFilter,
        List<TopicPartition> partitions,
        int messagesPerPartition,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        PeekCollectionState collection = new PeekCollectionState(partitions, messagesPerPartition);
        collectPeekedMessages(
            poller,
            state -> state.allPartitionQuotasSatisfied() || caughtUpChecker.allPartitionsCaughtUp(),
            recordFilter,
            ignored -> { },
            collection,
            maxScanRecords,
            deadlineNs,
            pollTimeout
        );
        return collection.messages;
    }

    private static boolean collectPeekedMessages(
        PeekRecordPoller poller,
        PeekCollectionCompletionChecker completionChecker,
        PeekRecordFilter recordFilter,
        PeekPartitionPauser partitionPauser,
        PeekCollectionState collection,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        while (System.nanoTime() < deadlineNs) {
            if (completionChecker.isComplete(collection)) {
                return true;
            }
            long remainingNs = deadlineNs - System.nanoTime();
            if (remainingNs <= 0) {
                break;
            }
            Duration timeout = pollTimeout.toNanos() > remainingNs
                ? Duration.ofNanos(remainingNs)
                : pollTimeout;
            ConsumerRecords<String, byte[]> records = poller.poll(timeout);
            if (records.isEmpty()) {
                continue;
            }
            for (ConsumerRecord<String, byte[]> record : records) {
                if (collection.scannedRecords >= maxScanRecords) {
                    return false;
                }
                collection.scannedRecords++;
                TopicPartition partition = new TopicPartition(record.topic(), record.partition());
                int remaining = collection.remainingByPartition.getOrDefault(partition, 0);
                if (remaining <= 0 || !recordFilter.include(record)) {
                    continue;
                }
                collection.messages.add(peekedMessageFromRecord(record));
                int nextRemaining = remaining - 1;
                collection.remainingByPartition.put(partition, nextRemaining);
                if (nextRemaining == 0) {
                    partitionPauser.pause(partition);
                }
            }
        }
        return completionChecker.isComplete(collection);
    }

    /**
     * Time-window queries with newest sort order need the newest records first, but Kafka
     * only consumes forward. The read therefore starts near the window's right edge and
     * seeks one fixed batch backward whenever the current batch is fully consumed, stopping
     * when the page quota is met or the window's left edge is reached.
     */
    static List<Map<String, Object>> collectPeekedMessagesNewestFirst(
        PeekRecordPoller poller,
        PeekBatchPositionReader positionReader,
        PeekBatchSeeker seeker,
        PeekRecordFilter recordFilter,
        List<TopicPartition> partitions,
        Map<TopicPartition, Long> windowStartOffsets,
        Map<TopicPartition, Long> windowEndOffsets,
        int messagesPerPartition,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        PeekCollectionState collection = new PeekCollectionState(partitions, messagesPerPartition);
        collectPeekedMessagesNewestFirst(
            poller,
            positionReader,
            seeker,
            ignored -> { },
            recordFilter,
            partitions,
            windowStartOffsets,
            windowEndOffsets,
            collection,
            maxScanRecords,
            deadlineNs,
            pollTimeout
        );
        return collection.messages;
    }

    private static boolean collectPeekedMessagesNewestFirst(
        PeekRecordPoller poller,
        PeekBatchPositionReader positionReader,
        PeekBatchSeeker seeker,
        PeekPartitionPauser partitionPauser,
        PeekRecordFilter recordFilter,
        List<TopicPartition> partitions,
        Map<TopicPartition, Long> windowStartOffsets,
        Map<TopicPartition, Long> windowEndOffsets,
        PeekCollectionState collection,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        Map<TopicPartition, Long> batchStarts = new HashMap<>();
        Map<TopicPartition, Long> batchEnds = new HashMap<>();
        for (TopicPartition partition : partitions) {
            long floor = windowStartOffsets.getOrDefault(partition, 0L);
            long windowEnd = windowEndOffsets.getOrDefault(partition, floor);
            batchStarts.put(partition, Math.max(floor, windowEnd - REVERSE_PEEK_BATCH_RECORDS));
            batchEnds.put(partition, windowEnd);
        }
        while (System.nanoTime() < deadlineNs) {
            if (allReversePeekPartitionsExhausted(
                partitions, collection, windowStartOffsets, batchStarts, batchEnds, positionReader
            )) {
                return true;
            }
            long remainingNs = deadlineNs - System.nanoTime();
            if (remainingNs <= 0) {
                break;
            }
            Duration timeout = pollTimeout.toNanos() > remainingNs
                ? Duration.ofNanos(remainingNs)
                : pollTimeout;
            ConsumerRecords<String, byte[]> records = poller.poll(timeout);
            for (ConsumerRecord<String, byte[]> record : records) {
                if (collection.scannedRecords >= maxScanRecords) {
                    return false;
                }
                collection.scannedRecords++;
                TopicPartition partition = new TopicPartition(record.topic(), record.partition());
                int remaining = collection.remainingByPartition.getOrDefault(partition, 0);
                if (remaining <= 0
                    || !recordIsBeforeEndOffset(record, batchEnds)
                    || !recordFilter.include(record)) {
                    continue;
                }
                collection.messages.add(peekedMessageFromRecord(record));
                int nextRemaining = remaining - 1;
                collection.remainingByPartition.put(partition, nextRemaining);
                if (nextRemaining == 0) {
                    partitionPauser.pause(partition);
                }
            }
            // Seek backward only after the current batch is fully consumed; seeking earlier
            // would drop buffered records that poll has not returned yet.
            for (TopicPartition partition : partitions) {
                if (collection.remainingByPartition.getOrDefault(partition, 0) <= 0) {
                    continue;
                }
                long floor = windowStartOffsets.getOrDefault(partition, 0L);
                long batchStart = batchStarts.get(partition);
                if (positionReader.position(partition) < batchEnds.get(partition)) {
                    continue;
                }
                if (batchStart <= floor) {
                    partitionPauser.pause(partition);
                    continue;
                }
                long previousStart = Math.max(floor, batchStart - REVERSE_PEEK_BATCH_RECORDS);
                batchEnds.put(partition, batchStart);
                batchStarts.put(partition, previousStart);
                seeker.seek(partition, previousStart);
            }
        }
        return allReversePeekPartitionsExhausted(
            partitions, collection, windowStartOffsets, batchStarts, batchEnds, positionReader
        );
    }

    /**
     * A partition is done when its page quota is satisfied; otherwise it needs its current
     * batch fully consumed and its batch start sitting on the window's left edge.
     */
    static boolean allReversePeekPartitionsExhausted(
        List<TopicPartition> partitions,
        PeekCollectionState collection,
        Map<TopicPartition, Long> windowStartOffsets,
        Map<TopicPartition, Long> batchStarts,
        Map<TopicPartition, Long> batchEnds,
        PeekBatchPositionReader positionReader
    ) {
        for (TopicPartition partition : partitions) {
            if (collection.remainingByPartition.getOrDefault(partition, 0) <= 0) {
                continue;
            }
            long floor = windowStartOffsets.getOrDefault(partition, 0L);
            if (batchStarts.getOrDefault(partition, floor) > floor) {
                return false;
            }
            if (positionReader.position(partition) < batchEnds.getOrDefault(partition, 0L)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Starts at the snapshot tail and widens backward when compacted offsets, retained-offset
     * gaps, or keyword filtering leave a partition short of its record quota.
     */
    static PeekCollectionState collectLatestPeekedMessages(
        PeekRecordPoller poller,
        PeekBatchPositionReader positionReader,
        PeekBatchSeeker seeker,
        PeekPartitionPauser partitionPauser,
        PeekRecordFilter recordFilter,
        List<TopicPartition> partitions,
        Map<TopicPartition, Long> beginningOffsets,
        Map<TopicPartition, Long> initialSeekOffsets,
        Map<TopicPartition, Long> snapshotEndOffsets,
        int messagesPerPartition,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        Map<TopicPartition, Long> rangeStartOffsets = new LinkedHashMap<>(initialSeekOffsets);
        Map<TopicPartition, Long> rangeEndOffsets = new LinkedHashMap<>(snapshotEndOffsets);
        PeekCollectionState collection = new PeekCollectionState(partitions, messagesPerPartition);
        Map<TopicPartition, Integer> scanBudgets = new HashMap<>();
        shareLatestPeekBudget(scanBudgets, partitions, maxScanRecords);
        while (!collection.allPartitionQuotasSatisfied()) {
            PeekCollectionCompletionChecker rangeComplete = state -> allPeekPartitionsComplete(
                partitions,
                state.remainingByPartition,
                currentPeekPositions(positionReader, partitions),
                rangeEndOffsets
            );
            int scannedBeforeRange = collection.scannedRecords;
            if (!collectLatestPeekRange(
                poller,
                positionReader,
                seeker,
                rangeComplete,
                rangeStartOffsets,
                rangeEndOffsets,
                scanBudgets,
                recordFilter,
                collection,
                maxScanRecords,
                deadlineNs,
                pollTimeout
            )) {
                collection.incomplete = true;
                break;
            }
            if (collection.allPartitionQuotasSatisfied()) {
                break;
            }

            List<TopicPartition> expandable = new ArrayList<>();
            int releasedBudget = 0;
            for (TopicPartition partition : partitions) {
                if (collection.remainingByPartition.getOrDefault(partition, 0) <= 0
                    || rangeStartOffsets.get(partition) <= beginningOffsets.getOrDefault(partition, 0L)) {
                    partitionPauser.pause(partition);
                    Integer unused = scanBudgets.remove(partition);
                    if (unused != null) {
                        releasedBudget += unused;
                    }
                } else {
                    expandable.add(partition);
                }
            }
            if (expandable.isEmpty()) {
                break;
            }
            int remainingBudget = maxScanRecords - collection.scannedRecords;
            if (remainingBudget <= 0) {
                collection.incomplete = true;
                break;
            }

            // Kafka 从 seek 位点正向拉取，窗口超过剩余额度会先读旧消息，漏掉更近的 key。
            // 稀疏分区尚未扫描的额度不能被密集分区抢占。仅分配已完成分区退回的额度。
            shareLatestPeekBudget(scanBudgets, expandable, releasedBudget);
            for (TopicPartition partition : expandable) {
                long currentStart = rangeStartOffsets.get(partition);
                long rangeWidth = rangeEndOffsets.get(partition) - currentStart;
                rangeEndOffsets.put(partition, currentStart);
                int perPartitionBudget = scanBudgets.get(partition);
                if (perPartitionBudget == 0) {
                    continue;
                }
                long floor = beginningOffsets.getOrDefault(partition, 0L);
                // 整轮没有读到记录且窗口已覆盖分摊额度时，继续倍增以跨过压缩产生的空洞。
                if (collection.scannedRecords > scannedBeforeRange || rangeWidth < perPartitionBudget) {
                    floor = Math.max(floor, currentStart - perPartitionBudget);
                }
                long nextStart = previousLatestPeekStartOffset(floor, currentStart, rangeWidth);
                rangeStartOffsets.put(partition, nextStart);
                seeker.seek(partition, nextStart);
            }
        }
        return collection;
    }

    private static void shareLatestPeekBudget(
        Map<TopicPartition, Integer> budgets,
        List<TopicPartition> partitions,
        int available
    ) {
        for (int i = 0; i < partitions.size() && available > 0; i++) {
            int share = available / (partitions.size() - i);
            budgets.merge(partitions.get(i), share, Integer::sum);
            available -= share;
        }
    }

    /**
     * Scans one backward-expanded range to its end, retaining only each partition's newest
     * remaining records. Stopping early would select older records from a widened range.
     */
    private static boolean collectLatestPeekRange(
        PeekRecordPoller poller,
        PeekBatchPositionReader positionReader,
        PeekBatchSeeker seeker,
        PeekCollectionCompletionChecker rangeComplete,
        Map<TopicPartition, Long> rangeStartOffsets,
        Map<TopicPartition, Long> rangeEndOffsets,
        Map<TopicPartition, Integer> scanBudgets,
        PeekRecordFilter recordFilter,
        PeekCollectionState collection,
        int maxScanRecords,
        long deadlineNs,
        Duration pollTimeout
    ) {
        Map<TopicPartition, Deque<Map<String, Object>>> rangeMessages = new HashMap<>();
        while (System.nanoTime() < deadlineNs) {
            if (rangeComplete.isComplete(collection)) {
                break;
            }
            long remainingNs = deadlineNs - System.nanoTime();
            if (remainingNs <= 0) {
                break;
            }
            Duration timeout = pollTimeout.toNanos() > remainingNs
                ? Duration.ofNanos(remainingNs)
                : pollTimeout;
            ConsumerRecords<String, byte[]> records = poller.poll(timeout);
            for (TopicPartition partition : records.partitions()) {
                List<ConsumerRecord<String, byte[]>> batch = records.records(partition);
                Long end = rangeEndOffsets.get(partition);
                int budget = scanBudgets.getOrDefault(partition, 0);
                if (end == null || batch.isEmpty() || budget == 0) {
                    continue;
                }
                long first = batch.get(0).offset();
                // 空洞后的首批可能离右端很远。用实际返回条数和未读取区间的上界判断能否完整扫描。
                if (end - first > budget && (batch.size() > budget
                    ? batch.get(budget).offset() < end
                    : end - positionReader.position(partition) > budget - batch.size())) {
                    // 从较新的一半继续定位，未检查的旧区间保留给后续回扫，不消耗其他分区的额度。
                    long nextStart = Math.min(end - budget, first + (end - first) / 2);
                    rangeStartOffsets.put(partition, nextStart);
                    seeker.seek(partition, nextStart);
                    continue;
                }
                for (ConsumerRecord<String, byte[]> record : batch) {
                    // Skip records past the current slice's end offset (already scanned in a
                    // newer slice or appended after snapshot) without double-counting them.
                    if (record.offset() >= end) {
                        continue;
                    }
                    if (collection.scannedRecords >= maxScanRecords) {
                        commitLatestPeekRange(rangeMessages, collection);
                        return false;
                    }
                    collection.scannedRecords++;
                    budget--;
                    int remaining = collection.remainingByPartition.getOrDefault(partition, 0);
                    if (remaining <= 0 || !recordFilter.include(record)) {
                        continue;
                    }
                    Deque<Map<String, Object>> latestRecords = rangeMessages.computeIfAbsent(
                        partition,
                        ignored -> new ArrayDeque<>()
                    );
                    retainLatestPeekRecord(latestRecords, peekedMessageFromRecord(record), remaining);
                }
                scanBudgets.put(partition, budget);
            }
        }
        boolean complete = rangeComplete.isComplete(collection);
        commitLatestPeekRange(rangeMessages, collection);
        return complete;
    }

    private static void commitLatestPeekRange(
        Map<TopicPartition, Deque<Map<String, Object>>> rangeMessages,
        PeekCollectionState collection
    ) {
        for (Map.Entry<TopicPartition, Deque<Map<String, Object>>> entry : rangeMessages.entrySet()) {
            int retainedCount = entry.getValue().size();
            collection.messages.addAll(entry.getValue());
            collection.remainingByPartition.computeIfPresent(
                entry.getKey(),
                (ignored, remaining) -> remaining - retainedCount
            );
        }
    }

    static <T> void retainLatestPeekRecord(Deque<T> records, T record, int maxRecords) {
        records.addLast(record);
        if (records.size() > maxRecords) {
            records.removeFirst();
        }
    }

    private static boolean recordIsBeforeEndOffset(
        ConsumerRecord<String, byte[]> record,
        Map<TopicPartition, Long> endOffsets
    ) {
        Long endOffset = endOffsets.get(new TopicPartition(record.topic(), record.partition()));
        return endOffset != null && record.offset() < endOffset;
    }

    /** Guards the time window even when a partition's timestamps are not monotonic. */
    private static boolean recordIsWithinEndTimestamp(
        ConsumerRecord<String, byte[]> record,
        Long endTimestamp
    ) {
        return endTimestamp == null || record.timestamp() <= endTimestamp;
    }

    private static Map<TopicPartition, Long> currentPeekPositions(
        KafkaConsumer<String, byte[]> consumer,
        List<TopicPartition> partitions
    ) {
        return currentPeekPositions(consumer::position, partitions);
    }

    private static Map<TopicPartition, Long> currentPeekPositions(
        PeekBatchPositionReader positionReader,
        List<TopicPartition> partitions
    ) {
        Map<TopicPartition, Long> positions = new LinkedHashMap<>();
        for (TopicPartition partition : partitions) {
            positions.put(partition, positionReader.position(partition));
        }
        return positions;
    }

    static boolean allPeekPartitionsComplete(
        List<TopicPartition> partitions,
        Map<TopicPartition, Integer> remainingByPartition,
        Map<TopicPartition, Long> positions,
        Map<TopicPartition, Long> endOffsets
    ) {
        for (TopicPartition partition : partitions) {
            if (remainingByPartition.getOrDefault(partition, 0) <= 0) {
                continue;
            }
            long endOffset = endOffsets.getOrDefault(partition, 0L);
            long position = positions.getOrDefault(partition, 0L);
            if (position < endOffset) {
                return false;
            }
        }
        return true;
    }

    static boolean allPeekPartitionsCaughtUp(
        List<TopicPartition> partitions,
        Map<TopicPartition, Long> positions,
        Map<TopicPartition, Long> endOffsets
    ) {
        for (TopicPartition tp : partitions) {
            long endOffset = endOffsets.getOrDefault(tp, 0L);
            long position = positions.getOrDefault(tp, 0L);
            if (position < endOffset) {
                return false;
            }
        }
        return true;
    }

    @FunctionalInterface
    interface PeekRecordPoller {
        ConsumerRecords<String, byte[]> poll(Duration timeout);
    }

    @FunctionalInterface
    interface PeekCaughtUpChecker {
        boolean allPartitionsCaughtUp();
    }

    @FunctionalInterface
    private interface PeekCollectionCompletionChecker {
        boolean isComplete(PeekCollectionState collection);
    }

    @FunctionalInterface
    interface PeekRecordFilter {
        boolean include(ConsumerRecord<String, byte[]> record);
    }

    @FunctionalInterface
    interface PeekBatchPositionReader {
        long position(TopicPartition partition);
    }

    @FunctionalInterface
    interface PeekBatchSeeker {
        void seek(TopicPartition partition, long offset);
    }

    @FunctionalInterface
    interface PeekPartitionPauser {
        void pause(TopicPartition partition);
    }

    static final class PeekCollectionState {
        final List<Map<String, Object>> messages = new ArrayList<>();
        private final Map<TopicPartition, Integer> remainingByPartition = new HashMap<>();
        int scannedRecords;
        boolean incomplete;

        private PeekCollectionState(List<TopicPartition> partitions, int messagesPerPartition) {
            for (TopicPartition partition : partitions) {
                remainingByPartition.put(partition, messagesPerPartition);
            }
        }

        private boolean allPartitionQuotasSatisfied() {
            return remainingByPartition.values().stream().allMatch(remaining -> remaining <= 0);
        }
    }

    /** When partition is null, peek across every partition of the topic. */
    static List<TopicPartition> resolvePeekPartitions(
        KafkaConsumer<String, byte[]> consumer,
        String topic,
        Integer partition,
        Duration timeout
    ) {
        List<PartitionInfo> infos = consumer.partitionsFor(topic, timeout);
        if (infos == null || infos.isEmpty()) {
            return Collections.emptyList();
        }
        List<Integer> available = infos.stream().map(PartitionInfo::partition).collect(Collectors.toList());
        return resolvePeekPartitions(topic, partition, available);
    }

    static List<TopicPartition> resolvePeekPartitions(String topic, Integer partition, List<Integer> availablePartitions) {
        if (partition != null) {
            if (availablePartitions == null || !availablePartitions.contains(partition)) {
                String available = availablePartitions == null || availablePartitions.isEmpty()
                    ? "none"
                    : availablePartitions.stream().sorted().map(String::valueOf).collect(Collectors.joining(", "));
                throw new IllegalArgumentException(
                    "Kafka partition " + partition + " does not exist for topic '" + topic
                        + "'. Available partitions: " + available
                );
            }
            return Collections.singletonList(new TopicPartition(topic, partition));
        }
        if (availablePartitions == null || availablePartitions.isEmpty()) {
            return Collections.emptyList();
        }
        return availablePartitions.stream()
            .sorted()
            .map(id -> new TopicPartition(topic, id))
            .collect(Collectors.toList());
    }

    enum PeekStartPosition {
        EARLIEST,
        LATEST,
        OFFSET,
        TIMESTAMP,
    }

    /** Omitting startPosition preserves the old earliest default (or explicit legacy offset) behavior. */
    static PeekStartPosition peekStartPosition(JsonObject params) {
        String value = stringOrNull(params, "startPosition");
        if (value == null) {
            return PeekStartPosition.EARLIEST;
        }
        return switch (value.trim().toLowerCase(Locale.ROOT)) {
            case "earliest" -> PeekStartPosition.EARLIEST;
            case "latest" -> PeekStartPosition.LATEST;
            case "offset" -> PeekStartPosition.OFFSET;
            case "timestamp" -> PeekStartPosition.TIMESTAMP;
            default -> throw new IllegalArgumentException("Unsupported peek startPosition: " + value);
        };
    }

    /**
     * First offset whose batch timestamp is &gt;= {@code timestamp}, per partition. Kafka
     * answers null for a partition whose newest record is older than the requested time;
     * that partition is simply left out of the read rather than silently falling back to
     * its tail, so a time window never shows data from outside itself.
     */
    static Map<TopicPartition, Long> peekTimestampOffsets(
        Map<TopicPartition, OffsetAndTimestamp> located
    ) {
        Map<TopicPartition, Long> resolved = new LinkedHashMap<>();
        located.forEach((tp, offsetAndTimestamp) -> {
            if (offsetAndTimestamp != null) {
                resolved.put(tp, offsetAndTimestamp.offset());
            }
        });
        return resolved;
    }

    /**
     * Clamps each partition's log end offset to the first record after the requested end
     * time. Partitions without a timestamp match keep their log end offset, because every
     * retained record is already inside the window.
     */
    static Map<TopicPartition, Long> boundedPeekEndOffsets(
        Map<TopicPartition, Long> logEndOffsets,
        Map<TopicPartition, Long> timestampEndOffsets
    ) {
        Map<TopicPartition, Long> bounded = new LinkedHashMap<>(logEndOffsets);
        timestampEndOffsets.forEach((tp, timeEndOffset) ->
            bounded.computeIfPresent(tp, (ignored, logEndOffset) -> Math.min(logEndOffset, timeEndOffset))
        );
        return bounded;
    }

    static void validatePeekRequest(
        PeekStartPosition startPosition,
        boolean explicitStartPosition,
        Integer partition,
        Long offset,
        Long timestamp,
        Long endTimestamp,
        String sortOrder
    ) {
        if (startPosition != PeekStartPosition.TIMESTAMP && sortOrder != null) {
            throw new IllegalArgumentException("sortOrder is only supported when startPosition is timestamp");
        }
        if (startPosition == PeekStartPosition.TIMESTAMP
            && sortOrder != null
            && !"newest".equals(sortOrder)
            && !"oldest".equals(sortOrder)) {
            throw new IllegalArgumentException("Unsupported peek sortOrder: " + sortOrder);
        }
        if (startPosition != PeekStartPosition.TIMESTAMP && timestamp != null) {
            throw new IllegalArgumentException("timestamp is only supported when startPosition is timestamp");
        }
        if (startPosition != PeekStartPosition.TIMESTAMP && endTimestamp != null) {
            throw new IllegalArgumentException("endTimestamp is only supported when startPosition is timestamp");
        }
        if (startPosition == PeekStartPosition.TIMESTAMP) {
            if (timestamp == null) {
                throw new IllegalArgumentException("timestamp is required when startPosition is timestamp");
            }
            if (timestamp < 0) {
                throw new IllegalArgumentException("timestamp must be a non-negative epoch millisecond value");
            }
            if (endTimestamp != null) {
                if (endTimestamp < 0) {
                    throw new IllegalArgumentException(
                        "endTimestamp must be a non-negative epoch millisecond value"
                    );
                }
                if (endTimestamp < timestamp) {
                    throw new IllegalArgumentException("endTimestamp must not be earlier than timestamp");
                }
            }
        }
        if (partition != null && partition < 0) {
            throw new IllegalArgumentException("partition must be non-negative");
        }
        if (!explicitStartPosition) {
            // Older clients used offset directly without a startPosition field.
            if (offset != null && offset < 0) {
                throw new IllegalArgumentException("offset must be non-negative");
            }
            return;
        }
        if (startPosition != PeekStartPosition.OFFSET) {
            if (offset != null) {
                throw new IllegalArgumentException("offset is only supported when startPosition is offset");
            }
            return;
        }
        if (offset == null) {
            throw new IllegalArgumentException("offset is required when startPosition is offset");
        }
        if (offset < 0) {
            throw new IllegalArgumentException("offset must be non-negative when startPosition is offset");
        }
    }

    static Long requestedPeekOffset(
        PeekStartPosition startPosition,
        Long offset,
        boolean legacyOffsetRequest,
        long beginningOffset,
        long endOffset
    ) {
        return switch (startPosition) {
            case LATEST -> endOffset > beginningOffset ? beginningOffset : null;
            case OFFSET -> offset;
            // Resolved per partition through offsetsForTimes before this is reached.
            case TIMESTAMP -> null;
            case EARLIEST -> legacyOffsetRequest ? offset : beginningOffset;
        };
    }

    static int peekScanLimit(int count, int readablePartitionCount) {
        return peekScanLimit(count, readablePartitionCount, PeekStartPosition.EARLIEST, false);
    }

    static int peekScanLimit(int count, int readablePartitionCount, PeekStartPosition startPosition) {
        return peekScanLimit(count, readablePartitionCount, startPosition, false);
    }

    static int peekScanLimit(
        int count,
        int readablePartitionCount,
        PeekStartPosition startPosition,
        boolean hasKeyword
    ) {
        int scanLimit = hasKeyword ? MAX_KEYWORD_PEEK_SCAN_RECORDS : MAX_PEEK_SCAN_RECORDS;
        if (startPosition == PeekStartPosition.LATEST
            && readablePartitionCount > scanLimit) {
            throw new IllegalArgumentException(
                "Kafka topic has more than " + scanLimit
                    + " readable partitions; select a partition to browse latest messages"
            );
        }
        return scanLimit;
    }

    /**
     * Latest is a topic-level query. Below the scan budget, every partition contributes the
     * requested count so the global merge is exact. Above it, the fixed budget is shared across
     * partitions and the response is marked incomplete.
     */
    static int latestPeekMessagesPerPartition(int count, int readablePartitionCount) {
        return latestPeekMessagesPerPartition(count, readablePartitionCount, MAX_PEEK_SCAN_RECORDS);
    }

    static int latestPeekMessagesPerPartition(int count, int readablePartitionCount, int scanLimit) {
        int safePartitionCount = Math.max(1, readablePartitionCount);
        if (safePartitionCount > scanLimit) {
            throw new IllegalArgumentException(
                "Kafka topic has more than " + scanLimit
                    + " readable partitions; select a partition to browse latest messages"
            );
        }
        return Math.min(count, scanLimit / safePartitionCount);
    }

    static boolean latestPeekBudgetLimited(int count, int readablePartitionCount) {
        return latestPeekMessagesPerPartition(count, readablePartitionCount) < count;
    }

    static List<Map<String, Object>> sortAndLimitPeekedMessages(
        List<Map<String, Object>> messages,
        int count,
        PeekStartPosition startPosition
    ) {
        sortPeekedMessages(messages, startPosition);
        if (messages.size() <= count) {
            return messages;
        }
        return new ArrayList<>(messages.subList(0, count));
    }

    static void sortPeekedMessages(List<Map<String, Object>> messages) {
        sortPeekedMessages(messages, PeekStartPosition.EARLIEST);
    }

    static void sortPeekedMessages(List<Map<String, Object>> messages, PeekStartPosition startPosition) {
        if (startPosition == PeekStartPosition.OFFSET) {
            messages.sort(Comparator
                .comparingLong((Map<String, Object> message) ->
                    ((Number) message.getOrDefault("offset", 0L)).longValue()
                )
                .thenComparingInt(message -> ((Number) message.getOrDefault("partition", 0)).intValue())
            );
            return;
        }

        Comparator<Map<String, Object>> comparator = (left, right) -> {
            long leftTs = ((Number) left.getOrDefault("timestamp", 0L)).longValue();
            long rightTs = ((Number) right.getOrDefault("timestamp", 0L)).longValue();
            int byTs = Long.compare(leftTs, rightTs);
            if (byTs != 0) {
                return startPosition == PeekStartPosition.LATEST ? -byTs : byTs;
            }
            int leftPartition = ((Number) left.getOrDefault("partition", 0)).intValue();
            int rightPartition = ((Number) right.getOrDefault("partition", 0)).intValue();
            int byPartition = Integer.compare(leftPartition, rightPartition);
            if (byPartition != 0) {
                return byPartition;
            }
            long leftOffset = ((Number) left.getOrDefault("offset", 0L)).longValue();
            long rightOffset = ((Number) right.getOrDefault("offset", 0L)).longValue();
            return startPosition == PeekStartPosition.LATEST
                ? Long.compare(rightOffset, leftOffset)
                : Long.compare(leftOffset, rightOffset);
        };
        messages.sort(comparator);
    }

    private static Map<String, Object> peekedMessageFromRecord(ConsumerRecord<String, byte[]> record) {
        Map<String, Object> msg = new LinkedHashMap<>();
        msg.put("topic", record.topic());
        msg.put("partition", record.partition());
        msg.put("offset", record.offset());
        msg.put("timestamp", record.timestamp());
        msg.put("key", record.key());
        Map<String, String> headers = new LinkedHashMap<>();
        record.headers().forEach(h ->
            headers.put(h.key(), h.value() == null ? "" : new String(h.value(), StandardCharsets.UTF_8)));
        msg.put("headers", headers);
        if (record.value() != null) {
            msg.put("payloadBase64", Base64.getEncoder().encodeToString(record.value()));
            String text = tryDecodeUtf8(record.value());
            if (text != null) {
                msg.put("payloadText", text);
            }
        } else {
            msg.put("payloadBase64", "");
        }
        return msg;
    }

    private static Object sendMessage(JsonObject params) throws Exception {
        if (producer == null) {
            throw new IllegalStateException("Producer is not initialized. Call connect first.");
        }

        String topic = stringOrEmpty(params, "topic");
        String key = params.has("key") && !params.get("key").isJsonNull()
            ? params.get("key").getAsString() : null;

        // Decode payload from base64
        String payloadBase64 = stringOrEmpty(params, "payloadBase64");
        byte[] value = payloadBase64.isEmpty() ? new byte[0] : Base64.getDecoder().decode(payloadBase64);

        // Build the record
        Integer partition = params.has("partition") && !params.get("partition").isJsonNull()
            ? params.get("partition").getAsInt() : null;

        ProducerRecord<String, byte[]> record;
        if (partition != null) {
            record = new ProducerRecord<>(topic, partition, key, value);
        } else {
            record = new ProducerRecord<>(topic, key, value);
        }

        // Add headers
        JsonObject headers = params.has("headers") && params.get("headers").isJsonObject()
            ? params.getAsJsonObject("headers") : null;
        if (headers != null) {
            for (Map.Entry<String, JsonElement> entry : headers.entrySet()) {
                record.headers().add(new RecordHeader(
                    entry.getKey(),
                    entry.getValue().getAsString().getBytes(StandardCharsets.UTF_8)));
            }
        }

        RecordMetadata metadata = producer.send(record).get(30, TimeUnit.SECONDS);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ok", true);
        result.put("topic", metadata.topic());
        result.put("partition", metadata.partition());
        result.put("offset", metadata.offset());
        result.put("timestamp", metadata.timestamp());
        return result;
    }

    // -----------------------------------------------------------------------
    // ACLs
    // -----------------------------------------------------------------------

    private static Object listAcls(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);

        AclBindingFilter filter = buildAclFilter(params);
        Collection<AclBinding> bindings = admin.describeAcls(filter)
            .values().get(timeout, TimeUnit.MILLISECONDS);

        List<Map<String, Object>> acls = new ArrayList<>();
        for (AclBinding binding : bindings) {
            Map<String, Object> acl = new LinkedHashMap<>();
            acl.put("resourceType", binding.pattern().resourceType().name());
            acl.put("resourceName", binding.pattern().name());
            acl.put("patternType", binding.pattern().patternType().name());
            acl.put("principal", binding.entry().principal());
            acl.put("host", binding.entry().host());
            acl.put("operation", binding.entry().operation().name());
            acl.put("permissionType", binding.entry().permissionType().name());
            acls.add(acl);
        }
        return Collections.singletonMap("acls", acls);
    }

    private static Object createAcls(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        JsonArray aclsArray = params.has("acls") && params.get("acls").isJsonArray()
            ? params.getAsJsonArray("acls") : new JsonArray();

        List<AclBinding> bindings = new ArrayList<>();
        for (JsonElement el : aclsArray) {
            JsonObject acl = el.getAsJsonObject();
            ResourceType resourceType = ResourceType.valueOf(stringOrDefault(acl, "resourceType", "TOPIC"));
            String resourceName = stringOrEmpty(acl, "resourceName");
            PatternType patternType = PatternType.valueOf(stringOrDefault(acl, "patternType", "LITERAL"));
            String principal = stringOrEmpty(acl, "principal");
            String host = stringOrDefault(acl, "host", "*");
            AclOperation operation = AclOperation.valueOf(stringOrDefault(acl, "operation", "ALL"));
            AclPermissionType permissionType = AclPermissionType.valueOf(
                stringOrDefault(acl, "permissionType", "ALLOW"));

            ResourcePattern pattern = new ResourcePattern(resourceType, resourceName, patternType);
            AccessControlEntry entry = new AccessControlEntry(principal, host, operation, permissionType);
            bindings.add(new AclBinding(pattern, entry));
        }

        admin.createAcls(bindings).all().get(timeout, TimeUnit.MILLISECONDS);
        return Collections.singletonMap("ok", true);
    }

    private static Object deleteAcls(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        JsonArray filtersArray = params.has("filters") && params.get("filters").isJsonArray()
            ? params.getAsJsonArray("filters") : new JsonArray();

        List<AclBindingFilter> filters = new ArrayList<>();
        for (JsonElement el : filtersArray) {
            filters.add(buildAclFilter(el.getAsJsonObject()));
        }
        if (filters.isEmpty()) {
            filters.add(AclBindingFilter.ANY);
        }

        Collection<AclBinding> deletedBindings = admin.deleteAcls(filters).all().get(timeout, TimeUnit.MILLISECONDS);
        int deleted = deletedAclCount(deletedBindings);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ok", true);
        result.put("deleted", deleted);
        return result;
    }

    static int deletedAclCount(Collection<AclBinding> deletedBindings) {
        return deletedBindings == null ? 0 : deletedBindings.size();
    }

    private static AclBindingFilter buildAclFilter(JsonObject params) {
        ResourceType resourceType = params.has("resourceType")
            ? ResourceType.valueOf(params.get("resourceType").getAsString()) : ResourceType.ANY;
        String resourceName = params.has("resourceName") && !params.get("resourceName").isJsonNull()
            ? params.get("resourceName").getAsString() : null;
        PatternType patternType = params.has("patternType")
            ? PatternType.valueOf(params.get("patternType").getAsString()) : PatternType.ANY;

        ResourcePatternFilter patternFilter = new ResourcePatternFilter(
            resourceType, resourceName, patternType);

        String principal = params.has("principal") && !params.get("principal").isJsonNull()
            ? params.get("principal").getAsString() : null;
        String host = params.has("host") && !params.get("host").isJsonNull()
            ? params.get("host").getAsString() : null;
        AclOperation operation = params.has("operation")
            ? AclOperation.valueOf(params.get("operation").getAsString()) : AclOperation.ANY;
        AclPermissionType permissionType = params.has("permissionType")
            ? AclPermissionType.valueOf(params.get("permissionType").getAsString()) : AclPermissionType.ANY;

        AccessControlEntryFilter entryFilter = new AccessControlEntryFilter(
            principal, host, operation, permissionType);
        return new AclBindingFilter(patternFilter, entryFilter);
    }

    // -----------------------------------------------------------------------
    // Cluster / monitoring
    // -----------------------------------------------------------------------

    private static Object describeCluster(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);

        DescribeClusterResult cluster = admin.describeCluster();
        DescribeMetadataQuorumResult metadataQuorum = admin.describeMetadataQuorum();
        String clusterId = cluster.clusterId().get(timeout, TimeUnit.MILLISECONDS);
        Collection<Node> nodes = cluster.nodes().get(timeout, TimeUnit.MILLISECONDS);
        Map<String, Object> controller = resolveClusterController(metadataQuorum, cluster, nodes, timeout);

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("clusterId", clusterId);
        result.put("controller", controller);
        List<Map<String, Object>> brokerList = new ArrayList<>();
        for (Node node : nodes) {
            brokerList.add(nodeToMap(node));
        }
        result.put("brokers", brokerList);
        result.put("nodeCount", nodes.size());
        return result;
    }

    private static Map<String, Object> resolveClusterController(
        DescribeMetadataQuorumResult metadataQuorum,
        DescribeClusterResult cluster,
        Collection<Node> brokers,
        int timeout
    ) throws Exception {
        try {
            QuorumInfo quorum = metadataQuorum.quorumInfo().get(timeout, TimeUnit.MILLISECONDS);
            Map<Integer, List<RaftVoterEndpoint>> endpointsByNode = new HashMap<>();
            for (Map.Entry<Integer, QuorumInfo.Node> entry : quorum.nodes().entrySet()) {
                endpointsByNode.put(entry.getKey(), entry.getValue().endpoints());
            }
            return metadataQuorumControllerToMap(quorum.leaderId(), brokers, endpointsByNode);
        } catch (Exception e) {
            if (isUnsupportedVersionError(e)) {
                Node controller = cluster.controller().get(timeout, TimeUnit.MILLISECONDS);
                return controller != null ? nodeToMap(controller) : null;
            }
            logger().warn("Unable to resolve Kafka metadata quorum leader; omitting the controller", e);
            return null;
        }
    }

    static Map<String, Object> metadataQuorumControllerToMap(
        int leaderId,
        Collection<Node> brokers,
        Map<Integer, List<RaftVoterEndpoint>> endpointsByNode
    ) {
        if (leaderId < 0) {
            return null;
        }
        for (Node broker : brokers) {
            if (broker.id() == leaderId) {
                return nodeToMap(broker);
            }
        }
        List<RaftVoterEndpoint> endpoints = endpointsByNode.getOrDefault(leaderId, Collections.emptyList());
        if (!endpoints.isEmpty()) {
            RaftVoterEndpoint endpoint = endpoints.get(0);
            return nodeToMap(new Node(leaderId, endpoint.host(), endpoint.port()));
        }
        Map<String, Object> controller = new LinkedHashMap<>();
        controller.put("id", leaderId);
        return controller;
    }

    private static Object getConsumerLag(JsonObject params) throws Exception {
        AdminClient admin = requireAdmin();
        int timeout = requestTimeout(params);
        String groupId = stringOrEmpty(params, "groupId");
        String topic = stringOrEmpty(params, "topic");

        // Get committed offsets for the consumer group
        Map<TopicPartition, OffsetAndMetadata> committed = admin.listConsumerGroupOffsets(groupId)
            .partitionsToOffsetAndMetadata().get(timeout, TimeUnit.MILLISECONDS);

        // Filter to the requested topic
        Map<TopicPartition, OffsetAndMetadata> topicCommitted = committed.entrySet().stream()
            .filter(e -> e.getKey().topic().equals(topic))
            .collect(Collectors.toMap(Map.Entry::getKey, Map.Entry::getValue));

        if (topicCommitted.isEmpty()) {
            return Collections.singletonMap("partitions", Collections.emptyList());
        }

        // Get end offsets
        Map<TopicPartition, OffsetSpec> specMap = new HashMap<>();
        for (TopicPartition tp : topicCommitted.keySet()) {
            specMap.put(tp, OffsetSpec.latest());
        }
        Map<TopicPartition, ListOffsetsResult.ListOffsetsResultInfo> endOffsets =
            admin.listOffsets(specMap).all().get(timeout, TimeUnit.MILLISECONDS);

        List<Map<String, Object>> partitions = new ArrayList<>();
        long totalLag = 0;
        for (Map.Entry<TopicPartition, OffsetAndMetadata> entry : topicCommitted.entrySet()) {
            TopicPartition tp = entry.getKey();
            long currentOffset = entry.getValue().offset();
            ListOffsetsResult.ListOffsetsResultInfo endInfo = endOffsets.get(tp);
            long endOffset = endInfo != null ? endInfo.offset() : -1;
            long lag = endOffset >= 0 ? Math.max(0, endOffset - currentOffset) : -1;
            totalLag += Math.max(0, lag);

            Map<String, Object> p = new LinkedHashMap<>();
            p.put("partition", tp.partition());
            p.put("currentOffset", currentOffset);
            p.put("endOffset", endOffset);
            p.put("lag", lag);
            partitions.add(p);
        }
        partitions.sort(Comparator.comparingInt(a -> (int) a.get("partition")));

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("partitions", partitions);
        result.put("totalLag", totalLag);
        return result;
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    private static String normalizeErrorMessage(Exception e) {
        String message = e.getMessage() == null || e.getMessage().isBlank()
            ? e.getClass().getName()
            : e.getMessage();
        Throwable root = rootCause(e);
        if (root != e && root.getMessage() != null && !root.getMessage().isBlank()
            && !message.contains(root.getMessage())) {
            message = message + ": " + root.getMessage();
        }
        if (isSslHandshakeError(e)) {
            message = message
                + ". Hint: SSL handshake failed. Check the Kafka security protocol. "
                + "Use PLAINTEXT for a PLAINTEXT broker listener, SSL for SSL, "
                + "SASL_PLAINTEXT for SASL without TLS, or SASL_SSL for SASL with TLS. "
                + "For older Kafka/JDK TLS setups, also check truststore settings, certificates, "
                + "hostname verification, and enabled TLS protocol versions.";
        }
        return message;
    }

    private static boolean isSslHandshakeError(Throwable error) {
        for (Throwable current : causeChain(error)) {
            String className = current.getClass().getName();
            String message = current.getMessage() == null ? "" : current.getMessage().toLowerCase(Locale.ROOT);
            if (className.contains("SslAuthenticationException")
                || className.contains("SSLHandshakeException")
                || message.contains("ssl handshake failed")) {
                return true;
            }
        }
        return false;
    }

    private static boolean isUnsupportedVersionError(Throwable error) {
        for (Throwable current : causeChain(error)) {
            String className = current.getClass().getName();
            String message = current.getMessage() == null ? "" : current.getMessage().toLowerCase(Locale.ROOT);
            if (className.contains("UnsupportedVersionException")
                || message.contains("unsupported version")) {
                return true;
            }
        }
        return false;
    }

    /**
     * A topic listing is still useful when the broker cannot describe every topic before the
     * request deadline. Keep timeout detection narrow so authorization, transport, and unknown
     * topic failures remain visible to the caller instead of being mistaken for a partial result.
     */
    private static boolean isTimeoutError(Throwable error) {
        for (Throwable current : causeChain(error)) {
            if (current instanceof java.util.concurrent.TimeoutException
                || current instanceof org.apache.kafka.common.errors.TimeoutException) {
                return true;
            }
        }
        return false;
    }

    static boolean hasUnsupportedVersionException(Throwable error) {
        return causeChain(error).stream().anyMatch(UnsupportedVersionException.class::isInstance);
    }

    private static Throwable rootCause(Throwable error) {
        Throwable current = null;
        for (Throwable cause : causeChain(error)) {
            current = cause;
        }
        return current == null ? error : current;
    }

    private static List<Throwable> causeChain(Throwable error) {
        List<Throwable> chain = new ArrayList<>();
        Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        Throwable current = error;
        for (int depth = 0; current != null && depth < 32 && seen.add(current); depth++) {
            chain.add(current);
            Throwable next = current.getCause();
            if (next == current) {
                break;
            }
            current = next;
        }
        return chain;
    }

    private static AdminClient requireAdmin() {
        if (adminClient == null) {
            throw new IllegalStateException("Not connected. Call connect first.");
        }
        return adminClient;
    }

    private static JsonObject connectionObject(JsonObject params) {
        JsonElement connection = params.get("connection");
        return connection != null && connection.isJsonObject()
            ? connection.getAsJsonObject() : params;
    }

    private static int requestTimeout(JsonObject params) {
        return intOrDefault(params, "timeout_ms", DEFAULT_REQUEST_TIMEOUT_MS);
    }

    private static Map<String, Object> nodeToMap(Node node) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", node.id());
        m.put("host", node.host());
        m.put("port", node.port());
        m.put("rack", node.rack());
        return m;
    }

    private static String tryDecodeUtf8(byte[] bytes) {
        String text = new String(bytes, StandardCharsets.UTF_8);
        // Replacement characters change the bytes on round-trip, identifying invalid UTF-8 without exceptions.
        byte[] reEncoded = text.getBytes(StandardCharsets.UTF_8);
        return Arrays.equals(bytes, reEncoded) ? text : null;
    }

    static Long normalizePeekOffset(long requestedOffset, long beginningOffset, long endOffset) {
        if (endOffset <= beginningOffset) {
            return null;
        }
        if (requestedOffset < beginningOffset) {
            return beginningOffset;
        }
        if (requestedOffset >= endOffset) {
            return null;
        }
        return requestedOffset;
    }

    /** Splits the requested page quota across partitions. */
    static int peekMessagesPerPartition(int count, int partitionCount) {
        int safePartitionCount = Math.max(1, partitionCount);
        return (int) (((long) count + safePartitionCount - 1) / safePartitionCount);
    }

    static long recentPeekStartOffset(long beginningOffset, long endOffset, int messagesPerPartition) {
        return Math.max(beginningOffset, endOffset - messagesPerPartition);
    }

    static long previousLatestPeekStartOffset(
        long beginningOffset,
        long currentStartOffset,
        long currentWindowWidth
    ) {
        long safeWindowWidth = Math.max(1L, currentWindowWidth);
        long expandedWindowWidth = safeWindowWidth > Long.MAX_VALUE / 2
            ? Long.MAX_VALUE
            : safeWindowWidth * 2;
        long distanceToBeginning = currentStartOffset - beginningOffset;
        return currentStartOffset - Math.min(distanceToBeginning, expandedWindowWidth);
    }

    private static String stringOrNull(JsonObject object, String key) {
        JsonElement element = object.get(key);
        return element == null || element.isJsonNull() ? null : element.getAsString();
    }

    private static String stringOrEmpty(JsonObject object, String key) {
        return stringOrDefault(object, key, "");
    }

    private static String stringOrDefault(JsonObject object, String key, String fallback) {
        String value = stringOrNull(object, key);
        return value == null ? fallback : value;
    }

    private static Integer integerOrNull(JsonObject object, String key) {
        JsonElement element = object.get(key);
        return element == null || element.isJsonNull() ? null : element.getAsInt();
    }

    private static Long longOrNull(JsonObject object, String key) {
        JsonElement element = object.get(key);
        return element == null || element.isJsonNull() ? null : element.getAsLong();
    }

    private static int intOrDefault(JsonObject object, String key, int fallback) {
        Integer value = integerOrNull(object, key);
        return value == null ? fallback : value;
    }

    private static long longOrDefault(JsonObject object, String key, long fallback) {
        Long value = longOrNull(object, key);
        return value == null ? fallback : value;
    }

    private static boolean boolOrDefault(JsonObject object, String key, boolean fallback) {
        JsonElement element = object.get(key);
        return element == null || element.isJsonNull() ? fallback : element.getAsBoolean();
    }

    // -----------------------------------------------------------------------
    // Inner types
    // -----------------------------------------------------------------------

    private static final class HandshakeResult {
        private final int protocolVersion;
        private final int agentProtocolVersion;
        private final List<String> capabilities;

        private HandshakeResult(int protocolVersion, int agentProtocolVersion, List<String> capabilities) {
            this.protocolVersion = protocolVersion;
            this.agentProtocolVersion = agentProtocolVersion;
            this.capabilities = capabilities;
        }
    }
}

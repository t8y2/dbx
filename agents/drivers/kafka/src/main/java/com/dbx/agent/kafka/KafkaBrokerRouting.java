package com.dbx.agent.kafka;

import org.apache.kafka.common.Node;
import org.apache.kafka.common.utils.Utils;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Supplier;

/** Per-connection socket address override and connection-probe diagnostics. */
public final class KafkaBrokerRouting {
    private static final int MAX_REPORTED_ENDPOINTS = 8;
    private static final ThreadLocal<KafkaBrokerRouting> CREATING_CLIENT = new ThreadLocal<>();
    private static final String MULTIPLE_BROKERS =
        "Using the bootstrap address for broker connections requires a single-broker Kafka cluster";

    private final String bootstrapHost;
    private final int bootstrapPort;
    private final Set<String> attemptedBootstrap = new LinkedHashSet<>();
    private final Set<String> attemptedBrokers = new LinkedHashSet<>();
    private volatile boolean multipleBrokers;
    private boolean recording;

    KafkaBrokerRouting(String override, boolean recording) {
        this.recording = recording;
        if (override == null) {
            bootstrapHost = null;
            bootstrapPort = -1;
        } else {
            String address = override.trim();
            if (address.contains(",")) {
                throw new IllegalArgumentException("Using the bootstrap address for broker connections requires exactly one bootstrap server");
            }
            String host = Utils.getHost(address);
            Integer port = Utils.getPort(address);
            if (host == null || port == null || port < 1 || port > 65535) {
                throw new IllegalArgumentException("Invalid Kafka bootstrap address for broker connections");
            }
            bootstrapHost = host;
            bootstrapPort = port;
        }
    }

    /** The NetworkClient captures this during construction, before its worker starts. */
    public static KafkaBrokerRouting current() {
        return CREATING_CLIENT.get();
    }

    <T> T createClient(Supplier<T> factory) {
        CREATING_CLIENT.set(this);
        try {
            return factory.get();
        } finally {
            CREATING_CLIENT.remove();
        }
    }

    public Node route(Node node, Supplier<List<Node>> clusterNodes) {
        boolean bootstrap = node.id() < 0;
        Node target = node;
        if (!bootstrap && bootstrapHost != null) {
            if (clusterNodes.get().size() > 1) {
                multipleBrokers = true;
            }
            if (!multipleBrokers) {
                target = new Node(node.id(), bootstrapHost, bootstrapPort, node.rack());
            }
        }
        recordAttempt(bootstrap, node, target);
        return target;
    }

    void validateBrokerCount(int brokerCount) {
        if (bootstrapHost != null && (multipleBrokers || brokerCount > 1)) {
            throw new IllegalArgumentException(MULTIPLE_BROKERS);
        }
    }

    synchronized String timeoutMessage(int timeoutMs) {
        validateBrokerCount(0);
        String message = "Kafka connection timed out after " + timeoutMs + " ms";
        if (!attemptedBrokers.isEmpty()) {
            return message + ". Attempted broker endpoints: " + String.join(", ", attemptedBrokers);
        }
        if (!attemptedBootstrap.isEmpty()) {
            return message + ". Attempted bootstrap endpoints: " + String.join(", ", attemptedBootstrap);
        }
        return message;
    }

    synchronized void stopRecording() {
        recording = false;
        attemptedBrokers.clear();
        attemptedBootstrap.clear();
    }

    private synchronized void recordAttempt(boolean bootstrap, Node node, Node target) {
        if (!recording) return;
        Set<String> endpoints = bootstrap ? attemptedBootstrap : attemptedBrokers;
        if (endpoints.size() >= MAX_REPORTED_ENDPOINTS) return;
        String endpoint = Utils.formatAddress(target.host(), target.port());
        if (!bootstrap) {
            endpoint = "broker " + node.id() + " at " + endpoint;
            if (!node.host().equals(target.host()) || node.port() != target.port()) {
                endpoint += " (advertised " + Utils.formatAddress(node.host(), node.port()) + ")";
            }
        }
        endpoints.add(endpoint);
    }
}

package com.dbx.agent.kafka;

import org.apache.kafka.common.Node;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class KafkaBrokerRoutingTest {
    private static final Node BROKER = new Node(1, "broker.internal", 9092, "rack-a");

    @Test
    void reportsTheAdvertisedAddressWhenOverrideIsOff() {
        KafkaBrokerRouting routing = new KafkaBrokerRouting(null, true);
        Node seed = new Node(-1, "mapped", 19092);
        assertSame(seed, routing.route(seed, List::of));
        assertTrue(routing.timeoutMessage(1000).contains("Attempted bootstrap endpoints: mapped:19092"));
        assertSame(BROKER, routing.route(BROKER, () -> List.of(BROKER)));
        assertTrue(routing.timeoutMessage(1000).contains("Attempted broker endpoints: broker 1 at broker.internal:9092"));
    }

    @Test
    void routesBothHostAndPortAndPreservesTheBrokerIdentity() {
        KafkaBrokerRouting routing = new KafkaBrokerRouting("[::1]:19092", true);
        Node target = routing.route(BROKER, () -> List.of(BROKER));
        assertEquals(BROKER.id(), target.id());
        assertEquals(BROKER.rack(), target.rack());
        assertEquals("::1", target.host());
        assertEquals(19092, target.port());
        assertTrue(routing.timeoutMessage(1000).contains("broker 1 at [::1]:19092 (advertised broker.internal:9092)"));
    }

    @Test
    void neverMapsMultipleBrokersToTheSameAddress() {
        assertThrows(IllegalArgumentException.class, () -> new KafkaBrokerRouting("mapped:19092,mapped:19093", true));
        KafkaBrokerRouting routing = new KafkaBrokerRouting("mapped:19092", true);
        Node second = new Node(2, "broker-2.internal", 9092);
        assertSame(BROKER, routing.route(BROKER, () -> List.of(BROKER, second)));
        assertThrows(IllegalArgumentException.class, () -> routing.timeoutMessage(1000));
    }
}

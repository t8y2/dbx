package com.dbx.agent.kafka;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class SchemaRegistryDecoderTest {
    // The record and its encoding are the example from the Avro specification.
    private static final String SPEC_SCHEMA =
        "{\"type\":\"record\",\"name\":\"test\",\"fields\":[{\"name\":\"a\",\"type\":\"long\"},{\"name\":\"b\",\"type\":\"string\"}]}";
    private static final String SPEC_DATUM = "3606666f6f";
    private static final String SPEC_JSON = "{\"a\":27,\"b\":\"foo\"}";
    private static final String STRING_SCHEMA = "{\"type\":\"string\"}";

    private final Map<String, String> responses = new ConcurrentHashMap<>();
    private final List<String> requests = new CopyOnWriteArrayList<>();
    private volatile int missingStatus = 404;
    private HttpServer server;

    @BeforeEach
    void startRegistry() throws Exception {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getRawPath();
            requests.add(path);
            String body = responses.get(path);
            byte[] bytes = (body == null ? "{}" : body).getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(body == null ? missingStatus : 200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void stopRegistry() {
        server.stop(0);
    }

    @Test
    void decodesApicurioPayloadIds() throws Exception {
        apicurio("/apis/registry/v3/ids/contentIds/7", SPEC_SCHEMA);
        apicurio("/apis/registry/v2/ids/globalIds/7", SPEC_SCHEMA);

        assertEquals(SPEC_JSON, decode("/apis/registry/v3", "0000000007" + SPEC_DATUM));
        assertEquals(SPEC_JSON, decode("/apis/registry/v3/", "000000000000000007" + SPEC_DATUM));
        assertEquals(SPEC_JSON, decode("/apis/registry/v2", "000000000000000007" + SPEC_DATUM));
    }

    @Test
    void triesTheOtherApicurioIdKindWhenTheDefaultDoesNotFit() throws Exception {
        apicurio("/apis/registry/v3/ids/contentIds/7", STRING_SCHEMA);
        apicurio("/apis/registry/v3/ids/globalIds/7", SPEC_SCHEMA);

        assertEquals(SPEC_JSON, decode("/apis/registry/v3", "0000000007" + SPEC_DATUM));
    }

    @Test
    void decodesApicurioHeaderIds() throws Exception {
        apicurio("/apis/registry/v3/ids/globalIds/9", SPEC_SCHEMA);
        apicurio("/apis/registry/v3/ids/contentIds/4", SPEC_SCHEMA);
        SchemaRegistryDecoder decoder = decoder("/apis/registry/v3");

        for (Map.Entry<String, Long> id : Map.of("apicurio.value.globalId", 9L, "apicurio.value.contentId", 4L).entrySet()) {
            Map<String, byte[]> headers = Map.of(id.getKey(), ByteBuffer.allocate(8).putLong(id.getValue()).array());
            assertEquals(SPEC_JSON, decoder.decode(hex(SPEC_DATUM), headers::get));
        }
    }

    @Test
    void triesTheContentIdHeaderWhenTheGlobalIdDoesNotFit() throws Exception {
        apicurio("/apis/registry/v3/ids/contentIds/4", SPEC_SCHEMA);
        apicurio("/apis/registry/v3/ids/contentIds/7", SPEC_SCHEMA);
        byte[] missing = ByteBuffer.allocate(8).putLong(9).array();
        Map<String, byte[]> both = Map.of(
            "apicurio.value.globalId", missing, "apicurio.value.contentId", ByteBuffer.allocate(8).putLong(4).array());
        SchemaRegistryDecoder decoder = decoder("/apis/registry/v3");

        assertEquals(SPEC_JSON, decoder.decode(hex(SPEC_DATUM), both::get));
        // With an ID header the value has no prefix, so its first bytes must not be read as an ID.
        assertNull(decoder.decode(hex("0000000007" + SPEC_DATUM), Map.of("apicurio.value.globalId", missing)::get));
    }

    @Test
    void resolvesApicurioReferences() throws Exception {
        String base = "/apis/registry/v3/ids/contentIds/7";
        responses.put(base, "{\"type\":\"record\",\"name\":\"Order\",\"namespace\":\"shop\",\"fields\":[{\"name\":\"item\",\"type\":\"shop.Item\"}]}");
        responses.put(base + "/references", "[{\"groupId\":null,\"artifactId\":\"shop item\",\"version\":\"1\",\"name\":\"shop.Item\"}]");
        apicurio("/apis/registry/v3/groups/default/artifacts/shop%20item/versions/1",
            "/content", SPEC_SCHEMA.replace("\"test\"", "\"Item\",\"namespace\":\"shop\""));

        assertEquals("{\"item\":" + SPEC_JSON + "}", decode("/apis/registry/v3", "0000000007" + SPEC_DATUM));
    }

    @Test
    void decodesConfluentCompatibleSchemasWithReferences() throws Exception {
        responses.put("/apis/ccompat/v7/schemas/ids/3", confluent(SPEC_SCHEMA));
        responses.put("/apis/ccompat/v7/schemas/ids/4", confluent("\"Item\"",
            JsonParser.parseString("{\"name\":\"Item\",\"subject\":\"item\",\"version\":2}").getAsJsonObject()));
        responses.put("/apis/ccompat/v7/subjects/item/versions/2", confluent(SPEC_SCHEMA.replace("\"test\"", "\"Item\"")));
        responses.put("/apis/ccompat/v7/schemas/ids/5", "{\"schemaType\":\"PROTOBUF\",\"schema\":\"syntax = \\\"proto3\\\";\"}");

        assertEquals(SPEC_JSON, decode("/apis/ccompat/v7", "0000000003" + SPEC_DATUM));
        assertEquals(SPEC_JSON, decode("/apis/ccompat/v7", "0000000004" + SPEC_DATUM));
        assertNull(decode("/apis/ccompat/v7", "0000000005" + SPEC_DATUM));
    }

    @Test
    void leavesOtherPayloadsAloneWithoutCallingTheRegistry() throws Exception {
        SchemaRegistryDecoder decoder = decoder("/apis/registry/v3");

        for (String payload : List.of("", "00", "0000000000", "00ffffffff00", HexFormat.of().formatHex("{\"a\":1}".getBytes(StandardCharsets.UTF_8)))) {
            assertNull(decoder.decode(hex(payload), name -> null), payload);
        }
        assertNull(decoder.decode(null, name -> null));
        assertEquals(List.of(), requests);
    }

    @Test
    void cachesSchemasAndFailures() throws Exception {
        responses.put("/schemas/ids/3", confluent(SPEC_SCHEMA));
        SchemaRegistryDecoder decoder = decoder("");

        for (int i = 0; i < 3; i++) {
            assertEquals(SPEC_JSON, decoder.decode(hex("0000000003" + SPEC_DATUM), name -> null));
            assertNull(decoder.decode(hex("0000000008" + SPEC_DATUM), name -> null));
        }
        assertEquals(List.of("/schemas/ids/3", "/schemas/ids/8"), requests);

        missingStatus = 503;
        assertNull(decoder.decode(hex("0000000009" + SPEC_DATUM), name -> null));
        assertNull(decoder.decode(hex("000000000a" + SPEC_DATUM), name -> null));
        assertEquals(3, requests.size());
        // Schemas that are already cached stay usable while the registry is down.
        assertEquals(SPEC_JSON, decoder.decode(hex("0000000003" + SPEC_DATUM), name -> null));
    }

    @Test
    void connectionTestReportsAnUnusableRegistry() throws Exception {
        responses.put("/apis/registry/v3/system/info", "{\"name\":\"Apicurio Registry\"}");
        responses.put("/schemas/types", "[\"AVRO\"]");
        decoder("/apis/registry/v3").testConnection();
        decoder("").testConnection();

        missingStatus = 401;
        String message = assertThrows(IllegalStateException.class, () -> decoder("/other").testConnection()).getMessage();
        assertTrue(message.contains("/other") && message.contains("HTTP 401"), message);
        assertNull(SchemaRegistryDecoder.create(" ", null, false));
        assertThrows(IllegalArgumentException.class, () -> SchemaRegistryDecoder.create("registry:8080", null, false));
    }

    @Test
    void decodesAvroTypes() {
        assertAvro("[3,27]", "{\"type\":\"array\",\"items\":\"long\"}", "04063600");
        assertAvro("[3,27]", "{\"type\":\"array\",\"items\":\"long\"}", "0304063600"); // block with byte size
        assertAvro("null", "[\"null\",\"string\"]", "00");
        assertAvro("\"a\"", "[\"null\",\"string\"]", "020261");
        assertAvro("\"D\"", "{\"type\":\"enum\",\"name\":\"Foo\",\"symbols\":[\"A\",\"B\",\"C\",\"D\"]}", "06");
        assertAvro("{\"k\":true}", "{\"type\":\"map\",\"values\":\"boolean\"}", "02026b0100");
        assertAvro("-64", "\"int\"", "7f");
        assertAvro("-9223372036854775808", "\"long\"", "ffffffffffffffffff01");
        assertAvro("1.5", "\"double\"", "000000000000f83f");
        assertAvro("\"NaN\"", "\"float\"", "0000c07f");
        assertAvro("\"-1.23\"", "{\"type\":\"bytes\",\"logicalType\":\"decimal\",\"precision\":4,\"scale\":2}", "0285");
        assertAvro("\"2.56\"", "{\"type\":\"fixed\",\"name\":\"F\",\"size\":2,\"logicalType\":\"decimal\",\"precision\":4,\"scale\":2}", "0100");
        assertAvro("1700000000000", "{\"type\":\"long\",\"logicalType\":\"timestamp-millis\"}", "80a0abfef962");
        assertAvro("{\"v\":1,\"next\":{\"v\":2,\"next\":null}}",
            "{\"type\":\"record\",\"name\":\"Node\",\"namespace\":\"n\",\"fields\":[{\"name\":\"v\",\"type\":\"int\"},"
                + "{\"name\":\"next\",\"type\":[\"null\",\"Node\"]}]}",
            "02020400");
    }

    @Test
    void rejectsMalformedAvroWithoutAllocatingItsClaimedSize() {
        for (String[] input : List.of(
            new String[] {"\"string\"", "feffffff0f"}, // 4 GiB string
            new String[] {"\"string\"", "02ff"}, // invalid UTF-8
            new String[] {"\"long\"", "ffffffffffffffffffffff"},
            new String[] {"\"boolean\"", "02"},
            new String[] {"\"int\"", "0202"}, // trailing byte
            new String[] {"[\"null\",\"int\"]", "04"},
            new String[] {"{\"type\":\"array\",\"items\":\"null\"}", "feffffffffffffffff01"},
            new String[] {"{\"type\":\"record\",\"name\":\"R\",\"fields\":[{\"name\":\"r\",\"type\":\"R\"}]}", ""}
        )) {
            assertThrows(IllegalArgumentException.class, () -> avro(input[0], input[1]), input[0] + " " + input[1]);
        }
    }

    @Test
    void registryPropertiesAreNotPassedToKafkaClients() {
        JsonObject connection = JsonParser.parseString(
            "{\"properties\":{\"schema.registry.url\":\"http://registry\",\"client.id\":\"dbx\"}}").getAsJsonObject();
        Properties properties = new Properties();
        KafkaAgent.applyConnectionProperties(connection, properties);

        assertEquals("dbx", properties.get("client.id"));
        assertNull(properties.get("schema.registry.url"));
    }

    private void apicurio(String path, String schema) {
        apicurio(path, "", schema);
    }

    private void apicurio(String path, String contentSuffix, String schema) {
        responses.put(path + contentSuffix, schema);
        responses.put(path + "/references", "[]");
    }

    private static String confluent(String schema, JsonObject... references) {
        JsonObject body = new JsonObject();
        body.addProperty("schema", schema);
        JsonArray array = new JsonArray();
        for (JsonObject reference : references) array.add(reference);
        if (!array.isEmpty()) body.add("references", array);
        return body.toString();
    }

    private SchemaRegistryDecoder decoder(String path) throws Exception {
        return SchemaRegistryDecoder.create("http://127.0.0.1:" + server.getAddress().getPort() + path, null, false);
    }

    private String decode(String path, String payload) throws Exception {
        return decoder(path).decode(hex(payload), name -> null);
    }

    private static void assertAvro(String json, String schema, String datum) {
        assertEquals(json, avro(schema, datum));
    }

    private static String avro(String schema, String datum) {
        return AvroJsonDecoder.decode(
            AvroJsonDecoder.Schema.parse(JsonParser.parseString(schema), new HashMap<>()), ByteBuffer.wrap(hex(datum))).toString();
    }

    private static byte[] hex(String value) {
        return HexFormat.of().parseHex(value);
    }
}

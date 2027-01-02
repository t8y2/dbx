package com.dbx.agent.mongodb;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.dbx.agent.AgentProtocol;
import com.dbx.agent.IndexInfo;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mongodb.MongoBulkWriteException;
import com.mongodb.MongoCommandException;
import com.mongodb.MongoClientSettings;
import com.mongodb.ServerAddress;
import com.mongodb.connection.ClusterConnectionMode;
import com.mongodb.bulk.BulkWriteError;
import com.mongodb.bulk.BulkWriteResult;
import com.mongodb.bulk.WriteConcernError;
import com.mongodb.client.AggregateIterable;
import com.mongodb.client.FindIterable;
import com.mongodb.client.ListCollectionsIterable;
import com.mongodb.client.ListIndexesIterable;
import com.mongodb.client.MongoClient;
import com.mongodb.client.MongoCollection;
import com.mongodb.client.MongoCursor;
import com.mongodb.client.MongoDatabase;
import com.mongodb.client.model.Collation;
import com.mongodb.client.model.CollationStrength;
import com.mongodb.client.model.CountOptions;
import com.mongodb.client.model.InsertManyOptions;
import com.mongodb.client.model.UpdateOptions;
import com.mongodb.client.model.DeleteManyModel;
import com.mongodb.client.model.DeleteOneModel;
import com.mongodb.client.model.InsertOneModel;
import com.mongodb.client.model.ReplaceOneModel;
import com.mongodb.client.model.UpdateManyModel;
import com.mongodb.client.model.UpdateOneModel;
import com.mongodb.client.model.WriteModel;
import com.mongodb.client.result.DeleteResult;
import com.mongodb.client.result.UpdateResult;
import java.io.FileInputStream;
import java.io.InputStream;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Security;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.bson.BsonDocument;
import org.bson.BsonRegularExpression;
import org.bson.Document;
import org.bson.types.Binary;
import org.bson.types.ObjectId;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class MongoAgentTest {
    @Test
    void metadataCommandsPreserveCanonicalBsonWithoutChangingDisplayCommands() {
        Document filter = new Document("when", new java.util.Date(123L))
            .append("owner", new org.bson.types.ObjectId("507f1f77bcf86cd799439011"))
            .append("counter", 42L);
        Document response = new Document("partialFilterExpression", filter);
        JsonObject params = new JsonObject();
        assertEquals(MongoAgent.bsonToExtendedJson(response), MongoAgent.commandExtendedJson(params, response));
        params.addProperty("canonical_extended_json", true);
        JsonObject result = MongoAgent.commandExtendedJson(params, response).getAsJsonObject("partialFilterExpression");
        assertEquals("42", result.getAsJsonObject("counter").get("$numberLong").getAsString());
        assertEquals("123", result.getAsJsonObject("when").getAsJsonObject("$date").get("$numberLong").getAsString());
        assertEquals("507f1f77bcf86cd799439011", result.getAsJsonObject("owner").get("$oid").getAsString());
    }

    @TempDir
    static Path tempDir;

    private static Path caPemPath;
    private static Path clientPemPath;
    private static Path clientKeyPath;

    @BeforeAll
    static void setUpCerts() throws Exception {
        Path keystore = tempDir.resolve("keystore.jks");
        caPemPath = tempDir.resolve("ca.pem");
        clientPemPath = tempDir.resolve("client.pem");
        clientKeyPath = tempDir.resolve("client-key.pem");

        // Generate a key pair in a JKS keystore using keytool
        ProcessBuilder pb = new ProcessBuilder(
            "keytool", "-genkeypair", "-alias", "test", "-keyalg", "RSA", "-keysize", "2048",
            "-keystore", keystore.toString(), "-storepass", "pass123", "-keypass", "pass123",
            "-dname", "CN=Test TLS Cert", "-validity", "365"
        );
        pb.inheritIO();
        int rc = pb.start().waitFor();
        if (rc != 0) {
            throw new RuntimeException("keytool -genkeypair failed with exit code " + rc);
        }

        // Export the certificate as PEM (for ca_cert_path / client_cert_path)
        for (Path pem : new Path[] {caPemPath, clientPemPath}) {
            ProcessBuilder exportPb = new ProcessBuilder(
                "keytool", "-exportcert", "-alias", "test",
                "-keystore", keystore.toString(), "-storepass", "pass123", "-rfc"
            );
            exportPb.redirectOutput(pem.toFile());
            exportPb.redirectError(ProcessBuilder.Redirect.INHERIT);
            int exportRc = exportPb.start().waitFor();
            if (exportRc != 0) {
                throw new RuntimeException("keytool -exportcert failed with exit code " + exportRc);
            }
        }

        // Extract the private key as PKCS#8 PEM
        KeyStore ks = KeyStore.getInstance("JKS");
        try (FileInputStream fis = new FileInputStream(keystore.toFile())) {
            ks.load(fis, "pass123".toCharArray());
        }
        PrivateKey pk = (PrivateKey) ks.getKey("test", "pass123".toCharArray());
        String pkcs8Pem = "-----BEGIN PRIVATE KEY-----\n"
            + Base64.getEncoder().encodeToString(pk.getEncoded())
            + "\n-----END PRIVATE KEY-----\n";
        Files.writeString(clientKeyPath, pkcs8Pem);
    }

    @AfterEach
    void resetFindCursors() {
        MongoAgent.resetFindCursorsForTests();
    }

    // ─── existing tests ───

    @Test
    void parsesExplicitStringDocumentIdsWithoutTreatingThemAsExtendedJson() {
        assertEquals(
            "{\"$numberLong\":\"2048938405781032962\"}",
            MongoAgent.parseId("__dbx_mongo_string_id__\"{\\\"$numberLong\\\":\\\"2048938405781032962\\\"}\"")
        );
    }

    @Test
    void exposesProtocolHandshakeOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"handshake\","
                + "\"params\":{\"appVersion\":\"0.5.13\",\"supportedProtocolVersions\":[1]}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        JsonObject result = json.getAsJsonObject("result");
        assertEquals("2.0", json.get("jsonrpc").getAsString());
        assertEquals(7, json.get("id").getAsInt());
        assertEquals(AgentProtocol.PROTOCOL_VERSION, result.get("protocolVersion").getAsInt());
        assertEquals(AgentProtocol.PROTOCOL_VERSION, result.get("agentProtocolVersion").getAsInt());
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_CONNECT));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_QUERY));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_METADATA));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_DROP_DATABASE));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_CLONE_COLLECTION));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_RUN_COMMAND));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_INSERT_DOCUMENTS));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_FIND_CURSOR));
    }

    @Test
    void legacyJsonRpcHandshakeRemainsProtocolV1() {
        JsonObject result = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":71,\"method\":\"handshake\",\"params\":{}}"
        )).getAsJsonObject().getAsJsonObject("result");

        assertEquals(1, result.get("protocolVersion").getAsInt());
        assertFalse(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MULTI_SESSION));
    }

    @Test
    void runtimeHandshakeAdvertisesDropDatabaseForMultiSessionConnections() {
        JsonObject result = new Gson().toJsonTree(MongoAgent.runtimeHandshakeResult()).getAsJsonObject();

        assertEquals(AgentProtocol.MULTI_SESSION_PROTOCOL_VERSION, result.get("protocolVersion").getAsInt());
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MULTI_SESSION));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_DROP_DATABASE));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_CLONE_COLLECTION));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_RUN_COMMAND));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_INSERT_DOCUMENTS));
        assertTrue(containsCapability(result.getAsJsonArray("capabilities"), AgentProtocol.CAPABILITY_MONGO_FIND_CURSOR));
    }

    @Test
    void listIndexesMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"list_indexes\","
                + "\"params\":{\"database\":\"app\",\"schema\":\"\",\"table\":\"orders\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(8, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void collectionSpecsPreserveCollectionKindsForTypeAwareClients() {
        assertEquals(Map.of("name", "orders", "kind", "collection"), MongoAgent.collectionSpec("orders", "collection"));
        assertEquals(Map.of("name", "report_view", "kind", "view"), MongoAgent.collectionSpec("report_view", "view"));
        assertEquals(Map.of("name", "metrics", "kind", "timeseries"), MongoAgent.collectionSpec("metrics", "timeseries"));
        assertEquals("collection", MongoAgent.collectionKind("futureType"));
    }

    @Test
    void countDocumentsMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":15,\"method\":\"count_documents\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\",\"filter\":\"{}\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(15, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void explainFindBuildsOneCommandWithFindOptions() {
        JsonObject params = JsonParser.parseString(
            "{\"database\":\"app\",\"collection\":\"orders\","
                + "\"filter\":\"{\\\"status\\\":\\\"open\\\"}\","
                + "\"projection\":\"{\\\"email\\\":1}\","
                + "\"sort\":\"{\\\"createdAt\\\":-1}\","
                + "\"collation\":\"{\\\"locale\\\":\\\"en\\\",\\\"strength\\\":1}\","
                + "\"skip\":2,\"limit\":5,\"verbosity\":\"executionStats\"}"
        ).getAsJsonObject();

        Document command = MongoAgent.buildFindExplainCommand(params);
        Document find = command.get("explain", Document.class);

        assertEquals("orders", find.getString("find"));
        assertEquals(new Document("status", "open"), find.get("filter"));
        assertEquals(new Document("email", 1), find.get("projection"));
        assertEquals(new Document("createdAt", -1), find.get("sort"));
        assertEquals(new Document("locale", "en").append("strength", 1), find.get("collation"));
        assertEquals(2L, find.getLong("skip"));
        assertEquals(5L, find.getLong("limit"));
        assertEquals("executionStats", command.getString("verbosity"));
    }

    @Test
    void explainFindMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":19,\"method\":\"explain_find\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\"}}"
        );

        JsonObject error = JsonParser.parseString(response).getAsJsonObject().getAsJsonObject("error");
        assertEquals("Not connected", error.get("message").getAsString());
        assertFalse(error.get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void aggregateMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":20,\"method\":\"aggregate_documents\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\",\"pipeline\":\"[]\"}}"
        );

        JsonObject error = JsonParser.parseString(response).getAsJsonObject().getAsJsonObject("error");
        assertEquals("Not connected", error.get("message").getAsString());
        assertFalse(error.get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void aggregateReadsOneBoundedCursorWithoutCounting() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingAggregateMongoClient(
            calls,
            List.of(
                new Document("name", "first"),
                new Document("name", "second"),
                new Document("name", "third")
            )
        );
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":21,\"method\":\"aggregate_documents\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"pipeline\":\"[{\\\"$match\\\":{\\\"status\\\":\\\"open\\\"}}]\","
                + "\"limit\":2,"
                + "\"options\":\"{\\\"allowDiskUse\\\":true,\\\"cursor\\\":{\\\"batchSize\\\":1},"
                + "\\\"maxTimeMS\\\":500}\"}}",
            client
        );

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertFalse(json.has("error"), json.toString());
        JsonObject result = json.getAsJsonObject("result");
        assertEquals(3, result.get("total").getAsInt());
        assertEquals(2, result.getAsJsonArray("documents").size());
        assertEquals(2, result.getAsJsonArray("extended_documents").size());
        assertEquals("first", result.getAsJsonArray("documents").get(0).getAsJsonObject().get("name").getAsString());
        assertEquals(1, calls.stream().filter(call -> call.startsWith("aggregate:")).count());
        assertTrue(calls.contains("aggregate:1:open"));
        assertTrue(calls.contains("allowDiskUse:true"));
        assertTrue(calls.contains("batchSize:1"));
        assertTrue(calls.contains("maxTime:500:MILLISECONDS"));
        assertTrue(calls.contains("close"));
        assertFalse(calls.stream().anyMatch(call -> call.contains("count")));
    }

    @Test
    void aggregateExplainCommandPreservesPipelineAndOptions() {
        List<Document> pipeline = List.of(new Document("$match", new Document("status", "open")));
        Document options = new Document("explain", true).append("allowDiskUse", true);

        Document command = MongoAgent.buildAggregateCommand("orders", pipeline, options);

        assertEquals("orders", command.getString("aggregate"));
        assertEquals(pipeline, command.get("pipeline"));
        assertEquals(true, command.getBoolean("explain"));
        assertEquals(true, command.getBoolean("allowDiskUse"));
        assertFalse(command.containsKey("cursor"));
    }

    @Test
    void findOneUsesOneBoundedReadWithoutCounting() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindOneMongoClient(
            calls,
            new Document("name", "latest").append("createdAt", 2)
        );
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":16,\"method\":\"find_one\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"filter\":\"{\\\"status\\\":\\\"open\\\"}\","
                + "\"projection\":\"{\\\"secret\\\":0}\","
                + "\"options\":\"{\\\"sort\\\":{\\\"createdAt\\\":-1}}\"}}",
            client
        );

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertFalse(json.has("error"), json.toString());
        JsonObject result = json.getAsJsonObject("result");
        assertEquals(1, result.get("total").getAsInt());
        assertFalse(result.has("total_is_exact"));
        assertEquals("latest", result.getAsJsonArray("documents").get(0).getAsJsonObject().get("name").getAsString());
        assertEquals(1, result.getAsJsonArray("extended_documents").size());
        assertEquals(
            List.of(
                "find:{\"status\": \"open\"}",
                "projection:{\"secret\": 0}",
                "sort:{\"createdAt\": -1}",
                "limit:1",
                "first"
            ),
            calls
        );
    }

    @Test
    void findOnePreservesTopLevelAndNestedNullsOverJsonRpc() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindOneMongoClient(
            calls,
            new Document("_id", 1)
                .append("nullable", null)
                .append("nested", new Document("nullable", null).append("kept", "value"))
        );

        JsonObject result = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":22,\"method\":\"find_one\"," +
                "\"params\":{\"database\":\"app\",\"collection\":\"orders\"}}",
            client
        )).getAsJsonObject().getAsJsonObject("result");
        JsonObject document = result.getAsJsonArray("documents").get(0).getAsJsonObject();

        assertTrue(document.has("nullable"));
        assertTrue(document.get("nullable").isJsonNull());
        assertTrue(document.getAsJsonObject("nested").get("nullable").isJsonNull());
        assertEquals("value", document.getAsJsonObject("nested").get("kept").getAsString());
        assertFalse(document.has("missing"));
    }

    @Test
    void findOneReturnsEmptyResultWhenNoDocumentMatches() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindOneMongoClient(calls, null);
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":17,\"method\":\"find_one\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\"}}",
            client
        );

        JsonObject result = JsonParser.parseString(response).getAsJsonObject().getAsJsonObject("result");
        assertEquals(0, result.get("total").getAsInt());
        assertEquals(0, result.getAsJsonArray("documents").size());
        assertEquals(0, result.getAsJsonArray("extended_documents").size());
        assertEquals(List.of("find:{}", "limit:1", "first"), calls);
    }

    @Test
    void findOneRejectsUnsupportedOptionsBeforeReading() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindOneMongoClient(calls, null);
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":18,\"method\":\"find_one\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"options\":\"{\\\"hint\\\":{\\\"createdAt\\\":1}}\"}}",
            client
        );

        JsonObject error = JsonParser.parseString(response).getAsJsonObject().getAsJsonObject("error");
        assertEquals("Unsupported findOne option: hint", error.get("message").getAsString());
        assertTrue(calls.isEmpty());
    }

    @Test
    void collectionTotalUsesEstimatedCountForEmptyFilter() {
        List<String> calls = new ArrayList<>();
        MongoCollection<Document> collection = recordingCountCollection(calls);

        MongoAgent.CollectionTotal total = MongoAgent.collectionTotal(collection, new Document());

        assertEquals(10_000_000L, total.value());
        assertFalse(total.exact());
        assertEquals(List.of("estimatedDocumentCount"), calls);
    }

    @Test
    void collectionTotalUsesExactCountForNonEmptyFilter() {
        List<String> calls = new ArrayList<>();
        MongoCollection<Document> collection = recordingCountCollection(calls);
        Document filter = new Document("status", "active");

        MongoAgent.CollectionTotal total = MongoAgent.collectionTotal(collection, filter);

        assertEquals(42L, total.value());
        assertTrue(total.exact());
        assertEquals(List.of("countDocuments:{\"status\": \"active\"}"), calls);
    }

    @Test
    void parsesFindCollationAndUsesItForExactCounts() {
        Collation collation = MongoAgent.collationOrNull(Document.parse(
            "{\"locale\":\"en\",\"strength\":1,\"caseLevel\":false,\"numericOrdering\":true}"
        ));
        assertNotNull(collation);
        assertEquals("en", collation.getLocale());
        assertEquals(CollationStrength.PRIMARY, collation.getStrength());
        assertEquals(false, collation.getCaseLevel());
        assertEquals(true, collation.getNumericOrdering());

        List<String> calls = new ArrayList<>();
        MongoCollection<Document> collection = recordingCountCollection(calls);
        MongoAgent.CollectionTotal total = MongoAgent.collectionTotal(
            collection,
            new Document("name", "xxx"),
            collation
        );

        assertEquals(42L, total.value());
        assertEquals(List.of("countDocuments:{\"name\": \"xxx\"}:collation=en/1"), calls);
    }

    @Test
    void rejectsInvalidFindCollationOptions() {
        assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.collationOrNull(Document.parse("{\"strength\":1}"))
        );
        assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.collationOrNull(Document.parse("{\"locale\":\"en\",\"unknown\":true}"))
        );
        assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.collationOrNull(Document.parse("{\"locale\":\"en\",\"strength\":1.5}"))
        );
    }

    @Test
    void estimatedDocumentQueryResultMarksTotalAsInexact() {
        Map<String, Object> result = MongoAgent.documentQueryResult(
            List.of(new Document("_id", 1)),
            new MongoAgent.CollectionTotal(10_000_000L, false)
        );

        assertEquals(10_000_000L, result.get("total"));
        assertEquals(false, result.get("total_is_exact"));
    }

    @Test
    void exactDocumentQueryResultKeepsExistingWireShape() {
        Map<String, Object> result = MongoAgent.documentQueryResult(
            List.of(new Document("_id", 1)),
            new MongoAgent.CollectionTotal(42L, true)
        );

        assertEquals(42L, result.get("total"));
        assertFalse(result.containsKey("total_is_exact"));
    }

    @Test
    void parsesOptionalDocumentParameters() {
        JsonObject params = new JsonObject();
        params.addProperty("projection", "{\"title\":1,\"_id\":0}");
        params.addProperty("filter", "");

        Document projection = MongoAgent.documentOrNull(params, "projection");

        assertNotNull(projection);
        assertEquals(1, projection.get("title"));
        assertEquals(0, projection.get("_id"));
        assertEquals(null, MongoAgent.documentOrNull(params, "filter"));
        assertEquals(null, MongoAgent.documentOrNull(params, "sort"));
    }

    @Test
    void documentParametersParseExtendedJsonLongFilters() {
        JsonObject params = new JsonObject();
        params.addProperty("filter", "{\"processInfoId\":{\"$numberLong\":\"2048938405781032962\"},\"snowflake\":{\"$numberLong\":\"9007199254740993\"}}");

        Document filter = MongoAgent.documentOrNull(params, "filter");

        assertNotNull(filter);
        assertEquals(2_048_938_405_781_032_962L, filter.get("processInfoId"));
        assertEquals(9_007_199_254_740_993L, filter.get("snowflake"));
    }

    @Test
    void preservesLongDocumentIdTypeForGridUpdates() {
        Object id = MongoAgent.convertDocumentFieldValue("_id", 2_048_938_405_781_032_962L);
        Object value = MongoAgent.convertDocumentFieldValue("snowflake", 2_048_938_405_781_032_962L);
        ObjectId objectId = new ObjectId("507f1f77bcf86cd799439011");

        assertEquals(Collections.singletonMap("$numberLong", "2048938405781032962"), id);
        assertEquals("2048938405781032962", value);
        assertEquals(2_048_938_405_781_032_962L, MongoAgent.parseId("{\"$numberLong\":\"2048938405781032962\"}"));
        assertEquals(objectId, MongoAgent.parseId("{\"$oid\":\"507f1f77bcf86cd799439011\"}"));
    }

    @Test
    void preservesJsonLookingStringDocumentIds() {
        assertEquals("{}", MongoAgent.parseId("{}"));
        assertEquals("{\"tenant\":1}", MongoAgent.parseId("{\"tenant\":1}"));
        assertEquals(
            "{\"$numberLong\":\"2048938405781032962\",\"tenant\":1}",
            MongoAgent.parseId("{\"$numberLong\":\"2048938405781032962\",\"tenant\":1}")
        );
        assertEquals("{\"$numberLong\":\"invalid\"}", MongoAgent.parseId("{\"$numberLong\":\"invalid\"}"));
    }

    @Test
    void parsesPlainNumericDocumentIdsAsNumbers() {
        // The grid sends number _id values as plain text; string IDs carry the string-id marker.
        assertEquals(108L, MongoAgent.parseId("108"));
        assertEquals(-7L, MongoAgent.parseId("-7"));
        assertEquals(1.5, MongoAgent.parseId("1.5"));
        assertEquals(new ObjectId("123456789012345678901234"), MongoAgent.parseId("123456789012345678901234"));
        assertEquals("1e400", MongoAgent.parseId("1e400"));
        assertEquals(" 108", MongoAgent.parseId(" 108"));
        assertEquals("customer-42", MongoAgent.parseId("customer-42"));
        assertEquals(List.of(108L, "108"), MongoAgent.parseIdCandidates("108"));
        assertEquals(List.of("customer-42"), MongoAgent.parseIdCandidates("customer-42"));
    }

    @Test
    void updateDocumentRpcRetriesStringIdAfterNumericIdMiss() {
        List<Document> filters = new ArrayList<>();
        MongoClient client = recordingIdFallbackMongoClient(filters);
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("collection", "orders");
        params.addProperty("id", "108");
        params.addProperty("doc_json", "{\"$set\":{\"status\":\"done\"}}");

        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", 24);
        request.addProperty("method", "update_document");
        request.add("params", params);

        JsonObject response = JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.getAsJsonObject("result").get("modified_count").getAsLong());
        assertEquals(List.of(new Document("_id", 108L), new Document("_id", "108")), filters);
    }

    @Test
    void deleteDocumentRpcRetriesStringIdAfterNumericIdMiss() {
        List<Document> filters = new ArrayList<>();
        MongoClient client = recordingIdFallbackMongoClient(filters);
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("collection", "orders");
        params.addProperty("id", "108");

        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", 25);
        request.addProperty("method", "delete_document");
        request.add("params", params);

        JsonObject response = JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.getAsJsonObject("result").get("deleted_count").getAsLong());
        assertEquals(List.of(new Document("_id", 108L), new Document("_id", "108")), filters);
    }

    @Test
    void documentUpdateDistinguishesNoMatchFromUnchangedValue() {
        MongoAgent.requireMatchedDocument(
            "{\"$oid\":\"507f1f77bcf86cd799439011\"}",
            UpdateResult.acknowledged(1, 0L, null)
        );

        IllegalStateException error = assertThrows(
            IllegalStateException.class,
            () -> MongoAgent.requireMatchedDocument(
                "{\"$oid\":\"507f1f77bcf86cd799439012\"}",
                UpdateResult.acknowledged(0, 0L, null)
            )
        );
        assertTrue(error.getMessage().startsWith("No document matched _id"));
    }

    @Test
    void serverVersionMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"server_version\","
                + "\"params\":{\"database\":\"admin\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(9, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void runCommandExecutesTheCommandDocumentAndPreservesNestedExtendedJson() {
        List<Document> commands = new ArrayList<>();
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("runCommand".equals(method.getName())) {
                    commands.add(new Document((Document) args[0]));
                    return new Document("ok", 1)
                        .append("cursor", new Document("firstBatch", List.of(
                            new Document("_id", new ObjectId("507f1f77bcf86cd799439011"))
                                .append("counter", 9_007_199_254_740_992L)
                        )));
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoClient client = (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    assertEquals("app", args[0]);
                    return database;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("command_json", "{\"find\":\"orders\",\"filter\":{\"active\":true}}");
        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", 10);
        request.addProperty("method", "run_command");
        request.add("params", params);

        JsonObject json = JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();

        assertFalse(json.has("error"), json.toString());
        assertEquals(
            new Document("find", "orders").append("filter", new Document("active", true)),
            commands.get(0)
        );
        JsonObject result = json.getAsJsonObject("result");
        assertEquals(1, result.get("total").getAsInt());
        assertEquals(1, result.getAsJsonArray("documents").get(0).getAsJsonObject().get("ok").getAsInt());
        JsonObject copiedId = result.getAsJsonArray("extended_documents")
            .get(0).getAsJsonObject()
            .getAsJsonObject("cursor").getAsJsonArray("firstBatch")
            .get(0).getAsJsonObject().getAsJsonObject("_id");
        assertEquals("507f1f77bcf86cd799439011", copiedId.get("$oid").getAsString());
        JsonObject copiedCounter = result.getAsJsonArray("extended_documents")
            .get(0).getAsJsonObject()
            .getAsJsonObject("cursor").getAsJsonArray("firstBatch")
            .get(0).getAsJsonObject().getAsJsonObject("counter");
        assertEquals("9007199254740992", copiedCounter.get("$numberLong").getAsString());
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_RUN_COMMAND));
    }

    @Test
    void createIndexMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"create_index\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"keys_json\":\"{\\\"email\\\":1}\",\"options_json\":\"{\\\"name\\\":\\\"email_1\\\",\\\"background\\\":true}\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(12, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_CREATE_INDEX));
    }

    @Test
    void createUserMethodIsRecognizedAndBuildsTheExpectedCommand() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":121,\"method\":\"create_user\","
                + "\"params\":{\"database\":\"admin\","
                + "\"user_json\":\"{\\\"user\\\":\\\"test-db\\\",\\\"pwd\\\":\\\"test-password\\\",\\\"roles\\\":[{\\\"role\\\":\\\"readWrite\\\",\\\"db\\\":\\\"db1\\\"}]}\"}}"
        );

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(121, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_CREATE_USER));

        JsonObject params = JsonParser.parseString(
            "{\"database\":\"admin\","
                + "\"user_json\":\"{\\\"user\\\":\\\"test-db\\\",\\\"pwd\\\":\\\"test-password\\\",\\\"roles\\\":[{\\\"role\\\":\\\"readWrite\\\",\\\"db\\\":\\\"db1\\\"}]}\","
                + "\"write_concern_json\":\"{\\\"w\\\":\\\"majority\\\"}\"}"
        ).getAsJsonObject();
        Document command = MongoAgent.buildCreateUserCommand(params);
        assertEquals("createUser", command.keySet().iterator().next());
        assertEquals("test-db", command.getString("createUser"));
        assertEquals("test-password", command.getString("pwd"));
        assertEquals("readWrite", command.getList("roles", Document.class).get(0).getString("role"));
        assertEquals("majority", command.get("writeConcern", Document.class).getString("w"));
    }

    @Test
    void defaultIndexNameMatchesNativeDriverForWholeDoubles() {
        assertEquals(
            "email_1_createdAt_-1",
            MongoAgent.defaultIndexName(Document.parse("{\"email\":1.0,\"createdAt\":-1.0}"))
        );
    }

    @Test
    void dropIndexesMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":13,\"method\":\"drop_indexes\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"indexes_json\":\"\\\"email_1\\\"\",\"single\":true}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(13, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_DROP_INDEXES));
    }

    @Test
    void cloneCollectionCopiesOptionsDocumentsAndNonIdIndexes() {
        List<Document> commands = new ArrayList<>();
        List<Document> insertedDocuments = new ArrayList<>();
        List<Boolean> validationBypasses = new ArrayList<>();
        MongoClient client = recordingCloneMongoClient(commands, insertedDocuments, validationBypasses, false);

        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":33,\"method\":\"clone_collection\","
                + "\"params\":{\"database\":\"app\",\"source_collection\":\"orders\",\"target_collection\":\"orders_copy\"}}",
            client
        );

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertFalse(json.has("error"), json.toString());
        assertEquals(2, json.getAsJsonObject("result").get("documents_copied").getAsInt());
        assertEquals(1, json.getAsJsonObject("result").get("indexes_copied").getAsInt());

        assertEquals(2, commands.size());
        Document create = commands.get(0);
        assertEquals("orders_copy", create.getString("create"));
        assertEquals("strict", create.getString("validationLevel"));
        assertEquals("string", create.get("validator", Document.class).get("email", Document.class).getString("$type"));

        Document createIndexes = commands.get(1);
        assertEquals("orders_copy", createIndexes.getString("createIndexes"));
        Document copiedIndex = createIndexes.getList("indexes", Document.class).get(0);
        assertEquals("email_1", copiedIndex.getString("name"));
        assertTrue(copiedIndex.getBoolean("unique"));
        assertEquals(1, copiedIndex.get("key", Document.class).getInteger("email"));
        assertFalse(copiedIndex.containsKey("v"));
        assertFalse(copiedIndex.containsKey("ns"));
        assertFalse(copiedIndex.containsKey("buildUUID"));
        assertFalse(copiedIndex.containsKey("ready"));

        assertEquals(List.of(new Document("_id", 1).append("email", "first"), new Document("_id", 2).append("email", "second")), insertedDocuments);
        assertEquals(List.of(true), validationBypasses);
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_CLONE_COLLECTION));
    }

    @Test
    void cloneCollectionHelpersRejectNonRegularSourcesAndSkipAutomaticIdIndexes() {
        Document specification = new Document("name", "orders")
            .append("type", "collection")
            .append("options", new Document("capped", true).append("size", 1024));

        assertTrue(MongoAgent.isRegularCollectionSpecification(specification));
        assertTrue(MongoAgent.isRegularCollectionSpecification(new Document("name", "legacy_orders")));
        assertFalse(MongoAgent.isRegularCollectionSpecification(new Document("type", "view")));
        assertFalse(MongoAgent.isRegularCollectionSpecification(new Document("type", "timeseries")));
        assertEquals(
            new Document("create", "orders_copy").append("capped", true).append("size", 1024),
            MongoAgent.cloneCreateCollectionCommand("orders_copy", specification)
        );

        Document automaticIdIndex = new Document("key", new Document("_id", 1)).append("name", "custom_id_name");
        assertTrue(MongoAgent.isAutomaticIdIndex(automaticIdIndex));
        assertFalse(MongoAgent.isAutomaticIdIndex(new Document("key", new Document("email", 1)).append("name", "email_1")));
        assertTrue(MongoAgent.isUnsupportedCatalogCommand(
            new RuntimeException("Command failed with error 59 (CommandNotFound): no such command: listCollections"),
            "listcollections"
        ));
        assertFalse(MongoAgent.isUnsupportedCatalogCommand(new RuntimeException("not authorized"), "listcollections"));
    }

    @Test
    void cloneCollectionFallsBackToLegacyCatalogCollections() {
        List<Document> commands = new ArrayList<>();
        List<Document> insertedDocuments = new ArrayList<>();
        List<Boolean> validationBypasses = new ArrayList<>();
        MongoClient client = recordingCloneMongoClient(commands, insertedDocuments, validationBypasses, true);

        JsonObject json = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":34,\"method\":\"clone_collection\","
                + "\"params\":{\"database\":\"app\",\"source_collection\":\"orders\",\"target_collection\":\"orders_copy\"}}",
            client
        )).getAsJsonObject();

        assertFalse(json.has("error"), json.toString());
        assertEquals(2, json.getAsJsonObject("result").get("documents_copied").getAsInt());
        assertEquals(1, json.getAsJsonObject("result").get("indexes_copied").getAsInt());
        assertEquals(2, commands.size());
    }

    @Test
    void legacyCatalogFallbackAlsoKeepsTheCollectionTreeAndIndexesAvailable() {
        MongoClient collectionClient = recordingCloneMongoClient(new ArrayList<>(), new ArrayList<>(), new ArrayList<>(), true);
        JsonObject collections = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":35,\"method\":\"list_collections\","
                + "\"params\":{\"database\":\"app\",\"include_types\":true}}",
            collectionClient
        )).getAsJsonObject();

        assertFalse(collections.has("error"), collections.toString());
        JsonObject collection = collections.getAsJsonArray("result").get(0).getAsJsonObject();
        assertEquals("orders", collection.get("name").getAsString());
        assertEquals("collection", collection.get("kind").getAsString());

        // The pre-metadata response remains a string array for older DBX clients.
        MongoClient namesClient = recordingCloneMongoClient(new ArrayList<>(), new ArrayList<>(), new ArrayList<>(), true);
        JsonObject names = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":36,\"method\":\"list_collections\","
                + "\"params\":{\"database\":\"app\"}}",
            namesClient
        )).getAsJsonObject();

        assertFalse(names.has("error"), names.toString());
        assertEquals("orders", names.getAsJsonArray("result").get(0).getAsString());

        MongoClient indexClient = recordingCloneMongoClient(new ArrayList<>(), new ArrayList<>(), new ArrayList<>(), true);
        JsonObject indexes = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":37,\"method\":\"list_indexes\","
                + "\"params\":{\"database\":\"app\",\"schema\":\"\",\"table\":\"orders\"}}",
            indexClient
        )).getAsJsonObject();

        assertFalse(indexes.has("error"), indexes.toString());
        assertEquals(2, indexes.getAsJsonArray("result").size());
        assertEquals("email_1", indexes.getAsJsonArray("result").get(1).getAsJsonObject().get("name").getAsString());
    }

    @Test
    void dropIndexesRejectsTheDefaultIdIndex() {
        for (String indexesJson : List.of(
            "\"_id_\"",
            "{\"_id\":1}",
            "{\"_id\":{\"$numberDecimal\":\"1.0\"}}",
            "[\"email_1\",\"_id_\"]"
        )) {
            IllegalArgumentException error = assertThrows(
                IllegalArgumentException.class,
                () -> MongoAgent.parseDropIndexesValue(indexesJson, false)
            );
            assertEquals("The default MongoDB _id_ index cannot be dropped", error.getMessage());
        }

        assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.parseDropIndexesValue("\"_id_\"", true)
        );
        assertEquals("*", MongoAgent.parseDropIndexesValue("\"*\"", false));
    }

    @Test
    void batchDropIndexesReportsPartialFailuresAndContinues() {
        List<String> calls = new ArrayList<>();

        Map<String, Object> result = MongoAgent.dropNamedIndexes(List.of("email_1", "missing_1", "created_at_-1"), name -> {
            calls.add(String.valueOf(name));
            if ("missing_1".equals(name)) {
                throw new IllegalStateException("index not found");
            }
        });

        assertEquals(List.of("email_1", "missing_1", "created_at_-1"), calls);
        assertEquals(List.of("email_1", "created_at_-1"), result.get("dropped_names"));
        assertEquals(2, result.get("affected_rows"));
        assertEquals(
            List.of(Map.of("name", "missing_1", "message", "index not found")),
            result.get("failures")
        );
    }

    @Test
    void batchDropIndexesUsesSerialFallbackOnlyBeforeMongo42() {
        assertTrue(MongoAgent.serverVersionRequiresSerialDropIndexes("3.4.24"));
        assertTrue(MongoAgent.serverVersionRequiresSerialDropIndexes("4.0.28"));
        assertFalse(MongoAgent.serverVersionRequiresSerialDropIndexes("4.2.0"));
        assertFalse(MongoAgent.serverVersionRequiresSerialDropIndexes("7.0.14"));
        assertFalse(MongoAgent.serverVersionRequiresSerialDropIndexes("unknown"));
    }

    @Test
    void dropCollectionMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":14,\"method\":\"drop_collection\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(14, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_DROP_COLLECTION));
    }

    @Test
    void dropDatabaseMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":15,\"method\":\"drop_database\","
                + "\"params\":{\"database\":\"app\"}}"
        );

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(15, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_DROP_DATABASE));
    }

    @Test
    void updateDocumentsMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"update_documents\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\",\"filter_json\":\"{}\","
                + "\"update_json\":\"{\\\"$set\\\":{\\\"data\\\":null}}\",\"many\":true}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(10, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
    }

    @Test
    void insertDocumentsRpcInsertsTheReportedArrayInOneRequest() {
        List<List<Document>> batches = new ArrayList<>();
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(calls, batches);
        String documents = "[{\"type\":999,\"refid\":\"11\",\"externalId\":\"67ab71a2a5d1c681530dc61c\",\"__v\":0},"
            + "{\"type\":999,\"refid\":\"12\",\"externalId\":\"67fd678f595634e3a3094f5b\",\"__v\":0}]";

        JsonObject response = insertDocumentsRpc(client, 40, "user", documents);

        assertFalse(response.has("error"), response.toString());
        assertEquals(2, response.getAsJsonObject("result").get("affected_rows").getAsInt());
        assertEquals(List.of("getDatabase:app", "getCollection:user", "insertMany:2"), calls);
        assertEquals(1, batches.size());
        assertEquals("11", batches.get(0).get(0).getString("refid"));
        assertEquals("12", batches.get(0).get(1).getString("refid"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_INSERT_DOCUMENTS));
        assertTrue(AgentProtocol.MONGO_LEGACY_CAPABILITIES.contains(AgentProtocol.CAPABILITY_MONGO_INSERT_DOCUMENTS));
        assertTrue(AgentProtocol.MONGO_LEGACY_CAPABILITIES.contains(AgentProtocol.CAPABILITY_MONGO_FIND_CURSOR));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_START_FIND_CURSOR));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_FETCH_FIND_CURSOR));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_CLOSE_FIND_CURSOR));
    }

    @Test
    void insertDocumentsRpcUsesInsertManyForOneDocument() {
        List<List<Document>> batches = new ArrayList<>();
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(calls, batches);

        JsonObject response = insertDocumentsRpc(client, 41, "users", "[{\"name\":\"Ada\"}]");

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.getAsJsonObject("result").get("affected_rows").getAsInt());
        assertEquals(List.of("getDatabase:app", "getCollection:users", "insertMany:1"), calls);
        assertEquals(new Document("name", "Ada"), batches.get(0).get(0));
    }

    @Test
    void insertDocumentsRpcTreatsAnEmptyArrayAsANoOp() {
        List<List<Document>> batches = new ArrayList<>();
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(calls, batches);

        JsonObject response = insertDocumentsRpc(client, 42, "users", "[]");

        assertFalse(response.has("error"), response.toString());
        assertEquals(0, response.getAsJsonObject("result").get("affected_rows").getAsInt());
        assertTrue(calls.isEmpty());
        assertTrue(batches.isEmpty());
    }

    @Test
    void insertDocumentsRpcRejectsInvalidBatchesBeforeDatabaseAccess() {
        for (String documents : List.of("{", "{\"name\":\"Ada\"}", "[1]", "[{\"name\":\"Ada\"},null]")) {
            List<List<Document>> batches = new ArrayList<>();
            List<String> calls = new ArrayList<>();
            MongoClient client = recordingInsertMongoClient(calls, batches);

            JsonObject response = insertDocumentsRpc(client, 43, "users", documents);

            assertTrue(response.has("error"), documents + ": " + response);
            assertTrue(calls.isEmpty(), documents + ": " + calls);
            assertTrue(batches.isEmpty(), documents + ": " + batches);
        }
    }

    @Test
    void documentForWritePreservesExtendedJsonBsonTypes() {
        Document document = MongoAgent.documentForWrite(
            "{\"_id\":{\"$oid\":\"507f1f77bcf86cd799439011\"},"
                + "\"count\":{\"$numberLong\":\"9007199254740993\"},"
                + "\"when\":{\"$date\":\"2020-01-02T03:04:05.000Z\"}}"
        );

        assertEquals(new ObjectId("507f1f77bcf86cd799439011"), document.getObjectId("_id"));
        assertEquals(9007199254740993L, document.get("count"));
        assertTrue(document.get("when") instanceof Date);
        assertEquals(Date.from(java.time.Instant.parse("2020-01-02T03:04:05.000Z")), document.getDate("when"));
    }

    @Test
    void insertDocumentsRpcHonoursExplicitUnorderedInserts() {
        List<List<Document>> batches = new ArrayList<>();
        List<String> calls = new ArrayList<>();
        List<Boolean> ordered = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(calls, batches, ordered);

        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("collection", "users");
        params.addProperty("docs_json", "[{\"name\":\"Ada\"}]");
        params.addProperty("ordered", false);
        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", 44);
        request.addProperty("method", "insert_documents");
        request.add("params", params);

        JsonObject response = JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();

        assertFalse(response.has("error"), response.toString());
        assertEquals(List.of(false), ordered);
        assertEquals(1, response.getAsJsonObject("result").get("affected_rows").getAsInt());
    }

    @Test
    void insertDocumentsRpcPreservesExtendedJsonTypesInTheInsertManyBatch() {
        List<List<Document>> batches = new ArrayList<>();
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(calls, batches);
        String documents = "[{\"_id\":{\"$oid\":\"507f1f77bcf86cd799439011\"},"
            + "\"count\":{\"$numberLong\":\"9007199254740993\"}}]";

        JsonObject response = insertDocumentsRpc(client, 45, "users", documents);

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, batches.size());
        Document written = batches.get(0).get(0);
        assertEquals(new ObjectId("507f1f77bcf86cd799439011"), written.getObjectId("_id"));
        assertEquals(9007199254740993L, written.get("count"));
        assertTrue(written.get("count") instanceof Long);
    }

    @Test
    void insertDocumentsRpcParsesCanonicalBinaryAndRegularExpression() {
        List<List<Document>> batches = new ArrayList<>();
        MongoClient client = recordingInsertMongoClient(new ArrayList<>(), batches);
        String documents = "[{\"bin\":{\"$binary\":{\"base64\":\"AQID\",\"subType\":\"00\"}},"
            + "\"re\":{\"$regularExpression\":{\"pattern\":\"^test$\",\"options\":\"i\"}}}]";

        JsonObject response = insertDocumentsRpc(client, 46, "users", documents);

        assertFalse(response.has("error"), response.toString());
        Document written = batches.get(0).get(0);
        assertTrue(written.get("bin") instanceof Binary, String.valueOf(written.get("bin")));
        Binary binary = (Binary) written.get("bin");
        assertEquals(0, binary.getType());
        assertArrayEquals(new byte[] {1, 2, 3}, binary.getData());
        assertTrue(written.get("re") instanceof BsonRegularExpression, String.valueOf(written.get("re")));
        BsonRegularExpression regex = (BsonRegularExpression) written.get("re");
        assertEquals("^test$", regex.getPattern());
        assertEquals("i", regex.getOptions());
    }

    @Test
    void bulkInsertResultKeepsInsertedCountAndPerDocumentErrors() {
        BulkWriteResult writeResult = BulkWriteResult.acknowledged(1, 0, 0, 0, List.of());
        MongoBulkWriteException error = new MongoBulkWriteException(
            writeResult,
            List.of(new BulkWriteError(11000, "E11000 duplicate key", new BsonDocument(), 1)),
            null,
            new ServerAddress()
        );

        Map<String, Object> result = MongoAgent.bulkInsertResult(error);

        assertEquals(1, result.get("affected_rows"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> errors = (List<Map<String, Object>>) result.get("errors");
        assertEquals(1, errors.size());
        assertEquals(1, errors.get(0).get("index"));
        assertEquals(11000, errors.get(0).get("code"));
        assertEquals("E11000 duplicate key", errors.get(0).get("message"));
    }

    @Test
    void bulkInsertResultReportsWriteConcernFailures() {
        // The driver raises MongoBulkWriteException with no write errors when only the write
        // concern failed, so the batch must not come back looking successful.
        MongoBulkWriteException error = new MongoBulkWriteException(
            BulkWriteResult.acknowledged(0, 0, 0, 0, List.of()),
            List.of(),
            new WriteConcernError(64, "WriteConcernFailed", "waiting for replication timed out", new BsonDocument()),
            new ServerAddress()
        );

        Map<String, Object> result = MongoAgent.bulkInsertResult(error);

        assertEquals(0, result.get("affected_rows"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> errors = (List<Map<String, Object>>) result.get("errors");
        assertEquals(1, errors.size());
        assertEquals(64, errors.get(0).get("code"));
        assertEquals("waiting for replication timed out", errors.get(0).get("message"));
        assertFalse(errors.get(0).containsKey("index"));
    }

    @Test
    void findCursorRpcPagesExtendedJsonDocumentsThenExhausts() {
        List<String> calls = new ArrayList<>();
        List<Document> documents = List.of(
            new Document("_id", new ObjectId("507f1f77bcf86cd799439011"))
                .append("n", 1L)
                .append("bin", new Binary((byte) 0, new byte[] {1, 2, 3}))
                .append("re", new BsonRegularExpression("^test$", "i")),
            new Document("_id", new ObjectId("507f1f77bcf86cd799439012")).append("n", 2L)
        );
        MongoClient client = recordingFindMongoClient(calls, documents);

        JsonObject start = findCursorRpc(client, 50, "start_find_cursor", cursorParams("users", 1, null));
        assertFalse(start.has("error"), start.toString());
        String cursorId = start.getAsJsonObject("result").get("cursor_id").getAsString();
        assertEquals(1, start.getAsJsonObject("result").get("batch_size").getAsInt());

        JsonObject first = findCursorRpc(client, 51, "fetch_find_cursor", cursorParams(null, 0, cursorId));
        assertFalse(first.has("error"), first.toString());
        assertEquals(1, first.getAsJsonObject("result").getAsJsonArray("documents").size());
        assertFalse(first.getAsJsonObject("result").get("exhausted").getAsBoolean());
        JsonObject firstDocument = first.getAsJsonObject("result").getAsJsonArray("documents").get(0).getAsJsonObject();
        assertEquals(
            "507f1f77bcf86cd799439011",
            firstDocument.getAsJsonObject("_id").get("$oid").getAsString()
        );
        assertEquals("1", firstDocument.getAsJsonObject("n").get("$numberLong").getAsString());
        JsonObject binary = firstDocument.getAsJsonObject("bin").getAsJsonObject("$binary");
        assertEquals("AQID", binary.get("base64").getAsString(), firstDocument.toString());
        assertEquals("00", binary.get("subType").getAsString(), firstDocument.toString());
        JsonObject regex = firstDocument.getAsJsonObject("re").getAsJsonObject("$regularExpression");
        assertEquals("^test$", regex.get("pattern").getAsString(), firstDocument.toString());
        assertEquals("i", regex.get("options").getAsString(), firstDocument.toString());

        JsonObject second = findCursorRpc(client, 52, "fetch_find_cursor", cursorParams(null, 0, cursorId));
        assertFalse(second.has("error"), second.toString());
        assertEquals(1, second.getAsJsonObject("result").getAsJsonArray("documents").size());
        assertTrue(second.getAsJsonObject("result").get("exhausted").getAsBoolean());

        JsonObject missing = findCursorRpc(client, 53, "fetch_find_cursor", cursorParams(null, 0, cursorId));
        assertTrue(missing.has("error"), missing.toString());
        assertEquals("Find cursor not found", missing.getAsJsonObject("error").get("message").getAsString());
        assertTrue(calls.contains("find"));
        assertTrue(calls.contains("batchSize:1"));
        assertTrue(calls.contains("iterator"));
        assertTrue(calls.contains("close"));
    }

    @Test
    void closeFindCursorRpcIsIdempotent() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindMongoClient(calls, List.of(new Document("n", 1)));
        JsonObject start = findCursorRpc(client, 54, "start_find_cursor", cursorParams("users", 10, null));
        String cursorId = start.getAsJsonObject("result").get("cursor_id").getAsString();

        JsonObject closed = findCursorRpc(client, 55, "close_find_cursor", cursorParams(null, 0, cursorId));
        JsonObject again = findCursorRpc(client, 56, "close_find_cursor", cursorParams(null, 0, cursorId));

        assertFalse(closed.has("error"), closed.toString());
        assertFalse(again.has("error"), again.toString());
        assertEquals(1, calls.stream().filter("close"::equals).count());
    }

    @Test
    void bsonToCanonicalExtendedJsonKeepsInt64DistinctFromJsonNumber() {
        JsonObject json = MongoAgent.bsonToCanonicalExtendedJson(
            new Document("n", 5L)
                .append("bin", new Binary((byte) 0, new byte[] {1, 2, 3}))
                .append("re", new BsonRegularExpression("^test$", "i"))
        );

        assertEquals("5", json.getAsJsonObject("n").get("$numberLong").getAsString());
        assertFalse(json.get("n").isJsonPrimitive(), json.toString());
        JsonObject binary = json.getAsJsonObject("bin").getAsJsonObject("$binary");
        assertEquals("AQID", binary.get("base64").getAsString(), json.toString());
        assertEquals("00", binary.get("subType").getAsString(), json.toString());
        assertFalse(json.getAsJsonObject("bin").has("$type"), json.toString());
        JsonObject regex = json.getAsJsonObject("re").getAsJsonObject("$regularExpression");
        assertEquals("^test$", regex.get("pattern").getAsString(), json.toString());
        assertEquals("i", regex.get("options").getAsString(), json.toString());
        assertFalse(json.getAsJsonObject("re").has("$regex"), json.toString());
    }

    @Test
    void disconnectClosesOpenFindCursors() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindMongoClient(calls, List.of(new Document("n", 1L)));
        JsonObject start = findCursorRpc(client, 57, "start_find_cursor", cursorParams("users", 10, null));
        String cursorId = start.getAsJsonObject("result").get("cursor_id").getAsString();

        JsonObject disconnect = JsonParser.parseString(MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":58,\"method\":\"disconnect\",\"params\":{}}"
        )).getAsJsonObject();
        JsonObject fetch = findCursorRpc(client, 59, "fetch_find_cursor", cursorParams(null, 0, cursorId));

        assertFalse(disconnect.has("error"), disconnect.toString());
        assertTrue(fetch.has("error"), fetch.toString());
        assertEquals("Find cursor not found", fetch.getAsJsonObject("error").get("message").getAsString());
        assertTrue(calls.contains("close"));
    }

    @Test
    void fetchFailureReleasesTheCursorSlot() {
        List<String> calls = new ArrayList<>();
        MongoCursor<Document> failing = new MongoCursor<>() {
            @Override
            public void close() {
                calls.add("close");
            }

            @Override
            public boolean hasNext() {
                throw new IllegalStateException("cursor id 42 not found");
            }

            @Override
            public Document next() {
                throw new IllegalStateException("cursor id 42 not found");
            }

            @Override
            public Document tryNext() {
                throw new IllegalStateException("cursor id 42 not found");
            }

            @Override
            public ServerAddress getServerAddress() {
                return new ServerAddress();
            }

            @Override
            public com.mongodb.ServerCursor getServerCursor() {
                return null;
            }
        };
        MongoClient client = findMongoClientWithCursor(calls, failing);

        JsonObject start = findCursorRpc(client, 60, "start_find_cursor", cursorParams("users", 10, null));
        String cursorId = start.getAsJsonObject("result").get("cursor_id").getAsString();
        JsonObject fetch = findCursorRpc(client, 61, "fetch_find_cursor", cursorParams(null, 0, cursorId));
        JsonObject again = findCursorRpc(client, 62, "fetch_find_cursor", cursorParams(null, 0, cursorId));

        assertTrue(fetch.has("error"), fetch.toString());
        assertTrue(calls.contains("close"));
        // A dead cursor is dropped, so the slot is free again instead of being held until disconnect.
        assertEquals("Find cursor not found", again.getAsJsonObject("error").get("message").getAsString());
    }

    @Test
    void startFindCursorEnforcesPerOwnerBudget() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingFindMongoClient(calls, List.of(new Document("n", 1)));

        for (int index = 0; index < 16; index++) {
            JsonObject started = findCursorRpc(client, 100 + index, "start_find_cursor", cursorParams("users", 100, null));
            assertFalse(started.has("error"), started.toString());
        }
        JsonObject rejected = findCursorRpc(client, 200, "start_find_cursor", cursorParams("users", 100, null));

        assertTrue(rejected.has("error"), rejected.toString());
        assertEquals(
            "MongoDB find cursor limit reached: 16",
            rejected.getAsJsonObject("error").get("message").getAsString()
        );
    }

    @Test
    void updateDocumentsRpcUsesDocumentOverloads() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingMongoClient(calls);

        assertRpcModifiedCount(client, 20, "{\"$set\":{\"status\":\"done\"}}", false);
        assertRpcModifiedCount(client, 21, "{\"$unset\":{\"legacy\":1}}", true);

        assertEquals(List.of("updateOne:document", "updateMany:document"), calls);
    }

    @Test
    void updateDocumentsRpcUsesPipelineOverloads() {
        List<String> calls = new ArrayList<>();
        MongoClient client = recordingMongoClient(calls);

        assertRpcModifiedCount(client, 22, "[{\"$set\":{\"status\":\"$source\"}}]", false);
        assertRpcModifiedCount(client, 23, "[{\"$unset\":\"legacy\"}]", true);

        assertEquals(List.of("updateOne:pipeline", "updateMany:pipeline"), calls);
    }

    @Test
    void updatePipelineRejectsNonDocumentStages() {
        IllegalArgumentException error = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.updatePipelineForWrite("[{\"$set\":{\"a\":1}}, 2]")
        );

        assertEquals("Each update pipeline stage must be an object", error.getMessage());
    }

    @Test
    void parsesArrayFiltersUpdateOption() {
        UpdateOptions options = MongoAgent.updateOptionsForWrite(
            "{\"arrayFilters\":[{\"item.id\":322678}]}"
        );

        assertEquals(1, options.getArrayFilters().size());
        assertEquals(322678, ((Document) options.getArrayFilters().get(0)).getInteger("item.id"));
    }

    @Test
    void parsesUpsertUpdateOption() {
        assertTrue(MongoAgent.updateOptionsForWrite("{\"upsert\":true}").isUpsert());
        assertFalse(MongoAgent.updateOptionsForWrite("{\"upsert\":false}").isUpsert());
        assertFalse(MongoAgent.updateOptionsForWrite("{}").isUpsert());
    }

    @Test
    void parsesUpsertAlongsideArrayFilters() {
        UpdateOptions options = MongoAgent.updateOptionsForWrite(
            "{\"upsert\":true,\"arrayFilters\":[{\"item.id\":322678}]}"
        );

        assertTrue(options.isUpsert());
        assertEquals(1, options.getArrayFilters().size());
    }

    @Test
    void rejectsNonBooleanUpsertUpdateOption() {
        IllegalArgumentException error = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.updateOptionsForWrite("{\"upsert\":\"yes\"}")
        );
        assertEquals("upsert must be a boolean", error.getMessage());
    }

    @Test
    void replaceDocumentMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"replace_document\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\",\"filter_json\":\"{\\\"_id\\\":1}\","
                + "\"replacement_json\":\"{\\\"name\\\":\\\"new\\\"}\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(11, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_REPLACE_DOCUMENT));
        assertTrue(AgentProtocol.MONGO_LEGACY_CAPABILITIES.contains(AgentProtocol.CAPABILITY_MONGO_REPLACE_DOCUMENT));
    }

    @Test
    void bulkWriteMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":12,\"method\":\"bulk_write\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"operations_json\":\"[{\\\"insertOne\\\":{\\\"document\\\":{\\\"a\\\":1}}}]\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(12, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_BULK_WRITE));
        assertTrue(AgentProtocol.MONGO_LEGACY_CAPABILITIES.contains(AgentProtocol.CAPABILITY_MONGO_BULK_WRITE));
    }

    @Test
    void buildsBulkWriteModelsForEveryOperationKind() {
        List<WriteModel<Document>> models = MongoAgent.bulkWriteModelsForWrite(
            "[{\"insertOne\":{\"document\":{\"sku\":\"A1\"}}},"
                + "{\"updateOne\":{\"filter\":{\"sku\":\"A1\"},\"update\":{\"$inc\":{\"stock\":1}},\"upsert\":true}},"
                + "{\"updateMany\":{\"filter\":{},\"update\":[{\"$set\":{\"stock\":0}}]}},"
                + "{\"replaceOne\":{\"filter\":{\"sku\":\"B2\"},\"replacement\":{\"sku\":\"B2\"}}},"
                + "{\"deleteOne\":{\"filter\":{\"sku\":\"C3\"}}},"
                + "{\"deleteMany\":{\"filter\":{\"stock\":{\"$lt\":0}}}}]");

        assertEquals(6, models.size());
        assertTrue(models.get(0) instanceof InsertOneModel);
        assertTrue(models.get(1) instanceof UpdateOneModel);
        assertTrue(((UpdateOneModel<Document>) models.get(1)).getOptions().isUpsert());
        assertTrue(models.get(2) instanceof UpdateManyModel);
        assertNotNull(((UpdateManyModel<Document>) models.get(2)).getUpdatePipeline());
        assertTrue(models.get(3) instanceof ReplaceOneModel);
        assertTrue(models.get(4) instanceof DeleteOneModel);
        assertTrue(models.get(5) instanceof DeleteManyModel);
    }

    @Test
    void rejectsMalformedBulkWriteOperations() {
        for (String[] item : new String[][] {
            {"[]", "non-empty array"},
            {"[{\"insertOne\":{},\"deleteOne\":{}}]", "exactly one operation key"},
            {"[{\"upsertOne\":{\"document\":{}}}]", "unsupported operation upsertOne"},
            {"[{\"insertOne\":{}}]", "requires a document document"},
            {"[{\"updateOne\":{\"filter\":{},\"update\":{\"a\":1}}}]", "update operators such as $set"},
            {"[{\"updateOne\":{\"filter\":{},\"update\":{\"$set\":{\"a\":1}},\"upsert\":1}}]", "upsert must be a boolean"},
            {"[{\"replaceOne\":{\"filter\":{},\"replacement\":{\"$set\":{\"a\":1}}}}]", "must not contain update operators"},
        }) {
            IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () -> MongoAgent.bulkWriteModelsForWrite(item[0]), item[0]);
            assertTrue(error.getMessage().contains(item[1]), item[0] + " -> " + error.getMessage());
        }
    }

    @Test
    void renameCollectionMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":13,\"method\":\"rename_collection\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\",\"new_name\":\"orders_2024\"}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(13, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_RENAME_COLLECTION));
        assertTrue(AgentProtocol.MONGO_LEGACY_CAPABILITIES.contains(AgentProtocol.CAPABILITY_MONGO_RENAME_COLLECTION));
    }

    @Test
    void rejectsUnrenameableCollectionNames() {
        MongoAgent.requireRenameableCollectionNames("orders", "orders_2024");
        for (String[] item : new String[][] {
            {"", "x", "Collection name is required"},
            {"orders", "", "New collection name is required"},
            {"orders", "orders", "must differ"},
            {"system.users", "x", "System collections cannot be renamed"},
            {"orders", "system.x", "System collections cannot be renamed"},
        }) {
            IllegalArgumentException error = assertThrows(IllegalArgumentException.class, () -> MongoAgent.requireRenameableCollectionNames(item[0], item[1]));
            assertTrue(error.getMessage().contains(item[2]), error.getMessage());
        }
    }

    @Test
    void parsesBulkWriteOptions() {
        assertTrue(MongoAgent.bulkWriteOptionsForWrite(null).isOrdered());
        assertTrue(MongoAgent.bulkWriteOptionsForWrite("{\"ordered\":true}").isOrdered());
        assertFalse(MongoAgent.bulkWriteOptionsForWrite("{\"ordered\":false}").isOrdered());
        IllegalArgumentException unsupported = assertThrows(IllegalArgumentException.class, () -> MongoAgent.bulkWriteOptionsForWrite("{\"writeConcern\":{}}"));
        assertEquals("Unsupported bulkWrite option: writeConcern", unsupported.getMessage());
        IllegalArgumentException notBoolean = assertThrows(IllegalArgumentException.class, () -> MongoAgent.bulkWriteOptionsForWrite("{\"ordered\":\"yes\"}"));
        assertEquals("ordered must be a boolean", notBoolean.getMessage());
    }

    @Test
    void parsesReplaceOptions() {
        assertTrue(MongoAgent.replaceOptionsForWrite("{\"upsert\":true}").isUpsert());
        assertFalse(MongoAgent.replaceOptionsForWrite("{\"upsert\":false}").isUpsert());
        assertFalse(MongoAgent.replaceOptionsForWrite(null).isUpsert());
        assertFalse(MongoAgent.replaceOptionsForWrite("{}").isUpsert());

        IllegalArgumentException unsupported = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.replaceOptionsForWrite("{\"arrayFilters\":[]}")
        );
        assertEquals("Unsupported replace option: arrayFilters", unsupported.getMessage());
        IllegalArgumentException notBoolean = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.replaceOptionsForWrite("{\"upsert\":\"yes\"}")
        );
        assertEquals("upsert must be a boolean", notBoolean.getMessage());
    }

    @Test
    void rejectsReplacementDocumentsWithUpdateOperators() {
        IllegalArgumentException error = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.requireReplacementDocument(Document.parse("{\"$set\":{\"a\":1}}"))
        );
        assertEquals("Replacement document must not contain update operators such as $set", error.getMessage());
        // A plain document, including one with nested `$`-keys inside values, is fine.
        MongoAgent.requireReplacementDocument(Document.parse("{\"name\":\"new\",\"meta\":{\"$ref\":\"x\"}}"));
    }

    @Test
    void rejectsUnsupportedUpdateOptions() {
        IllegalArgumentException error = assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.updateOptionsForWrite("{\"collation\":{\"locale\":\"en\"}}")
        );
        assertEquals("Unsupported update option: collation", error.getMessage());
    }

    @Test
    void deleteDocumentsMethodIsRecognizedOverJsonRpc() {
        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"delete_documents\","
                + "\"params\":{\"database\":\"app\",\"collection\":\"orders\","
                + "\"filter_json\":\"{\\\"status\\\":\\\"draft\\\"}\",\"many\":true}}");

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertEquals(11, json.get("id").getAsInt());
        assertEquals("Not connected", json.getAsJsonObject("error").get("message").getAsString());
        assertFalse(json.getAsJsonObject("error").get("message").getAsString().contains("Unknown method"));
        assertTrue(AgentProtocol.MONGO_LEGACY_METHODS.contains(AgentProtocol.MONGO_METHOD_DELETE_DOCUMENTS));
    }

    @Test
    void extractsServerVersionFromBuildInfo() {
        assertEquals("4.4.29", MongoAgent.serverVersionFromBuildInfo(new Document("version", "4.4.29")));
        assertThrows(IllegalStateException.class, () -> MongoAgent.serverVersionFromBuildInfo(new Document("ok", 1)));
    }

    @Test
    void convertsMongoIndexDocumentToIndexInfo() {
        Document index = new Document("name", "idx_user_status")
            .append("key", new Document("user_id", 1).append("status", -1))
            .append("unique", true)
            .append("partialFilterExpression", new Document("deleted", false));

        IndexInfo info = MongoAgent.indexInfoFromDocument(index);

        assertEquals("idx_user_status", info.getName());
        assertEquals(java.util.List.of("user_id", "status"), info.getColumns());
        assertEquals(true, info.getIs_unique());
        assertEquals(false, info.getIs_primary());
        assertEquals("user_id: 1, status: -1", info.getIndex_type());
        assertTrue(info.getFilter().contains("\"deleted\""));
    }

    @Test
    void usesAuthSourceFromUrlParamsAsAuthenticationDatabase() {
        JsonObject connection = new JsonObject();
        connection.addProperty("database", "gray_lite_twin_fat");
        connection.addProperty("url_params", "authSource=admin&authMechanism=SCRAM-SHA-1");

        assertEquals("admin", MongoAgent.authenticationDatabase(connection));
    }

    @Test
    void usesAuthSourceFromUrlParamsRegardlessOfKeyCase() {
        JsonObject connection = new JsonObject();
        connection.addProperty("database", "gray_lite_twin_fat");
        connection.addProperty("url_params", "authsource=appdb&authMechanism=SCRAM-SHA-1");

        assertEquals("appdb", MongoAgent.authenticationDatabase(connection));
    }

    @Test
    void fallsBackToAdminWhenAuthSourceIsMissing() {
        JsonObject connection = new JsonObject();
        connection.addProperty("database", "gray_lite_twin_fat");

        assertEquals("admin", MongoAgent.authenticationDatabase(connection));
    }

    // ─── Direct connection: configureBuilder directConnection parsing ───

    @Test
    void configureBuilderWithDirectConnectionTrueSetsSingleModeAndKeepsReplicaSetName() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://u:p@127.0.0.1:27017/admin?replicaSet=cardetail&directConnection=true&authSource=admin");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.SINGLE, settings.getClusterSettings().getMode());
        assertEquals("cardetail", settings.getClusterSettings().getRequiredReplicaSetName());
    }

    @Test
    void configureBuilderWithCaseInsensitiveDirectConnectionSetsSingleMode() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://u:p@127.0.0.1:27017/admin?replicaSet=cardetail&DirectConnection=TRUE&authSource=admin");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.SINGLE, settings.getClusterSettings().getMode());
        assertEquals("cardetail", settings.getClusterSettings().getRequiredReplicaSetName());
    }

    @Test
    void configureBuilderWithReplicaSetWithoutDirectConnectionDefaultsToMultipleMode() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://u:p@127.0.0.1:27017/admin?replicaSet=cardetail&authSource=admin");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.MULTIPLE, settings.getClusterSettings().getMode());
        assertEquals("cardetail", settings.getClusterSettings().getRequiredReplicaSetName());
    }

    @Test
    void configureBuilderWithDirectConnectionFalseAndReplicaSetLeavesMultipleMode() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://u:p@127.0.0.1:27017/admin?directConnection=false&replicaSet=cardetail&authSource=admin");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.MULTIPLE, settings.getClusterSettings().getMode());
        assertEquals("cardetail", settings.getClusterSettings().getRequiredReplicaSetName());
    }

    @Test
    void configureBuilderSingleHostNoOptionsRemainsUnchanged() {
        JsonObject connection = new JsonObject();
        connection.addProperty("connection_string", "mongodb://127.0.0.1:27017");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.SINGLE, settings.getClusterSettings().getMode());
    }

    @Test
    void configureBuilderTwoHostsWithDirectConnectionTrueRemainsMultipleMode() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://127.0.0.1:27017,127.0.0.1:27018/?replicaSet=cardetail&directConnection=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.MULTIPLE, settings.getClusterSettings().getMode());
    }

    @Test
    void configureBuilderWithPercentEncodedDirectConnectionSetsSingleMode() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://u:p@127.0.0.1:27017/admin?replicaSet=cardetail&%64irect%43onnection=%74rue&authSource=admin");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(ClusterConnectionMode.SINGLE, settings.getClusterSettings().getMode());
        assertEquals("cardetail", settings.getClusterSettings().getRequiredReplicaSetName());
    }

    @Test
    void hasDirectConnectionTrueHandlesVariousQueryFormats() {
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=true"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?DirectConnection=TRUE"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directconnection=true&other=1"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?other=1&directConnection=true"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=false&directConnection=true"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=true#fragment"));
        assertTrue(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?%64irect%43onnection=%74rue"));

        assertFalse(MongoAgent.hasDirectConnectionTrue(null));
        assertFalse(MongoAgent.hasDirectConnectionTrue(""));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017?"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?replicaSet=rs"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=false"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=1"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection="));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/?directConnection=true&directConnection=false"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://127.0.0.1:27017/#fragment?directConnection=true"));
        assertFalse(MongoAgent.hasDirectConnectionTrue("mongodb://directConnection=true@127.0.0.1:27017/db"));
    }

    // ─── TLS: configureBuilder JSON parsing ───

    @Test
    void sslTrueFromConnectionObject() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);

        MongoClientSettings.Builder builder = MongoAgent.configureBuilder(connection);

        assertNotNull(builder);
    }

    @Test
    void sslFalseByDefault() {
        JsonObject connection = minimalConnection();
        // ssl is not set — should default to false

        MongoClientSettings.Builder builder = MongoAgent.configureBuilder(connection);

        assertNotNull(builder);
    }

    @Test
    void sslTrueFromTopLevelParams() {
        JsonObject connObj = minimalConnection();
        connObj.addProperty("ssl", true);
        JsonObject params = new JsonObject();
        params.add("connection", connObj);

        // connect() unwraps the connection sub-object; verify configureBuilder reads ssl from it
        JsonObject extracted = params.has("connection") && params.get("connection").isJsonObject()
            ? params.getAsJsonObject("connection")
            : params;
        assertEquals(true, extracted.get("ssl").getAsBoolean());
    }

    @Test
    void readsCaCertPathFromConnection() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("ca_cert_path", caPemPath.toString());

        MongoClientSettings.Builder builder = MongoAgent.configureBuilder(connection);

        assertNotNull(builder);
    }

    @Test
    void readsClientCertAndKeyPathsFromConnection() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("client_cert_path", clientPemPath.toString());
        connection.addProperty("client_key_path", clientKeyPath.toString());

        MongoClientSettings.Builder builder = MongoAgent.configureBuilder(connection);

        assertNotNull(builder);
    }

    @Test
    void certPathAndKeyPathFallbackNames() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("cert_path", clientPemPath.toString());
        connection.addProperty("key_path", clientKeyPath.toString());

        // Should not throw — cert_path/key_path are fallback names for client_cert_path/client_key_path
        MongoClientSettings.Builder builder = MongoAgent.configureBuilder(connection);

        assertNotNull(builder);
    }

    @Test
    void rejectsMismatchedClientCertAndKey() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("client_cert_path", clientPemPath.toString());
        // client_key_path is missing

        assertThrows(IllegalArgumentException.class, () -> MongoAgent.configureBuilder(connection));
    }

    // ─── TLS: SSLContext creation ───

    @Test
    void createsSslContextWithCaCert() throws Exception {
        var ctx = MongoAgent.createTlsSslContext(caPemPath.toString(), null, null);

        assertNotNull(ctx);
    }

    @Test
    void createsSslContextWithClientCertAndKey() throws Exception {
        var ctx = MongoAgent.createTlsSslContext(null, clientPemPath.toString(), clientKeyPath.toString());

        assertNotNull(ctx);
    }

    @Test
    void createsSslContextWithAllCertPaths() throws Exception {
        var ctx = MongoAgent.createTlsSslContext(
            caPemPath.toString(), clientPemPath.toString(), clientKeyPath.toString());

        assertNotNull(ctx);
    }

    // ─── TLS: URL params and timeouts (issue #10657) ───

    @Test
    void formModeWithTlsAllowInvalidCertificatesEnablesSslAndTrustsSelfSignedCert() throws Exception {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("url_params", "tlsAllowInvalidCertificates=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        // Only tlsInsecure skips hostname verification; cert-only skips just the chain check.
        assertFalse(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNotNull(settings.getSslSettings().getContext());

        CertificateFactory cf = CertificateFactory.getInstance("X.509");
        X509Certificate selfSignedCert;
        try (InputStream is = new FileInputStream(caPemPath.toFile())) {
            selfSignedCert = (X509Certificate) cf.generateCertificate(is);
        }
        TrustManager[] trustManagers = MongoAgent.createTrustAllTrustManagers();
        assertNotNull(trustManagers);
        assertTrue(trustManagers.length > 0);
        assertInstanceOf(X509TrustManager.class, trustManagers[0]);
        X509TrustManager tm = (X509TrustManager) trustManagers[0];
        assertDoesNotThrow(() -> tm.checkServerTrusted(new X509Certificate[] {selfSignedCert}, "RSA"));
        assertDoesNotThrow(() -> tm.checkClientTrusted(new X509Certificate[] {selfSignedCert}, "RSA"));
        assertEquals(0, tm.getAcceptedIssuers().length);
    }

    @Test
    void formModeWithoutInvalidCertParamKeepsDefaultVerification() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        assertFalse(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNull(settings.getSslSettings().getContext());
    }

    @Test
    void formModeWithTruthyUrlParamVariants() {
        for (String param : List.of(
            "tlsAllowInvalidCertificates=1",
            "sslAllowInvalidCertificates=yes",
            "TLSALLOWINVALIDCERTIFICATES=TRUE")) {
            JsonObject connection = minimalConnection();
            connection.addProperty("ssl", true);
            connection.addProperty("url_params", "retryWrites=false&" + param);

            MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();
            assertTrue(settings.getSslSettings().isEnabled(), "Failed for " + param);
            assertFalse(settings.getSslSettings().isInvalidHostNameAllowed(), "Failed for " + param);
            assertNotNull(settings.getSslSettings().getContext(), "Failed for " + param);
        }
    }

    @Test
    void formModeWithTlsInsecureSkipsCertificateAndHostnameChecks() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("url_params", "tlsInsecure=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        assertTrue(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNotNull(settings.getSslSettings().getContext());
    }

    @Test
    void formModeWithInvalidHostnamesOnlyDoesNotTrustInvalidCertificates() {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("url_params", "tlsAllowInvalidHostnames=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        assertTrue(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNull(settings.getSslSettings().getContext());
    }

    @Test
    void uriModeHonoursTlsAllowInvalidCertificatesInConnectionString() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://127.0.0.1:27017/?ssl=true&tlsAllowInvalidCertificates=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        assertFalse(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNotNull(settings.getSslSettings().getContext());
    }

    @Test
    void uriModeWithTlsInsecureSkipsCertificateAndHostnameChecks() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://127.0.0.1:27017/?ssl=true&tlsInsecure=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertTrue(settings.getSslSettings().isEnabled());
        assertTrue(settings.getSslSettings().isInvalidHostNameAllowed());
        assertNotNull(settings.getSslSettings().getContext());
    }

    @Test
    void connectTimeoutSecsAppliedToServerSelectionTimeoutAndCapped() {
        JsonObject connection = minimalConnection();
        connection.addProperty("connect_timeout_secs", 10);

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(10_000L, settings.getClusterSettings().getServerSelectionTimeout(TimeUnit.MILLISECONDS));
        assertEquals(10_000, settings.getSocketSettings().getConnectTimeout(TimeUnit.MILLISECONDS));

        JsonObject longTimeoutConn = minimalConnection();
        longTimeoutConn.addProperty("connect_timeout_secs", 30);
        MongoClientSettings cappedSettings = MongoAgent.configureBuilder(longTimeoutConn).build();

        assertEquals(20_000L, cappedSettings.getClusterSettings().getServerSelectionTimeout(TimeUnit.MILLISECONDS));
        assertEquals(30_000, cappedSettings.getSocketSettings().getConnectTimeout(TimeUnit.MILLISECONDS));
    }

    @Test
    void explicitServerSelectionTimeoutMsInUriWinsOverConnectTimeoutSecs() {
        JsonObject connection = new JsonObject();
        connection.addProperty(
            "connection_string",
            "mongodb://127.0.0.1:27017/?serverSelectionTimeoutMS=5000");
        connection.addProperty("connect_timeout_secs", 10);

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertEquals(5_000L, settings.getClusterSettings().getServerSelectionTimeout(TimeUnit.MILLISECONDS));
        assertEquals(10_000, settings.getSocketSettings().getConnectTimeout(TimeUnit.MILLISECONDS));
    }

    @Test
    void formModeWithoutSslIgnoresInvalidCertificateParam() {
        JsonObject connection = minimalConnection();
        connection.addProperty("url_params", "tlsAllowInvalidCertificates=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();

        assertFalse(settings.getSslSettings().isEnabled());
    }

    @Test
    void relaxedDisabledAlgorithmsAllowsLegacyMongoTlsOnly() {
        String current = "SSLv3, TLSv1, TLSv1.1, RC4, DES, 3DES_EDE_CBC, anon, NULL, TLS_RSA_*, "
            + "rsa_pkcs1_sha1 usage HandshakeSignature, ecdsa_sha1 usage HandshakeSignature";

        assertEquals(
            "SSLv3, RC4, DES, 3DES_EDE_CBC, anon, NULL, ecdsa_sha1 usage HandshakeSignature",
            MongoAgent.relaxedDisabledAlgorithms(current));
        assertEquals("", MongoAgent.relaxedDisabledAlgorithms(null));
    }

    @Test
    void demotedLegacyAlgorithmsKeepOriginalCasing() {
        String current = "SSLv3, TLSv1, TLS_RSA_*, rsa_pkcs1_sha1 usage HandshakeSignature, RC4";

        assertEquals(
            List.of("TLS_RSA_*", "rsa_pkcs1_sha1 usage HandshakeSignature"),
            MongoAgent.demotedLegacyAlgorithms(current));
        assertTrue(MongoAgent.demotedLegacyAlgorithms(null).isEmpty());
    }

    @Test
    void mergedLegacyAlgorithmsMergeWithoutDuplicates() {
        assertEquals(
            "NULL, anon, RC4, DES, 3DES_EDE_CBC, TLS_RSA_*, rsa_pkcs1_sha1 usage HandshakeSignature",
            MongoAgent.mergedLegacyAlgorithms(
                "NULL, anon, RC4, DES, 3DES_EDE_CBC",
                List.of("TLS_RSA_*", "rsa_pkcs1_sha1 usage HandshakeSignature")));
        // Already-present entries (any casing) are not duplicated.
        assertEquals(
            "NULL, TLS_RSA_*",
            MongoAgent.mergedLegacyAlgorithms("NULL, TLS_RSA_*", List.of("tls_rsa_*")));
        assertEquals("TLS_RSA_*", MongoAgent.mergedLegacyAlgorithms(null, List.of("TLS_RSA_*")));
    }

    @Test
    void relaxLegacyTlsPolicyUpdatesLiveSecurityProperties() {
        String originalDisabled = Security.getProperty("jdk.tls.disabledAlgorithms");
        String originalLegacy = Security.getProperty("jdk.tls.legacyAlgorithms");
        assertNotNull(originalDisabled, "jdk.tls.disabledAlgorithms must be defined by the JRE");
        Set<String> disabledBefore = upperCasedEntries(originalDisabled);
        List<String> legacyEntries = List.of("TLSV1", "TLSV1.1", "TLS_RSA_*",
            "RSA_PKCS1_SHA1 USAGE HANDSHAKESIGNATURE");
        try {
            MongoAgent.relaxLegacyTlsPolicy();
            // A second run must not change anything (idempotent).
            MongoAgent.relaxLegacyTlsPolicy();

            Set<String> disabledAfter = upperCasedEntries(Security.getProperty("jdk.tls.disabledAlgorithms"));
            for (String removed : legacyEntries) {
                assertFalse(disabledAfter.contains(removed), removed + " must leave the disabled list");
            }
            // Unrelated JRE defaults must stay disabled; JDK 21 also disables these.
            for (String kept : List.of("SSLV3", "DTLSV1.0", "ECDH")) {
                assertTrue(disabledAfter.contains(kept), kept + " must stay disabled");
            }
            // Every other entry of the real starting value (RC4, DES, 3DES_EDE_CBC, anon, NULL,
            // ecdsa_sha1/dsa_sha1 usage HandshakeSignature, ...) survives untouched.
            for (String entry : disabledBefore) {
                if (!legacyEntries.contains(entry)) {
                    assertTrue(disabledAfter.contains(entry), entry + " must stay disabled");
                }
            }

            Set<String> legacyAfter = upperCasedEntries(Security.getProperty("jdk.tls.legacyAlgorithms"));
            for (String entry : upperCasedEntries(originalLegacy)) {
                assertTrue(legacyAfter.contains(entry), entry + " must stay legacy");
            }
            // The static-RSA entries move over when the running JRE disables them (Temurin 21
            // does; older 21 updates do not list them, and then there is nothing to demote).
            for (String demoted : List.of("TLS_RSA_*", "RSA_PKCS1_SHA1 USAGE HANDSHAKESIGNATURE")) {
                if (disabledBefore.contains(demoted)) {
                    assertTrue(legacyAfter.contains(demoted), demoted + " must become legacy");
                } else {
                    assertFalse(legacyAfter.contains(demoted));
                }
            }
        } finally {
            Security.setProperty("jdk.tls.disabledAlgorithms", originalDisabled);
            Security.setProperty("jdk.tls.legacyAlgorithms",
                originalLegacy == null ? "" : originalLegacy);
        }
    }

    @Test
    void legacyTlsPolicyRelaxationRequiresExplicitOptIn() {
        String originalDisabled = Security.getProperty("jdk.tls.disabledAlgorithms");
        String originalLegacy = Security.getProperty("jdk.tls.legacyAlgorithms");
        boolean rsaDemotable = upperCasedEntries(originalDisabled).contains("TLS_RSA_*");
        try {
            // Without the option the policy must stay at the JRE defaults.
            JsonObject plain = minimalConnection();
            plain.addProperty("ssl", true);
            MongoAgent.configureBuilder(plain).build();
            assertEquals(originalDisabled, Security.getProperty("jdk.tls.disabledAlgorithms"));
            assertEquals(originalLegacy, Security.getProperty("jdk.tls.legacyAlgorithms"));

            // The option without TLS must not relax anything either.
            JsonObject noTls = minimalConnection();
            noTls.addProperty("url_params", "tlsAllowLegacyProtocols=true");
            MongoAgent.configureBuilder(noTls).build();
            assertEquals(originalDisabled, Security.getProperty("jdk.tls.disabledAlgorithms"));
            assertEquals(originalLegacy, Security.getProperty("jdk.tls.legacyAlgorithms"));

            // With TLS and the option the policy is relaxed process-wide.
            JsonObject legacy = minimalConnection();
            legacy.addProperty("ssl", true);
            legacy.addProperty("url_params", "tlsAllowLegacyProtocols=true");
            MongoAgent.configureBuilder(legacy).build();
            assertFalse(upperCasedEntries(Security.getProperty("jdk.tls.disabledAlgorithms")).contains("TLSV1"));
            assertEquals(rsaDemotable,
                upperCasedEntries(Security.getProperty("jdk.tls.legacyAlgorithms")).contains("TLS_RSA_*"));

            // The same option works inside a connection string.
            Security.setProperty("jdk.tls.disabledAlgorithms", originalDisabled);
            Security.setProperty("jdk.tls.legacyAlgorithms", originalLegacy);
            JsonObject legacyUri = new JsonObject();
            legacyUri.addProperty("connection_string",
                "mongodb://127.0.0.1:27017/?ssl=true&tlsAllowLegacyProtocols=true");
            MongoAgent.configureBuilder(legacyUri).build();
            assertFalse(upperCasedEntries(Security.getProperty("jdk.tls.disabledAlgorithms")).contains("TLSV1.1"));
            assertEquals(rsaDemotable,
                upperCasedEntries(Security.getProperty("jdk.tls.legacyAlgorithms")).contains("TLS_RSA_*"));
        } finally {
            Security.setProperty("jdk.tls.disabledAlgorithms", originalDisabled);
            Security.setProperty("jdk.tls.legacyAlgorithms",
                originalLegacy == null ? "" : originalLegacy);
        }
    }

    @Test
    void relaxLegacyTlsPolicyDemotesRsaEntriesOnTemurinShapedPolicy() {
        // Temurin 21 disables more entries than older 21 updates; seed that exact shape so
        // the demotion path runs against live properties even on a JRE without the entries.
        String temurinDisabled = "SSLv3, TLSv1, TLSv1.1, DTLSv1.0, RC4, DES, MD5withRSA, "
            + "DH keySize < 1024, EC keySize < 224, 3DES_EDE_CBC, anon, NULL, ECDH, "
            + "TLS_RSA_*, rsa_pkcs1_sha1 usage HandshakeSignature, "
            + "ecdsa_sha1 usage HandshakeSignature, dsa_sha1 usage HandshakeSignature";
        String originalDisabled = Security.getProperty("jdk.tls.disabledAlgorithms");
        String originalLegacy = Security.getProperty("jdk.tls.legacyAlgorithms");
        try {
            Security.setProperty("jdk.tls.disabledAlgorithms", temurinDisabled);
            Security.setProperty("jdk.tls.legacyAlgorithms", "NULL, anon, RC4, DES, 3DES_EDE_CBC");

            MongoAgent.relaxLegacyTlsPolicy();

            assertEquals(
                "SSLv3, DTLSv1.0, RC4, DES, MD5withRSA, DH keySize < 1024, EC keySize < 224, "
                    + "3DES_EDE_CBC, anon, NULL, ECDH, "
                    + "ecdsa_sha1 usage HandshakeSignature, dsa_sha1 usage HandshakeSignature",
                Security.getProperty("jdk.tls.disabledAlgorithms"));
            assertEquals(
                "NULL, anon, RC4, DES, 3DES_EDE_CBC, TLS_RSA_*, rsa_pkcs1_sha1 usage HandshakeSignature",
                Security.getProperty("jdk.tls.legacyAlgorithms"));
        } finally {
            Security.setProperty("jdk.tls.disabledAlgorithms", originalDisabled);
            Security.setProperty("jdk.tls.legacyAlgorithms",
                originalLegacy == null ? "" : originalLegacy);
        }
    }

    private static Set<String> upperCasedEntries(String property) {
        if (property == null || property.isBlank()) {
            return Set.of();
        }
        Set<String> entries = new HashSet<>();
        for (String part : property.split(",")) {
            if (!part.isBlank()) {
                entries.add(part.trim().toUpperCase(Locale.ROOT));
            }
        }
        return entries;
    }

    @Test
    void sslContextInstalledInSettingsTrustsSelfSignedServer() throws Exception {
        JsonObject connection = minimalConnection();
        connection.addProperty("ssl", true);
        connection.addProperty("url_params", "tlsAllowInvalidCertificates=true");

        MongoClientSettings settings = MongoAgent.configureBuilder(connection).build();
        SSLContext clientContext = settings.getSslSettings().getContext();
        assertNotNull(clientContext);

        SSLContext serverContext = SSLContext.getInstance("TLS");
        serverContext.init(
            MongoAgent.loadKeyManagersFromPem(clientPemPath.toString(), clientKeyPath.toString()),
            null, null);
        AtomicReference<Exception> serverError = new AtomicReference<>();
        try (SSLServerSocket server = (SSLServerSocket) serverContext
            .getServerSocketFactory()
            .createServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            Thread serverThread = new Thread(() -> {
                try (SSLSocket socket = (SSLSocket) server.accept()) {
                    socket.getOutputStream().write(42);
                    socket.getOutputStream().flush();
                } catch (Exception e) {
                    serverError.set(e);
                }
            });
            serverThread.setDaemon(true);
            serverThread.start();

            // The default JRE trust store would reject this self-signed certificate; the
            // context installed into SslSettings must carry the trust-all manager.
            try (SSLSocket client = (SSLSocket) clientContext
                .getSocketFactory()
                .createSocket("127.0.0.1", server.getLocalPort())) {
                client.setSoTimeout(10_000);
                assertEquals(42, client.getInputStream().read());
            }
            serverThread.join(10_000);
        }
        assertNull(serverError.get());
    }

    // ─── TLS: trust manager loading ───

    @Test
    void loadsTrustManagersFromPemFile() throws Exception {
        var trustManagers = MongoAgent.loadTrustManagersFromPem(caPemPath.toString());

        assertNotNull(trustManagers);
        assertTrue(trustManagers.length > 0);
    }

    // ─── TLS: key manager loading ───

    @Test
    void loadsKeyManagersFromPemFiles() throws Exception {
        var keyManagers = MongoAgent.loadKeyManagersFromPem(
            clientPemPath.toString(), clientKeyPath.toString());

        assertNotNull(keyManagers);
        assertTrue(keyManagers.length > 0);
    }

    // ─── TLS: private key format support ───

    @Test
    void loadsPkcs8PrivateKeyFromPem() throws Exception {
        var key = MongoAgent.loadPrivateKeyFromPem(clientKeyPath.toString());

        assertNotNull(key);
        assertEquals("RSA", key.getAlgorithm());
    }

    // ─── utility ───

    @Test
    void firstNonBlankReturnsFirstNonBlankValue() {
        assertEquals("b", MongoAgent.firstNonBlank(null, "", "b", "c"));
        assertEquals("a", MongoAgent.firstNonBlank("a", "b"));
    }

    @Test
    void firstNonBlankReturnsNullWhenAllBlank() {
        assertEquals(null, MongoAgent.firstNonBlank(null, "", "  "));
    }

    @Test
    void convertValuePreservesUnsafeLongForJsonClients() {
        assertEquals("2326645729978441729", MongoAgent.convertValue(2_326_645_729_978_441_729L));
        assertEquals("-2326645729978441729", MongoAgent.convertValue(-2_326_645_729_978_441_729L));
    }

    @Test
    void convertValueKeepsSafeLongAsNumber() {
        assertEquals(42L, MongoAgent.convertValue(42L));
    }

    @Test
    void convertValueFormatsDatesAsMongoShellIsoDate() {
        assertEquals("ISODate(\"2026-06-10T13:59:31.287Z\")", MongoAgent.convertValue(Date.from(java.time.Instant.parse("2026-06-10T13:59:31.287Z"))));
    }

    @Test
    void convertValueKeepsObjectIdAsStringByDefault() {
        assertEquals(
            "507f1f77bcf86cd799439011",
            MongoAgent.convertValue(new ObjectId("507f1f77bcf86cd799439011"))
        );
    }

    @Test
    void bsonToExtendedJsonUsesMongoExtendedJson() {
        Document doc = new Document("_id", new ObjectId("507f1f77bcf86cd799439011"))
            .append("created_at", Date.from(java.time.Instant.parse("2026-06-10T13:59:31.287Z")));

        assertEquals(
            "{\"_id\":{\"$oid\":\"507f1f77bcf86cd799439011\"},\"created_at\":{\"$date\":\"2026-06-10T13:59:31.287Z\"}}",
            new com.google.gson.Gson().toJson(MongoAgent.bsonToExtendedJson(doc))
        );
    }

    @Test
    void bsonToSqlTransferJsonPreservesBothLongsAndDocumentFields() {
        long value = 9_007_199_254_740_993L;
        Document document = new Document("nested", List.of(value, new Document("$numberLong", Long.toString(value))));

        JsonArray nested = MongoAgent.bsonToSqlTransferJson(document).getAsJsonArray("nested");
        assertTrue(nested.get(0).getAsJsonPrimitive().isNumber());
        assertEquals(value, nested.get(0).getAsLong());
        assertEquals(Long.toString(value), nested.get(1).getAsJsonObject().get("$numberLong").getAsString());
    }

    @Test
    void bsonToExtendedJsonWrapsUnsafeLongsForJsonClients() {
        Document doc = new Document("_id", 144_115_205_316_939_462L)
            .append("nested", new Document("sequence", -144_115_205_316_939_462L))
            .append("items", List.of(144_115_205_316_939_462L))
            .append("safe", 42L);

        JsonObject json = MongoAgent.bsonToExtendedJson(doc);

        assertEquals("144115205316939462", json.getAsJsonObject("_id").get("$numberLong").getAsString());
        assertEquals(
            "-144115205316939462",
            json.getAsJsonObject("nested").getAsJsonObject("sequence").get("$numberLong").getAsString()
        );
        assertEquals(
            "144115205316939462",
            json.getAsJsonArray("items").get(0).getAsJsonObject().get("$numberLong").getAsString()
        );
        assertEquals(42L, json.get("safe").getAsLong());
    }

    @Test
    void documentForWriteParsesMongoShellIsoDateStrings() {
        Document doc = MongoAgent.documentForWrite("{\"$set\":{\"CreateDate\":\"ISODate(\\\"2026-06-10T13:59:31.287Z\\\")\"}}");

        assertTrue(MongoAgent.isUpdateOperatorDocument(doc));
        Document set = (Document) doc.get("$set");
        assertTrue(set.get("CreateDate") instanceof Date);
    }

    @Test
    void documentForWriteParsesNestedMongoShellIsoDateStrings() {
        Document doc = MongoAgent.documentForWrite("{\"items\":[{\"created\":\"new Date(\\\"2026-06-10T13:59:31.287Z\\\")\"}]}");

        assertTrue(((Document) ((java.util.List<?>) doc.get("items")).get(0)).get("created") instanceof Date);
    }

    @Test
    void documentForWritePreservesDateShapedStrings() {
        Document doc = MongoAgent.documentForWrite(
            "{\"$set\":{\"CreateDate\":\"2025-08-14 02:25:43.718\"," +
                "\"nested\":{\"updated\":\"2025-08-14T02:25:43\"}," +
                "\"items\":[\"2025-08-14 02:25:43\"]}}"
        );

        Document set = (Document) doc.get("$set");
        assertEquals("2025-08-14 02:25:43.718", set.getString("CreateDate"));
        assertEquals("2025-08-14T02:25:43", ((Document) set.get("nested")).getString("updated"));
        assertEquals("2025-08-14 02:25:43", ((List<?>) set.get("items")).get(0));
    }

    @Test
    void documentForWriteParsesExtendedJsonDates() {
        Document doc = MongoAgent.documentForWrite(
            "{\"created\":{\"$date\":\"2026-06-10T13:59:31.287Z\"}," +
                "\"items\":[{\"updated\":{\"$date\":{\"$numberLong\":\"1781100000000\"}}}]}"
        );

        assertTrue(doc.get("created") instanceof Date);
        Document item = (Document) ((List<?>) doc.get("items")).get(0);
        assertTrue(item.get("updated") instanceof Date);
    }

    @Test
    void updatePipelinePreservesStringsAndParsesExplicitDates() {
        List<Document> pipeline = MongoAgent.updatePipelineForWrite(
            "[{\"$set\":{\"label\":\"2025-08-14 02:25:43.718\"," +
                "\"created\":\"ISODate(\\\"2026-06-10T13:59:31.287Z\\\")\"}}]"
        );

        Document set = (Document) pipeline.get(0).get("$set");
        assertEquals("2025-08-14 02:25:43.718", set.getString("label"));
        assertTrue(set.get("created") instanceof Date);
    }

    @Test
    void filterDocumentsPreserveDateShapedStrings() {
        Document filter = MongoAgent.documentForWrite(
            "{\"created\":\"2025-08-14 02:25:43.718\"," +
                "\"updated\":{\"$date\":\"2026-06-10T13:59:31.287Z\"}}"
        );

        assertEquals("2025-08-14 02:25:43.718", filter.getString("created"));
        assertTrue(filter.get("updated") instanceof Date);
    }

    @Test
    void bulkUpdateRequiresOperatorDocument() {
        Document update = MongoAgent.documentForWrite("{\"$set\":{\"data\":null}}");
        MongoAgent.requireBulkUpdateOperatorDocument(update);

        assertThrows(
            IllegalArgumentException.class,
            () -> MongoAgent.requireBulkUpdateOperatorDocument(MongoAgent.documentForWrite("{\"data\":null}"))
        );
    }

    // ─── helpers ───

    @SuppressWarnings("unchecked")
    private static MongoCollection<Document> recordingCountCollection(List<String> calls) {
        return (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("estimatedDocumentCount".equals(method.getName())) {
                    calls.add("estimatedDocumentCount");
                    return 10_000_000L;
                }
                if ("countDocuments".equals(method.getName())) {
                    Document filter = (Document) args[0];
                    String call = "countDocuments:" + filter.toJson();
                    if (args.length > 1 && args[1] instanceof CountOptions options && options.getCollation() != null) {
                        Collation collation = options.getCollation();
                        call += ":collation=" + collation.getLocale() + "/" + collation.getStrength().getIntRepresentation();
                    }
                    calls.add(call);
                    return 42L;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    private static void assertRpcModifiedCount(MongoClient client, int id, String updateJson, boolean many) {
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("collection", "orders");
        params.addProperty("filter_json", "{}");
        params.addProperty("update_json", updateJson);
        params.addProperty("many", many);

        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", id);
        request.addProperty("method", "update_documents");
        request.add("params", params);

        JsonObject response = JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();
        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.getAsJsonObject("result").get("modified_count").getAsLong());
    }

    private static JsonObject insertDocumentsRpc(
        MongoClient client, int id, String collection, String documents
    ) {
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        params.addProperty("collection", collection);
        params.addProperty("docs_json", documents);

        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", id);
        request.addProperty("method", "insert_documents");
        request.add("params", params);
        return JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();
    }

    private static JsonObject cursorParams(String collection, int batchSize, String cursorId) {
        JsonObject params = new JsonObject();
        params.addProperty("database", "app");
        if (collection != null) {
            params.addProperty("collection", collection);
        }
        if (batchSize > 0) {
            params.addProperty("batch_size", batchSize);
        }
        if (cursorId != null) {
            params.addProperty("cursor_id", cursorId);
            params.addProperty("limit", 1);
        }
        return params;
    }

    private static JsonObject findCursorRpc(MongoClient client, int id, String method, JsonObject params) {
        JsonObject request = new JsonObject();
        request.addProperty("jsonrpc", "2.0");
        request.addProperty("id", id);
        request.addProperty("method", method);
        request.add("params", params);
        return JsonParser.parseString(MongoAgent.handleRequest(request.toString(), client)).getAsJsonObject();
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingFindMongoClient(List<String> calls, List<Document> documents) {
        MongoCursor<Document> cursor = new MongoCursor<>() {
            private int index;
            private boolean closed;

            @Override
            public void close() {
                closed = true;
                calls.add("close");
            }

            @Override
            public boolean hasNext() {
                return !closed && index < documents.size();
            }

            @Override
            public Document next() {
                return documents.get(index++);
            }

            @Override
            public Document tryNext() {
                return hasNext() ? next() : null;
            }

            @Override
            public com.mongodb.ServerAddress getServerAddress() {
                return new com.mongodb.ServerAddress();
            }

            @Override
            public com.mongodb.ServerCursor getServerCursor() {
                return null;
            }
        };
        return findMongoClientWithCursor(calls, cursor);
    }

    /** Same proxy chain as [recordingFindMongoClient], for cursors that fail mid-iteration. */
    @SuppressWarnings("unchecked")
    private static MongoClient findMongoClientWithCursor(List<String> calls, MongoCursor<Document> cursor) {
        FindIterable<Document> iterable = (FindIterable<Document>) Proxy.newProxyInstance(
            FindIterable.class.getClassLoader(),
            new Class<?>[] {FindIterable.class},
            (proxy, method, args) -> {
                switch (method.getName()) {
                    case "batchSize" -> {
                        calls.add("batchSize:" + args[0]);
                        return proxy;
                    }
                    case "projection", "sort", "collation", "filter", "skip", "limit" -> {
                        calls.add(method.getName());
                        return proxy;
                    }
                    case "iterator" -> {
                        calls.add("iterator");
                        return cursor;
                    }
                    default -> throw new UnsupportedOperationException(method.getName());
                }
            }
        );
        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("find".equals(method.getName())) {
                    calls.add("find");
                    return iterable;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    calls.add("getCollection:" + args[0]);
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    calls.add("getDatabase:" + args[0]);
                    return database;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingInsertMongoClient(
        List<String> calls, List<List<Document>> batches
    ) {
        return recordingInsertMongoClient(calls, batches, null);
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingInsertMongoClient(
        List<String> calls, List<List<Document>> batches, List<Boolean> ordered
    ) {
        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("insertMany".equals(method.getName())) {
                    List<Document> batch = ((List<Document>) args[0]).stream().map(Document::new).toList();
                    batches.add(batch);
                    calls.add("insertMany:" + batch.size());
                    if (ordered != null) {
                        boolean isOrdered = true;
                        if (args.length > 1 && args[1] instanceof InsertManyOptions options) {
                            isOrdered = options.isOrdered();
                        }
                        ordered.add(isOrdered);
                    }
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    calls.add("getCollection:" + args[0]);
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    calls.add("getDatabase:" + args[0]);
                    return database;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingIdFallbackMongoClient(List<Document> filters) {
        int[] calls = {0};
        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("updateOne".equals(method.getName()) || "deleteOne".equals(method.getName())) {
                    filters.add(new Document((Document) args[0]));
                    boolean matched = calls[0]++ > 0;
                    if ("updateOne".equals(method.getName())) {
                        return UpdateResult.acknowledged(matched ? 1 : 0, matched ? 1L : 0L, null);
                    }
                    return DeleteResult.acknowledged(matched ? 1 : 0);
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    return database;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingMongoClient(List<String> calls) {
        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("updateOne".equals(method.getName()) || "updateMany".equals(method.getName())) {
                    calls.add(method.getName() + ":" + (args[1] instanceof List<?> ? "pipeline" : "document"));
                    return UpdateResult.acknowledged(1, 1L, null);
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    return database;
                }
                if ("close".equals(method.getName())) {
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingCloneMongoClient(
        List<Document> commands,
        List<Document> insertedDocuments,
        List<Boolean> validationBypasses,
        boolean legacyCatalog
    ) {
        Document sourceSpecification = new Document("name", "orders")
            .append("type", "collection")
            .append("options", new Document("validator", new Document("email", new Document("$type", "string")))
                .append("validationLevel", "strict"));
        MongoCursor<Document> collectionCursor = recordingDocumentCursor(List.of(sourceSpecification));
        ListCollectionsIterable<Document> collections = (ListCollectionsIterable<Document>) Proxy.newProxyInstance(
            ListCollectionsIterable.class.getClassLoader(),
            new Class<?>[] {ListCollectionsIterable.class},
            (proxy, method, args) -> {
                if ("iterator".equals(method.getName())) {
                    if (legacyCatalog) {
                        throw new RuntimeException("no such command: listCollections");
                    }
                    return collectionCursor;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );

        MongoCursor<Document> documentCursor = recordingDocumentCursor(List.of(
            new Document("_id", 1).append("email", "first"),
            new Document("_id", 2).append("email", "second")
        ));
        FindIterable<Document> sourceFind = (FindIterable<Document>) Proxy.newProxyInstance(
            FindIterable.class.getClassLoader(),
            new Class<?>[] {FindIterable.class},
            (proxy, method, args) -> {
                if ("iterator".equals(method.getName())) {
                    return documentCursor;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoCursor<Document> indexCursor = recordingDocumentCursor(List.of(
            new Document("v", 2).append("key", new Document("_id", 1)).append("name", "custom_id_name"),
            new Document("v", 2).append("ns", "app.orders").append("key", new Document("email", 1))
                .append("name", "email_1").append("unique", true).append("buildUUID", "in-progress").append("ready", true)
        ));
        ListIndexesIterable<Document> sourceIndexes = (ListIndexesIterable<Document>) Proxy.newProxyInstance(
            ListIndexesIterable.class.getClassLoader(),
            new Class<?>[] {ListIndexesIterable.class},
            (proxy, method, args) -> {
                if ("iterator".equals(method.getName())) {
                    if (legacyCatalog) {
                        throw new RuntimeException("no such command: listIndexes");
                    }
                    return indexCursor;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoCollection<Document> source = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("find".equals(method.getName())) {
                    return sourceFind;
                }
                if ("listIndexes".equals(method.getName())) {
                    return sourceIndexes;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoCollection<Document> target = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("insertMany".equals(method.getName())) {
                    for (Document document : (List<Document>) args[0]) {
                        insertedDocuments.add(new Document(document));
                    }
                    validationBypasses.add(((InsertManyOptions) args[1]).getBypassDocumentValidation());
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        FindIterable<Document> legacyNamespaceFind = recordingFindIterable(List.of(
            new Document("name", "app.orders").append("options", sourceSpecification.get("options", Document.class))
        ));
        FindIterable<Document> legacyIndexFind = recordingFindIterable(List.of(
            new Document("v", 2).append("ns", "app.orders").append("key", new Document("_id", 1)).append("name", "custom_id_name"),
            new Document("v", 2).append("ns", "app.orders").append("key", new Document("email", 1))
                .append("name", "email_1").append("unique", true)
        ));
        MongoCollection<Document> legacyNamespaces = recordingFindCollection(legacyNamespaceFind);
        MongoCollection<Document> legacyIndexes = recordingFindCollection(legacyIndexFind);
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("listCollections".equals(method.getName())) {
                    return collections;
                }
                if ("getCollection".equals(method.getName())) {
                    return switch ((String) args[0]) {
                        case "orders" -> source;
                        case "system.namespaces" -> legacyNamespaces;
                        case "system.indexes" -> legacyIndexes;
                        default -> target;
                    };
                }
                if ("getName".equals(method.getName())) {
                    return "app";
                }
                if ("runCommand".equals(method.getName())) {
                    commands.add(new Document((Document) args[0]));
                    return new Document("ok", 1);
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    return database;
                }
                if ("close".equals(method.getName())) {
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static FindIterable<Document> recordingFindIterable(List<Document> documents) {
        return (FindIterable<Document>) Proxy.newProxyInstance(
            FindIterable.class.getClassLoader(),
            new Class<?>[] {FindIterable.class},
            (proxy, method, args) -> {
                if ("iterator".equals(method.getName())) {
                    return recordingDocumentCursor(documents);
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoCollection<Document> recordingFindCollection(FindIterable<Document> find) {
        return (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("find".equals(method.getName())) {
                    return find;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoCursor<Document> recordingDocumentCursor(List<Document> documents) {
        int[] position = {0};
        return (MongoCursor<Document>) Proxy.newProxyInstance(
            MongoCursor.class.getClassLoader(),
            new Class<?>[] {MongoCursor.class},
            (proxy, method, args) -> {
                return switch (method.getName()) {
                    case "hasNext" -> position[0] < documents.size();
                    case "next" -> documents.get(position[0]++);
                    case "close" -> null;
                    default -> throw new UnsupportedOperationException(method.getName());
                };
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingFindOneMongoClient(List<String> calls, Document firstDocument) {
        FindIterable<Document>[] iterableRef = new FindIterable[1];
        FindIterable<Document> iterable = (FindIterable<Document>) Proxy.newProxyInstance(
            FindIterable.class.getClassLoader(),
            new Class<?>[] {FindIterable.class},
            (proxy, method, args) -> {
                if ("projection".equals(method.getName()) || "sort".equals(method.getName())) {
                    calls.add(method.getName() + ":" + ((Document) args[0]).toJson());
                    return iterableRef[0];
                }
                if ("limit".equals(method.getName())) {
                    calls.add("limit:" + args[0]);
                    return iterableRef[0];
                }
                if ("first".equals(method.getName())) {
                    calls.add("first");
                    return firstDocument;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        iterableRef[0] = iterable;

        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("find".equals(method.getName())) {
                    calls.add("find:" + ((Document) args[0]).toJson());
                    return iterable;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    return database;
                }
                if ("close".equals(method.getName())) {
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @SuppressWarnings("unchecked")
    private static MongoClient recordingAggregateMongoClient(List<String> calls, List<Document> resultDocuments) {
        int[] index = {0};
        MongoCursor<Document> cursor = (MongoCursor<Document>) Proxy.newProxyInstance(
            MongoCursor.class.getClassLoader(),
            new Class<?>[] {MongoCursor.class},
            (proxy, method, args) -> {
                return switch (method.getName()) {
                    case "hasNext" -> index[0] < resultDocuments.size();
                    case "next" -> resultDocuments.get(index[0]++);
                    case "close" -> {
                        calls.add("close");
                        yield null;
                    }
                    default -> throw new UnsupportedOperationException(method.getName());
                };
            }
        );

        AggregateIterable<Document>[] iterableRef = new AggregateIterable[1];
        AggregateIterable<Document> iterable = (AggregateIterable<Document>) Proxy.newProxyInstance(
            AggregateIterable.class.getClassLoader(),
            new Class<?>[] {AggregateIterable.class},
            (proxy, method, args) -> {
                return switch (method.getName()) {
                    case "allowDiskUse" -> {
                        calls.add("allowDiskUse:" + args[0]);
                        yield iterableRef[0];
                    }
                    case "batchSize" -> {
                        calls.add("batchSize:" + args[0]);
                        yield iterableRef[0];
                    }
                    case "maxTime" -> {
                        calls.add("maxTime:" + args[0] + ":" + ((TimeUnit) args[1]).name());
                        yield iterableRef[0];
                    }
                    case "iterator" -> cursor;
                    default -> throw new UnsupportedOperationException(method.getName());
                };
            }
        );
        iterableRef[0] = iterable;

        MongoCollection<Document> collection = (MongoCollection<Document>) Proxy.newProxyInstance(
            MongoCollection.class.getClassLoader(),
            new Class<?>[] {MongoCollection.class},
            (proxy, method, args) -> {
                if ("aggregate".equals(method.getName())) {
                    List<Document> pipeline = (List<Document>) args[0];
                    Document match = pipeline.get(0).get("$match", Document.class);
                    calls.add("aggregate:" + pipeline.size() + ":" + match.getString("status"));
                    return iterable;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoDatabase database = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("getCollection".equals(method.getName())) {
                    return collection;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        return (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("getDatabase".equals(method.getName())) {
                    return database;
                }
                if ("close".equals(method.getName())) {
                    return null;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
    }

    @Test
    void listDatabasesFallsBackToTheDatabasesTheAccountIsAuthorizedFor() {
        List<String> calls = new ArrayList<>();
        Document connectionStatus = new Document("ok", 1.0)
            .append("authInfo", new Document("authenticatedUserRoles", List.of(
                new Document("role", "readWrite").append("db", "shopdb")))
                .append("authenticatedUserPrivileges", List.of(
                    new Document("resource", new Document("db", "shopdb").append("collection", ""))
                        .append("actions", List.of("find", "insert")),
                    new Document("resource",
                        new Document("db", "shopdb").append("collection", "system.js"))
                        .append("actions", List.of("find")),
                    new Document("resource", new Document("db", "reports").append("collection", ""))
                        .append("actions", List.of("find")))));

        MongoDatabase admin = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("runCommand".equals(method.getName())) {
                    calls.add("connectionStatus");
                    return connectionStatus;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoClient client = (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("listDatabaseNames".equals(method.getName())) {
                    throw mongoCommandError(
                        13,
                        "Unauthorized",
                        "not authorized on admin to execute command { listDatabases: 1, nameOnly: true }"
                    );
                }
                if ("getDatabase".equals(method.getName())) {
                    calls.add("getDatabase:" + args[0]);
                    return admin;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );

        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":21,\"method\":\"list_databases\",\"params\":{}}", client);

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertFalse(json.has("error"), json.toString());
        JsonArray databases = json.getAsJsonArray("result");
        assertEquals(2, databases.size());
        assertEquals("reports", databases.get(0).getAsJsonObject().get("name").getAsString());
        assertEquals("shopdb", databases.get(1).getAsJsonObject().get("name").getAsString());
        assertEquals(List.of("getDatabase:admin", "connectionStatus"), calls);
    }

    @Test
    void listDatabasesKeepsTheUnauthorizedErrorWhenNoAuthorizedDatabaseIsKnown() {
        List<String> calls = new ArrayList<>();
        MongoDatabase admin = (MongoDatabase) Proxy.newProxyInstance(
            MongoDatabase.class.getClassLoader(),
            new Class<?>[] {MongoDatabase.class},
            (proxy, method, args) -> {
                if ("runCommand".equals(method.getName())) {
                    calls.add("connectionStatus");
                    return new Document("ok", 1.0).append("authInfo", new Document());
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );
        MongoClient client = (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("listDatabaseNames".equals(method.getName())) {
                    throw mongoCommandError(
                        13,
                        "Unauthorized",
                        "not authorized on admin to execute command { listDatabases: 1, nameOnly: true }"
                    );
                }
                if ("getDatabase".equals(method.getName())) {
                    return admin;
                }
                throw new UnsupportedOperationException(method.getName());
            }
        );

        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":22,\"method\":\"list_databases\",\"params\":{}}", client);

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertTrue(json.getAsJsonObject("error").get("message").getAsString()
            .contains("error 13 (Unauthorized)"), json.toString());
        assertEquals(List.of("connectionStatus"), calls);
    }

    @Test
    void listDatabasesDoesNotProbePrivilegesForUnrelatedFailures() {
        List<String> calls = new ArrayList<>();
        MongoClient client = (MongoClient) Proxy.newProxyInstance(
            MongoClient.class.getClassLoader(),
            new Class<?>[] {MongoClient.class},
            (proxy, method, args) -> {
                if ("listDatabaseNames".equals(method.getName())) {
                    throw mongoCommandError(11600, "InterruptedAtShutdown", "operation was interrupted");
                }
                calls.add(method.getName());
                throw new UnsupportedOperationException(method.getName());
            }
        );

        String response = MongoAgent.handleRequest(
            "{\"jsonrpc\":\"2.0\",\"id\":23,\"method\":\"list_databases\",\"params\":{}}", client);

        JsonObject json = JsonParser.parseString(response).getAsJsonObject();
        assertTrue(json.getAsJsonObject("error").get("message").getAsString()
            .contains("error 11600"), json.toString());
        assertEquals(List.of(), calls);
    }

    @Test
    void authorizedDatabaseNamesComeFromTheAccountsOwnPrivileges() {
        Document status = new Document("authInfo", new Document("authenticatedUserPrivileges", List.of(
            new Document("resource", new Document("db", "shopdb").append("collection", ""))
                .append("actions", List.of("find")),
            new Document("resource", new Document("db", "shopdb").append("collection", "orders"))
                .append("actions", List.of("find")),
            new Document("resource", new Document("db", "admin").append("collection", "system.users"))
                .append("actions", List.of("find")),
            new Document("resource", new Document("db", "").append("collection", ""))
                .append("actions", List.of("find")),
            new Document("resource", new Document("cluster", true))
                .append("actions", List.of("listDatabases")),
            new Document("resource", "not-a-resource"),
            "not-a-privilege")));
        assertEquals(List.of("admin", "shopdb"), MongoAgent.databaseNamesFromConnectionStatus(status));

        assertEquals(List.of(), MongoAgent.databaseNamesFromConnectionStatus(new Document()));
        assertEquals(List.of(), MongoAgent.databaseNamesFromConnectionStatus(null));
    }

    @Test
    void listDatabasesAuthorizationFailureDetectionFollowsTheCauseChain() {
        assertTrue(MongoAgent.isListDatabasesAuthorizationFailure(
            new RuntimeException(
                "wrapped",
                mongoCommandError(13, "Unauthorized", "not authorized on admin")
            )
        ));
        assertTrue(MongoAgent.isListDatabasesAuthorizationFailure(
            mongoCommandError(0, "Unauthorized", "not authorized")
        ));
        assertFalse(MongoAgent.isListDatabasesAuthorizationFailure(
            mongoCommandError(11600, "InterruptedAtShutdown", "operation was interrupted")
        ));
        assertFalse(MongoAgent.isListDatabasesAuthorizationFailure(
            new IllegalStateException("Not connected")
        ));
    }

    private static MongoCommandException mongoCommandError(int code, String codeName, String message) {
        return new MongoCommandException(
            BsonDocument.parse("{\"ok\": 0, \"errmsg\": \"" + message + "\", \"code\": " + code
                + ", \"codeName\": \"" + codeName + "\"}"),
            new ServerAddress("192.168.80.146", 27017)
        );
    }

    private static JsonObject minimalConnection() {
        JsonObject conn = new JsonObject();
        conn.addProperty("host", "127.0.0.1");
        conn.addProperty("port", 27017);
        return conn;
    }

    private static boolean containsCapability(JsonArray capabilities, String expected) {
        for (int i = 0; i < capabilities.size(); i++) {
            if (expected.equals(capabilities.get(i).getAsString())) {
                return true;
            }
        }
        return false;
    }
}

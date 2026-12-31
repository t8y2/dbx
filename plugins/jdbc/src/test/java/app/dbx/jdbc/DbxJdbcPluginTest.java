package app.dbx.jdbc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.Clob;
import java.sql.DatabaseMetaData;
import java.sql.Date;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.DriverPropertyInfo;
import java.sql.ParameterMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLClientInfoException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLSyntaxErrorException;
import java.sql.Statement;
import java.sql.Time;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Properties;
import java.util.Set;
import java.util.function.Supplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class DbxJdbcPluginTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Test
    void readsRealH2DriverParametersWithoutConnecting() throws Exception {
        try (java.net.ServerSocket listener = new java.net.ServerSocket(0, 1, java.net.InetAddress.getLoopbackAddress())) {
            listener.setSoTimeout(200);
            JsonNode response = request("connectionParameters", """
                { "connection": {
                  "connection_string": "jdbc:h2:tcp://127.0.0.1:%d/metadata-only",
                  "jdbc_driver_class": "org.h2.Driver", "username": "sa", "password": "not-for-metadata"
                }}
                """.formatted(listener.getLocalPort()));
            assertFalse(response.has("error"), response.toString());
            assertTrue(response.path("result").isArray());
            // H2 deliberately reports no DriverPropertyInfo entries; keep custom editing available.
            assertTrue(response.path("result").isEmpty());
            assertFalse(response.toString().contains("not-for-metadata"));
            assertThrows(java.net.SocketTimeoutException.class, listener::accept);
        }
    }
    private static final String CONNECTION = """
        {
          "connection_string": "jdbc:h2:mem:dbx_ctx;DB_CLOSE_DELAY=-1",
          "username": "sa",
          "connect_timeout_secs": 30
        }
        """;

    @AfterEach
    void closeConnection() throws Exception {
        request("close", """
            { "connection": %s }
            """.formatted(CONNECTION));
    }

    @Test
    void exactTriggerMethodsDispatchBothSpellingsWithoutTrimmingIdentity() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = triggerMetadataDriver(calls, "Oracle", false);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            for (String method : List.of("listTriggers", "list_triggers")) {
                JsonNode response = request(method, "{\"connection\":" + connection + ",\"schema\":\" Parent Owner \",\"table\":\" Parent \",\"identity_mode\":\"exact\"}");
                assertFalse(response.has("error"), response.toString());
                JsonNode trigger = response.path("result").path(0);
                assertEquals(" Trigger ", trigger.path("name").asText());
                assertEquals(" Owner ", trigger.path("oracle_metadata").path("owner").asText());
                assertEquals(" Parent Owner ", trigger.path("oracle_metadata").path("parent").path("owner").asText());
                assertFalse(trigger.path("enabled").asBoolean());
                assertFalse(trigger.path("valid").asBoolean());
            }
            assertTrue(calls.contains("bind:1= Parent Owner "), calls.toString());
            assertTrue(calls.contains("bind:2= Parent "), calls.toString());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void exactJdbcTriggerSourceRetainsLongClobAndMetadataStateAppendix() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = triggerMetadataDriver(calls, "OceanBase", false);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("getObjectSource", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            JsonNode source = response.path("result");
            assertEquals(triggerExport(), source.path("source").asText());
            JsonNode metadata = source.path("trigger").path("oracle_metadata");
            assertEquals("oceanbase-oracle", metadata.path("engine").asText());
            assertEquals("9007199254740993", metadata.path("objectId").asText());
            assertEquals("DBMS_METADATA", metadata.path("definition").path("origin").asText());
            assertTrue(metadata.path("definition").path("complete").asBoolean());
            assertEquals("Missing procedure", metadata.path("errors").path(0).path("text").asText());
            assertTrue(calls.contains("bind:2= Trigger "), calls.toString());
            assertTrue(calls.contains("bind:3= Owner "), calls.toString());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void exactJdbcDiscoveryFiltersBeforePagingAndOnlyThenLoadsSummaries() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = triggerMetadataDriver(calls, "Oracle", false);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("listObjects", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"object_types\":[\"TRIGGER\"],\"filter\":\"trig\",\"limit\":1,\"offset\":2,\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            JsonNode object = response.path("result").path(0);
            assertEquals(" Trigger ", object.path("name").asText());
            assertEquals(" Parent Owner ", object.path("parent_schema").asText());
            String query = calls.stream().filter(call -> call.contains("FROM ALL_OBJECTS o")).findFirst().orElseThrow();
            assertTrue(query.contains("UPPER(o.OBJECT_NAME) LIKE ?"));
            assertTrue(query.contains("ROWNUM <= ?"));
            assertTrue(query.indexOf("UPPER(o.OBJECT_NAME)") < query.indexOf("ORDER BY"));
            assertTrue(calls.contains("bind:5=3"), calls.toString());
            assertTrue(calls.contains("bind:6=2"), calls.toString());
            assertFalse(calls.stream().anyMatch(call -> call.contains("ALL_SOURCE")), calls.toString());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void exactJdbcMixedAndDefaultPagesKeepTypesAlongsideTriggers() throws Exception {
        try (Connection connection = DriverManager.getConnection("jdbc:h2:mem:trigger_type_pages;MODE=Oracle", "sa", "")) {
            try (Statement statement = connection.createStatement()) {
                statement.execute("CREATE TABLE ALL_OBJECTS (OWNER VARCHAR, OBJECT_NAME VARCHAR, OBJECT_TYPE VARCHAR, OBJECT_ID BIGINT, STATUS VARCHAR)");
                statement.execute("CREATE TABLE ALL_TAB_COMMENTS (OWNER VARCHAR, TABLE_NAME VARCHAR, COMMENTS VARCHAR)");
                statement.execute("CREATE TABLE ALL_TRIGGERS (OWNER VARCHAR, TRIGGER_NAME VARCHAR, TRIGGERING_EVENT VARCHAR, TRIGGER_TYPE VARCHAR, STATUS VARCHAR, TABLE_OWNER VARCHAR, TABLE_NAME VARCHAR, BASE_OBJECT_TYPE VARCHAR, WHEN_CLAUSE VARCHAR)");
                statement.execute("INSERT INTO ALL_OBJECTS VALUES (' Owner ',' A Trigger ','TRIGGER',1,'VALID'),(' Owner ',' B Type ','TYPE',2,'VALID'),(' Owner ',' C Body ','TYPE BODY',3,'VALID'),('OWNER',' Wrong Owner ','TYPE',4,'VALID')");
            }
            OracleTriggerMetadataReader reader = new OracleTriggerMetadataReader(connection, new OracleTriggerMetadataReader.Profile("oracle", "19"));
            for (boolean explicit : List.of(true, false)) {
                List<String> types = explicit ? List.of("TRIGGER", "TYPE", "TYPE_BODY") : null;
                JsonNode first = reader.listObjects(" Owner ", null, 2, 0, types);
                assertEquals(2, first.size());
                assertEquals("TRIGGER", first.path(0).path("object_type").asText());
                assertEquals(" Owner ", first.path(0).path("trigger").path("oracle_metadata").path("owner").asText());
                assertEquals("TYPE", first.path(1).path("object_type").asText());
                assertEquals(" B Type ", first.path(1).path("name").asText());
                assertFalse(first.path(1).has("trigger"));
                JsonNode next = reader.listObjects(" Owner ", null, 2, 2, types);
                assertEquals(1, next.size());
                assertEquals("TYPE_BODY", next.path(0).path("object_type").asText());
                assertEquals(" C Body ", next.path(0).path("name").asText());
                assertEquals(" Owner ", next.path(0).path("schema").asText());
                assertFalse(next.path(0).has("trigger"));
            }
        }
    }

    @Test
    void exactJdbcSourceDetectsConcurrentSameNameReplacement() throws Exception {
        Driver driver = triggerMetadataDriver(new ArrayList<>(), "Oracle", true);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("get_object_source", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            assertEquals(triggerExport(), response.path("result").path("source").asText());
            JsonNode metadata = response.path("result").path("trigger").path("oracle_metadata");
            assertFalse(metadata.path("definition").path("complete").asBoolean());
            assertEquals("incomplete", metadata.path("reads").path("identity").path("state").asText());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void compatibilityLabelDoesNotAuthorizeExactOracleTriggerMetadata() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = triggerMetadataDriver(calls, "Oracle-compatible YashanDB", false);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\",\"name\":\"Oracle\"}";
        try {
            JsonNode response = request("listTriggers", "{\"connection\":" + connection + ",\"schema\":\"APP\",\"table\":\"T\",\"identity_mode\":\"exact\"}");
            assertTrue(response.has("error"), response.toString());
            assertFalse(calls.stream().anyMatch(call -> call.contains("ALL_TRIGGERS")), calls.toString());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void exactDmJdbcProfileUsesTheConnectedVersionAndNativeDefinition() throws Exception {
        Driver driver = triggerMetadataDriver(new ArrayList<>(), "DM DBMS", false);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("getObjectSource", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            JsonNode metadata = response.path("result").path("trigger").path("oracle_metadata");
            assertEquals("dm", metadata.path("engine").asText());
            assertEquals("8.1.5", metadata.path("engineVersion").asText());
            assertEquals(triggerExport(), response.path("result").path("source").asText());
            assertEquals("", response.path("result").path("trigger").path("event").asText());
            assertEquals("", response.path("result").path("trigger").path("timing").asText());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void dmJdbcTimerRetainsTheRawDatabaseScopeAndHasNoParent() throws Exception {
        try (Connection connection = triggerMetadataConnection(new ArrayList<>(), "DM DBMS", false, false, "Missing procedure", true)) {
            JsonNode result = new OracleTriggerMetadataReader(connection, OracleTriggerMetadataReader.profile(connection)).source(" Owner ", " Trigger ");
            JsonNode metadata = result.path("trigger").path("oracle_metadata");
            assertEquals("TIMER", metadata.path("scope").asText());
            assertEquals("DATABASE", metadata.path("scopeType").asText());
            assertFalse(metadata.has("parent"));
            assertFalse(metadata.has("scopeOwner"));
            assertTrue(result.path("source").asText().contains("AFTER TIMER ON DATABASE"));
        }
    }

    @Test
    void exactJdbcVisibleEmptyReadIsExplicitAndAQueryFailureCannotBecomeAbsence() throws Exception {
        try (Connection connection = DriverManager.getConnection("jdbc:h2:mem:trigger_empty;MODE=Oracle", "sa", "")) {
            connection.createStatement().execute("CREATE TABLE ALL_TRIGGERS (OWNER VARCHAR, TRIGGER_NAME VARCHAR, TRIGGERING_EVENT VARCHAR, TRIGGER_TYPE VARCHAR, STATUS VARCHAR, TABLE_OWNER VARCHAR, TABLE_NAME VARCHAR, BASE_OBJECT_TYPE VARCHAR, WHEN_CLAUSE VARCHAR, TRIGGER_BODY CLOB)");
            connection.createStatement().execute("CREATE TABLE ALL_OBJECTS (OWNER VARCHAR, OBJECT_NAME VARCHAR, OBJECT_TYPE VARCHAR, OBJECT_ID BIGINT, STATUS VARCHAR)");
            OracleTriggerMetadataReader reader = new OracleTriggerMetadataReader(connection, new OracleTriggerMetadataReader.Profile("oracle", "19"));
            JsonNode result = reader.source(" Owner ", " Trigger ");
            assertEquals("empty", result.path("trigger").path("oracle_metadata").path("reads").path("identity").path("state").asText());
            assertEquals(" Owner ", result.path("schema").asText());
            assertEquals(" Trigger ", result.path("name").asText());
            connection.createStatement().execute("DROP TABLE ALL_TRIGGERS");
            org.junit.jupiter.api.Assertions.assertThrows(SQLException.class, () -> reader.source(" Owner ", " Trigger "));
        }
    }

    @Test
    void jdbcDictionaryLineGapCannotBecomeACompleteReplacementBaseline() throws Exception {
        try (Connection connection = DriverManager.getConnection("jdbc:h2:mem:trigger_gap;MODE=Oracle;NON_KEYWORDS=LINE", "sa", "")) {
            try (Statement statement = connection.createStatement()) {
                statement.execute("CREATE TABLE ALL_TRIGGERS (OWNER VARCHAR, TRIGGER_NAME VARCHAR, TRIGGERING_EVENT VARCHAR, TRIGGER_TYPE VARCHAR, STATUS VARCHAR, TABLE_OWNER VARCHAR, TABLE_NAME VARCHAR, BASE_OBJECT_TYPE VARCHAR, WHEN_CLAUSE VARCHAR, TRIGGER_BODY CLOB)");
                statement.execute("CREATE TABLE ALL_OBJECTS (OWNER VARCHAR, OBJECT_NAME VARCHAR, OBJECT_TYPE VARCHAR, OBJECT_ID BIGINT, STATUS VARCHAR)");
                statement.execute("CREATE TABLE ALL_SOURCE (OWNER VARCHAR,NAME VARCHAR,TYPE VARCHAR,LINE INT,TEXT CLOB)");
                statement.execute("INSERT INTO ALL_TRIGGERS VALUES ('APP','T','INSERT','BEFORE EACH ROW','DISABLED','DATA','ORDERS','TABLE',NULL,'BEGIN NULL; END;')");
                statement.execute("INSERT INTO ALL_OBJECTS VALUES ('APP','T','TRIGGER',1,'INVALID')");
                statement.execute("INSERT INTO ALL_SOURCE VALUES ('APP','T','TRIGGER',1,'TRIGGER APP.T BEFORE INSERT ON DATA.ORDERS BEGIN NULL; END;'),('APP','T','TRIGGER',3,' -- lost dictionary line')");
            }
            JsonNode result = new OracleTriggerMetadataReader(connection, new OracleTriggerMetadataReader.Profile("oracle", "19")).source("APP", "T");
            assertFalse(result.path("trigger").path("oracle_metadata").path("definition").path("complete").asBoolean());
            assertEquals("BEGIN NULL; END;", result.path("source").asText());
        }
    }

    @Test
    void unreadableJdbcCompilationErrorsStayUnknownRatherThanEmpty() throws Exception {
        Driver driver = triggerMetadataDriver(new ArrayList<>(), "Oracle", false, true);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("getObjectSource", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            JsonNode metadata = response.path("result").path("trigger").path("oracle_metadata");
            assertTrue(metadata.path("definition").path("complete").asBoolean());
            assertTrue(metadata.path("errors").isNull());
            assertEquals("denied", metadata.path("reads").path("errors").path("state").asText());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void nullJdbcCompilationErrorTextDoesNotBreakTheSharedSourceContract() throws Exception {
        Driver driver = triggerMetadataDriver(new ArrayList<>(), "Oracle", false, false, null);
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-trigger:test\"}";
        try {
            JsonNode response = request("getObjectSource", "{\"connection\":" + connection + ",\"schema\":\" Owner \",\"name\":\" Trigger \",\"object_type\":\"TRIGGER\",\"identity_mode\":\"exact\"}");
            assertFalse(response.has("error"), response.toString());
            JsonNode metadata = response.path("result").path("trigger").path("oracle_metadata");
            assertTrue(metadata.path("definition").path("complete").asBoolean());
            assertTrue(metadata.path("errors").isNull());
            assertEquals("error", metadata.path("reads").path("errors").path("state").asText());
        } finally { closeAndDeregister(connection, driver); }
    }

    @Test
    void jdbcProtocolExplicitlyAdvertisesExactMetadataAndRejectsUnconfirmedDialects() throws Exception {
        JsonNode protocol = request("jdbcSessionProtocol", "{}").path("result");
        assertEquals(2, protocol.path("version").asInt());
        assertTrue(protocol.path("capabilities").toString().contains("exact_metadata_identity_v1"));
        JsonNode ordinary = request("getColumns", """
            {"connection":%s,"schema":"PUBLIC","table":"T","exact_identity":true}
            """.formatted(CONNECTION));
        assertTrue(ordinary.has("error"), ordinary.toString());
        assertTrue(ordinary.path("error").path("message").asText().contains("Exact metadata identity"));
    }

    @Test
    void parsesTdengineTimezoneDescription() {
        assertEquals(ZoneId.of("Asia/Shanghai"), DbxJdbcPlugin.parseTdengineTimezone("Asia/Shanghai (CST, +0800)"));
        assertEquals(ZoneId.of("Etc/UTC"), DbxJdbcPlugin.parseTdengineTimezone("Etc/UTC (UTC, +0000)"));
        assertEquals(null, DbxJdbcPlugin.parseTdengineTimezone("unknown (+0800)"));
    }

    @Test
    void formatsTimestampInTdengineSessionTimezone() {
        Timestamp timestamp = Timestamp.from(Instant.parse("2025-03-06T01:19:49.433Z"));

        assertEquals("2025-03-06 09:19:49.433", DbxJdbcPlugin.formatTimestamp(timestamp, ZoneId.of("Asia/Shanghai")));
    }

    @Test
    void executeQueryAppliesSchemaContext() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE SCHEMA IF NOT EXISTS app"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "schema": "APP",
              "sql": "SELECT SCHEMA() AS schema_name"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("APP", response.path("result").path("rows").path(0).path(0).asText());
    }

    @Test
    void executeQuerySkipsRowsBeforeCollectingThePage() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS page_rows(id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "MERGE INTO page_rows KEY(id) VALUES (1), (2), (3)"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT id FROM page_rows ORDER BY id",
              "rowOffset": 1,
              "maxRows": 1
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals(2, response.path("result").path("rows").path(0).path(0).asInt());
        assertEquals(1, response.path("result").path("rows").size());
    }

    @Test
    void reportsDriverLinkageErrorsWithoutTerminatingThePlugin() throws Exception {
        JsonNode response = request("testConnection", """
            {
              "connection": {
                "connection_string": "jdbc:broken:test",
                "jdbc_driver_class": "app.dbx.jdbc.DbxJdbcPluginTest$ErrorOnLoad"
              }
            }
            """);

        assertEquals("linkage boom", response.path("error").path("message").asText());
    }

    @Test
    void reportsInformativeOuterMessageWhenRootCauseHasNoMessage() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("throwableMessage", Throwable.class);
        method.setAccessible(true);
        RuntimeException root = new RuntimeException();
        SQLException outer = new SQLException("MCP initialization failed: Cannot run program npx", root);

        assertEquals("MCP initialization failed: Cannot run program npx", method.invoke(null, outer));
    }

    @Test
    void reportsActionableMessageForMissingJdbcxMcpRuntime() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("throwableMessage", Throwable.class);
        method.setAccessible(true);
        SQLException outer = new SQLException(new ClassNotFoundException("io.modelcontextprotocol.spec.McpError"));

        assertEquals(
            "Missing JDBCX MCP runtime class io.modelcontextprotocol.spec.McpError. "
                + "Install io.github.jdbcx:io.modelcontextprotocol with the version required by the selected JDBCX runtime.",
            method.invoke(null, outer)
        );
    }

    @Test
    void testConnectionAndConnectionInfoExposeH2Metadata() throws Exception {
        JsonNode tested = request("testConnection", """
            { "connection": %s }
            """.formatted(CONNECTION));
        assertDatabaseInfo(tested.path("result").path("databaseInfo"));

        request("connect", """
            { "connection": %s }
            """.formatted(CONNECTION));
        JsonNode connected = request("connectionInfo", """
            { "connection": %s }
            """.formatted(CONNECTION));
        assertDatabaseInfo(connected.path("result").path("databaseInfo"));
    }

    @Test
    void databaseInfoKeepsSupportedFieldsWhenOneMetadataGetterFails() throws Exception {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DatabaseMetaData.class.getClassLoader(),
            new Class<?>[]{DatabaseMetaData.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getDatabaseProductName" -> "ExampleDB";
                case "getDatabaseProductVersion" -> throw new SQLFeatureNotSupportedException("version unavailable");
                case "storesLowerCaseIdentifiers" -> throw new UnsupportedOperationException("case unavailable");
                case "storesUpperCaseIdentifiers" -> true;
                case "storesMixedCaseQuotedIdentifiers" -> true;
                case "getDriverName" -> "Example JDBC";
                case "getDriverVersion" -> "1.2.3";
                case "getJDBCMajorVersion" -> 4;
                case "getJDBCMinorVersion" -> 2;
                default -> defaultValue(method.getReturnType());
            }
        );
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("databaseInfo", DatabaseMetaData.class);
        method.setAccessible(true);

        JsonNode info = MAPPER.valueToTree(method.invoke(null, metadata));

        assertEquals("ExampleDB", info.path("productName").asText());
        assertFalse(info.has("productVersion"));
        assertEquals("upper", info.path("unquotedIdentifierCase").asText());
        assertEquals("mixed", info.path("quotedIdentifierCase").asText());
        assertEquals("Example JDBC", info.path("driverName").asText());
        assertEquals("1.2.3", info.path("driverVersion").asText());
        assertEquals("4.2", info.path("jdbcVersion").asText());
    }

    private static void assertDatabaseInfo(JsonNode info) {
        assertEquals("H2", info.path("productName").asText());
        assertFalse(info.path("productVersion").asText().isEmpty());
        assertEquals("upper", info.path("unquotedIdentifierCase").asText());
        assertFalse(info.has("quotedIdentifierCase"));
        assertFalse(info.path("driverName").asText().isEmpty());
        assertFalse(info.path("driverVersion").asText().isEmpty());
        assertFalse(info.path("jdbcVersion").asText().isEmpty());
        assertEquals(true, info.path("supportsTransactions").asBoolean());
    }

    @Test
    void manualTransactionsCommitAndRollbackOnTheDedicatedConnection() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS manual_tx_rows(id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "DELETE FROM manual_tx_rows"
            }
            """.formatted(CONNECTION));

        JsonNode begun = request("beginManualTransaction", """
            { "connection": %s }
            """.formatted(CONNECTION));
        assertFalse(begun.has("error"), begun.toString());
        JsonNode insertedThenRolledBack = request("executeInManualTransaction", """
            {
              "connection": %s,
              "sql": "INSERT INTO manual_tx_rows VALUES (1)"
            }
            """.formatted(CONNECTION));
        assertFalse(insertedThenRolledBack.has("error"), insertedThenRolledBack.toString());
        JsonNode rolledBack = request("rollbackManualTransaction", """
            { "connection": %s }
            """.formatted(CONNECTION));
        assertFalse(rolledBack.has("error"), rolledBack.toString());
        assertEquals(0, manualTransactionRowCount());

        request("begin_manual_transaction", """
            { "connection": %s }
            """.formatted(CONNECTION));
        request("execute_in_manual_transaction", """
            {
              "connection": %s,
              "sql": "INSERT INTO manual_tx_rows VALUES (2)"
            }
            """.formatted(CONNECTION));
        JsonNode committed = request("commit_manual_transaction", """
            { "connection": %s }
            """.formatted(CONNECTION));
        assertFalse(committed.has("error"), committed.toString());
        assertEquals(1, manualTransactionRowCount());
    }

    @Test
    void manualTransactionFallsBackWhenTransactionMetadataIsUnavailable() throws Exception {
        for (Throwable failure : List.of(
            new UnsupportedOperationException("unsupported"),
            new AbstractMethodError("unsupported")
        )) {
            String connection = """
                { "connection_string": "jdbc:dbx-transaction-metadata:%s" }
                """.formatted(failure.getClass().getSimpleName());
            Driver driver = testDriver(
                "jdbc:dbx-transaction-metadata:",
                transactionMetadataConnection(failure, true)
            );
            DriverManager.registerDriver(driver);
            try {
                JsonNode begun = request("beginManualTransaction", """
                    { "connection": %s }
                    """.formatted(connection));
                assertFalse(begun.has("error"), failure.getClass().getSimpleName() + ": " + begun);

                JsonNode rolledBack = request("rollbackManualTransaction", """
                    { "connection": %s }
                    """.formatted(connection));
                assertFalse(rolledBack.has("error"), failure.getClass().getSimpleName() + ": " + rolledBack);
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    @Test
    void manualTransactionRejectsExplicitUnsupportedMetadata() throws Exception {
        String connection = """
            { "connection_string": "jdbc:dbx-transaction-metadata:false" }
            """;
        Driver driver = testDriver(
            "jdbc:dbx-transaction-metadata:",
            transactionMetadataConnection(null, false)
        );
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("beginManualTransaction", """
                { "connection": %s }
                """.formatted(connection));

            assertEquals(
                "This JDBC driver does not support transactions",
                response.path("error").path("message").asText()
            );
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    private static int manualTransactionRowCount() throws Exception {
        JsonNode result = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT COUNT(*) FROM manual_tx_rows"
            }
            """.formatted(CONNECTION));
        assertFalse(result.has("error"), result.toString());
        return result.path("result").path("rows").path(0).path(0).asInt();
    }

    @Test
    void executeQueryTrimsSingleTrailingSemicolon() throws Exception {
        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT 1 AS n;"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.path("result").path("rows").path(0).path(0).asInt());
    }

    @Test
    void executeQueryFormatsBinaryColumnsAsHex() throws Exception {
        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT X'0001ABFF' AS payload"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("0x0001abff", response.path("result").path("rows").path(0).path(0).asText());
    }

    @Test
    void phoenixSystemCatalogWildcardCastsEncodedColumnsToStandardBinary() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:phoenix:localhost"
            }
            """);
        ResultSet columns = rowsResultSet(
            new String[] { "COLUMN_NAME", "DATA_TYPE", "TYPE_NAME" },
            new Object[][] {
                { "TENANT_ID", Types.VARCHAR, "VARCHAR" },
                { "ROW_KEY_MATCHER", 9000, "VARBINARY_ENCODED" },
                { "TABLE_NAME", Types.VARCHAR, "VARCHAR" }
            }
        );

        String rewritten = DbxJdbcPlugin.rewritePhoenixSystemCatalogQuery(
            connection,
            metadataConnection(columns),
            "/* generated table query */ SELECT * FROM SYSTEM.CATALOG;"
        );

        assertEquals(
            "SELECT \"TENANT_ID\", CAST(\"ROW_KEY_MATCHER\" AS VARBINARY) AS \"ROW_KEY_MATCHER\", \"TABLE_NAME\" FROM \"SYSTEM\".\"CATALOG\"",
            rewritten
        );
    }

    @Test
    void nonPhoenixWildcardQueryIsNotRewrittenForEncodedMetadata() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:h2:mem:dbx"
            }
            """);
        String sql = "SELECT * FROM SYSTEM.CATALOG";

        assertEquals(sql, DbxJdbcPlugin.rewritePhoenixSystemCatalogQuery(connection, null, sql));
    }

    @Test
    void readValueReadsPhoenixEncodedBinaryThroughBytesAccessor() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getBytes" -> new byte[] { 0x00, 0x01, (byte) 0xab, (byte) 0xff };
                case "getObject" -> throw new AssertionError("VARBINARY_ENCODED must use getBytes");
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals(
            "0x0001abff",
            method.invoke(null, rs, columnMeta(9000, "VARBINARY_ENCODED"), 1, false)
        );
    }

    @Test
    void executeQueryPreservesChineseTextValues() throws Exception {
        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT '中文测试' AS label"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("中文测试", response.path("result").path("rows").path(0).path(0).asText());
    }

    @Test
    void executeQueryPageKeepsCursorForNextPages() throws Exception {
        JsonNode first = request("executeQueryPage", """
            {
              "connection": %s,
              "sql": "SELECT X FROM SYSTEM_RANGE(1, 5)",
              "pageSize": 2,
              "maxRows": 10
            }
            """.formatted(CONNECTION));

        assertFalse(first.has("error"), first.toString());
        assertEquals(1, first.path("result").path("rows").path(0).path(0).asInt());
        assertEquals(2, first.path("result").path("rows").path(1).path(0).asInt());
        assertEquals(true, first.path("result").path("has_more").asBoolean());
        String sessionId = first.path("result").path("session_id").asText();

        JsonNode second = request("fetchQueryPage", """
            {
              "connection": %s,
              "sessionId": "%s",
              "pageSize": 2
            }
            """.formatted(CONNECTION, sessionId));

        assertFalse(second.has("error"), second.toString());
        assertEquals(3, second.path("result").path("rows").path(0).path(0).asInt());
        assertEquals(4, second.path("result").path("rows").path(1).path(0).asInt());
        assertEquals(true, second.path("result").path("has_more").asBoolean());

        JsonNode third = request("fetch_query_page", """
            {
              "connection": %s,
              "sessionId": "%s",
              "pageSize": 2
            }
            """.formatted(CONNECTION, second.path("result").path("session_id").asText()));

        assertFalse(third.has("error"), third.toString());
        assertEquals(5, third.path("result").path("rows").path(0).path(0).asInt());
        assertEquals(false, third.path("result").path("has_more").asBoolean());
        assertEquals(true, third.path("result").path("session_id").isNull());
    }

    @Test
    void executeQueryPageRunsCtasInAutoCommitWithoutPagedTransaction() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver("jdbc:postgresql:dbx-ctas", scriptedPostgresConnection(calls, false, 2, false));
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:postgresql:dbx-ctas" }
            """;
        try {
            JsonNode response = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "create table dbx_t1 as (select 1 as a union all select 2 as b)",
                  "pageSize": 100,
                  "maxRows": 1000
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(2, response.path("result").path("affected_rows").asInt());
            assertEquals(true, response.path("result").path("session_id").isNull());
            // DDL runs in auto-commit: no paged transaction, hence no
            // commit/rollback of it. See #14243.
            assertEquals(-1, callIndex(calls, call -> call.equals("setAutoCommit:false")), calls.toString());
            assertFalse(calls.contains("commit"), calls.toString());
            assertFalse(calls.contains("rollback"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void pagedQueryCannotReturnRowsSkipsLeadingCommentsAndKeepsQueriesInTheTransaction() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("pagedQueryCannotReturnRows", String.class);
        method.setAccessible(true);

        for (String sql : new String[] {
            "create table t as select 1",
            "  \n-- note\n/* block */ truncate table t",
            "ALTER TABLE t ADD COLUMN c int",
        }) {
            assertTrue((boolean) method.invoke(null, sql), sql);
        }
        for (String sql : new String[] {
            "select 1",
            "with x as (select 1) select * from x",
            "explain analyze select 1",
            "(select 1)",
            "insert into t(a) values (1) returning a",
            "call refresh_stats()",
        }) {
            assertFalse((boolean) method.invoke(null, sql), sql);
        }
    }

    @Test
    void executeQueryPageCommitsEffectfulCursorWhenSessionDrains() throws Exception {
        List<String> calls = new ArrayList<>();
        // updateCount -1 with an open result set is what real drivers report --
        // Statement.getUpdateCount returns -1 whenever the current result is a
        // ResultSet, including INSERT ... RETURNING -- so commit-on-drain must
        // not depend on the driver's effect count (#13644 review).
        Driver driver = testDriver("jdbc:postgresql:dbx-returning", scriptedPostgresConnection(calls, true, -1, false));
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:postgresql:dbx-returning" }
            """;
        try {
            JsonNode response = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "insert into dbx_t1(a) values (1), (2), (3) returning a",
                  "pageSize": 100,
                  "maxRows": 1000
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(3, response.path("result").path("rows").size());
            assertEquals(false, response.path("result").path("has_more").asBoolean());
            assertTrue(calls.contains("commit"), calls.toString());
            assertFalse(calls.contains("rollback"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void executeQueryPageSurfacesCommitFailureAsError() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver("jdbc:postgresql:dbx-commit-fail", scriptedPostgresConnection(calls, false, 1, true));
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:postgresql:dbx-commit-fail" }
            """;
        try {
            JsonNode response = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "insert into deferred_check values (1)",
                  "pageSize": 100,
                  "maxRows": 1000
                }
                """.formatted(connection));

            assertTrue(response.has("error"), "a failed commit must reach the caller as an error: " + response);
            assertTrue(response.path("error").path("message").asText().contains("deferred constraint violated"), response.toString());
            int begin = callIndex(calls, call -> call.equals("setAutoCommit:false"));
            int commit = callIndex(calls, call -> call.equals("commit"));
            int restore = callIndex(calls, call -> call.equals("setAutoCommit:true"));
            assertTrue(begin >= 0 && begin < commit && commit < restore, calls.toString());
            assertEquals(1, java.util.Collections.frequency(calls, "rollback"), "the broken transaction must be cleared once: " + calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void executeQueryPageRollsBackWhenPagingFailsMidStream() throws Exception {
        assertFailedPageCleanup(true, false, "connection closed mid-stream");
    }

    @Test
    void executeQueryPagePreservesReadErrorWhenCursorCloseHasLinkageError() throws Exception {
        assertFailedPageCleanup(true, true, "connection closed mid-stream");
    }

    @Test
    void executeQueryPageRollsBackWhenDrainedCursorCloseHasLinkageError() throws Exception {
        assertFailedPageCleanup(false, true, "cursor close unavailable");
    }

    private static void assertFailedPageCleanup(boolean readFails, boolean closeFails, String message) throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver("jdbc:postgresql:dbx-midstream-fail",
            pagingFailurePostgresConnection(calls, readFails, closeFails));
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:postgresql:dbx-midstream-fail" }
            """;
        try {
            JsonNode response = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "select a from dbx_t1",
                  "pageSize": 100,
                  "maxRows": 1000
                }
                """.formatted(connection));

            assertTrue(response.path("error").path("message").asText().contains(message), response.toString());
            assertEquals(1, java.util.Collections.frequency(calls, "setAutoCommit:true"), calls.toString());
            assertEquals(1, java.util.Collections.frequency(calls, "rollback"), calls.toString());
            assertEquals(1, java.util.Collections.frequency(calls, "statement.close"), calls.toString());
            assertEquals(1, java.util.Collections.frequency(calls, "resultSet.close"), calls.toString());
            assertFalse(calls.contains("commit"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void ordinaryRequestDoesNotInvalidateActivePostgresPagedQuery() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver("jdbc:postgresql:dbx-interleaved", interleavedPostgresConnection(calls));
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:postgresql:dbx-interleaved" }
            """;
        try {
            JsonNode first = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "SELECT value FROM paged_values",
                  "pageSize": 1,
                  "maxRows": 10
                }
                """.formatted(connection));
            assertFalse(first.has("error"), first.toString());
            assertEquals(1, first.path("result").path("rows").path(0).path(0).asInt());
            String sessionId = first.path("result").path("session_id").asText();

            JsonNode ordinary = request("executeQuery", """
                {
                  "connection": %s,
                  "sql": "SELECT 99 AS ordinary_value"
                }
                """.formatted(connection));
            assertFalse(ordinary.has("error"), ordinary.toString());
            assertEquals(99, ordinary.path("result").path("rows").path(0).path(0).asInt());

            JsonNode second = request("fetchQueryPage", """
                {
                  "connection": %s,
                  "sessionId": "%s",
                  "pageSize": 1
                }
                """.formatted(connection, sessionId));
            assertFalse(second.has("error"), second.toString());
            assertEquals(2, second.path("result").path("rows").path(0).path(0).asInt());
            assertFalse(calls.contains("setAutoCommit:true"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void readValueExpandsNegativeScaleBigDecimalToPlainText() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        // Oracle NUMBER(28) columns without a fixed scale can come back from the driver as a
        // BigDecimal with a negative scale, whose toString() renders in scientific notation.
        BigDecimal huge = new BigDecimal("2.0260818101758001E+27");
        ResultSet rs = objectResultSet(huge);

        Object result = method.invoke(null, rs, columnMeta(Types.NUMERIC, "NUMBER"), 1, false);

        // 十进制全文，不是 BigDecimal：写成 JSON number 过 JSON.parse 就退化成 double（#18049）
        assertEquals("2026081810175800100000000000", result);
    }

    @Test
    void bigDecimalValuesSerializeWithoutScientificNotation() throws Exception {
        ObjectMapper mapper = jdbcPluginMapper();
        BigDecimal huge = new BigDecimal("2.0260818101758001E+27");

        String json = mapper.writeValueAsString(mapper.valueToTree(huge));

        assertEquals(huge.toPlainString(), json);
        assertFalse(json.toUpperCase(java.util.Locale.ROOT).contains("E"), json);
    }

    @Test
    void ordinaryBigDecimalValuesSerializeUnchanged() throws Exception {
        ObjectMapper mapper = jdbcPluginMapper();
        BigDecimal ordinary = new BigDecimal("123.45");
        BigDecimal negative = new BigDecimal("-9876.5");

        assertEquals("123.45", mapper.writeValueAsString(mapper.valueToTree(ordinary)));
        assertEquals("-9876.5", mapper.writeValueAsString(mapper.valueToTree(negative)));
    }

    private static ObjectMapper jdbcPluginMapper() throws Exception {
        Field field = DbxJdbcPlugin.class.getDeclaredField("MAPPER");
        field.setAccessible(true);
        return (ObjectMapper) field.get(null);
    }

    @Test
    void readValueFormatsDateColumnsWithoutMidnightTime() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();
        ResultSet rs = temporalResultSet(
            Timestamp.valueOf("2026-06-10 00:00:00"),
            Date.valueOf("2026-06-10"),
            calls
        );

        assertEquals("2026-06-10", method.invoke(null, rs, columnMeta(Types.DATE), 1, false));
        assertEquals(List.of("getObject", "getDate"), calls);
    }

    @Test
    void readValuePreservesOracleDateTimeComponent() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();
        Timestamp timestamp = Timestamp.valueOf("2026-06-10 12:34:56");
        ResultSet rs = temporalResultSet(timestamp, Date.valueOf("2026-06-10"), calls);

        assertEquals("2026-06-10 12:34:56.0", method.invoke(null, rs, columnMeta(Types.DATE), 1, true));
        assertEquals(List.of("getObject", "getTimestamp"), calls);
    }

    @Test
    void readValuePreservesOracleDateAtMidnight() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();
        Timestamp timestamp = Timestamp.valueOf("2026-06-10 00:00:00");
        ResultSet rs = temporalResultSet(timestamp, Date.valueOf("2026-06-10"), calls);

        assertEquals("2026-06-10 00:00:00.0", method.invoke(null, rs, columnMeta(Types.DATE), 1, true));
        assertEquals(List.of("getObject", "getTimestamp"), calls);
    }

    @Test
    void readValueKeepsTimestampTimeComponent() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();
        Timestamp timestamp = Timestamp.valueOf("2026-06-10 12:34:56");
        ResultSet rs = temporalResultSet(timestamp, Date.valueOf("2026-06-10"), calls);

        assertEquals("2026-06-10 12:34:56.0", method.invoke(null, rs, columnMeta(Types.TIMESTAMP), 1, false));
        assertEquals(List.of("getObject", "getTimestamp"), calls);
    }

    @Test
    void readValueKeepsTimeColumnsUnchanged() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        Time time = Time.valueOf("12:34:56");
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getObject", "getTime" -> time;
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals("12:34:56", method.invoke(null, rs, columnMeta(Types.TIME), 1, true));
    }

    @Test
    void readValueKeepsNullTemporalValues() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();
        ResultSet rs = temporalResultSet(null, null, calls);

        assertEquals(null, method.invoke(null, rs, columnMeta(Types.DATE), 1, true));
        assertEquals(List.of("getObject"), calls);
    }

    @Test
    void readValueReadsVendorClobImplementationsAsText() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        Clob clob = (Clob) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Clob.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getCharacterStream" -> new java.io.StringReader("GaussDB CLOB 中文内容");
                case "toString" -> "com.huawei.gauss.jdbc.inner.GaussClobImpl@4c1909a3";
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getObject" -> clob;
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals("GaussDB CLOB 中文内容", method.invoke(null, rs, columnMeta(Types.CLOB), 1, false));
    }

    @Test
    void readValueUsesStringAccessorForLongVarcharColumns() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getString" -> "Cache LONGVARCHAR text";
                case "getObject" -> throw new AssertionError("LONGVARCHAR must use getString");
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals("Cache LONGVARCHAR text", method.invoke(null, rs, columnMeta(Types.LONGVARCHAR), 1, false));
    }

    @Test
    void readValueConvertsGaussDbBooleanBytesWithoutCollapsingMultiBitValues() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);

        assertEquals(true, method.invoke(null, objectResultSet(new byte[] { 't' }), columnMeta(Types.BIT), 1, false));
        assertEquals(false, method.invoke(null, objectResultSet(new byte[] { 'f' }), columnMeta(Types.BIT), 1, false));
        assertEquals(null, method.invoke(null, objectResultSet(null), columnMeta(Types.BIT), 1, false));
        assertEquals("0x0102", method.invoke(null, objectResultSet(new byte[] { 1, 2 }), columnMeta(Types.BIT), 1, false));
    }

    @Test
    void readValueRendersBitFieldColumnsAsBitStrings() throws Exception {
        Method method = bitStringReadValue();

        // MySQL Connector/J 对 bit(n) 直接返回裸位字段，DBX 之前会渲染成 `0x..`。
        assertEquals("0", method.invoke(null, bytesResultSet(new byte[] { 0x00 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        assertEquals("1", method.invoke(null, bytesResultSet(new byte[] { 0x01 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        assertEquals("10101010", method.invoke(null, bytesResultSet(new byte[] { (byte) 0xaa }), columnMeta(Types.BIT, "BIT", 8), 1, false, null, true));
        assertEquals("0000000100000010", method.invoke(null, bytesResultSet(new byte[] { 0x01, 0x02 }), columnMeta(Types.BIT, "BIT", 16), 1, false, null, true));
        assertEquals(null, method.invoke(null, bytesResultSet(null), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
    }

    @Test
    void readValueRendersTextBitPayloadsAsBitStrings() throws Exception {
        Method method = bitStringReadValue();

        // 金仓/PostgreSQL 驱动把 bit(n) 当 `0`/`1` 文本返回，getBytes 给出 ASCII 位串。
        assertEquals("0", method.invoke(null, bytesResultSet(new byte[] { '0' }), columnMeta(Types.BIT, "bit", 1), 1, false, null, true));
        assertEquals("1", method.invoke(null, bytesResultSet(new byte[] { '1' }), columnMeta(Types.BIT, "bit", 1), 1, false, null, true));
        assertEquals("10101010", method.invoke(null, bytesResultSet("10101010".getBytes(StandardCharsets.US_ASCII)), columnMeta(Types.BIT, "bit", 8), 1, false, null, true));
        assertEquals("101", method.invoke(null, bytesResultSet("101".getBytes(StandardCharsets.US_ASCII)), columnMeta(Types.OTHER, "varbit", 3), 1, false, null, true));
        // 布尔位串按 `t`/`f` 返回时保持布尔语义。
        assertEquals(true, method.invoke(null, bytesResultSet(new byte[] { 't' }), columnMeta(Types.BIT, "bit", 1), 1, false, null, true));
        assertEquals(false, method.invoke(null, bytesResultSet(new byte[] { 'f' }), columnMeta(Types.BIT, "bit", 1), 1, false, null, true));
        // 位宽超出载荷容量（不可信的元数据）时保持原来的 `0x..` 展示。
        assertEquals("0x0102", method.invoke(null, bytesResultSet(new byte[] { 0x01, 0x02 }), columnMeta(Types.BIT, "BIT", 24), 1, false, null, true));
        // 没有声明位宽时按数值的最短位宽展开。
        assertEquals("100000010", method.invoke(null, bytesResultSet(new byte[] { 0x01, 0x02 }), columnMeta(Types.BIT, "BIT", 0), 1, false, null, true));
    }

    @Test
    void readValueDecodesBitColumnsWithoutBitStringDialects() throws Exception {
        Method method = bitStringReadValue();

        // 自定义/代理 JDBC URL 不会命中 BIT_STRING_JDBC_URL_PREFIXES。此时 bit 列仍必须按位串展示，
        // 否则 getObject() 的裸字节会渲染成 0x00/0x01（金仓 MySQL 兼容模式的 bit(1) 就是这么报的）。
        assertEquals("0", method.invoke(null, objectResultSet(new byte[] { 0x00 }), columnMeta(Types.BIT, "bit", 1), 1, false, null, false));
        assertEquals("1", method.invoke(null, objectResultSet(new byte[] { 0x01 }), columnMeta(Types.BIT, "bit", 1), 1, false, null, false));
        assertEquals("10101010", method.invoke(null, objectResultSet(new byte[] { (byte) 0xaa }), columnMeta(Types.BIT, "bit(8)", 8), 1, false, null, false));
        assertEquals("0", method.invoke(null, objectResultSet(new byte[] { '0' }), columnMeta(Types.OTHER, "varbit", 1), 1, false, null, false));
        // 位宽不可信时保持原来的 0x.. 展示，不静默截断。
        assertEquals("0x0102", method.invoke(null, objectResultSet(new byte[] { 0x01, 0x02 }), columnMeta(Types.BIT, "bit(24)", 24), 1, false, null, false));
        // 非位串列的裸字节不受影响。
        assertEquals("0x00", method.invoke(null, objectResultSet(new byte[] { 0x00 }), columnMeta(Types.BINARY, "bytea", 1), 1, false, null, false));
    }

    @Test
    void readValueRendersTinyInt1BitColumnsAsNumbers() throws Exception {
        Method method = bitStringReadValue();

        // Connector/J 默认把 tinyint(1) 上报成 Types.BIT（位宽 1），超出 0/1 的载荷是数值列，
        // 截成单个比特会静默丢数据（2 显示成 "0"、3 显示成 "1"），必须按有符号字节十进制展示。
        assertEquals(Byte.valueOf((byte) 2), method.invoke(null, bytesResultSet(new byte[] { 2 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        assertEquals(Byte.valueOf((byte) 127), method.invoke(null, bytesResultSet(new byte[] { 127 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        assertEquals(Byte.valueOf((byte) -1), method.invoke(null, bytesResultSet(new byte[] { (byte) 0xff }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        // 真正的 bit(1) 载荷仍是 0/1，按位串展示。
        assertEquals("0", method.invoke(null, bytesResultSet(new byte[] { 0x00 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
        assertEquals("1", method.invoke(null, bytesResultSet(new byte[] { 0x01 }), columnMeta(Types.BIT, "BIT", 1), 1, false, null, true));
    }

    @Test
    void readValueDoesNotTreatMultiBitPayloadsAsBooleanText() throws Exception {
        Method method = bitStringReadValue();

        // bit(8) 的裸载荷恰好等于 't'/'f' 的字节值时是位字段而不是布尔文本，按位串展开。
        assertEquals("01110100", method.invoke(null, bytesResultSet(new byte[] { 't' }), columnMeta(Types.BIT, "BIT", 8), 1, false, null, true));
        assertEquals("01100110", method.invoke(null, bytesResultSet(new byte[] { 'f' }), columnMeta(Types.BIT, "BIT", 8), 1, false, null, true));
    }

    @Test
    void readValueKeepsDriverBooleanWhenBitColumnCannotBeReadAsBytes() throws Exception {
        Method method = bitStringReadValue();
        // mssql-jdbc 拒绝把 BIT 读成 byte[]，此时必须保持驱动返回的布尔值。
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getBytes" -> throw new SQLException("The conversion from bit to byte[] is not supported.");
                case "getObject" -> Boolean.TRUE;
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals(true, method.invoke(null, rs, columnMeta(Types.BIT, "bit", 1), 1, false, null, true));
    }

    @Test
    void readValueKeepsBooleanSourceColumnBoolean() throws Exception {
        Method method = bitStringReadValue();
        // 金仓的布尔列同样上报 Types.BIT，不能被当成位字段。
        ResultSet rs = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getBytes" -> new byte[] { 't' };
                case "getObject" -> Boolean.TRUE;
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals(true, method.invoke(null, rs, columnMeta(Types.BIT, "bool", 1), 1, false, null, true));
    }

    @Test
    void bitStringColumnsMatchOnlyBitFieldDialects() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("usesBitStringColumns", JsonNode.class);
        method.setAccessible(true);

        assertTrue((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:mysql://db:3306/demo\" }")));
        assertTrue((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:mariadb://db:3306/demo\" }")));
        assertTrue((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:kingbase8://db:54321/demo\" }")));
        assertTrue((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:postgresql://db:5432/demo\" }")));
        assertTrue((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:vastbase://db:5432/demo\" }")));
        assertFalse((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:sqlserver://db:1433;databaseName=demo\" }")));
        assertFalse((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:oracle:thin:@db:1521/XE\" }")));
        assertFalse((Boolean) method.invoke(null, MAPPER.readTree("{ \"connection_string\": \"jdbc:h2:mem:dbx\" }")));
    }

    @Test
    void readValueUsesJdbcBooleanAccessForBooleanColumns() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class
        );
        method.setAccessible(true);

        assertEquals(true, method.invoke(null, booleanResultSet(true), columnMeta(Types.BOOLEAN), 1, false));
        assertEquals(false, method.invoke(null, booleanResultSet(false), columnMeta(Types.BOOLEAN), 1, false));
        assertEquals(null, method.invoke(null, booleanResultSet(null), columnMeta(Types.BOOLEAN), 1, false));
    }

    @Test
    void executeQueryPreservesOracleDateTimeComponent() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new OracleDateDriver(
            new Timestamp[] { Timestamp.valueOf("2026-08-12 10:30:03") },
            calls
        );
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:oracle:dbx-date:single" }
            """;
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": %s,
                  "sql": "SELECT created_at FROM events"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals("2026-08-12 10:30:03.0", response.path("result").path("rows").path(0).path(0).asText());
            assertEquals(List.of("getTimestamp"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void implicitOracleResultFeedsDirectAndPagedReadersWithoutReplayingTheBlock() throws Exception {
        for (String method : List.of("executeQuery", "executeQueryPage")) {
            List<String> calls = new ArrayList<>();
            JsonNode response = implicitOracleQuery(method,
                "/* demo */ DECLARE c SYS_REFCURSOR; BEGIN OPEN c FOR SELECT 1 FROM dual; dbms_sql.return_result(c); END;", calls, true);
            assertFalse(response.has("error"), response.toString());
            assertEquals("one", response.path("result").path("rows").path(0).path(0).asText());
            assertEquals(List.of("execute", "getMoreResults", "getResultSet"), calls);
            if (method.equals("executeQueryPage")) {
                assertEquals("two", response.path("next").path("rows").path(0).path(0).asText());
                assertFalse(response.path("next").path("has_more").asBoolean());
            } else {
                assertEquals("two", response.path("result").path("rows").path(1).path(0).asText());
            }
        }
    }

    @Test
    void implicitOracleResultRecognizesQuotedCallsAndHashInIdentifiers() throws Exception {
        for (String sql : List.of(
            "BEGIN \"SYS\".\"DBMS_SQL\".\"RETURN_RESULT\"(c); END;",
            "BEGIN v# := 1; DBMS_SQL /* cursor */ . \"RETURN_RESULT\"(c); END;",
            "DECLARE v# NUMBER; BEGIN \"DBMS_SQL\".return_result(c); END;"
        )) {
            List<String> calls = new ArrayList<>();
            JsonNode response = implicitOracleQuery("executeQuery", sql, calls, true);
            assertFalse(response.has("error"), response.toString());
            assertEquals("one", response.path("result").path("rows").path(0).path(0).asText(), sql);
            assertEquals(List.of("execute", "getMoreResults", "getResultSet"), calls);
        }
    }

    @Test
    void implicitOracleResultDoesNotMatchQuotedTextOrPartOfAName() throws Exception {
        for (String sql : List.of(
            "BEGIN v := q'[it's DBMS_SQL.RETURN_RESULT(c)]'; END;",
            "BEGIN v := \"DBMS_SQL.RETURN_RESULT(c)\"; END;",
            "BEGIN custom#DBMS_SQL.RETURN_RESULT(c); END;",
            "BEGIN \"dbms_sql\".\"RETURN_RESULT\"(c); END;"
        )) {
            List<String> calls = new ArrayList<>();
            JsonNode response = implicitOracleQuery("executeQuery", sql, calls, false);
            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("execute"), calls, sql);
        }
    }

    @Test
    void implicitOracleResultIgnoresCommentsStringsAndDml() throws Exception {
        for (String sql : List.of("BEGIN NULL; -- DBMS_SQL.RETURN_RESULT(c);\nEND;",
                "BEGIN v := 'dbms_sql.return_result(c)'; END;", "UPDATE t SET n = 2")) {
            List<String> calls = new ArrayList<>();
            JsonNode response = implicitOracleQuery("executeQuery", sql, calls, false);
            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("execute"), calls);
            assertEquals(1, response.path("result").path("affected_rows").asInt());
        }
    }

    @Test
    void implicitOracleResultPreservesCountWhenThereIsNoCursor() throws Exception {
        List<String> calls = new ArrayList<>();
        JsonNode response = implicitOracleQuery("executeQuery", "BEGIN IF FALSE THEN DBMS_SQL.RETURN_RESULT(c); END IF; END;", calls, false);
        assertFalse(response.has("error"), response.toString());
        assertEquals(List.of("execute", "getMoreResults"), calls);
        assertEquals(1, response.path("result").path("affected_rows").asInt());
    }

    private JsonNode implicitOracleQuery(String method, String sql, List<String> calls, boolean hasCursor) throws Exception {
        Statement statement = (Statement) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Statement.class },
            (proxy, action, args) -> switch (action.getName()) {
                case "execute" -> {
                    calls.add("execute");
                    yield false;
                }
                case "executeQuery" -> throw new SQLException("unexpected replay");
                case "getUpdateCount" -> calls.contains("getMoreResults") ? -1 : 1;
                case "getMoreResults" -> {
                    calls.add("getMoreResults");
                    yield hasCursor;
                }
                case "getResultSet" -> {
                    calls.add("getResultSet");
                    yield rowsResultSet(new String[] { "VALUE" }, new Object[][] { { "one" }, { "two" } });
                }
                default -> defaultValue(action.getReturnType());
            }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Connection.class },
            (proxy, action, args) -> switch (action.getName()) {
                case "createStatement" -> statement;
                case "getAutoCommit", "isValid" -> true;
                default -> defaultValue(action.getReturnType());
            }
        );
        Driver driver = testDriver("jdbc:oracle:implicit:", conn);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:oracle:implicit:demo" }
            """;
        try {
            JsonNode response = request(method, """
                { "connection": %s, "sql": %s, "pageSize": 1, "maxRows": 10 }
                """.formatted(connection, MAPPER.writeValueAsString(sql)));
            if (response.path("result").path("has_more").asBoolean()) {
                JsonNode next = request("fetchQueryPage", """
                    { "connection": %s, "sessionId": "%s", "pageSize": 1 }
                    """.formatted(connection, response.path("result").path("session_id").asText()));
                ((ObjectNode) response).set("next", next.path("result"));
            }
            return response;
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void pagedQueryPreservesOracleDateTimeAcrossPages() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new OracleDateDriver(
            new Timestamp[] {
                Timestamp.valueOf("2026-08-12 10:30:01"),
                Timestamp.valueOf("2026-08-12 10:30:02"),
                Timestamp.valueOf("2026-08-12 10:30:03")
            },
            calls
        );
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:oracle:dbx-date:paged" }
            """;
        try {
            JsonNode first = request("executeQueryPage", """
                {
                  "connection": %s,
                  "sql": "SELECT created_at FROM events",
                  "pageSize": 1,
                  "maxRows": 10
                }
                """.formatted(connection));

            assertFalse(first.has("error"), first.toString());
            assertEquals("2026-08-12 10:30:01.0", first.path("result").path("rows").path(0).path(0).asText());
            String sessionId = first.path("result").path("session_id").asText();

            JsonNode second = request("fetchQueryPage", """
                {
                  "connection": %s,
                  "sessionId": "%s",
                  "pageSize": 1
                }
                """.formatted(connection, sessionId));
            assertFalse(second.has("error"), second.toString());
            assertEquals("2026-08-12 10:30:02.0", second.path("result").path("rows").path(0).path(0).asText());

            JsonNode third = request("fetchQueryPage", """
                {
                  "connection": %s,
                  "sessionId": "%s",
                  "pageSize": 1
                }
                """.formatted(connection, second.path("result").path("session_id").asText()));
            assertFalse(third.has("error"), third.toString());
            assertEquals("2026-08-12 10:30:03.0", third.path("result").path("rows").path(0).path(0).asText());
            assertEquals(false, third.path("result").path("has_more").asBoolean());
            assertEquals(List.of("getTimestamp", "getTimestamp", "getTimestamp"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void executeQueryHonorsMaxRowsAndAcceptsExecutionOptions() throws Exception {
        JsonNode response = request("executeQuery", """
            {
              "connection": %s,
              "sql": "SELECT * FROM (VALUES (1), (2)) AS t(n)",
              "maxRows": 1,
              "fetchSize": 1,
              "timeoutSecs": 60
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.path("result").path("rows").size());
        assertEquals(true, response.path("result").path("truncated").asBoolean());
    }

    @Test
    void executeQueryFallsBackWhenExecutedStatementReturnsNullResultSet() throws Exception {
        Driver driver = new BrokenResultSetDriver("jdbc:dbx-null-execute-rs:", true, -1);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-null-execute-rs:demo",
                    "connect_timeout_secs": 30
                  },
                  "sql": "SELECT v FROM meters"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("VALUE", response.path("result").path("columns").path(0).asText());
            assertEquals("row-value", response.path("result").path("rows").path(0).path(0).asText());
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void executeQueryFallsBackForQuerySqlWithoutUpdateCount() throws Exception {
        Driver driver = new BrokenResultSetDriver("jdbc:dbx-no-result-flag:", false, -1);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-no-result-flag:demo",
                    "connect_timeout_secs": 30
                  },
                  "sql": "-- generated preview\\nSHOW TABLES"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("row-value", response.path("result").path("rows").path(0).path(0).asText());
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void taosQuerySqlUsesExecuteQueryDirectly() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new BrokenResultSetDriver("jdbc:taos:", true, -1, calls);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": {
                    "connection_string": "jdbc:taos://dbx-fake:6030/power",
                    "connect_timeout_secs": 30
                  },
                  "sql": "SELECT v FROM meters"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("row-value", response.path("result").path("rows").path(0).path(0).asText());
            assertEquals(List.of("createStatement", "executeQuery", "createStatement", "executeQuery"), calls);
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void tdengineUrlsApplyDatabaseClientInfoBeforeCreatingStatement() throws Exception {
        for (String url : List.of(
            "jdbc:taos://dbx-fake:6030",
            "jdbc:taos-ws://dbx-fake:6041",
            "jdbc:taos-rs://dbx-fake:6041"
        )) {
            List<String> calls = new ArrayList<>();
            String prefix = url.substring(0, url.indexOf("//"));
            Driver driver = new BrokenResultSetDriver(prefix, true, -1, calls);
            DriverManager.registerDriver(driver);
            String connection = """
                {
                  "connection_string": "%s",
                  "connect_timeout_secs": 30
                }
                """.formatted(url);
            try {
                JsonNode response = request("executeQuery", """
                    {
                      "connection": %s,
                      "database": "bopu_light",
                      "sql": "SELECT v FROM meters"
                    }
                    """.formatted(connection));

                assertFalse(response.has("error"), response.toString());
                assertEquals(
                    List.of(
                        "setCatalog:bopu_light",
                        "setClientInfo:dbname:bopu_light",
                        "createStatement",
                        "executeQuery",
                        "createStatement",
                        "executeQuery"
                    ),
                    calls,
                    url
                );
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    @Test
    void ordinaryJdbcDatabaseContextDoesNotSetTdengineClientInfo() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new BrokenResultSetDriver("jdbc:dbx-context:", true, -1, calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:dbx-context:demo",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": %s,
                  "database": "app",
                  "sql": "SELECT v FROM meters"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("setCatalog:app", "createStatement", "execute", "executeQuery"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void tdengineBlankDatabaseSkipsDatabaseContext() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new BrokenResultSetDriver("jdbc:taos-rs:", true, -1, calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:taos-rs://dbx-fake:6041",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("executeQuery", """
                {
                  "connection": %s,
                  "database": "   ",
                  "sql": "SELECT v FROM meters"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("createStatement", "executeQuery", "createStatement", "executeQuery"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void tdengineClientInfoCompatibilityFailuresDoNotBlockQueries() throws Exception {
        for (Throwable failure : List.of(
            new SQLClientInfoException(),
            new UnsupportedOperationException("unsupported"),
            new AbstractMethodError("unsupported")
        )) {
            List<String> calls = new ArrayList<>();
            Driver driver = new BrokenResultSetDriver("jdbc:taos-rs:", true, -1, calls, failure);
            DriverManager.registerDriver(driver);
            String connection = """
                {
                  "connection_string": "jdbc:taos-rs://dbx-fake:6041",
                  "connect_timeout_secs": 30
                }
                """;
            try {
                JsonNode response = request("executeQuery", """
                    {
                      "connection": %s,
                      "database": "bopu_light",
                      "sql": "SELECT v FROM meters"
                    }
                    """.formatted(connection));

                assertFalse(response.has("error"), failure.getClass().getSimpleName() + ": " + response);
                assertEquals("setCatalog:bopu_light", calls.get(0));
                assertEquals("setClientInfo:dbname:bopu_light", calls.get(1));
                assertEquals("executeQuery", calls.get(calls.size() - 1));
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    @Test
    void connectionUsernameWithMultipleAtSignsIsPassedToDriverProperties() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-proxysql-form:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-proxysql-form://127.0.0.1:6033/example",
                    "username": "xxxxx@db_readonly@127.0.0.1",
                    "password": "p@wd",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("jdbc:dbx-proxysql-form://127.0.0.1:6033/example", driver.urls.get(0));
            assertEquals("xxxxx@db_readonly@127.0.0.1", driver.properties.get(0).getProperty("user"));
            assertEquals("p@wd", driver.properties.get(0).getProperty("password"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void jdbcUrlUserParamsWithMultipleAtSignsAreDecodedIntoDriverProperties() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-proxysql-url:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-proxysql-url://127.0.0.1:6033/example?socketTimeout=5&user=xxxxx%40db_readonly%40127.0.0.1&password=p%40wd&useSSL=false",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("jdbc:dbx-proxysql-url://127.0.0.1:6033/example?socketTimeout=5&useSSL=false", driver.urls.get(0));
            assertEquals("xxxxx@db_readonly@127.0.0.1", driver.properties.get(0).getProperty("user"));
            assertEquals("p@wd", driver.properties.get(0).getProperty("password"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void jdbcUrlCredentialExtractionKeepsSemicolonInsidePasswordValue() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-proxysql-semicolon-password:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-proxysql-semicolon-password://127.0.0.1:6033/example?password=p;ss&useSSL=false",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("jdbc:dbx-proxysql-semicolon-password://127.0.0.1:6033/example?useSSL=false", driver.urls.get(0));
            assertEquals("p;ss", driver.properties.get(0).getProperty("password"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void jdbcUrlCredentialExtractionPreservesDecodedWhitespace() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-proxysql-space-password:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-proxysql-space-password://127.0.0.1:6033/example?user=tenant%40host&password=%20secret%20&useSSL=false",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("jdbc:dbx-proxysql-space-password://127.0.0.1:6033/example?useSSL=false", driver.urls.get(0));
            assertEquals("tenant@host", driver.properties.get(0).getProperty("user"));
            assertEquals(" secret ", driver.properties.get(0).getProperty("password"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void explicitConnectionCredentialsOverrideJdbcUrlCredentialParams() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-proxysql-override:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:dbx-proxysql-override://127.0.0.1:6033/example?user=url%40tenant&password=url-secret&useSSL=false",
                    "username": "form@tenant@host",
                    "password": "form-secret",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("jdbc:dbx-proxysql-override://127.0.0.1:6033/example?useSSL=false", driver.urls.get(0));
            assertEquals("form@tenant@host", driver.properties.get(0).getProperty("user"));
            assertEquals("form-secret", driver.properties.get(0).getProperty("password"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void connectTimeoutIsMappedToDriverProperties() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyConnectTimeout", JsonNode.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();
        JsonNode connection = MAPPER.readTree("""
            { "connect_timeout_secs": 45 }
            """);

        method.invoke(null, connection, properties);

        assertEquals("45", properties.getProperty("loginTimeout"));
        assertEquals("45", properties.getProperty("connectTimeout"));
    }

    @Test
    void mysqlConnectTimeoutSecondsAreMappedToMilliseconds() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyConnectTimeout", JsonNode.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:mysql://ddb.example.test:6000/app",
              "jdbc_driver_class": "com.mysql.cj.jdbc.Driver",
              "connect_timeout_secs": 45
            }
            """);

        method.invoke(null, connection, properties);

        assertEquals("45", properties.getProperty("loginTimeout"));
        assertEquals("45000", properties.getProperty("connectTimeout"));
    }

    @Test
    void explicitJdbcUrlConnectTimeoutIsNotOverridden() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyConnectTimeout", JsonNode.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:mysql://ddb.example.test:6000/app?connectTimeout=5000",
              "connect_timeout_secs": 45
            }
            """);

        method.invoke(null, connection, properties);

        assertEquals("45", properties.getProperty("loginTimeout"));
        assertFalse(properties.containsKey("connectTimeout"));
    }

    @Test
    void duckDbConnectTimeoutDoesNotInjectUnsupportedProperties() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyConnectTimeout", JsonNode.class, Properties.class);
        method.setAccessible(true);
        int previousTimeout = DriverManager.getLoginTimeout();
        try {
            for (String url : List.of("jdbc:duckdb:", "jdbc:duckdb:/tmp/example.duckdb", "JDBC:DUCKDB:")) {
                JsonNode connection = MAPPER.createObjectNode()
                    .put("connection_string", url)
                    .put("connect_timeout_secs", 45);
                Properties properties = new Properties();
                properties.setProperty("duckdb_read_only", "true");
                method.invoke(null, connection, properties);
                assertEquals("true", properties.getProperty("duckdb_read_only"));
                assertFalse(properties.containsKey("loginTimeout"), url);
                assertFalse(properties.containsKey("connectTimeout"), url);
                assertEquals(45, DriverManager.getLoginTimeout());
            }
        } finally {
            DriverManager.setLoginTimeout(previousTimeout);
        }
    }

    @Test
    void duckDbInMemoryConnectionExecutesQueries() throws Exception {
        JsonNode response = request("executeQuery", """
            {
              "connection": {
                "connection_string": "jdbc:duckdb:",
                "connect_timeout_secs": 45
              },
              "sql": "SELECT 42 AS answer"
            }
            """);
        assertFalse(response.has("error"), response.toString());
        assertEquals(42, response.path("result").path("rows").path(0).path(0).asInt());
    }

    @Test
    void duckDbFileConnectionPersistsDataAcrossReconnects(@TempDir Path directory) throws Exception {
        ObjectNode connection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:duckdb:" + directory.resolve("example.duckdb"))
            .put("connect_timeout_secs", 45);
        for (String sql : List.of("CREATE TABLE example (id INTEGER)", "INSERT INTO example VALUES (42)")) {
            ObjectNode requestParams = MAPPER.createObjectNode();
            requestParams.set("connection", connection);
            requestParams.put("sql", sql);
            JsonNode response = request("executeQuery", requestParams.toString());
            assertFalse(response.has("error"), response.toString());
        }
        JsonNode closed = request("close", MAPPER.createObjectNode().set("connection", connection).toString());
        assertFalse(closed.has("error"), closed.toString());
        ObjectNode params = MAPPER.createObjectNode();
        params.set("connection", connection);
        params.put("sql", "SELECT id FROM example");
        JsonNode response = request("executeQuery", params.toString());
        assertFalse(response.has("error"), response.toString());
        assertEquals(42, response.path("result").path("rows").path(0).path(0).asInt());
    }

    @Test
    void ordinaryConnectionsEnableAutoCommitWhenDriverDefaultsToManualTransactions() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "configureOrdinaryAutoCommit",
            Connection.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();

        method.invoke(null, pagedQueryConnection(calls, false));

        assertEquals(List.of("getAutoCommit", "setAutoCommit:true"), calls);
    }

    @Test
    void phoenixDirectUrlPropertiesArePassedToTheDriver() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:phoenix:");
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:phoenix:ambari01,ambari02,ambari03:2181:/hbase-unsecure;phoenix.schema.isNamespaceMappingEnabled=true;phoenix.schema.mapSystemTablesToNamespace=true;user=url-user",
              "username": "phoenix-user",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("testConnection", """
                { "connection": %s }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                "jdbc:phoenix:ambari01,ambari02,ambari03:2181:/hbase-unsecure;phoenix.schema.isNamespaceMappingEnabled=true;phoenix.schema.mapSystemTablesToNamespace=true;user=url-user",
                driver.urls.get(0)
            );
            assertEquals("true", driver.properties.get(0).getProperty("phoenix.schema.isNamespaceMappingEnabled"));
            assertEquals("true", driver.properties.get(0).getProperty("phoenix.schema.mapSystemTablesToNamespace"));
            assertEquals("phoenix-user", driver.properties.get(0).getProperty("user"));
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void phoenixConnectionUrlParamsUseSemicolonAndReachDriverProperties() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:phoenix:");
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:phoenix:zk1,zk2:2181:/hbase-unsecure",
              "url_params": "phoenix.schema.isNamespaceMappingEnabled=true;phoenix.schema.mapSystemTablesToNamespace=true",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("testConnection", """
                { "connection": %s }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                "jdbc:phoenix:zk1,zk2:2181:/hbase-unsecure;phoenix.schema.isNamespaceMappingEnabled=true;phoenix.schema.mapSystemTablesToNamespace=true",
                driver.urls.get(0)
            );
            assertEquals("true", driver.properties.get(0).getProperty("phoenix.schema.isNamespaceMappingEnabled"));
            assertEquals("true", driver.properties.get(0).getProperty("phoenix.schema.mapSystemTablesToNamespace"));
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void phoenixUrlPropertyParsingIgnoresMalformedSegmentsAndPreservesEqualsInValue() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyPhoenixUrlProperties", String.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();

        method.invoke(
            null,
            "jdbc:phoenix;broken;=ignored;phoenix.query.custom=a=b",
            properties
        );

        assertEquals("a=b", properties.getProperty("phoenix.query.custom"));
        assertFalse(properties.containsKey("broken"));
        assertFalse(properties.containsKey(""));
    }

    @Test
    void phoenixThinUsesSchemasWhenRemoteCatalogsAreUnsupported() throws Exception {
        List<String> calls = new ArrayList<>();
        SQLException unsupported = new SQLException("Remote driver error: RuntimeException: java.sql.SQLFeatureNotSupportedException");
        JsonNode response = phoenixThinDatabases(unsupported, calls);
        assertFalse(response.has("error"), response.toString());
        assertEquals(2, response.path("result").size());
        assertEquals("APP", response.path("result").get(0).path("name").asText());
        assertEquals(List.of("getCatalogs", "getSchemas", "tables:", "tables:APP", "schema:\"APP\"", "SELECT 1"), calls);
    }

    @Test
    void phoenixThinUsesSchemasWhenNoCatalogsAreReturned() throws Exception {
        List<String> calls = new ArrayList<>();
        JsonNode response = phoenixThinDatabases(null, calls);
        assertFalse(response.has("error"), response.toString());
        assertEquals(2, response.path("result").size());
        assertEquals(List.of("getCatalogs", "getSchemas", "tables:", "tables:APP", "schema:\"APP\"", "SELECT 1"), calls);
    }

    @Test
    void phoenixThinKeepsTransportFailuresVisible() throws Exception {
        List<String> calls = new ArrayList<>();
        JsonNode response = phoenixThinDatabases(new SQLException("transport failed", "08006"), calls);
        assertEquals("transport failed", response.path("error").path("message").asText());
        assertEquals(List.of("getCatalogs"), calls);
    }

    @Test
    void phoenixThinKeepsDefaultSchemaAloneAndAlongsideNamedSchemas() throws Exception {
        for (boolean mixed : List.of(false, true)) {
            List<String> calls = new ArrayList<>();
            Object[][] schemas = mixed ? new Object[][] { { "APP" }, { null }, { " " } } : new Object[][] { { null } };
            JsonNode response = phoenixThinDatabases(null, calls, schemas, true, true);
            assertFalse(response.has("error"), response.toString());
            assertEquals(mixed ? 2 : 1, response.path("result").size());
            assertEquals("", response.path("result").get(0).get("name").asText());
            assertEquals(List.of("getCatalogs", "getSchemas", "tables:", "schema:\"APP\"", "SELECT 1", "schema:\"\"", "SELECT 1"), calls);
        }
    }

    @Test
    void phoenixThinFindsDefaultTablesWithoutDefaultSchemaRegistryEntry() throws Exception {
        List<String> calls = new ArrayList<>();
        JsonNode response = phoenixThinDatabases(null, calls, new Object[][] { { "APP" } }, true, true);
        assertFalse(response.has("error"), response.toString());
        assertEquals("", response.path("result").get(0).get("name").asText());
        assertEquals("APP", response.path("result").get(1).get("name").asText());
        assertEquals(List.of("getCatalogs", "getSchemas", "tables:", "tables:", "schema:\"APP\"", "SELECT 1", "schema:\"\"", "SELECT 1"), calls);
    }

    @Test
    void phoenixThinResetsTheEffectiveSchemaBeforeRunningUnqualifiedSql() throws Exception {
        try (Connection server = DriverManager.getConnection("jdbc:h2:mem:phoenix_schema_switch", "sa", "");
             Statement setup = server.createStatement()) {
            setup.execute("CREATE SCHEMA SALES");
            setup.execute("CREATE SCHEMA \"Sales\"");
            setup.execute("CREATE TABLE SALES.LOGS AS SELECT 'uppercase' AS SCOPE_NAME");
            setup.execute("CREATE TABLE \"Sales\".LOGS AS SELECT 'named' AS SCOPE_NAME");
            setup.execute("CREATE TABLE PUBLIC.LOGS AS SELECT 'default' AS SCOPE_NAME");
            boolean[] ignoreReset = { false };
            List<String> executions = new ArrayList<>();
            Connection thin = (Connection) Proxy.newProxyInstance(
                getClass().getClassLoader(), new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "setSchema" -> {
                        String value = (String) args[0];
                        // 模拟远端忽略空属性，Phoenix将带引号的空标识符规范化为默认模式。
                        if (value != null && !value.isEmpty()) {
                            String effectiveSchema = value.charAt(0) == '"'
                                ? value.substring(1, value.length() - 1)
                                : value.toUpperCase(Locale.ROOT);
                            if (!effectiveSchema.isEmpty()) server.setSchema(effectiveSchema);
                            else if (!ignoreReset[0]) server.setSchema("PUBLIC");
                        }
                        yield null;
                    }
                    case "getSchema" -> "PUBLIC".equals(server.getSchema()) ? "" : server.getSchema();
                    case "createStatement" -> {
                        executions.add(server.getSchema());
                        yield server.createStatement();
                    }
                    case "isValid", "getAutoCommit" -> true;
                    default -> defaultValue(method.getReturnType());
                }
            );
            Driver driver = testDriver("jdbc:phoenix:thin:", thin);
            DriverManager.registerDriver(driver);
            String connection = """
                { "connection_string": "jdbc:phoenix:thin:url=http://example.test:8765" }
                """;
            String query = """
                { "connection": %s, "database": "%s", "sql": "SELECT SCOPE_NAME FROM LOGS" }
                """;
            try {
                String named = query.formatted(connection, "Sales");
                String unqualified = query.formatted(connection, "");
                assertEquals("named", request("executeQuery", named).at("/result/rows/0/0").asText());
                assertEquals("default", request("executeQuery", unqualified).at("/result/rows/0/0").asText());
                assertEquals("named", request("executeQuery", named).at("/result/rows/0/0").asText());
                ignoreReset[0] = true;
                assertTrue(request("executeQuery", unqualified).has("error"));
                assertEquals(List.of("Sales", "PUBLIC", "Sales"), executions);
                ignoreReset[0] = false;
                assertEquals("default", request("executeQueryPage", unqualified).at("/result/rows/0/0").asText());
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    private JsonNode phoenixThinDatabases(SQLException failure, List<String> calls) throws Exception {
        return phoenixThinDatabases(failure, calls, new Object[][] { { "APP" }, { "SYSTEM" }, { "APP" } }, false, false);
    }

    private JsonNode phoenixThinDatabases(SQLException failure, List<String> calls, Object[][] schemas,
                                           boolean defaultTables, boolean checkDefault) throws Exception {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getCatalogs" -> {
                    calls.add("getCatalogs");
                    if (failure != null) throw failure;
                    yield rowsResultSet(new String[] { "TABLE_CAT" }, new Object[0][]);
                }
                case "getTableTypes" -> tableTypesResultSet(new String[] { "TABLE" });
                case "getTables" -> {
                    assertNull(args[0]);
                    calls.add("tables:" + args[1]);
                    Object[][] tables = "".equals(args[1]) && !defaultTables
                        ? new Object[0][]
                        : new Object[][] { { "LOGS", "TABLE", null } };
                    yield rowsResultSet(new String[] { "TABLE_NAME", "TABLE_TYPE", "REMARKS" }, tables);
                }
                case "getSchemas" -> {
                    calls.add("getSchemas");
                    yield rowsResultSet(new String[] { "TABLE_SCHEM" }, schemas);
                }
                default -> defaultValue(method.getReturnType());
            }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "getCatalog", "setCatalog" -> throw new SQLException("Remote driver error: java.sql.SQLFeatureNotSupportedException");
                case "setSchema" -> calls.add("schema:" + args[0]);
                case "isValid", "getAutoCommit" -> true;
                case "createStatement" -> Proxy.newProxyInstance(
                    getClass().getClassLoader(), new Class<?>[] { Statement.class },
                    (statement, action, values) -> {
                        if (action.getName().equals("execute")) {
                            calls.add((String) values[0]);
                            return true;
                        }
                        if (action.getName().equals("getResultSet")) return rowsResultSet(new String[] { "N" }, new Object[][] { { "1" } });
                        return defaultValue(action.getReturnType());
                    }
                );
                default -> defaultValue(method.getReturnType());
            }
        );
        Driver driver = testDriver("jdbc:phoenix:thin:", conn);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:phoenix:thin:url=http://example.test:8765" }
            """;
        try {
            JsonNode result = request("listDatabases", """
                { "connection": %s }
                """.formatted(connection));
            if (!result.has("error") && !result.path("result").isEmpty()) {
                String database = checkDefault ? "" : "APP";
                JsonNode children = request("listSchemas", """
                    { "connection": %s, "database": "%s" }
                    """.formatted(connection, database));
                assertFalse(children.has("error"), children.toString());
                assertEquals(checkDefault ? List.of() : List.of("APP"), MAPPER.convertValue(children.path("result"), List.class));
                JsonNode tables = request("listTables", """
                    { "connection": %s, "database": "%s" }
                    """.formatted(connection, database));
                assertFalse(tables.has("error"), tables.toString());
                assertEquals("LOGS", tables.path("result").path(0).path("name").asText());
                JsonNode query = request("executeQuery", """
                    { "connection": %s, "database": "APP", "sql": "SELECT 1" }
                    """.formatted(connection));
                assertFalse(query.has("error"), query.toString());
                assertEquals("1", query.path("result").path("rows").path(0).path(0).asText());
                if (checkDefault) {
                    JsonNode reset = request("executeQuery", """
                        { "connection": %s, "database": "", "sql": "SELECT 1" }
                        """.formatted(connection));
                    assertFalse(reset.has("error"), reset.toString());
                }
            }
            return result;
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void phoenixThinUrlParamsUseSemicolonSyntax() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:phoenix:thin:url=http://127.0.0.1:8765;serialization=PROTOBUF",
              "url_params": "authentication=SPNEGO"
            }
            """);

        assertEquals(
            "jdbc:phoenix:thin:url=http://127.0.0.1:8765;serialization=PROTOBUF;authentication=SPNEGO",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void nonPhoenixSemicolonUrlPropertiesAreNotCopiedToDriverProperties() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dbx-semicolon:");
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:dbx-semicolon:demo;custom.option=true",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("testConnection", """
                { "connection": %s }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertFalse(driver.properties.get(0).containsKey("custom.option"));
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void ordinaryAutoCommitConfigurationDoesNotResetExistingAutoCommit() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "configureOrdinaryAutoCommit",
            Connection.class
        );
        method.setAccessible(true);
        List<String> calls = new ArrayList<>();

        method.invoke(null, pagedQueryConnection(calls, true));

        assertEquals(List.of("getAutoCommit"), calls);
    }

    @Test
    void mysqlConnectionsDoNotForceCursorFetch() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:mysql:dbx-capture:");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                {
                  "connection": {
                    "connection_string": "jdbc:mysql:dbx-capture:demo",
                    "connect_timeout_secs": 30
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertFalse(driver.properties.get(0).containsKey("useCursorFetch"));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void postgresPagedQueryUsesCursorTransactionAndRestoresAutoCommit() throws Exception {
        Method begin = DbxJdbcPlugin.class.getDeclaredMethod(
            "beginPagedQueryTransaction",
            JsonNode.class,
            Connection.class
        );
        Method create = DbxJdbcPlugin.class.getDeclaredMethod("createPagedQueryStatement", Connection.class);
        Method restore = DbxJdbcPlugin.class.getDeclaredMethod(
            "restorePagedQueryTransaction",
            Connection.class,
            boolean.class
        );
        begin.setAccessible(true);
        create.setAccessible(true);
        restore.setAccessible(true);
        List<String> calls = new ArrayList<>();
        Connection connection = pagedQueryConnection(calls, true);
        JsonNode config = MAPPER.readTree("""
            { "connection_string": "jdbc:postgresql://127.0.0.1:5432/app" }
            """);

        boolean restoreAutoCommit = (boolean) begin.invoke(null, config, connection);
        create.invoke(null, connection);
        restore.invoke(null, connection, restoreAutoCommit);

        assertEquals(true, restoreAutoCommit);
        assertEquals(
            List.of(
                "getAutoCommit",
                "setAutoCommit:false",
                "createStatement:" + ResultSet.TYPE_FORWARD_ONLY + ":" + ResultSet.CONCUR_READ_ONLY,
                "rollback",
                "setAutoCommit:true"
            ),
            calls
        );
    }

    @Test
    void postgresPagedQueryPreservesExistingManualTransaction() throws Exception {
        Method begin = DbxJdbcPlugin.class.getDeclaredMethod(
            "beginPagedQueryTransaction",
            JsonNode.class,
            Connection.class
        );
        Method restore = DbxJdbcPlugin.class.getDeclaredMethod(
            "restorePagedQueryTransaction",
            Connection.class,
            boolean.class
        );
        begin.setAccessible(true);
        restore.setAccessible(true);
        List<String> calls = new ArrayList<>();
        Connection connection = pagedQueryConnection(calls, false);
        JsonNode config = MAPPER.readTree("""
            { "jdbc_driver_class": "org.postgresql.Driver" }
            """);

        boolean restoreAutoCommit = (boolean) begin.invoke(null, config, connection);
        restore.invoke(null, connection, restoreAutoCommit);

        assertFalse(restoreAutoCommit);
        assertEquals(List.of("getAutoCommit"), calls);
    }

    @Test
    void jdbcxHighPrivilegeExtensionsAreDisabledByDefault() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "applyJdbcxExtensionSecurity",
            JsonNode.class,
            String.class,
            Properties.class
        );
        method.setAccessible(true);
        Properties properties = new Properties();
        method.invoke(null, MAPPER.createObjectNode(), "jdbcx:shell:mysql://127.0.0.1:3306/test", properties);

        String whitelist = properties.getProperty("jdbcx.extension.whitelist");
        assertEquals("help,var,version", whitelist);
        assertFalse(whitelist.contains("shell"));
        assertFalse(whitelist.contains("script"));
        assertFalse(whitelist.contains("web"));
        assertFalse(whitelist.contains("mcp"));
    }

    @Test
    void jdbcxHighPrivilegeExtensionsRequireExplicitConnectionOptIn() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "applyJdbcxExtensionSecurity",
            JsonNode.class,
            String.class,
            Properties.class
        );
        method.setAccessible(true);
        Properties properties = new Properties();
        ObjectNode connection = MAPPER.createObjectNode();
        connection.putArray("agent_java_options").add("-Ddbx.jdbcx.allowHighPrivilegeExtensions=true");

        method.invoke(null, connection, "jdbcx:script:mysql://127.0.0.1:3306/test", properties);

        assertFalse(properties.containsKey("jdbcx.extension.whitelist"));
    }

    @Test
    void passesDriverPropertiesToDriverConnectAndInvalidatesConnectionKey() throws Exception {
        String captureUrl = "jdbc:dbx-props-capture://127.0.0.1:5236/test";
        List<Properties> capturedProps = new ArrayList<>();
        Properties metadataProps = new Properties();
        Driver driver = new Driver() {
            @Override
            public Connection connect(String url, Properties info) {
                if (!acceptsURL(url)) return null;
                Properties copy = new Properties();
                if (info != null) copy.putAll(info);
                capturedProps.add(copy);
                return (Connection) Proxy.newProxyInstance(
                    getClass().getClassLoader(),
                    new Class<?>[]{Connection.class},
                    (proxy, method, args) -> switch (method.getName()) {
                        case "isClosed" -> false;
                        case "getAutoCommit" -> true;
                        case "isValid" -> true;
                        case "getMetaData" -> (DatabaseMetaData) Proxy.newProxyInstance(
                            getClass().getClassLoader(),
                            new Class<?>[]{DatabaseMetaData.class},
                            (mProxy, mMethod, mArgs) -> switch (mMethod.getName()) {
                                case "getDatabaseProductName" -> "CustomSM";
                                case "getDatabaseProductVersion" -> "1.0";
                                case "getDriverName" -> "CustomSMDriver";
                                case "getDriverVersion" -> "1.0";
                                case "getIdentifierQuoteString" -> "\"";
                                default -> mMethod.getReturnType() == boolean.class ? false
                                    : mMethod.getReturnType() == int.class ? 0 : null;
                            }
                        );
                        case "close", "setAutoCommit" -> null;
                        default -> method.getReturnType() == boolean.class ? false
                            : method.getReturnType() == int.class ? 0 : null;
                    }
                );
            }
            @Override public boolean acceptsURL(String url) { return captureUrl.equals(url) || url.startsWith("jdbcx:dbx-props-capture:"); }
            @Override
            public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
                metadataProps.putAll(info);
                DriverPropertyInfo secret = new DriverPropertyInfo("keyStorePwd", info.getProperty("keyStorePwd"));
                secret.choices = new String[] {secret.value};
                return new DriverPropertyInfo[] {secret, new DriverPropertyInfo("passcode", info.getProperty("passcode"))};
            }
            @Override public int getMajorVersion() { return 1; }
            @Override public int getMinorVersion() { return 0; }
            @Override public boolean jdbcCompliant() { return false; }
            @Override public java.util.logging.Logger getParentLogger() { return java.util.logging.Logger.getGlobal(); }
        };
        DriverManager.registerDriver(driver);
        String connA = """
            {
              "connection_string": "%s",
              "username": "SYSDBA",
              "password": "explicit-secret",
              "jdbc_driver_properties": {
                "  cipherPath  ": "/opt/sm/certs",
                "   ": "ignored",
                "sm4Mode": "CBC",
                "user": "should-not-overwrite",
                "password": ""
              }
            }
            """.formatted(captureUrl);
        String connASameOrder = """
            {
              "connection_string": "%s",
              "username": "SYSDBA",
              "password": "explicit-secret",
              "jdbc_driver_properties": {
                "sm4Mode": "CBC",
                "cipherPath": "/opt/sm/certs",
                "user": "should-not-overwrite",
                "password": ""
              }
            }
            """.formatted(captureUrl);
        String connB = """
            {
              "connection_string": "%s",
              "username": "SYSDBA",
              "password": "explicit-secret",
              "jdbc_driver_properties": {
                "cipherPath": "/opt/sm/certs",
                "sm4Mode": "ECB"
              }
            }
            """.formatted(captureUrl);
        String connFallbackCreds = """
            {
              "connection_string": "%s",
              "username": "",
              "password": "",
              "jdbc_driver_properties": {
                "user": "prop-user",
                "password": "prop-password",
                "customFlag": "true"
              }
            }
            """.formatted(captureUrl);
        String connJdbcxAttempt = """
            {
              "connection_string": "jdbcx:dbx-props-capture://127.0.0.1/test",
              "jdbc_driver_properties": {
                "jdbcx.extension.whitelist": "shell,script,web,mcp",
                "keyStorePwd": "metadata-secret",
                "passcode": "driver-passcode",
                "sm4Mode": "CBC"
              }
            }
            """;
        try {
            JsonNode resA = request("testConnection", "{\"connection\":" + connA + "}");
            assertFalse(resA.has("error"), resA.toString());
            assertEquals(1, capturedProps.size());
            assertEquals("SYSDBA", capturedProps.get(0).getProperty("user"));
            assertEquals("explicit-secret", capturedProps.get(0).getProperty("password"));
            assertEquals("/opt/sm/certs", capturedProps.get(0).getProperty("cipherPath"));
            assertEquals("CBC", capturedProps.get(0).getProperty("sm4Mode"));
            assertFalse(capturedProps.get(0).containsKey("   "));

            // Reordered logically identical properties reuse the shared connection.
            JsonNode resSame = request("testConnection", "{\"connection\":" + connASameOrder + "}");
            assertFalse(resSame.has("error"), resSame.toString());
            assertEquals(1, capturedProps.size());

            // Changing a driver property invalidates the shared connection key and opens a new connection.
            JsonNode resB = request("testConnection", "{\"connection\":" + connB + "}");
            assertFalse(resB.has("error"), resB.toString());
            assertEquals(2, capturedProps.size());
            assertEquals("ECB", capturedProps.get(1).getProperty("sm4Mode"));

            // Blank main credentials allow user/password from jdbc_driver_properties.
            JsonNode resFallback = request("testConnection", "{\"connection\":" + connFallbackCreds + "}");
            assertFalse(resFallback.has("error"), resFallback.toString());
            assertEquals(3, capturedProps.size());
            assertEquals("prop-user", capturedProps.get(2).getProperty("user"));
            assertEquals("prop-password", capturedProps.get(2).getProperty("password"));
            assertEquals("true", capturedProps.get(2).getProperty("customFlag"));

            // JDBCX extension whitelist security gate cannot be bypassed via driver properties.
            JsonNode metadata = request("connectionParameters", "{\"connection\":" + connJdbcxAttempt + "}");
            assertFalse(metadata.has("error"), metadata.toString());
            assertEquals("help,var,version", metadataProps.getProperty("jdbcx.extension.whitelist"));
            assertEquals("CBC", metadataProps.getProperty("sm4Mode"));
            assertEquals("metadata-secret", metadataProps.getProperty("keyStorePwd"));
            assertEquals("driver-passcode", metadataProps.getProperty("passcode"));
            assertTrue(metadata.path("result").path(0).path("secret").asBoolean());
            assertTrue(metadata.path("result").path(1).path("secret").asBoolean());
            assertFalse(metadata.toString().contains("metadata-secret"));
            assertFalse(metadata.toString().contains("driver-passcode"));
            assertEquals(3, capturedProps.size());

            JsonNode resJdbcx = request("testConnection", "{\"connection\":" + connJdbcxAttempt + "}");
            assertFalse(resJdbcx.has("error"), resJdbcx.toString());
            assertEquals(4, capturedProps.size());
            assertEquals("help,var,version", capturedProps.get(3).getProperty("jdbcx.extension.whitelist"));
            assertEquals("CBC", capturedProps.get(3).getProperty("sm4Mode"));
        } finally {
            closeAndDeregister(connJdbcxAttempt, driver);
        }
    }

    @Test
    void jdbcxHighPrivilegeExtensionChangeInvalidatesOnlyJdbcxConnections() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("connectionKey", JsonNode.class);
        method.setAccessible(true);
        ObjectNode jdbcxConnection = MAPPER.createObjectNode();
        jdbcxConnection.put("connection_string", "jdbcx:mysql://127.0.0.1:3306/test");
        String jdbcxDisabledKey = (String) method.invoke(null, jdbcxConnection);
        jdbcxConnection.putArray("agent_java_options").add("-Ddbx.jdbcx.allowHighPrivilegeExtensions=true");
        String jdbcxEnabledKey = (String) method.invoke(null, jdbcxConnection);

        ObjectNode regularConnection = MAPPER.createObjectNode();
        regularConnection.put("connection_string", "jdbc:mysql://127.0.0.1:3306/test");
        String regularDefaultKey = (String) method.invoke(null, regularConnection);
        regularConnection.putArray("agent_java_options").add("-Ddbx.jdbcx.allowHighPrivilegeExtensions=true");
        String regularWithOptionKey = (String) method.invoke(null, regularConnection);

        assertNotEquals(jdbcxDisabledKey, jdbcxEnabledKey);
        assertEquals(regularDefaultKey, regularWithOptionKey);
    }

    @Test
    void prestoConnectTimeoutDoesNotSetUnsupportedDriverProperties() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyConnectTimeout", JsonNode.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:presto://presto.example.test:8080/hive",
              "jdbc_driver_class": "io.prestosql.jdbc.PrestoDriver",
              "connect_timeout_secs": 45
            }
            """);

        method.invoke(null, connection, properties);

        assertFalse(properties.containsKey("loginTimeout"));
        assertFalse(properties.containsKey("connectTimeout"));
    }

    @Test
    void jdbcUrlAppendsConnectionUrlParams() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:kingbase8://db.example.com:54321/demo",
              "url_params": "useUnicode=true&characterEncoding=UTF-8"
            }
            """);

        assertEquals(
            "jdbc:kingbase8://db.example.com:54321/demo?useUnicode=true&characterEncoding=UTF-8",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void jdbcUrlAppendsConnectionUrlParamsBeforeFragment() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:example://db/demo?ssl=true#section",
              "url_params": "?characterEncoding=UTF-8"
            }
            """);

        assertEquals(
            "jdbc:example://db/demo?ssl=true&characterEncoding=UTF-8#section",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void jdbcUrlAppendsSqlServerConnectionUrlParamsWithSemicolon() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:sqlserver://localhost:1433",
              "url_params": "databaseName=master;encrypt=true"
            }
            """);

        assertEquals(
            "jdbc:sqlserver://localhost:1433;databaseName=master;encrypt=true",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void jdbcUrlAppendsDremioConnectionUrlParamsWithSemicolon() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:dremio:direct=dremio.example.com:31010",
              "url_params": "schema=Samples;ssl=true"
            }
            """);

        assertEquals(
            "jdbc:dremio:direct=dremio.example.com:31010;schema=Samples;ssl=true",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void jdbcUrlAppendsDb2ConnectionUrlParamsWithColonProperties() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:db2://localhost:50000/SAMPLE",
              "url_params": "sslConnection=true;"
            }
            """);

        assertEquals("jdbc:db2://localhost:50000/SAMPLE:sslConnection=true;", DbxJdbcPlugin.jdbcUrl(connection));
    }

    @Test
    void jdbcUrlAppendsInformixConnectionUrlParamsWithColonProperties() throws Exception {
        JsonNode connection = MAPPER.readTree("""
            {
              "connection_string": "jdbc:informix-sqli://localhost:9088/sysmaster",
              "url_params": "INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8"
            }
            """);

        assertEquals(
            "jdbc:informix-sqli://localhost:9088/sysmaster:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8;",
            DbxJdbcPlugin.jdbcUrl(connection)
        );
    }

    @Test
    void oracleSysdbaIsMappedToInternalLogonProperty() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("applyOracleProperties", JsonNode.class, Properties.class);
        method.setAccessible(true);
        Properties properties = new Properties();
        JsonNode connection = MAPPER.readTree("""
            { "sysdba": true }
            """);

        method.invoke(null, connection, properties);

        assertEquals("sysdba", properties.getProperty("internal_logon"));
    }

    @Test
    void driverQuirksDetectYashanJdbcUrl() throws Exception {
        JsonNode yashan = MAPPER.readTree("""
            {
              "connection_string": "jdbc:yasdb://172.26.128.159:20027/yasdb"
            }
            """);
        JsonNode iris = MAPPER.readTree("""
            {
              "connection_string": "jdbc:IRIS://127.0.0.1:1972/USER"
            }
            """);
        JsonNode h2 = MAPPER.readTree("""
            {
              "connection_string": "jdbc:h2:mem:dbx_quirks"
            }
            """);
        JsonNode cache = MAPPER.readTree("""
            {
              "connection_string": "jdbc:Cache://127.0.0.1:1972/USER"
            }
            """);
        JsonNode mysql = MAPPER.readTree("""
            {
              "connection_string": "jdbc:mysql://127.0.0.1:9030/demo"
            }
            """);
        JsonNode hive = MAPPER.readTree("""
            {
              "connection_string": "jdbc:hive2://127.0.0.1:10000/default"
            }
            """);
        JsonNode kingbase = MAPPER.readTree("""
            {
              "connection_string": "jdbc:kingbase8://127.0.0.1:54321/demo"
            }
            """);
        JsonNode kyuubi = MAPPER.readTree("""
            {
              "jdbc_driver_class": "org.apache.kyuubi.jdbc.KyuubiHiveDriver"
            }
            """);
        JsonNode taos = MAPPER.readTree("""
            {
              "connection_string": "jdbc:TAOS://127.0.0.1:6030/power"
            }
            """);

        assertEquals(true, DbxJdbcPlugin.driverQuirks(yashan).skipExecutionContext());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(yashan).useOracleMetadata());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(iris).skipExecutionContext());
        assertEquals(false, DbxJdbcPlugin.driverQuirks(iris).useOracleMetadata());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(iris).caseInsensitiveSchemaMetadata());
        assertEquals(
            DbxJdbcPlugin.StatementMaxRowsMode.READ_LOOP_ONLY,
            DbxJdbcPlugin.driverQuirks(iris).statementMaxRowsMode()
        );
        assertEquals(false, DbxJdbcPlugin.driverQuirks(h2).skipExecutionContext());
        assertEquals(false, DbxJdbcPlugin.driverQuirks(h2).useOracleMetadata());
        assertEquals(false, DbxJdbcPlugin.driverQuirks(h2).caseInsensitiveSchemaMetadata());
        assertEquals(false, DbxJdbcPlugin.driverQuirks(h2).useCatalogFallbackSql());
        assertEquals(
            DbxJdbcPlugin.StatementMaxRowsMode.READ_LOOP_ONLY,
            DbxJdbcPlugin.driverQuirks(h2).statementMaxRowsMode()
        );
        assertEquals(
            DbxJdbcPlugin.StatementMaxRowsMode.READ_LOOP_ONLY,
            DbxJdbcPlugin.driverQuirks(cache).statementMaxRowsMode()
        );
        assertEquals(true, DbxJdbcPlugin.driverQuirks(mysql).useCatalogFallbackSql());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(hive).schemasAsDatabasesFallback());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(kingbase).ignoreCatalogForSchemaMetadata());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(kyuubi).useCatalogFallbackSql());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(taos).preferExecuteQueryForResultSetSql());

        JsonNode sqlserver = MAPPER.readTree("""
            {
              "connection_string": "jdbc:sqlserver://127.0.0.1:1433;databaseName=appdb"
            }
            """);
        JsonNode jtds = MAPPER.readTree("""
            {
              "connection_string": "jdbc:jtds:sqlserver://127.0.0.1:1433/appdb"
            }
            """);
        JsonNode sqlserverClass = MAPPER.readTree("""
            {
              "jdbc_driver_class": "com.microsoft.sqlserver.jdbc.SQLServerDriver"
            }
            """);
        assertEquals(true, DbxJdbcPlugin.driverQuirks(sqlserver).mergeEmptyCatalogSchemas());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(jtds).mergeEmptyCatalogSchemas());
        assertEquals(true, DbxJdbcPlugin.driverQuirks(sqlserverClass).mergeEmptyCatalogSchemas());
        assertEquals(false, DbxJdbcPlugin.driverQuirks(h2).mergeEmptyCatalogSchemas());
    }

    @Test
    void irisStatementOptionsSkipDriverMaxRowsRewrite() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "applyStatementOptions",
            Statement.class,
            int.class,
            int.class,
            int.class,
            DbxJdbcPlugin.JdbcDriverQuirks.class
        );
        method.setAccessible(true);
        JsonNode iris = MAPPER.readTree("""
            {
              "connection_string": "jdbc:IRIS://127.0.0.1:1972/USER"
            }
            """);
        List<String> calls = new ArrayList<>();

        method.invoke(null, recordingStatement(calls), 100, 50, 30, DbxJdbcPlugin.driverQuirks(iris));

        assertFalse(calls.contains("setMaxRows"), calls.toString());
        assertEquals(true, calls.contains("setFetchSize"));
        assertEquals(true, calls.contains("setQueryTimeout"));
    }

    @Test
    void queryOptionsTolerateUnsupportedTimeoutButPropagateOtherSqlErrors() throws Exception {
        Method options = DbxJdbcPlugin.class.getDeclaredMethod("applyStatementOptions", Statement.class,
            int.class, int.class, int.class, DbxJdbcPlugin.JdbcDriverQuirks.class);
        options.setAccessible(true);
        var quirks = DbxJdbcPlugin.driverQuirks(MAPPER.createObjectNode());
        for (int seconds : List.of(0, 30)) {
            options.invoke(null, timeoutRejectingStatement(new SQLException("Unsupported feature - setQueryTimeout()")),
                0, 0, seconds, quirks);
        }
        options.invoke(null, timeoutRejectingStatement(new SQLException("Optional feature", "0A000")),
            0, 0, 30, quirks);
        SQLException disconnected = new SQLException("Connection closed", "08003");
        InvocationTargetException failure = assertThrows(InvocationTargetException.class,
            () -> options.invoke(null, timeoutRejectingStatement(disconnected), 0, 0, 30, quirks));
        assertEquals(disconnected, failure.getCause());
    }

    private static Statement timeoutRejectingStatement(SQLException error) {
        return (Statement) Proxy.newProxyInstance(DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class }, (proxy, method, args) -> {
                if ("setQueryTimeout".equals(method.getName())) throw error;
                return defaultValue(method.getReturnType());
            });
    }

    @Test
    void defaultStatementOptionsSkipDriverMaxRowsRewrite() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "applyStatementOptions",
            Statement.class,
            int.class,
            int.class,
            int.class,
            DbxJdbcPlugin.JdbcDriverQuirks.class
        );
        method.setAccessible(true);
        JsonNode h2 = MAPPER.readTree("""
            {
              "connection_string": "jdbc:h2:mem:dbx_quirks"
            }
            """);
        List<String> calls = new ArrayList<>();

        method.invoke(null, recordingStatement(calls), 100, 50, 30, DbxJdbcPlugin.driverQuirks(h2));

        assertFalse(calls.contains("setMaxRows"), calls.toString());
        assertEquals(true, calls.contains("setFetchSize"));
        assertEquals(true, calls.contains("setQueryTimeout"));
    }

    @Test
    void oracleExplainUsesPlanTableOnTheSharedConnectionAndCleansUp() throws Exception {
        List<String> calls = new ArrayList<>();
        OracleExplainDriver driver = new OracleExplainDriver(calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:oracle:dbx-explain:test",
              "username": "system",
              "query_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("getExplainInfo", """
                {
                  "connection": %s,
                  "sql": "SELECT * FROM DUAL",
                  "timeoutSecs": 30,
                  "mode": "explain"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals("Plan hash value: 123\nTABLE ACCESS FULL DUAL", response.path("result").path("plan").asText());
            assertEquals(1, calls.stream().filter(call -> call.equals("connect")).count());
            String explainCall = calls.stream()
                .filter(call -> call.startsWith("prepare:EXPLAIN PLAN SET STATEMENT_ID = 'DBX_"))
                .findFirst()
                .orElseThrow();
            String statementId = explainCall.substring(
                explainCall.indexOf("'") + 1,
                explainCall.indexOf("'", explainCall.indexOf("'") + 1)
            );
            assertEquals(1, calls.stream().filter(call -> call.startsWith("prepare:SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY")).count());
            // EXPLAIN PLAN resolves its plan table in the session user's schema, so the plugin
            // reads and cleans up that exact table instead of the CURRENT_SCHEMA-relative name.
            assertEquals(1, calls.stream().filter(call -> call.startsWith("prepare:SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY('SYSTEM.PLAN_TABLE'")).count());
            assertEquals(1, calls.stream().filter(call -> call.equals("prepare:DELETE FROM SYSTEM.PLAN_TABLE WHERE STATEMENT_ID = ?")).count());
            assertEquals(2, calls.stream().filter(call -> call.equals("bind:1:" + statementId)).count());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void oracleExplainKeepsPlanRowsVisibleWhenThePlanTableDeletesRowsOnCommit() throws Exception {
        // A schema whose PLAN_TABLE is GLOBAL TEMPORARY TABLE ... ON COMMIT DELETE ROWS drops
        // the rows written by EXPLAIN PLAN at the auto-commit Oracle applies between two
        // statements; DBMS_XPLAN.DISPLAY then reports "cannot fetch plan for statement_id".
        // Both statements therefore have to share one transaction, and the cleanup DELETE must
        // be committed rather than rolled back.
        List<String> calls = new ArrayList<>();
        OracleExplainDriver driver = new OracleExplainDriver(calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:oracle:dbx-explain:test",
              "username": "system",
              "query_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("getExplainInfo", """
                {
                  "connection": %s,
                  "sql": "SELECT * FROM DUAL",
                  "timeoutSecs": 30,
                  "mode": "explain"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals("Plan hash value: 123\nTABLE ACCESS FULL DUAL", response.path("result").path("plan").asText());
            int begin = callIndex(calls, call -> call.equals("setAutoCommit:false"));
            int explain = callIndex(calls, call -> call.startsWith("prepare:EXPLAIN PLAN SET STATEMENT_ID = 'DBX_"));
            int display = callIndex(calls, call -> call.startsWith("prepare:SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY"));
            int cleanup = callIndex(calls, call -> call.equals("prepare:DELETE FROM SYSTEM.PLAN_TABLE WHERE STATEMENT_ID = ?"));
            int commit = callIndex(calls, call -> call.equals("commit"));
            int restore = callIndex(calls, call -> call.equals("setAutoCommit:true"));
            assertTrue(begin >= 0 && begin < explain, calls.toString());
            assertTrue(display > explain, calls.toString());
            assertTrue(cleanup > display, calls.toString());
            assertTrue(commit > cleanup, calls.toString());
            assertTrue(restore > commit, calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    private static int callIndex(List<String> calls, java.util.function.Predicate<String> match) {
        for (int index = 0; index < calls.size(); index++) {
            if (match.test(calls.get(index))) {
                return index;
            }
        }
        return -1;
    }

    @Test
    void oracleExplainPlanTableMirrorsTheNameExplainPlanResolves() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleExplainPlanTable", Connection.class);
        method.setAccessible(true);

        // A session user PLAN_TABLE wins, because that is what EXPLAIN PLAN resolves first.
        assertEquals(
            "SYSTEM.PLAN_TABLE",
            method.invoke(null, oraclePlanTableProbeConnection("SYSTEM.PLAN_TABLE", "SYS.PLAN_TABLE$"))
        );
        // Without one, EXPLAIN PLAN falls through to the PUBLIC synonym, whose target must be
        // named explicitly: a bare PLAN_TABLE would follow CURRENT_SCHEMA instead.
        assertEquals(
            "SYS.PLAN_TABLE$",
            method.invoke(null, oraclePlanTableProbeConnection(null, "SYS.PLAN_TABLE$"))
        );
        // Nothing resolvable keeps the caller on the plain unqualified name.
        assertNull(method.invoke(null, oraclePlanTableProbeConnection(null, null)));
    }

    private static Connection oraclePlanTableProbeConnection(String sessionPlanTable, String publicPlanTable) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> (PreparedStatement) Proxy.newProxyInstance(
                    DbxJdbcPluginTest.class.getClassLoader(),
                    new Class<?>[] { PreparedStatement.class },
                    (statement, statementMethod, statementArgs) -> switch (statementMethod.getName()) {
                        case "executeQuery" -> rowsResultSet(
                            new String[] { "SESSION_PLAN_TABLE", "PUBLIC_PLAN_TABLE" },
                            new Object[][] { { sessionPlanTable, publicPlanTable } }
                        );
                        case "close" -> null;
                        default -> defaultValue(statementMethod.getReturnType());
                    }
                );
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    @Test
    void oracleExplainNullsBindPlaceholdersInsteadOfFailingWithMissingParameter() throws Exception {
        List<String> calls = new ArrayList<>();
        OracleExplainDriver driver = new OracleExplainDriver(calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:oracle:dbx-explain:test",
              "username": "system",
              "query_timeout_secs": 30
            }
            """;
        try {
            // SQL copied from V$SQL/AWR reports commonly carries literal bind
            // markers like :B1 with no bound value — EXPLAIN PLAN doesn't need
            // the real value, but a PreparedStatement still requires every
            // marker to be bound before execute() or Oracle throws ORA-17041.
            JsonNode response = request("getExplainInfo", """
                {
                  "connection": %s,
                  "sql": "SELECT * FROM T WHERE ID = :B1 AND NAME = :B2",
                  "timeoutSecs": 30,
                  "mode": "explain"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(2, calls.stream().filter(call -> call.equals("setNull:1:12")).count()
                + calls.stream().filter(call -> call.equals("setNull:2:12")).count());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void oracleExplainFallsBackToSqlBindScanWhenParameterMetadataIsUnsupported() throws Exception {
        List<String> calls = new ArrayList<>();
        OracleExplainDriver driver = new OracleExplainDriver(calls, false);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:oracle:dbx-explain:test",
              "username": "system",
              "query_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("getExplainInfo", """
                {
                  "connection": %s,
                  "sql": "SELECT * FROM T WHERE ID = :B1 AND NAME = :name AND FLAG = ?",
                  "timeoutSecs": 30,
                  "mode": "explain"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                List.of("setNull:1:12", "setNull:2:12", "setNull:3:12"),
                calls.stream().filter(call -> call.startsWith("setNull:")).toList()
            );
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void oracleExplainFallbackBindScanSkipsQuotedTextAndComments() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleExplainBindMarkerCount", String.class);
        method.setAccessible(true);
        String sql = """
            SELECT :B1, :1, ?
            FROM T
            WHERE TEXT_VALUE = ':ignored ?'
              AND Q_VALUE = q'[ignored :Q1 ?]'
              AND "COL:IGNORED?" = 1
              -- ignored :LINE ?
              /* ignored :BLOCK ? */
            """;

        assertEquals(3, method.invoke(null, sql));
    }

    @Test
    void optInStatementOptionsCanApplyDriverMaxRowsProtection() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "applyStatementOptions",
            Statement.class,
            int.class,
            int.class,
            int.class,
            DbxJdbcPlugin.JdbcDriverQuirks.class
        );
        method.setAccessible(true);
        JsonNode yashan = MAPPER.readTree("""
            {
              "connection_string": "jdbc:yasdb://127.0.0.1:1688/yasdb"
            }
            """);
        List<String> calls = new ArrayList<>();

        method.invoke(null, recordingStatement(calls), 100, 50, 30, DbxJdbcPlugin.driverQuirks(yashan));

        assertEquals(true, calls.contains("setMaxRows"));
        assertEquals(true, calls.contains("setFetchSize"));
        assertEquals(true, calls.contains("setQueryTimeout"));
    }

    @Test
    void schemaDisplayNamePrefersMixedCaseOverAllUppercaseDuplicate() {
        assertEquals(true, DbxJdbcPlugin.preferSchemaDisplayName("SQLUSER", "SQLUser"));
        assertEquals(false, DbxJdbcPlugin.preferSchemaDisplayName("SQLUser", "SQLUSER"));
    }

    @Test
    void jdbcTableTypesUsesDriverTypesWithinDefaultAllowList() throws Exception {
        String[] types = DbxJdbcPlugin.jdbcTableTypes(tableTypesMeta("TABLE", "LOCAL TEMPORARY", "BASE TABLE"));

        assertEquals(List.of("TABLE", "BASE TABLE"), List.of(types));
    }

    @Test
    void jdbcTableTypesFallsBackWhenDriverReturnsNoAllowedTypes() throws Exception {
        String[] types = DbxJdbcPlugin.jdbcTableTypes(tableTypesMeta("LOCAL TEMPORARY"));

        assertEquals(true, List.of(types).contains("BASE TABLE"));
        assertEquals(true, List.of(types).contains("TABLE"));
    }

    @Test
    void sqliteCipherUrlUsesPasswordAsKeyWhenKeyIsMissing() {
        String url = DbxJdbcPlugin.jdbcUrlWithPasswordKey(
            "jdbc:sqlite:/tmp/library.db?cipher=chacha20",
            "my password"
        );

        assertEquals("jdbc:sqlite:/tmp/library.db?cipher=chacha20&key=my+password", url);
    }

    @Test
    void sqliteCipherUrlKeepsExplicitKey() {
        String url = DbxJdbcPlugin.jdbcUrlWithPasswordKey(
            "jdbc:sqlite:/tmp/library.db?cipher=chacha20&key=from-url",
            "from-password"
        );

        assertEquals("jdbc:sqlite:/tmp/library.db?cipher=chacha20&key=from-url", url);
    }

    @Test
    void nonSqliteUrlDoesNotUsePasswordAsKey() {
        String url = DbxJdbcPlugin.jdbcUrlWithPasswordKey(
            "jdbc:h2:mem:dbx_cipher?cipher=sqlcipher",
            "secret"
        );

        assertEquals("jdbc:h2:mem:dbx_cipher?cipher=sqlcipher", url);
    }

    @Test
    void listTablesFallsBackWhenCatalogFiltersEverything() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE SCHEMA IF NOT EXISTS catalog_fallback"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS catalog_fallback.people (id INT PRIMARY KEY, name VARCHAR(30))"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("listTables", """
            {
              "connection": %s,
              "database": "UNRELATED_CATALOG",
              "schema": "CATALOG_FALLBACK"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("PEOPLE", response.path("result").path(0).path("name").asText());
    }

    @Test
    void listTablesAppliesMetadataConstraints() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE SCHEMA IF NOT EXISTS app"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.people (id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.people_archive (id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.cards (id INT PRIMARY KEY); COMMENT ON TABLE app.cards IS '卡片信息表'"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("listTables", """
            {
              "connection": %s,
              "schema": "APP",
              "filter": "people",
              "limit": 1,
              "offset": 1,
              "object_types": ["TABLE"]
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.path("result").size());
        assertEquals("PEOPLE_ARCHIVE", response.path("result").path(0).path("name").asText());

        JsonNode commentMatchResponse = request("listTables", """
            {
              "connection": %s,
              "schema": "APP",
              "filter": "卡片",
              "object_types": ["TABLE"]
            }
            """.formatted(CONNECTION));

        assertFalse(commentMatchResponse.has("error"), commentMatchResponse.toString());
        assertEquals(1, commentMatchResponse.path("result").size());
        assertEquals("CARDS", commentMatchResponse.path("result").path(0).path("name").asText());
        assertEquals("卡片信息表", commentMatchResponse.path("result").path(0).path("comment").asText());
    }

    @Test
    void listDatabasesIncludesConfiguredDatabaseWhenDriverDoesNotReturnIt() throws Exception {
        String connection = """
            {
              "connection_string": "jdbc:h2:mem:dbx_catalog;DB_CLOSE_DELAY=-1",
              "username": "sa",
              "database": "DBX_DEMO"
            }
            """;

        JsonNode response = request("listDatabases", """
            { "connection": %s }
            """.formatted(connection));

        assertFalse(response.has("error"), response.toString());
        boolean found = false;
        for (JsonNode database : response.path("result")) {
            if ("DBX_DEMO".equals(database.path("name").asText())) {
                found = true;
                break;
            }
        }
        assertEquals(true, found);
    }

    @Test
    void wrappedHive2OmitsUnsupportedTimeoutProperties() throws Exception {
        RecordingConnectDriver driver = new RecordingConnectDriver("jdbc:dualsecurity:hive2:");
        String connection = """
            { "connection_string": "jdbc:dualsecurity:hive2://example.test/default", "connect_timeout_secs": 45 }
            """;
        int previousTimeout = DriverManager.getLoginTimeout();
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("testConnection", """
                { "connection": %s }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertEquals(45, DriverManager.getLoginTimeout());
            assertFalse(driver.properties.get(0).containsKey("loginTimeout"));
            assertFalse(driver.properties.get(0).containsKey("connectTimeout"));
        } finally {
            DriverManager.setLoginTimeout(previousTimeout);
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void wrappedHive2ReadsViewSourceFromSelectedDatabase() throws Exception {
        List<String> sql = new ArrayList<>();
        Connection conn = new Hive2ViewDdlDriver(sql).connect("jdbc:hive2://hive2-view-ddl-test:10000", new Properties());
        Driver driver = testDriver("jdbc:dualsecurity:hive2:", conn);
        String connection = """
            { "connection_string": "jdbc:dualsecurity:hive2://example.test/default" }
            """;
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("getObjectSource", """
                { "connection": %s, "database": "ods", "name": "active_users", "object_type": "VIEW" }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("SHOW CREATE TABLE `ods`.`active_users`"), sql);
            assertEquals("CREATE VIEW `ods`.`active_users` AS SELECT 1\n", response.path("result").path("source").asText());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void wrappedHive2ListsSchemaDatabasesAndAppliesSelectedDatabase() throws Exception {
        List<String> calls = new ArrayList<>();
        Connection base = hiveMetadataConnection(calls);
        Connection conn = (Connection) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Connection.class },
            (proxy, method, args) -> {
                if (method.getName().equals("createStatement")) {
                    return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] { Statement.class },
                        (statement, action, values) -> {
                            if (action.getName().equals("execute")) {
                                calls.add((String) values[0]);
                                return false;
                            }
                            return action.invoke(emptyQueryResultStatement(), values);
                        });
                }
                return method.invoke(base, args);
            }
        );
        Driver driver = testDriver("jdbc:dualsecurity:hive2:", conn);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:dualsecurity:hive2://example.test/default" }
            """;
        try {
            JsonNode response = request("listDatabases", """
                { "connection": %s }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertEquals(2, response.path("result").size());
            assertEquals("warehouse", response.path("result").get(1).path("name").asText());
            JsonNode query = request("executeQuery", """
                { "connection": %s, "database": "warehouse", "sql": "SELECT 1" }
                """.formatted(connection));
            assertFalse(query.has("error"), query.toString());
            assertEquals(List.of("getCatalogs", "getSchemas", "USE warehouse", "SELECT 1"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void wrappedHive2FallsBackToShowDatabasesWhenCatalogsAreUnsupported() throws Exception {
        String url = "jdbc:dualsecurity:hive2://example.test/default";
        Driver driver = new HiveCatalogsUnsupportedDriver(url);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%s" }
            """.formatted(url);
        try {
            JsonNode response = request("listDatabases", """
                { "connection": %s }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertFalse(response.path("result").isEmpty());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void wrappedHive2DetectionDoesNotMatchUnrelatedDriversOrUrlParameters() throws Exception {
        for (String url : List.of("jdbc:dualsecurity:mysql://demo", "jdbc:custom://demo?target=jdbc:dualsecurity:hive2:")) {
            var quirks = DbxJdbcPlugin.driverQuirks(MAPPER.createObjectNode().put("connection_string", url));
            assertFalse(quirks.schemasAsDatabasesFallback());
            assertFalse(quirks.useCatalogFallbackSql());
        }
    }

    @Test
    void listDatabasesFallsBackToSchemasForHiveJdbc() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new HiveMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:hive2:dbx-schema-fallback"
            }
            """;
        try {
            JsonNode response = request("listDatabases", """
                { "connection": %s }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(2, response.path("result").size());
            assertEquals("default", response.path("result").path(0).path("name").asText());
            assertEquals("warehouse", response.path("result").path(1).path("name").asText());
            assertEquals(List.of("getCatalogs", "getSchemas"), calls);
        } finally {
            request("close", """
                { "connection": %s }
                """.formatted(connection));
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void listDatabasesFallsBackToShowDatabasesWhenGetCatalogsUnsupported() throws Exception {
        Driver driver = new HiveCatalogsUnsupportedDriver("jdbc:hive2://inceptor.example.test:10000/default");
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listDatabases", """
                {
                  "connection": {
                    "connection_string": "jdbc:hive2://inceptor.example.test:10000/default",
                    "username": "dcuser",
                    "password": "secret"
                  }
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals(1, response.path("result").size());
            assertEquals("default", response.path("result").path(0).path("name").asText());
        } finally {
            DriverManager.deregisterDriver(driver);
            request("close", """
                {
                  "connection": {
                    "connection_string": "jdbc:hive2://inceptor.example.test:10000/default",
                    "username": "dcuser",
                    "password": "secret"
                  }
                }
                """);
        }
    }

    @Test
    void listSchemasMergesBuiltinSchemasForSqlServerWithCustomSchemas() throws Exception {
        String url = "jdbc:sqlserver://sqlserver-mock.example.test:1433;databaseName=appdb";
        Driver driver = new SqlServerSchemaMockDriver(
            url,
            List.of("sales", "custom"),
            List.of("dbo", "guest", "INFORMATION_SCHEMA", "sys")
        );
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listSchemas", """
                {
                  "connection": {
                    "connection_string": "%s",
                    "username": "sa",
                    "password": "secret"
                  },
                  "database": "appdb"
                }
                """.formatted(url));

            assertFalse(response.has("error"), response.toString());
            List<String> schemaNames = new ArrayList<>();
            for (JsonNode item : response.path("result")) {
                schemaNames.add(item.path("name").asText(item.asText()));
            }
            assertTrue(schemaNames.contains("sales"), schemaNames.toString());
            assertTrue(schemaNames.contains("custom"), schemaNames.toString());
            assertTrue(schemaNames.contains("dbo"), schemaNames.toString());
            assertTrue(schemaNames.contains("sys"), schemaNames.toString());
        } finally {
            DriverManager.deregisterDriver(driver);
            request("close", """
                {
                  "connection": {
                    "connection_string": "%s",
                    "username": "sa",
                    "password": "secret"
                  }
                }
                """.formatted(url));
        }
    }

    @Test
    void listSchemasMergesBuiltinSchemasForSqlServerWithoutCustomSchemas() throws Exception {
        String url = "jdbc:sqlserver://sqlserver-empty-mock.example.test:1433;databaseName=appdb";
        Driver driver = new SqlServerSchemaMockDriver(
            url,
            List.of(),
            List.of("dbo", "guest", "INFORMATION_SCHEMA", "sys")
        );
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listSchemas", """
                {
                  "connection": {
                    "connection_string": "%s",
                    "username": "sa",
                    "password": "secret"
                  },
                  "database": "appdb"
                }
                """.formatted(url));

            assertFalse(response.has("error"), response.toString());
            List<String> schemaNames = new ArrayList<>();
            for (JsonNode item : response.path("result")) {
                schemaNames.add(item.path("name").asText(item.asText()));
            }
            assertFalse(schemaNames.contains("sales"), schemaNames.toString());
            assertTrue(schemaNames.contains("dbo"), schemaNames.toString());
            assertTrue(schemaNames.contains("sys"), schemaNames.toString());
        } finally {
            DriverManager.deregisterDriver(driver);
            request("close", """
                {
                  "connection": {
                    "connection_string": "%s",
                    "username": "sa",
                    "password": "secret"
                  }
                }
                """.formatted(url));
        }
    }

    @Test
    void listSchemasPreservesJtdsFallbackWhenEmptyCatalogOverloadIsUnimplemented() throws Exception {
        String url = "jdbc:jtds:sqlserver://sqlserver-legacy-mock.example.test:1433/appdb";
        List<String> calls = new ArrayList<>();
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getSchemas".equals(method.getName())) {
                    if (args != null && args.length == 2) {
                        calls.add((String) args[0]);
                        throw new AbstractMethodError("getSchemas(String, String) is not implemented");
                    }
                    calls.add("getSchemas()");
                    return rowsResultSet(
                        new String[] { "TABLE_SCHEM" },
                        new Object[][] { { "dbo" }, { "sales" } }
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        Connection jdbcConnection = (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "getAutoCommit" -> true;
                case "isClosed" -> false;
                default -> defaultValue(method.getReturnType());
            }
        );
        Driver driver = testDriver(url, jdbcConnection);
        String connection = """
            { "connection_string": "%s" }
            """.formatted(url);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listSchemas", """
                {
                  "connection": %s,
                  "database": "appdb"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(MAPPER.readTree("[\"dbo\", \"sales\"]"), response.path("result"));
            assertEquals(List.of("appdb", "getSchemas()", ""), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void listSchemasFallsBackWhenInformixStyleGetSchemasOverloadThrowsSqlException() throws Exception {
        // #12213: IfxDatabaseMetaData.getSchemas(String, String) rejects the two-arg overload
        // with a plain SQLException("不支持方法 ...") rather than AbstractMethodError.
        String url = "jdbc:gbasedbt-sqli://gbase8s-mock.example.test:9088/sysmaster:GBASEDBTSERVER=gbase8s";
        List<String> calls = new ArrayList<>();
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getSchemas".equals(method.getName())) {
                    if (args != null && args.length == 2) {
                        calls.add("getSchemas(" + args[0] + ", " + args[1] + ")");
                        throw new SQLException("不支持方法 : IfxDatabaseMetaData.getSchemas(String, String)");
                    }
                    calls.add("getSchemas()");
                    return rowsResultSet(
                        new String[] { "TABLE_SCHEM" },
                        new Object[][] { { "informix" }, { "appuser" } }
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        Connection jdbcConnection = (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "getAutoCommit" -> true;
                case "isClosed" -> false;
                case "getSchema" -> "informix";
                default -> defaultValue(method.getReturnType());
            }
        );
        Driver driver = testDriver(url, jdbcConnection);
        String connection = """
            { "connection_string": "%s" }
            """.formatted(url);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listSchemas", """
                {
                  "connection": %s,
                  "database": "sysmaster"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(MAPPER.readTree("[\"informix\", \"appuser\"]"), response.path("result"));
            assertEquals(List.of("getSchemas(sysmaster, null)", "getSchemas()"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void connectUsesRegisteredDriverWhenOtherDriversThrowUnsupportedOperationException() throws Exception {
        String url = "jdbc:hive2://hive2-connect-test:10000/default";
        String driverClass = Hive2ConnectGoodDriver.class.getName();
        Driver badDriver = new Hive2ConnectThrowsUnsupportedDriver();
        DriverManager.registerDriver(badDriver);
        String connection = """
            {
              "connection_string": "%s",
              "jdbc_driver_class": "%s"
            }
            """.formatted(url, driverClass);
        try {
            JsonNode response = request("listDatabases", """
                { "connection": %s }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(1, response.path("result").size());
            assertEquals("default", response.path("result").path(0).path("name").asText());
        } finally {
            DriverManager.deregisterDriver(badDriver);
            request("close", """
                { "connection": %s }
                """.formatted(connection));
        }
    }

    @Test
    void hiveAdhocRetryOnlyRewritesSelectStatements() throws Exception {
        List<String> executedSql = new ArrayList<>();
        Driver driver = new AdhocFailingHiveDriver(executedSql);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:hive2://adhoc-retry-test:10000/default",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode insertResponse = request("executeQuery", """
                {
                  "connection": %s,
                  "sql": "INSERT INTO logs VALUES (1)"
                }
                """.formatted(connection));

            assertTrue(insertResponse.has("error"), insertResponse.toString());
            assertTrue(insertResponse.path("error").path("message").asText().contains("10750"), insertResponse.toString());
            assertEquals(List.of("INSERT INTO logs VALUES (1)"), executedSql);

            executedSql.clear();
            JsonNode selectResponse = request("executeQuery", """
                {
                  "connection": %s,
                  "sql": "SELECT name FROM users"
                }
                """.formatted(connection));

            assertTrue(selectResponse.has("error"), selectResponse.toString());
            assertEquals(List.of("SELECT name FROM users", "SELECT /*+ adhoc */ name FROM users"), executedSql);
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void dlcScopesTablePagesAndObjectsBeforeApplyingLimits() throws Exception {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getTableTypes" -> tableTypesResultSet(new String[] { "TABLE" });
                case "getTables" -> rowsResultSet(
                    new String[] { "TABLE_CAT", "TABLE_SCHEM", "TABLE_NAME", "TABLE_TYPE", "REMARKS" },
                    new Object[][] {
                        { "DataLakeCatalog", "ads", "other", "TABLE", null },
                        { "AnotherCatalog", "dim", "other_catalog", "TABLE", null },
                        { "DataLakeCatalog", "dim", "first", "TABLE", null },
                        { "DataLakeCatalog", "dim", "second", "TABLE", null }
                    }
                );
                default -> defaultValue(method.getReturnType());
            }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "getAutoCommit", "isValid" -> true;
                default -> defaultValue(method.getReturnType());
            }
        );
        String connection = """
            { "connection_string": "jdbc:dlc://metadata" }
            """;
        Driver driver = testDriver("jdbc:dlc:", conn);
        DriverManager.registerDriver(driver);
        try {
            for (String method : List.of("listTables", "listObjects")) {
                JsonNode page = request(method, """
                    { "connection": %s, "database": "DataLakeCatalog", "schema": "dim",
                      "object_types": ["TABLE"], "limit": 1, "offset": 1 }
                    """.formatted(connection));
                assertFalse(page.has("error"), page.toString());
                assertEquals("second", page.path("result").path(0).path("name").asText(), method);
                JsonNode empty = request(method, """
                    { "connection": %s, "database": "test", "object_types": ["TABLE"] }
                    """.formatted(connection));
                assertFalse(empty.has("error"), empty.toString());
                assertTrue(empty.path("result").isEmpty(), method);
            }
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void dlcReadsDdlOnlyFromSelectedSchema() throws Exception {
        List<String> sql = new ArrayList<>();
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getColumns", "getPrimaryKeys" -> rowsResultSet(new String[0], new Object[0][]);
                default -> defaultValue(method.getReturnType());
            }
        );
        Connection conn = (Connection) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "getAutoCommit", "isValid" -> true;
                case "createStatement" -> Proxy.newProxyInstance(
                    getClass().getClassLoader(), new Class<?>[] { Statement.class },
                    (statement, operation, params) -> {
                        if (!operation.getName().equals("executeQuery")) return defaultValue(operation.getReturnType());
                        sql.add((String) params[0]);
                        return rowsResultSet(new String[] { "ddl" }, new Object[][] { { "CREATE TABLE demo (" }, { "id INT)" } });
                    }
                );
                default -> defaultValue(method.getReturnType());
            }
        );
        Driver driver = testDriver("jdbc:dlc:", conn);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:dlc://source" }
            """;
        try {
            JsonNode response = request("getObjectSource", """
                { "connection": %s, "database": "ExternalCatalog", "schema": "dim",
                  "name": "daily`items", "object_type": "TABLE" }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("SHOW CREATE TABLE `ExternalCatalog`.`dim`.`daily``items`"), sql);
            assertEquals("CREATE TABLE demo (\nid INT)\n", response.path("result").path("source").asText());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void dlcReadsViewSourceWithTheViewCommandOnly() throws Exception {
        List<String> sql = new ArrayList<>();
        Connection conn = new Hive2ViewDdlDriver(sql).connect("jdbc:hive2://hive2-view-ddl-test:10000", new Properties());
        Driver driver = testDriver("jdbc:dlc:", conn);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "jdbc:dlc://view" }
            """;
        try {
            JsonNode response = request("getObjectSource", """
                { "connection": %s, "database": "DataLakeCatalog", "schema": "ods",
                  "name": "active_users", "object_type": "VIEW" }
                """.formatted(connection));
            assertFalse(response.has("error"), response.toString());
            assertEquals("VIEW", response.path("result").path("object_type").asText());
            assertEquals("CREATE VIEW `ods`.`active_users` AS SELECT 1\n", response.path("result").path("source").asText());
            JsonNode materialized = request("getObjectSource", """
                { "connection": %s, "database": "ods", "name": "daily", "object_type": "MATERIALIZED_VIEW" }
                """.formatted(connection));
            assertTrue(materialized.has("error"));
            assertEquals(List.of("SHOW CREATE VIEW `DataLakeCatalog`.`ods`.`active_users`"), sql);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceReturnsHive2ViewDdlFromShowCreateTable() throws Exception {
        List<String> executedSql = new ArrayList<>();
        Driver driver = new Hive2ViewDdlDriver(executedSql);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:hive2://hive2-view-ddl-test:10000/default"
            }
            """;
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "ods",
                  "schema": "",
                  "name": "active_users",
                  "object_type": "VIEW"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("SHOW CREATE TABLE `ods`.`active_users`"), executedSql);
            assertEquals(
                "CREATE VIEW `ods`.`active_users` AS SELECT 1\n",
                response.path("result").path("source").asText()
            );
            assertEquals("VIEW", response.path("result").path("object_type").asText());
            assertEquals("active_users", response.path("result").path("name").asText());
        } finally {
            request("close", """
                { "connection": %s }
                """.formatted(connection));
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void listDataTypesUsesJdbcTypeInfo() throws Exception {
        JsonNode response = request("listDataTypes", """
            { "connection": %s }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        boolean foundInteger = false;
        boolean foundVarchar = false;
        for (JsonNode type : response.path("result")) {
            String name = type.asText();
            if ("INTEGER".equalsIgnoreCase(name)) {
                foundInteger = true;
            }
            if ("VARCHAR".equalsIgnoreCase(name) || "CHARACTER VARYING".equalsIgnoreCase(name)) {
                foundVarchar = true;
            }
        }
        assertEquals(true, foundInteger);
        assertEquals(true, foundVarchar);
    }

    @Test
    void listObjectsAcceptsCamelCaseMethodAndFallsBackWhenCatalogFiltersEverything() throws Exception {
        createPeopleTable();

        JsonNode response = request("listObjects", """
            {
              "connection": %s,
              "database": "UNRELATED_CATALOG",
              "schema": "APP"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("PEOPLE", response.path("result").path(0).path("name").asText());
    }

    @Test
    void listObjectsAppliesMetadataConstraints() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE SCHEMA IF NOT EXISTS app"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.people (id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.people_archive (id INT PRIMARY KEY)"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("listObjects", """
            {
              "connection": %s,
              "schema": "APP",
              "filter": "people",
              "limit": 1,
              "offset": 1,
              "object_types": ["TABLE"]
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals(1, response.path("result").size());
        assertEquals("PEOPLE_ARCHIVE", response.path("result").path(0).path("name").asText());
    }

    @Test
    void listObjectsTreatsNullRoutineMetadataAsUnsupported() throws Exception {
        RoutineMetadataResponse metadata = requestRoutineObjects(
            "null-routines",
            RoutineMetadataBehavior.NULL,
            RoutineMetadataBehavior.NULL,
            false
        );

        assertFalse(metadata.response().has("error"), metadata.response().toString());
        assertEquals(1, metadata.response().path("result").size());
        assertEquals("meters", metadata.response().path("result").path(0).path("name").asText());
        assertEquals(List.of("getTableTypes", "getTables", "getProcedures", "getFunctions"), metadata.calls());
    }

    @Test
    void listObjectsKeepsFunctionsWhenProcedureMetadataIsNull() throws Exception {
        JsonNode response = requestRoutineObjects(
            "null-procedures",
            RoutineMetadataBehavior.NULL,
            RoutineMetadataBehavior.ROWS,
            false
        ).response();

        assertFalse(response.has("error"), response.toString());
        assertEquals(3, response.path("result").size());
        assertEquals("FUNCTION", response.path("result").path(1).path("object_type").asText());
        assertEquals("shared_routine", response.path("result").path(1).path("name").asText());
        assertEquals("unique_function", response.path("result").path(2).path("name").asText());
    }

    @Test
    void listObjectsKeepsProceduresWhenFunctionMetadataIsNull() throws Exception {
        JsonNode response = requestRoutineObjects(
            "null-functions",
            RoutineMetadataBehavior.ROWS,
            RoutineMetadataBehavior.NULL,
            false
        ).response();

        assertFalse(response.has("error"), response.toString());
        assertEquals(2, response.path("result").size());
        assertEquals("PROCEDURE", response.path("result").path(1).path("object_type").asText());
        assertEquals("shared_routine", response.path("result").path(1).path("name").asText());
    }

    @Test
    void listObjectsPreservesNonNullRoutineMetadataAndDeduplication() throws Exception {
        JsonNode response = requestRoutineObjects(
            "routine-rows",
            RoutineMetadataBehavior.ROWS,
            RoutineMetadataBehavior.ROWS,
            false
        ).response();

        assertFalse(response.has("error"), response.toString());
        assertEquals(3, response.path("result").size());
        assertEquals("PROCEDURE", response.path("result").path(1).path("object_type").asText());
        assertEquals("shared_routine", response.path("result").path(1).path("name").asText());
        assertEquals("FUNCTION", response.path("result").path(2).path("object_type").asText());
        assertEquals("unique_function", response.path("result").path(2).path("name").asText());
    }

    @Test
    void listObjectsSkipsRoutineMetadataWhenOnlyTablesAreRequested() throws Exception {
        RoutineMetadataResponse metadata = requestRoutineObjects(
            "table-only",
            RoutineMetadataBehavior.NULL,
            RoutineMetadataBehavior.NULL,
            false,
            "TABLE"
        );

        assertFalse(metadata.response().has("error"), metadata.response().toString());
        assertEquals(1, metadata.response().path("result").size());
        assertEquals(List.of("getTableTypes", "getTables"), metadata.calls());
    }

    @Test
    void listObjectsOnlyQueriesRequestedRoutineMetadata() throws Exception {
        RoutineMetadataResponse procedures = requestRoutineObjects(
            "procedure-only",
            RoutineMetadataBehavior.ROWS,
            RoutineMetadataBehavior.SQL_EXCEPTION,
            false,
            "PROCEDURE"
        );
        assertFalse(procedures.response().has("error"), procedures.response().toString());
        assertEquals(1, procedures.response().path("result").size());
        assertEquals(List.of("getTableTypes", "getProcedures"), procedures.calls());

        RoutineMetadataResponse functions = requestRoutineObjects(
            "function-only",
            RoutineMetadataBehavior.SQL_EXCEPTION,
            RoutineMetadataBehavior.ROWS,
            false,
            "FUNCTION"
        );
        assertFalse(functions.response().has("error"), functions.response().toString());
        assertEquals(2, functions.response().path("result").size());
        assertEquals(List.of("getTableTypes", "getFunctions"), functions.calls());
    }

    @Test
    void listObjectsKeepsExistingOptionalRoutineSqlExceptionFallback() throws Exception {
        RoutineMetadataResponse metadata = requestRoutineObjects(
            "routine-errors",
            RoutineMetadataBehavior.SQL_EXCEPTION,
            RoutineMetadataBehavior.SQL_EXCEPTION,
            false
        );

        assertFalse(metadata.response().has("error"), metadata.response().toString());
        assertEquals(1, metadata.response().path("result").size());
        assertEquals(List.of("getTableTypes", "getTables", "getProcedures", "getFunctions"), metadata.calls());
    }

    @Test
    void listObjectsStillPropagatesRequiredTableMetadataFailures() throws Exception {
        RoutineMetadataResponse metadata = requestRoutineObjects(
            "table-error",
            RoutineMetadataBehavior.NULL,
            RoutineMetadataBehavior.NULL,
            true
        );

        assertEquals("required table metadata failed", metadata.response().path("error").path("message").asText());
        assertEquals(List.of("getTableTypes", "getTables"), metadata.calls());
    }

    @Test
    void getColumnsFallsBackWhenCatalogFiltersEverything() throws Exception {
        createPeopleTable();

        JsonNode response = request("getColumns", """
            {
              "connection": %s,
              "database": "UNRELATED_CATALOG",
              "schema": "APP",
              "table": "PEOPLE"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        assertEquals("ID", response.path("result").path(0).path("name").asText());
        assertEquals(true, response.path("result").path(0).path("is_primary_key").asBoolean());
    }

    @Test
    void getColumnsUsesReturnedMetadataIdentityForGaussDbPrimaryKeys() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new GaussDbMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("getColumns", """
                {
                  "connection": {
                    "connection_string": "jdbc:gaussdb://gauss.example.test:8000/appdb",
                    "connect_timeout_secs": 30
                  },
                  "database": "appdb",
                  "schema": "app",
                  "table": "orders"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("id", response.path("result").path(0).path("name").asText());
            assertEquals(true, response.path("result").path(0).path("is_primary_key").asBoolean());
            assertEquals(
                List.of(
                    "columns:appdb:app:orders",
                    "primaryKeys:<null>:APP:ORDERS"
                ),
                calls
            );
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void primaryKeyCaseFallbackDoesNotGuessBetweenCaseDistinctColumns() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("markPrimaryKeyColumns", ArrayNode.class, Set.class);
        method.setAccessible(true);
        ArrayNode columns = MAPPER.createArrayNode();
        columns.addObject().put("name", "ID").put("is_primary_key", false);
        columns.addObject().put("name", "id").put("is_primary_key", false);

        method.invoke(null, columns, Set.of("Id"));

        assertEquals(false, columns.path(0).path("is_primary_key").asBoolean());
        assertEquals(false, columns.path(1).path("is_primary_key").asBoolean());
    }

    @Test
    void kingbaseGetColumnsUsesFormattedCatalogTypes() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseGetColumns", Connection.class, String.class, String.class);
        method.setAccessible(true);
        List<String> sql = new ArrayList<>();

        JsonNode result = (JsonNode) method.invoke(null, kingbaseColumnsConnection(sql), "dbx_issue_1942", "t_timestamp_type");

        assertEquals("id", result.path(0).path("name").asText());
        assertEquals("INTEGER", result.path(0).path("data_type").asText());
        assertEquals(true, result.path(0).path("is_primary_key").asBoolean());
        assertEquals("create_time", result.path(1).path("name").asText());
        assertEquals("TIMESTAMP WITH TIME ZONE", result.path(1).path("data_type").asText());
        assertEquals("create_by", result.path(2).path("name").asText());
        assertEquals("CHARACTER VARYING(64 byte)", result.path(2).path("data_type").asText());
        assertEquals(64, result.path(2).path("character_maximum_length").asInt());
        assertEquals(true, sql.get(1).contains("CASE WHEN t.typname = 'json' THEN 'json' WHEN t.typname = '_json' THEN 'json[]' ELSE format_type(a.atttypid, a.atttypmod) END AS data_type"));
        assertEquals(true, sql.get(1).contains("FROM sys_catalog.sys_attribute"));
    }

    @Test
    void kingbaseListTablesReusesCastSafeAgentDiscovery() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseListTables", Connection.class, String.class, boolean.class);
        method.setAccessible(true);
        List<String> sql = new ArrayList<>();
        ResultSet tables = rowsResultSet(
            new String[] { "table_name", "table_type", "remarks" },
            new Object[][] {
                { "orders", "TABLE", "Order records" },
                { "order_summary", "VIEW", null }
            }
        );

        JsonNode result = (JsonNode) method.invoke(null, kingbaseTableConnection(sql, tables, false), "APP", false);

        assertEquals("orders", result.path(0).path("name").asText());
        assertEquals("TABLE", result.path(0).path("table_type").asText());
        assertEquals("Order records", result.path(0).path("comment").asText());
        assertEquals("VIEW", result.path(1).path("table_type").asText());
        String discoverySql = sql.get(2);
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_class c"));
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_tables t"));
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_foreign_table ft"));
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_views"));
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_matviews"));
        assertEquals(true, discoverySql.contains("CAST(c.relname AS varchar(256))"));
        assertEquals(false, discoverySql.contains("relkind"));
        assertEquals(false, discoverySql.contains("sys_freespace"));
        assertEquals(false, discoverySql.contains("pg_relation_size_ex"));
    }

    @Test
    void kingbaseCompatibilityListTablesAvoidsRelkind() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseListTables", Connection.class, String.class, boolean.class);
        method.setAccessible(true);
        List<String> sql = new ArrayList<>();
        ResultSet tables = rowsResultSet(
            new String[] { "table_name", "table_type", "remarks" },
            new Object[][] { { "orders", "BASE TABLE", null }, { "order_summary", "VIEW", null } }
        );

        JsonNode result = (JsonNode) method.invoke(null, kingbaseTableConnection(sql, tables, true), "APP", false);

        assertEquals("TABLE", result.path(0).path("table_type").asText());
        assertEquals("VIEW", result.path(1).path("table_type").asText());
        assertEquals(true, sql.get(1).contains("LOWER(name) = 'database_mode'"));
        String discoverySql = sql.get(2);
        assertEquals(true, discoverySql.contains("FROM information_schema.tables"));
        assertEquals(false, discoverySql.contains("relkind"));
        assertEquals(false, discoverySql.contains("sys_freespace"));
    }

    @Test
    void kingbasePostgresCatalogModePreservesMaterializedViews() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseListTables", Connection.class, String.class, boolean.class);
        method.setAccessible(true);
        List<String> sql = new ArrayList<>();
        ResultSet tables = rowsResultSet(
            new String[] { "table_name", "table_type", "remarks" },
            new Object[][] { { "orders", "TABLE", null }, { "order_summary", "MATERIALIZED_VIEW", "Cached orders" } }
        );

        JsonNode result = (JsonNode) method.invoke(null, kingbasePostgresTableConnection(sql, tables), "APP", false);

        assertEquals("TABLE", result.path(0).path("table_type").asText());
        assertEquals("MATERIALIZED_VIEW", result.path(1).path("table_type").asText());
        assertEquals("SELECT 1 FROM sys_catalog.sys_namespace WHERE 1 = 0", sql.get(0));
        assertEquals("SELECT 1 FROM pg_catalog.pg_namespace WHERE 1 = 0", sql.get(1));
        String discoverySql = sql.get(2);
        assertEquals(true, discoverySql.contains("FROM pg_catalog.pg_class c"));
        assertEquals(true, discoverySql.contains("JOIN pg_catalog.pg_namespace n"));
        assertEquals(true, discoverySql.contains("c.relkind IN ('r', 'p', 'v', 'm', 'f')"));
    }

    @Test
    void kingbaseRegularTableDiscoveryExcludesCompositeTypesWithPositiveTableCatalog() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseListTables", Connection.class, String.class, boolean.class);
        method.setAccessible(true);
        List<String> sql = new ArrayList<>();

        JsonNode result = (JsonNode) method.invoke(null, kingbaseCompositeCatalogConnection(sql), "APP", false);

        assertEquals(1, result.size());
        assertEquals("orders", result.path(0).path("name").asText());
        String discoverySql = sql.get(2);
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_tables t"));
        assertEquals(true, discoverySql.contains("FROM sys_catalog.sys_foreign_table ft"));
        assertEquals(false, discoverySql.contains("information_schema.tables"));
        assertEquals(false, discoverySql.contains("sys_rewrite"));
        assertEquals(false, discoverySql.contains("sys_index"));
    }

    @Test
    void kingbaseEffectiveSchemaPreservesConnectionSchemaCase() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("kingbaseEffectiveSchema", Connection.class, String.class);
        method.setAccessible(true);
        Connection connection = (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, invokedMethod, args) -> switch (invokedMethod.getName()) {
                case "getSchema" -> "CaseSensitiveSchema";
                default -> defaultValue(invokedMethod.getReturnType());
            }
        );

        assertEquals("CaseSensitiveSchema", method.invoke(null, connection, null));
        assertEquals("ExplicitSchema", method.invoke(null, connection, "ExplicitSchema"));
    }

    @Test
    void columnIsNullablePrefersIsNullableStringWhenNullableCodeIsWrong() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("columnIsNullable", ResultSet.class);
        method.setAccessible(true);

        ResultSet rs = columnNullableResultSet("YES", DatabaseMetaData.columnNoNulls);

        assertEquals(true, method.invoke(null, rs));
    }

    @Test
    void columnIsNullableFallsBackToNullableCodeWhenStringIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("columnIsNullable", ResultSet.class);
        method.setAccessible(true);

        ResultSet rs = columnNullableResultSet(null, DatabaseMetaData.columnNullable);

        assertEquals(true, method.invoke(null, rs));
    }

    @Test
    void showFullColumnsMetadataCompletesMysqlCompatibleTypesAndComments() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "mergeShowFullColumnMetadata",
            Connection.class,
            ArrayNode.class,
            String.class,
            String.class
        );
        method.setAccessible(true);
        ArrayNode columns = MAPPER.createArrayNode();
        ObjectNode column = columns.addObject();
        column.put("name", "name");
        column.put("data_type", "varchar");
        column.putNull("extra");
        column.putNull("comment");

        method.invoke(null, showFullColumnsConnection(), columns, "app", "people");

        assertEquals("varchar(32)", columns.path(0).path("data_type").asText());
        assertEquals("auto_increment", columns.path(0).path("extra").asText());
        assertEquals("姓名", columns.path(0).path("comment").asText());
    }

    @Test
    void prestoListsSchemasInSelectedCatalogAndScopesTablesToTheSelectedSchema() throws Exception {
        String url = "jdbc:presto://presto.example.test:8080/system";
        ObjectNode config = MAPPER.createObjectNode().put("connection_string", url);
        try (Connection db = DriverManager.getConnection("jdbc:h2:mem:hive;DATABASE_TO_LOWER=TRUE", "sa", "");
             Statement stmt = db.createStatement()) {
            stmt.execute("CREATE SCHEMA pro_ads");
            stmt.execute("CREATE SCHEMA pro_ods");
            stmt.execute("CREATE SCHEMA empty_schema");
            stmt.execute("CREATE TABLE pro_ads.daily_revenue (id INT)");
            stmt.execute("CREATE TABLE pro_ods.raw_orders (id INT)");

            // 模拟不支持按目录枚举 schema 的 JDBC 元数据，实际查询交给内存库执行。
            Connection metadata = schemaMetadataConnection(new SQLFeatureNotSupportedException());
            Connection connection = (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "getMetaData" -> metadata.getMetaData();
                    case "getSchema" -> null;
                    default -> method.invoke(db, args);
                }
            );
            Driver driver = testDriver(url, connection);
            DriverManager.registerDriver(driver);
            try {
                ObjectNode params = MAPPER.createObjectNode().put("database", "hive");
                params.set("connection", config);
                JsonNode schemas = request("listSchemas", params.toString());
                assertFalse(schemas.has("error"), schemas.toString());
                List<String> names = new ArrayList<>();
                schemas.path("result").forEach(schema -> names.add(schema.asText()));
                assertTrue(names.containsAll(List.of("pro_ads", "pro_ods", "empty_schema")), names.toString());

                for (String schema : List.of("pro_ads", "pro_ods")) {
                    params.put("schema", schema);
                    JsonNode tables = request("listTables", params.toString());
                    assertFalse(tables.has("error"), tables.toString());
                    assertEquals(1, tables.path("result").size());
                    assertEquals("pro_ads".equals(schema) ? "daily_revenue" : "raw_orders",
                        tables.path("result").path(0).path("name").asText());
                }
            } finally {
                closeAndDeregister(config.toString(), driver);
            }
        }
    }

    @Test
    void prestoSchemaDiscoveryQuotesTheSelectedTrinoCatalogAndPreservesCase() throws Exception {
        String url = "jdbc:trino://trino.example.test:8080/system";
        ObjectNode config = MAPPER.createObjectNode().put("connection_string", url);
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver(url, prestoMetadataConnection(calls));
        DriverManager.registerDriver(driver);
        try {
            ObjectNode params = MAPPER.createObjectNode().put("database", "hi\"ve");
            params.set("connection", config);
            JsonNode schemas = request("listSchemas", params.toString());
            assertFalse(schemas.has("error"), schemas.toString());
            assertEquals(MAPPER.valueToTree(List.of("Sales", "sales")), schemas.path("result"));
            assertEquals(List.of(
                "prepare:SELECT schema_name FROM \"hi\"\"ve\".information_schema.schemata ORDER BY schema_name",
                "executeQuery"
            ), calls);
        } finally {
            closeAndDeregister(config.toString(), driver);
        }
    }

    @Test
    void prestoSchemaDiscoveryFallsBackOnlyToTheSelectedCatalogWhenQueryFails() throws Exception {
        String url = "jdbc:presto://presto.example.test:8080/system";
        ObjectNode config = MAPPER.createObjectNode().put("connection_string", url);
        List<String> calls = new ArrayList<>();
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getSchemas".equals(method.getName())) {
                    String catalog = args == null ? null : (String) args[0];
                    calls.add("getSchemas:" + catalog);
                    if ("restricted".equals(catalog)) {
                        throw new SQLFeatureNotSupportedException();
                    }
                    // 模拟驱动忽略目录参数，混入其他目录和归属不明的 schema。
                    return rowsResultSet(
                        new String[] { "TABLE_SCHEM", "TABLE_CATALOG" },
                        new Object[][] { { "runtime", "system" }, { "sales", "hive" }, { "unknown", null } }
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        Connection connection = (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> {
                    calls.add("prepare");
                    throw new SQLException("Access denied to information_schema.schemata");
                }
                case "getMetaData" -> metadata;
                case "getSchema" -> "system_default";
                default -> defaultValue(method.getReturnType());
            }
        );
        Driver driver = testDriver(url, connection);
        DriverManager.registerDriver(driver);
        try {
            ObjectNode params = MAPPER.createObjectNode().put("database", "hive");
            params.set("connection", config);
            JsonNode schemas = request("listSchemas", params.toString());
            assertFalse(schemas.has("error"), schemas.toString());
            assertEquals(MAPPER.valueToTree(List.of("sales")), schemas.path("result"));
            assertEquals(List.of("prepare", "getSchemas:hive"), calls);

            for (String catalog : List.of("missing", "restricted")) {
                calls.clear();
                params.put("database", catalog);
                JsonNode empty = request("listSchemas", params.toString());
                assertFalse(empty.has("error"), empty.toString());
                assertEquals(MAPPER.createArrayNode(), empty.path("result"));
                assertEquals(List.of("prepare", "getSchemas:" + catalog), calls);
            }
        } finally {
            closeAndDeregister(config.toString(), driver);
        }
    }

    @Test
    void prestoSchemaDiscoveryUsesJdbcMetadataWithoutASelectedCatalog() throws Exception {
        String url = "jdbc:trino://trino.example.test:8080/system";
        ObjectNode config = MAPPER.createObjectNode().put("connection_string", url);
        List<String> calls = new ArrayList<>();
        Driver driver = testDriver(url, hiveMetadataConnection(calls));
        DriverManager.registerDriver(driver);
        try {
            ObjectNode params = MAPPER.createObjectNode().put("database", "");
            params.set("connection", config);
            JsonNode schemas = request("listSchemas", params.toString());
            assertFalse(schemas.has("error"), schemas.toString());
            assertEquals(MAPPER.valueToTree(List.of("default", "warehouse")), schemas.path("result"));
            assertEquals(List.of("getSchemas"), calls);
        } finally {
            closeAndDeregister(config.toString(), driver);
        }
    }

    @Test
    void prestoListTablesUsesInformationSchemaInsteadOfJdbcMetadata() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new PrestoMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listTables", """
                {
                  "connection": {
                    "connection_string": "jdbc:presto://presto.example.test:8080/hive",
                    "connect_timeout_secs": 30
                  },
                  "database": "hive",
                  "schema": "sales_analytics"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("daily_revenue", response.path("result").path(0).path("name").asText());
            assertEquals("TABLE", response.path("result").path(0).path("table_type").asText());
            assertEquals("revenue_view", response.path("result").path(1).path("name").asText());
            assertEquals("VIEW", response.path("result").path(1).path("table_type").asText());
            assertEquals(
                List.of(
                    "prepare:SELECT table_name, table_type FROM \"hive\".information_schema.tables WHERE table_schema = ? AND table_type IN ('BASE TABLE', 'VIEW') ORDER BY table_type, table_name",
                    "setString:1:sales_analytics",
                    "executeQuery"
                ),
                calls
            );
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void prestoListTablesPushesFilterAndLimitToInformationSchema() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new PrestoMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("listTables", """
                {
                  "connection": {
                    "connection_string": "jdbc:presto://presto.example.test:8080/hive",
                    "connect_timeout_secs": 30
                  },
                  "database": "hive",
                  "schema": "sales_analytics",
                  "filter": "Daily_%",
                  "limit": 20
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                List.of(
                    "prepare:SELECT table_name, table_type FROM \"hive\".information_schema.tables WHERE table_schema = ? AND table_type IN ('BASE TABLE', 'VIEW') AND lower(table_name) LIKE ? ESCAPE '\\' ORDER BY table_type, table_name LIMIT 20",
                    "setString:1:sales_analytics",
                    "setString:2:daily\\_\\%%",
                    "executeQuery"
                ),
                calls
            );
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void prestoGetColumnsUsesInformationSchemaInsteadOfJdbcMetadata() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new PrestoMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        try {
            JsonNode response = request("getColumns", """
                {
                  "connection": {
                    "connection_string": "jdbc:presto://presto.example.test:8080/hive",
                    "connect_timeout_secs": 30
                  },
                  "database": "hive",
                  "schema": "sales_analytics",
                  "table": "daily_revenue"
                }
                """);

            assertFalse(response.has("error"), response.toString());
            assertEquals("amount", response.path("result").path(0).path("name").asText());
            assertEquals("decimal(12,2)", response.path("result").path(0).path("data_type").asText());
            assertEquals(12, response.path("result").path(0).path("numeric_precision").asInt());
            assertEquals(2, response.path("result").path(0).path("numeric_scale").asInt());
            assertEquals(
                List.of(
                    "prepare:SELECT column_name, data_type, is_nullable, column_default, comment FROM \"hive\".information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
                    "setString:1:sales_analytics",
                    "setString:2:daily_revenue",
                    "executeQuery"
                ),
                calls
            );
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    @Test
    void oracleMetadataObjectTypeAcceptsPackageBodyAliases() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleMetadataObjectType", String.class);
        method.setAccessible(true);

        assertEquals("PACKAGE_BODY", method.invoke(null, "PACKAGE BODY"));
        assertEquals("PACKAGE_BODY", method.invoke(null, "PACKAGE_BODY"));
        assertEquals("PACKAGE", method.invoke(null, "PACKAGE"));
    }

    @Test
    void listIndexesReturnsPrimaryAndUniqueIndexes() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "DROP TABLE IF EXISTS codex_jdbc_indexes"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE codex_jdbc_indexes (id INT CONSTRAINT codex_jdbc_indexes_pk PRIMARY KEY, code VARCHAR(32), CONSTRAINT codex_jdbc_indexes_code_uq UNIQUE(code))"
            }
            """.formatted(CONNECTION));

        JsonNode response = request("listIndexes", """
            {
              "connection": %s,
              "schema": "PUBLIC",
              "table": "CODEX_JDBC_INDEXES"
            }
            """.formatted(CONNECTION));

        assertFalse(response.has("error"), response.toString());
        JsonNode indexes = response.path("result");
        JsonNode primary = findByName(indexes, "CODEX_JDBC_INDEXES_PK_INDEX_4");
        if (primary == null) {
            primary = findIndexByColumn(indexes, "ID");
        }
        JsonNode unique = findByName(indexes, "CODEX_JDBC_INDEXES_CODE_UQ_INDEX_4");
        if (unique == null) {
            unique = findIndexByColumn(indexes, "CODE");
        }
        assertEquals(true, primary.path("is_primary").asBoolean(), indexes.toString());
        assertEquals(true, primary.path("is_unique").asBoolean(), indexes.toString());
        assertEquals(true, unique.path("is_unique").asBoolean(), indexes.toString());
        assertEquals(false, unique.path("is_primary").asBoolean(), indexes.toString());
    }

    @Test
    void oracleListIndexesGroupsColumnsAndMarksPrimaryKey() throws Exception {
        ResultSet rows = rowsResultSet(
            new String[] { "index_name", "uniqueness", "index_type", "column_name", "is_primary", "column_position", "partitioned", "visibility", "descend", "column_expression" },
            new Object[][] {
                { "CODEX_7046_CODE_IDX", "NONUNIQUE", "NORMAL", "CODE", 0, 1, "NO", "VISIBLE", "ASC", null },
                { "CODEX_7046_PK", "UNIQUE", "NORMAL", "ID", 1, 1, "NO", "VISIBLE", "ASC", null },
                { "CODEX_7046_PK", "UNIQUE", "NORMAL", "TENANT_ID", 1, 2, "NO", "VISIBLE", "ASC", null }
            }
        );
        Connection conn = preparedStatementConnection(rows);
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "oracleListIndexes",
            Connection.class,
            String.class,
            String.class
        );
        method.setAccessible(true);

        JsonNode indexes = (JsonNode) method.invoke(null, conn, "DBX_TEST", "CODEX_7046_META");

        JsonNode primary = findByName(indexes, "CODEX_7046_PK");
        assertEquals(true, primary.path("is_primary").asBoolean());
        assertEquals(true, primary.path("is_unique").asBoolean());
        assertEquals("ID", primary.path("columns").path(0).asText());
        assertEquals("TENANT_ID", primary.path("columns").path(1).asText());
        JsonNode secondary = findByName(indexes, "CODEX_7046_CODE_IDX");
        assertEquals(false, secondary.path("is_primary").asBoolean());
        assertEquals(false, secondary.path("is_unique").asBoolean());
    }

    @Test
    void oracleIndexMetadataPreservesGuardFidelity() throws Exception {
        ResultSet rows = rowsResultSet(
            new String[]{"index_name", "uniqueness", "index_type", "column_name", "is_primary", "column_position", "partitioned", "visibility", "descend", "column_expression", "index_owner"},
            new Object[][]{
                {" Ix(a) ", "NONUNIQUE", "FUNCTION-BASED NORMAL", "SYS_NC0001$", 0, 1, "NO", "INVISIBLE", "DESC", "LOWER(\" Code \" )", " Index Owner "},
                {" Ix(a) ", "NONUNIQUE", "FUNCTION-BASED NORMAL", "ID", 0, 2, "NO", "INVISIBLE", "ASC", null, " Index Owner "},
                {"UNKNOWN", "UNIQUE", "NORMAL", "ID", 0, 1, null, "VISIBLE", "ASC", null, "Other"}
            });
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListIndexes", Connection.class, String.class, String.class);
        method.setAccessible(true);
        JsonNode indexes = (JsonNode) method.invoke(null, preparedStatementConnection(rows), "Owner", " T(a) ");

        JsonNode index = findByName(indexes, " Ix(a) ");
        assertEquals(" Index Owner ", index.path("owner").asText());
        assertEquals("LOWER(\" Code \" )", index.path("columns").path(0).asText());
        assertEquals(true, index.path("key_is_expression").path(0).asBoolean());
        assertEquals(false, index.path("key_is_expression").path(1).asBoolean());
        assertEquals("DESC", index.path("key_directions").path(0).asText());
        assertEquals("ASC", index.path("key_directions").path(1).asText());
        assertEquals("INVISIBLE", index.path("visibility").asText());
        assertEquals(true, index.path("key_metadata_complete").asBoolean());
        assertEquals(false, findByName(indexes, "UNKNOWN").path("key_metadata_complete").asBoolean());
    }

    @Test
    void exactOracleMetadataReadsLongValuesBeforeOtherColumns() throws Exception {
        ResultSet columns = longFirstResultSet("data_default", new String[] {
            "data_default", "column_name", "data_type", "nullable", "data_precision", "data_scale",
            "char_length", "data_length", "char_used", "comments"
        }, new Object[][] {
            {"'first default'", " Code ", "VARCHAR2", "Y", null, null, 8, 32, "C", "raw column"},
            {null, "ID", "NUMBER", "N", 12, 0, null, 22, null, null}
        });
        ResultSet indexes = longFirstResultSet("column_expression", new String[] {
            "column_expression", "index_name", "uniqueness", "index_type", "column_name", "column_position",
            "partitioned", "visibility", "descend", "is_primary", "index_owner"
        }, new Object[][] {
            {"LOWER(\" Code \")", " Ix (a) ", "NONUNIQUE", "FUNCTION-BASED NORMAL", "SYS_NC0001$", 1, "NO", "VISIBLE", "ASC", 0, " Index Owner "},
            {null, " Ix (a) ", "NONUNIQUE", "FUNCTION-BASED NORMAL", "ID", 2, "NO", "VISIBLE", "DESC", 0, " Index Owner "}
        });
        Connection conn = (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[] {Connection.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> {
                    String sql = String.valueOf(args[0]);
                    if (sql.contains("FROM all_constraints cons")) {
                        yield preparedStatement(rowsResultSet(new String[] {"column_name"}, new Object[][] {{"ID"}}));
                    }
                    yield preparedStatement(sql.contains("FROM all_tab_columns c") ? columns : indexes);
                }
                case "isClosed" -> false;
                default -> defaultValue(method.getReturnType());
            });
        String config = "{\"connection_string\":\"jdbc:oracle:dbx-long-first\"}";
        Driver driver = testDriver("jdbc:oracle:dbx-long-first", conn);
        DriverManager.registerDriver(driver);
        try {
            JsonNode columnResponse = request("getColumns", """
                {"connection":%s,"schema":"Owner","table":" T(a) ","exact_identity":true}
                """.formatted(config));
            assertFalse(columnResponse.has("error"), columnResponse.toString());
            assertEquals("'first default'", columnResponse.path("result").path(0).path("column_default").asText());
            assertEquals("VARCHAR2(8 CHAR)", columnResponse.path("result").path(0).path("data_type").asText());
            assertTrue(columnResponse.path("result").path(1).path("is_primary_key").asBoolean());
            JsonNode indexResponse = request("listIndexes", """
                {"connection":%s,"schema":"Owner","table":" T(a) ","exact_identity":true}
                """.formatted(config));
            assertFalse(indexResponse.has("error"), indexResponse.toString());
            JsonNode index = indexResponse.path("result").path(0);
            assertEquals(" Index Owner ", index.path("owner").asText());
            assertEquals("LOWER(\" Code \")", index.path("columns").path(0).asText());
            assertEquals("ID", index.path("columns").path(1).asText());
            assertTrue(index.path("key_metadata_complete").asBoolean());
        } finally {
            closeAndDeregister(config, driver);
        }
    }

    @Test
    void exactOracleIndexesSeparateEqualNamesByDictionaryOwner() throws Exception {
        ResultSet rows = rowsResultSet(
            new String[]{"index_name", "uniqueness", "index_type", "column_name", "is_primary", "column_position", "partitioned", "visibility", "descend", "column_expression", "index_owner"},
            new Object[][]{
                {" Ix(a) ", "NONUNIQUE", "NORMAL", "ID", 0, 1, "NO", "VISIBLE", "ASC", null, " Index Owner "},
                {" Ix(a) ", "NONUNIQUE", "NORMAL", "CODE", 0, 1, "NO", "VISIBLE", "ASC", null, "Other"}
            });
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListIndexes", Connection.class, String.class, String.class, boolean.class);
        method.setAccessible(true);
        JsonNode indexes = (JsonNode) method.invoke(null, preparedStatementConnection(rows), " Parent ", " T(a) ", true);
        assertEquals(2, indexes.size());
        assertEquals(" Index Owner ", indexes.get(0).path("owner").asText());
        assertEquals("Other", indexes.get(1).path("owner").asText());
        assertEquals(1, indexes.get(0).path("columns").size());
        assertEquals(1, indexes.get(1).path("columns").size());
    }

    @Test
    void exactOracleColumnsPropagatePrimaryKeyDictionaryFailure() throws Exception {
        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:exact_pk_failure", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY)");
            String config = "{\"connection_string\":\"jdbc:oracle:dbx-exact-pk-error\"}";
            Driver driver = testDriver("jdbc:oracle:dbx-exact-pk-error", conn);
            DriverManager.registerDriver(driver);
            try {
                JsonNode response = request("getColumns", """
                    {"connection":%s,"schema":"DM6_SCHEMA","table":"DM6_TABLE","exact_identity":true}
                    """.formatted(config));
                assertTrue(response.has("error"), response.toString());
                assertTrue(response.path("error").path("message").asText().toLowerCase().contains("all_constraints"), response.toString());
            } finally {
                closeAndDeregister(config, driver);
            }
        }
    }

    @Test
    void explicitOracleFamilyIndexRequestsPreserveBothOwnersAndPageOnce() throws Exception {
        for (String prefix : List.of("jdbc:oracle:", "jdbc:dm:", "jdbc:oceanbase:oracle://")) {
            try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:schema_index_" + prefix.hashCode(), "sa", "")) {
                conn.createStatement().execute("CREATE TABLE all_indexes (owner VARCHAR, index_name VARCHAR, table_owner VARCHAR, table_name VARCHAR)");
                conn.createStatement().execute("INSERT INTO all_indexes VALUES (' Index Owner ', ' Ix (a) ', 'Table Owner', ' T(a) '), (' Index Owner ', 'IxB', 'Table Owner', 'T'), (' Index Owner ', 'IxC', 'Table Owner', 'T'), ('INDEX OWNER', 'WRONG', 'WRONG', 'WRONG')");
                String config = MAPPER.createObjectNode().put("connection_string", prefix + "dbx-index-exact").toString();
                Driver driver = testDriver(prefix, conn);
                DriverManager.registerDriver(driver);
                try {
                    JsonNode response = request("listObjects", """
                        {"connection":%s,"schema":" Index Owner ","object_types":["INDEX"],"exact_identity":true,"limit":1,"offset":0}
                        """.formatted(config));
                    assertFalse(response.has("error"), response.toString());
                    JsonNode index = response.path("result").path(0);
                    assertEquals(1, response.path("result").size());
                    assertEquals(" Ix (a) ", index.path("name").asText());
                    assertEquals(" Index Owner ", index.path("schema").asText());
                    assertEquals("Table Owner", index.path("parent_schema").asText());
                    assertEquals(" T(a) ", index.path("parent_name").asText());
                    JsonNode page = request("listObjects", """
                        {"connection":%s,"schema":" Index Owner ","object_types":["INDEX"],"exact_identity":true,"limit":1,"offset":1}
                        """.formatted(config));
                    assertFalse(page.has("error"), page.toString());
                    assertEquals(1, page.path("result").size());
                    assertEquals("IxB", page.path("result").path(0).path("name").asText());
                } finally {
                    closeAndDeregister(config, driver);
                }
            }
        }
    }

    @Test
    void listIndexesDegradesToEmptyWhenDriverRejectsIndexMetadata() throws Exception {
        for (Throwable failure : List.of(
            new SQLFeatureNotSupportedException("indexes not supported"),
            new UnsupportedOperationException("unsupported"),
            new AbstractMethodError("unsupported")
        )) {
            String connection = """
                { "connection_string": "jdbc:dbx-index-metadata:%s" }
                """.formatted(failure.getClass().getSimpleName());
            Driver driver = testDriver("jdbc:dbx-index-metadata:", indexMetadataConnection(failure));
            DriverManager.registerDriver(driver);
            try {
                JsonNode response = request("listIndexes", """
                    {
                      "connection": %s,
                      "schema": "PUBLIC",
                      "table": "SOME_TABLE"
                    }
                    """.formatted(connection));

                assertFalse(response.has("error"), failure.getClass().getSimpleName() + ": " + response);
                assertEquals(0, response.path("result").size(), failure.getClass().getSimpleName() + ": " + response);
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    @Test
    void listSchemasDegradesToEmptyWhenDriverRejectsSchemaMetadata() throws Exception {
        // #11127: jTDS against SQL Server 2000 throws AbstractMethodError (not a proper
        // SQLException) from DatabaseMetaData.getSchemas(String, String) because its
        // implementation predates that JDBC overload. Clicking a table/database in the
        // sidebar must degrade gracefully instead of failing the whole connection.
        for (Throwable failure : List.of(
            new SQLFeatureNotSupportedException("schemas not supported"),
            new UnsupportedOperationException("unsupported"),
            new AbstractMethodError("unsupported")
        )) {
            String connection = """
                { "connection_string": "jdbc:dbx-schema-metadata:%s" }
                """.formatted(failure.getClass().getSimpleName());
            Driver driver = testDriver("jdbc:dbx-schema-metadata:", schemaMetadataConnection(failure));
            DriverManager.registerDriver(driver);
            try {
                JsonNode response = request("listSchemas", """
                    {
                      "connection": %s,
                      "database": "public"
                    }
                    """.formatted(connection));

                assertFalse(response.has("error"), failure.getClass().getSimpleName() + ": " + response);
                assertEquals(true, response.path("result").isArray(), failure.getClass().getSimpleName() + ": " + response);
                assertEquals(0, response.path("result").size(), failure.getClass().getSimpleName() + ": " + response);
            } finally {
                closeAndDeregister(connection, driver);
            }
        }
    }

    @Test
    void oracleListSchemasFallsBackToJdbcSchemasWhenAllUsersIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListSchemas", Connection.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_all_users;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA DM6_TEST_SCHEMA");

            JsonNode result = (JsonNode) method.invoke(null, conn);
            assertFalse(result.isNull());
            assertEquals(true, result.isArray());
            boolean found = false;
            for (JsonNode node : result) {
                if ("DM6_TEST_SCHEMA".equalsIgnoreCase(node.asText())) {
                    found = true;
                    break;
                }
            }
            assertEquals(true, found);
        }
    }

    @Test
    void oracleListTablesFallsBackToJdbcTablesWhenAllTabCommentsIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListTables", Connection.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_tab_comments;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA IF NOT EXISTS DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY)");

            JsonNode result = (JsonNode) method.invoke(null, conn, "DM6_SCHEMA");
            assertFalse(result.isNull());
            assertEquals(true, result.isArray());
            boolean found = false;
            for (JsonNode node : result) {
                if ("DM6_TABLE".equalsIgnoreCase(node.path("name").asText())) {
                    found = true;
                    break;
                }
            }
            assertEquals(true, found);
        }
    }

    @Test
    void oracleGetColumnsFallsBackToJdbcColumnsWhenAllTabColumnsIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleGetColumns", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_tab_cols;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA IF NOT EXISTS DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY, name VARCHAR(64))");

            JsonNode result = (JsonNode) method.invoke(null, conn, "DM6_SCHEMA", "DM6_TABLE");
            assertFalse(result.isNull());
            assertEquals(true, result.isArray());
            assertEquals(2, result.size());
            assertEquals("ID", result.path(0).path("name").asText().toUpperCase());
            assertEquals("NAME", result.path(1).path("name").asText().toUpperCase());
        }
    }

    @Test
    void oracleGetColumnsPreservesLengthAndNumberSemantics() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleGetColumns", Connection.class, String.class, String.class);
        method.setAccessible(true);
        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:oracle_column_semantics", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE all_tab_comments (owner VARCHAR, table_name VARCHAR, table_type VARCHAR)");
            conn.createStatement().execute("INSERT INTO all_tab_comments VALUES ('Owner', ' T(a) ', 'TABLE')");
            conn.createStatement().execute("CREATE TABLE all_tab_columns (owner VARCHAR, table_name VARCHAR, column_name VARCHAR, data_type VARCHAR, nullable VARCHAR, data_default VARCHAR, data_precision INT, data_scale INT, char_length INT, data_length INT, char_used VARCHAR, column_id INT)");
            conn.createStatement().execute("CREATE TABLE all_col_comments (owner VARCHAR, table_name VARCHAR, column_name VARCHAR, comments VARCHAR)");
            conn.createStatement().execute("CREATE TABLE all_constraints (owner VARCHAR, table_name VARCHAR, constraint_name VARCHAR, constraint_type VARCHAR)");
            conn.createStatement().execute("CREATE TABLE all_cons_columns (owner VARCHAR, table_name VARCHAR, constraint_name VARCHAR, column_name VARCHAR)");
            conn.createStatement().execute("INSERT INTO all_tab_columns VALUES " +
                "('Owner',' T(a) ','A','VARCHAR2','Y','''x''',NULL,NULL,4,16,'C',1)," +
                "('Owner',' T(a) ','B','CHAR','Y',NULL,NULL,NULL,8,8,'B',2)," +
                "('Owner',' T(a) ','C','NVARCHAR2','Y',NULL,NULL,NULL,3,6,NULL,3)," +
                "('Owner',' T(a) ','D','NCHAR','Y',NULL,NULL,NULL,2,4,NULL,4)," +
                "('Owner',' T(a) ','E','NUMBER','Y',NULL,12,2,NULL,22,NULL,5)," +
                "('Owner',' T(a) ','F','NUMBER','Y',NULL,NULL,-2,NULL,22,NULL,6)," +
                "('Owner',' T(a) ','G','FLOAT','Y',NULL,63,NULL,NULL,22,NULL,7)," +
                "('Owner',' T(a) ','H','RAW','Y',NULL,NULL,NULL,NULL,16,NULL,8)," +
                "('Owner',' T(a) ','I','VARCHAR2','Y',NULL,NULL,NULL,NULL,NULL,NULL,9)");
            JsonNode columns = (JsonNode) method.invoke(null, conn, "Owner", " T(a) ");
            List<String> types = new ArrayList<>();
            columns.forEach(column -> types.add(column.path("data_type").asText()));
            assertEquals(List.of("VARCHAR2(4 CHAR)", "CHAR(8 BYTE)", "NVARCHAR2(3)", "NCHAR(2)", "NUMBER(12,2)", "NUMBER(*,-2)", "FLOAT(63)", "RAW(16)", "VARCHAR2"), types);
            assertEquals("'x'", columns.path(0).path("column_default").asText());
        }
    }

    @Test
    void oraclePrimaryKeysFallsBackToJdbcWhenAllConstraintsIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oraclePrimaryKeys", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_constraints;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA IF NOT EXISTS DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY, name VARCHAR(64))");

            @SuppressWarnings("unchecked")
            Set<String> pks = (Set<String>) method.invoke(null, conn, "DM6_SCHEMA", "DM6_TABLE");
            assertFalse(pks.isEmpty());
            assertEquals(true, pks.contains("ID") || pks.contains("id"));
        }
    }

    @Test
    void oracleListObjectsFallsBackToJdbcWhenOracleViewsAreMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListObjects", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_objects;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA IF NOT EXISTS DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY)");
            conn.createStatement().execute("CREATE VIEW DM6_SCHEMA.DM6_VIEW AS SELECT * FROM DM6_SCHEMA.DM6_TABLE");
            conn.createStatement().execute("CREATE ALIAS DM6_SCHEMA.DM6_PROC AS 'String proc() { return \"\"; }'");

            JsonNode result = (JsonNode) method.invoke(null, conn, "DM6_SCHEMA", "DM6_SCHEMA");
            assertFalse(result.isNull());
            assertEquals(true, result.isArray());
            boolean foundTable = false;
            boolean foundView = false;
            boolean foundProc = false;
            for (JsonNode node : result) {
                String name = node.path("name").asText();
                if ("DM6_TABLE".equalsIgnoreCase(name)) {
                    foundTable = true;
                } else if ("DM6_VIEW".equalsIgnoreCase(name)) {
                    foundView = true;
                } else if ("DM6_PROC".equalsIgnoreCase(name)) {
                    foundProc = true;
                }
            }
            assertEquals(true, foundTable);
            assertEquals(true, foundView);
            assertEquals(true, foundProc);
        }
    }

    @Test
    void oracleListIndexesFallsBackToJdbcIndexesWhenAllIndexesIsMissing() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleListIndexes", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_no_indexes;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE SCHEMA IF NOT EXISTS DM6_SCHEMA");
            conn.createStatement().execute("CREATE TABLE DM6_SCHEMA.DM6_TABLE (id INT PRIMARY KEY, code VARCHAR(32))");
            conn.createStatement().execute("CREATE INDEX DM6_SCHEMA.idx_code ON DM6_SCHEMA.DM6_TABLE(code)");

            JsonNode result = (JsonNode) method.invoke(null, conn, "DM6_SCHEMA", "DM6_TABLE");
            assertFalse(result.isNull());
            assertEquals(true, result.isArray());
            boolean found = false;
            for (JsonNode node : result) {
                if ("IDX_CODE".equalsIgnoreCase(node.path("name").asText())) {
                    found = true;
                    break;
                }
            }
            assertEquals(true, found);
            boolean primaryMarked = false;
            for (JsonNode node : result) {
                boolean idColumn = false;
                for (JsonNode column : node.path("columns")) {
                    if ("ID".equalsIgnoreCase(column.asText())) {
                        idColumn = true;
                        break;
                    }
                }
                if (idColumn && node.path("is_primary").asBoolean()) {
                    primaryMarked = true;
                }
            }
            assertEquals(true, primaryMarked);
        }
    }

    @Test
    void oracleEffectiveSchemaUsesExactOwnerBeforeUppercaseFallback() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleEffectiveSchema", Connection.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_owner;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE all_users (username VARCHAR(64))");
            conn.createStatement().execute("INSERT INTO all_users(username) VALUES ('mixed_owner'), ('SYSDBA')");

            assertEquals("mixed_owner", method.invoke(null, conn, "mixed_owner"));
            assertEquals("SYSDBA", method.invoke(null, conn, "sysdba"));
        }
    }

    @Test
    void strictOraclePackageSourceCarriesMetadataOriginWithoutChangingOrdinarySource() throws Exception {
        List<String> metadataKinds = new ArrayList<>();
        Connection conn = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class}, (proxy, method, args) -> {
            if (method.getName().equals("getAutoCommit")) return true;
            if (method.getName().equals("prepareStatement")) {
                String sql = (String) args[0];
                return Proxy.newProxyInstance(PreparedStatement.class.getClassLoader(), new Class<?>[]{PreparedStatement.class}, (statement, invoked, values) -> {
                    if (invoked.getName().equals("setString") && sql.contains("GET_DDL") && values[0].equals(1)) metadataKinds.add((String) values[1]);
                    if (invoked.getName().equals("executeQuery")) return rowsResultSet(new String[]{"VALUE"}, new Object[][]{{sql.contains("all_users") ? "APP" : "CREATE OR REPLACE PACKAGE APP.P AS END;"}});
                    return defaultValue(invoked.getReturnType());
                });
            }
            return defaultValue(method.getReturnType());
        });
        Driver driver = (Driver) Proxy.newProxyInstance(Driver.class.getClassLoader(), new Class<?>[]{Driver.class}, (proxy, method, args) -> {
            if (method.getName().equals("acceptsURL")) return ((String) args[0]).startsWith("jdbc:oracle:dbx-package-source:");
            if (method.getName().equals("connect")) return ((String) args[0]).startsWith("jdbc:oracle:dbx-package-source:") ? conn : null;
            return defaultValue(method.getReturnType());
        });
        String connection = "{\"connection_string\":\"jdbc:oracle:dbx-package-source:test\",\"username\":\"APP\"}";
        DriverManager.registerDriver(driver);
        try {
            for (boolean strict : new boolean[]{false, true}) {
                JsonNode response = request("getObjectSource", "{\"connection\":" + connection + ",\"schema\":\"APP\",\"name\":\"P\",\"object_type\":\"PACKAGE\",\"include_source_origin\":" + strict + "}");
                assertFalse(response.has("error"), response.toString());
                JsonNode result = response.path("result");
                assertEquals("PACKAGE", result.path("object_type").asText());
                assertEquals(strict, result.has("source_origin"));
                if (strict) assertEquals("oracle-metadata", result.path("source_origin").asText());
            }
            assertEquals(List.of("PACKAGE", "PACKAGE_SPEC"), metadataKinds);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void oracleResolveTableUsesExactNameBeforeUppercaseFallback() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleResolveTable", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_table;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE all_tab_comments (owner VARCHAR(64), table_name VARCHAR(64))");
            conn.createStatement().execute(
                "INSERT INTO all_tab_comments(owner, table_name) VALUES ('SYSDBA', 'mixed_table'), ('SYSDBA', 'ORDERS')"
            );

            assertEquals("mixed_table", method.invoke(null, conn, "SYSDBA", "mixed_table"));
            assertEquals("ORDERS", method.invoke(null, conn, "SYSDBA", "orders"));
        }
    }

    @Test
    void oracleGetColumnsMergesDuplicateMetadataRowsAndKeepsComments() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("oracleGetColumns", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_oracle_duplicate_columns;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute(
                "CREATE TABLE all_tab_comments (owner VARCHAR(64), table_name VARCHAR(64), table_type VARCHAR(16))"
            );
            conn.createStatement().execute(
                "CREATE TABLE all_tab_columns (" +
                    "owner VARCHAR(64), table_name VARCHAR(64), column_name VARCHAR(64), data_type VARCHAR(32), " +
                    "nullable VARCHAR(1), data_default VARCHAR(64), data_precision INT, data_scale INT, char_length INT, data_length INT, char_used VARCHAR(1), column_id INT)"
            );
            conn.createStatement().execute(
                "CREATE TABLE all_col_comments (owner VARCHAR(64), table_name VARCHAR(64), column_name VARCHAR(64), comments VARCHAR(128))"
            );
            conn.createStatement().execute(
                "CREATE TABLE all_constraints (owner VARCHAR(64), table_name VARCHAR(64), constraint_name VARCHAR(64), constraint_type VARCHAR(1))"
            );
            conn.createStatement().execute(
                "CREATE TABLE all_cons_columns (owner VARCHAR(64), table_name VARCHAR(64), constraint_name VARCHAR(64), column_name VARCHAR(64))"
            );
            conn.createStatement().execute(
                "INSERT INTO all_tab_comments(owner, table_name, table_type) VALUES ('SYSDBA', 'F02_TFBH', 'TABLE')"
            );
            conn.createStatement().execute(
                "INSERT INTO all_tab_columns(owner, table_name, column_name, data_type, nullable, data_default, data_precision, data_scale, char_length, column_id) " +
                    "VALUES ('SYSDBA', 'F02_TFBH', 'ID', 'INT', 'N', NULL, 10, 0, NULL, 1), " +
                    "('SYSDBA', 'F02_TFBH', 'TFBH', 'VARCHAR', 'Y', NULL, NULL, NULL, 8, 2)"
            );
            conn.createStatement().execute(
                "INSERT INTO all_col_comments(owner, table_name, column_name, comments) VALUES " +
                    "('SYSDBA', 'F02_TFBH', 'ID', NULL), " +
                    "('SYSDBA', 'F02_TFBH', 'ID', '源主键'), " +
                    "('SYSDBA', 'F02_TFBH', 'TFBH', NULL), " +
                    "('SYSDBA', 'F02_TFBH', 'TFBH', '台账编号')"
            );
            conn.createStatement().execute(
                "INSERT INTO all_constraints(owner, table_name, constraint_name, constraint_type) VALUES ('SYSDBA', 'F02_TFBH', 'PK_F02_TFBH', 'P')"
            );
            conn.createStatement().execute(
                "INSERT INTO all_cons_columns(owner, table_name, constraint_name, column_name) VALUES ('SYSDBA', 'F02_TFBH', 'PK_F02_TFBH', 'ID')"
            );

            JsonNode columns = MAPPER.valueToTree(method.invoke(null, conn, "SYSDBA", "F02_TFBH"));

            assertEquals(2, columns.size());
            assertEquals("ID", columns.path(0).path("name").asText());
            assertEquals("源主键", columns.path(0).path("comment").asText());
            assertEquals(true, columns.path(0).path("is_primary_key").asBoolean());
            assertEquals("TFBH", columns.path(1).path("name").asText());
            assertEquals("台账编号", columns.path(1).path("comment").asText());
        }
    }

    @Test
    void zenithConnectionIsDetectedByUrlOrDriverClass() throws Exception {
        assertTrue(DbxJdbcPlugin.isZenithConnection(MAPPER.readTree("""
            { "connection_string": "JDBC:Zenith:@192.0.2.10:1888" }
            """)));
        assertTrue(DbxJdbcPlugin.isZenithConnection(MAPPER.readTree("""
            { "connection_string": "jdbc:wrapped:x", "jdbc_driver_class": " com.huawei.gauss.jdbc.ZenithDriver " }
            """)));
        assertFalse(DbxJdbcPlugin.isZenithConnection(MAPPER.readTree("""
            { "connection_string": "jdbc:oracle:thin:@//db:1521/ORCL" }
            """)));
        assertFalse(DbxJdbcPlugin.isZenithConnection(MAPPER.readTree("""
            { "connection_string": "jdbc:gaussdb://db:8000/postgres", "jdbc_driver_class": "com.huawei.gaussdb.jdbc.Driver" }
            """)));
    }

    @Test
    void zenithListsSchemasFromDbUsersAndDefaultsToLoginUser() throws Exception {
        Method listSchemas = DbxJdbcPlugin.class.getDeclaredMethod("zenithListSchemas", Connection.class);
        listSchemas.setAccessible(true);
        Method effectiveSchema = DbxJdbcPlugin.class.getDeclaredMethod("zenithEffectiveSchema", Connection.class, String.class);
        effectiveSchema.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_zenith_users;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE DB_USERS (USERNAME VARCHAR(64))");
            conn.createStatement().execute("INSERT INTO DB_USERS(USERNAME) VALUES ('SYS'), ('APP_USER'), ('APP_USER_ARCHIVE')");

            JsonNode schemas = (JsonNode) listSchemas.invoke(null, conn);
            assertEquals(List.of("APP_USER", "APP_USER_ARCHIVE", "SYS"), MAPPER.convertValue(schemas, List.class));
            assertEquals("APP_USER", effectiveSchema.invoke(null, conn, "app_user"));
            // Connection.getSchema() is unimplemented by the driver; the login user comes from SELECT USER FROM DUAL.
            assertEquals("SA", effectiveSchema.invoke(null, conn, ""));
        }
    }

    @Test
    void zenithListSchemasFallsBackToLoginUserWithoutDbUsers() throws Exception {
        Method listSchemas = DbxJdbcPlugin.class.getDeclaredMethod("zenithListSchemas", Connection.class);
        listSchemas.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_zenith_no_users;DB_CLOSE_DELAY=-1", "sa", "")) {
            JsonNode schemas = (JsonNode) listSchemas.invoke(null, conn);
            assertEquals(List.of("SA"), MAPPER.convertValue(schemas, List.class));
        }
    }

    @Test
    void zenithSchemaFallbackRejectsBlankUserAndKeepsOriginalError() throws Exception {
        Method listSchemas = DbxJdbcPlugin.class.getDeclaredMethod("zenithListSchemas", Connection.class);
        listSchemas.setAccessible(true);
        Method effectiveSchema = DbxJdbcPlugin.class.getDeclaredMethod("zenithEffectiveSchema", Connection.class, String.class);
        effectiveSchema.setAccessible(true);
        Connection conn = zenithFailingConnection("");

        InvocationTargetException blank = assertThrows(
            InvocationTargetException.class,
            () -> effectiveSchema.invoke(null, conn, null)
        );
        assertTrue(blank.getCause().getMessage().contains("Unable to determine the current Zenith user"));

        InvocationTargetException listed = assertThrows(InvocationTargetException.class, () -> listSchemas.invoke(null, conn));
        SQLException original = (SQLException) listed.getCause();
        assertTrue(original.getMessage().contains("DB_USERS"));
        assertEquals(1, original.getSuppressed().length);
        assertTrue(original.getSuppressed()[0].getMessage().contains("Unable to determine the current Zenith user"));
    }

    @Test
    void zenithListObjectsReadsDbViewsPerSchema() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod("zenithListObjects", Connection.class, String.class, String.class);
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_zenith_objects;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE DB_TABLES (OWNER VARCHAR(64), TABLE_NAME VARCHAR(64))");
            conn.createStatement().execute("CREATE TABLE DB_VIEWS (OWNER VARCHAR(64), VIEW_NAME VARCHAR(64), TEXT VARCHAR(256))");
            conn.createStatement().execute(
                "CREATE TABLE DB_TAB_COMMENTS (OWNER VARCHAR(64), TABLE_NAME VARCHAR(64), TABLE_TYPE VARCHAR(16), COMMENTS VARCHAR(128))"
            );
            conn.createStatement().execute(
                "CREATE TABLE DB_PROCEDURES (OWNER VARCHAR(64), OBJECT_NAME VARCHAR(64), PROCEDURE_NAME VARCHAR(64), OBJECT_TYPE VARCHAR(16), SOURCE VARCHAR(256))"
            );
            conn.createStatement().execute("CREATE TABLE DB_SEQUENCES (SEQUENCE_OWNER VARCHAR(64), SEQUENCE_NAME VARCHAR(64))");
            conn.createStatement().execute(
                "INSERT INTO DB_TABLES VALUES ('APP_USER', 'ORDERS'), ('OTHER', 'NOT_MINE')"
            );
            conn.createStatement().execute("INSERT INTO DB_VIEWS VALUES ('APP_USER', 'V_ORDERS', 'SELECT 1 FROM DUAL')");
            conn.createStatement().execute("INSERT INTO DB_TAB_COMMENTS VALUES ('APP_USER', 'ORDERS', 'TABLE', '订单')");
            conn.createStatement().execute(
                "INSERT INTO DB_PROCEDURES VALUES " +
                    "('APP_USER', 'P_SYNC', NULL, 'PROCEDURE', 'src'), ('APP_USER', 'P_SYNC', NULL, 'PROCEDURE', 'src'), " +
                    "('APP_USER', 'F_CALC', NULL, 'FUNCTION', 'src'), ('APP_USER', 'T_SPEC', NULL, 'TYPE SPEC', 'src')"
            );
            conn.createStatement().execute("INSERT INTO DB_SEQUENCES VALUES ('APP_USER', 'SEQ_ORDERS')");

            // DB_SYNONYMS is absent here: optional object kinds must not hide tables.
            JsonNode result = (JsonNode) method.invoke(null, conn, "APP_USER", "APP_USER");
            List<String> entries = new ArrayList<>();
            for (JsonNode node : result) {
                entries.add(node.path("object_type").asText() + ":" + node.path("name").asText());
                assertEquals("APP_USER", node.path("schema").asText());
            }
            assertEquals(
                List.of("TABLE:ORDERS", "VIEW:V_ORDERS", "FUNCTION:F_CALC", "PROCEDURE:P_SYNC", "SEQUENCE:SEQ_ORDERS"),
                entries
            );
            assertEquals("订单", result.path(0).path("comment").asText());
        }
    }

    @Test
    void zenithGetColumnsAndIndexesUseDictionaryViews() throws Exception {
        Method getColumns = DbxJdbcPlugin.class.getDeclaredMethod("zenithGetColumns", Connection.class, String.class, String.class);
        getColumns.setAccessible(true);
        Method listIndexes = DbxJdbcPlugin.class.getDeclaredMethod("zenithListIndexes", Connection.class, String.class, String.class);
        listIndexes.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_zenith_columns;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE DB_OBJECTS (OWNER VARCHAR(64), OBJECT_NAME VARCHAR(64), OBJECT_TYPE VARCHAR(16))");
            conn.createStatement().execute(
                "CREATE TABLE DB_TAB_COLUMNS (OWNER VARCHAR(64), TABLE_NAME VARCHAR(64), COLUMN_NAME VARCHAR(64), " +
                    "DATA_TYPE VARCHAR(32), DATA_LENGTH INT, DATA_PRECISION INT, DATA_SCALE INT, CHAR_LENGTH INT, " +
                    "NULLABLE VARCHAR(1), COLUMN_ID INT, DATA_DEFAULT VARCHAR(64), AUTO_INCREMENT VARCHAR(1))"
            );
            conn.createStatement().execute(
                "CREATE TABLE DB_COL_COMMENTS (OWNER VARCHAR(64), TABLE_NAME VARCHAR(64), COLUMN_NAME VARCHAR(64), COMMENTS VARCHAR(128))"
            );
            conn.createStatement().execute(
                "CREATE TABLE DB_INDEXES (OWNER VARCHAR(64), TABLE_NAME VARCHAR(64), INDEX_NAME VARCHAR(64), " +
                    "IS_PRIMARY VARCHAR(1), IS_UNIQUE VARCHAR(1), COLUMNS VARCHAR(256))"
            );
            // DB_IND_COLUMNS has no OWNER column on Zenith.
            conn.createStatement().execute(
                "CREATE TABLE DB_IND_COLUMNS (INDEX_OWNER VARCHAR(64), INDEX_NAME VARCHAR(64), TABLE_OWNER VARCHAR(64), " +
                    "TABLE_NAME VARCHAR(64), COLUMN_NAME VARCHAR(64), COLUMN_POSITION INT)"
            );
            conn.createStatement().execute("INSERT INTO DB_OBJECTS VALUES ('APP_USER', 'ORDERS', 'TABLE')");
            // COLUMN_ID starts at 0 on Zenith.
            conn.createStatement().execute(
                "INSERT INTO DB_TAB_COLUMNS VALUES " +
                    "('APP_USER', 'ORDERS', 'ORDER_ID', 'NUMBER', 22, 10, 0, 0, 'N', 0, NULL, 'N'), " +
                    "('APP_USER', 'ORDERS', 'REGION_ID', 'BINARY_INTEGER', 4, NULL, NULL, 0, 'N', 1, NULL, 'N'), " +
                    "('APP_USER', 'ORDERS', 'ORDER_NAME', 'VARCHAR', 400, NULL, NULL, 0, 'Y', 2, '''none'' ', 'N'), " +
                    "('APP_USER', 'ORDERS', 'SEQ_NO', 'BIGINT', 8, NULL, NULL, 0, 'N', 3, NULL, 'Y')"
            );
            conn.createStatement().execute("INSERT INTO DB_COL_COMMENTS VALUES ('APP_USER', 'ORDERS', 'ORDER_NAME', '订单名称')");
            conn.createStatement().execute(
                "INSERT INTO DB_INDEXES VALUES " +
                    "('APP_USER', 'ORDERS', 'IDX_ORDERS_PK', 'Y', 'Y', 'ORDER_ID, REGION_ID'), " +
                    "('APP_USER', 'ORDERS', 'IDX_ORDERS_SEQ', 'N', 'N', 'SEQ_NO')"
            );
            conn.createStatement().execute(
                "INSERT INTO DB_IND_COLUMNS VALUES " +
                    "('APP_USER', 'IDX_ORDERS_PK', 'APP_USER', 'ORDERS', 'REGION_ID', 2), " +
                    "('APP_USER', 'IDX_ORDERS_PK', 'APP_USER', 'ORDERS', 'ORDER_ID', 1), " +
                    "('APP_USER', 'IDX_ORDERS_SEQ', 'APP_USER', 'ORDERS', 'SEQ_NO', 1)"
            );

            JsonNode columns = (JsonNode) getColumns.invoke(null, conn, "APP_USER", "orders");
            assertEquals(4, columns.size());
            assertEquals("ORDER_ID", columns.path(0).path("name").asText());
            assertEquals("NUMBER", columns.path(0).path("data_type").asText());
            assertEquals(10, columns.path(0).path("numeric_precision").asInt());
            assertTrue(columns.path(0).path("is_primary_key").asBoolean());
            assertTrue(columns.path(1).path("is_primary_key").asBoolean());
            assertTrue(columns.path(1).path("character_maximum_length").isNull());
            assertEquals("ORDER_NAME", columns.path(2).path("name").asText());
            assertTrue(columns.path(2).path("is_nullable").asBoolean());
            assertEquals(400, columns.path(2).path("character_maximum_length").asInt());
            assertEquals("'none'", columns.path(2).path("column_default").asText());
            assertEquals("订单名称", columns.path(2).path("comment").asText());
            assertFalse(columns.path(3).path("is_primary_key").asBoolean());
            assertEquals("auto_increment", columns.path(3).path("extra").asText());

            JsonNode indexes = (JsonNode) listIndexes.invoke(null, conn, "APP_USER", "ORDERS");
            assertEquals(2, indexes.size());
            assertEquals("IDX_ORDERS_PK", indexes.path(0).path("name").asText());
            assertTrue(indexes.path(0).path("is_primary").asBoolean());
            assertTrue(indexes.path(0).path("is_unique").asBoolean());
            assertEquals(List.of("ORDER_ID", "REGION_ID"), MAPPER.convertValue(indexes.path(0).path("columns"), List.class));
            assertEquals("IDX_ORDERS_SEQ", indexes.path(1).path("name").asText());
            assertFalse(indexes.path(1).path("is_unique").asBoolean());
        }
    }

    @Test
    void zenithObjectSourceReadsViewTextAndRoutineSource() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "zenithObjectSource",
            Connection.class,
            String.class,
            String.class,
            String.class
        );
        method.setAccessible(true);

        try (Connection conn = DriverManager.getConnection("jdbc:h2:mem:dbx_zenith_source;DB_CLOSE_DELAY=-1", "sa", "")) {
            conn.createStatement().execute("CREATE TABLE DB_VIEWS (OWNER VARCHAR(64), VIEW_NAME VARCHAR(64), TEXT VARCHAR(256))");
            conn.createStatement().execute(
                "CREATE TABLE DB_PROCEDURES (OWNER VARCHAR(64), OBJECT_NAME VARCHAR(64), OBJECT_TYPE VARCHAR(16), SOURCE VARCHAR(256))"
            );
            conn.createStatement().execute("INSERT INTO DB_VIEWS VALUES ('APP_USER', 'V_ORDERS', 'SELECT SEQ_NO FROM ORDERS')");
            conn.createStatement().execute(
                "INSERT INTO DB_PROCEDURES VALUES ('APP_USER', 'F_CALC', 'FUNCTION', 'CREATE OR REPLACE FUNCTION F_CALC RETURN INT')"
            );
            // A same-named procedure must not be returned for a FUNCTION request, and vice versa.
            conn.createStatement().execute(
                "INSERT INTO DB_PROCEDURES VALUES ('APP_USER', 'F_CALC', 'PROCEDURE', 'CREATE OR REPLACE PROCEDURE F_CALC')"
            );

            JsonNode view = (JsonNode) method.invoke(null, conn, "APP_USER", "V_ORDERS", "VIEW");
            assertEquals("CREATE OR REPLACE VIEW \"APP_USER\".\"V_ORDERS\" AS\nSELECT SEQ_NO FROM ORDERS", view.path("source").asText());
            assertFalse(view.path("editable").asBoolean());

            JsonNode function = (JsonNode) method.invoke(null, conn, "APP_USER", "F_CALC", "FUNCTION");
            assertEquals("CREATE OR REPLACE FUNCTION F_CALC RETURN INT", function.path("source").asText());

            JsonNode procedure = (JsonNode) method.invoke(null, conn, "APP_USER", "F_CALC", "PROCEDURE");
            assertEquals("CREATE OR REPLACE PROCEDURE F_CALC", procedure.path("source").asText());
        }
    }

    @Test
    void zenithIndexColumnListSplitsCommaSpaceSeparatedNames() {
        assertEquals(List.of("ORDER_ID", "REGION_ID", "STATUS"), DbxJdbcPlugin.splitZenithIndexColumns("ORDER_ID, REGION_ID, STATUS"));
        assertEquals(List.of(), DbxJdbcPlugin.splitZenithIndexColumns(null));
    }

    private static void createPeopleTable() throws Exception {
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE SCHEMA IF NOT EXISTS app"
            }
            """.formatted(CONNECTION));
        request("executeQuery", """
            {
              "connection": %s,
              "sql": "CREATE TABLE IF NOT EXISTS app.people (id INT PRIMARY KEY, name VARCHAR(30))"
            }
            """.formatted(CONNECTION));
    }

    private static Statement recordingStatement(List<String> calls) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> {
                calls.add(method.getName());
                Class<?> returnType = method.getReturnType();
                if (returnType == boolean.class) return false;
                if (returnType == int.class) return 0;
                if (returnType == long.class) return 0L;
                if (returnType == float.class) return 0f;
                if (returnType == double.class) return 0d;
                return null;
            }
        );
    }

    private static Connection pagedQueryConnection(List<String> calls, boolean autoCommit) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> {
                    calls.add("getAutoCommit");
                    yield autoCommit;
                }
                case "setAutoCommit" -> {
                    calls.add("setAutoCommit:" + args[0]);
                    yield null;
                }
                case "rollback" -> {
                    calls.add("rollback");
                    yield null;
                }
                case "createStatement" -> {
                    if (args == null || args.length == 0) {
                        calls.add("createStatement");
                    } else {
                        calls.add("createStatement:" + args[0] + ":" + args[1]);
                    }
                    yield recordingStatement(new ArrayList<>());
                }
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet temporalResultSet(Object objectValue, Date dateValue, List<String> calls) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> {
                if ("getObject".equals(method.getName()) || "getTimestamp".equals(method.getName()) || "getDate".equals(method.getName())) {
                    calls.add(method.getName());
                }
                return switch (method.getName()) {
                    case "getObject", "getTimestamp" -> objectValue;
                    case "getDate" -> dateValue;
                    case "getBytes" -> null;
                    default -> null;
                };
            }
        );
    }

    private static ResultSetMetaData columnMeta(int columnType) {
        return columnMeta(columnType, "");
    }

    private static ResultSetMetaData columnMeta(int columnType, String typeName, int precision) {
        return (ResultSetMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSetMetaData.class },
            (proxy, method, args) -> {
                return switch (method.getName()) {
                    case "getColumnCount" -> 1;
                    case "getColumnLabel", "getColumnName" -> "FLAG";
                    case "getColumnType" -> columnType;
                    case "getColumnTypeName" -> typeName;
                    case "getPrecision" -> precision;
                    default -> defaultValue(method.getReturnType());
                };
            }
        );
    }

    private static ResultSetMetaData columnMeta(int columnType, String typeName) {
        return (ResultSetMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSetMetaData.class },
            (proxy, method, args) -> {
                return switch (method.getName()) {
                    case "getColumnCount" -> 1;
                    case "getColumnLabel", "getColumnName" -> "CREATED_AT";
                    case "getColumnType" -> columnType;
                    case "getColumnTypeName" -> typeName;
                    default -> defaultValue(method.getReturnType());
                };
            }
        );
    }

    /** A connection whose every query fails, mimicking a Zenith login without dictionary or DUAL access. */
    private static Connection zenithFailingConnection(String userName) {
        Statement statement = (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> {
                if ("executeQuery".equals(method.getName())) {
                    throw new SQLException("Query failed: " + args[0]);
                }
                return defaultValue(method.getReturnType());
            }
        );
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getUserName" -> userName;
                default -> defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> statement;
                case "getMetaData" -> metadata;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection metadataConnection(ResultSet columns) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getColumns" -> columns;
                default -> defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Method bitStringReadValue() throws Exception {
        Method method = DbxJdbcPlugin.class.getDeclaredMethod(
            "readValue",
            ResultSet.class,
            ResultSetMetaData.class,
            int.class,
            boolean.class,
            ZoneId.class,
            boolean.class
        );
        method.setAccessible(true);
        return method;
    }

    private static ResultSet bytesResultSet(byte[] value) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> switch (method.getName()) {
                // 真实驱动会同时通过 getBytes/getObject 暴露二进制载荷。
                case "getBytes", "getObject" -> value;
                case "wasNull" -> value == null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet objectResultSet(Object value) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getObject" -> value;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet booleanResultSet(Boolean value) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getBoolean" -> Boolean.TRUE.equals(value);
                case "wasNull" -> value == null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static DatabaseMetaData tableTypesMeta(String... types) {
        return (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getTableTypes".equals(method.getName())) {
                    return tableTypesResultSet(types);
                }
                return null;
            }
        );
    }

    private static ResultSet tableTypesResultSet(String[] types) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < types.length;
                        case "getString" -> types[index];
                        case "close" -> null;
                        default -> null;
                    };
                }
            }
        );
    }

    private static Connection showFullColumnsConnection() {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> showFullColumnsStatement();
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection kingbaseColumnsConnection(List<String> sql) {
        ResultSet primaryKeys = rowsResultSet(
            new String[] { "column_name" },
            new Object[][] { { "id" } }
        );
        ResultSet columns = rowsResultSet(
            new String[] {
                "column_name",
                "data_type",
                "is_nullable",
                "column_default",
                "column_comment",
                "numeric_precision",
                "numeric_scale",
                "character_maximum_length"
            },
            new Object[][] {
                { "id", "INTEGER", false, null, null, 32, 0, null },
                { "create_time", "TIMESTAMP WITH TIME ZONE", true, null, null, null, null, null },
                { "create_by", "CHARACTER VARYING(64 byte)", true, null, null, null, null, 64 }
            }
        );
        int[] index = { 0 };
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> {
                    yield statement(sql, index[0]++ == 0 ? primaryKeys : columns);
                }
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection kingbaseTableConnection(List<String> sql, ResultSet rs, boolean compatibilityMode) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> kingbaseCatalogProbeStatement(sql, compatibilityMode);
                case "prepareStatement" -> {
                    sql.add(String.valueOf(args[0]));
                    yield preparedStatement(rs);
                }
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection kingbaseCompositeCatalogConnection(List<String> sql) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> kingbaseCatalogProbeStatement(sql, false);
                case "prepareStatement" -> {
                    String preparedSql = String.valueOf(args[0]);
                    sql.add(preparedSql);
                    boolean positivelySelectsTables = preparedSql.contains("FROM sys_catalog.sys_tables t")
                        && preparedSql.contains("FROM sys_catalog.sys_foreign_table ft");
                    Object[][] rows = positivelySelectsTables
                        ? new Object[][] { { "orders", "TABLE", null } }
                        : new Object[][] { { "orders", "TABLE", null }, { "address_type", "TABLE", null } };
                    yield preparedStatement(rowsResultSet(new String[] { "table_name", "table_type", "remarks" }, rows));
                }
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection kingbasePostgresTableConnection(List<String> sql, ResultSet rs) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> kingbasePostgresCatalogProbeStatement(sql);
                case "prepareStatement" -> {
                    sql.add(String.valueOf(args[0]));
                    yield preparedStatement(rs);
                }
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement kingbaseCatalogProbeStatement(List<String> sql, boolean compatibilityMode) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> {
                    String query = String.valueOf(args[0]);
                    sql.add(query);
                    if (query.contains("sys_catalog.sys_namespace")) {
                        yield rowsResultSet(new String[] { "exists" }, new Object[0][]);
                    }
                    if (query.contains("LOWER(name) = 'database_mode'")) {
                        yield rowsResultSet(
                            new String[] { "setting" },
                            new Object[][] { { compatibilityMode ? "mysql" : "oracle" } }
                        );
                    }
                    if (query.contains("LOWER(name) = 'sql_mode'")) {
                        yield rowsResultSet(new String[] { "exists" }, new Object[0][]);
                    }
                    throw new SQLException("Unexpected Kingbase catalog probe: " + query);
                }
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement kingbasePostgresCatalogProbeStatement(List<String> sql) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> {
                    String query = String.valueOf(args[0]);
                    sql.add(query);
                    if (query.contains("sys_catalog.sys_namespace")) {
                        throw new SQLException("relation does not exist: sys_catalog.sys_namespace");
                    }
                    if (query.contains("pg_catalog.pg_namespace")) {
                        yield rowsResultSet(new String[] { "exists" }, new Object[0][]);
                    }
                    throw new SQLException("Unexpected Kingbase catalog probe: " + query);
                }
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement statement(List<String> sql, ResultSet rs) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> {
                    sql.add(String.valueOf(args[0]));
                    yield rs;
                }
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static PreparedStatement preparedStatement(ResultSet rs) {
        return (PreparedStatement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { PreparedStatement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> rs;
                case "setString", "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection preparedStatementConnection(ResultSet rs) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> preparedStatement(rs);
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static JsonNode findByName(JsonNode items, String name) {
        for (JsonNode item : items) {
            if (name.equalsIgnoreCase(item.path("name").asText())) {
                return item;
            }
        }
        return null;
    }

    private static JsonNode findIndexByColumn(JsonNode indexes, String column) {
        for (JsonNode index : indexes) {
            for (JsonNode value : index.path("columns")) {
                if (column.equalsIgnoreCase(value.asText())) {
                    return index;
                }
            }
        }
        return null;
    }

    private static ResultSet rowsResultSet(String[] columns, Object[][] rows) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) throws SQLException {
                    return switch (method.getName()) {
                        case "next" -> ++index < rows.length;
                        case "getString" -> stringValue(columns, rows[index], args[0]);
                        case "getInt" -> ((Number) columnValue(columns, rows[index], args[0])).intValue();
                        case "getLong" -> ((Number) columnValue(columns, rows[index], args[0])).longValue();
                        case "getBoolean" -> booleanValue(columns, rows[index], args[0]);
                        case "getObject" -> columnValue(columns, rows[index], args[0]);
                        case "getMetaData" -> resultSetMeta(columns);
                        case "getCharacterStream" -> columnValue(columns, rows[index], args[0]) instanceof Clob clob ? clob.getCharacterStream() : null;
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static ResultSet longFirstResultSet(String longColumn, String[] columns, Object[][] rows) {
        ResultSet delegate = rowsResultSet(columns, rows);
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[] {ResultSet.class},
            new java.lang.reflect.InvocationHandler() {
                private boolean firstRead;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                    if (method.getName().equals("next")) firstRead = true;
                    if (method.getName().startsWith("get") && firstRead) {
                        assertEquals(longColumn, args[0], "Read LONG before advancing to other JDBC columns");
                        firstRead = false;
                    }
                    try {
                        return method.invoke(delegate, args);
                    } catch (java.lang.reflect.InvocationTargetException e) {
                        throw e.getCause();
                    }
                }
            });
    }

    private static String stringValue(String[] columns, Object[] row, Object key) {
        Object value = columnValue(columns, row, key);
        return value == null ? null : String.valueOf(value);
    }

    private static String triggerExport() {
        return "CREATE TRIGGER \" Owner \".\" Trigger \" BEFORE INSERT ON \" Parent Owner \".\" Parent \" FOR EACH ROW BEGIN /* "
            + "中文😀".repeat(12_000) + " */ NULL; END;\nALTER TRIGGER \" Owner \".\" Trigger \" DISABLE;";
    }

    private static Driver triggerMetadataDriver(List<String> calls, String product, boolean recreate) {
        return triggerMetadataDriver(calls, product, recreate, false);
    }

    private static Driver triggerMetadataDriver(List<String> calls, String product, boolean recreate, boolean denyErrors) {
        return triggerMetadataDriver(calls, product, recreate, denyErrors, "Missing procedure");
    }

    private static Driver triggerMetadataDriver(List<String> calls, String product, boolean recreate, boolean denyErrors, String errorText) {
        return (Driver) Proxy.newProxyInstance(DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[]{Driver.class}, (driver, method, args) -> switch (method.getName()) {
            case "acceptsURL" -> ((String) args[0]).startsWith("jdbc:dbx-trigger:");
            case "connect" -> ((String) args[0]).startsWith("jdbc:dbx-trigger:") ? triggerMetadataConnection(calls, product, recreate, denyErrors, errorText) : null;
            case "getPropertyInfo" -> new DriverPropertyInfo[0];
            case "getParentLogger" -> java.util.logging.Logger.getGlobal();
            default -> defaultValue(method.getReturnType());
        });
    }

    private static Connection triggerMetadataConnection(List<String> calls, String product, boolean recreate, boolean denyErrors, String errorText) {
        return triggerMetadataConnection(calls, product, recreate, denyErrors, errorText, false);
    }

    private static Connection triggerMetadataConnection(List<String> calls, String product, boolean recreate, boolean denyErrors, String errorText, boolean timer) {
        int[] metadataReads = {0};
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[]{DatabaseMetaData.class}, (p, method, args) -> switch (method.getName()) {
            case "getDatabaseProductName" -> product;
            case "getDatabaseProductVersion" -> product.equals("OceanBase") ? "4.2.5.7" : product.equals("DM DBMS") ? "8.1.5" : "19.0.0";
            case "getDatabaseMajorVersion" -> product.equals("DM DBMS") ? 8 : 19;
            case "getURL" -> product.equals("DM DBMS") ? "jdbc:dm://fixture" : "jdbc:dbx-trigger:test";
            default -> defaultValue(method.getReturnType());
        });
        return (Connection) Proxy.newProxyInstance(DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[]{Connection.class}, (p, method, args) -> switch (method.getName()) {
            case "getMetaData" -> metadata;
            case "isValid", "getAutoCommit" -> true;
            case "isClosed" -> false;
            case "prepareStatement" -> {
                String sql = (String) args[0]; calls.add(sql);
                yield Proxy.newProxyInstance(DbxJdbcPluginTest.class.getClassLoader(), new Class<?>[]{PreparedStatement.class}, (statement, m, values) -> {
                    if (m.getName().equals("setString") || m.getName().equals("setObject")) { calls.add("bind:" + values[0] + "=" + values[1]); return null; }
                    if (m.getName().equals("executeQuery")) {
                        if (sql.contains("SYS_CONTEXT")) return rowsResultSet(new String[]{"CURRENT_SCHEMA"}, new Object[][]{{"APP"}});
                        if (sql.contains("FROM ALL_TRIGGERS")) {
                            metadataReads[0]++;
                            return rowsResultSet(new String[]{"OWNER", "TRIGGER_NAME", "TRIGGERING_EVENT", "TRIGGER_TYPE", "STATUS", "TABLE_OWNER", "TABLE_NAME", "BASE_OBJECT_TYPE", "TRIGGER_BODY", "DBX_TRIGGER_OBJECT_MARKER", "OWNER", "OBJECT_NAME", "OBJECT_ID", "LAST_DDL_TIME", "STATUS"},
                                new Object[][]{{" Owner ", " Trigger ", timer ? "TIMER" : product.equals("DM DBMS") ? null : "INSERT", product.equals("DM DBMS") ? null : "BEFORE EACH ROW", "DISABLED", " Parent Owner ", timer ? null : " Parent ", timer ? "DATABASE" : "TABLE", "BEGIN NULL; END;", " Trigger ", " Owner ", " Trigger ", recreate && metadataReads[0] > 1 ? "99" : "9007199254740993", "2026-10-21 08:00:00", "INVALID"}});
                        }
                        if (sql.contains("FROM ALL_OBJECTS o")) return rowsResultSet(new String[]{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS"}, new Object[][]{{" Trigger ", "TRIGGER", null}});
                        if (sql.contains("ALL_SOURCE")) return rowsResultSet(new String[]{"TEXT"}, new Object[0][]);
                        if (sql.contains("DBMS_METADATA.GET_DDL")) return rowsResultSet(new String[]{"DDL"}, new Object[][]{{new javax.sql.rowset.serial.SerialClob((timer ? "CREATE TRIGGER \" Owner \".\" Trigger \" AFTER TIMER ON DATABASE FOR EACH 1 DAY FOR EACH 1 MINUTE BEGIN NULL; END;" : triggerExport()).toCharArray())}});
                        if (sql.contains("ALL_ERRORS")) {
                            if (denyErrors) throw new SQLException("ORA-01031: insufficient privileges", "42501", 1031);
                            return rowsResultSet(new String[]{"SEQUENCE", "LINE", "POSITION", "TEXT", "ATTRIBUTE"}, new Object[][]{{1, 4, 7, errorText, "ERROR"}});
                        }
                        throw new AssertionError("Unexpected trigger query: " + sql);
                    }
                    return defaultValue(m.getReturnType());
                });
            }
            default -> defaultValue(method.getReturnType());
        });
    }

    private static boolean booleanValue(String[] columns, Object[] row, Object key) {
        Object value = columnValue(columns, row, key);
        if (value instanceof Boolean bool) return bool;
        if (value instanceof Number number) return number.intValue() != 0;
        return Boolean.parseBoolean(String.valueOf(value));
    }

    private static Object columnValue(String[] columns, Object[] row, Object key) {
        if (key instanceof Number number) {
            return row[number.intValue() - 1];
        }
        for (int i = 0; i < columns.length; i++) {
            if (columns[i].equalsIgnoreCase(String.valueOf(key))) {
                return row[i];
            }
        }
        return null;
    }

    private static ResultSet columnNullableResultSet(String isNullable, int nullableCode) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> {
                if ("getString".equals(method.getName()) && "IS_NULLABLE".equals(args[0])) {
                    if (isNullable == null) {
                        throw new SQLException("Column not found: IS_NULLABLE");
                    }
                    return isNullable;
                }
                if ("getInt".equals(method.getName()) && "NULLABLE".equals(args[0])) {
                    return nullableCode;
                }
                return defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement showFullColumnsStatement() {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> showFullColumnsResultSet();
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet showFullColumnsResultSet() {
        String[] labels = { "Field", "Type", "Extra", "Comment" };
        String[][] rows = { { "name", "varchar(32)", "auto_increment", "姓名" } };
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < rows.length;
                        case "getMetaData" -> resultSetMeta(labels);
                        case "getString" -> rows[index][((Integer) args[0]) - 1];
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static ResultSetMetaData resultSetMeta(String[] labels) {
        return (ResultSetMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSetMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getColumnCount" -> labels.length;
                case "getColumnLabel", "getColumnName" -> labels[((Integer) args[0]) - 1];
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static final class PrestoMetadataDriver implements Driver {
        private final List<String> calls;

        private PrestoMetadataDriver(List<String> calls) {
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) throws SQLException {
            if (!acceptsURL(url)) {
                return null;
            }
            return prestoMetadataConnection(calls);
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:presto:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection prestoMetadataConnection(List<String> calls) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> {
                    String sql = String.valueOf(args[0]);
                    calls.add("prepare:" + sql);
                    yield prestoMetadataStatement(calls, sql);
                }
                case "getMetaData" -> throw new SQLException("DatabaseMetaData should not be used for Presto metadata");
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static PreparedStatement prestoMetadataStatement(List<String> calls, String sql) {
        return (PreparedStatement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { PreparedStatement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "setString" -> {
                    calls.add("setString:" + args[0] + ":" + args[1]);
                    yield null;
                }
                case "executeQuery" -> {
                    calls.add("executeQuery");
                    if (sql.contains("information_schema.schemata")) {
                        yield rowsResultSet(new String[] { "schema_name" }, new Object[][] {
                            { "Sales" }, { "sales" }, { "sales" }, { " " }, { null }
                        });
                    }
                    yield sql.contains("information_schema.columns") ? prestoColumnMetadataResultSet() : prestoMetadataResultSet();
                }
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet prestoColumnMetadataResultSet() {
        String[] labels = { "column_name", "data_type", "is_nullable", "column_default", "comment" };
        Object[][] rows = { { "amount", "decimal(12,2)", "NO", null, "daily amount" } };
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < rows.length;
                        case "getMetaData" -> resultSetMeta(labels);
                        case "getString" -> {
                            Object value = rows[index][((Integer) args[0]) - 1];
                            yield value == null ? null : value.toString();
                        }
                        case "getObject" -> rows[index][((Integer) args[0]) - 1];
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static ResultSet prestoMetadataResultSet() {
        String[] labels = { "table_name", "table_type" };
        String[][] rows = { { "daily_revenue", "BASE TABLE" }, { "revenue_view", "VIEW" } };
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < rows.length;
                        case "getMetaData" -> resultSetMeta(labels);
                        case "getString" -> rows[index][((Integer) args[0]) - 1];
                        case "getObject" -> rows[index][((Integer) args[0]) - 1];
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static Driver testDriver(String urlPrefix, Connection connection) {
        return (Driver) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Driver.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "connect" -> ((String) args[0]).startsWith(urlPrefix) ? connection : null;
                case "acceptsURL" -> ((String) args[0]).startsWith(urlPrefix);
                case "getPropertyInfo" -> new DriverPropertyInfo[0];
                case "getMajorVersion" -> 1;
                case "getMinorVersion" -> 0;
                case "jdbcCompliant" -> false;
                case "getParentLogger" -> java.util.logging.Logger.getGlobal();
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection indexMetadataConnection(Throwable failure) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getPrimaryKeys".equals(method.getName()) || "getIndexInfo".equals(method.getName())) {
                    throw failure;
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection schemaMetadataConnection(Throwable failure) {
        ResultSet emptySchemas = (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "next" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getSchemas".equals(method.getName()) && args != null && args.length == 2) {
                    throw failure;
                }
                if ("getSchemas".equals(method.getName())) {
                    return emptySchemas;
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection transactionMetadataConnection(Throwable metadataFailure, boolean supportsTransactions) {
        boolean[] autoCommit = { true };
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("supportsTransactions".equals(method.getName())) {
                    if (metadataFailure != null) {
                        throw metadataFailure;
                    }
                    return supportsTransactions;
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> autoCommit[0];
                case "setAutoCommit" -> {
                    autoCommit[0] = (boolean) args[0];
                    yield null;
                }
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "rollback", "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Connection interleavedPostgresConnection(List<String> calls) {
        boolean[] autoCommit = { true };
        boolean[] activePagedCursor = { false };
        boolean[] cursorInvalidated = { false };
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> {
                    calls.add("getAutoCommit");
                    yield autoCommit[0];
                }
                case "setAutoCommit" -> {
                    boolean next = (boolean) args[0];
                    calls.add("setAutoCommit:" + next);
                    if (next && !autoCommit[0] && activePagedCursor[0]) {
                        cursorInvalidated[0] = true;
                    }
                    autoCommit[0] = next;
                    yield null;
                }
                case "createStatement" -> interleavedStatement(activePagedCursor, cursorInvalidated);
                case "isClosed" -> false;
                case "rollback", "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement interleavedStatement(boolean[] activePagedCursor, boolean[] cursorInvalidated) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            new java.lang.reflect.InvocationHandler() {
                private ResultSet resultSet;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "execute" -> {
                            String sql = (String) args[0];
                            boolean paged = sql.contains("paged_values");
                            if (paged) {
                                activePagedCursor[0] = true;
                            }
                            resultSet = integerResultSet(
                                paged ? new int[] { 1, 2, 3 } : new int[] { 99 },
                                paged,
                                activePagedCursor,
                                cursorInvalidated
                            );
                            yield true;
                        }
                        case "getResultSet" -> resultSet;
                        case "getUpdateCount" -> -1;
                        case "setMaxRows", "setFetchSize", "setQueryTimeout", "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static ResultSet integerResultSet(
        int[] values,
        boolean paged,
        boolean[] activePagedCursor,
        boolean[] cursorInvalidated
    ) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) throws SQLException {
                    return switch (method.getName()) {
                        case "next" -> {
                            if (paged && cursorInvalidated[0]) {
                                throw new SQLException("PostgreSQL cursor was invalidated by auto-commit");
                            }
                            yield ++index < values.length;
                        }
                        case "getMetaData" -> columnMeta(Types.INTEGER);
                        case "getObject" -> values[index];
                        case "close" -> {
                            if (paged) {
                                activePagedCursor[0] = false;
                            }
                            yield null;
                        }
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    /**
     * PostgreSQL connection mock for the paged-transaction tests: records
     * transaction control calls and answers one statement that either returns a
     * fixed three-row result set or no result set at all, with a scripted
     * update count and an optional commit failure.
     */
    private static Connection scriptedPostgresConnection(List<String> calls, boolean returnsResultSet, int updateCount, boolean commitFails) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> {
                    calls.add("getAutoCommit");
                    yield true;
                }
                case "setAutoCommit" -> {
                    calls.add("setAutoCommit:" + (boolean) args[0]);
                    yield null;
                }
                case "commit" -> {
                    calls.add("commit");
                    if (commitFails) {
                        throw new SQLException("deferred constraint violated");
                    }
                    yield null;
                }
                case "createStatement" -> scriptedPostgresStatement(calls, returnsResultSet, updateCount);
                case "isClosed" -> false;
                case "rollback" -> {
                    calls.add("rollback");
                    yield null;
                }
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement scriptedPostgresStatement(List<String> calls, boolean returnsResultSet, int updateCount) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            new java.lang.reflect.InvocationHandler() {
                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "execute" -> {
                            calls.add("execute:" + args[0]);
                            yield returnsResultSet;
                        }
                        case "getResultSet" -> returnsResultSet ? integerResultSet(new int[] {1, 2, 3}) : null;
                        case "getUpdateCount" -> updateCount;
                        case "setMaxRows", "setFetchSize", "setQueryTimeout", "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static Connection pagingFailurePostgresConnection(List<String> calls, boolean readFails, boolean closeFails) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> {
                    calls.add("getAutoCommit");
                    yield true;
                }
                case "setAutoCommit" -> {
                    calls.add("setAutoCommit:" + (boolean) args[0]);
                    yield null;
                }
                case "commit" -> {
                    calls.add("commit");
                    yield null;
                }
                case "createStatement" -> (Statement) Proxy.newProxyInstance(
                    DbxJdbcPluginTest.class.getClassLoader(),
                    new Class<?>[] { Statement.class },
                    new java.lang.reflect.InvocationHandler() {
                        @Override
                        public Object invoke(Object proxy, Method method, Object[] args) {
                            return switch (method.getName()) {
                                case "execute" -> {
                                    calls.add("execute:" + args[0]);
                                    yield true;
                                }
                                case "getResultSet" -> (ResultSet) Proxy.newProxyInstance(
                                    DbxJdbcPluginTest.class.getClassLoader(),
                                    new Class<?>[] { ResultSet.class },
                                    new java.lang.reflect.InvocationHandler() {
                                        private int nextCalls = 0;

                                        @Override
                                        public Object invoke(Object proxy, Method method, Object[] args) throws SQLException {
                                            return switch (method.getName()) {
                                                case "next" -> {
                                                    nextCalls++;
                                                    if (nextCalls == 1) yield true;
                                                    if (readFails) throw new SQLException("connection closed mid-stream");
                                                    yield false;
                                                }
                                                case "getMetaData" -> columnMeta(Types.INTEGER);
                                                case "getObject" -> 1;
                                                case "close" -> {
                                                    calls.add("resultSet.close");
                                                    if (closeFails) throw new AbstractMethodError("cursor close unavailable");
                                                    yield null;
                                                }
                                                default -> defaultValue(method.getReturnType());
                                            };
                                        }
                                    }
                                );
                                case "getUpdateCount" -> -1;
                                case "close" -> { calls.add("statement.close"); yield null; }
                                case "setMaxRows", "setFetchSize", "setQueryTimeout" -> null;
                                default -> defaultValue(method.getReturnType());
                            };
                        }
                    }
                );
                case "isClosed" -> false;
                case "rollback" -> {
                    calls.add("rollback");
                    yield null;
                }
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet integerResultSet(int[] values) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < values.length;
                        case "getMetaData" -> columnMeta(Types.INTEGER);
                        case "getObject" -> values[index];
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static final class RecordingConnectDriver implements Driver {
        private final String urlPrefix;
        private final List<String> urls = new ArrayList<>();
        private final List<Properties> properties = new ArrayList<>();

        private RecordingConnectDriver(String urlPrefix) {
            this.urlPrefix = urlPrefix;
        }

        @Override
        public Connection connect(String url, Properties info) throws SQLException {
            if (!acceptsURL(url)) {
                return null;
            }
            urls.add(url);
            Properties copy = new Properties();
            copy.putAll(info);
            properties.add(copy);
            return recordingConnection();
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith(urlPrefix);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static final class HiveMetadataDriver implements Driver {
        private final List<String> calls;

        private HiveMetadataDriver(List<String> calls) {
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? hiveMetadataConnection(calls) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:hive2:dbx-schema-fallback");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection hiveMetadataConnection(List<String> calls) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getCatalogs" -> {
                    calls.add("getCatalogs");
                    yield rowsResultSet(new String[] { "TABLE_CAT" }, new Object[0][]);
                }
                case "getSchemas" -> {
                    calls.add("getSchemas");
                    yield rowsResultSet(
                        new String[] { "TABLE_SCHEM" },
                        new Object[][] { { "default" }, { "warehouse" }, { "default" } }
                    );
                }
                default -> defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                // Hive fallback probes "SHOW DATABASES" via a plain statement before
                // falling back to getSchemas; report no rows so the schema fallback
                // path stays covered.
                case "createStatement" -> emptyQueryResultStatement();
                case "isClosed" -> false;
                case "isValid" -> true;
                case "getCatalog" -> null;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement emptyQueryResultStatement() {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> rowsResultSet(new String[] { "database_name" }, new Object[0][]);
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private enum RoutineMetadataBehavior {
        NULL,
        ROWS,
        SQL_EXCEPTION
    }

    private record RoutineMetadataResponse(JsonNode response, List<String> calls) {}

    private static RoutineMetadataResponse requestRoutineObjects(
        String id,
        RoutineMetadataBehavior procedures,
        RoutineMetadataBehavior functions,
        boolean failTables,
        String... objectTypes
    ) throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:dbx-" + id + ":";
        Driver driver = new RoutineMetadataDriver(url, procedures, functions, failTables, calls);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%sdemo" }
            """.formatted(url);
        String objectTypeParams = objectTypes.length == 0
            ? ""
            : ", \"object_types\": [\"" + String.join("\", \"", objectTypes) + "\"]";
        try {
            JsonNode response = request("listObjects", """
                { "connection": %s, "schema": "PUBLIC"%s }
                """.formatted(connection, objectTypeParams));
            return new RoutineMetadataResponse(response, calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    private static final class RoutineMetadataDriver implements Driver {
        private final String urlPrefix;
        private final RoutineMetadataBehavior procedures;
        private final RoutineMetadataBehavior functions;
        private final boolean failTables;
        private final List<String> calls;

        private RoutineMetadataDriver(
            String urlPrefix,
            RoutineMetadataBehavior procedures,
            RoutineMetadataBehavior functions,
            boolean failTables,
            List<String> calls
        ) {
            this.urlPrefix = urlPrefix;
            this.procedures = procedures;
            this.functions = functions;
            this.failTables = failTables;
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? routineMetadataConnection(procedures, functions, failTables, calls) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith(urlPrefix);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection routineMetadataConnection(
        RoutineMetadataBehavior procedures,
        RoutineMetadataBehavior functions,
        boolean failTables,
        List<String> calls
    ) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getTableTypes" -> {
                    calls.add("getTableTypes");
                    yield rowsResultSet(new String[] { "TABLE_TYPE" }, new Object[][] { { "TABLE" } });
                }
                case "getTables" -> {
                    calls.add("getTables");
                    if (failTables) {
                        throw new SQLException("required table metadata failed");
                    }
                    yield rowsResultSet(
                        new String[] { "TABLE_NAME", "TABLE_TYPE", "REMARKS" },
                        new Object[][] { { "meters", "TABLE", "TDengine table" } }
                    );
                }
                case "getProcedures" -> {
                    calls.add("getProcedures");
                    yield routineMetadataResult(procedures, true);
                }
                case "getFunctions" -> {
                    calls.add("getFunctions");
                    yield routineMetadataResult(functions, false);
                }
                default -> defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "isValid" -> true;
                case "getCatalog", "getSchema", "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet routineMetadataResult(RoutineMetadataBehavior behavior, boolean procedures)
        throws SQLException {
        if (behavior == RoutineMetadataBehavior.NULL) {
            return null;
        }
        if (behavior == RoutineMetadataBehavior.SQL_EXCEPTION) {
            throw new SQLException("optional routine metadata failed");
        }
        return procedures
            ? rowsResultSet(
                new String[] { "PROCEDURE_NAME", "REMARKS" },
                new Object[][] { { "shared_routine", "procedure" } }
            )
            : rowsResultSet(
                new String[] { "FUNCTION_NAME", "REMARKS" },
                new Object[][] { { "shared_routine", "duplicate" }, { "unique_function", "function" } }
            );
    }

    private static final class GaussDbMetadataDriver implements Driver {
        private final List<String> calls;

        private GaussDbMetadataDriver(List<String> calls) {
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? gaussDbMetadataConnection(calls) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:gaussdb:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection gaussDbMetadataConnection(List<String> calls) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getColumns".equals(method.getName())) {
                    calls.add("columns:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    return rowsResultSet(
                        new String[] {
                            "TABLE_CAT",
                            "TABLE_SCHEM",
                            "TABLE_NAME",
                            "COLUMN_NAME",
                            "TYPE_NAME",
                            "IS_NULLABLE",
                            "NULLABLE",
                            "COLUMN_DEF",
                            "REMARKS",
                            "COLUMN_SIZE",
                            "DECIMAL_DIGITS"
                        },
                        new Object[][] {
                            { null, "APP", "ORDERS", "id", "BIGINT", "NO", DatabaseMetaData.columnNoNulls, null, null, 19, 0 }
                        }
                    );
                }
                if ("getPrimaryKeys".equals(method.getName())) {
                    calls.add("primaryKeys:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    boolean actualIdentity = args[0] == null && "APP".equals(args[1]) && "ORDERS".equals(args[2]);
                    return rowsResultSet(
                        new String[] { "COLUMN_NAME" },
                        actualIdentity ? new Object[][] { { "ID" } } : new Object[0][]
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "isValid" -> true;
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static final class SybaseViewSourceDriver implements Driver {
        private final String url;
        private final List<String> calls;
        private final String[] fragments;

        private SybaseViewSourceDriver(String url, List<String> calls, String... fragments) {
            this.url = url;
            this.calls = calls;
            this.fragments = fragments;
        }

        @Override
        public Connection connect(String candidateUrl, Properties info) {
            return acceptsURL(candidateUrl) ? sybaseViewSourceConnection(calls, fragments) : null;
        }

        @Override
        public boolean acceptsURL(String candidateUrl) {
            return url.equals(candidateUrl);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String candidateUrl, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection sybaseViewSourceConnection(List<String> calls, String[] fragments) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> {
                    calls.add("sql:" + args[0]);
                    ResultSet rows = rowsResultSet(
                        new String[] { "text" },
                        java.util.Arrays.stream(fragments)
                            .map(fragment -> new Object[] { fragment })
                            .toArray(Object[][]::new)
                    );
                    yield (PreparedStatement) Proxy.newProxyInstance(
                        DbxJdbcPluginTest.class.getClassLoader(),
                        new Class<?>[] { PreparedStatement.class },
                        (statementProxy, statementMethod, statementArgs) -> switch (statementMethod.getName()) {
                            case "setString" -> {
                                calls.add("bind:" + statementArgs[0] + ":" + statementArgs[1]);
                                yield null;
                            }
                            case "executeQuery" -> rows;
                            case "close" -> null;
                            default -> defaultValue(statementMethod.getReturnType());
                        }
                    );
                }
                case "setCatalog" -> {
                    calls.add("catalog:" + args[0]);
                    yield null;
                }
                case "setSchema" -> {
                    calls.add("schema:" + args[0]);
                    yield null;
                }
                case "getAutoCommit", "isValid" -> true;
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static final class SybaseMetadataDriver implements Driver {
        private final List<String> calls;

        private SybaseMetadataDriver(List<String> calls) {
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? sybaseMetadataConnection(calls) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:sybase:Tds:sybase-ddl-test:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection sybaseMetadataConnection(List<String> calls) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getColumns".equals(method.getName())) {
                    calls.add("columns:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    boolean nullSchema = args[1] == null;
                    return nullSchema
                        ? rowsResultSet(
                            new String[] {
                                "TABLE_CAT",
                                "TABLE_SCHEM",
                                "TABLE_NAME",
                                "COLUMN_NAME",
                                "TYPE_NAME",
                                "IS_NULLABLE",
                                "NULLABLE",
                                "COLUMN_DEF",
                                "REMARKS",
                                "COLUMN_SIZE",
                                "DECIMAL_DIGITS"
                            },
                            new Object[][] {
                                { "appdb", "dbo", "orders", "id", "int", "NO", DatabaseMetaData.columnNoNulls, null, null, 10, 0 }
                            }
                        )
                        : rowsResultSet(new String[] { "COLUMN_NAME" }, new Object[0][]);
                }
                if ("getPrimaryKeys".equals(method.getName())) {
                    calls.add("primaryKeys:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    return args[1] == null
                        ? rowsResultSet(
                            new String[] { "PK_NAME", "COLUMN_NAME", "KEY_SEQ" },
                            new Object[][] { { "pk_orders", "id", (short) 1 } }
                        )
                        : rowsResultSet(new String[] { "PK_NAME", "COLUMN_NAME", "KEY_SEQ" }, new Object[0][]);
                }
                if ("getIndexInfo".equals(method.getName())) {
                    calls.add("indexInfo:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    return rowsResultSet(
                        new String[] { "INDEX_NAME", "COLUMN_NAME", "NON_UNIQUE", "TYPE" },
                        new Object[0][]
                    );
                }
                if ("getImportedKeys".equals(method.getName())) {
                    calls.add("importedKeys:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1]) + ":" + metadataArgument(args[2]));
                    return rowsResultSet(
                        new String[] { "FK_NAME", "FKCOLUMN_NAME", "PKTABLE_NAME", "PKCOLUMN_NAME" },
                        new Object[0][]
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "isValid" -> true;
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static String metadataArgument(Object value) {
        return value == null ? "<null>" : String.valueOf(value);
    }

    private static final class RoutineColumnsDriver implements Driver {
        private final String urlPrefix;
        private final List<String> calls;
        private final boolean unsupported;

        private RoutineColumnsDriver(String urlPrefix, List<String> calls, boolean unsupported) {
            this.urlPrefix = urlPrefix;
            this.calls = calls;
            this.unsupported = unsupported;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? routineColumnsConnection(calls, unsupported) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith(urlPrefix);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection routineColumnsConnection(List<String> calls, boolean unsupported) {
        DatabaseMetaData metadata = (DatabaseMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { DatabaseMetaData.class },
            (proxy, method, args) -> {
                if ("getSearchStringEscape".equals(method.getName())) {
                    return "\\";
                }
                if ("getProcedureColumns".equals(method.getName())) {
                    calls.add("getProcedureColumns:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1])
                        + ":" + metadataArgument(args[2]) + ":" + metadataArgument(args[3]));
                    if (unsupported) {
                        throw new SQLFeatureNotSupportedException("routine columns unavailable");
                    }
                    return rowsResultSet(
                        new String[] {
                            "COLUMN_NAME", "COLUMN_TYPE", "DATA_TYPE", "TYPE_NAME", "LENGTH",
                            "NULLABLE", "SCALE", "PRECISION", "ORDINAL_POSITION"
                        },
                        new Object[][] {
                            { "p_out", DatabaseMetaData.procedureColumnOut, Types.VARCHAR, "VARCHAR", 80,
                                DatabaseMetaData.procedureNullable, null, null, 3 },
                            { null, DatabaseMetaData.procedureColumnReturn, Types.INTEGER, "INTEGER", 4,
                                DatabaseMetaData.procedureNullableUnknown, 0, 10, 0 },
                            { "p_id", DatabaseMetaData.procedureColumnIn, Types.BIGINT, "BIGINT", 8,
                                DatabaseMetaData.procedureNoNulls, 0, 19, 1 },
                            { null, DatabaseMetaData.procedureColumnInOut, Types.DECIMAL, "DECIMAL", 16,
                                DatabaseMetaData.procedureNullable, 3, 12, 2 },
                            { "p_mystery", null, null, null, null, null, null, null, null }
                        }
                    );
                }
                if ("getFunctionColumns".equals(method.getName())) {
                    calls.add("getFunctionColumns:" + metadataArgument(args[0]) + ":" + metadataArgument(args[1])
                        + ":" + metadataArgument(args[2]) + ":" + metadataArgument(args[3]));
                    if (unsupported) {
                        throw new SQLFeatureNotSupportedException("routine columns unavailable");
                    }
                    return rowsResultSet(
                        new String[] {
                            "COLUMN_NAME", "COLUMN_TYPE", "DATA_TYPE", "TYPE_NAME", "LENGTH",
                            "NULLABLE", "SCALE", "PRECISION", "ORDINAL_POSITION"
                        },
                        new Object[][] {
                            { "answer", DatabaseMetaData.functionColumnOut, Types.INTEGER, "INTEGER", 4,
                                DatabaseMetaData.functionNullable, 0, 10, 2 },
                            { null, DatabaseMetaData.functionReturn, Types.NUMERIC, "NUMERIC", 16,
                                DatabaseMetaData.functionNullableUnknown, 2, 15, 0 },
                            { "value", DatabaseMetaData.functionColumnIn, Types.INTEGER, "INTEGER", 4,
                                DatabaseMetaData.functionNoNulls, 0, 10, 1 }
                        }
                    );
                }
                return defaultValue(method.getReturnType());
            }
        );
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "isClosed" -> false;
                case "isValid" -> true;
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static void closeAndDeregister(String connection, Driver driver) throws Exception {
        try {
            request("close", """
                { "connection": %s }
                """.formatted(connection));
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }

    private static Connection recordingConnection() {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "isClosed" -> false;
                case "isValid" -> true;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static final class OracleExplainDriver implements Driver {
        private final List<String> calls;
        private final boolean parameterMetadataSupported;

        private OracleExplainDriver(List<String> calls) {
            this(calls, true);
        }

        private OracleExplainDriver(List<String> calls, boolean parameterMetadataSupported) {
            this.calls = calls;
            this.parameterMetadataSupported = parameterMetadataSupported;
        }

        @Override
        public Connection connect(String url, Properties info) {
            if (!acceptsURL(url)) return null;
            calls.add("connect");
            return oracleExplainConnection(calls, parameterMetadataSupported);
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:oracle:dbx-explain:");
        }

        @Override public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) { return new DriverPropertyInfo[0]; }
        @Override public int getMajorVersion() { return 1; }
        @Override public int getMinorVersion() { return 0; }
        @Override public boolean jdbcCompliant() { return false; }
        @Override public java.util.logging.Logger getParentLogger() { return java.util.logging.Logger.getGlobal(); }
    }

    private static Connection oracleExplainConnection(List<String> calls, boolean parameterMetadataSupported) {
        boolean[] autoCommit = { true };
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> oracleExplainStatement(
                    String.valueOf(args[0]),
                    calls,
                    parameterMetadataSupported
                );
                case "getAutoCommit" -> autoCommit[0];
                case "setAutoCommit" -> {
                    autoCommit[0] = (Boolean) args[0];
                    calls.add("setAutoCommit:" + args[0]);
                    yield null;
                }
                case "commit" -> {
                    calls.add("commit");
                    yield null;
                }
                case "rollback" -> {
                    calls.add("rollback");
                    yield null;
                }
                case "isClosed" -> false;
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static PreparedStatement oracleExplainStatement(
        String sql,
        List<String> calls,
        boolean parameterMetadataSupported
    ) {
        calls.add("prepare:" + sql);
        if (sql.contains("FROM ALL_SYNONYMS")) {
            // The plugin resolves the plan table EXPLAIN PLAN will use before reading it back.
            return (PreparedStatement) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { PreparedStatement.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "executeQuery" -> rowsResultSet(
                        new String[] { "SESSION_PLAN_TABLE", "PUBLIC_PLAN_TABLE" },
                        new Object[][] { { "SYSTEM.PLAN_TABLE", "SYS.PLAN_TABLE$" } }
                    );
                    case "setQueryTimeout", "close" -> null;
                    default -> defaultValue(method.getReturnType());
                }
            );
        }
        int parameterCount = oracleExplainMockParameterCount(sql);
        return (PreparedStatement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { PreparedStatement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "setString" -> {
                    calls.add("bind:" + args[0] + ":" + args[1]);
                    yield null;
                }
                case "setNull" -> {
                    calls.add("setNull:" + args[0] + ":" + args[1]);
                    yield null;
                }
                case "getParameterMetaData" -> {
                    if (!parameterMetadataSupported) {
                        throw new SQLFeatureNotSupportedException("parameter metadata unavailable");
                    }
                    yield oracleExplainMockParameterMetaData(parameterCount);
                }
                case "setQueryTimeout", "close" -> null;
                case "execute" -> true;
                case "executeUpdate" -> 1;
                case "executeQuery" -> rowsResultSet(
                    new String[] { "PLAN_TABLE_OUTPUT" },
                    new Object[][] { { "Plan hash value: 123" }, { "TABLE ACCESS FULL DUAL" } }
                );
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    // Mirrors, loosely, how Oracle's JDBC driver counts distinct ":name"/":1"/"?"
    // bind markers in real SQL text — just enough for the mock to exercise
    // DbxJdbcPlugin's null-binding loop end to end.
    private static int oracleExplainMockParameterCount(String sql) {
        Matcher matcher = Pattern.compile("\\?|:[A-Za-z_][A-Za-z0-9_]*|:[0-9]+").matcher(sql);
        int count = 0;
        while (matcher.find()) count++;
        return count;
    }

    private static ParameterMetaData oracleExplainMockParameterMetaData(int parameterCount) {
        return (ParameterMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ParameterMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getParameterCount" -> parameterCount;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static final class OracleDateDriver implements Driver {
        private final Timestamp[] values;
        private final List<String> calls;

        private OracleDateDriver(Timestamp[] values, List<String> calls) {
            this.values = values;
            this.calls = calls;
        }

        @Override
        public Connection connect(String url, Properties info) {
            return acceptsURL(url) ? oracleDateConnection(values, calls) : null;
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:oracle:dbx-date:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection oracleDateConnection(Timestamp[] values, List<String> calls) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "createStatement" -> oracleDateStatement(values, calls);
                case "isClosed" -> false;
                case "close", "setCatalog", "setSchema" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Statement oracleDateStatement(Timestamp[] values, List<String> calls) {
        ResultSet resultSet = oracleDateResultSet(values, calls);
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "execute" -> true;
                case "getResultSet" -> resultSet;
                case "getUpdateCount" -> -1;
                case "setMaxRows", "setFetchSize", "setQueryTimeout", "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet oracleDateResultSet(Timestamp[] values, List<String> calls) {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < values.length;
                        case "getMetaData" -> columnMeta(Types.DATE);
                        case "getObject" -> values[index];
                        case "getDate" -> {
                            calls.add("getDate");
                            yield Date.valueOf(values[index].toLocalDateTime().toLocalDate());
                        }
                        case "getTimestamp" -> {
                            calls.add("getTimestamp");
                            yield values[index];
                        }
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static final class BrokenResultSetDriver implements Driver {
        private final String urlPrefix;
        private final boolean executeReturnsResultSet;
        private final int updateCount;
        private final List<String> calls;
        private final Throwable clientInfoFailure;

        private BrokenResultSetDriver(String urlPrefix, boolean executeReturnsResultSet, int updateCount) {
            this(urlPrefix, executeReturnsResultSet, updateCount, new ArrayList<>(), null);
        }

        private BrokenResultSetDriver(String urlPrefix, boolean executeReturnsResultSet, int updateCount, List<String> calls) {
            this(urlPrefix, executeReturnsResultSet, updateCount, calls, null);
        }

        private BrokenResultSetDriver(
            String urlPrefix,
            boolean executeReturnsResultSet,
            int updateCount,
            List<String> calls,
            Throwable clientInfoFailure
        ) {
            this.urlPrefix = urlPrefix;
            this.executeReturnsResultSet = executeReturnsResultSet;
            this.updateCount = updateCount;
            this.calls = calls;
            this.clientInfoFailure = clientInfoFailure;
        }

        @Override
        public Connection connect(String url, Properties info) throws SQLException {
            if (!acceptsURL(url)) {
                return null;
            }
            return brokenResultSetConnection(executeReturnsResultSet, updateCount, calls, clientInfoFailure);
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith(urlPrefix);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Connection brokenResultSetConnection(
        boolean executeReturnsResultSet,
        int updateCount,
        List<String> calls,
        Throwable clientInfoFailure
    ) {
        return (Connection) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Connection.class },
            (proxy, method, args) -> {
                if ("setClientInfo".equals(method.getName())) {
                    calls.add("setClientInfo:" + args[0] + ":" + args[1]);
                    if (clientInfoFailure != null) {
                        throw clientInfoFailure;
                    }
                    return null;
                }
                return switch (method.getName()) {
                    case "createStatement" -> {
                        calls.add("createStatement");
                        yield brokenResultSetStatement(executeReturnsResultSet, updateCount, calls);
                    }
                    case "setCatalog" -> {
                        calls.add("setCatalog:" + args[0]);
                        yield null;
                    }
                    case "isClosed" -> false;
                    case "close" -> null;
                    default -> defaultValue(method.getReturnType());
                };
            }
        );
    }

    private static Statement brokenResultSetStatement(boolean executeReturnsResultSet, int updateCount, List<String> calls) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> {
                if ("execute".equals(method.getName()) || "executeQuery".equals(method.getName())) {
                    calls.add(method.getName());
                }
                return switch (method.getName()) {
                    case "execute" -> executeReturnsResultSet;
                    case "getResultSet" -> null;
                    case "getUpdateCount" -> updateCount;
                    case "executeQuery" -> singleRowResultSet();
                    case "setMaxRows", "setFetchSize", "setQueryTimeout", "close" -> null;
                    default -> defaultValue(method.getReturnType());
                };
            }
        );
    }

    private static ResultSet singleRowResultSet() {
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index == 0;
                        case "getMetaData" -> singleColumnMeta();
                        case "getObject", "getString" -> "row-value";
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static ResultSetMetaData singleColumnMeta() {
        return (ResultSetMetaData) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSetMetaData.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "getColumnCount" -> 1;
                case "getColumnLabel", "getColumnName" -> "VALUE";
                case "getColumnType" -> Types.VARCHAR;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static Object defaultValue(Class<?> returnType) {
        if (returnType == boolean.class) return false;
        if (returnType == byte.class) return (byte) 0;
        if (returnType == short.class) return (short) 0;
        if (returnType == int.class) return 0;
        if (returnType == long.class) return 0L;
        if (returnType == float.class) return 0f;
        if (returnType == double.class) return 0d;
        if (returnType == char.class) return '\0';
        return null;
    }

    private static final class Hive2ViewDdlDriver implements Driver {
        private final List<String> executedSql;

        private Hive2ViewDdlDriver(List<String> executedSql) {
            this.executedSql = executedSql;
        }

        @Override
        public Connection connect(String url, Properties info) {
            if (!acceptsURL(url)) {
                return null;
            }
            return (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "createStatement" -> hive2ViewDdlStatement(executedSql);
                    case "isClosed" -> false;
                    case "close" -> null;
                    default -> defaultValue(method.getReturnType());
                }
            );
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:hive2://hive2-view-ddl-test:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Statement hive2ViewDdlStatement(List<String> executedSql) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> switch (method.getName()) {
                case "executeQuery" -> {
                    executedSql.add(String.valueOf(args[0]));
                    yield hive2ViewDdlResultSet();
                }
                case "close" -> null;
                default -> defaultValue(method.getReturnType());
            }
        );
    }

    private static ResultSet hive2ViewDdlResultSet() {
        final String[] lines = {
            "CREATE VIEW `ods`.`active_users` AS SELECT 1"
        };
        return (ResultSet) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { ResultSet.class },
            new java.lang.reflect.InvocationHandler() {
                private int index = -1;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) {
                    return switch (method.getName()) {
                        case "next" -> ++index < lines.length;
                        case "getString" -> lines[index];
                        case "close" -> null;
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    private static final class AdhocFailingHiveDriver implements Driver {
        private final List<String> executedSql;

        private AdhocFailingHiveDriver(List<String> executedSql) {
            this.executedSql = executedSql;
        }

        @Override
        public Connection connect(String url, Properties info) {
            if (!acceptsURL(url)) {
                return null;
            }
            return (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "createStatement" -> adhocFailingStatement(executedSql);
                    case "isClosed" -> false;
                    case "close" -> null;
                    default -> defaultValue(method.getReturnType());
                }
            );
        }

        @Override
        public boolean acceptsURL(String url) {
            return url != null && url.startsWith("jdbc:hive2://adhoc-retry-test:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static Statement adhocFailingStatement(List<String> executedSql) {
        return (Statement) Proxy.newProxyInstance(
            DbxJdbcPluginTest.class.getClassLoader(),
            new Class<?>[] { Statement.class },
            (proxy, method, args) -> {
                if ("execute".equals(method.getName()) || "executeQuery".equals(method.getName())) {
                    executedSql.add((String) args[0]);
                    throw new SQLException(
                        "FAILED: Execution Error, return code 10750 from org.apache.hadoop.hive.ql.exec.mr.MapRedTask");
                }
                return switch (method.getName()) {
                    case "setMaxRows", "setFetchSize", "setQueryTimeout", "close" -> null;
                    default -> defaultValue(method.getReturnType());
                };
            }
        );
    }

    private static final class Hive2ConnectThrowsUnsupportedDriver implements Driver {
        @Override
        public Connection connect(String connectUrl, Properties info) {
            if (acceptsURL(connectUrl)) {
                throw new UnsupportedOperationException("Method not supported");
            }
            return null;
        }

        @Override
        public boolean acceptsURL(String connectUrl) {
            return connectUrl != null && connectUrl.startsWith("jdbc:hive2:");
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String connectUrl, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    // Instantiated reflectively by DbxJdbcPlugin through jdbc_driver_class, so it
    // must stay accessible outside this class.
    public static final class Hive2ConnectGoodDriver implements Driver {
        private static final String URL = "jdbc:hive2://hive2-connect-test:10000/default";

        @Override
        public Connection connect(String connectUrl, Properties info) throws SQLException {
            if (!acceptsURL(connectUrl)) {
                return null;
            }
            return new HiveCatalogsUnsupportedDriver(URL).connect(connectUrl, info);
        }

        @Override
        public boolean acceptsURL(String connectUrl) {
            return URL.equals(connectUrl);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String connectUrl, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    private static final class HiveCatalogsUnsupportedDriver implements Driver {
        private final String url;

        private HiveCatalogsUnsupportedDriver(String url) {
            this.url = url;
        }

        @Override
        public Connection connect(String connectUrl, Properties info) throws SQLException {
            if (!acceptsURL(connectUrl)) {
                return null;
            }
            return (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "isClosed" -> false;
                    case "isValid" -> true;
                    case "close" -> null;
                    case "getMetaData" -> hiveMetaData();
                    case "getCatalog" -> {
                        throw new UnsupportedOperationException("Method not supported");
                    }
                    case "createStatement" -> hiveShowDatabasesStatement();
                    default -> defaultValue(method.getReturnType());
                }
            );
        }

        @Override
        public boolean acceptsURL(String connectUrl) {
            return url.equals(connectUrl);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String connectUrl, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }

        private static DatabaseMetaData hiveMetaData() {
            return (DatabaseMetaData) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { DatabaseMetaData.class },
                (proxy, method, args) -> {
                    if ("getCatalogs".equals(method.getName())) {
                        throw new UnsupportedOperationException("Method not supported");
                    }
                    return defaultValue(method.getReturnType());
                }
            );
        }

        private static Statement hiveShowDatabasesStatement() {
            return (Statement) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Statement.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "executeQuery" -> {
                        if (args != null && args.length > 0 && "SHOW DATABASES".equals(args[0])) {
                            yield singleColumnResultSet("default");
                        }
                        throw new SQLException("unexpected sql: " + (args == null || args.length == 0 ? null : args[0]));
                    }
                    case "close" -> null;
                    case "isClosed" -> false;
                    default -> defaultValue(method.getReturnType());
                }
            );
        }

        private static ResultSet singleColumnResultSet(String value) {
            return (ResultSet) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { ResultSet.class },
                new java.lang.reflect.InvocationHandler() {
                    private int index = -1;

                    @Override
                    public Object invoke(Object proxy, Method method, Object[] args) {
                        return switch (method.getName()) {
                            case "next" -> ++index == 0;
                            case "getString" -> value;
                            case "getObject" -> value;
                            case "close" -> null;
                            default -> defaultValue(method.getReturnType());
                        };
                    }
                }
            );
        }
    }

    private static final class SqlServerSchemaMockDriver implements Driver {
        private final String url;
        private final List<String> catalogSchemas;
        private final List<String> emptyCatalogSchemas;

        private SqlServerSchemaMockDriver(String url, List<String> catalogSchemas, List<String> emptyCatalogSchemas) {
            this.url = url;
            this.catalogSchemas = catalogSchemas;
            this.emptyCatalogSchemas = emptyCatalogSchemas;
        }

        @Override
        public Connection connect(String connectUrl, Properties info) throws SQLException {
            if (!acceptsURL(connectUrl)) {
                return null;
            }
            return (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "isClosed" -> false;
                    case "isValid" -> true;
                    case "close" -> null;
                    case "getMetaData" -> sqlServerMetaData();
                    case "getCatalog" -> "appdb";
                    case "getSchema" -> "dbo";
                    default -> defaultValue(method.getReturnType());
                }
            );
        }

        private DatabaseMetaData sqlServerMetaData() {
            return (DatabaseMetaData) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { DatabaseMetaData.class },
                (proxy, method, args) -> {
                    if ("getSchemas".equals(method.getName())) {
                        if (args != null && args.length == 2) {
                            String catalog = (String) args[0];
                            if ("appdb".equals(catalog)) {
                                return stringColumnResultSet("TABLE_SCHEM", catalogSchemas);
                            }
                            if ("".equals(catalog)) {
                                return stringColumnResultSet("TABLE_SCHEM", emptyCatalogSchemas);
                            }
                            if (catalog == null) {
                                List<String> all = new ArrayList<>(catalogSchemas);
                                all.addAll(emptyCatalogSchemas);
                                return stringColumnResultSet("TABLE_SCHEM", all);
                            }
                        }
                    }
                    return defaultValue(method.getReturnType());
                }
            );
        }

        private static ResultSet stringColumnResultSet(String columnLabel, List<String> values) {
            return (ResultSet) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { ResultSet.class },
                new java.lang.reflect.InvocationHandler() {
                    private int index = -1;

                    @Override
                    public Object invoke(Object proxy, Method method, Object[] args) {
                        return switch (method.getName()) {
                            case "next" -> ++index < values.size();
                            case "getString" -> {
                                if (args != null && args.length > 0 && columnLabel.equals(args[0])) {
                                    yield values.get(index);
                                }
                                if (args != null && args.length > 0 && Integer.valueOf(1).equals(args[0])) {
                                    yield values.get(index);
                                }
                                yield null;
                            }
                            case "close" -> null;
                            default -> defaultValue(method.getReturnType());
                        };
                    }
                }
            );
        }

        @Override
        public boolean acceptsURL(String connectUrl) {
            return url.equals(connectUrl);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String connectUrl, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }

    public static final class ErrorOnLoad {
        private static final Object FAILURE = fail();

        private static Object fail() {
            throw new AssertionError("linkage boom");
        }
    }

    private static JsonNode request(String method, String params) throws Exception {
        Method handleLine = DbxJdbcPlugin.class.getDeclaredMethod("handleLine", String.class);
        handleLine.setAccessible(true);
        String line = """
            { "id": 1, "method": "%s", "params": %s }
            """.formatted(method, params);
        return MAPPER.valueToTree(handleLine.invoke(null, line));
    }

    @Test
    void enrichDriverHintAppendsChineseOrlai18nGuidanceForOracleCharsetErrors() {
        JsonNode connection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:oracle:thin:@//db:1521/ORCL");
        String enriched = DbxJdbcPlugin.enrichDriverHint(
            connection,
            "不支持的字符集 (在类路径中添加 orai18n.jar): ZHS16GBK"
        );
        assertTrue(enriched.startsWith("不支持的字符集 (在类路径中添加 orai18n.jar): ZHS16GBK"));
        assertTrue(enriched.contains("orai18n.jar"));
        assertTrue(enriched.contains("内置 Oracle 连接"));
    }

    @Test
    void enrichDriverHintAppendsEnglishOrlai18nGuidanceForOracleCharsetErrors() {
        JsonNode connection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:oracle:thin:@//db:1521/ORCL");
        String enriched = DbxJdbcPlugin.enrichDriverHint(connection, "Unsupported charset: ZHS16GBK");
        assertTrue(enriched.startsWith("Unsupported charset: ZHS16GBK"));
        assertTrue(enriched.contains("Settings -> JDBC Drivers"));
    }

    @Test
    void enrichDriverHintKeepsMessagesForOtherUrlsAndErrors() {
        JsonNode oracleConnection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:oracle:thin:@//db:1521/ORCL");
        JsonNode mysqlConnection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:mysql://db:3306/test");
        assertEquals("ORA-12505", DbxJdbcPlugin.enrichDriverHint(oracleConnection, "ORA-12505"));
        assertEquals(
            "Unsupported charset: ZHS16GBK",
            DbxJdbcPlugin.enrichDriverHint(mysqlConnection, "Unsupported charset: ZHS16GBK")
        );
    }

    @Test
    void enrichDriverHintDoesNotStackRepeatedHints() {
        JsonNode connection = MAPPER.createObjectNode()
            .put("connection_string", "jdbc:oracle:thin:@//db:1521/ORCL");
        String once = DbxJdbcPlugin.enrichDriverHint(connection, "Unsupported charset: ZHS16GBK");
        assertEquals(once, DbxJdbcPlugin.enrichDriverHint(connection, once));
    }

    @Test
    void getObjectSourceBuildsSybaseTableDdlWhenMetadataRequiresNullSchema() throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new SybaseMetadataDriver(calls);
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "jdbc:sybase:Tds:sybase-ddl-test:5000",
              "connect_timeout_secs": 30
            }
            """;
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "appdb",
                  "schema": "dbo",
                  "name": "orders",
                  "object_type": "TABLE"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            String source = response.path("result").path("source").asText();
            assertTrue(source.startsWith("CREATE TABLE \"dbo\".\"orders\""), source);
            assertTrue(source.contains("\"id\" int NOT NULL"), source);
            assertTrue(source.contains("PRIMARY KEY (\"id\")"), source);
            assertTrue(calls.contains("columns:appdb:dbo:orders"), calls.toString());
            assertTrue(calls.contains("columns:appdb:<null>:orders"), calls.toString());
            assertTrue(calls.contains("primaryKeys:appdb:<null>:orders"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceReturnsOrderedSybaseViewSourceWithBoundIdentity() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:sybase:Tds:sybase-view-source-test:5000";
        Driver driver = new SybaseViewSourceDriver(
            url,
            calls,
            "CREATE VIEW active_users",
            " AS SELECT id",
            " FROM users WHERE active = 1"
        );
        DriverManager.registerDriver(driver);
        String connection = """
            {
              "connection_string": "%s",
              "connect_timeout_secs": 30
            }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "appdb",
                  "schema": "reporting'owner",
                  "name": "active_'users",
                  "object_type": "VIEW"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                "CREATE VIEW active_users AS SELECT id FROM users WHERE active = 1",
                response.path("result").path("source").asText()
            );
            assertEquals("reporting'owner", response.path("result").path("schema").asText());
            assertEquals("VIEW", response.path("result").path("object_type").asText());
            assertEquals(List.of(
                "catalog:appdb",
                "schema:reporting'owner",
                "sql:SELECT sc.text FROM sysobjects so, syscomments sc "
                    + "WHERE user_name(so.uid) = ? AND so.name = ? AND sc.id = so.id ORDER BY sc.colid",
                "bind:1:reporting'owner",
                "bind:2:active_'users"
            ), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceSupportsJtdsSybaseViewSource() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:jtds:sybase://sybase-view-source-test:5000/appdb";
        Driver driver = new SybaseViewSourceDriver(url, calls, "CREATE VIEW audit_log AS SELECT 1");
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%s", "connect_timeout_secs": 30 }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "appdb",
                  "schema": "dbo",
                  "name": "audit_log",
                  "object_type": "VIEW"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(
                "CREATE VIEW audit_log AS SELECT 1",
                response.path("result").path("source").asText()
            );
            assertTrue(calls.contains("bind:1:dbo"), calls.toString());
            assertTrue(calls.contains("bind:2:audit_log"), calls.toString());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceReportsMissingOrEmptySybaseViewSource() throws Exception {
        assertSybaseViewSourceNotFound("jdbc:sybase:Tds:sybase-view-missing-test:5000");
        assertSybaseViewSourceNotFound("jdbc:sybase:Tds:sybase-view-empty-test:5000", null, "");
    }

    private static void assertSybaseViewSourceNotFound(String url, String... fragments) throws Exception {
        List<String> calls = new ArrayList<>();
        Driver driver = new SybaseViewSourceDriver(url, calls, fragments);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%s", "connect_timeout_secs": 30 }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "appdb",
                  "schema": "dbo",
                  "name": "missing_view",
                  "object_type": "VIEW"
                }
                """.formatted(connection));

            assertTrue(response.has("error"), response.toString());
            assertEquals(
                "Object source not found",
                response.path("error").path("message").asText()
            );
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceBuildsExecutableTableDdlForPlainJdbcDrivers() throws Exception {
        String sourceDb = "jdbc:h2:mem:dbx_ddl_src;DB_CLOSE_DELAY=-1";
        try (Statement st = DriverManager.getConnection(sourceDb, "sa", "").createStatement()) {
            st.execute("CREATE TABLE \"dbx_ddl_parent\"(id BIGINT NOT NULL, CONSTRAINT pk_ddl_parent PRIMARY KEY(id))");
            st.execute("CREATE TABLE \"dbx_ddl_child\"("
                + "id BIGINT NOT NULL, name VARCHAR(50) NOT NULL DEFAULT 'x', parent_id BIGINT, "
                + "CONSTRAINT pk_ddl_child PRIMARY KEY(id), "
                + "CONSTRAINT fk_ddl_child FOREIGN KEY(parent_id) REFERENCES \"dbx_ddl_parent\"(id))");
            st.execute("CREATE UNIQUE INDEX \"uq_ddl_child_name\" ON \"dbx_ddl_child\"(name)");
        }

        JsonNode response = request("getObjectSource", """
            {
              "connection": { "connection_string": "%s", "username": "sa", "connect_timeout_secs": 30 },
              "name": "dbx_ddl_child",
              "object_type": "TABLE"
            }
            """.formatted(sourceDb));

        assertFalse(response.has("error"), response.toString());
        JsonNode result = response.path("result");
        assertEquals("TABLE", result.path("object_type").asText());
        String source = result.path("source").asText();
        assertTrue(source.startsWith("CREATE TABLE "), source);
        assertTrue(source.contains("PRIMARY KEY"), source);
        assertTrue(source.contains("NOT NULL"), source);
        assertTrue(source.contains("DEFAULT"), source);
        assertTrue(source.contains("FOREIGN KEY"), source);
        assertTrue(source.contains("REFERENCES"), source);
        assertTrue(source.contains("CREATE UNIQUE INDEX"), source);

        // The generated DDL must be executable: rebuild the child table in a
        // fresh database that only has the parent, then verify the rebuilt
        // structure matches the original (columns, PK, FK, unique index).
        String targetUrl = "jdbc:h2:mem:dbx_ddl_tgt;DB_CLOSE_DELAY=-1";
        try (Statement st = DriverManager.getConnection(targetUrl, "sa", "").createStatement()) {
            st.execute("CREATE TABLE \"dbx_ddl_parent\"(id BIGINT NOT NULL, CONSTRAINT pk_ddl_parent PRIMARY KEY(id))");
            for (String statement : source.split(";")) {
                if (!statement.isBlank()) {
                    st.execute(statement);
                }
            }
        }
        try (Statement st = DriverManager.getConnection(targetUrl, "sa", "").createStatement();
             ResultSet rs = st.executeQuery("""
                SELECT
                  (SELECT COUNT(*) FROM information_schema.columns
                     WHERE table_name = 'dbx_ddl_child') AS column_count,
                  (SELECT COUNT(*) FROM information_schema.table_constraints
                     WHERE table_name = 'dbx_ddl_child' AND constraint_type = 'PRIMARY KEY') AS pk_count,
                  (SELECT COUNT(*) FROM information_schema.table_constraints
                     WHERE table_name = 'dbx_ddl_child' AND constraint_type = 'FOREIGN KEY') AS fk_count,
                  (SELECT COUNT(*) FROM information_schema.indexes
                     WHERE table_name = 'dbx_ddl_child' AND index_name = 'uq_ddl_child_name') AS uq_index_count
                """)) {
            assertTrue(rs.next());
            assertEquals(3, rs.getInt("column_count"));
            assertEquals(1, rs.getInt("pk_count"));
            assertEquals(1, rs.getInt("fk_count"));
            assertEquals(1, rs.getInt("uq_index_count"));
        }

        request("close", """
            { "connection": { "connection_string": "%s", "username": "sa" } }
            """.formatted(sourceDb));
        request("close", """
            { "connection": { "connection_string": "%s", "username": "sa" } }
            """.formatted(targetUrl));
    }

    @Test
    void getObjectSourceKeepsCommentsScopedToLiteralSchemaAndTableNames() throws Exception {
        String url = "jdbc:h2:mem:dbx_ddl_comments_scope;DB_CLOSE_DELAY=-1";
        try (Connection conn = DriverManager.getConnection(url, "sa", ""); Statement st = conn.createStatement()) {
            st.execute("CREATE SCHEMA APP_1");
            st.execute("CREATE SCHEMA APPA1");
            st.execute("CREATE TABLE APPA1.ORDERS_1 (OTHER_SCHEMA INT)");
            st.execute("CREATE TABLE APP_1.ORDERSA1 (OTHER_TABLE INT)");
            st.execute("CREATE TABLE APP_1.ORDERS_1 (ID INT)");
            st.execute("COMMENT ON TABLE APPA1.ORDERS_1 IS 'other schema'");
            st.execute("COMMENT ON TABLE APP_1.ORDERSA1 IS 'other table'");
            st.execute("COMMENT ON TABLE APP_1.ORDERS_1 IS 'target'");
            st.execute("COMMENT ON COLUMN APP_1.ORDERS_1.ID IS 'correct id'");
        }
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": { "connection_string": "%s", "username": "sa" },
                  "schema": "APP_1", "name": "ORDERS_1", "object_type": "TABLE"
                }
                """.formatted(url));
            assertFalse(response.has("error"), response.toString());
            String source = response.path("result").path("source").asText();
            assertTrue(source.contains("COMMENT ON TABLE \"APP_1\".\"ORDERS_1\" IS 'target';"), source);
            assertTrue(source.contains("COMMENT ON COLUMN \"APP_1\".\"ORDERS_1\".\"ID\" IS 'correct id';"), source);
            assertFalse(source.contains("OTHER_SCHEMA") || source.contains("OTHER_TABLE"), source);
        } finally {
            request("close", """
                { "connection": { "connection_string": "%s", "username": "sa" } }
                """.formatted(url));
        }
    }

    @Test
    void genericTableCommentDoesNotRetryAnExactMatchWithNullRemarks() {
        List<String> calls = new ArrayList<>();
        DatabaseMetaData meta = (DatabaseMetaData) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { DatabaseMetaData.class }, (proxy, method, args) -> {
                if ("getSearchStringEscape".equals(method.getName())) {
                    return "\\";
                }
                if ("getTables".equals(method.getName())) {
                    calls.add(args[0] + ":" + args[1] + ":" + args[2]);
                    return rowsResultSet(
                        new String[] {"TABLE_CAT", "TABLE_SCHEM", "TABLE_NAME", "REMARKS"},
                        new Object[][] {
                            {"other", "app_1", "t%", "wrong database"},
                            {"db", "appA1", "t%", "wrong schema"},
                            {"db", "app_1", "t%", null}
                        }
                    );
                }
                return defaultValue(method.getReturnType());
            });
        assertNull(DbxJdbcPlugin.findGenericTableComment(meta, "db", "app_1", "t%", true));
        assertEquals(List.of("db:app\\_1:t\\%"), calls);
    }

    @Test
    void genericTableCommentRejectsAmbiguousBroadLookups() {
        DatabaseMetaData meta = (DatabaseMetaData) Proxy.newProxyInstance(
            getClass().getClassLoader(), new Class<?>[] { DatabaseMetaData.class }, (proxy, method, args) -> {
                if ("getTables".equals(method.getName())) {
                    return rowsResultSet(
                        new String[] {"TABLE_CAT", "TABLE_SCHEM", "TABLE_NAME", "REMARKS"},
                        new Object[][] {{"a", "s", "t", "first"}, {"b", "s", "t", "second"}}
                    );
                }
                return defaultValue(method.getReturnType());
            });
        assertNull(DbxJdbcPlugin.findGenericTableComment(meta, null, "s", "t", false));
        assertNull(DbxJdbcPlugin.findGenericTableComment(meta, "missing", "s", "t", true));
        assertEquals("second", DbxJdbcPlugin.findGenericTableComment(meta, "b", "s", "t", false));
    }

    @Test
    void getObjectSourceEmitsExecutableTableAndColumnCommentsForPlainJdbcDrivers() throws Exception {
        String sourceDb = "jdbc:h2:mem:dbx_ddl_comments_src;DB_CLOSE_DELAY=-1";
        try (Statement st = DriverManager.getConnection(sourceDb, "sa", "").createStatement()) {
            st.execute("CREATE TABLE \"dbx_comment_items\"("
                + "id BIGINT NOT NULL, title VARCHAR(50) NOT NULL, note VARCHAR(100), "
                + "CONSTRAINT pk_comment_items PRIMARY KEY(id))");
            st.execute("COMMENT ON TABLE \"dbx_comment_items\" IS 'owner''s 商品表'");
            st.execute("COMMENT ON COLUMN \"dbx_comment_items\".id IS '主键''ID'");
            st.execute("COMMENT ON COLUMN \"dbx_comment_items\".title IS '商品标题'");
        }

        JsonNode response = request("getObjectSource", """
            {
              "connection": { "connection_string": "%s", "username": "sa", "connect_timeout_secs": 30 },
              "name": "dbx_comment_items",
              "object_type": "TABLE"
            }
            """.formatted(sourceDb));

        assertFalse(response.has("error"), response.toString());
        String source = response.path("result").path("source").asText();
        assertTrue(source.contains("COMMENT ON TABLE \"dbx_comment_items\" IS 'owner''s 商品表';"), source);
        assertTrue(source.contains("COMMENT ON COLUMN \"dbx_comment_items\".\"ID\" IS '主键''ID';"), source);
        assertTrue(source.contains("COMMENT ON COLUMN \"dbx_comment_items\".\"TITLE\" IS '商品标题';"), source);
        assertFalse(source.contains("COMMENT ON COLUMN \"dbx_comment_items\".\"NOTE\""), source);

        String targetUrl = "jdbc:h2:mem:dbx_ddl_comments_tgt;DB_CLOSE_DELAY=-1";
        try (Statement st = DriverManager.getConnection(targetUrl, "sa", "").createStatement()) {
            for (String statement : source.split(";")) {
                if (!statement.isBlank()) {
                    st.execute(statement);
                }
            }
        }
        try (Statement st = DriverManager.getConnection(targetUrl, "sa", "").createStatement();
             ResultSet rs = st.executeQuery("""
                SELECT
                  (SELECT REMARKS FROM information_schema.tables WHERE table_name = 'dbx_comment_items') AS table_comment,
                  (SELECT REMARKS FROM information_schema.columns WHERE table_name = 'dbx_comment_items' AND column_name = 'ID') AS id_comment,
                  (SELECT REMARKS FROM information_schema.columns WHERE table_name = 'dbx_comment_items' AND column_name = 'TITLE') AS title_comment,
                  (SELECT REMARKS FROM information_schema.columns WHERE table_name = 'dbx_comment_items' AND column_name = 'NOTE') AS note_comment
                """)) {
            assertTrue(rs.next());
            assertEquals("owner's 商品表", rs.getString("table_comment"));
            assertEquals("主键'ID", rs.getString("id_comment"));
            assertEquals("商品标题", rs.getString("title_comment"));
            assertNull(rs.getString("note_comment"));
        }

        request("close", """
            { "connection": { "connection_string": "%s", "username": "sa" } }
            """.formatted(sourceDb));
        request("close", """
            { "connection": { "connection_string": "%s", "username": "sa" } }
            """.formatted(targetUrl));
    }

    @Test
    void getObjectSourceReturnsSortedProcedureMetadataWithoutInventingSource() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:dbx-routine-columns-procedure:";
        Driver driver = new RoutineColumnsDriver(url, calls, false);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%sdemo" }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "catalog1",
                  "schema": "APP",
                  "name": "process_order",
                  "object_type": "PROCEDURE"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            JsonNode result = response.path("result");
            assertEquals("", result.path("source").asText());
            assertFalse(result.path("editable").asBoolean(true));
            assertEquals(List.of("getProcedureColumns:catalog1:APP:process\\_order:%"), calls);
            JsonNode parameters = result.path("routine_parameters");
            assertEquals(5, parameters.size());
            assertEquals("RETURN", parameters.path(0).path("name").asText());
            assertEquals("RETURN", parameters.path(0).path("mode").asText());
            assertEquals(0, parameters.path(0).path("ordinal").asInt());
            assertFalse(parameters.path(0).has("nullable"));
            assertEquals("p_id", parameters.path(1).path("name").asText());
            assertEquals("IN", parameters.path(1).path("mode").asText());
            assertEquals(Types.BIGINT, parameters.path(1).path("jdbc_type").asInt());
            assertEquals(19, parameters.path(1).path("precision").asInt());
            assertFalse(parameters.path(1).path("nullable").asBoolean(true));
            assertTrue(parameters.path(2).path("name").isNull());
            assertEquals("INOUT", parameters.path(2).path("mode").asText());
            assertEquals(3, parameters.path(2).path("scale").asInt());
            assertTrue(parameters.path(2).path("nullable").asBoolean());
            assertEquals("OUT", parameters.path(3).path("mode").asText());
            assertEquals(80, parameters.path(3).path("length").asInt());
            assertEquals("UNKNOWN", parameters.path(4).path("mode").asText());
            assertFalse(parameters.path(4).has("ordinal"));
            assertFalse(parameters.path(4).has("jdbc_type"));
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceUsesFunctionColumnConstants() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:dbx-routine-columns-function:";
        Driver driver = new RoutineColumnsDriver(url, calls, false);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%sdemo" }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "catalog1",
                  "schema": "APP",
                  "name": "calculate_total",
                  "object_type": "FUNCTION"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals(List.of("getFunctionColumns:catalog1:APP:calculate\\_total:%"), calls);
            JsonNode parameters = response.path("result").path("routine_parameters");
            assertEquals("RETURN", parameters.path(0).path("mode").asText());
            assertEquals("IN", parameters.path(1).path("mode").asText());
            assertEquals("OUT", parameters.path(2).path("mode").asText());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceKeepsRoutineDetailsAvailableWhenColumnMetadataIsUnsupported() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:dbx-routine-columns-unsupported:";
        Driver driver = new RoutineColumnsDriver(url, calls, true);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%sdemo" }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "catalog1",
                  "schema": "APP",
                  "name": "legacy_proc",
                  "object_type": "PROCEDURE"
                }
                """.formatted(connection));

            assertFalse(response.has("error"), response.toString());
            assertEquals("", response.path("result").path("source").asText());
            assertFalse(response.path("result").path("editable").asBoolean(true));
            assertFalse(response.path("result").has("routine_parameters"));
            assertEquals(List.of("getProcedureColumns:catalog1:APP:legacy\\_proc:%"), calls);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceKeepsSybaseRoutineBehaviorUnchanged() throws Exception {
        List<String> calls = new ArrayList<>();
        String url = "jdbc:sybase:Tds:sybase-routine-unsupported-test:5000";
        Driver driver = new SybaseViewSourceDriver(url, calls);
        DriverManager.registerDriver(driver);
        String connection = """
            { "connection_string": "%s" }
            """.formatted(url);
        try {
            JsonNode response = request("getObjectSource", """
                {
                  "connection": %s,
                  "database": "appdb",
                  "schema": "dbo",
                  "name": "legacy_proc",
                  "object_type": "PROCEDURE"
                }
                """.formatted(connection));

            assertEquals(
                "Object source is not supported by this JDBC driver",
                response.path("error").path("message").asText()
            );
            assertTrue(calls.isEmpty());
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void getObjectSourceKeepsUnsupportedObjectTypesOnPlainJdbcDrivers() throws Exception {
        JsonNode response = request("getObjectSource", """
            {
              "connection": %s,
              "name": "some_view",
              "object_type": "VIEW"
            }
            """.formatted(CONNECTION));

        assertTrue(response.has("error"), response.toString());
        assertEquals(
            "Object source is not supported by this JDBC driver",
            response.path("error").path("message").asText()
        );
    }

    @Test
    void oracleStatementTrimKeepsThePlSqlUnitTerminator() {
        List<String> units = List.of(
            "DECLARE\n  l NUMBER;\nBEGIN\n  l := 1;\nEND;",
            "CREATE OR REPLACE EDITIONABLE FUNCTION \"APP\".\"F\" (p VARCHAR2) RETURN VARCHAR2 IS\n"
                + "  l VARCHAR2(200);\nBEGIN\n  RETURN l;\nEND;",
            "CREATE OR REPLACE PROCEDURE p AS\nBEGIN\n  NULL;\nEND;",
            "CREATE OR REPLACE PACKAGE BODY pkg AS\n  FUNCTION f RETURN NUMBER IS\n  BEGIN\n    RETURN 1;\n  END;\nEND pkg;",
            "-- leading comment\nBEGIN\n  NULL;\nEND;"
        );
        for (String unit : units) {
            assertEquals(unit, DbxJdbcPlugin.trimStatementSql(unit, true));
            assertEquals(unit, DbxJdbcPlugin.trimStatementSql(unit + "\n/", true));
        }
    }

    @Test
    void oracleStatementTrimStillDropsThePlainSqlSemicolon() {
        assertEquals("SELECT 1 FROM DUAL", DbxJdbcPlugin.trimStatementSql("SELECT 1 FROM DUAL;", true));
        assertEquals("BEGIN\n  NULL;\nEND IF", DbxJdbcPlugin.trimStatementSql("BEGIN\n  NULL;\nEND IF;", true));
        assertEquals("BEGIN\n  NULL;\nEND", DbxJdbcPlugin.trimStatementSql("BEGIN\n  NULL;\nEND;", false));
    }

    @Test
    void validateConnectionReportsWhyAConnectionIsUnusableAndReleasesIt() throws Exception {
        boolean[] valid = { true };
        boolean[] closedByServer = { false };
        int[] closeCalls = { 0 };
        ValidationDriver driver = new ValidationDriver(Set.of("jdbc:dbx-validate:test"), () -> {
            boolean[] closed = { false };
            return (proxy, method, args) -> switch (method.getName()) {
                case "isClosed" -> closed[0] || closedByServer[0];
                case "isValid" -> valid[0];
                case "getAutoCommit" -> true;
                case "close" -> {
                    closed[0] = true;
                    closeCalls[0]++;
                    yield null;
                }
                default -> defaultValue(method.getReturnType());
            };
        });
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-validate:test\"}";
        try {
            connectForValidation(connection);
            for (String method : List.of("validateConnection", "validate_connection")) {
                JsonNode alive = request(method, "{\"connection\":" + connection + ",\"timeoutSecs\":3}");
                assertFalse(alive.has("error"), alive.toString());
                assertTrue(alive.path("result").path("valid").asBoolean());
            }

            valid[0] = false;
            JsonNode rejected = validationVerdict(connection);
            assertFalse(rejected.path("valid").asBoolean(true));
            assertEquals("JDBC connection is not valid", rejected.path("reason").asText());
            assertEquals(1, closeCalls[0]);
            assertEquals("JDBC connection is not open", validationVerdict(connection).path("reason").asText());

            valid[0] = true;
            connectForValidation(connection);
            assertEquals(2, driver.opens);
            closedByServer[0] = true;
            assertEquals("JDBC connection is closed", validationVerdict(connection).path("reason").asText());
        } finally {
            closedByServer[0] = false;
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void validateConnectionProbesWithDialectSqlWhenTheDriverCannotAnswerIsValid() throws Exception {
        Throwable[] isValidFailure = { new UnsupportedOperationException("isValid unsupported") };
        SQLException[] probeFailure = { null };
        List<String> executedSql = new ArrayList<>();
        int[] closeCalls = { 0 };
        java.util.Map<String, String> probeSqlByUrl = new java.util.LinkedHashMap<>();
        probeSqlByUrl.put("jdbc:dm://validate-fallback", "SELECT 1 FROM DUAL");
        probeSqlByUrl.put("jdbc:db2://validate-fallback", "SELECT 1 FROM SYSIBM.SYSDUMMY1");
        probeSqlByUrl.put("jdbc:sqlserver://validate-fallback", "SELECT 1");
        ValidationDriver driver = new ValidationDriver(probeSqlByUrl.keySet(), () -> {
            boolean[] closed = { false };
            Statement statement = (Statement) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Statement.class },
                (proxy, method, args) -> switch (method.getName()) {
                    case "execute" -> {
                        executedSql.add(String.valueOf(args[0]));
                        if (probeFailure[0] != null) {
                            throw probeFailure[0];
                        }
                        yield true;
                    }
                    default -> defaultValue(method.getReturnType());
                }
            );
            return (proxy, method, args) -> switch (method.getName()) {
                case "isClosed" -> closed[0];
                case "isValid" -> throw isValidFailure[0];
                case "createStatement" -> statement;
                case "getAutoCommit" -> true;
                case "close" -> {
                    closed[0] = true;
                    closeCalls[0]++;
                    yield null;
                }
                default -> defaultValue(method.getReturnType());
            };
        });
        DriverManager.registerDriver(driver);
        String connection = "";
        try {
            for (java.util.Map.Entry<String, String> dialect : probeSqlByUrl.entrySet()) {
                connection = "{\"connection_string\":\"" + dialect.getKey() + "\"}";
                connectForValidation(connection);
                assertTrue(validationVerdict(connection).path("valid").asBoolean());
                assertEquals(List.of(dialect.getValue()), executedSql);
                executedSql.clear();
            }

            for (Throwable unsupported : List.of(
                new SQLFeatureNotSupportedException("Method not supported"),
                new AbstractMethodError("isValid")
            )) {
                isValidFailure[0] = unsupported;
                assertTrue(validationVerdict(connection).path("valid").asBoolean());
                assertEquals(List.of("SELECT 1"), executedSql);
                executedSql.clear();
            }

            int closesBeforeRejectedProbe = closeCalls[0];
            probeFailure[0] = new SQLSyntaxErrorException("Incorrect syntax near '1'", "42000");
            assertTrue(validationVerdict(connection).path("valid").asBoolean());
            assertEquals(closesBeforeRejectedProbe, closeCalls[0]);

            probeFailure[0] = new SQLException("Connection reset", "08S01");
            JsonNode lost = validationVerdict(connection);
            assertFalse(lost.path("valid").asBoolean(true));
            assertEquals("JDBC connection is not valid", lost.path("reason").asText());
            assertEquals(closesBeforeRejectedProbe + 1, closeCalls[0]);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    @Test
    void validateConnectionDoesNotGuessProbeSqlForUnknownDialects() throws Exception {
        int[] statements = { 0 };
        ValidationDriver driver = new ValidationDriver(Set.of("jdbc:dbx-unknown:test"), () ->
            (proxy, method, args) -> switch (method.getName()) {
                case "isClosed" -> false;
                case "isValid" -> throw new UnsupportedOperationException("isValid unsupported");
                case "createStatement" -> {
                    statements[0]++;
                    throw new SQLException("unexpected probe");
                }
                case "getAutoCommit" -> true;
                default -> defaultValue(method.getReturnType());
            });
        DriverManager.registerDriver(driver);
        String connection = "{\"connection_string\":\"jdbc:dbx-unknown:test\"}";
        try {
            connectForValidation(connection);
            assertTrue(validationVerdict(connection).path("valid").asBoolean());
            assertEquals(0, statements[0]);
        } finally {
            closeAndDeregister(connection, driver);
        }
    }

    private static void connectForValidation(String connection) throws Exception {
        JsonNode connected = request("connect", "{\"connection\":" + connection + "}");
        assertFalse(connected.has("error"), connected.toString());
    }

    private static JsonNode validationVerdict(String connection) throws Exception {
        JsonNode response = request("validateConnection", "{\"connection\":" + connection + ",\"timeoutSecs\":3}");
        assertFalse(response.has("error"), response.toString());
        return response.path("result");
    }

    private static final class ValidationDriver implements Driver {
        private final Set<String> urls;
        private final Supplier<InvocationHandler> connections;
        private int opens;

        private ValidationDriver(Set<String> urls, Supplier<InvocationHandler> connections) {
            this.urls = urls;
            this.connections = connections;
        }

        @Override
        public Connection connect(String url, Properties info) {
            if (!acceptsURL(url)) {
                return null;
            }
            opens++;
            return (Connection) Proxy.newProxyInstance(
                DbxJdbcPluginTest.class.getClassLoader(),
                new Class<?>[] { Connection.class },
                connections.get()
            );
        }

        @Override
        public boolean acceptsURL(String url) {
            return urls.contains(url);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
            return new DriverPropertyInfo[0];
        }

        @Override
        public int getMajorVersion() {
            return 1;
        }

        @Override
        public int getMinorVersion() {
            return 0;
        }

        @Override
        public boolean jdbcCompliant() {
            return false;
        }

        @Override
        public java.util.logging.Logger getParentLogger() {
            return java.util.logging.Logger.getGlobal();
        }
    }
}

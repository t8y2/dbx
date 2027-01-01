package com.dbx.agent;

import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Map;
import java.util.List;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class AbstractJdbcAgentTest {
    @Test
    void buildsStandardJdbcCredentialPropertiesByDefault() {
        TestAgent agent = new TestAgent(new TrackingConnection());

        Properties properties = agent.buildConnectionProperties(
            new ConnectParams("localhost", 0, "demo", "user", "secret", "", "", false)
        );

        assertEquals("user", properties.getProperty("user"));
        assertEquals("secret", properties.getProperty("password"));
        assertEquals(2, properties.size());
    }

    @Test
    void mergesTrimmedDriverPropertiesAndPreservesExplicitCredentials() {
        TestAgent agent = new TestAgent(new TrackingConnection());

        ConnectParams explicitCredentials = new ConnectParams("localhost", 0, "demo", "SYSDBA", "secret", "", "", false);
        Map<String, String> custom = new java.util.LinkedHashMap<>();
        custom.put("  cipherPath  ", "/opt/sm/certs");
        custom.put("   ", "ignored");
        custom.put("", "ignored-empty");
        custom.put("sm4Mode", "CBC");
        custom.put("emptyVal", null);
        custom.put("user", "stale-override");
        custom.put("password", "");
        explicitCredentials.setJdbc_driver_properties(custom);

        Properties properties = agent.buildConnectionProperties(explicitCredentials);
        assertEquals("SYSDBA", properties.getProperty("user"));
        assertEquals("secret", properties.getProperty("password"));
        assertEquals("/opt/sm/certs", properties.getProperty("cipherPath"));
        assertEquals("CBC", properties.getProperty("sm4Mode"));
        assertEquals("", properties.getProperty("emptyVal"));
        assertEquals(5, properties.size());

        ConnectParams fallbackCredentials = new ConnectParams("localhost", 0, "demo", "", "", "", "", false);
        fallbackCredentials.setJdbc_driver_properties(Map.of(
            "user", "prop-user",
            "password", "prop-pass",
            "sslMode", "verify-full"
        ));
        Properties fallbackProps = agent.buildConnectionProperties(fallbackCredentials);
        assertEquals("prop-user", fallbackProps.getProperty("user"));
        assertEquals("prop-pass", fallbackProps.getProperty("password"));
        assertEquals("verify-full", fallbackProps.getProperty("sslMode"));
    }

    @Test
    void deserializesJdbcDriverPropertiesFromJsonRpcConnectParams() {
        ConnectParams params = new com.google.gson.Gson().fromJson(
            "{\"host\":\"127.0.0.1\",\"port\":5236,\"username\":\"SYSDBA\",\"password\":\"secret\","
                + "\"jdbc_driver_properties\":{\"cipherPath\":\"/opt/sm\",\"sm4Mode\":\"CBC\"}}",
            ConnectParams.class
        );
        assertEquals(Map.of("cipherPath", "/opt/sm", "sm4Mode", "CBC"), params.getJdbc_driver_properties());
        assertFalse(params.toString().contains("/opt/sm"));
        assertTrue(params.toString().contains("cipherPath"));
    }

    @Test
    void ownsConnectionLifecycleAndConnectedState() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);

        assertThrows(IllegalStateException.class, () -> agent.executeQuery("SELECT 1", null, new ExecuteQueryOptions()));

        agent.connect(new ConnectParams("localhost", 0, "demo", "user", "secret", "", "", false));

        assertNotNull(agent.getConnection());
        assertEquals("demo", agent.database());
        assertEquals(1, tracking.openCount);
        assertEquals(1, agent.afterConnectCount);

        agent.disconnect();

        assertNull(agent.getConnection());
        assertEquals(1, tracking.closeCount);
        assertEquals(1, agent.afterDisconnectCount);
    }

    @Test
    void resolvesAndCachesGaussdbCompatibilityIdentifierQuotes() {
        for (String mode : Arrays.asList("M", "B", "MYSQL")) {
            TrackingConnection tracking = new TrackingConnection();
            tracking.compatibilityMode = mode;
            tracking.identifierQuote = "\"";
            TestAgent agent = new TestAgent(tracking);

            agent.connect(postgresCompatibleParams());

            assertEquals("`", agent.getIdentifierQuote());
            assertEquals("`", agent.getIdentifierQuote());
            assertEquals(1, tracking.compatibilityQueryCount);
        }

        for (String mode : Arrays.asList("A", "PG", "ORA", "POSTGRESQL")) {
            TrackingConnection tracking = new TrackingConnection();
            tracking.compatibilityMode = mode;
            tracking.identifierQuote = "`";
            TestAgent agent = new TestAgent(tracking);

            agent.connect(postgresCompatibleParams());

            assertEquals("\"", agent.getIdentifierQuote());
            assertEquals(1, tracking.compatibilityQueryCount);
        }
    }

    @Test
    void fallsBackToJdbcMetadataWhenCompatibilityQueryFails() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.compatibilityQueryFails = true;
        tracking.identifierQuote = "`";
        TestAgent agent = new TestAgent(tracking);

        agent.connect(postgresCompatibleParams());

        assertEquals("`", agent.getIdentifierQuote());
        assertEquals(1, tracking.compatibilityQueryCount);
    }

    @Test
    void skipsCompatibilityQueryForOtherJdbcFamilies() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.identifierQuote = "`";
        TestAgent agent = new TestAgent(tracking);

        ConnectParams params = new ConnectParams();
        params.setConnection_string("jdbc:mysql://localhost/test");
        agent.connect(params);

        assertEquals("`", agent.getIdentifierQuote());
        assertEquals(0, tracking.compatibilityQueryCount);
    }

    @Test
    void ignoresGbase8sDriverBacktickIdentifierQuote() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.identifierQuote = "`";
        tracking.jdbcUrl = "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s";
        TestAgent agent = new TestAgent(tracking);

        agent.connect(new ConnectParams());

        assertEquals("", agent.getIdentifierQuote());
    }

    @Test
    void ignoresBacktickQuoteForInformixFamilyConnectionString() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.identifierQuote = "`";
        TestAgent agent = new TestAgent(tracking);

        ConnectParams params = new ConnectParams();
        params.setConnection_string("jdbc:informix-sqli://localhost:9088/appdb:INFORMIXSERVER=ol_informix");
        agent.connect(params);

        assertEquals("", agent.getIdentifierQuote());
    }

    @Test
    void keepsInformixFamilyBacktickQuoteInMysqlCompatMode() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.identifierQuote = "`";
        tracking.jdbcUrl = "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s;SQLMODE=mysql";
        TestAgent agent = new TestAgent(tracking);

        agent.connect(new ConnectParams());

        assertEquals("`", agent.getIdentifierQuote());
    }

    @Test
    void keepsNonBacktickQuotesForInformixFamilyDrivers() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.identifierQuote = "\"";
        tracking.jdbcUrl = "jdbc:gbasedbt-sqli://localhost:9088/appdb:GBASEDBTSERVER=gbase8s";
        TestAgent agent = new TestAgent(tracking);

        agent.connect(new ConnectParams());

        assertEquals("\"", agent.getIdentifierQuote());
    }

    @Test
    void testsConnectionsThroughSharedLifecycle() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);

        assertTrue(agent.testConnection(new ConnectParams()));

        assertEquals(1, tracking.openCount);
        assertEquals(1, tracking.isValidCount);
        assertEquals(1, tracking.closeCount);
    }

    @Test
    void validatesLegacyJdbcConnectionsWithConfiguredQueryInsteadOfIsValid() {
        TrackingConnection tracking = new TrackingConnection();
        tracking.isValidUnsupported = true;
        TestAgent agent = new TestAgent(tracking);
        agent.validationQuery = "SELECT 1";

        assertTrue(agent.testConnection(new ConnectParams()));

        assertEquals(0, tracking.isValidCount);
        assertEquals(Arrays.asList("setQueryTimeout:5", "execute:SELECT 1"), tracking.calls);
    }

    @Test
    void testConnectionCanSkipOpeningAPhysicalConnection() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.skipTestConnectionOpen = true;

        assertFalse(agent.testConnection(new ConnectParams()));

        assertEquals(0, tracking.openCount);
        assertEquals(0, tracking.closeCount);
    }

    @Test
    void databaseInfoKeepsSupportedFieldsWhenOneMetadataGetterFails() {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getDatabaseProductName":
                    return "ExampleDB";
                case "getDatabaseProductVersion":
                    throw new UnsupportedOperationException("version unavailable");
                case "storesLowerCaseIdentifiers":
                    throw new UnsupportedOperationException("case unavailable");
                case "storesUpperCaseIdentifiers":
                    return true;
                case "storesMixedCaseQuotedIdentifiers":
                    return true;
                case "getDriverName":
                    return "Example JDBC";
                case "getDriverVersion":
                    return "1.2.3";
                case "getJDBCMajorVersion":
                    return 4;
                case "getJDBCMinorVersion":
                    return 2;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Connection connection = proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? metadata : defaultValue(method.getReturnType())
        );

        Map<String, String> info = JdbcDatabaseInfo.from(connection);

        assertEquals("ExampleDB", info.get("productName"));
        assertFalse(info.containsKey("productVersion"));
        assertEquals("upper", info.get("unquotedIdentifierCase"));
        assertEquals("mixed", info.get("quotedIdentifierCase"));
        assertEquals("Example JDBC", info.get("driverName"));
        assertEquals("1.2.3", info.get("driverVersion"));
        assertEquals("4.2", info.get("jdbcVersion"));
    }

    @Test
    void delegatesQueryExecutionWithSchemaAndValueReader() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        QueryResult result = agent.executeQuery("SELECT VALUE", "APP", new ExecuteQueryOptions(25, 7));

        assertEquals(Collections.singletonList("VALUE"), result.getColumns());
        assertEquals(Collections.singletonList(Collections.<Object>singletonList("row-value")), result.getRows());
        assertFalse(result.getTruncated());
        assertEquals(Arrays.asList("execute:USE APP", "setMaxRows:26", "setFetchSize:7", "execute:SELECT VALUE"), tracking.calls);
    }

    @Test
    void delegatesQueryTimeoutToStatement() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        agent.executeQuery("SELECT VALUE", null, new ExecuteQueryOptions(25, 7, 12));

        assertEquals(Arrays.asList("setMaxRows:26", "setQueryTimeout:12", "setFetchSize:7", "execute:SELECT VALUE"), tracking.calls);
    }

    @Test
    void delegatesPagedQueryTimeoutToStatement() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        agent.executeQueryPage("SELECT VALUE", null, new QueryPageOptions(10, 7, 25, 12));

        assertEquals(Arrays.asList("setQueryTimeout:12", "setFetchSize:7", "execute:SELECT VALUE"), tracking.calls);
    }

    @Test
    void preservesPlSqlBlockTerminatorDuringQueryExecution() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        agent.executeQuery("BEGIN\n  NULL;\nEND;\n/", null, new ExecuteQueryOptions());

        assertEquals(Arrays.asList("setMaxRows:10001", "execute:BEGIN\n  NULL;\nEND;"), tracking.calls);
    }

    @Test
    void executesTransactionControlSqlThroughStatements() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        // Dump files can contain explicit transaction SQL while the JDBC connection is in auto-commit mode.
        agent.executeQuery("BEGIN;", null, new ExecuteQueryOptions());
        agent.executeQuery("BEGIN TRANSACTION;", null, new ExecuteQueryOptions());
        agent.executeQuery("COMMIT;", null, new ExecuteQueryOptions());
        agent.executeQuery("ROLLBACK;", null, new ExecuteQueryOptions());

        assertEquals(
            Arrays.asList(
                "setMaxRows:10001",
                "execute:BEGIN",
                "setMaxRows:10001",
                "execute:BEGIN TRANSACTION",
                "setMaxRows:10001",
                "execute:COMMIT",
                "setMaxRows:10001",
                "execute:ROLLBACK"
            ),
            tracking.calls
        );
    }

    @Test
    void executesPagedTransactionControlSqlThroughStatements() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        agent.executeQueryPage("COMMIT;", null, new QueryPageOptions());

        assertEquals(Collections.singletonList("execute:COMMIT"), tracking.calls);
    }

    @Test
    void delegatesTransactionsThroughSharedFoundation() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        QueryResult result = agent.executeTransaction(Arrays.asList("UPDATE A;", "UPDATE B"), "APP");

        assertEquals(2L, result.getAffected_rows());
        assertEquals(
            Arrays.asList(
                "setAutoCommit:false",
                "execute:USE APP",
                "executeUpdate:UPDATE A",
                "executeUpdate:UPDATE B",
                "commit",
                "setAutoCommit:true"
            ),
            tracking.calls
        );
    }

    @Test
    void rejectsOneShotTransactionWhenManualTransactionIsOpen() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());
        agent.beginManualTransaction(null);

        IllegalStateException error = assertThrows(
            IllegalStateException.class,
            () -> agent.executeTransaction(Collections.singletonList("UPDATE A SET ID = 1"), null)
        );

        assertEquals("Cannot start a one-shot transaction while a manual transaction is open", error.getMessage());
        assertEquals(Collections.singletonList("setAutoCommit:false"), tracking.calls);
    }

    @Test
    void preservesPlSqlBlockTerminatorDuringTransactionExecution() {
        TrackingConnection tracking = new TrackingConnection();
        TestAgent agent = new TestAgent(tracking);
        agent.connect(new ConnectParams());

        agent.executeTransaction(Collections.singletonList("DECLARE\n  v NUMBER;\nBEGIN\n  NULL;\nEND;"), null);

        assertEquals(
            Arrays.asList(
                "setAutoCommit:false",
                "executeUpdate:DECLARE\n  v NUMBER;\nBEGIN\n  NULL;\nEND;",
                "commit",
                "setAutoCommit:true"
            ),
            tracking.calls
        );
    }

    @Test
    void inheritedDdlFallbackToleratesMissingOptionalMetadata() {
        TestAgent agent = new TestAgent(new TrackingConnection()) {
            @Override
            public List<ColumnInfo> getColumns(String schema, String table) {
                return Collections.singletonList(new ColumnInfo("ID", "INTEGER", false, null, true));
            }

            @Override
            public List<IndexInfo> listIndexes(String schema, String table) {
                throw new RuntimeException("indexes unavailable");
            }

            @Override
            public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
                throw new RuntimeException("foreign keys unavailable");
            }
        };

        assertEquals(
            "CREATE TABLE \"APP\".\"ORDERS\" (\n" +
                "  \"ID\" INTEGER NOT NULL,\n" +
                "  PRIMARY KEY (\"ID\")\n" +
                ");\n",
            agent.getTableDdl("APP", "ORDERS")
        );
    }

    private static class TestAgent extends AbstractJdbcAgent {
        private final TrackingConnection tracking;
        private int afterConnectCount;
        private int afterDisconnectCount;
        private boolean skipTestConnectionOpen;
        private String validationQuery;

        private TestAgent(TrackingConnection tracking) {
            this.tracking = tracking;
        }

        @Override
        protected String driverClass() {
            return TestAgent.class.getName();
        }

        @Override
        protected String buildJdbcUrl(ConnectParams params) {
            return "jdbc:test";
        }

        @Override
        protected Connection openConnection(ConnectParams params) {
            tracking.openCount += 1;
            return tracking.connection();
        }

        @Override
        protected Connection openTestConnection(ConnectParams params) {
            return skipTestConnectionOpen ? null : openConnection(params);
        }

        @Override
        protected void afterConnect(ConnectParams params, Connection connection) {
            afterConnectCount += 1;
        }

        @Override
        protected void afterDisconnect() {
            afterDisconnectCount += 1;
        }

        @Override
        protected String connectionValidationQuery() {
            return validationQuery;
        }

        @Override
        public List<DatabaseInfo> listDatabases() {
            return Collections.emptyList();
        }

        @Override
        public List<String> listSchemas() {
            return Collections.emptyList();
        }

        @Override
        public List<TableInfo> listTables(String schema) {
            return Collections.emptyList();
        }

        @Override
        public List<ColumnInfo> getColumns(String schema, String table) {
            return Collections.emptyList();
        }

        @Override
        public List<IndexInfo> listIndexes(String schema, String table) {
            return Collections.emptyList();
        }

        @Override
        public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
            return Collections.emptyList();
        }

        @Override
        public List<TriggerInfo> listTriggers(String schema, String table) {
            return Collections.emptyList();
        }

        @Override
        public String setSchemaSQL(String schema) {
            return "USE " + schema;
        }

        private String database() {
            return getConfiguredDatabase();
        }
    }

    private static ConnectParams postgresCompatibleParams() {
        ConnectParams params = new ConnectParams();
        params.setConnection_string("jdbc:postgresql://localhost/test");
        return params;
    }

    private static final class TrackingConnection {
        private final List<String> calls = new ArrayList<String>();
        private int openCount;
        private int closeCount;
        private int isValidCount;
        private boolean autoCommit = true;
        private String compatibilityMode;
        private String identifierQuote = "\"";
        private String jdbcUrl;
        private boolean compatibilityQueryFails;
        private int compatibilityQueryCount;
        private boolean isValidUnsupported;

        private Connection connection() {
            return proxy(Connection.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("createStatement".equals(name)) {
                        return statement();
                    }
                    if ("getMetaData".equals(name)) {
                        return databaseMetaData();
                    }
                    if ("isValid".equals(name)) {
                        isValidCount += 1;
                        if (isValidUnsupported) {
                            throw new AbstractMethodError("legacy JDBC driver");
                        }
                        return true;
                    }
                    if ("close".equals(name)) {
                        closeCount += 1;
                        return null;
                    }
                    if ("getAutoCommit".equals(name)) {
                        return autoCommit;
                    }
                    if ("setSchema".equals(name)) {
                        calls.add("setSchema:" + args[0]);
                        return null;
                    }
                    if ("setCatalog".equals(name)) {
                        calls.add("setCatalog:" + args[0]);
                        return null;
                    }
                    if ("setAutoCommit".equals(name)) {
                        autoCommit = (Boolean) args[0];
                        calls.add("setAutoCommit:" + args[0]);
                        return null;
                    }
                    if ("commit".equals(name)) {
                        calls.add("commit");
                        return null;
                    }
                    if ("rollback".equals(name)) {
                        calls.add("rollback");
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private DatabaseMetaData databaseMetaData() {
            return proxy(DatabaseMetaData.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    if ("supportsTransactions".equals(method.getName())) {
                        return true;
                    }
                    if ("getIdentifierQuoteString".equals(method.getName())) {
                        return identifierQuote;
                    }
                    if ("getURL".equals(method.getName())) {
                        return jdbcUrl;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private Statement statement() {
            return proxy(Statement.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("execute".equals(name)) {
                        calls.add("execute:" + args[0]);
                        return true;
                    }
                    if ("executeQuery".equals(name)) {
                        compatibilityQueryCount += 1;
                        if (compatibilityQueryFails) {
                            throw new IllegalStateException("compatibility query unavailable");
                        }
                        return compatibilityResultSet();
                    }
                    if ("getResultSet".equals(name)) {
                        return resultSet();
                    }
                    if ("getUpdateCount".equals(name)) {
                        return 1;
                    }
                    if ("executeUpdate".equals(name)) {
                        calls.add("executeUpdate:" + args[0]);
                        return 1;
                    }
                    if ("setMaxRows".equals(name)) {
                        calls.add("setMaxRows:" + args[0]);
                        return null;
                    }
                    if ("setFetchSize".equals(name)) {
                        calls.add("setFetchSize:" + args[0]);
                        return null;
                    }
                    if ("setQueryTimeout".equals(name)) {
                        calls.add("setQueryTimeout:" + args[0]);
                        return null;
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private ResultSet compatibilityResultSet() {
            final boolean[] read = {false};
            return proxy(ResultSet.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("next".equals(name)) {
                        if (read[0] || compatibilityMode == null) {
                            return false;
                        }
                        read[0] = true;
                        return true;
                    }
                    if ("getString".equals(name)) {
                        return compatibilityMode;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private ResultSet resultSet() {
            final int[] index = {-1};
            return proxy(ResultSet.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("next".equals(name)) {
                        index[0] += 1;
                        return index[0] == 0;
                    }
                    if ("getMetaData".equals(name)) {
                        return resultSetMetaData();
                    }
                    if ("getString".equals(name)) {
                        return "row-value";
                    }
                    if ("wasNull".equals(name)) {
                        return false;
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }

        private ResultSetMetaData resultSetMetaData() {
            return proxy(ResultSetMetaData.class, new MethodHandler() {
                @Override
                public Object handle(Method method, Object[] args) {
                    String name = method.getName();
                    if ("getColumnCount".equals(name)) {
                        return 1;
                    }
                    if ("getColumnLabel".equals(name)) {
                        return "VALUE";
                    }
                    if ("getColumnType".equals(name)) {
                        return Types.VARCHAR;
                    }
                    return defaultValue(method.getReturnType());
                }
            });
        }
    }

    private static <T> T proxy(Class<T> type, final MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) {
                return handler.handle(method, args);
            }
        };
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler));
    }

    private static Object defaultValue(Class<?> type) {
        if (Boolean.TYPE.equals(type)) {
            return false;
        }
        if (Byte.TYPE.equals(type)) {
            return (byte) 0;
        }
        if (Short.TYPE.equals(type)) {
            return (short) 0;
        }
        if (Integer.TYPE.equals(type)) {
            return 0;
        }
        if (Long.TYPE.equals(type)) {
            return 0L;
        }
        if (Float.TYPE.equals(type)) {
            return 0f;
        }
        if (Double.TYPE.equals(type)) {
            return 0.0d;
        }
        if (Character.TYPE.equals(type)) {
            return '\0';
        }
        return null;
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args);
    }
}

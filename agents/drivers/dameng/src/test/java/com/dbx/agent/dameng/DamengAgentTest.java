package com.dbx.agent.dameng;

import java.util.jar.JarOutputStream;
import java.util.jar.JarEntry;
import java.nio.file.Path;
import java.nio.file.Files;
import org.junit.jupiter.api.io.TempDir;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.ExecuteQueryOptions;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.QueryPageOptions;
import com.dbx.agent.QueryPageResult;
import com.dbx.agent.QueryResult;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import com.dbx.agent.test.JdbcAgentFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.SocketTimeoutException;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLTransientConnectionException;
import java.sql.Statement;
import java.sql.Struct;
import java.sql.Types;
import javax.sql.rowset.serial.SerialBlob;
import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DamengAgentTest extends JdbcFakeExecutionBehaviorTest {
    @Override
    protected DatabaseAgent createAgent() {
        return new DamengAgent();
    }

    @Override
    protected String resultSetSql() {
        return "VALUES (1)";
    }

    @Test
    void manualTransactionsPreventReconnectUntilCommitOrRollbackSucceeds() {
        DamengAgent agent = new DamengAgent();
        assertThrows(IllegalStateException.class, () -> agent.beginManualTransaction(null));
        assertTrue(agent.permitsAutomaticReconnect());
        TestSupport.setPrivateConnection(agent, transactionConnection(false));
        var receipt = agent.beginManualTransaction(null);
        assertEquals(true, receipt.get("ok"));
        assertEquals(true, receipt.get("manualTransactionPinned"));
        assertFalse(agent.permitsAutomaticReconnect());
        assertThrows(IllegalStateException.class, () -> agent.beginManualTransaction(null));
        assertFalse(agent.permitsAutomaticReconnect());
        agent.rollbackManualTransaction();
        assertTrue(agent.permitsAutomaticReconnect());

        agent.beginManualTransaction(null);
        assertFalse(agent.permitsAutomaticReconnect());
        agent.commitManualTransaction();
        assertTrue(agent.permitsAutomaticReconnect());
    }

    @Test
    void failedRollbackDoesNotLetTheRpcServerReplaceTheConnection() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, transactionConnection(true));
        agent.beginManualTransaction(null);
        RuntimeException error = assertThrows(RuntimeException.class, agent::rollbackManualTransaction);
        assertEquals("connection lost", error.getCause().getMessage());
        assertFalse(agent.permitsAutomaticReconnect());
        agent.disconnect();
        assertTrue(agent.permitsAutomaticReconnect());
    }

    private static Connection transactionConnection(boolean failRollback) {
        return (Connection) Proxy.newProxyInstance(
            Connection.class.getClassLoader(), new Class<?>[] {Connection.class}, new InvocationHandler() {
                private boolean autoCommit = true;

                @Override
                public Object invoke(Object proxy, Method method, Object[] args) throws SQLException {
                    return switch (method.getName()) {
                        case "getAutoCommit" -> autoCommit;
                        case "setAutoCommit" -> {
                            autoCommit = (boolean) args[0];
                            yield null;
                        }
                        case "rollback" -> {
                            if (failRollback) throw new SQLException("connection lost");
                            yield null;
                        }
                        default -> defaultValue(method.getReturnType());
                    };
                }
            }
        );
    }

    @Test
    void executeQueryReturnsPlanRowsForExplainStatements() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcAgentFake.connection());

        QueryResult result = agent.executeQuery(
            "/* inspect */ EXPLAIN SELECT 1 FROM DUAL;",
            null,
            new ExecuteQueryOptions()
        );

        assertEquals(List.of("PLAN"), result.getColumns());
        assertEquals(List.of(List.of("row-value")), result.getRows());
        assertEquals(List.of("executeQuery"), JdbcAgentFake.calls);
    }

    @Test
    void readsVarchar2AsTextWhenDriverReportsNumericSqlType() throws Exception {
        DamengAgent agent = new DamengAgent();
        ResultSet resultSet = (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[] {ResultSet.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getString" -> "001";
                case "wasNull" -> false;
                default -> defaultValue(method.getReturnType());
            }
        );

        JdbcExecutor.ColumnAwareResultValueReader reader = (JdbcExecutor.ColumnAwareResultValueReader) agent.resultValueReader();

        assertEquals("001", reader.read(resultSet, 1, Types.NUMERIC, "VARCHAR2"));
    }

    @Test
    void geometryReadsWkbFromNestedBlobAndKeepsNonSpatialStructsOpaque() throws Exception {
        DamengAgent agent = new DamengAgent();
        byte[] wkb = java.util.HexFormat.of().parseHex("0101000000000000000000f03f0000000000000040");
        String literal = "sysgeo.ST_GEOMETRY(4326,0x0101000000000000000000f03f0000000000000040,1)";
        ResultSet geometry = structCell("sysgeo.ST_GEOMETRY", 4326, new SerialBlob(wkb), 1);
        assertEquals(literal, agent.resultValue(geometry, 1, Types.STRUCT));
        assertEquals(literal, agent.resultValue(structCell("SYSGEO.ST_GEOMETRY", 4326, wkb, 1), 1, Types.OTHER));
        assertEquals("opaque", agent.resultValue(structCell("CUSTOM.ST_GEOMETRY", 4326, wkb, 1), 1, Types.STRUCT));
        assertEquals("opaque", agent.resultValue(structCell(null), 1, Types.STRUCT));
        assertEquals("opaque", agent.resultValue(structCell("sysgeo.ST_GEOMETRY", 4326, null, 1), 1, Types.STRUCT));
        assertEquals("opaque", agent.resultValue(structCell("sysgeo.ST_GEOMETRY", 4326, wkb), 1, Types.STRUCT));
    }

    private static ResultSet structCell(String name, Object... attributes) {
        Struct value = (Struct) Proxy.newProxyInstance(Struct.class.getClassLoader(), new Class<?>[] {Struct.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getSQLTypeName" -> {
                    if (name == null) throw new SQLFeatureNotSupportedException();
                    yield name;
                }
                case "getAttributes" -> attributes;
                case "toString" -> "opaque";
                default -> throw new AssertionError(method.getName());
            });
        return (ResultSet) Proxy.newProxyInstance(ResultSet.class.getClassLoader(), new Class<?>[] {ResultSet.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getObject" -> value;
                case "wasNull" -> false;
                default -> throw new AssertionError(method.getName());
            });
    }

    @Test
    void readsFloatColumnsWithDoublePrecision() throws Exception {
        DamengAgent agent = new DamengAgent();
        JdbcExecutor.ColumnAwareResultValueReader reader = (JdbcExecutor.ColumnAwareResultValueReader) agent.resultValueReader();
        double sitecode = 3_302_110_014d;

        assertEquals(sitecode, reader.read(doubleCell(sitecode), 1, Types.FLOAT, "FLOAT"));
        assertEquals(sitecode, agent.resultValue(doubleCell(sitecode), 1, Types.FLOAT));
        assertNull(reader.read(doubleCell(null), 1, Types.FLOAT, "FLOAT"));
        assertEquals(1.1f, reader.read(doubleCell(1.1d), 1, Types.REAL, "REAL"));
    }

    private static ResultSet doubleCell(Double value) {
        return (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[] {ResultSet.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getDouble" -> value == null ? 0d : value;
                case "getFloat" -> value == null ? 0f : value.floatValue();
                case "wasNull" -> value == null;
                default -> throw new AssertionError("Unexpected ResultSet call: " + method.getName());
            }
        );
    }

    @Test
    void disconnectKeepsExternalDriverLoaderAliveForPooledConnections() throws Exception {
        DamengAgent agent = new DamengAgent();
        URL testClasses = DamengAgentTest.class.getProtectionDomain().getCodeSource().getLocation();
        URLClassLoader loader = new URLClassLoader(
            new URL[] {testClasses},
            ClassLoader.getPlatformClassLoader()
        );
        DamengDriverLoader.LoadedDriver loaded = new DamengDriverLoader.LoadedDriver("test", null, loader);
        Field externalDriver = DamengAgent.class.getDeclaredField("externalDriver");
        externalDriver.setAccessible(true);
        externalDriver.set(agent, loaded);

        try {
            agent.disconnect();
            assertSame(loaded, externalDriver.get(agent));
            assertEquals(
                LoaderOnlyFixture.class.getName(),
                loader.loadClass(LoaderOnlyFixture.class.getName()).getName()
            );
            loader.close();
            assertThrows(
                ClassNotFoundException.class,
                () -> loader.loadClass(SecondLoaderOnlyFixture.class.getName())
            );
        } finally {
            loader.close();
        }
    }

    private static final class LoaderOnlyFixture {
    }

    private static final class SecondLoaderOnlyFixture {
    }

    @Test
    void poolIdentityTracksLoadedDriverContents(@TempDir Path dir) throws Exception {
        Path driverJar = Path.of(dm.jdbc.driver.DmDriver.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        Path helperJar = dir.resolve("helper.jar");
        ConnectParams params = new ConnectParams();
        params.setJdbc_driver_paths(List.of(driverJar.toString(), helperJar.toString()));
        String originalIdentity = null;
        for (int version : List.of(1, 2)) {
            try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(helperJar))) {
                String resource = LazyDriverHelper.class.getName().replace('.', '/') + ".class";
                jar.putNextEntry(new JarEntry(resource));
                try (var input = getClass().getClassLoader().getResourceAsStream(resource)) {
                    input.transferTo(jar);
                }
                jar.putNextEntry(new JarEntry("version"));
                jar.write(version);
            }

            DamengAgent first = new DamengAgent();
            first.loadDriver(params);
            var driver = first.connectionMetadataDriver("jdbc:dm://localhost");
            try (URLClassLoader loader = (URLClassLoader) driver.getClass().getClassLoader()) {
                first.disconnect();
                DamengAgent second = new DamengAgent();
                second.loadDriver(params);
                assertSame(driver, first.connectionMetadataDriver("jdbc:dm://localhost"));
                assertSame(driver, second.connectionMetadataDriver("jdbc:dm://localhost"));
                // The helper is absent from the platform parent and has not been loaded before disconnect.
                assertSame(loader, loader.loadClass(LazyDriverHelper.class.getName()).getClassLoader());
                assertEquals(first.loadedDriverIdentity(), second.loadedDriverIdentity());
                assertNotEquals(originalIdentity, second.loadedDriverIdentity());
                originalIdentity = second.loadedDriverIdentity();
                second.disconnect();
            }
        }
    }

    public static final class LazyDriverHelper { }

    @Test
    void physicalConnectionsDoNotEnableDbmsOutput() throws Exception {
        List<String> executedSql = new ArrayList<>();
        List<Integer> queryTimeouts = new ArrayList<>();
        List<Integer> networkTimeouts = new ArrayList<>();
        DamengAgent agent = new DamengAgent();

        agent.afterPhysicalConnect(null, printMessageConnection(null, executedSql, queryTimeouts, networkTimeouts));

        assertTrue(queryTimeouts.isEmpty());
        assertTrue(networkTimeouts.isEmpty());
        assertTrue(executedSql.isEmpty());
    }

    @Test
    void ordinaryQueriesDoNotEnableDbmsOutput() {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql));

        agent.executeQuery("SELECT 1 FROM DUAL", null, new ExecuteQueryOptions());

        assertEquals(List.of("SELECT 1 FROM DUAL"), executedSql);
    }

    @Test
    void outputStatementsEnableDbmsOutputAfterCommentsWithKeywordBoundaries() {
        assertLazilyEnablesDbmsOutput("CALL LOG_ONLY_PROCEDURE()");
        assertLazilyEnablesDbmsOutput(" -- leading comment\nBEGIN NULL; END;");
        assertLazilyEnablesDbmsOutput("/* leading block */ DECLARE value INT; BEGIN NULL; END;");
        assertLazilyEnablesDbmsOutput("EXEC LOG_ONLY_PROCEDURE");
        assertLazilyEnablesDbmsOutput("EXECUTE LOG_ONLY_PROCEDURE");

        assertDoesNotEnableDbmsOutput("CALLBACK()");
        assertDoesNotEnableDbmsOutput("BEGINNING SELECT 1");
        assertDoesNotEnableDbmsOutput("DECLARE_VALUE INT");
        assertDoesNotEnableDbmsOutput("EXECUTOR RUN");
        assertDoesNotEnableDbmsOutput("EXECUTE_IMMEDIATE 'SELECT 1'");
        assertDoesNotEnableDbmsOutput("/* CALL hidden in a comment */ SELECT 1");
    }

    @Test
    void legacyDamengSkipsUnavailableDbmsOutputInitialization() {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql));
        setLegacyJdbcMetadata(agent, true);

        agent.executeQuery("BEGIN NULL; END;", null, new ExecuteQueryOptions());

        assertEquals(List.of("BEGIN NULL; END;"), executedSql);
    }

    @Test
    void outputStatementsEnableDbmsOutputOncePerPhysicalConnection() {
        List<String> firstConnectionSql = new ArrayList<>();
        List<String> secondConnectionSql = new ArrayList<>();
        Object firstPhysicalConnection = new Object();
        Object secondPhysicalConnection = new Object();
        DamengAgent agent = new DamengAgent();

        TestSupport.setPrivateConnection(
            agent,
            printMessageConnection(null, firstConnectionSql, firstPhysicalConnection, null)
        );
        agent.executeQuery("CALL FIRST_PROCEDURE()", null, new ExecuteQueryOptions());
        TestSupport.setPrivateConnection(
            agent,
            printMessageConnection(null, firstConnectionSql, firstPhysicalConnection, null)
        );
        agent.executeQuery("BEGIN NULL; END;", null, new ExecuteQueryOptions());

        TestSupport.setPrivateConnection(
            agent,
            printMessageConnection(null, secondConnectionSql, secondPhysicalConnection, null)
        );
        agent.executeQuery("EXEC SECOND_PROCEDURE", null, new ExecuteQueryOptions());

        assertEquals(List.of(
            "BEGIN DBMS_OUTPUT.ENABLE(1000000); END;",
            "CALL FIRST_PROCEDURE()",
            "BEGIN NULL; END;"
        ), firstConnectionSql);
        assertEquals(List.of(
            "BEGIN DBMS_OUTPUT.ENABLE(1000000); END;",
            "EXEC SECOND_PROCEDURE"
        ), secondConnectionSql);
    }

    @Test
    void unsupportedOrRestrictedDbmsOutputDoesNotBlockUserSql() {
        assertDbmsOutputFailureFallsBack(new SQLFeatureNotSupportedException("unsupported", "0A000"));
        assertDbmsOutputFailureFallsBack(new SQLException("permission denied", "42000"));
    }

    /**
     * 达梦中文环境在无权限时只回「权限不足」（vendorCode -5669，SQLState 28000），消息里不带
     * `dbms_output` 字样。这类错误同样只是可选的 DBMS_OUTPUT 初始化失败，不能阻断用户自己的 SQL
     * （#11875 反馈人点名的同源问题）。
     */
    @Test
    void chinesePermissionDeniedOnDbmsOutputDoesNotBlockUserSql() {
        assertDbmsOutputFailureFallsBack(new SQLException("权限不足", "28000", -5669));

        // DM 常在首个异常上挂 cause / nextException，链上任意一环是权限错误都应降级。
        SQLException wrapped = new SQLException("执行失败", "HY000");
        wrapped.setNextException(new SQLException("权限不足", "28000", -5669));
        assertDbmsOutputFailureFallsBack(wrapped);
    }

    @Test
    void dbmsOutputTimeoutDisablesFutureAttempts() {
        DamengAgent agent = new DamengAgent();
        SQLException timeout = new SQLException("network communication failed");
        timeout.initCause(new SocketTimeoutException("Read timed out"));
        List<String> firstConnectionSql = new ArrayList<>();
        List<String> retryConnectionSql = new ArrayList<>();
        List<Integer> firstNetworkTimeouts = new ArrayList<>();

        TestSupport.setPrivateConnection(agent, statementConnection(
            null,
            firstConnectionSql,
            new ArrayList<>(),
            firstNetworkTimeouts,
            new Object(),
            timeout
        ));
        RuntimeException error = assertThrows(
            RuntimeException.class,
            () -> agent.executeQuery("CALL FIRST_PROCEDURE()", null, new ExecuteQueryOptions())
        );
        assertSame(timeout, error.getCause());
        assertEquals(List.of("BEGIN DBMS_OUTPUT.ENABLE(1000000); END;"), firstConnectionSql);
        assertEquals(List.of(5_000), firstNetworkTimeouts);

        TestSupport.setPrivateConnection(agent, printMessageConnection(
            null,
            retryConnectionSql,
            new Object(),
            null
        ));
        agent.executeQuery("CALL RETRY_PROCEDURE()", null, new ExecuteQueryOptions());
        assertEquals(List.of("CALL RETRY_PROCEDURE()"), retryConnectionSql);
    }

    @Test
    void dbmsOutputInitializationPropagatesConnectionFailures() {
        SQLException transientFailure = new SQLTransientConnectionException("connection closed");
        SQLException sqlStateFailure = new SQLException("connection failure", "08006");
        SQLException wrappedFailure = new SQLException("permission denied", "42000");
        wrappedFailure.initCause(new SQLTransientConnectionException("connection closed"));

        assertDbmsOutputFailurePropagates(transientFailure);
        assertDbmsOutputFailurePropagates(sqlStateFailure);
        assertDbmsOutputFailurePropagates(wrappedFailure);
    }

    @Test
    void dbmsOutputInitializationPropagatesUnrelatedSetupFailures() {
        SQLException failure = new SQLException("resource busy", "HY000");

        assertDbmsOutputFailurePropagates(failure);
    }

    @Test
    void procedureUsesOneExecutionForEveryResultIncludingEmptySetsAndUpdateCounts() throws Exception {
        List<String> calls = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        int[] position = {0};
        ResultSet first = procedureRows("A", 1, 2, 3);
        ResultSet empty = procedureRows("B");
        ResultSet last = procedureRows("C", 7);
        Statement statement = (Statement) Proxy.newProxyInstance(
            DamengAgentTest.class.getClassLoader(), new Class<?>[]{Statement.class, PrintMessageStatement.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "execute" -> {
                    String sql = (String) args[0];
                    calls.add(sql);
                    yield sql.startsWith("CALL ");
                }
                case "getResultSet" -> switch (position[0]) {
                    case 0 -> first;
                    case 2 -> empty;
                    case 3 -> last;
                    default -> throw new AssertionError("Expected an update count");
                };
                case "getMoreResults" -> ++position[0] == 2 || position[0] == 3;
                case "getUpdateCount" -> position[0] == 1 ? 4 : -1;
                case "getPrintMsg" -> position[0] == 0 ? "done" : "";
                default -> defaultValue(method.getReturnType());
            });
        Connection conn = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(),
            new Class<?>[]{Connection.class}, (p, m, a) ->
                "createStatement".equals(m.getName()) ? statement : defaultValue(m.getReturnType()));
        TestSupport.setPrivateConnection(agent, conn);
        List<QueryResult> results = agent.executeQueryResults("CALL run_proc()", "APP", new ExecuteQueryOptions(1, null, 0));

        assertEquals(List.of("BEGIN DBMS_OUTPUT.ENABLE(1000000); END;", "SET SCHEMA \"APP\"", "CALL run_proc()"), calls);
        assertEquals(4, results.size());
        assertEquals(List.of(List.of(1)), results.get(0).getRows());
        assertTrue(results.get(0).getTruncated());
        assertEquals("done", results.get(0).getMessages().get(0).get("message"));
        assertEquals(4, results.get(1).getAffected_rows());
        assertEquals(List.of("B"), results.get(2).getColumns());
        assertTrue(results.get(2).getRows().isEmpty());
        assertEquals(List.of(List.of(7)), results.get(3).getRows());
    }

    private static ResultSet procedureRows(String column, int... values) throws SQLException {
        javax.sql.rowset.RowSetMetaDataImpl meta = new javax.sql.rowset.RowSetMetaDataImpl();
        meta.setColumnCount(1);
        meta.setColumnType(1, Types.INTEGER);
        meta.setColumnName(1, column);
        meta.setColumnLabel(1, column);
        meta.setColumnTypeName(1, "INT");
        javax.sql.rowset.CachedRowSet rows = javax.sql.rowset.RowSetProvider.newFactory().createCachedRowSet();
        rows.setMetaData(meta);
        for (int i = values.length - 1; i >= 0; i--) {
            rows.moveToInsertRow();
            rows.updateInt(1, values[i]);
            rows.insertRow();
            rows.moveToCurrentRow();
        }
        rows.beforeFirst();
        return rows;
    }

    @Test
    void procedureBatchPreservesPrintOnlyResults() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection("first\nsecond", new ArrayList<>()));
        List<QueryResult> results = agent.executeQueryResults("CALL logger()", null, new ExecuteQueryOptions());
        assertEquals(1, results.size());
        assertEquals(List.of(List.of("first"), List.of("second")), results.get(0).getRows());
    }

    @Test
    void executeQueryReturnsDamengPrintMessagesForLogOnlyProcedures() {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection("first\n中文日志\n", executedSql));

        QueryResult result = agent.executeQuery(
            "CALL LOG_ONLY_PROCEDURE('input')",
            null,
            new ExecuteQueryOptions()
        );

        assertEquals(List.of("Message"), result.getColumns());
        assertEquals(List.of(List.of("first"), List.of("中文日志")), result.getRows());
        assertEquals(List.of(
            "BEGIN DBMS_OUTPUT.ENABLE(1000000); END;",
            "CALL LOG_ONLY_PROCEDURE('input')"
        ), executedSql);
    }

    @Test
    void legacyStatementWithoutJdbc4UnwrapReturnsNoPrintMessages() {
        Statement statement = (Statement) Proxy.newProxyInstance(
            DamengAgentTest.class.getClassLoader(),
            new Class<?>[]{Statement.class},
            (unused, method, args) -> {
                if ("unwrap".equals(method.getName())) {
                    throw new AbstractMethodError("legacy JDBC driver");
                }
                return defaultValue(method.getReturnType());
            }
        );

        assertEquals(List.of(), DamengAgent.statementPrintMessages(statement));
    }

    @Test
    void pagedOutputStatementsEnableDbmsOutputLazily() {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection("paged message", executedSql));

        QueryPageResult result = agent.executeQueryPage(
            "/* output */ CALL PAGED_LOG_PROCEDURE()",
            null,
            new QueryPageOptions(100, 100, 1000)
        );

        assertEquals(List.of(
            "BEGIN DBMS_OUTPUT.ENABLE(1000000); END;",
            "/* output */ CALL PAGED_LOG_PROCEDURE()"
        ), executedSql);
        assertEquals(List.of(List.of("paged message")), result.getRows());
    }

    @Test
    void executeQueryPageReturnsPlanRowsForExplainStatements() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, JdbcAgentFake.connection());

        QueryPageResult result = agent.executeQueryPage(
            "EXPLAIN SELECT 1 FROM DUAL",
            null,
            new QueryPageOptions(100, 100, 1000)
        );

        assertEquals(List.of("PLAN"), result.getColumns());
        assertEquals(List.of(List.of("row-value")), result.getRows());
        assertNull(result.getSession_id());
        assertFalse(result.getHas_more());
        assertEquals(List.of("executeQuery"), JdbcAgentFake.calls);
    }

    @Test
    void explainTargetSqlOnlyMatchesStandaloneLeadingKeyword() {
        assertEquals("SELECT 1 FROM DUAL", DamengAgent.explainTargetSql("-- comment\n explain SELECT 1 FROM DUAL;;"));
        assertNull(DamengAgent.explainTargetSql("EXPLAINER SELECT 1"));
        assertNull(DamengAgent.explainTargetSql("SELECT 'EXPLAIN' FROM DUAL"));
    }

    @Test
    void objectSourceTypesMapToDamengMetadataTypes() {
        assertEquals("VIEW", DamengAgent.damengDdlObjectType("VIEW"));
        assertEquals("MATERIALIZED_VIEW", DamengAgent.damengDdlObjectType("MATERIALIZED VIEW"));
        assertEquals("MATERIALIZED_VIEW", DamengAgent.damengDdlObjectType("MATERIALIZED_VIEW"));
        assertEquals("PROCEDURE", DamengAgent.damengDdlObjectType("PROCEDURE"));
        assertEquals("FUNCTION", DamengAgent.damengDdlObjectType("function"));
        assertEquals("SEQUENCE", DamengAgent.damengDdlObjectType("sequence"));
        assertEquals("PKG_SPEC", DamengAgent.damengDdlObjectType("package"));
        assertEquals("PKG_BODY", DamengAgent.damengDdlObjectType("package body"));
        assertEquals("PKG_BODY", DamengAgent.damengDdlObjectType("PACKAGE_BODY"));
        assertEquals("TRIGGER", DamengAgent.damengDdlObjectType("trigger"));
        assertThrows(IllegalArgumentException.class, () -> DamengAgent.damengDdlObjectType("TABLE"));
    }

    @Test
    void spatialIndexDdlPreservesDamengIndexType() {
        IndexInfo index = new IndexInfo(
            "IDX_TEST_LINESTRING",
            List.of("LINESTRING"),
            false,
            false,
            null,
            "SPATIAL",
            null,
            null
        );

        assertEquals(
            "CREATE SPATIAL INDEX \"SYSDBA\".\"IDX_TEST_LINESTRING\" ON \"SYSDBA\".\"TEST\" (\"LINESTRING\");",
            DamengAgent.indexDdl("SYSDBA", "TEST", index)
        );
    }

    @Test
    void ordinaryIndexDdlKeepsExistingSyntax() {
        IndexInfo index = new IndexInfo(
            "IDX_TEST_NAME",
            List.of("NAME"),
            false,
            false,
            null,
            "NORMAL",
            null,
            null
        );

        assertEquals(
            "CREATE INDEX \"SYSDBA\".\"IDX_TEST_NAME\" ON \"SYSDBA\".\"TEST\" (\"NAME\");",
            DamengAgent.indexDdl("SYSDBA", "TEST", index)
        );

        index.setIs_unique(true);
        assertEquals(
            "CREATE UNIQUE INDEX \"SYSDBA\".\"IDX_TEST_NAME\" ON \"SYSDBA\".\"TEST\" (\"NAME\");",
            DamengAgent.indexDdl("SYSDBA", "TEST", index)
        );
    }

    @Test
    void constrainedTableQueryPushesFilterTypeAndPagingToDameng() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedTablesQuery(
            "APP",
            new MetadataListConstraints("ord", 50, 100, List.of("TABLE", "VIEW"))
        );

        assertTrue(query.sql().contains("FROM ALL_OBJECTS o"));
        assertTrue(query.sql().contains("FROM SYS.SYSOBJECTS materialized_view"));
        assertTrue(query.sql().contains("schema_object.NAME AS OWNER"));
        assertTrue(query.sql().contains("o.OBJECT_TYPE = 'MATERIALIZED VIEW'"));
        assertTrue(query.sql().contains("mv.MVIEW_NAME IS NOT NULL"));
        assertTrue(query.sql().contains("IN (?, ?)"));
        assertTrue(query.sql().contains("UPPER(o.OBJECT_NAME) LIKE ? ESCAPE '~'"));
        assertTrue(query.sql().endsWith("LIMIT ? OFFSET ?"));
        assertEquals(List.of("APP", "TABLE", "VIEW", "%O%R%D%", 50, 100), query.args());
    }

    @Test
    void constrainedTableQueryClassifiesMaterializedViewsForAnotherOwner() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedTablesQuery(
            "REPORTING",
            new MetadataListConstraints(null, 20, null, List.of("MATERIALIZED_VIEW"))
        );

        assertTrue(query.sql().contains("MATERIALIZED_VIEW"));
        assertTrue(query.sql().contains("schema_object.ID = materialized_view.SCHID"));
        assertTrue(query.sql().contains("mv.OWNER = o.OWNER"));
        assertEquals(List.of("REPORTING", "MATERIALIZED_VIEW", 20), query.args());
    }

    @Test
    void constrainedTableOnlyQuerySkipsMaterializedViewCatalog() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedTablesQuery(
            "APP",
            new MetadataListConstraints(null, 20, null, List.of("TABLE"))
        );

        assertFalse(query.sql().contains("SYS.SYSOBJECTS materialized_view"));
        assertFalse(query.sql().contains("USER_MVIEWS"));
        assertFalse(query.sql().contains("mv.MVIEW_NAME"));
        assertTrue(query.sql().contains("o.OBJECT_TYPE IN (?)"));
        assertEquals(List.of("APP", "TABLE", 20), query.args());
    }

    @Test
    void accessibleTableQueryBulkClassifiesViewsAndPreservesPaging() {
        DamengAgent.MetadataQuery query = DamengAgent.buildAccessibleConstrainedTablesQuery(
            "REPORTING",
            new MetadataListConstraints("sales", 20, 40, List.of("VIEW", "MATERIALIZED_VIEW"))
        );

        assertTrue(query.sql().contains("FROM ALL_OBJECTS o"));
        assertTrue(query.sql().contains("FROM ALL_DEPENDENCIES"));
        assertTrue(query.sql().contains("TYPE IN ('MATERIALIZED VIEW', 'MATERIALIZED_VIEW')"));
        assertFalse(query.sql().contains("SYS.SYSOBJECTS"));
        assertFalse(query.sql().contains("USER_MVIEWS"));
        assertFalse(query.sql().contains("DBMS_METADATA.GET_DDL"));
        assertTrue(query.sql().contains("mv.MVIEW_NAME IS NOT NULL"));
        assertTrue(query.sql().contains("UPPER(o.OBJECT_NAME) LIKE ? ESCAPE '~'"));
        assertTrue(query.sql().endsWith("LIMIT ? OFFSET ?"));
        assertEquals(List.of("REPORTING", "VIEW", "MATERIALIZED_VIEW", "%S%A%L%E%S%", 20, 40), query.args());
    }

    @Test
    void constrainedObjectQueryClassifiesMaterializedViewsBeforeFiltering() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedObjectsQuery(
            "APP",
            new MetadataListConstraints(null, 20, null, List.of("VIEW", "MATERIALIZED_VIEW"))
        );

        assertTrue(query.sql().contains("FROM SYS.SYSOBJECTS materialized_view"));
        assertTrue(query.sql().contains("mv.MVIEW_NAME IS NOT NULL"));
        assertTrue(query.sql().contains("WHEN 'MATERIALIZED_VIEW' THEN 2"));
        assertEquals(List.of("APP", "VIEW", "MATERIALIZED_VIEW", 20), query.args());
    }

    @Test
    void constrainedObjectQueryPushesRoutineOnlySearchToDameng() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedObjectsQuery(
            "APP",
            new MetadataListConstraints("sync", 20, null, List.of("PROCEDURE", "FUNCTION"))
        );

        assertFalse(query.sql().contains("SYS.SYSOBJECTS materialized_view"));
        assertFalse(query.sql().contains("USER_MVIEWS"));
        assertFalse(query.sql().contains("mv.MVIEW_NAME"));
        assertTrue(query.sql().contains("o.OBJECT_TYPE IN (?, ?)"));
        assertTrue(query.sql().contains("WHEN 'PROCEDURE' THEN 3"));
        assertTrue(query.sql().endsWith("LIMIT ?"));
        assertEquals(List.of("APP", "PROCEDURE", "FUNCTION", "%S%Y%N%C%", 20), query.args());
    }

    @Test
    void constrainedObjectQueryIncludesSequencesAndPackages() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedObjectsQuery(
            "APP",
            new MetadataListConstraints(null, 20, null, List.of("SEQUENCE", "PACKAGE", "PACKAGE_BODY"))
        );

        assertFalse(query.sql().contains("SYS.SYSOBJECTS materialized_view"));
        assertTrue(query.sql().contains("o.OBJECT_TYPE IN (?, ?, ?)"));
        assertEquals(List.of("APP", "SEQUENCE", "PACKAGE", "PACKAGE BODY", 20), query.args());
    }

    @Test
    void constrainedObjectQueriesIncludeTypesAndBodies() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedObjectsQuery(
            "APP", new MetadataListConstraints(null, 20, null, List.of("TYPE", "TYPE_BODY")));
        assertTrue(query.sql().contains("o.OBJECT_TYPE IN (?, ?)"));
        assertEquals(List.of("APP", "TYPE", "TYPE BODY", 20), query.args());

        DamengAgent.MetadataQuery raw = DamengAgent.buildRawConstrainedObjectsQuery(
            "APP", new MetadataListConstraints(null, null, null, List.of("TYPE", "TYPE_BODY")));
        assertTrue(raw.sql().contains("o.OBJECT_TYPE IN (?, ?)"));
        assertEquals(List.of("APP", "TYPE", "TYPE BODY"), raw.args());
    }

    @Test
    void rawObjectQueryIncludesDamengPackageBodyCatalogType() {
        DamengAgent.MetadataQuery query = DamengAgent.buildRawConstrainedObjectsQuery(
            "APP",
            new MetadataListConstraints(null, null, null, List.of("SEQUENCE", "PACKAGE", "PACKAGE_BODY"))
        );

        assertTrue(query.sql().contains("o.OBJECT_TYPE IN (?, ?, ?)"));
        assertEquals(List.of("APP", "SEQUENCE", "PACKAGE", "PACKAGE BODY"), query.args());
    }

    @Test
    void constrainedTableQueryEscapesDamengLikeWildcardsWithSingleCharacter() {
        DamengAgent.MetadataQuery query = DamengAgent.buildConstrainedTablesQuery(
            "APP",
            new MetadataListConstraints("a_%~\\", 20, null, List.of("TABLE"))
        );

        assertTrue(query.sql().contains("UPPER(o.OBJECT_NAME) LIKE ? ESCAPE '~'"));
        assertEquals(List.of("APP", "TABLE", "%A%~_%~%%~~%\\%", 20), query.args());
    }

    @Test
    void accessibleObjectQueryBulkClassifiesViewsAndPreservesPaging() {
        DamengAgent.MetadataQuery query = DamengAgent.buildAccessibleConstrainedObjectsQuery(
            "REPORTING",
            new MetadataListConstraints("sales", 10, 30, List.of("VIEW", "MATERIALIZED_VIEW"))
        );

        assertTrue(query.sql().contains("FROM ALL_DEPENDENCIES"));
        assertTrue(query.sql().contains("TYPE IN ('MATERIALIZED VIEW', 'MATERIALIZED_VIEW')"));
        assertFalse(query.sql().contains("SYS.SYSOBJECTS"));
        assertFalse(query.sql().contains("USER_MVIEWS"));
        assertFalse(query.sql().contains("DBMS_METADATA.GET_DDL"));
        assertTrue(query.sql().contains("mv.MVIEW_NAME IS NOT NULL"));
        assertTrue(query.sql().endsWith("LIMIT ? OFFSET ?"));
        assertEquals(List.of("REPORTING", "VIEW", "MATERIALIZED_VIEW", "%S%A%L%E%S%", 10, 30), query.args());
    }

    private static Connection printMessageConnection(String printMessage, List<String> executedSql) {
        return printMessageConnection(printMessage, executedSql, new ArrayList<>());
    }

    private static Connection printMessageConnection(
        String printMessage,
        List<String> executedSql,
        List<Integer> queryTimeouts
    ) {
        return printMessageConnection(printMessage, executedSql, queryTimeouts, new ArrayList<>());
    }

    private static Connection printMessageConnection(
        String printMessage,
        List<String> executedSql,
        List<Integer> queryTimeouts,
        List<Integer> networkTimeouts
    ) {
        return statementConnection(
            printMessage,
            executedSql,
            queryTimeouts,
            networkTimeouts,
            new Object(),
            null
        );
    }

    private static Connection printMessageConnection(
        String printMessage,
        List<String> executedSql,
        Object physicalConnection,
        SQLException dbmsOutputFailure
    ) {
        return statementConnection(
            printMessage,
            executedSql,
            new ArrayList<>(),
            new ArrayList<>(),
            physicalConnection,
            dbmsOutputFailure
        );
    }

    private static Connection statementConnection(
        String printMessage,
        List<String> executedSql,
        List<Integer> queryTimeouts,
        List<Integer> networkTimeouts,
        Object physicalConnection,
        SQLException dbmsOutputFailure
    ) {
        InvocationHandler statementHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "execute":
                    String sql = (String) args[0];
                    executedSql.add(sql);
                    if (dbmsOutputFailure != null && sql.contains("DBMS_OUTPUT.ENABLE")) {
                        throw dbmsOutputFailure;
                    }
                    return false;
                case "setQueryTimeout":
                    queryTimeouts.add((Integer) args[0]);
                    return null;
                case "getPrintMsg":
                    return printMessage;
                case "getUpdateCount":
                    return -1;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        Statement statement = (Statement) Proxy.newProxyInstance(
            DamengAgentTest.class.getClassLoader(),
            new Class<?>[]{Statement.class, PrintMessageStatement.class},
            statementHandler
        );
        InvocationHandler connectionHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "createStatement":
                    return statement;
                case "getNetworkTimeout":
                    return 0;
                case "setNetworkTimeout":
                    networkTimeouts.add((Integer) args[1]);
                    return null;
                case "isWrapperFor":
                    return ((Class<?>) args[0]).getName().equals("dm.jdbc.driver.DmdbConnection");
                case "unwrap":
                    return ((Class<?>) args[0]).getName().equals("dm.jdbc.driver.DmdbConnection")
                        ? physicalConnection
                        : null;
                case "equals":
                    return unused == args[0];
                case "hashCode":
                    return System.identityHashCode(unused);
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        return (Connection) Proxy.newProxyInstance(
            DamengAgentTest.class.getClassLoader(),
            new Class<?>[]{Connection.class},
            connectionHandler
        );
    }

    private static void assertLazilyEnablesDbmsOutput(String sql) {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql));

        agent.executeQuery(sql, null, new ExecuteQueryOptions());

        assertEquals(2, executedSql.size());
        assertEquals("BEGIN DBMS_OUTPUT.ENABLE(1000000); END;", executedSql.get(0));
    }

    private static void assertDoesNotEnableDbmsOutput(String sql) {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql));

        agent.executeQuery(sql, null, new ExecuteQueryOptions());

        assertEquals(List.of(sql), executedSql);
    }

    private static void assertDbmsOutputFailureFallsBack(SQLException failure) {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql, new Object(), failure));

        assertDoesNotThrow(() -> agent.executeQuery("CALL LOG_ONLY_PROCEDURE()", null, new ExecuteQueryOptions()));
        assertDoesNotThrow(() -> agent.executeQuery("BEGIN NULL; END;", null, new ExecuteQueryOptions()));

        assertEquals(List.of(
            "BEGIN DBMS_OUTPUT.ENABLE(1000000); END;",
            "CALL LOG_ONLY_PROCEDURE()",
            "BEGIN NULL; END;"
        ), executedSql);
    }

    private static void assertDbmsOutputFailurePropagates(SQLException failure) {
        List<String> executedSql = new ArrayList<>();
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(agent, printMessageConnection(null, executedSql, new Object(), failure));

        RuntimeException error = assertThrows(
            RuntimeException.class,
            () -> agent.executeQuery("CALL LOG_ONLY_PROCEDURE()", null, new ExecuteQueryOptions())
        );

        assertSame(failure, error.getCause());
        assertEquals(List.of("BEGIN DBMS_OUTPUT.ENABLE(1000000); END;"), executedSql);
    }

    private static void setLegacyJdbcMetadata(DamengAgent agent, boolean value) {
        try {
            Field field = DamengAgent.class.getDeclaredField("legacyJdbcMetadata");
            field.setAccessible(true);
            field.set(agent, value);
        } catch (ReflectiveOperationException error) {
            throw new IllegalStateException("Unable to set legacy JDBC metadata mode", error);
        }
    }

    private static Object defaultValue(Class<?> type) {
        if (type == Boolean.TYPE) return false;
        if (type == Byte.TYPE) return (byte) 0;
        if (type == Short.TYPE) return (short) 0;
        if (type == Integer.TYPE) return 0;
        if (type == Long.TYPE) return 0L;
        if (type == Float.TYPE) return 0f;
        if (type == Double.TYPE) return 0.0d;
        if (type == Character.TYPE) return '\0';
        return null;
    }

    public interface PrintMessageStatement {
        String getPrintMsg();
    }
}

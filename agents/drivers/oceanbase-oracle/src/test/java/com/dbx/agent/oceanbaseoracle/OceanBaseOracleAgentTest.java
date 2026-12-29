package com.dbx.agent.oceanbaseoracle;

import com.dbx.agent.ColumnInfo;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.CompletionAssistantResponse;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.ExecuteQueryOptions;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.JsonRpcServer;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.dbx.agent.QueryPageOptions;
import com.dbx.agent.QueryPageResult;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLTimeoutException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

class OceanBaseOracleAgentTest {
    @Test
    void returnsDbmsOutputThroughRegularAndBoundedExecutionPaths() throws Exception {
        assertDbmsOutputExecution(false);
    }

    @Test
    void returnsDbmsOutputWhenSessionTimeoutIsRejectedAsReadOnly() throws Exception {
        assertDbmsOutputExecution(true);
    }

    private void assertDbmsOutputExecution(boolean readOnlyTimeout) throws Exception {
        String block = "BEGIN DBMS_OUTPUT.PUT_LINE('hello world'); END;";
        for (boolean paged : List.of(false, true)) {
            AtomicInteger prepareCalls = new AtomicInteger();
            AtomicInteger getLineCalls = new AtomicInteger();
            List<String> executedSql = new ArrayList<>();
            Connection[] connectionRef = new Connection[1];
            CallableStatement output = proxy(CallableStatement.class, (method, args) -> {
                if ("execute".equals(method.getName())) {
                    getLineCalls.incrementAndGet();
                    return false;
                }
                if ("getInt".equals(method.getName())) return getLineCalls.get() == 1 ? 0 : 1;
                if ("getString".equals(method.getName())) return "hello world";
                return defaultValue(method.getReturnType());
            });
            Statement statement = proxy(Statement.class, (method, args) -> {
                if ("execute".equals(method.getName())) {
                    executedSql.add(String.valueOf(args[0]));
                    if (readOnlyTimeout && String.valueOf(args[0]).startsWith("ALTER SESSION SET ob_query_timeout")) {
                        throw new SQLException("read only", "25006");
                    }
                    return false;
                }
                if ("getConnection".equals(method.getName())) return connectionRef[0];
                if ("getUpdateCount".equals(method.getName())) return -1;
                if ("getWarnings".equals(method.getName())) return null;
                return defaultValue(method.getReturnType());
            });
            Connection connection = proxy(Connection.class, (method, args) -> {
                if ("createStatement".equals(method.getName())) return statement;
                if ("prepareCall".equals(method.getName())) {
                    prepareCalls.incrementAndGet();
                    return output;
                }
                return defaultValue(method.getReturnType());
            });
            connectionRef[0] = connection;
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, connection);

            List<String> columns;
            List<List<Object>> rows;
            if (paged) {
                QueryPageResult result = agent.executeQueryPage(block, null, new QueryPageOptions());
                columns = result.getColumns();
                rows = result.getRows();
            } else {
                QueryResult result = agent.executeQuery(block, null, new ExecuteQueryOptions());
                columns = result.getColumns();
                rows = result.getRows();
            }

            Assertions.assertEquals(List.of("Message"), columns);
            Assertions.assertEquals(List.of(List.of("hello world")), rows);
            Assertions.assertEquals(1, prepareCalls.get());
            Assertions.assertEquals(2, getLineCalls.get());
            Assertions.assertEquals(1, executedSql.stream().filter(block::equals).count());
            Assertions.assertTrue(executedSql.contains("BEGIN DBMS_OUTPUT.DISABLE; DBMS_OUTPUT.ENABLE(NULL); END;"));
            Assertions.assertTrue(executedSql.indexOf("BEGIN DBMS_OUTPUT.DISABLE; DBMS_OUTPUT.ENABLE(NULL); END;")
                > executedSql.indexOf("ALTER SESSION SET ob_query_timeout"));
            Assertions.assertEquals("BEGIN DBMS_OUTPUT.DISABLE; END;", executedSql.get(executedSql.size() - 1));

            if (paged) {
                agent.executeQueryPage("SELECT 1 FROM DUAL", null, new QueryPageOptions());
            } else {
                agent.executeQuery("SELECT 1 FROM DUAL", null, new ExecuteQueryOptions());
            }
            Assertions.assertEquals(1, prepareCalls.get(), "ordinary SQL must not read DBMS_OUTPUT");
        }
    }

    @Test
    void doesNotInstallDbmsOutputReaderForOrdinaryStatements() throws Exception {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Method readerMethod = OceanBaseOracleAgent.class.getDeclaredMethod("statementMessageReader");
        readerMethod.setAccessible(true);

        Assertions.assertSame(
            com.dbx.agent.JdbcExecutor.StatementMessageReader.NONE,
            readerMethod.invoke(agent)
        );
    }

    @Test
    void recognizesLabeledAnonymousBlocksForDbmsOutput() throws Exception {
        Method classify = OceanBaseOracleAgent.class.getDeclaredMethod("isDbmsOutputStatement", String.class);
        classify.setAccessible(true);

        Assertions.assertEquals(true, classify.invoke(null, "<<output_block>> BEGIN DBMS_OUTPUT.PUT_LINE('x'); END;"));
        Assertions.assertEquals(true, classify.invoke(null, "{call app.print_output() }"));
        Assertions.assertEquals(true, classify.invoke(null, "{ ? = call app.get_output() }"));
        Assertions.assertEquals(false, classify.invoke(null, "SELECT 1 FROM DUAL"));
    }

    @Test
    void continuesWhenOceanBaseReportsDbmsOutputAsUndeclared() throws Exception {
        String block = "BEGIN NULL; END;";
        AtomicInteger userStatementCalls = new AtomicInteger();
        AtomicInteger closedConnections = new AtomicInteger();
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                String sql = String.valueOf(args[0]);
                if (sql.startsWith("BEGIN DBMS_OUTPUT.DISABLE")) {
                    throw new SQLException("PLS-00201: identifier 'DBMS_OUTPUT' must be declared", "42000", 5543);
                }
                if (block.equals(sql)) userStatementCalls.incrementAndGet();
                return false;
            }
            if ("getUpdateCount".equals(method.getName())) return -1;
            if ("getWarnings".equals(method.getName())) return null;
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            if ("close".equals(method.getName())) {
                closedConnections.incrementAndGet();
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);

        QueryResult result = agent.executeQuery(block, null, new ExecuteQueryOptions());

        Assertions.assertEquals(1, userStatementCalls.get());
        Assertions.assertEquals(0, closedConnections.get());
        Assertions.assertEquals(List.of("Message"), result.getColumns());
        Assertions.assertTrue(result.getRows().stream().flatMap(List::stream)
            .anyMatch(value -> String.valueOf(value).contains("could not be enabled")));
    }

    @Test
    void doesNotExecuteUserSqlAfterDbmsOutputSetupTimeout() throws Exception {
        String block = "BEGIN DBMS_OUTPUT.PUT_LINE('hello world'); END;";
        AtomicInteger userStatementCalls = new AtomicInteger();
        AtomicInteger closedConnections = new AtomicInteger();
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                String sql = String.valueOf(args[0]);
                if (block.equals(sql)) userStatementCalls.incrementAndGet();
                if (sql.startsWith("ALTER SESSION SET ob_query_timeout")) return false;
                throw new SQLTimeoutException("setup timed out", "HYT00");
            }
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            if ("close".equals(method.getName())) {
                closedConnections.incrementAndGet();
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);

        Assertions.assertThrows(RuntimeException.class,
            () -> agent.executeQuery(block, null, new ExecuteQueryOptions()));

        Assertions.assertEquals(0, userStatementCalls.get());
        Assertions.assertEquals(1, closedConnections.get());
    }

    @Test
    void doesNotReportTruncationWhenOutputEndsExactlyAtLimits() throws Exception {
        assertOutputLimit(List.of());
        assertOutputLimit(java.util.Collections.nCopies(256, "x"));
        assertOutputLimit(List.of("x".repeat(32_767), "x".repeat(32_767), "x".repeat(2)));
    }

    @Test
    void doesNotSplitSupplementaryUnicodeWhenTruncatingOutput() throws Exception {
        List<String> messages = readOutputLines(List.of("x".repeat(65_535), "😀"));

        Assertions.assertEquals(65_535, messages.get(0).length());
        Assertions.assertFalse(messages.get(0).contains("\uD800"));
        Assertions.assertEquals("", messages.get(1));
        Assertions.assertTrue(messages.get(2).contains("truncated"));
    }

    @Test
    void reportsTruncationOnlyWhenAnotherLineExistsPastLineLimit() throws Exception {
        List<String> outputLines = new ArrayList<>(java.util.Collections.nCopies(257, "x"));
        AtomicInteger callCount = new AtomicInteger();
        Connection[] connectionRef = new Connection[1];
        CallableStatement output = proxy(CallableStatement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                callCount.incrementAndGet();
                return false;
            }
            if ("getInt".equals(method.getName())) return callCount.get() <= outputLines.size() ? 0 : 1;
            if ("getString".equals(method.getName())) return outputLines.get(callCount.get() - 1);
            return defaultValue(method.getReturnType());
        });
        Statement statement = proxy(Statement.class, (method, args) ->
            "getConnection".equals(method.getName()) ? connectionRef[0] : defaultValue(method.getReturnType()));
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("prepareCall".equals(method.getName())) return output;
            if ("createStatement".equals(method.getName())) return proxy(Statement.class, (m, a) -> defaultValue(m.getReturnType()));
            return defaultValue(method.getReturnType());
        });
        connectionRef[0] = connection;
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        setField(agent, "captureDbmsOutput", true);
        setField(agent, "dbmsOutputEnabled", true);
        Method readerMethod = OceanBaseOracleAgent.class.getDeclaredMethod("statementMessageReader");
        readerMethod.setAccessible(true);

        @SuppressWarnings("unchecked")
        List<String> messages = ((com.dbx.agent.JdbcExecutor.StatementMessageReader) readerMethod.invoke(agent)).read(statement);

        Assertions.assertEquals(257, callCount.get());
        Assertions.assertEquals(257, messages.size());
        Assertions.assertEquals("DBMS_OUTPUT truncated at the output limit", messages.get(256));
    }

    private static void assertOutputLimit(List<String> outputLines) throws Exception {
        List<String> messages = readOutputLines(outputLines);
        Assertions.assertEquals(outputLines, messages);
        Assertions.assertFalse(messages.stream().anyMatch(message -> message.contains("truncated")));
    }

    private static List<String> readOutputLines(List<String> outputLines) throws Exception {
        AtomicInteger callCount = new AtomicInteger();
        Connection[] connectionRef = new Connection[1];
        CallableStatement output = proxy(CallableStatement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                callCount.incrementAndGet();
                return false;
            }
            if ("getInt".equals(method.getName())) return callCount.get() <= outputLines.size() ? 0 : 1;
            if ("getString".equals(method.getName())) return outputLines.get(callCount.get() - 1);
            return defaultValue(method.getReturnType());
        });
        Statement statement = proxy(Statement.class, (method, args) ->
            "getConnection".equals(method.getName()) ? connectionRef[0] : defaultValue(method.getReturnType()));
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("prepareCall".equals(method.getName())) return output;
            if ("createStatement".equals(method.getName())) return proxy(Statement.class, (m, a) -> defaultValue(m.getReturnType()));
            return defaultValue(method.getReturnType());
        });
        connectionRef[0] = connection;
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        setField(agent, "captureDbmsOutput", true);
        setField(agent, "dbmsOutputEnabled", true);
        Method readerMethod = OceanBaseOracleAgent.class.getDeclaredMethod("statementMessageReader");
        readerMethod.setAccessible(true);

        @SuppressWarnings("unchecked")
        List<String> messages = ((com.dbx.agent.JdbcExecutor.StatementMessageReader) readerMethod.invoke(agent)).read(statement);

        int characters = outputLines.stream().mapToInt(String::length).sum();
        int expectedCalls = outputLines.size() > 256 || characters > 65_536
            ? Math.min(outputLines.size(), 256)
            : outputLines.size() + 1;
        Assertions.assertEquals(expectedCalls, callCount.get());
        return messages;
    }

    @Test
    void discardsConnectionWhenDbmsOutputCleanupFails() throws Exception {
        String block = "BEGIN DBMS_OUTPUT.PUT_LINE('hello world'); END;";
        AtomicInteger outputSetupCalls = new AtomicInteger();
        AtomicInteger userStatementCalls = new AtomicInteger();
        AtomicInteger closedConnections = new AtomicInteger();
        Connection[] connectionRef = new Connection[1];
        CallableStatement output = proxy(CallableStatement.class, (method, args) -> {
            if ("execute".equals(method.getName())) throw new SQLException("GET_LINE failed");
            return defaultValue(method.getReturnType());
        });
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                String sql = String.valueOf(args[0]);
                if (sql.startsWith("BEGIN DBMS_OUTPUT.DISABLE")) {
                    if (outputSetupCalls.incrementAndGet() > 1) throw new SQLException("cleanup failed");
                }
                if (block.equals(sql)) userStatementCalls.incrementAndGet();
                return false;
            }
            if ("getConnection".equals(method.getName())) return connectionRef[0];
            if ("getUpdateCount".equals(method.getName())) return -1;
            if ("getWarnings".equals(method.getName())) return null;
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            if ("prepareCall".equals(method.getName())) return output;
            if ("close".equals(method.getName())) {
                closedConnections.incrementAndGet();
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        connectionRef[0] = connection;
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);

        QueryResult result = agent.executeQuery(block, null, new ExecuteQueryOptions());

        Assertions.assertEquals(List.of("Message"), result.getColumns());
        Assertions.assertTrue(result.getRows().stream().flatMap(List::stream)
            .anyMatch(value -> String.valueOf(value).contains("DBMS_OUTPUT cleanup failed")));
        Assertions.assertEquals(1, closedConnections.get(), "a connection with unknown DBMS_OUTPUT state must be discarded");
        Assertions.assertEquals(2, outputSetupCalls.get(), "one initial enable and one failed reset are expected");
        Assertions.assertEquals(1, userStatementCalls.get(), "cleanup failure must not retry the user statement");
    }

    @Test
    void cleansDbmsOutputWhenPagedPlsqlReturnsAResultSet() throws Exception {
        String block = "BEGIN OPEN :cursor FOR SELECT 1 FROM DUAL; END;";
        List<String> executedSql = new ArrayList<>();
        int[] row = {-1};
        AtomicInteger outputCalls = new AtomicInteger();
        ResultSetMetaData meta = proxy(ResultSetMetaData.class, (method, args) -> {
            if ("getColumnCount".equals(method.getName())) return 1;
            if ("getColumnLabel".equals(method.getName())) return "N";
            if ("getColumnType".equals(method.getName())) return Types.INTEGER;
            if ("getColumnTypeName".equals(method.getName())) return "NUMBER";
            return defaultValue(method.getReturnType());
        });
        ResultSet cursor = proxy(ResultSet.class, (method, args) -> {
            if ("next".equals(method.getName())) return ++row[0] == 0;
            if ("getMetaData".equals(method.getName())) return meta;
            if ("getObject".equals(method.getName()) || "getInt".equals(method.getName())) return 1;
            return defaultValue(method.getReturnType());
        });
        CallableStatement output = proxy(CallableStatement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                outputCalls.incrementAndGet();
                return false;
            }
            if ("getInt".equals(method.getName())) return outputCalls.get() == 1 ? 0 : 1;
            if ("getString".equals(method.getName())) return "cursor output";
            return defaultValue(method.getReturnType());
        });
        Connection[] connectionRef = new Connection[1];
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                String sql = String.valueOf(args[0]);
                executedSql.add(sql);
                return block.equals(sql);
            }
            if ("getResultSet".equals(method.getName())) return cursor;
            if ("getConnection".equals(method.getName())) return connectionRef[0];
            if ("getUpdateCount".equals(method.getName())) return -1;
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            if ("prepareCall".equals(method.getName())) return output;
            return defaultValue(method.getReturnType());
        });
        connectionRef[0] = connection;
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);

        QueryPageOptions options = new QueryPageOptions(10, null, 10, 0);
        options.setMaxPageBytes(350);
        QueryPageResult result = agent.executeQueryPage(block, null, options);

        Assertions.assertEquals(List.of("N"), result.getColumns());
        Assertions.assertEquals(List.of(List.of(1)), result.getRows());
        Assertions.assertTrue(result.getMessages().stream().anyMatch(message -> "cursor output".equals(message.get("message"))));
        Assertions.assertEquals(2, outputCalls.get());
        Assertions.assertTrue(executedSql.contains("BEGIN DBMS_OUTPUT.DISABLE; END;"),
            "closing the completed result-set session must disable DBMS_OUTPUT");
    }

    @Test
    void buildsOceanBaseJdbcUrl() {
        ConnectParams params = new ConnectParams();
        params.setHost("oceanbase.example.com");
        params.setPort(0);
        params.setDatabase("sys");

        Assertions.assertEquals(
            "jdbc:oceanbase://oceanbase.example.com:2883/sys?compatibleOjdbcVersion=8",
            OceanBaseOracleAgent.buildUrl(params)
        );
    }

    @Test
    void appendsQueryParametersToJdbcUrl() {
        ConnectParams params = new ConnectParams();
        params.setHost("oceanbase.example.com");
        params.setPort(2881);
        params.setDatabase("sys");
        params.setUrl_params("useSSL=false");

        Assertions.assertEquals(
            "jdbc:oceanbase://oceanbase.example.com:2881/sys?useSSL=false&compatibleOjdbcVersion=8",
            OceanBaseOracleAgent.buildUrl(params)
        );
    }

    @Test
    void keepsExplicitCompatibleOjdbcVersion() {
        ConnectParams params = new ConnectParams();
        params.setHost("oceanbase.example.com");
        params.setPort(2881);
        params.setDatabase("sys");
        params.setUrl_params("compatibleOjdbcVersion=6&useSSL=false");

        Assertions.assertEquals(
            "jdbc:oceanbase://oceanbase.example.com:2881/sys?compatibleOjdbcVersion=6&useSSL=false",
            OceanBaseOracleAgent.buildUrl(params)
        );
    }

    @Test
    void schemaListingReturnsEveryNonBlankUserWithoutHardSystemExclusions() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, schemaConnection(sql, resultSet(
            new String[]{"USERNAME"},
            new Object[][]{
                {"SYS"},
                {null},
                {"   "},
                {"APEX_240100"},
                {"APP$USER"},
                {"REPORTING"}
            }
        )));

        Assertions.assertEquals(
            List.of("SYS", "APEX_240100", "APP$USER", "REPORTING"),
            agent.listSchemas()
        );
        String schemaSql = sql.get(0).toUpperCase(Locale.ROOT);
        Assertions.assertTrue(schemaSql.contains("FROM ALL_USERS"), schemaSql);
        Assertions.assertTrue(schemaSql.contains("USERNAME IS NOT NULL"), schemaSql);
        Assertions.assertFalse(schemaSql.contains("NOT IN"), schemaSql);
        Assertions.assertFalse(schemaSql.contains("USERNAME NOT LIKE"), schemaSql);
        Assertions.assertTrue(schemaSql.contains("CURRENT_SCHEMA') THEN 0"), schemaSql);
        Assertions.assertTrue(schemaSql.contains("SESSION_USER') THEN 1"), schemaSql);
        Assertions.assertTrue(schemaSql.endsWith("ELSE 2\nEND, USERNAME"), schemaSql);
    }

    @Test
    void appendsCompatibleOjdbcVersionToCustomJdbcUrl() {
        ConnectParams params = new ConnectParams();
        params.setConnection_string("jdbc:oceanbase://custom-host:2881/sys?useSSL=false");

        Assertions.assertEquals(
            "jdbc:oceanbase://custom-host:2881/sys?useSSL=false&compatibleOjdbcVersion=8",
            OceanBaseOracleAgent.buildUrl(params)
        );
    }

    @Test
    void convertsQueryTimeoutToOceanBaseSessionMicroseconds() {
        Assertions.assertEquals(
            "ALTER SESSION SET ob_query_timeout = 300000000",
            OceanBaseOracleAgent.queryTimeoutSql(300)
        );
        Assertions.assertEquals(
            "ALTER SESSION SET ob_query_timeout = 3216672000000000",
            OceanBaseOracleAgent.queryTimeoutSql(0)
        );
        Assertions.assertEquals(
            "ALTER SESSION SET ob_query_timeout = 2147483647000000",
            OceanBaseOracleAgent.queryTimeoutSql(Integer.MAX_VALUE)
        );
    }

    @Test
    void rejectsNegativeQueryTimeout() {
        Assertions.assertThrows(IllegalArgumentException.class, () -> OceanBaseOracleAgent.queryTimeoutSql(-1));
    }

    @ParameterizedTest
    @CsvSource({"10, 1000, false", "1, 1000, false", "1, 1, true", "2, 2, false"})
    void returnsCursorRowsWithoutAdditionalAuditQueries(int pageSize, int maxRows, boolean truncated) {
        List<Integer> auditLimits = new ArrayList<>();
        List<String> auditSql = new ArrayList<>();
        Connection auditConnection = auditTimingConnection(1, 2, false, auditSql, new ArrayList<>(), auditLimits);
        int[] row = {-1};
        int[] queryLimit = {0};
        int[] queryFetchSize = {0};
        boolean[] queryStarted = {false};
        boolean[] resultClosed = {false};
        boolean[] statementClosed = {false};
        ResultSetMetaData meta = proxy(ResultSetMetaData.class, (method, args) -> {
            if ("getColumnCount".equals(method.getName())) return 1;
            if ("getColumnLabel".equals(method.getName())) return "N";
            if ("getColumnType".equals(method.getName())) return Types.INTEGER;
            if ("getColumnTypeName".equals(method.getName())) return "NUMBER";
            return defaultValue(method.getReturnType());
        });
        ResultSet cursor = proxy(ResultSet.class, (method, args) -> {
            if ("next".equals(method.getName())) return ++row[0] < 2;
            if ("getMetaData".equals(method.getName())) return meta;
            if ("getObject".equals(method.getName()) || "getInt".equals(method.getName())) return row[0] + 1;
            if ("close".equals(method.getName())) resultClosed[0] = true;
            return defaultValue(method.getReturnType());
        });
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("setMaxRows".equals(method.getName())) queryLimit[0] = (Integer) args[0];
            if ("setFetchSize".equals(method.getName())) queryFetchSize[0] = (Integer) args[0];
            if ("execute".equals(method.getName())) {
                queryStarted[0] = !String.valueOf(args[0]).startsWith("ALTER SESSION");
                statementClosed[0] = false;
                return queryStarted[0];
            }
            if ("getResultSet".equals(method.getName())) return cursor;
            if ("close".equals(method.getName())) statementClosed[0] = true;
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                if (!queryStarted[0]) return statement;
                Assertions.assertTrue(resultClosed[0] && statementClosed[0], "close the cursor before reading its trace");
                return auditConnection.createStatement();
            }
            if ("prepareStatement".equals(method.getName())) return auditConnection.prepareStatement((String) args[0]);
            return defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);
        QueryPageResult result = agent.executeQueryPage("SELECT N FROM T", null, new QueryPageOptions(pageSize, null, maxRows, 5));
        List<List<Object>> rows = new ArrayList<>(result.getRows());
        if (result.getHas_more()) {
            Assertions.assertNull(result.getServer_execute_time_us());
            Assertions.assertTrue(auditSql.isEmpty(), "do not sample an open cursor");
            result = agent.fetchQueryPage(result.getSession_id(), pageSize);
            rows.addAll(result.getRows());
        }
        Assertions.assertFalse(result.getHas_more());
        Assertions.assertEquals(truncated, result.getTruncated());
        Assertions.assertEquals(truncated ? List.of(List.of(1)) : List.of(List.of(1), List.of(2)), rows);
        Assertions.assertEquals(maxRows + 1, queryLimit[0]);
        Assertions.assertTrue(queryFetchSize[0] > 0);
        Assertions.assertTrue(auditSql.isEmpty(), "completed queries must not read trace or audit records");
        Assertions.assertTrue(auditLimits.isEmpty());
        Assertions.assertNull(result.getServer_execute_time_us());
    }

    @Test
    void finishesCursorWithoutCreatingDiagnosticStatements() {
        int[] row = {-1};
        ResultSetMetaData meta = proxy(ResultSetMetaData.class, (method, args) -> {
            if ("getColumnCount".equals(method.getName())) return 1;
            if ("getColumnLabel".equals(method.getName())) return "N";
            if ("getColumnType".equals(method.getName())) return Types.INTEGER;
            if ("getColumnTypeName".equals(method.getName())) return "NUMBER";
            return defaultValue(method.getReturnType());
        });
        ResultSet cursor = proxy(ResultSet.class, (method, args) -> {
            if ("next".equals(method.getName())) return ++row[0] < 2;
            if ("getMetaData".equals(method.getName())) return meta;
            if ("getObject".equals(method.getName()) || "getInt".equals(method.getName())) return row[0] + 1;
            return defaultValue(method.getReturnType());
        });
        int[] statementsCreated = {0};
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) return !String.valueOf(args[0]).startsWith("ALTER SESSION");
            if ("getResultSet".equals(method.getName())) return cursor;
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                statementsCreated[0]++;
                return statement;
            }
            if ("isClosed".equals(method.getName())) return false;
            return defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, connection);
        QueryPageResult first = agent.executeQueryPage("SELECT N FROM T", null, new QueryPageOptions(1, null, 10, 5));
        Assertions.assertTrue(first.getHas_more());
        Assertions.assertEquals(2, statementsCreated[0]);


        QueryPageResult last = agent.fetchQueryPage(first.getSession_id(), 1);
        Assertions.assertFalse(last.getHas_more());
        Assertions.assertNull(last.getServer_execute_time_us());
        Assertions.assertEquals(2, statementsCreated[0], "no diagnostic query may run when the cursor finishes");
    }

    @Test
    void treatsZeroQueryTimeoutAsUnlimitedForOceanBaseSession() {
        List<String> sql = new ArrayList<>();
        List<Integer> queryTimeouts = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Connection connection = executionConnection(sql, queryTimeouts, List.of());
        TestSupport.setPrivateConnection(agent, connection);

        agent.executeQuery("INSERT INTO ITEMS (ID) VALUES (1)", null, new ExecuteQueryOptions(10, null, 0));

        Assertions.assertEquals(List.of(
            "ALTER SESSION SET ob_query_timeout = 3216672000000000",
            "INSERT INTO ITEMS (ID) VALUES (1)"
        ), sql);
        Assertions.assertEquals(List.of(), queryTimeouts);
    }

    @Test
    void supportsCommitAndRollbackForInteractiveTransactions() {
        List<String> calls = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, transactionConnection(calls));

        agent.beginManualTransaction(null);
        Assertions.assertEquals(List.of("setAutoCommit:false"), calls);
        agent.commitManualTransaction();
        Assertions.assertEquals(List.of("setAutoCommit:false", "commit", "setAutoCommit:true"), calls);

        agent.beginManualTransaction(null);
        agent.rollbackManualTransaction();
        Assertions.assertEquals(
            List.of("setAutoCommit:false", "commit", "setAutoCommit:true", "setAutoCommit:false", "rollback", "setAutoCommit:true"),
            calls
        );
    }

    @Test
    void failedCommitKeepsTransactionOpenSoItCanBeRolledBack() throws SQLException {
        List<String> calls = new ArrayList<>();
        boolean[] failCommit = {true};
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Connection connection = transactionConnection(calls, failCommit);
        TestSupport.setPrivateConnection(agent, connection);

        agent.beginManualTransaction(null);
        Assertions.assertThrows(RuntimeException.class, agent::commitManualTransaction);
        Assertions.assertFalse(connection.getAutoCommit());

        failCommit[0] = false;
        Assertions.assertDoesNotThrow(agent::rollbackManualTransaction);
        Assertions.assertTrue(connection.getAutoCommit());
        Assertions.assertEquals(
            List.of("setAutoCommit:false", "commit", "rollback", "setAutoCommit:true"),
            calls
        );
    }

    @Test
    void byteBoundedQueryPagesUseThePreparedCursor() {
        List<String> values = List.of("a".repeat(20), "b".repeat(200), "c".repeat(20), "d".repeat(20));
        AtomicInteger row = new AtomicInteger(-1);
        AtomicInteger prepared = new AtomicInteger();
        ResultSetMetaData metadata = proxy(ResultSetMetaData.class, (method, args) -> switch (method.getName()) {
            case "getColumnCount" -> 1;
            case "getColumnLabel", "getColumnName" -> "PAYLOAD";
            case "getColumnType" -> Types.VARCHAR;
            case "getColumnTypeName" -> "VARCHAR2";
            default -> defaultValue(method.getReturnType());
        });
        ResultSet result = proxy(ResultSet.class, (method, args) -> switch (method.getName()) {
            case "getMetaData" -> metadata;
            case "next" -> row.incrementAndGet() < values.size();
            case "getString" -> values.get(row.get());
            default -> defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedExecutionConnection(sql -> {
            Assertions.assertEquals("SELECT PAYLOAD FROM ITEMS", sql);
            prepared.incrementAndGet();
            return proxy(PreparedStatement.class, (method, args) -> switch (method.getName()) {
                case "execute" -> true;
                case "getResultSet" -> result;
                default -> defaultValue(method.getReturnType());
            });
        }));
        var options = new QueryPageOptions(10, 10, 10);
        options.setMaxPageBytes(350);
        QueryPageResult page = agent.executeQueryPage("SELECT PAYLOAD FROM ITEMS", null, options);
        Assertions.assertEquals(1, prepared.get());
        Assertions.assertEquals(List.of(List.of(values.get(0))), page.getRows());
        Assertions.assertTrue(page.getHas_more());
        page = agent.fetchQueryPage(page.getSession_id(), 10);
        Assertions.assertEquals(List.of(List.of(values.get(1))), page.getRows());
        Assertions.assertTrue(page.getHas_more());
        page = agent.fetchQueryPage(page.getSession_id(), 10);
        Assertions.assertEquals(List.of(List.of(values.get(2)), List.of(values.get(3))), page.getRows());
        Assertions.assertFalse(page.getHas_more());
    }

    @Test
    void byteBoundedWithSelectUsesThePreparedCursor() {
        AtomicInteger prepared = new AtomicInteger();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedExecutionConnection(sql -> {
            prepared.incrementAndGet();
            return proxy(PreparedStatement.class, (method, args) -> switch (method.getName()) {
                case "execute" -> false;
                case "getUpdateCount" -> -1;
                default -> defaultValue(method.getReturnType());
            });
        }));
        QueryPageOptions options = new QueryPageOptions(10, 10, 10);
        options.setMaxPageBytes(350);
        agent.executeQueryPage("WITH items AS (SELECT 1 FROM DUAL) SELECT * FROM items", null, options);
        Assertions.assertEquals(1, prepared.get());
    }

    @ParameterizedTest
    @CsvSource({"12, 1000, 640", "12, 4000, 174", "12, 16000, 0", "12, 0, 0", "2005, 1000, 0"})
    void byteBoundedQueryIncreasesFetchOnlyForKnownWidths(int type, int width, int expected) {
        AtomicInteger adjusted = new AtomicInteger();
        ResultSetMetaData metadata = proxy(ResultSetMetaData.class, (method, args) -> switch (method.getName()) {
            case "getColumnCount" -> 1;
            case "getColumnLabel", "getColumnName" -> "PAYLOAD";
            case "getColumnType" -> type;
            case "getColumnDisplaySize" -> width;
            default -> defaultValue(method.getReturnType());
        });
        ResultSet result = proxy(ResultSet.class, (method, args) -> switch (method.getName()) {
            case "getMetaData" -> metadata;
            case "getFetchSize" -> 64;
            case "setFetchSize" -> { adjusted.set((int) args[0]); yield null; }
            default -> defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedExecutionConnection(sql ->
            proxy(PreparedStatement.class, (method, args) -> switch (method.getName()) {
                case "execute" -> true;
                case "getResultSet" -> result;
                default -> defaultValue(method.getReturnType());
            })));
        QueryPageOptions options = new QueryPageOptions(10000, 64, Integer.MAX_VALUE);
        options.setMaxPageBytes(8 * 1024 * 1024);
        agent.executeQueryPage("SELECT PAYLOAD FROM ITEMS", null, options);
        Assertions.assertEquals(expected, adjusted.get());
    }

    @Test
    void byteBoundedTablePagesPreserveLookaheadAndOversizedRows() {
        List<String> values = List.of("a".repeat(20), "b".repeat(200), "c".repeat(20), "d".repeat(20));
        AtomicInteger row = new AtomicInteger(-1);
        ResultSetMetaData metadata = proxy(ResultSetMetaData.class, (method, args) -> switch (method.getName()) {
            case "getColumnCount" -> 1;
            case "getColumnLabel", "getColumnName" -> "PAYLOAD";
            case "getColumnType" -> Types.VARCHAR;
            case "getColumnTypeName" -> "VARCHAR2";
            default -> defaultValue(method.getReturnType());
        });
        ResultSet result = proxy(ResultSet.class, (method, args) -> switch (method.getName()) {
            case "getMetaData" -> metadata;
            case "next" -> row.incrementAndGet() < values.size();
            case "getString" -> values.get(row.get());
            default -> defaultValue(method.getReturnType());
        });
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedExecutionConnection(sql ->
            proxy(PreparedStatement.class, (method, args) -> switch (method.getName()) {
                case "execute" -> true;
                case "getResultSet" -> result;
                default -> defaultValue(method.getReturnType());
            })));
        var options = new QueryPageOptions(10, 10, 10);
        options.setMaxPageBytes(350);
        QueryPageResult page = agent.startTableRead("SELECT PAYLOAD FROM ITEMS", null, options);
        Assertions.assertEquals(List.of(List.of(values.get(0))), page.getRows());
        Assertions.assertTrue(page.getHas_more());
        page = agent.fetchTableReadPage(page.getSession_id(), 10);
        Assertions.assertEquals(List.of(List.of(values.get(1))), page.getRows());
        Assertions.assertTrue(page.getHas_more());
        page = agent.fetchTableReadPage(page.getSession_id(), 10);
        Assertions.assertEquals(List.of(List.of(values.get(2)), List.of(values.get(3))), page.getRows());
        Assertions.assertFalse(page.getHas_more());
    }

    @Test
    void synchronizesSessionTimeoutForEveryQueryEntryPoint() {
        List<String> sql = new ArrayList<>();
        List<Integer> queryTimeouts = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Connection connection = executionConnection(sql, queryTimeouts, List.of());
        TestSupport.setPrivateConnection(agent, connection);

        agent.executeQuery("SELECT 1 FROM DUAL", null, new ExecuteQueryOptions(10, null, 12));
        agent.executeQueryPage("SELECT 2 FROM DUAL", null, new QueryPageOptions(10, null, 10, 13));
        agent.startTableRead("SELECT 3 FROM DUAL", null, new QueryPageOptions(10, null, 10, 14));
        Assertions.assertDoesNotThrow(() -> agent.beforePooledConnectionReturn(connection));

        Assertions.assertEquals(List.of(
            "ALTER SESSION SET ob_query_timeout = 12000000",
            "SELECT 1 FROM DUAL",
            "ALTER SESSION SET ob_query_timeout = 13000000",
            "SELECT 2 FROM DUAL",
            "ALTER SESSION SET ob_query_timeout = 14000000",
            "SELECT 3 FROM DUAL",
            "ALTER SESSION SET ob_query_timeout = 3216672000000000"
        ), sql);
        Assertions.assertEquals(List.of(12, 13, 14), queryTimeouts);
    }

    @Test
    void executesEveryQueryEntryPointWhenSessionTimeoutIsRejectedAsReadOnly() {
        SQLException sqlStateError = new SQLException("wrapped");
        sqlStateError.setNextException(new SQLException("read only", "25006"));
        SQLException vendorError = new SQLException("wrapped", new SQLException("read only", null, 1456));
        SQLException messageError = new SQLException("wrapped", new SQLException(
            "(conn=1) OBE-01456: may not perform insert/delete/update operation inside a READ ONLY transaction"
        ));
        List<String> sql = new ArrayList<>();
        List<Integer> queryTimeouts = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Connection connection = executionConnection(
            sql,
            queryTimeouts,
            List.of(sqlStateError, vendorError, messageError)
        );
        TestSupport.setPrivateConnection(agent, connection);

        agent.executeQuery("SELECT 1 FROM DUAL", null, new ExecuteQueryOptions(10, null, 12));
        agent.executeQueryPage("SELECT 2 FROM DUAL", null, new QueryPageOptions(10, null, 10, 13));
        agent.startTableRead("SELECT 3 FROM DUAL", null, new QueryPageOptions(10, null, 10, 14));
        Assertions.assertDoesNotThrow(() -> agent.beforePooledConnectionReturn(connection));

        Assertions.assertEquals(List.of(
            "ALTER SESSION SET ob_query_timeout = 12000000",
            "SELECT 1 FROM DUAL",
            "ALTER SESSION SET ob_query_timeout = 13000000",
            "SELECT 2 FROM DUAL",
            "ALTER SESSION SET ob_query_timeout = 14000000",
            "SELECT 3 FROM DUAL"
        ), sql);
        Assertions.assertEquals(List.of(12, 13, 14), queryTimeouts);
    }

    @Test
    void rejectsUnrelatedSessionTimeoutErrorsBeforeExecutingQuery() {
        SQLException alterError = new SQLException("insufficient privileges", "42000", 1031);
        List<String> sql = new ArrayList<>();
        List<Integer> queryTimeouts = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, executionConnection(sql, queryTimeouts, List.of(alterError)));

        RuntimeException error = Assertions.assertThrows(
            RuntimeException.class,
            () -> agent.executeQuery("SELECT 1 FROM DUAL", null, new ExecuteQueryOptions(10, null, 12))
        );

        Assertions.assertSame(alterError, error.getCause());
        Assertions.assertEquals(List.of("ALTER SESSION SET ob_query_timeout = 12000000"), sql);
        Assertions.assertTrue(queryTimeouts.isEmpty());
    }

    @Test
    void readsBlobValuesAsHexWithoutStringConversion() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, queryConnection(blobResultSet()));

        QueryResult result = agent.executeQuery(
            "SELECT PAYLOAD, EMPTY_PAYLOAD, DESCRIPTION FROM DOCUMENTS",
            null,
            new ExecuteQueryOptions(10, null, 5)
        );

        Assertions.assertEquals(List.of("PAYLOAD", "EMPTY_PAYLOAD", "DESCRIPTION"), result.getColumns());
        Assertions.assertEquals(
            List.of(Arrays.asList("0x012aff", null, "plain text")),
            result.getRows()
        );
    }

    @Test
    void constrainedListTablesUsesOceanBaseOracleMetadataSql() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"OBJECT_NAME", "TABLE_TYPE", "COMMENTS"},
            new Object[][]{
                {"USER_SETTINGS", "TABLE", null}
            }
        )));

        List<TableInfo> tables = agent.listTables(
            "APP",
            new MetadataListConstraints("user", 1, 1, List.of("TABLE"))
        );

        Assertions.assertEquals(1, tables.size());
        Assertions.assertEquals("USER_SETTINGS", tables.get(0).getName());
        Assertions.assertTrue(sql.get(0).contains("ALL_OBJECTS"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("UPPER(o.OBJECT_NAME) LIKE ?"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("ROWNUM <= ?"), sql.get(0));
    }

    @Test
    void constrainedListObjectsUsesOceanBaseOracleMetadataSql() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"OBJECT_NAME", "OBJECT_TYPE", "COMMENTS"},
            new Object[][]{
                {"FORMAT_USER", "FUNCTION", null}
            }
        )));

        List<ObjectInfo> objects = agent.listObjects(
            "APP",
            new MetadataListConstraints("user", 1, 1, List.of("FUNCTION"))
        );

        Assertions.assertEquals(1, objects.size());
        Assertions.assertEquals("FORMAT_USER", objects.get(0).getName());
        Assertions.assertEquals("FUNCTION", objects.get(0).getObject_type());
        Assertions.assertTrue(sql.get(0).contains("OBJECT_TYPE IN (?)"), sql.get(0));
        Assertions.assertTrue(sql.get(0).contains("ROWNUM <= ?"), sql.get(0));
    }

    @Test
    void globalCompletionTableSearchOmitsOwnerFilter() {
        CompletionAssistantRequest request = completionRequest("DWD", null, "STAG", true);
        OceanBaseOracleAgent.CompletionTablesQuery query = OceanBaseOracleAgent.buildCompletionTablesQuery(request, "DWD", 21);

        Assertions.assertTrue(query.sql.contains("FROM ALL_OBJECTS"), query.sql);
        Assertions.assertTrue(query.sql.contains("FROM ALL_SYNONYMS"), query.sql);
        Assertions.assertTrue(query.sql.contains("UPPER(o.OBJECT_NAME) LIKE ?"), query.sql);
        Assertions.assertFalse(query.sql.contains("UPPER(o.OWNER) = ?"), query.sql);
        Assertions.assertFalse(query.sql.contains("UPPER(s.OWNER) = ?"), query.sql);
        Assertions.assertTrue(query.sql.contains("ROWNUM <= ?"), query.sql);
        Assertions.assertEquals(List.of("STAG%", "STAG%", "DWD", "STAG", 21), query.args);
    }

    @Test
    void completionTableSearchFoldsLowercaseMasksForFuzzyMatch() {
        CompletionAssistantRequest request = completionRequest("dwd", null, "ord", true);
        setField(request, "match_mode", CompletionAssistantMatchMode.CONTAINS);
        OceanBaseOracleAgent.CompletionTablesQuery query = OceanBaseOracleAgent.buildCompletionTablesQuery(request, "dwd", 21);

        Assertions.assertTrue(query.sql.contains("UPPER(o.OBJECT_NAME) LIKE ?"), query.sql);
        Assertions.assertTrue(query.sql.contains("UPPER(OWNER) = ?"), query.sql);
        Assertions.assertTrue(query.sql.contains("UPPER(OBJECT_NAME) = ?"), query.sql);
        Assertions.assertFalse(query.sql.contains("LIKE UPPER(?)"), query.sql);
        Assertions.assertEquals(List.of("%ORD%", "%ORD%", "DWD", "ORD", 21), query.args);
    }

    @Test
    void scopedCompletionTableSearchFiltersOwnerCaseInsensitively() {
        CompletionAssistantRequest request = completionRequest("dwd", "staging", "ord", false);
        OceanBaseOracleAgent.CompletionTablesQuery query = OceanBaseOracleAgent.buildCompletionTablesQuery(request, "dwd", 21);

        Assertions.assertTrue(query.sql.contains("UPPER(o.OWNER) = ?"), query.sql);
        Assertions.assertTrue(query.sql.contains("UPPER(s.OWNER) = ?"), query.sql);
        Assertions.assertEquals(List.of("ORD%", "STAGING", "ORD%", "STAGING", "DWD", "ORD", 21), query.args);
    }

    @Test
    void implicitCompletionIncludesPublicSynonymsWithoutOtherOwners() {
        CompletionAssistantRequest request = completionRequest("app", null, "ord", false);
        OceanBaseOracleAgent.CompletionTablesQuery query = OceanBaseOracleAgent.buildCompletionTablesQuery(request, "APP", 21);
        Assertions.assertTrue(query.sql.contains("AND UPPER(o.OWNER) = ?"));
        Assertions.assertTrue(query.sql.contains("AND (UPPER(s.OWNER) = ? OR s.OWNER IN ('PUBLIC', '__public'))"));
        Assertions.assertTrue(query.sql.contains("WHEN OWNER IN ('PUBLIC', '__public') THEN 1"));
        Assertions.assertEquals("APP", query.args.get(1));
        Assertions.assertEquals("APP", query.args.get(3));
        OceanBaseOracleAgent.CompletionTablesQuery explicit = OceanBaseOracleAgent.buildCompletionTablesQuery(completionRequest("APP", "other", "ord", false), "APP", 21);
        Assertions.assertFalse(explicit.sql.contains("OR s.OWNER IN ('PUBLIC', '__public')"));
        Assertions.assertEquals("OTHER", explicit.args.get(1));
        Assertions.assertEquals("OTHER", explicit.args.get(3));
        OceanBaseOracleAgent.CompletionTablesQuery internal = OceanBaseOracleAgent.buildCompletionTablesQuery(completionRequest("APP", "__public", "ord", false), "APP", 21);
        Assertions.assertTrue(internal.sql.contains("UPPER(o.OWNER) = ? AND 1 = 0"));
        Assertions.assertTrue(internal.sql.contains("UPPER(s.OWNER) = ? AND 1 = 0"));
    }

    @Test
    void completionAssistantNormalizesOceanBasePublicSynonymOwner() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE", "TARGET_OWNER", "TARGET_NAME"},
                new Object[][]{
                    {"APP", "ALIAS", "SYNONYM", "APP", "ORDERS"},
                    {"__public", "ALIAS", "SYNONYM", "APP", "ORDERS"},
                    {"PUBLIC", "PUBLIC_ALIAS", "SYNONYM", "APP", "ORDERS"}
                }),
            resultSet(new String[]{"OWNER", "OBJECT_NAME"}, new Object[][]{{"APP", "ORDERS"}})
        ));

        CompletionAssistantResponse response = agent.completionAssistantSearch(completionRequest("APP", null, "", false));

        Assertions.assertEquals(List.of("APP", "PUBLIC", "PUBLIC"), response.getCandidates().stream().map(candidate -> candidate.getSchema()).toList());
        Assertions.assertEquals(List.of("ALIAS", "ALIAS", "PUBLIC_ALIAS"), response.getCandidates().stream().map(candidate -> candidate.getName()).toList());
    }

    @Test
    void completionAssistantSearchReturnsBoundedStandaloneRoutines() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE"},
            new Object[][]{{"APP", "CALC", "PROCEDURE"}, {"APP", "CALCULATE", "FUNCTION"}, {"OTHER", "CALCULATE", "FUNCTION"}}
        )));
        CompletionAssistantRequest request = completionRequest("APP", null, "CAL", true);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "max_results", 2);

        CompletionAssistantResponse response = agent.completionAssistantSearch(request);

        Assertions.assertEquals(List.of("CALC", "CALCULATE"), response.getCandidates().stream().map(candidate -> candidate.getName()).toList());
        Assertions.assertEquals(List.of("procedure", "function"), response.getCandidates().stream().map(candidate -> candidate.getKind().name().toLowerCase(Locale.ROOT)).toList());
        Assertions.assertEquals("APP", response.getCandidates().get(0).getSchema());
        Assertions.assertNull(response.getCandidates().get(0).getParent_name());
        Assertions.assertTrue(response.getIncomplete());
        Assertions.assertFalse(response.getFallback_used());
        Assertions.assertTrue(sql.get(0).contains("ROWNUM <= ?"));
        Assertions.assertTrue(new com.google.gson.Gson().toJsonTree(response).getAsJsonObject().has("routine_search_supported"));
    }

    @Test
    void mixedRoutineSearchPreservesRequestedSequences() {
        for (CompletionAssistantObjectKind routineKind : List.of(CompletionAssistantObjectKind.ROUTINE, CompletionAssistantObjectKind.FUNCTION)) {
            List<String> sql = new ArrayList<>();
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
                new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE"},
                new Object[][]{{"APP", "ORDER_SEQ", "SEQUENCE"}}
            )));
            CompletionAssistantRequest request = completionRequest("APP", null, "ORDER", false);
            setField(request, "object_kinds", List.of(routineKind, CompletionAssistantObjectKind.SEQUENCE));
            CompletionAssistantResponse response = agent.completionAssistantSearch(request);
            Assertions.assertTrue(sql.get(0).contains("'SEQUENCE'"));
            Assertions.assertEquals(CompletionAssistantCandidateKind.SEQUENCE, response.getCandidates().get(0).getKind());
        }
    }

    @Test
    void sequenceOnlySearchUsesOceanBaseFilteringWithoutAddingFunctions() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE"},
            new Object[][]{{"APP", "ORDER_SEQ", "SEQUENCE"}}
        )));
        CompletionAssistantRequest request = completionRequest("APP", null, "ORDER", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.SEQUENCE));
        CompletionAssistantResponse response = agent.completionAssistantSearch(request);
        Assertions.assertEquals(1, response.getCandidates().size());
        Assertions.assertEquals(CompletionAssistantCandidateKind.SEQUENCE, response.getCandidates().get(0).getKind());
        Assertions.assertTrue(sql.get(0).contains("OBJECT_TYPE IN ('SEQUENCE')"));
        Assertions.assertFalse(sql.get(0).contains("'FUNCTION'"));
        Assertions.assertFalse(response.getFallback_used());
    }

    @Test
    void routineSearchPreservesQuotedOwnersAndEscapesLiteralMasks() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, params, resultSet(
            new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE"},
            new Object[][]{{"Mixed.Owner", "中文_%", "PROCEDURE"}}
        )));
        CompletionAssistantRequest request = completionRequest("APP", "Mixed.Owner", "中文_%", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.PROCEDURE));
        setField(request, "case_sensitive", true);
        setField(request, "match_mode", CompletionAssistantMatchMode.CONTAINS);
        setField(request, "max_results", 1);
        CompletionAssistantResponse response = agent.completionAssistantSearch(request);
        Assertions.assertEquals(List.of("%中文\\_\\%%", "Mixed.Owner", "APP"), params);
        Assertions.assertTrue(sql.get(0).contains("OBJECT_TYPE IN ('PROCEDURE')"));
        Assertions.assertTrue(sql.get(0).contains("OWNER = ?"));
        Assertions.assertFalse(sql.get(0).contains("UPPER(OBJECT_NAME)"));
        Assertions.assertEquals("中文_%", response.getCandidates().get(0).getName());
        Assertions.assertFalse(response.getIncomplete(), "Exactly the requested count is complete");
    }

    @Test
    void routineSearchDoesNotReturnStandaloneCandidatesForAPackageRequest() {
        CompletionAssistantRequest request = completionRequest("APP", null, "P", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        Assertions.assertThrows(RuntimeException.class, () -> new OceanBaseOracleAgent().completionAssistantSearch(request));
    }

    @Test
    void packageCompletionKeepsNoArgumentMembersAndBoundedOverloadsWithCompleteSignatures() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, params,
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"},
                new Object[][]{{"RUN", 1, "PROCEDURE"}, {"RUN", 2, "FUNCTION"}, {"RUN", 3, "FUNCTION"}}),
            resultSet(new String[]{"SUBPROGRAM_ID", "POSITION", "ARGUMENT_NAME", "IN_OUT", "DATA_TYPE", "TYPE_OWNER", "TYPE_NAME", "TYPE_SUBNAME", "DEFAULTED"},
                new Object[][]{
                    {2, 0, null, "OUT", "NUMBER", null, null, null, "N"},
                    {2, 1, "INPUT", "IN", "NUMBER", null, null, null, "Y"},
                    {2, 2, "RESULT", "IN/OUT", "PL/SQL RECORD", "Mixed.Owner", "Types", "Payload", "N"}
                })
        ));
        CompletionAssistantRequest request = completionRequest("APP", "Mixed.Owner", "Ru_%", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "Mixed.Package");
        setField(request, "case_sensitive", true);
        setField(request, "max_results", 2);
        CompletionAssistantResponse response = agent.completionAssistantSearch(request);

        Assertions.assertTrue(response.getIncomplete());
        Assertions.assertEquals(2, response.getCandidates().size());
        var procedure = response.getCandidates().get(0);
        var function = response.getCandidates().get(1);
        Assertions.assertEquals("", procedure.getSignature());
        Assertions.assertEquals("INPUT IN NUMBER DEFAULT, RESULT IN/OUT \"Mixed.Owner\".\"Types\".\"Payload\"", function.getSignature());
        Assertions.assertEquals("NUMBER", function.getData_type());
        Assertions.assertEquals("Mixed.Owner", function.getParent_schema());
        Assertions.assertEquals("Mixed.Package", function.getParent_name());
        Assertions.assertNotEquals(procedure.getRoutine_id(), function.getRoutine_id());
        Assertions.assertTrue(sql.get(0).contains("OBJECT_TYPE = 'PACKAGE'"));
        Assertions.assertTrue(sql.get(1).contains("p.OBJECT_ID = ?"));
        Assertions.assertTrue(sql.get(1).contains("ROWNUM <= ?"));
        Assertions.assertTrue(sql.get(2).contains("DATA_LEVEL = 0"));
        Assertions.assertTrue(sql.get(2).contains("SUBPROGRAM_ID IN (?,?)"));
        Assertions.assertFalse(sql.get(2).contains("ROWNUM"));
        Assertions.assertTrue(params.contains("Ru\\_\\%%"));
        var wire = new com.google.gson.Gson().toJsonTree(response).getAsJsonObject().getAsJsonArray("candidates");
        Assertions.assertEquals("", wire.get(0).getAsJsonObject().get("signature").getAsString());
        Assertions.assertEquals(function.getRoutine_id(), wire.get(1).getAsJsonObject().get("routine_id").getAsString());
    }

    @Test
    void packageCompletionResolvesInternalTypeOwnerThroughDatabaseIdentity() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"}, new Object[][]{{"OBJ", 6, "PROCEDURE"}}),
            resultSet(new String[]{"SUBPROGRAM_ID", "POSITION", "ARGUMENT_NAME", "IN_OUT", "DATA_TYPE", "TYPE_OWNER", "TYPE_NAME", "TYPE_SUBNAME", "DEFAULTED", "TYPE_SCHEMA"},
                new Object[][]{{6, 1, "X", "IN", "EXT", "514099   ", "Base.Type", null, "N", " Actual.Owner "}})
        ));
        CompletionAssistantRequest request = completionRequest("APP", "APP", "", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        Assertions.assertEquals("X IN \" Actual.Owner \".\"Base.Type\"", agent.completionAssistantSearch(request).getCandidates().get(0).getSignature());
        Assertions.assertTrue(sql.get(2).contains("type_owner_object.OBJECT_TYPE = 'DATABASE'"));
        Assertions.assertTrue(sql.get(2).contains("TO_CHAR(type_owner_object.OBJECT_ID) = TRIM(a.TYPE_OWNER)"));
    }

    @Test
    void packageCompletionKeepsLiteralNumericTypeOwner() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"}, new Object[][]{{"OBJ", 6, "PROCEDURE"}}),
            resultSet(new String[]{"SUBPROGRAM_ID", "POSITION", "ARGUMENT_NAME", "IN_OUT", "DATA_TYPE", "TYPE_OWNER", "TYPE_NAME", "TYPE_SUBNAME", "DEFAULTED"},
                new Object[][]{{6, 1, "X", "IN", "EXT", "514099", "Base.Type", null, "N"}})
        ));
        CompletionAssistantRequest request = completionRequest("APP", "APP", "", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        Assertions.assertEquals("X IN \"514099\".\"Base.Type\"", agent.completionAssistantSearch(request).getCandidates().get(0).getSignature());
    }

    @Test
    void packageCompletionDoesNotInventUnresolvedInternalTypeOwner() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"}, new Object[][]{{"OBJ", 6, "PROCEDURE"}}),
            resultSet(new String[]{"SUBPROGRAM_ID", "POSITION", "ARGUMENT_NAME", "IN_OUT", "DATA_TYPE", "TYPE_OWNER", "TYPE_NAME", "TYPE_SUBNAME", "DEFAULTED", "TYPE_SCHEMA"},
                new Object[][]{{6, 1, "X", "IN", "EXT", "514099   ", "Base.Type", null, "N", null}})
        ));
        CompletionAssistantRequest request = completionRequest("APP", "APP", "", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        Assertions.assertNull(agent.completionAssistantSearch(request).getCandidates().get(0).getSignature());
    }

    @Test
    void packageCompletionDoesNotInventMissingParameterMetadata() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"}, new Object[][]{{"RUN", 1, "PROCEDURE"}}),
            resultSet(new String[]{"SUBPROGRAM_ID", "POSITION", "ARGUMENT_NAME", "IN_OUT", "DATA_TYPE", "TYPE_OWNER", "TYPE_NAME", "TYPE_SUBNAME", "DEFAULTED"},
                new Object[][]{{1, 1, "P", "IN", null, null, null, null, "N"}})
        ));
        CompletionAssistantRequest request = completionRequest("APP", "APP", "", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        Assertions.assertNull(agent.completionAssistantSearch(request).getCandidates().get(0).getSignature());
    }

    @Test
    void packageCompletionDistinguishesVisibleEmptyPackageFromInvisiblePackage() {
        CompletionAssistantRequest request = completionRequest("APP", "APP", "", false);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.ROUTINE));
        setField(request, "parent_name", "PKG");
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{{101}}),
            resultSet(new String[]{"PROCEDURE_NAME", "SUBPROGRAM_ID", "ROUTINE_KIND"}, new Object[][]{})));
        Assertions.assertTrue(agent.completionAssistantSearch(request).getCandidates().isEmpty());
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"OBJECT_ID"}, new Object[][]{})));
        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.completionAssistantSearch(request));
        Assertions.assertTrue(error.toString().contains("Package is not visible"));
    }

    @Test
    void completionAssistantSearchReturnsGlobalTableCandidates() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, resultSet(
            new String[]{"OWNER", "OBJECT_NAME", "OBJECT_TYPE", "TARGET_OWNER", "TARGET_NAME"},
            new Object[][]{
                {"DWD", "ORDERS", "TABLE", null, null},
                {"STAGING", "ORDERS", "TABLE", null, null}
            }
        )));

        CompletionAssistantResponse response = agent.completionAssistantSearch(completionRequest("DWD", null, "ORD", true));

        Assertions.assertEquals(2, response.getCandidates().size());
        Assertions.assertEquals("ORDERS", response.getCandidates().get(0).getName());
        Assertions.assertEquals("DWD", response.getCandidates().get(0).getSchema());
        Assertions.assertEquals("STAGING", response.getCandidates().get(1).getSchema());
        Assertions.assertFalse(sql.get(0).contains("UPPER(o.OWNER) = ?"), sql.get(0));
    }

    @Test
    void readsViewDdlWithDbmsMetadataForSchemaCompare() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, objectSourceConnection(
            sql,
            params,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE OR REPLACE VIEW \"APP\".\"ACTIVE_USERS\" AS SELECT ID FROM USERS"}}
            )
        ));

        ObjectSource source = agent.getObjectSource("MixedOwner", "MixedView", "VIEW");

        Assertions.assertEquals("VIEW", source.getObject_type());
        Assertions.assertEquals("MixedOwner", source.getSchema());
        Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE VIEW"), source.getSource());
        Assertions.assertEquals(List.of("VIEW", "MixedView", "MixedOwner"), params);
        Assertions.assertTrue(sql.get(0).contains("DBMS_METADATA.GET_DDL"), sql.get(0));
    }

    @Test
    void setSchemaSQLPreservesSelectedSchemaName() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        Assertions.assertEquals("ALTER SESSION SET CURRENT_SCHEMA = \"MixedOwner\"", agent.setSchemaSQL("MixedOwner"));
        Assertions.assertEquals("", agent.setSchemaSQL(""));
        Assertions.assertEquals("", agent.setSchemaSQL(null));
    }

    @Test
    void getColumnsPreservesMetadataIdentifierSpelling() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            sql,
            params,
            columnResultSet(new Object[][]{{"MIXED_ID", "NUMBER", "N", 19, 0, 22, null, null, null, 1}}),
            columnResultSet(new Object[][]{{"UPPER_ID", "NUMBER", "N", 19, 0, 22, null, null, null, 1}})
        ));

        List<ColumnInfo> mixedColumns = agent.getColumns("MixedOwner", "Mixed");
        List<ColumnInfo> upperColumns = agent.getColumns("MixedOwner", "MIXED");

        Assertions.assertEquals(List.of("MIXED_ID"), mixedColumns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertEquals(List.of("UPPER_ID"), upperColumns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertEquals(
            List.of("MixedOwner", "Mixed", "MixedOwner", "Mixed", "MixedOwner", "MIXED", "MixedOwner", "MIXED"),
            params
        );
        Assertions.assertTrue(sql.get(0).contains("FROM ALL_TAB_COLUMNS"), sql.get(0));
    }

    @Test
    void getObjectSourcePreservesMetadataIdentifierSpelling() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, objectSourceConnection(
            sql,
            params,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE OR REPLACE VIEW \"APP\".\"ACTIVE_USERS\" AS SELECT ID FROM USERS"}}
            )
        ));

        ObjectSource source = agent.getObjectSource("MixedOwner", "MixedView", "VIEW");

        Assertions.assertEquals("MixedView", source.getName());
        Assertions.assertEquals("MixedOwner", source.getSchema());
        Assertions.assertEquals(List.of("VIEW", "MixedView", "MixedOwner"), params);
    }

    @Test
    void getTableDdlPreservesMetadataIdentifierSpelling() {
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(), params,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE TABLE \"Mixed\" (\"ID\" NUMBER)"}}
            ),
            resultSet(new String[]{"INDEX_NAME"}, new Object[][]{}),
            resultSet(new String[]{"COMMENTS"}, new Object[][]{{null}}),
            resultSet(new String[]{"COLUMN_NAME", "COMMENTS"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"}, new Object[][]{})
        ));

        String ddl = agent.getTableDdl("MixedOwner", "Mixed");

        Assertions.assertTrue(ddl.contains("CREATE TABLE"), ddl);
        Assertions.assertEquals("TABLE", params.get(0));
        Assertions.assertEquals("Mixed", params.get(1));
        Assertions.assertEquals("MixedOwner", params.get(2));
    }

    @Test
    void fallsBackToAllViewsWhenDbmsMetadataIsUnavailable() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, objectSourceFallbackConnection(
            sql,
            params,
            resultSet(new String[]{"TEXT"}, new Object[][]{{"SELECT ID FROM USERS"}})
        ));

        ObjectSource source = agent.getObjectSource("MixedOwner", "MixedView", "VIEW");

        Assertions.assertEquals("SELECT ID FROM USERS", source.getSource());
        Assertions.assertEquals(List.of("VIEW", "MixedView", "MixedOwner", "MixedOwner", "MixedView"), params);
        Assertions.assertTrue(sql.get(1).contains("ALL_VIEWS"), sql.get(1));
    }

    @Test
    void readsOracleRoutineAndPackageTypesFromAllSourceFirst() {
        for (String[] object : new String[][]{
            {"PROCEDURE", "PROCEDURE"},
            {"FUNCTION", "FUNCTION"},
            {"PACKAGE", "PACKAGE"},
            {"PACKAGE_BODY", "PACKAGE BODY"}
        }) {
            List<String> sql = new ArrayList<>();
            List<String> params = new ArrayList<>();
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, objectSourceConnection(
                sql,
                params,
                resultSet(
                    new String[]{"TEXT"},
                    new Object[][]{{object[1] + " ACCOUNT_API AS\n"}, {"END ACCOUNT_API;\n"}}
                )
            ));

            ObjectSource source = agent.getObjectSource("MixedOwner", "MixedRoutine", object[0]);

            Assertions.assertEquals(object[0], source.getObject_type());
            Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE " + object[1]), source.getSource());
            Assertions.assertEquals(
                List.of("MixedOwner", "MixedRoutine", object[1]),
                params
            );
            Assertions.assertEquals(1, sql.size());
            Assertions.assertTrue(sql.get(0).contains("ALL_SOURCE"), sql.get(0));
            Assertions.assertTrue(sql.get(0).contains("ORDER BY LINE"), sql.get(0));
        }
    }

    @Test
    void fallsBackToDbmsMetadataWhenAllSourceIsUnavailable() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, objectSourceFallbackConnection(
            sql,
            params,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE OR REPLACE PROCEDURE APP.P1 AS BEGIN NULL; END;"}}
            )
        ));

        ObjectSource source = agent.getObjectSource("APP", "P1", "PROCEDURE");

        Assertions.assertTrue(source.getSource().startsWith("CREATE OR REPLACE PROCEDURE"), source.getSource());
        Assertions.assertTrue(sql.get(0).contains("ALL_SOURCE"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("DBMS_METADATA.GET_DDL"), sql.get(1));
        Assertions.assertEquals(List.of("APP", "P1", "PROCEDURE", "PROCEDURE", "P1", "APP"), params);
    }

    @Test
    void strictPackageSourceReportsActualFallbackOriginWithoutChangingOrdinaryResponses() throws Exception {
        Method request = JsonRpcServer.class.getDeclaredMethod("handleRequest", String.class);
        request.setAccessible(true);
        for (boolean fallback : new boolean[]{false, true}) {
            for (boolean strict : new boolean[]{false, true}) {
                OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
                ResultSet rows = resultSet(new String[]{fallback ? "DDL" : "TEXT"}, new Object[][]{
                    {fallback ? "CREATE OR REPLACE PACKAGE BODY APP.P AS END;" : "PACKAGE BODY P AS END;"}
                });
                TestSupport.setPrivateConnection(agent, fallback
                    ? objectSourceFallbackConnection(new ArrayList<>(), new ArrayList<>(), rows)
                    : objectSourceConnection(new ArrayList<>(), new ArrayList<>(), rows));
                String response = (String) request.invoke(new JsonRpcServer(agent),
                    "{\"id\":1,\"method\":\"get_object_source\",\"params\":{\"schema\":\"APP\",\"name\":\"P\",\"object_type\":\"PACKAGE_BODY\",\"include_source_origin\":" + strict + "}}");
                JsonObject envelope = JsonParser.parseString(response).getAsJsonObject();
                Assertions.assertFalse(envelope.has("error"), response);
                JsonObject result = envelope.getAsJsonObject("result");
                if (strict) {
                    Assertions.assertTrue(result.has("source_origin"), response);
                    Assertions.assertEquals(fallback ? "oracle-metadata" : "oceanbase-dictionary", result.get("source_origin").getAsString());
                } else {
                    Assertions.assertFalse(result.has("source_origin"), response);
                }
            }
        }
    }

    @Test
    void strictSpecificationMetadataFallbackRequestsOnlyTheSpecification() throws Exception {
        Method request = JsonRpcServer.class.getDeclaredMethod("handleRequest", String.class);
        request.setAccessible(true);
        for (boolean strict : new boolean[]{false, true}) {
            List<String> params = new ArrayList<>();
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, objectSourceFallbackConnection(new ArrayList<>(), params,
                resultSet(new String[]{"DDL"}, new Object[][]{{"CREATE OR REPLACE PACKAGE APP.P AS END;"}})));
            String response = (String) request.invoke(new JsonRpcServer(agent),
                "{\"id\":1,\"method\":\"get_object_source\",\"params\":{\"schema\":\"APP\",\"name\":\"P\",\"object_type\":\"PACKAGE\",\"include_source_origin\":" + strict + "}}");
            Assertions.assertFalse(JsonParser.parseString(response).getAsJsonObject().has("error"), response);
            Assertions.assertEquals(List.of("APP", "P", "PACKAGE", strict ? "PACKAGE_SPEC" : "PACKAGE", "P", "APP"), params);
        }
    }

    @Test
    void synonymSourcePreservesOwnersQuotedNamesAndRemoteLinkDomains() {
        for (String owner : List.of("Mixed.Owner", "PUBLIC")) {
            List<String> sql = new ArrayList<>();
            List<String> params = new ArrayList<>();
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, preparedConnection(sql, params, resultSet(
                new String[]{"TABLE_OWNER", "TABLE_NAME", "DB_LINK"},
                new Object[][]{{"Target.Owner", "A\"B", "REMOTE.EXAMPLE"}}
            )));
            ObjectSource source = agent.getObjectSource(owner, "Syn.Name", "SYNONYM");
            String declaration = owner.equals("PUBLIC") ? "PUBLIC SYNONYM \"Syn.Name\"" : "SYNONYM \"Mixed.Owner\".\"Syn.Name\"";
            Assertions.assertEquals("CREATE OR REPLACE " + declaration + " FOR \"Target.Owner\".\"A\"\"B\"@REMOTE.EXAMPLE;", source.getSource());
            Assertions.assertEquals(List.of(owner, "Syn.Name"), params);
            Assertions.assertEquals(1, sql.size());
            Assertions.assertTrue(sql.get(0).contains("ALL_SYNONYMS"));
        }
    }

    @Test
    void synonymSourceHandlesMissingAndLocalTargetsWithoutGuessing() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(), resultSet(
            new String[]{"TABLE_OWNER", "TABLE_NAME", "DB_LINK"}, new Object[][]{{null, "T", null}}
        )));
        Assertions.assertEquals("CREATE OR REPLACE SYNONYM \"APP\".\"S\" FOR \"T\";", agent.getObjectSource("APP", "S", "SYNONYM").getSource());
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(), resultSet(
            new String[]{"TABLE_OWNER", "TABLE_NAME", "DB_LINK"}, new Object[][]{}
        )));
        Assertions.assertEquals("", agent.getObjectSource("APP", "missing", "SYNONYM").getSource());
    }

    @Test
    void synonymSourceRejectsUnsafeRemoteMetadata() {
        for (String link : List.of("x; DROP TABLE T", "x--", "a..b")) {
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(), resultSet(
                new String[]{"TABLE_OWNER", "TABLE_NAME", "DB_LINK"}, new Object[][]{{"APP", "T", link}}
            )));
            Assertions.assertThrows(RuntimeException.class, () -> agent.getObjectSource("APP", "S", "SYNONYM"));
        }
    }

    @Test
    void sequenceFallbackUsesExactIntegerMetadataWithoutConsumingNextValue() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, objectSourceFallbackConnection(sql, params, resultSet(
            new String[]{"MIN_VALUE", "MAX_VALUE", "INCREMENT_BY", "CYCLE_FLAG", "ORDER_FLAG", "CACHE_SIZE", "LAST_NUMBER"},
            new Object[][]{{"-999", "9999999999999999999999999999", "-2", "N", "Y", "0", "40"}}
        )));
        String source = agent.getObjectSource("Mixed.Owner", "S\"Q", "SEQUENCE").getSource();
        Assertions.assertEquals("CREATE SEQUENCE \"Mixed.Owner\".\"S\"\"Q\"\n  MINVALUE -999\n  MAXVALUE 9999999999999999999999999999\n  INCREMENT BY -2\n  START WITH 40\n  NOCACHE\n  NOCYCLE\n  ORDER;", source);
        Assertions.assertEquals(List.of("SEQUENCE", "S\"Q", "Mixed.Owner", "Mixed.Owner", "S\"Q"), params);
        Assertions.assertFalse(sql.stream().anyMatch(query -> query.contains("NEXTVAL")));
    }

    @Test
    void sequenceFallbackRejectsIncompleteOrNonIntegerMetadata() {
        for (String maximum : Arrays.asList(null, "1.5", "1E28", "1; DROP TABLE T")) {
            OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
            TestSupport.setPrivateConnection(agent, objectSourceFallbackConnection(new ArrayList<>(), new ArrayList<>(), resultSet(
                new String[]{"MIN_VALUE", "MAX_VALUE", "INCREMENT_BY", "CYCLE_FLAG", "ORDER_FLAG", "CACHE_SIZE", "LAST_NUMBER"},
                new Object[][]{{"1", maximum, "1", "N", "N", "20", "40"}}
            )));
            Assertions.assertThrows(RuntimeException.class, () -> agent.getObjectSource("APP", "SEQ", "SEQUENCE"));
        }
    }

    @Test
    void rejectsUnsupportedObjectSourceTypesBeforeQuerying() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();

        IllegalArgumentException error = Assertions.assertThrows(
            IllegalArgumentException.class,
            () -> agent.getObjectSource("APP", "USERS", "TABLE")
        );

        Assertions.assertTrue(error.getMessage().contains("Unsupported object type: TABLE"), error.getMessage());
    }

    @Test
    void getColumnsIncludesDefaultAndCommentMetadata() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, columnResultSet(
            new Object[][]{
                {"DISPLAY_NAME", "VARCHAR2", "Y", null, null, 64, 64, "'anonymous'", "User's display name", 0}
            }
        )));

        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");

        Assertions.assertEquals(1, columns.size());
        ColumnInfo column = columns.get(0);
        Assertions.assertEquals("DISPLAY_NAME", column.getName());
        Assertions.assertEquals("VARCHAR2(64)", column.getData_type());
        Assertions.assertTrue(column.getIs_nullable());
        Assertions.assertEquals("'anonymous'", column.getColumn_default());
        Assertions.assertFalse(column.getIs_primary_key());
        Assertions.assertEquals("User's display name", column.getComment());
        Assertions.assertEquals(64, column.getCharacter_maximum_length());
        Assertions.assertTrue(sql.get(0).contains("c.DATA_DEFAULT"), sql.get(0));
    }

    @Test
    void getColumnsPreservesCharacterUnitsAndNegativeScale() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, columnResultSet(new Object[][]{
            {"VB", "VARCHAR2", "Y", null, null, 8, 8, null, null, 0, "B"},
            {"VC", "VARCHAR2", "Y", null, null, 32, 8, null, null, 0, "C"},
            {"NC", "NVARCHAR2", "Y", null, null, 32, 8, null, null, 0, "C"},
            {"CB", "CHAR", "Y", null, null, 12, 4, null, null, 0, "B"},
            {"CC", "CHAR", "Y", null, null, 32, 8, null, null, 0, "C"},
            {"NR", "NUMBER", "Y", 10, -2, 22, 0, null, null, 0, null},
            {"NZ", "NUMBER", "Y", 10, 0, 22, 0, null, null, 0, null},
            {"NP", "NUMBER", "Y", 10, 2, 22, 0, null, null, 0, null},
            {"NU", "NUMBER", "Y", null, null, 22, 0, null, null, 0, null},
            {"VU", "VARCHAR2", "Y", null, null, 32, 8, null, null, 0, null}
        })));
        List<ColumnInfo> columns = agent.getColumns("APP", "USERS");
        Assertions.assertEquals(List.of("VARCHAR2(8 BYTE)", "VARCHAR2(8 CHAR)", "NVARCHAR2(8)", "CHAR(12 BYTE)", "CHAR(8 CHAR)", "NUMBER(10,-2)", "NUMBER(10)", "NUMBER(10,2)", "NUMBER", "VARCHAR2(8)"),
            columns.stream().map(ColumnInfo::getData_type).toList());
        Assertions.assertTrue(sql.get(0).contains("c.CHAR_USED"));
    }

    @Test
    void getColumnsPreservesFloatPrecisionAndNumberStarScale() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql, columnResultSet(new Object[][]{
            {"F", "FLOAT", "Y", 63, null, 22, 0, null, null, 0, null},
            {"FU", "FLOAT", "Y", null, null, 22, 0, null, null, 0, null},
            {"NS", "NUMBER", "Y", null, 3, 22, 0, null, null, 0, null},
            {"NN", "NUMBER", "Y", null, -2, 22, 0, null, null, 0, null},
            {"NZ", "NUMBER", "Y", null, 0, 22, 0, null, null, 0, null},
            {"NU", "NUMBER", "Y", null, null, 22, 0, null, null, 0, null}
        })));
        List<ColumnInfo> columns = agent.getColumns("APP", "NUMERIC_COLUMNS");
        Assertions.assertEquals(List.of("FLOAT(63)", "FLOAT", "NUMBER(*,3)", "NUMBER(*,-2)", "NUMBER(*,0)", "NUMBER"),
            columns.stream().map(ColumnInfo::getData_type).toList());
    }

    @Test
    void getColumnsResolvesTheCurrentSchemaWhenSchemaIsEmpty() {
        List<String> sql = new ArrayList<>();
        List<String> params = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, currentSchemaColumnConnection(
            sql,
            params,
            resultSet(new String[]{"CURRENT_SCHEMA"}, new Object[][]{{"MixedOwner"}}),
            columnResultSet(new Object[][]{
                {"PARAM_VALUE", "VARCHAR2", "Y", null, null, 100, 100, null, null, 0}
            })
        ));

        List<ColumnInfo> columns = agent.getColumns("", "TBPARAM");

        Assertions.assertEquals(List.of("PARAM_VALUE"), columns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertEquals(List.of("MixedOwner", "TBPARAM", "MixedOwner", "TBPARAM"), params);
        Assertions.assertTrue(sql.get(0).contains("SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')"), sql.get(0));
        Assertions.assertTrue(sql.get(1).contains("FROM ALL_TAB_COLUMNS"), sql.get(1));
    }

    @Test
    void tableDdlIncludesDefaultsAndOnlyNonBlankColumnComments() {
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE TABLE \"AUDIT_LOG\" (\"CREATED_AT\" TIMESTAMP DEFAULT SYSDATE NOT NULL, \"INTERNAL_NOTE\" VARCHAR2(100))"}}
            ),
            resultSet(
                new String[]{"INDEX_NAME"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"COMMENTS"},
                new Object[][]{{null}}
            ),
            columnResultSet(new Object[][]{
                {"CREATED_AT", "TIMESTAMP", "N", null, null, null, null, "SYSDATE", "Created timestamp", 0},
                {"INTERNAL_NOTE", "VARCHAR2", "Y", null, null, 100, 100, null, "   ", 0}
            }),
            resultSet(
                new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{}
            )
        ));

        String ddl = agent.getTableDdl("APP", "AUDIT_LOG");

        Assertions.assertTrue(ddl.contains("\"CREATED_AT\" TIMESTAMP DEFAULT SYSDATE NOT NULL"), ddl);
        Assertions.assertTrue(
            ddl.contains("COMMENT ON COLUMN \"APP\".\"AUDIT_LOG\".\"CREATED_AT\" IS 'Created timestamp';"),
            ddl
        );
        Assertions.assertTrue(ddl.contains("\"INTERNAL_NOTE\" VARCHAR2(100)"), ddl);
        Assertions.assertFalse(ddl.contains("\"INTERNAL_NOTE\" IS"), ddl);
        Assertions.assertFalse(ddl.contains("GRANT "), ddl);
    }

    @Test
    void tableDdlAppendsObjectGrantsFromDictionaryViews() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE TABLE \"USERS\" (\"ID\" NUMBER PRIMARY KEY, \"NAME\" VARCHAR2(100)) PARTITION BY RANGE(\"ID\") (PARTITION P1 VALUES LESS THAN(MAXVALUE))"}}
            ),
            resultSet(
                new String[]{"INDEX_NAME"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"COMMENTS"},
                new Object[][]{{null}}
            ),
            columnResultSet(new Object[][]{
                {"ID", "NUMBER", "N", 19, 0, null, null, null, null, 1},
                {"NAME", "VARCHAR2", "Y", null, null, 100, 100, null, null, 0}
            }),
            resultSet(
                new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{
                    {"READER", "SELECT", "NO"},
                    {"READER", "INSERT", "NO"},
                    {"ADMIN", "SELECT", "YES"}
                }
            ),
            resultSet(
                new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{
                    {"ANALYST", "NAME", "UPDATE", "NO"}
                }
            )
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"USERS\""), ddl);
        Assertions.assertTrue(ddl.contains("GRANT SELECT, INSERT ON \"APP\".\"USERS\" TO \"READER\";"), ddl);
        Assertions.assertTrue(
            ddl.contains("GRANT SELECT ON \"APP\".\"USERS\" TO \"ADMIN\" WITH GRANT OPTION;"),
            ddl
        );
        Assertions.assertTrue(
            ddl.contains("GRANT UPDATE (\"NAME\") ON \"APP\".\"USERS\" TO \"ANALYST\";"),
            ddl
        );
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM DBA_TAB_PRIVS")),
            String.valueOf(sql)
        );
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM DBA_COL_PRIVS")),
            String.valueOf(sql)
        );
    }

    @Test
    void tableDdlFallsBackToAllTabPrivsWhenDbaViewUnavailable() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, dbaFallbackPrivilegeConnection(sql,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE TABLE \"USERS\" (\"ID\" NUMBER PRIMARY KEY, \"NAME\" VARCHAR2(100)) PARTITION BY RANGE(\"ID\") (PARTITION P1 VALUES LESS THAN(MAXVALUE))"}}
            ),
            resultSet(
                new String[]{"INDEX_NAME"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"COMMENTS"},
                new Object[][]{{null}}
            ),
            columnResultSet(new Object[][]{
                {"ID", "NUMBER", "N", 19, 0, null, null, null, null, 1}
            }),
            resultSet(
                new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{
                    {"READER", "SELECT", "NO"}
                }
            ),
            resultSet(
                new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"},
                new Object[][]{}
            )
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("GRANT SELECT ON \"APP\".\"USERS\" TO \"READER\";"), ddl);
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM DBA_TAB_PRIVS")),
            String.valueOf(sql)
        );
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM ALL_TAB_PRIVS")),
            String.valueOf(sql)
        );
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM SYS.DBA_TAB_PRIVS")),
            String.valueOf(sql)
        );
    }

    @Test
    void tableDdlKeepsCreateTableWhenPrivilegeQueriesFail() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, privilegeFailingDdlConnection(sql,
            resultSet(
                new String[]{"DDL"},
                new Object[][]{{"CREATE TABLE \"USERS\" (\"ID\" NUMBER PRIMARY KEY, \"NAME\" VARCHAR2(100)) PARTITION BY RANGE(\"ID\") (PARTITION P1 VALUES LESS THAN(MAXVALUE))"}}
            ),
            resultSet(
                new String[]{"INDEX_NAME"},
                new Object[][]{}
            ),
            resultSet(
                new String[]{"COMMENTS"},
                new Object[][]{{null}}
            ),
            columnResultSet(new Object[][]{
                {"ID", "NUMBER", "N", 19, 0, null, null, null, null, 1}
            })
        ));

        String ddl = agent.getTableDdl("APP", "USERS");

        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"USERS\""), ddl);
        Assertions.assertFalse(ddl.contains("GRANT "), ddl);
        Assertions.assertTrue(
            sql.stream().anyMatch(statement -> statement.toUpperCase(Locale.ROOT).contains("FROM DBA_TAB_PRIVS")),
            String.valueOf(sql)
        );
    }

    @Test
    void tableDdlPreservesPartitionsAndNativeLocalIndexes() {
        var agent = new OceanBaseOracleAgent();
        String nativeTable = "CREATE TABLE \"T\" (\"ID\" NUMBER, CONSTRAINT \"CK\" CHECK (\"ID\" > 0)) "
            + "REPLICA_NUM = 1 PARTITION BY RANGE(\"ID\") (PARTITION P1 VALUES LESS THAN(MAXVALUE))";
        String nativeIndex = "CREATE INDEX \"APP\".\"IX\" ON \"APP\".\"T\"(\"ID\") LOCAL;";
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"DDL"}, new Object[][]{{nativeTable}}),
            resultSet(new String[]{"INDEX_NAME"}, new Object[][]{{"IX"}}),
            resultSet(new String[]{"DDL"}, new Object[][]{{nativeIndex}}),
            resultSet(new String[]{"COMMENTS"}, new Object[][]{{"Owner's table"}}),
            resultSet(new String[]{"COLUMN_NAME", "COMMENTS"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"}, new Object[][]{})
        ));
        String ddl = agent.getTableDdl("APP", "T");
        Assertions.assertTrue(ddl.startsWith(nativeTable.replace("CREATE TABLE \"T\"", "CREATE TABLE \"APP\".\"T\"") + ";"), ddl);
        Assertions.assertTrue(ddl.contains(nativeIndex), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON TABLE \"APP\".\"T\" IS 'Owner''s table';"), ddl);
    }

    @Test
    void tableDdlKeepsTableWhenAnIndexDdlIsEmpty() {
        var agent = new OceanBaseOracleAgent();
        String nativeIndex = "CREATE INDEX \"APP\".\"IX_OK\" ON \"APP\".\"T\"(\"ID\");";
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"DDL"}, new Object[][]{{"CREATE TABLE \"T\" (\"ID\" NUMBER, \"NAME\" VARCHAR2(100))"}}),
            resultSet(new String[]{"INDEX_NAME"}, new Object[][]{{"IX\nFUNC"}, {"IX_OK"}}),
            resultSet(new String[]{"DDL"}, new Object[][]{{" "}}),
            resultSet(new String[]{"DDL"}, new Object[][]{{nativeIndex}}),
            resultSet(new String[]{"COMMENTS"}, new Object[][]{{null}}),
            resultSet(new String[]{"COLUMN_NAME", "COMMENTS"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"}, new Object[][]{})
        ));
        String ddl = agent.getTableDdl("APP", "T");
        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"T\""), ddl);
        Assertions.assertTrue(ddl.contains(nativeIndex), ddl);
        Assertions.assertFalse(ddl.contains("IX\nFUNC"), ddl);
        Assertions.assertTrue(ddl.contains("-- WARNING: DDL for index \"APP\".\"IX FUNC\" could not be retrieved; this script is incomplete."), ddl);
    }

    @Test
    void tableDdlKeepsTableWhenAnIndexDdlQueryFails() {
        var agent = new OceanBaseOracleAgent();
        String nativeIndex = "CREATE INDEX \"APP\".\"IX_OK\" ON \"APP\".\"T\"(\"ID\");";
        TestSupport.setPrivateConnection(agent, indexDdlFailingConnection(new ArrayList<>(), "IX_FUNC",
            resultSet(new String[]{"DDL"}, new Object[][]{{"CREATE TABLE \"T\" (\"ID\" NUMBER, \"NAME\" VARCHAR2(100))"}}),
            resultSet(new String[]{"INDEX_NAME"}, new Object[][]{{"IX_FUNC"}, {"IX_OK"}}),
            resultSet(new String[]{"DDL"}, new Object[][]{{nativeIndex}}),
            resultSet(new String[]{"COMMENTS"}, new Object[][]{{null}}),
            resultSet(new String[]{"COLUMN_NAME", "COMMENTS"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "PRIVILEGE", "GRANTABLE"}, new Object[][]{}),
            resultSet(new String[]{"GRANTEE", "COLUMN_NAME", "PRIVILEGE", "GRANTABLE"}, new Object[][]{})
        ));
        String ddl = agent.getTableDdl("APP", "T");
        Assertions.assertTrue(ddl.contains("CREATE TABLE \"APP\".\"T\""), ddl);
        Assertions.assertTrue(ddl.contains(nativeIndex), ddl);
        Assertions.assertTrue(ddl.contains("-- WARNING: DDL for index \"APP\".\"IX_FUNC\" could not be retrieved; this script is incomplete."), ddl);
    }

    @Test
    void emptyMetadataDdlFailsInsteadOfReturningAnIncompleteTable() {
        var agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(new ArrayList<>(),
            resultSet(new String[]{"DDL"}, new Object[][]{{" "}})));
        Assertions.assertThrows(RuntimeException.class, () -> agent.getTableDdl("APP", "T"));
    }

    @Test
    void partitionsPreserveDictionaryOrderCompositeKeysAndNullHashBounds() {
        List<String> sql = new ArrayList<>();
        var agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"COLUMN_NAME"}, new Object[][]{{"ID"}, {"A\"B"}}),
            resultSet(new String[]{"NAME", "POSITION", "HIGH_VALUE", "PARTITION_TYPE"}, new Object[][]{
                {"P1", 1, "100, 'East'", "RANGE"}, {"PM", 2, "MAXVALUE, MAXVALUE", "RANGE"}}),
            resultSet(new String[]{"COLUMN_NAME"}, new Object[][]{{"REGION"}}),
            resultSet(new String[]{"NAME", "POSITION", "HIGH_VALUE", "PARTITION_TYPE"}, new Object[][]{
                {"S1", 1, null, "HASH"}})
        ));
        var partitions = agent.listPartitions("APP", "T");
        Assertions.assertEquals(List.of("P1", "PM"), partitions.stream().map(com.dbx.agent.PartitionInfo::name).toList());
        Assertions.assertEquals("\"ID\", \"A\"\"B\"", partitions.get(0).partition_key());
        Assertions.assertEquals("100, 'East'", partitions.get(0).value());
        var subpartitions = agent.listSubpartitions("APP", "T");
        Assertions.assertEquals("", subpartitions.get(0).value());
        Assertions.assertEquals("HASH", subpartitions.get(0).partition_type());
        Assertions.assertTrue(sql.get(0).contains("ORDER BY COLUMN_POSITION"));
        Assertions.assertTrue(sql.get(1).contains("WHERE p.TABLE_OWNER = ? AND p.TABLE_NAME = ?"));
        Assertions.assertTrue(sql.get(3).contains("ALL_TAB_SUBPARTITIONS"));
    }

    @Test
    void listsCompleteOracleUniqueConstraintAndPairedIndexMetadata() {
        List<String> sql = new ArrayList<>();
        OceanBaseOracleAgent agent = new OceanBaseOracleAgent();
        TestSupport.setPrivateConnection(agent, preparedConnection(sql,
            resultSet(new String[]{"CONSTRAINT_NAME", "CONSTRAINT_TYPE", "SEARCH_CONDITION", "STATUS", "VALIDATED",
                "DEFERRABLE", "DEFERRED", "GENERATED", "RELY", "INDEX_OWNER", "INDEX_NAME", "COLUMN_NAME", "NULLABLE"},
                new Object[][]{{"UQ_USERS_EMAIL", "U", null, "ENABLED", "VALIDATED", "NOT DEFERRABLE", "IMMEDIATE",
                    "USER NAME", null, "APP", "UQ_USERS_EMAIL", "EMAIL", "Y"}}),
            resultSet(new String[]{"OWNER", "TABLE_OWNER", "TABLE_NAME", "INDEX_TYPE", "UNIQUENESS", "STATUS",
                "PARTITIONED", "VISIBILITY", "SECONDARY", "COLUMN_NAME", "DESCEND", "COLUMN_EXPRESSION", "COLUMN_POSITION"},
                new Object[][]{{"APP", "APP", "USERS", "NORMAL", "UNIQUE", "VALID", "NO", "VISIBLE", null,
                    "EMAIL", "ASC", null, 1}}),
            resultSet(new String[]{"COUNT(*)"}, new Object[][]{{1}})));

        var constraints = agent.listConstraints("APP", "USERS");

        Assertions.assertEquals(1, constraints.size());
        var metadata = constraints.get(0).oracle_metadata();
        Assertions.assertTrue(metadata.metadataComplete());
        Assertions.assertNull(metadata.rely());
        Assertions.assertEquals("APP", metadata.indexOwner());
        Assertions.assertEquals("exclusive", metadata.indexSharing());
        Assertions.assertTrue(metadata.index().metadataComplete());
        Assertions.assertNull(metadata.index().secondary());
        Assertions.assertEquals(List.of("EMAIL"), metadata.index().columns());
        Assertions.assertEquals(List.of("ASC"), metadata.index().directions());
        Assertions.assertEquals(List.of(false), metadata.index().keyIsExpression());
        Assertions.assertEquals(3, sql.size());
        Assertions.assertTrue(sql.get(0).contains("c.RELY, c.INDEX_OWNER, c.INDEX_NAME"));
        Assertions.assertTrue(sql.get(1).contains("ALL_IND_EXPRESSIONS"));
        Assertions.assertTrue(sql.get(2).contains("COUNT(*) FROM ALL_CONSTRAINTS"));
    }

    private static ResultSet columnResultSet(Object[][] rows) {
        return resultSet(
            new String[]{
                "COLUMN_NAME",
                "DATA_TYPE",
                "NULLABLE",
                "DATA_PRECISION",
                "DATA_SCALE",
                "DATA_LENGTH",
                "CHAR_LENGTH",
                "DATA_DEFAULT",
                "COMMENTS",
                "IS_PK",
                "CHAR_USED"
            },
            java.util.Arrays.stream(rows).map(row -> java.util.Arrays.copyOf(row, 11)).toArray(Object[][]::new)
        );
    }

    private static Connection preparedConnection(List<String> sql, ResultSet... resultSets) {
        return preparedConnection(sql, null, resultSets);
    }

    private static Connection preparedConnection(List<String> sql, List<String> params, ResultSet... resultSets) {
        int[] resultSetIndex = {0};
        PreparedStatement statement = proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                int current = Math.min(resultSetIndex[0], resultSets.length - 1);
                resultSetIndex[0] += 1;
                return resultSets[current];
            }
            if ("setString".equals(method.getName())) {
                if (params != null) {
                    params.add(String.valueOf(args[1]));
                }
                return null;
            }
            if ("setInt".equals(method.getName()) || "close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection indexDdlFailingConnection(List<String> sql, String failingIndex, ResultSet... resultSets) {
        int[] resultSetIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String statementSql = String.valueOf(args[0]);
                sql.add(statementSql);
                List<String> params = new ArrayList<>();
                PreparedStatement statement = proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        if (statementSql.contains("DBMS_METADATA.GET_DDL")
                            && params.size() >= 2
                            && "INDEX".equals(params.get(0))
                            && failingIndex.equals(params.get(1))) {
                            throw new SQLException("index DDL unavailable");
                        }
                        int current = Math.min(resultSetIndex[0], resultSets.length - 1);
                        resultSetIndex[0] += 1;
                        return resultSets[current];
                    }
                    if ("setString".equals(statementMethod.getName())) {
                        params.add(String.valueOf(statementArgs[1]));
                        return null;
                    }
                    if ("setInt".equals(statementMethod.getName())
                        || "close".equals(statementMethod.getName())) {
                        return null;
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection privilegeFailingDdlConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultSetIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String statementSql = String.valueOf(args[0]);
                sql.add(statementSql);
                String normalized = statementSql.toUpperCase(Locale.ROOT);
                if (normalized.contains("DBA_TAB_PRIVS")
                    || normalized.contains("ALL_TAB_PRIVS")
                    || normalized.contains("DBA_COL_PRIVS")
                    || normalized.contains("ALL_COL_PRIVS")) {
                    PreparedStatement failing = proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                        if ("executeQuery".equals(statementMethod.getName())) {
                            throw new SQLException("privilege view unavailable");
                        }
                        if ("setString".equals(statementMethod.getName())
                            || "setInt".equals(statementMethod.getName())
                            || "close".equals(statementMethod.getName())) {
                            return null;
                        }
                        return defaultValue(statementMethod.getReturnType());
                    });
                    return failing;
                }
                PreparedStatement statement = proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        int current = Math.min(resultSetIndex[0], resultSets.length - 1);
                        resultSetIndex[0] += 1;
                        return resultSets[current];
                    }
                    if ("setString".equals(statementMethod.getName())
                        || "setInt".equals(statementMethod.getName())
                        || "close".equals(statementMethod.getName())) {
                        return null;
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection dbaFallbackPrivilegeConnection(List<String> sql, ResultSet... resultSets) {
        int[] resultSetIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                String statementSql = String.valueOf(args[0]);
                sql.add(statementSql);
                String normalized = statementSql.toUpperCase(Locale.ROOT);
                if (normalized.contains("DBA_TAB_PRIVS") || normalized.contains("DBA_COL_PRIVS")) {
                    PreparedStatement failing = proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                        if ("executeQuery".equals(statementMethod.getName())) {
                            throw new SQLException("DBA privilege view unavailable");
                        }
                        if ("setString".equals(statementMethod.getName())
                            || "setInt".equals(statementMethod.getName())
                            || "close".equals(statementMethod.getName())) {
                            return null;
                        }
                        return defaultValue(statementMethod.getReturnType());
                    });
                    return failing;
                }
                PreparedStatement statement = proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    if ("executeQuery".equals(statementMethod.getName())) {
                        int current = Math.min(resultSetIndex[0], resultSets.length - 1);
                        resultSetIndex[0] += 1;
                        return resultSets[current];
                    }
                    if ("setString".equals(statementMethod.getName())
                        || "setInt".equals(statementMethod.getName())
                        || "close".equals(statementMethod.getName())) {
                        return null;
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection schemaConnection(List<String> sql, ResultSet resultSet) {
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return resultSet;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection currentSchemaColumnConnection(List<String> sql, List<String> params, ResultSet currentSchema, ResultSet columns) {
        Statement schemaStatement = proxy(Statement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return currentSchema;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        PreparedStatement columnStatement = proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                return columns;
            }
            if ("setString".equals(method.getName())) {
                params.add(String.valueOf(args[1]));
                return null;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return schemaStatement;
            }
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return columnStatement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection objectSourceConnection(List<String> sql, List<String> params, ResultSet resultSet) {
        PreparedStatement statement = objectSourceStatement(params, resultSet, false);
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection objectSourceFallbackConnection(List<String> sql, List<String> params, ResultSet fallbackResultSet) {
        int[] statementIndex = {0};
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                boolean fail = statementIndex[0]++ == 0;
                return objectSourceStatement(params, fallbackResultSet, fail);
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement objectSourceStatement(List<String> params, ResultSet resultSet, boolean fail) {
        return proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                if (fail) {
                    throw new SQLException("DBMS_METADATA is unavailable");
                }
                return resultSet;
            }
            if ("setString".equals(method.getName())) {
                params.add(String.valueOf(args[1]));
                return null;
            }
            if ("close".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection executionConnection(List<String> sql) {
        return executionConnection(sql, new ArrayList<>(), List.of());
    }

    private static Connection preparedExecutionConnection(java.util.function.Function<String, PreparedStatement> prepare) {
        Connection delegate = executionConnection(new ArrayList<>());
        return proxy(Connection.class, (method, args) ->
            "prepareStatement".equals(method.getName()) ? prepare.apply((String) args[0]) : method.invoke(delegate, args));
    }

    private static Connection transactionConnection(List<String> calls) {
        return transactionConnection(calls, new boolean[] {false});
    }

    private static Connection transactionConnection(List<String> calls, boolean[] failCommit) {
        boolean[] autoCommit = {true};
        return proxy(Connection.class, (method, args) -> {
            switch (method.getName()) {
                case "getAutoCommit":
                    return autoCommit[0];
                case "setAutoCommit":
                    autoCommit[0] = (Boolean) args[0];
                    calls.add("setAutoCommit:" + autoCommit[0]);
                    return null;
                case "commit":
                    calls.add("commit");
                    if (failCommit[0]) {
                        throw new SQLException("commit failed");
                    }
                    return null;
                case "rollback":
                    calls.add("rollback");
                    return null;
                case "isClosed":
                    return false;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection executionConnection(
        List<String> sql,
        List<Integer> queryTimeouts,
        List<SQLException> alterFailures
    ) {
        int[] alterFailureIndex = {0};
        Statement statement = proxy(Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                String statementSql = String.valueOf(args[0]);
                sql.add(statementSql);
                if (statementSql.startsWith("ALTER SESSION") && alterFailureIndex[0] < alterFailures.size()) {
                    throw alterFailures.get(alterFailureIndex[0]++);
                }
                return false;
            }
            if ("getUpdateCount".equals(method.getName())) {
                return 0;
            }
            if ("setQueryTimeout".equals(method.getName())) {
                queryTimeouts.add(((Number) args[0]).intValue());
                return null;
            }
            if ("close".equals(method.getName()) || "setMaxRows".equals(method.getName())
                || "setFetchSize".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection queryConnection(ResultSet resultSet) {
        Statement statement = proxy(Statement.class, (method, args) -> {
            switch (method.getName()) {
                case "execute":
                    return !String.valueOf(args[0]).startsWith("ALTER SESSION");
                case "getResultSet":
                    return resultSet;
                case "getUpdateCount":
                    return 0;
                case "close":
                case "setMaxRows":
                case "setFetchSize":
                case "setQueryTimeout":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) {
                return statement;
            }
            if ("isClosed".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Connection auditTimingConnection(int auditRows, long returnedRows, boolean denied,
                                                    List<String> sql, List<String> parameters, List<Integer> maxRows) {
        ResultSet trace = resultSet(new String[]{"TRACE_ID"}, new Object[][]{{"trace-1"}});
        int[] auditIndex = {-1};
        ResultSet audit = proxy(ResultSet.class, (method, args) -> {
            switch (method.getName()) {
                case "next":
                    auditIndex[0]++;
                    return auditIndex[0] < auditRows;
                case "getLong":
                    return ((Number) args[0]).intValue() == 1 ? 370L : returnedRows;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Statement traceStatement = proxy(Statement.class, (method, args) -> {
            if ("setQueryTimeout".equals(method.getName())) Assertions.assertEquals(1, args[0]);
            if ("setMaxRows".equals(method.getName())) maxRows.add((Integer) args[0]);
            if ("executeQuery".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return trace;
            }
            return defaultValue(method.getReturnType());
        });
        PreparedStatement auditStatement = proxy(PreparedStatement.class, (method, args) -> {
            if ("setQueryTimeout".equals(method.getName())) Assertions.assertEquals(1, args[0]);
            if ("setMaxRows".equals(method.getName())) maxRows.add((Integer) args[0]);
            if ("setString".equals(method.getName())) parameters.add(String.valueOf(args[1]));
            if ("executeQuery".equals(method.getName())) {
                if (denied) throw new SQLException("audit access denied", "42000", 1044);
                return audit;
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return traceStatement;
            if ("prepareStatement".equals(method.getName())) {
                sql.add(String.valueOf(args[0]));
                return auditStatement;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet blobResultSet() {
        String[] columns = {"PAYLOAD", "EMPTY_PAYLOAD", "DESCRIPTION"};
        int[] sqlTypes = {Types.BLOB, Types.BLOB, Types.VARCHAR};
        String[] typeNames = {"BLOB", "BLOB", "VARCHAR2"};
        int[] rowIndex = {-1};
        boolean[] wasNull = {false};
        ResultSetMetaData metadata = proxy(ResultSetMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getColumnCount":
                    return columns.length;
                case "getColumnLabel":
                    return columns[((Number) args[0]).intValue() - 1];
                case "getColumnType":
                    return sqlTypes[((Number) args[0]).intValue() - 1];
                case "getColumnTypeName":
                    return typeNames[((Number) args[0]).intValue() - 1];
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        return proxy(ResultSet.class, (method, args) -> {
            switch (method.getName()) {
                case "next":
                    rowIndex[0] += 1;
                    return rowIndex[0] == 0;
                case "getMetaData":
                    return metadata;
                case "getBytes":
                    int bytesColumn = ((Number) args[0]).intValue();
                    if (bytesColumn == 1) {
                        wasNull[0] = false;
                        return new byte[]{0x01, 0x2A, (byte) 0xFF};
                    }
                    if (bytesColumn == 2) {
                        wasNull[0] = true;
                        return null;
                    }
                    throw new AssertionError("Text columns should not be read with getBytes");
                case "getString":
                    int stringColumn = ((Number) args[0]).intValue();
                    if (stringColumn != 3) {
                        throw new SQLFeatureNotSupportedException("ORA_BLOB.getString() is unsupported");
                    }
                    wasNull[0] = false;
                    return "plain text";
                case "wasNull":
                    return wasNull[0];
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet resultSet(String[] columns, Object[][] rows) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            switch (method.getName()) {
                case "next":
                    index[0] += 1;
                    return index[0] < rows.length;
                case "getString":
                    Object value = columnValue(columns, rows[index[0]], args[0]);
                    return value == null ? null : String.valueOf(value);
                case "getObject":
                    return columnValue(columns, rows[index[0]], args[0]);
                case "getInt":
                    Object intValue = columnValue(columns, rows[index[0]], args[0]);
                    if (intValue instanceof Number) {
                        return ((Number) intValue).intValue();
                    }
                    if (intValue == null) {
                        return 0;
                    }
                    return Integer.parseInt(String.valueOf(intValue));
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static Object columnValue(String[] columns, Object[] row, Object key) {
        if (key instanceof Number) {
            return row[((Number) key).intValue() - 1];
        }
        for (int i = 0; i < columns.length; i++) {
            if (columns[i].equalsIgnoreCase(String.valueOf(key))) {
                return row[i];
            }
        }
        return null;
    }

    private static CompletionAssistantRequest completionRequest(
        String schema,
        String parentSchema,
        String mask,
        boolean globalSearch
    ) {
        CompletionAssistantRequest request = new CompletionAssistantRequest();
        setField(request, "database", "OBORCL");
        setField(request, "schema", schema);
        setField(request, "parent_schema", parentSchema);
        setField(request, "mask", mask);
        setField(request, "global_search", globalSearch);
        setField(request, "max_results", 20);
        setField(request, "object_kinds", List.of(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW));
        return request;
    }

    private static void setField(Object target, String name, Object value) {
        try {
            var field = target.getClass().getDeclaredField(name);
            field.setAccessible(true);
            field.set(target, value);
        } catch (ReflectiveOperationException e) {
            throw new RuntimeException(e);
        }
    }

    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                return handler.handle(method, args == null ? new Object[0] : args);
            }
        };
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler));
    }

    private static Object defaultValue(Class<?> type) {
        if (type == Boolean.TYPE) return false;
        if (type == Byte.TYPE) return (byte) 0;
        if (type == Short.TYPE) return (short) 0;
        if (type == Integer.TYPE) return 0;
        if (type == Long.TYPE) return 0L;
        if (type == Float.TYPE) return 0f;
        if (type == Double.TYPE) return 0d;
        if (type == Character.TYPE) return (char) 0;
        return null;
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args) throws Throwable;
    }
}

package com.dbx.agent;

import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import javax.sql.rowset.serial.SerialBlob;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class JdbcExecutorTest {
    @Test
    void executeAllPreservesPrintMessagesAlongsideRows() {
        CountingResultSetFixture rows = countingResultSet(new Object[][]{{1, "value"}});
        List<QueryResult> results = JdbcExecutor.INSTANCE.executeAll(
            executionConnection(true, -1, new SQLWarning("printed", "01000", 42), new AtomicInteger(), rows.resultSet(), null),
            "SELECT; PRINT", 10, null, 5, JdbcExecutor.INSTANCE::defaultResultValue);
        assertEquals("printed", results.get(0).getMessages().get(0).get("message"));
        assertEquals("42", results.get(0).getMessages().get(0).get("code"));
        assertEquals(1, results.get(0).getRows().size());
    }

    @Test
    void executeAllDrainsTruncatedRowsAndLaterResultsWithoutReexecuting() {
        AtomicInteger executeCalls = new AtomicInteger();
        AtomicInteger index = new AtomicInteger();
        AtomicInteger drained = new AtomicInteger();
        ResultSet first = countingResultSet(new Object[][]{{1, "a"}, {2, "b"}, {3, "c"}, {4, "d"}}).resultSet();
        ResultSet tracked = (ResultSet) Proxy.newProxyInstance(ResultSet.class.getClassLoader(), new Class<?>[]{ResultSet.class}, (ignored, method, args) -> {
            Object result = method.invoke(first, args);
            if (method.getName().equals("next") && Boolean.TRUE.equals(result)) drained.incrementAndGet();
            return result;
        });
        ResultSet second = countingResultSet(new Object[][]{{9, "last"}}).resultSet();
        Statement statement = (Statement) Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{Statement.class}, (ignored, method, args) -> {
            switch (method.getName()) {
                case "execute": executeCalls.incrementAndGet(); return true;
                case "setMaxRows": throw new AssertionError("UI retention must not cap JDBC responses");
                case "getResultSet": return index.get() == 0 ? tracked : second;
                case "getMoreResults": int next = index.incrementAndGet(); return next == 2;
                case "getUpdateCount": return index.get() == 1 ? 7 : -1;
                default: return defaultValue(method.getReturnType());
            }
        });
        Connection conn = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class}, (ignored, method, args) ->
            method.getName().equals("createStatement") ? statement : defaultValue(method.getReturnType()));
        List<QueryResult> results = JdbcExecutor.INSTANCE.executeAll(conn, "SELECT; UPDATE; SELECT", 1, null, 5,
            JdbcExecutor.INSTANCE::defaultResultValue);
        assertEquals(1, executeCalls.get());
        assertEquals(4, drained.get());
        assertEquals(3, results.size());
        assertTrue(results.get(0).getTruncated());
        assertEquals(1, results.get(0).getRows().size());
        assertEquals(7, results.get(1).getAffected_rows());
        assertEquals(9, results.get(2).getRows().get(0).get(0));
    }

    @Test
    void executeAllPropagatesLateErrorsInsteadOfReturningPartialSuccess() {
        AtomicInteger executeCalls = new AtomicInteger();
        Statement stmt = (Statement) Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{Statement.class}, (ignored, method, args) -> {
            switch (method.getName()) {
                case "execute": executeCalls.incrementAndGet(); return false;
                case "getUpdateCount": return 1;
                case "getMoreResults": throw new SQLException("late failure");
                default: return defaultValue(method.getReturnType());
            }
        });
        Connection conn = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class}, (ignored, method, args) ->
            method.getName().equals("createStatement") ? stmt : defaultValue(method.getReturnType()));
        assertThrows(RuntimeException.class, () -> JdbcExecutor.INSTANCE.executeAll(conn, "UPDATE", 1, null, 5,
            JdbcExecutor.INSTANCE::defaultResultValue));
        assertEquals(1, executeCalls.get());
    }

    @Test
    void statementRowLimitIncludesOverflowProbeWithoutIntegerOverflow() {
        assertEquals(2, JdbcExecutor.statementMaxRows(0));
        assertEquals(JdbcExecutor.DEFAULT_MAX_ROWS + 1,
            JdbcExecutor.statementMaxRows(JdbcExecutor.DEFAULT_MAX_ROWS));
        assertEquals(Integer.MAX_VALUE, JdbcExecutor.statementMaxRows(Integer.MAX_VALUE));
    }

    @Test
    void blobResultValuesPreferBlobObjectsWhenGetBytesFails() throws Exception {
        ResultSet rs = resultSet(
            new SerialBlob(new byte[]{0x01, 0x2A, (byte) 0xFF}),
            null,
            null,
            false,
            new SQLException("ORA-00932: expected NUMBER got BLOB")
        );

        assertEquals("0x012aff", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.BLOB));
        assertEquals("0x012aff", JdbcExecutor.stringResultValue(rs, 1, Types.BLOB));
    }

    @Test
    void blobResultValuesFallBackToBytesWhenObjectIsUnavailable() throws Exception {
        ResultSet rs = resultSet(null, new byte[]{0x0A, 0x0B}, null, false, null);

        assertEquals("0x0a0b", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.BLOB));
        assertEquals("0x0a0b", JdbcExecutor.stringResultValue(rs, 1, Types.BLOB));
    }

    @Test
    void blobResultValuesPreserveSqlNullWithoutReadingBytes() throws Exception {
        ResultSet rs = resultSet(
            null,
            null,
            null,
            true,
            new SQLException("getBytes should not be called for SQL NULL")
        );

        assertNull(JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.BLOB));
        assertNull(JdbcExecutor.stringResultValue(rs, 1, Types.BLOB));
    }

    @Test
    void binaryResultValuesContinueReadingBytesDirectly() throws Exception {
        ResultSet rs = resultSet(
            new SerialBlob(new byte[]{0x01}),
            new byte[]{0x02},
            null,
            false,
            null
        );

        assertEquals("0x02", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.BINARY));
        assertEquals("0x02", JdbcExecutor.stringResultValue(rs, 1, Types.BINARY));
    }

    @Test
    void defaultResultValueReadsClobColumnsAsText() throws Exception {
        ResultSet rs = resultSet(null, () -> "hello clob");

        assertEquals("hello clob", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.CLOB));
    }

    @Test
    void defaultResultValueNormalizesBlobObjectsFromFallbackTypes() throws Exception {
        ResultSet rs = resultSet(new SerialBlob(new byte[]{0x0A, 0x0B}), null, false);

        assertEquals("0x0a0b", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.OTHER));
    }

    @Test
    void defaultResultValueReturnsJsonSafeTextForNonFiniteFloats() throws Exception {
        try (Connection connection = DriverManager.getConnection(
                 "jdbc:h2:mem:nonfinite_default_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1");
             Statement statement = connection.createStatement();
             ResultSet rs = statement.executeQuery(
                 "SELECT CAST('NaN' AS DOUBLE), CAST('Infinity' AS REAL), CAST('-Infinity' AS DOUBLE)")) {
            assertTrue(rs.next());
            assertEquals("NaN", JdbcExecutor.INSTANCE.defaultResultValue(rs, 1, Types.DOUBLE));
            assertEquals("+Inf", JdbcExecutor.INSTANCE.defaultResultValue(rs, 2, Types.REAL));
            assertEquals("-Inf", JdbcExecutor.INSTANCE.defaultResultValue(rs, 3, Types.DOUBLE));
        }
    }

    @Test
    void executeReturnsJsonSafeTextForNonFiniteFloats() throws Exception {
        try (Connection connection = DriverManager.getConnection(
                 "jdbc:h2:mem:nonfinite_exec_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1")) {
            QueryResult result = JdbcExecutor.INSTANCE.execute(
                connection,
                "SELECT CAST('NaN' AS DOUBLE), CAST('Infinity' AS REAL), CAST('-Infinity' AS DOUBLE)",
                "",
                schema -> ""
            );

            assertEquals(Arrays.asList("NaN", "+Inf", "-Inf"), result.getRows().get(0));
        }
    }

    @Test
    void rowValuesNormalizesNonFiniteFloatsFromCustomReaders() throws Exception {
        try (Connection connection = DriverManager.getConnection(
                 "jdbc:h2:mem:nonfinite_reader_" + UUID.randomUUID() + ";DB_CLOSE_DELAY=-1")) {
            QueryResult result = JdbcExecutor.INSTANCE.execute(
                connection,
                "SELECT 1",
                "",
                schema -> "",
                10,
                null,
                (rs, index, sqlType) -> Double.NaN
            );

            assertEquals(Collections.singletonList("NaN"), result.getRows().get(0));
        }
    }

    @Test
    void normalizeResultValueReturnsJsonSafeTextForNonFiniteNumbers() throws Exception {
        assertEquals("NaN", JdbcExecutor.normalizeResultValue(Double.NaN));
        assertEquals("+Inf", JdbcExecutor.normalizeResultValue(Float.POSITIVE_INFINITY));
        assertEquals("-Inf", JdbcExecutor.normalizeResultValue(Double.NEGATIVE_INFINITY));
        assertEquals(Double.valueOf(1.5), JdbcExecutor.normalizeResultValue(1.5));
    }

    @Test
    void abstractAgentResultValueReturnsJsonSafeTextForNonFiniteFloats() throws Exception {
        ConfiguredJdbcAgent agent = new ConfiguredJdbcAgent(
            new JdbcAgentProfile("org.h2.Driver", "jdbc:h2:mem:abstract_nonfinite", 0, false, Set.of(), List.of("TABLE"))
        ) {};

        try (Connection connection = DriverManager.getConnection("jdbc:h2:mem:abstract_nonfinite");
             Statement statement = connection.createStatement();
             ResultSet rs = statement.executeQuery("SELECT CAST('NaN' AS DOUBLE), CAST('Infinity' AS REAL)")) {
            assertTrue(rs.next());
            assertEquals("NaN", agent.resultValue(rs, 1, Types.DOUBLE));
            assertEquals("+Inf", agent.resultValue(rs, 2, Types.REAL));
        }
    }

    @Test
    void readResultSetCachesColumnTypeMetadataAcrossRows() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{
            {1, "Ada"},
            {2, "Grace"}
        });

        QueryResult result = JdbcExecutor.INSTANCE.readResultSet(
            fixture.resultSet(),
            12L,
            10,
            JdbcExecutor.INSTANCE::defaultResultValue
        );

        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList("INTEGER", "VARCHAR"), result.getColumn_types());
        assertEquals(Arrays.asList(Arrays.asList(1, "Ada"), Arrays.asList(2, "Grace")), result.getRows());
        assertEquals(1, fixture.getMetaDataCalls());
        assertEquals(2, fixture.getColumnTypeCalls());
    }

    @Test
    void executeCountsRowRetrievalInExecutionTime() {
        // `stmt.execute()` returns before the rows are consumed, so a driver
        // that only timed that call reported a handful of milliseconds for a
        // statement whose fetch took seconds. Row retrieval has to be part of
        // the duration the caller waited for.
        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(true, -1, null, new AtomicInteger(), slowResultSet(30L), null),
            "SELECT * FROM slow_table",
            "",
            schema -> ""
        );

        assertEquals(Arrays.asList(Arrays.asList(1, "Ada"), Arrays.asList(2, "Grace")), result.getRows());
        assertTrue(
            result.getExecution_time_ms() >= 25L,
            "row retrieval must count toward execution_time_ms but was " + result.getExecution_time_ms() + "ms"
        );
    }

    @Test
    void executeCountsDriverMessageReadingInExecutionTime() {
        JdbcExecutor.StatementMessageReader reader = statement -> {
            try {
                Thread.sleep(30L);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new SQLException(error);
            }
            return Collections.singletonList("procedure output");
        };

        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(false, -1, null, new AtomicInteger(), null, null),
            "BEGIN OUTPUT_TEXT(); END;", "", schema -> "", () -> "", 100, null, 0,
            JdbcExecutor.INSTANCE::defaultResultValue, reader
        );

        assertTrue(result.getExecution_time_ms() >= 25L,
            "driver message reading must count toward execution_time_ms but was " + result.getExecution_time_ms() + "ms");
        for (boolean bounded : List.of(false, true)) {
            Connection connection = executionConnection(false, -1, null, new AtomicInteger(), null, null);
            QueryPageResult page = bounded
                ? JdbcExecutor.INSTANCE.executeBoundedPage(connection, "BEGIN OUTPUT_TEXT(); END;", "",
                    schema -> "", () -> "", new QueryPageOptions(), JdbcExecutor.INSTANCE::defaultResultValue, reader)
                : JdbcExecutor.INSTANCE.executePage(connection, "BEGIN OUTPUT_TEXT(); END;", "",
                    schema -> "", () -> "", new QueryPageOptions(), JdbcExecutor.INSTANCE::defaultResultValue, reader, false);
            assertEquals(List.of(List.of("procedure output")), page.getRows());
            assertTrue(page.getExecution_time_ms() >= 25L,
                "paged message reading must count toward execution_time_ms but was " + page.getExecution_time_ms() + "ms");
        }
    }

    @Test
    void executeReturnsMultipleStatementWarningsForNoResultStatements() {
        SQLWarning first = new SQLWarning("identity value is 443", "S0003", 7998);
        first.setNextWarning(new SQLWarning("DBCC execution completed", "S0001", 2528));
        AtomicInteger clearWarningsCalls = new AtomicInteger();

        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(false, -1, first, clearWarningsCalls, null, null),
            "DBCC CHECKIDENT ('dbo.tVillage', RESEED)",
            "",
            schema -> ""
        );

        assertEquals(Arrays.asList("Message"), result.getColumns());
        assertEquals(Arrays.asList("nvarchar"), result.getColumn_types());
        assertEquals(
            Arrays.asList(Arrays.asList("identity value is 443"), Arrays.asList("DBCC execution completed")),
            result.getRows()
        );
        assertEquals(1, clearWarningsCalls.get());
    }

    @Test
    void executeKeepsEmptyNoResultStatementsUnchangedWithoutWarnings() {
        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(false, 3, null, new AtomicInteger(), null, null),
            "UPDATE people SET active = 1",
            "",
            schema -> ""
        );

        assertEquals(Collections.emptyList(), result.getColumns());
        assertEquals(Collections.emptyList(), result.getRows());
        assertEquals(3L, result.getAffected_rows());
    }

    @Test
    void executeReturnsDriverMessagesForNoResultStatementsAndHonorsMaxRows() {
        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(false, -1, null, new AtomicInteger(), null, null),
            "CALL LOG_ONLY_PROCEDURE()",
            "",
            schema -> "",
            () -> "",
            2,
            null,
            0,
            JdbcExecutor.INSTANCE::defaultResultValue,
            statement -> Arrays.asList("first", "second", "third")
        );

        assertEquals(Arrays.asList("Message"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList("first"), Arrays.asList("second")), result.getRows());
        assertTrue(result.getTruncated());
    }

    @Test
    void executeLimitsCombinedWarningsAndDriverMessages() {
        SQLWarning first = new SQLWarning("first warning");
        first.setNextWarning(new SQLWarning("second warning"));

        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(false, -1, first, new AtomicInteger(), null, null),
            "CALL LOG_ONLY_PROCEDURE()",
            "",
            schema -> "",
            () -> "",
            1,
            null,
            0,
            JdbcExecutor.INSTANCE::defaultResultValue,
            statement -> Arrays.asList("driver message")
        );

        assertEquals(Arrays.asList("Message"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList("first warning")), result.getRows());
        assertTrue(result.getTruncated());
    }

    @Test
    void executePageReturnsDriverMessagesForNoResultStatements() {
        QueryPageResult result = JdbcExecutor.INSTANCE.executePage(
            executionConnection(false, -1, null, new AtomicInteger(), null, null),
            "CALL LOG_ONLY_PROCEDURE()",
            "",
            schema -> "",
            new QueryPageOptions(100, null, 100),
            JdbcExecutor.INSTANCE::defaultResultValue,
            statement -> Arrays.asList("first", "second")
        );

        assertEquals(Arrays.asList("Message"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList("first"), Arrays.asList("second")), result.getRows());
        assertFalse(result.getHas_more());
    }

    @Test
    void executePageRetainsWarningsWithoutReplacingTheResult() {
        QueryPageResult result = JdbcExecutor.INSTANCE.executePage(
            executionConnection(
                false,
                -1,
                new SQLWarning("existing paged warning"),
                new AtomicInteger(),
                null,
                null
            ),
            "CALL EXISTING_PROCEDURE()",
            "",
            schema -> "",
            new QueryPageOptions()
        );

        assertEquals(Collections.emptyList(), result.getColumns());
        assertEquals(Collections.emptyList(), result.getRows());
        assertEquals("existing paged warning", result.getMessages().get(0).get("message"));
    }

    @Test
    void executeDoesNotReplaceOrdinaryResultSetsWithWarnings() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{{1, "Ada"}});
        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(true, -1, new SQLWarning("informational"), new AtomicInteger(), fixture.resultSet(), null),
            "SELECT id, name FROM people",
            "",
            schema -> ""
        );

        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList(1, "Ada")), result.getRows());
        assertEquals("informational", result.getMessages().get(0).get("message"));
    }

    @Test
    void executeRetainsRowsAndAddsDriverMessagesWhenResultSetCompletes() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{{1, "Ada"}});
        boolean[] closed = {false};
        JdbcExecutor.StatementMessageReader reader = new JdbcExecutor.StatementMessageReader() {
            @Override
            public List<String> read(Statement statement) {
                return Collections.emptyList();
            }

            @Override
            public List<String> close(Statement statement) {
                closed[0] = true;
                return Arrays.asList("procedure output");
            }
        };

        QueryResult result = JdbcExecutor.INSTANCE.execute(
            executionConnection(true, -1, null, new AtomicInteger(), fixture.resultSet(), null),
            "BEGIN OPEN_RESULT(); END;",
            "",
            schema -> "",
            () -> "",
            100,
            null,
            0,
            JdbcExecutor.INSTANCE::defaultResultValue,
            reader
        );

        assertTrue(closed[0]);
        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList(1, "Ada")), result.getRows());
        assertEquals("procedure output", result.getMessages().get(0).get("message"));
    }

    @Test
    void executePageRetainsWarningsWithOrdinaryRows() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{{1, "Ada"}});
        QueryPageResult result = JdbcExecutor.INSTANCE.executePage(
            executionConnection(true, -1, new SQLWarning("notice with rows"), new AtomicInteger(), fixture.resultSet(), null),
            "SELECT id, name FROM people",
            "",
            schema -> "",
            new QueryPageOptions()
        );

        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList(1, "Ada")), result.getRows());
        assertEquals("notice with rows", result.getMessages().get(0).get("message"));
    }

    @Test
    void executeAdvancesPastUpdateCountsToTheFollowingResultSet() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{{42, "Bill_Record"}});

        QueryResult result = JdbcExecutor.INSTANCE.execute(
            updateThenResultSetConnection(1, fixture.resultSet()),
            "DECLARE @tables TABLE (id INT, name NVARCHAR(128)); INSERT INTO @tables VALUES (42, 'Bill_Record'); SELECT * FROM @tables;",
            "",
            schema -> "",
            () -> "",
            100,
            null,
            0,
            JdbcExecutor.INSTANCE::defaultResultValue,
            JdbcExecutor.StatementMessageReader.NONE,
            true
        );

        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList(42, "Bill_Record")), result.getRows());
    }

    @Test
    void executePageAdvancesPastUpdateCountsToTheFollowingResultSet() {
        CountingResultSetFixture fixture = countingResultSet(new Object[][]{{42, "Bill_Record"}});

        QueryPageResult result = JdbcExecutor.INSTANCE.executePage(
            updateThenResultSetConnection(1, fixture.resultSet()),
            "DECLARE @tables TABLE (id INT, name NVARCHAR(128)); INSERT INTO @tables VALUES (42, 'Bill_Record'); SELECT * FROM @tables;",
            "",
            schema -> "",
            () -> "",
            new QueryPageOptions(100, null, 100),
            JdbcExecutor.INSTANCE::defaultResultValue,
            true
        );

        assertEquals(Arrays.asList("id", "name"), result.getColumns());
        assertEquals(Arrays.asList(Arrays.asList(42, "Bill_Record")), result.getRows());
    }

    @Test
    void executeStillPropagatesStatementErrors() {
        SQLException failure = new SQLException("permission denied", "42000", 229);
        RuntimeException thrown = assertThrows(
            RuntimeException.class,
            () -> JdbcExecutor.INSTANCE.execute(
                executionConnection(false, -1, null, new AtomicInteger(), null, failure),
                "DBCC CHECKIDENT ('dbo.tVillage', RESEED)",
                "",
                schema -> ""
            )
        );

        assertEquals(failure, thrown.getCause());
    }

    @Test
    void executeReportsMissingResultSetWithoutResending() {
        Connection connection = executionConnection(true, -1, null, new AtomicInteger(), null, null);
        RuntimeException thrown = assertThrows(RuntimeException.class, () -> JdbcExecutor.INSTANCE.execute(
            connection, "SELECT * FROM events", "", schema -> ""
        ));
        assertTrue(thrown.getCause() instanceof SQLException);
        assertEquals("HY000", ((SQLException) thrown.getCause()).getSQLState());
    }

    @Test
    void schemaSwitcherPrefersDriverSpecificSql() throws Exception {
        List<String> calls = new ArrayList<>();

        JdbcSchemaSwitcher.apply(schemaConnection(calls, false), "APP", schema -> "USE " + schema);

        assertEquals(Arrays.asList("execute:USE APP"), calls);
    }

    @Test
    void schemaSwitcherReturnsTheSchemaSqlErrorWithoutChangingCatalog() {
        List<String> calls = new ArrayList<>();

        SQLException error = assertThrows(
            SQLException.class, () -> JdbcSchemaSwitcher.apply(schemaConnection(calls, true), "APP", schema -> "SET SCHEMA " + schema)
        );

        assertEquals("42501", error.getSQLState());
        assertEquals(Arrays.asList("execute:SET SCHEMA APP"), calls);
    }

    @Test
    void schemaSwitcherRespectsDriverManagedContext() throws Exception {
        List<String> calls = new ArrayList<>();
        JdbcSchemaSwitcher.apply(schemaConnection(calls, false), "APP", schema -> "");
        assertTrue(calls.isEmpty());
    }

    @Test
    void schemaSwitcherUsesAndRestoresAnExplicitNativeSetter() throws Exception {
        List<String> calls = new ArrayList<>();
        Connection connection = schemaConnection(calls, false);
        JdbcSchemaSwitcher.apply(connection, "APP", schema -> null);
        assertTrue(JdbcSchemaSwitcher.resetBeforeReturn(connection));
        assertEquals(Arrays.asList("setSchema:APP", "setSchema:ORIGINAL"), calls);
    }

    @Test
    void nativeSchemaFailureAbortsTheQueryWithoutChangingCatalog() {
        List<String> calls = new ArrayList<>();
        Connection connection = schemaConnection(calls, true);
        RuntimeException error = assertThrows(RuntimeException.class, () ->
            JdbcExecutor.INSTANCE.execute(connection, "DELETE FROM entries", "APP", schema -> null)
        );
        assertEquals("42501", ((SQLException) error.getCause()).getSQLState());
        assertEquals(Arrays.asList("setSchema:APP"), calls);
    }

    @Test
    void schemaSwitcherRestoresOriginalContextWhenNextQueryHasNoSchema() throws Exception {
        List<String> calls = new ArrayList<>();
        Connection connection = schemaConnection(calls, false);

        JdbcSchemaSwitcher.apply(connection, "APP", schema -> "SET search_path TO " + schema, () -> "RESET search_path");
        JdbcSchemaSwitcher.apply(connection, null, schema -> "SET search_path TO " + schema, () -> "RESET search_path");

        assertEquals(Arrays.asList("execute:SET search_path TO APP", "execute:RESET search_path"), calls);
    }

    private static ResultSet resultSet(byte[] bytes, StringSupplier stringSupplier) {
        return resultSet(bytes, stringSupplier, false);
    }

    private static Connection schemaConnection(List<String> calls, boolean failSchemaSql) {
        InvocationHandler handler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "createStatement":
                    return schemaStatement(calls, failSchemaSql);
                case "getSchema":
                    return "ORIGINAL";
                case "setSchema":
                    calls.add("setSchema:" + args[0]);
                    if (failSchemaSql && "APP".equals(args[0])) {
                        throw new SQLException("schema permission denied", "42501");
                    }
                    return null;
                case "setCatalog":
                    calls.add("setCatalog:" + args[0]);
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class}, handler);
    }

    private static Statement schemaStatement(List<String> calls, boolean failSchemaSql) {
        InvocationHandler handler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "execute":
                    calls.add("execute:" + args[0]);
                    if (failSchemaSql) {
                        throw new SQLException("schema permission denied", "42501");
                    }
                    return false;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        return (Statement) Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{Statement.class}, handler);
    }

    private static CountingResultSetFixture countingResultSet(Object[][] rows) {
        String[] labels = {"id", "name"};
        int[] sqlTypes = {Types.INTEGER, Types.VARCHAR};
        String[] typeNames = {"INTEGER", "VARCHAR"};
        AtomicInteger cursor = new AtomicInteger(-1);
        AtomicInteger getMetaDataCalls = new AtomicInteger();
        AtomicInteger getColumnTypeCalls = new AtomicInteger();

        InvocationHandler metaHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "getColumnCount":
                    return labels.length;
                case "getColumnLabel":
                    return labels[(Integer) args[0] - 1];
                case "getColumnType":
                    getColumnTypeCalls.incrementAndGet();
                    return sqlTypes[(Integer) args[0] - 1];
                case "getColumnTypeName":
                    return typeNames[(Integer) args[0] - 1];
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        ResultSetMetaData metadata = (ResultSetMetaData) Proxy.newProxyInstance(
            ResultSetMetaData.class.getClassLoader(),
            new Class<?>[]{ResultSetMetaData.class},
            metaHandler
        );

        InvocationHandler resultSetHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "getMetaData":
                    getMetaDataCalls.incrementAndGet();
                    return metadata;
                case "next":
                    return cursor.incrementAndGet() < rows.length;
                case "getInt":
                    return ((Number) currentCell(rows, cursor.get(), (Integer) args[0])).intValue();
                case "getString":
                    Object value = currentCell(rows, cursor.get(), (Integer) args[0]);
                    return value == null ? null : value.toString();
                case "wasNull":
                    return false;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        ResultSet resultSet = (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[]{ResultSet.class},
            resultSetHandler
        );
        return new CountingResultSetFixture(resultSet, getMetaDataCalls, getColumnTypeCalls);
    }

    private static Object currentCell(Object[][] rows, int rowIndex, int columnIndex) {
        return rows[rowIndex][columnIndex - 1];
    }

    /** Result set whose cursor advances slowly, emulating a remote fetch. */
    private static ResultSet slowResultSet(long perRowDelayMs) {
        Object[][] rows = {
            {1, "Ada"},
            {2, "Grace"}
        };
        String[] labels = {"id", "name"};
        int[] sqlTypes = {Types.INTEGER, Types.VARCHAR};
        String[] typeNames = {"INTEGER", "VARCHAR"};
        AtomicInteger cursor = new AtomicInteger(-1);

        InvocationHandler metaHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "getColumnCount":
                    return labels.length;
                case "getColumnLabel":
                    return labels[(Integer) args[0] - 1];
                case "getColumnType":
                    return sqlTypes[(Integer) args[0] - 1];
                case "getColumnTypeName":
                    return typeNames[(Integer) args[0] - 1];
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        ResultSetMetaData metadata = (ResultSetMetaData) Proxy.newProxyInstance(
            ResultSetMetaData.class.getClassLoader(),
            new Class<?>[]{ResultSetMetaData.class},
            metaHandler
        );

        InvocationHandler resultSetHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "getMetaData":
                    return metadata;
                case "next":
                    int nextIndex = cursor.incrementAndGet();
                    if (nextIndex >= rows.length) {
                        return false;
                    }
                    Thread.sleep(perRowDelayMs);
                    return true;
                case "getObject":
                case "getInt":
                case "getString":
                    Object cell = currentCell(rows, cursor.get(), (Integer) args[0]);
                    if (method.getName().equals("getInt")) {
                        return ((Number) cell).intValue();
                    }
                    return method.getName().equals("getObject") ? cell : String.valueOf(cell);
                case "wasNull":
                    return false;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        return (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[]{ResultSet.class},
            resultSetHandler
        );
    }

    private static ResultSet resultSet(Object objectValue, StringSupplier stringSupplier, boolean wasNull) {
        byte[] bytesValue = objectValue instanceof byte[] ? (byte[]) objectValue : null;
        return resultSet(objectValue, bytesValue, stringSupplier, wasNull, null);
    }

    private static ResultSet resultSet(
        Object objectValue,
        byte[] bytesValue,
        StringSupplier stringSupplier,
        boolean wasNull,
        SQLException getBytesFailure
    ) {
        InvocationHandler handler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "getObject":
                    return objectValue;
                case "getBytes":
                    if (getBytesFailure != null) {
                        throw getBytesFailure;
                    }
                    return bytesValue;
                case "getString":
                    return stringSupplier == null ? null : stringSupplier.get();
                case "wasNull":
                    return wasNull;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        return (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[]{ResultSet.class},
            handler
        );
    }

    private static Connection executionConnection(
        boolean hasResultSet,
        int updateCount,
        SQLWarning warning,
        AtomicInteger clearWarningsCalls,
        ResultSet resultSet,
        SQLException executeFailure
    ) {
        InvocationHandler statementHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "execute":
                    if (executeFailure != null) {
                        throw executeFailure;
                    }
                    return hasResultSet;
                case "executeQuery":
                    throw new AssertionError("The submitted statement must not be executed again");
                case "getResultSet":
                    return resultSet;
                case "getUpdateCount":
                    return updateCount;
                case "getWarnings":
                    return warning;
                case "clearWarnings":
                    clearWarningsCalls.incrementAndGet();
                    return null;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        Statement statement = (Statement) Proxy.newProxyInstance(
            Statement.class.getClassLoader(),
            new Class<?>[]{Statement.class},
            statementHandler
        );
        InvocationHandler connectionHandler = (Object unused, Method method, Object[] args) -> {
            if (method.getName().equals("createStatement")) {
                return statement;
            }
            return defaultValue(method.getReturnType());
        };
        return (Connection) Proxy.newProxyInstance(
            Connection.class.getClassLoader(),
            new Class<?>[]{Connection.class},
            connectionHandler
        );
    }

    private static Connection updateThenResultSetConnection(int updateCount, ResultSet resultSet) {
        AtomicInteger resultIndex = new AtomicInteger();
        InvocationHandler statementHandler = (Object unused, Method method, Object[] args) -> {
            switch (method.getName()) {
                case "execute":
                    return false;
                case "getUpdateCount":
                    return resultIndex.get() == 0 ? updateCount : -1;
                case "getMoreResults":
                    return resultIndex.incrementAndGet() == 1;
                case "getResultSet":
                    return resultSet;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        };
        Statement statement = (Statement) Proxy.newProxyInstance(
            Statement.class.getClassLoader(),
            new Class<?>[]{Statement.class},
            statementHandler
        );
        InvocationHandler connectionHandler = (Object unused, Method method, Object[] args) -> {
            if (method.getName().equals("createStatement")) {
                return statement;
            }
            return defaultValue(method.getReturnType());
        };
        return (Connection) Proxy.newProxyInstance(
            Connection.class.getClassLoader(),
            new Class<?>[]{Connection.class},
            connectionHandler
        );
    }

    private static Object defaultValue(Class<?> type) {
        if (type == Boolean.TYPE) {
            return false;
        }
        if (type == Byte.TYPE) {
            return (byte) 0;
        }
        if (type == Short.TYPE) {
            return (short) 0;
        }
        if (type == Integer.TYPE) {
            return 0;
        }
        if (type == Long.TYPE) {
            return 0L;
        }
        if (type == Float.TYPE) {
            return 0f;
        }
        if (type == Double.TYPE) {
            return 0.0d;
        }
        if (type == Character.TYPE) {
            return '\0';
        }
        return null;
    }

    private interface StringSupplier {
        String get() throws Exception;
    }

    private static final class CountingResultSetFixture {
        private final ResultSet resultSet;
        private final AtomicInteger getMetaDataCalls;
        private final AtomicInteger getColumnTypeCalls;

        private CountingResultSetFixture(
            ResultSet resultSet,
            AtomicInteger getMetaDataCalls,
            AtomicInteger getColumnTypeCalls
        ) {
            this.resultSet = resultSet;
            this.getMetaDataCalls = getMetaDataCalls;
            this.getColumnTypeCalls = getColumnTypeCalls;
        }

        private ResultSet resultSet() {
            return resultSet;
        }

        private int getMetaDataCalls() {
            return getMetaDataCalls.get();
        }

        private int getColumnTypeCalls() {
            return getColumnTypeCalls.get();
        }
    }
}

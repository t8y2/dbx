package com.dbx.agent;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.SQLWarning;
import java.sql.SQLXML;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;
import java.util.function.Supplier;

public final class JdbcExecutor {
    public static final JdbcExecutor INSTANCE = new JdbcExecutor();
    public static final int DEFAULT_MAX_ROWS = 10000;
    public static final long QUERY_SESSION_IDLE_TIMEOUT_MILLIS = 10 * 60 * 1000L;

    private final ConcurrentHashMap<String, QuerySession> sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, QuerySession> tableReadSessions = new ConcurrentHashMap<>();
    private final java.util.Set<Statement> activeStatements = ConcurrentHashMap.newKeySet();
    private final java.util.Set<NativeOperation> nativeOperations = ConcurrentHashMap.newKeySet();

    public JdbcExecutor() {
    }

    public static JdbcExecutor current() {
        return AgentExecutionContext.jdbcExecutor();
    }

    /** Latch cancellation across the sequential statements of one native driver operation. */
    public NativeOperation beginNativeOperation() {
        return beginNativeOperation(false);
    }

    NativeOperation beginRoutineOperation() {
        return beginNativeOperation(true);
    }

    private NativeOperation beginNativeOperation(boolean routine) {
        NativeOperation operation = new NativeOperation(routine);
        nativeOperations.add(operation);
        return operation;
    }

    public final class NativeOperation implements AutoCloseable {
        private final java.util.concurrent.atomic.AtomicBoolean cancelled = new java.util.concurrent.atomic.AtomicBoolean();
        private final NativeOperation parent = AgentExecutionContext.statementOperation();
        private final Set<Statement> routineStatements;

        private NativeOperation(boolean routine) {
            routineStatements = routine ? java.util.concurrent.ConcurrentHashMap.newKeySet() : null;
        }

        public void checkCancelled() {
            if (parent != null) parent.checkCancelled();
            if (cancelled.get()) {
                throw new java.util.concurrent.CancellationException("Native JDBC operation cancelled");
            }
        }

        void cancelRoutine() throws SQLException {
            if (!cancelled.compareAndSet(false, true)) return;
            SQLException failure = null;
            for (Statement statement : routineStatements) {
                try {
                    statement.cancel();
                } catch (SQLException error) {
                    if (failure == null) failure = error;
                    else failure.addSuppressed(error);
                }
            }
            if (failure != null) throw failure;
        }

        @Override
        public void close() {
            nativeOperations.remove(this);
        }
    }
    /** Apply the current RPC timeout to a native-driver statement. */
    public void applyStatementTimeout(Statement statement) throws SQLException {
        int timeoutSecs = AgentExecutionContext.statementTimeoutSecs();
        if (timeoutSecs > 0) statement.setQueryTimeout(timeoutSecs);
    }

    /** Register native-driver statements with this session's cancellation boundary. */
    public <S extends Statement> TrackedStatement<S> trackStatement(S statement) {
        java.util.Objects.requireNonNull(statement, "statement");
        activeStatements.add(statement);
        NativeOperation operation = AgentExecutionContext.statementOperation();
        if (operation != null && operation.routineStatements != null) operation.routineStatements.add(statement);
        return new TrackedStatement<>(statement, operation);
    }

    /** Owns the original JDBC Statement without changing its identity or unwrap behavior. */
    public final class TrackedStatement<S extends Statement> implements AutoCloseable {
        private final S statement;
        private boolean closed;
        private boolean closeConfirmed;
        private final NativeOperation operation;

        private TrackedStatement(S statement, NativeOperation operation) {
            this.statement = statement;
            this.operation = operation;
        }

        public S statement() {
            return statement;
        }

        public boolean closeConfirmed() { return closeConfirmed; }

        @Override
        public void close() throws SQLException {
            if (closed) return;
            closed = true;
            try {
                statement.close();
                closeConfirmed = true;
            } finally {
                activeStatements.remove(statement);
                if (operation != null && operation.routineStatements != null) operation.routineStatements.remove(statement);
            }
        }
    }
    public static int statementMaxRows(int maxRows) {
        int effectiveMaxRows = Math.max(maxRows, 1);
        return effectiveMaxRows == Integer.MAX_VALUE ? Integer.MAX_VALUE : effectiveMaxRows + 1;
    }

    /** Execute one batch once, consuming every row and response even when retention is capped. */
    public List<QueryResult> executeAll(Connection conn, String sql, int maxRows, Integer fetchSize,
        int timeoutSecs, ResultValueReader valueReader) {
        return executeAll(conn, sql, maxRows, fetchSize, timeoutSecs, valueReader, StatementMessageReader.NONE);
    }

    public List<QueryResult> executeAll(Connection conn, String sql, int maxRows, Integer fetchSize,
        int timeoutSecs, ResultValueReader valueReader, String schema, Function<String, String> setSchemaSql,
        StatementMessageReader messageReader) {
        return unchecked(() -> {
            applySchema(conn, schema, setSchemaSql, () -> "");
            return executeAll(conn, trimSql(sql), maxRows, fetchSize, timeoutSecs, valueReader, messageReader);
        });
    }

    private List<QueryResult> executeAll(Connection conn, String sql, int maxRows, Integer fetchSize,
        int timeoutSecs, ResultValueReader valueReader, StatementMessageReader messageReader) {
        return unchecked(() -> {
            long start = System.currentTimeMillis();
            int retainedRows = Math.max(maxRows, 1);
            List<QueryResult> results = new ArrayList<>();
            try (Statement stmt = conn.createStatement()) {
                activeStatements.add(stmt);
                try {
                    // setMaxRows can truncate the server response; cap retained rows instead.
                    applyQueryTimeout(stmt, timeoutSecs);
                    if (fetchSize != null && fetchSize > 0) stmt.setFetchSize(fetchSize);
                    boolean hasResult = stmt.execute(sql);
                    // The DM driver may replace the statement's print buffer on getMoreResults().
                    List<String> output = readBatchMessages(messageReader, stmt);
                    while (true) {
                        if (hasResult) {
                            try (ResultSet rs = stmt.getResultSet()) {
                                QueryResult result = readResultSet(rs, System.currentTimeMillis() - start, retainedRows, valueReader);
                                if (result.getTruncated()) {
                                    while (rs.next()) { /* fully consume rows beyond the UI limit */ }
                                }
                                results.add(result);
                            }
                        } else {
                            int count = stmt.getUpdateCount();
                            if (count < 0) break;
                            results.add(new QueryResult(Collections.emptyList(), Collections.emptyList(), count,
                                System.currentTimeMillis() - start, false));
                        }
                        appendStatementWarnings(results.get(results.size() - 1), stmt);
                        hasResult = stmt.getMoreResults();
                    }
                    if (results.isEmpty()) results.add(new QueryResult(Collections.emptyList(), Collections.emptyList(),
                        0, System.currentTimeMillis() - start, false));
                    appendStatementWarnings(results.get(results.size() - 1), stmt);
                    if (output != null && !output.isEmpty()) {
                        QueryResult tabular = results.stream().filter(r -> !r.getColumns().isEmpty()).findFirst().orElse(null);
                        if (tabular == null) {
                            results.set(0, withStatementMessages(results.get(0), stmt, retainedRows, ignored -> output));
                        } else {
                            for (String message : output) {
                                if (message != null) tabular.addInformationalMessage(message, null);
                            }
                        }
                    }
                    return results;
                } finally {
                    activeStatements.remove(stmt);
                }
            }
        });
    }

    private static List<String> readBatchMessages(StatementMessageReader reader, Statement statement) {
        try {
            return reader.read(statement);
        } catch (Exception ignored) {
            // Informational output must not fail a successfully executed procedure.
            return Collections.emptyList();
        }
    }

    private static void appendStatementWarnings(QueryResult result, Statement stmt) {
        try {
            Set<SQLWarning> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            for (SQLWarning warning = stmt.getWarnings(); warning != null && seen.add(warning); warning = warning.getNextWarning()) {
                String message = warning.getMessage();
                if (message != null && !message.isBlank()) result.addInformationalMessage(message,
                    warning.getErrorCode() == 0 ? null : Integer.toString(warning.getErrorCode()));
            }
            stmt.clearWarnings();
        } catch (SQLException ignored) {
            // Advisory warnings cannot change an already acknowledged execution.
        }
    }

    public QueryResult execute(Connection conn, String sql, String schema, Function<String, String> setSchemaSql) {
        return execute(conn, sql, schema, setSchemaSql, DEFAULT_MAX_ROWS, null, this::defaultResultValue);
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        int maxRows,
        Integer fetchSize
    ) {
        return execute(conn, sql, schema, setSchemaSql, maxRows, fetchSize, this::defaultResultValue);
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        int maxRows,
        Integer fetchSize,
        ResultValueReader valueReader
    ) {
        return execute(conn, sql, schema, setSchemaSql, maxRows, fetchSize, 0, valueReader);
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        int maxRows,
        Integer fetchSize,
        int timeoutSecs,
        ResultValueReader valueReader
    ) {
        return execute(conn, sql, schema, setSchemaSql, () -> "", maxRows, fetchSize, timeoutSecs, valueReader);
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        int maxRows,
        Integer fetchSize,
        int timeoutSecs,
        ResultValueReader valueReader
    ) {
        return execute(conn, sql, schema, setSchemaSql, resetSchemaSql, maxRows, fetchSize, timeoutSecs, valueReader, StatementMessageReader.NONE);
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        int maxRows,
        Integer fetchSize,
        int timeoutSecs,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader
    ) {
        return execute(
            conn,
            sql,
            schema,
            setSchemaSql,
            resetSchemaSql,
            maxRows,
            fetchSize,
            timeoutSecs,
            valueReader,
            statementMessageReader,
            false
        );
    }

    public QueryResult execute(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        int maxRows,
        Integer fetchSize,
        int timeoutSecs,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        boolean advancePastUpdateCounts
    ) {
        return unchecked(() -> {
            String trimmedSql = trimSql(sql);
            long start = System.currentTimeMillis();

            long phaseStarted = System.nanoTime();
            applySchema(conn, schema, setSchemaSql, resetSchemaSql);
            QueryTiming.record("schema", phaseStarted);
            phaseStarted = System.nanoTime();

            try (Statement stmt = conn.createStatement()) {
                activeStatements.add(stmt);
                try {
                int effectiveMaxRows = Math.max(maxRows, 1);
                stmt.setMaxRows(statementMaxRows(maxRows));
                applyQueryTimeout(stmt, timeoutSecs);
                if (fetchSize != null && fetchSize > 0) {
                    stmt.setFetchSize(fetchSize);
                }
                // SQL dumps often contain BEGIN/COMMIT/ROLLBACK as executable statements.
                // Do not translate them to Connection.commit(), which requires autoCommit=false.
                QueryTiming.record("statement_prepare", phaseStarted);
                phaseStarted = System.nanoTime();
                boolean hasResultSet = stmt.execute(trimmedSql);
                QueryTiming.record("jdbc_execute", phaseStarted);
                long elapsed = System.currentTimeMillis() - start;
                long affectedRows;
                if (advancePastUpdateCounts) {
                    affectedRows = 0L;
                    while (!hasResultSet) {
                        int updateCount = stmt.getUpdateCount();
                        if (updateCount < 0) {
                            break;
                        }
                        affectedRows += updateCount;
                        hasResultSet = stmt.getMoreResults();
                    }
                } else {
                    int updateCount = hasResultSet ? -1 : stmt.getUpdateCount();
                    affectedRows = updateCount >= 0 ? updateCount : 0L;
                }
                QueryResult result;
                if (hasResultSet) {
                    try (ResultSet rs = stmt.getResultSet()) {
                        result = readResultSet(rs, elapsed, effectiveMaxRows, valueReader);
                    }
                    appendStatementReaderMessages(result, stmt, statementMessageReader);
                    // `elapsed` stops at `stmt.execute()`. Retrieving and
                    // converting the rows above is frequently the dominant
                    // cost of a statement, so report the whole duration the
                    // same way the native drivers do. Without this a
                    // fetch-heavy result shows up in the UI as a few
                    // milliseconds while the caller waited for seconds.
                    result.setExecution_time_ms(System.currentTimeMillis() - start);
                } else {
                    result = new QueryResult(
                        Collections.emptyList(),
                        Collections.emptyList(),
                        affectedRows,
                        elapsed,
                        false
                    );
                }
                QueryResult completed = withStatementMessages(result, stmt, effectiveMaxRows, statementMessageReader);
                completed.setExecution_time_ms(System.currentTimeMillis() - start);
                return completed;
                } finally {
                    activeStatements.remove(stmt);
                }
            }
        });
    }

    public QueryResult readResultSet(ResultSet rs, long executionTimeMs) {
        return readResultSet(rs, executionTimeMs, DEFAULT_MAX_ROWS, this::defaultResultValue);
    }

    public QueryResult readResultSet(
        ResultSet rs,
        long executionTimeMs,
        int maxRows,
        ResultValueReader valueReader
    ) {
        return unchecked(() -> {
            long phaseStarted = System.nanoTime();
            ResultSetMetaData meta = rs.getMetaData();
            int colCount = meta.getColumnCount();
            List<String> columns = new ArrayList<>(colCount);
            List<String> columnTypes = new ArrayList<>(colCount);
            // Cache JDBC column metadata once; some drivers resolve it lazily,
            // and row reading is the hot path.
            int[] sqlTypeByIndex = new int[colCount];
            String[] typeNameByIndex = new String[colCount];
            for (int i = 1; i <= colCount; i++) {
                columns.add(meta.getColumnLabel(i));
                sqlTypeByIndex[i - 1] = safeColumnSqlType(meta, i);
                String typeName = safeColumnTypeName(meta, i);
                columnTypes.add(typeName);
                typeNameByIndex[i - 1] = typeName;
            }

            QueryTiming.record("metadata", phaseStarted);
            phaseStarted = System.nanoTime();
            List<List<Object>> rows = new ArrayList<>(initialRowCapacity(maxRows));
            boolean truncated = false;
            while (rs.next()) {
                if (rows.size() >= maxRows) {
                    truncated = true;
                    break;
                }
                rows.add(rowValues(rs, valueReader, sqlTypeByIndex, typeNameByIndex, columnTypes));
            }

            QueryTiming.record("fetch", phaseStarted);
            return new QueryResult(columns, columnTypes, rows, 0L, executionTimeMs, truncated);
        });
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql
    ) {
        return executePage(conn, sql, schema, setSchemaSql, new QueryPageOptions(), this::defaultResultValue);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        QueryPageOptions options
    ) {
        return executePage(conn, sql, schema, setSchemaSql, options, this::defaultResultValue);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, () -> "", options, valueReader, StatementMessageReader.NONE, sessions);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, () -> "", options, valueReader, statementMessageReader, sessions);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        boolean advancePastUpdateCounts
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            statementMessageReader, sessions, advancePastUpdateCounts);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader, StatementMessageReader.NONE, sessions);
    }

    public QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        boolean advancePastUpdateCounts
    ) {
        return executePage(
            conn,
            sql,
            schema,
            setSchemaSql,
            resetSchemaSql,
            options,
            valueReader,
            StatementMessageReader.NONE,
            sessions,
            advancePastUpdateCounts
        );
    }

    public QueryPageResult startTableRead(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, () -> "", options, valueReader, StatementMessageReader.NONE, tableReadSessions);
    }

    public QueryPageResult executeBoundedPage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            StatementMessageReader.NONE, sessions, false, true);
    }

    public QueryPageResult executeBoundedPage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            statementMessageReader, sessions, false, true);
    }

    public QueryPageResult executePreparedBoundedPage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            statementMessageReader, sessions, false, true, true);
    }

    public QueryPageResult startTableRead(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader
    ) {
        if (options.getMaxPageBytes() > 0) {
            return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
                StatementMessageReader.NONE, tableReadSessions, false, false, true);
        }
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader, StatementMessageReader.NONE, tableReadSessions);
    }

    private QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        ConcurrentHashMap<String, QuerySession> targetSessions
    ) {
        return executePage(
            conn,
            sql,
            schema,
            setSchemaSql,
            resetSchemaSql,
            options,
            valueReader,
            statementMessageReader,
            targetSessions,
            false
        );
    }

    private QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        ConcurrentHashMap<String, QuerySession> targetSessions,
        boolean advancePastUpdateCounts
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            statementMessageReader, targetSessions, advancePastUpdateCounts, false);
    }

    private QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        ConcurrentHashMap<String, QuerySession> targetSessions,
        boolean advancePastUpdateCounts,
        boolean boundStatementRows
    ) {
        return executePage(conn, sql, schema, setSchemaSql, resetSchemaSql, options, valueReader,
            statementMessageReader, targetSessions, advancePastUpdateCounts, boundStatementRows, false);
    }

    private QueryPageResult executePage(
        Connection conn,
        String sql,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql,
        QueryPageOptions options,
        ResultValueReader valueReader,
        StatementMessageReader statementMessageReader,
        ConcurrentHashMap<String, QuerySession> targetSessions,
        boolean advancePastUpdateCounts,
        boolean boundStatementRows,
        boolean preparedCursor
    ) {
        return unchecked(() -> {
            expireIdleSessions(targetSessions, System.currentTimeMillis(), QUERY_SESSION_IDLE_TIMEOUT_MILLIS);
            String trimmedSql = trimSql(sql);
            long start = System.currentTimeMillis();

            long phaseStarted = System.nanoTime();
            applySchema(conn, schema, setSchemaSql, resetSchemaSql);
            QueryTiming.record("schema", phaseStarted);
            phaseStarted = System.nanoTime();

            PreparedStatement prepared = preparedCursor ? conn.prepareStatement(trimmedSql) : null;
            Statement stmt = prepared == null ? conn.createStatement() : prepared;
            QuerySession createdSession = null;
            activeStatements.add(stmt);
            try {
                if (boundStatementRows) {
                    stmt.setMaxRows(statementMaxRows(options.getMaxRows()));
                }
                applyQueryTimeout(stmt, options.getTimeoutSecs());
                Integer fetchSize = options.getFetchSize();
                boolean hasFetchSize = fetchSize != null && fetchSize > 0;
                boolean hasPageBudget = options.getMaxPageBytes() > 0;
                if (hasFetchSize) {
                    stmt.setFetchSize(preparedCursor && hasPageBudget ? Math.min(fetchSize, 64) : fetchSize);
                } else if (boundStatementRows && !hasPageBudget) {
                    stmt.setFetchSize(Math.max(1, Math.min(options.getPageSize(), Math.max(options.getMaxRows(), 1))));
                }
                // Keep script transaction-control statements in the SQL stream.
                // JDBC transaction APIs are reserved for executeTransaction.
                QueryTiming.record("statement_prepare", phaseStarted);
                phaseStarted = System.nanoTime();
                boolean hasResultSet = prepared == null ? stmt.execute(trimmedSql) : prepared.execute();
                QueryTiming.record("jdbc_execute", phaseStarted);
                long elapsed = System.currentTimeMillis() - start;
                long affectedRows;
                if (advancePastUpdateCounts) {
                    affectedRows = 0L;
                    while (!hasResultSet) {
                        int updateCount = stmt.getUpdateCount();
                        if (updateCount < 0) {
                            break;
                        }
                        affectedRows += updateCount;
                        hasResultSet = stmt.getMoreResults();
                    }
                } else {
                    int updateCount = hasResultSet ? -1 : stmt.getUpdateCount();
                    affectedRows = updateCount >= 0 ? updateCount : 0L;
                }
                if (!hasResultSet) {
                    QueryResult result = new QueryResult(
                        Collections.emptyList(),
                        Collections.emptyList(),
                        affectedRows,
                        elapsed,
                        false
                    );
                    if (statementMessageReader != StatementMessageReader.NONE) {
                        result = withStatementMessages(
                            result,
                            stmt,
                            Math.max(options.getMaxRows(), 1),
                            statementMessageReader
                        );
                    } else {
                        appendStatementWarnings(result, stmt);
                    }
                    result.setExecution_time_ms(System.currentTimeMillis() - start);
                    activeStatements.remove(stmt);
                    stmt.close();
                    QueryPageResult page = new QueryPageResult(
                        result.getColumns(),
                        result.getColumn_types(),
                        result.getRows(),
                        result.getAffected_rows(),
                        result.getExecution_time_ms(),
                        result.getTruncated(),
                        null,
                        false
                    );
                    page.setMessages(result.getMessages());
                    return page;
                }

                phaseStarted = System.nanoTime();
                ResultSet rs = stmt.getResultSet();
                ResultSetMetaData meta = rs.getMetaData();
                String sessionId = UUID.randomUUID().toString();
                int colCount = meta.getColumnCount();
                List<String> columns = new ArrayList<>(colCount);
                List<String> columnTypes = new ArrayList<>(colCount);
                // Cache JDBC column metadata once; fetching a page should only read row values.
                int[] sqlTypeByIndex = new int[colCount];
                String[] typeNameByIndex = new String[colCount];
                for (int i = 1; i <= colCount; i++) {
                    columns.add(meta.getColumnLabel(i));
                    sqlTypeByIndex[i - 1] = safeColumnSqlType(meta, i);
                    String typeName = safeColumnTypeName(meta, i);
                    columnTypes.add(typeName);
                    typeNameByIndex[i - 1] = typeName;
                }
                if (preparedCursor && hasPageBudget && hasFetchSize) {
                    adjustBoundedCursorFetchSize(rs, meta, sqlTypeByIndex, options);
                }
                QuerySession session = new QuerySession(
                    sessionId,
                    stmt,
                    rs,
                    columns,
                    columnTypes,
                    sqlTypeByIndex,
                    typeNameByIndex,
                    Math.max(options.getMaxRows(), 1),
                    options.getMaxPageBytes(),
                    valueReader,
                    statementMessageReader
                );
                createdSession = session;
                targetSessions.put(sessionId, session);
                QueryTiming.record("metadata", phaseStarted);
                phaseStarted = System.nanoTime();
                QueryPageResult page = readSessionPage(targetSessions, session, options.getPageSize(), elapsed);
                QueryTiming.record("fetch", phaseStarted);
                // Same reason as `execute`: pulling the first page's rows is
                // part of the duration the caller waited for.
                page.setExecution_time_ms(System.currentTimeMillis() - start);
                return page;
            } catch (Exception e) {
                if (createdSession != null) {
                    closeSession(targetSessions, createdSession.id);
                }
                activeStatements.remove(stmt);
                try {
                    stmt.close();
                } catch (Exception ignored) {
                }
                throw e;
            }
        });
    }

    public QueryPageResult fetchPage(String sessionId, int pageSize) {
        expireIdleQuerySessions();
        return fetchSessionPage(sessions, sessionId, pageSize, "Query session not found");
    }

    public boolean closeQuerySession(String sessionId) {
        return closeSession(sessions, sessionId);
    }

    public QueryPageResult fetchTableReadPage(String sessionId, int pageSize) {
        expireIdleTableReadSessions();
        return fetchSessionPage(tableReadSessions, sessionId, pageSize, "Table read session not found");
    }

    public boolean closeTableReadSession(String sessionId) {
        return closeSession(tableReadSessions, sessionId);
    }

    public void closeAllQuerySessions() {
        closeAllSessions(sessions);
    }

    public void closeAllTableReadSessions() {
        closeAllSessions(tableReadSessions);
    }

    public void cancelActiveStatements() {
        for (NativeOperation operation : nativeOperations) {
            operation.cancelled.set(true);
        }
        for (Statement statement : activeStatements) {
            try {
                statement.cancel();
            } catch (SQLException ignored) {
            }
        }
        // Paged result sets can remain idle between fetch requests, so no
        // Statement is executing when cancellation arrives. Close those
        // session-owned cursors as part of the same cancellation boundary.
        closeAllQuerySessions();
        closeAllTableReadSessions();
    }

    public boolean hasOpenSessions() {
        return !sessions.isEmpty() || !tableReadSessions.isEmpty();
    }

    public boolean hasActiveStatements() {
        return !activeStatements.isEmpty();
    }

    public int expireIdleResources() {
        return expireIdleQuerySessions() + expireIdleTableReadSessions();
    }

    int expireIdleResources(long nowMillis, long idleTimeoutMillis) {
        return expireIdleQuerySessions(nowMillis, idleTimeoutMillis)
            + expireIdleTableReadSessions(nowMillis, idleTimeoutMillis);
    }

    public int expireIdleQuerySessions() {
        return expireIdleQuerySessions(System.currentTimeMillis(), QUERY_SESSION_IDLE_TIMEOUT_MILLIS);
    }

    public int expireIdleQuerySessions(long nowMillis, long idleTimeoutMillis) {
        return expireIdleSessions(sessions, nowMillis, idleTimeoutMillis);
    }

    public int expireIdleTableReadSessions() {
        return expireIdleTableReadSessions(System.currentTimeMillis(), QUERY_SESSION_IDLE_TIMEOUT_MILLIS);
    }

    public int expireIdleTableReadSessions(long nowMillis, long idleTimeoutMillis) {
        return expireIdleSessions(tableReadSessions, nowMillis, idleTimeoutMillis);
    }

    private int expireIdleSessions(
        ConcurrentHashMap<String, QuerySession> targetSessions,
        long nowMillis,
        long idleTimeoutMillis
    ) {
        if (idleTimeoutMillis < 0) {
            return 0;
        }
        int closed = 0;
        List<QuerySession> snapshot = new ArrayList<>(targetSessions.values());
        for (QuerySession session : snapshot) {
            boolean expired;
            synchronized (session) {
                expired = nowMillis - session.lastAccessedAtMillis >= idleTimeoutMillis;
            }
            if (expired && closeSession(targetSessions, session.id)) {
                closed += 1;
            }
        }
        return closed;
    }

    public Object defaultResultValue(ResultSet rs, int index, int sqlType) throws SQLException {
        Object value;
        switch (sqlType) {
            case Types.BIGINT:
                value = rs.getLong(index);
                break;
            case Types.INTEGER:
            case Types.SMALLINT:
            case Types.TINYINT:
                value = rs.getInt(index);
                break;
            case Types.FLOAT:
            case Types.REAL:
                value = rs.getFloat(index);
                break;
            case Types.DOUBLE:
                value = rs.getDouble(index);
                break;
            case Types.DECIMAL:
            case Types.NUMERIC:
                value = rs.getBigDecimal(index);
                break;
            case Types.BOOLEAN:
            case Types.BIT:
                value = rs.getBoolean(index);
                break;
            case Types.CHAR:
            case Types.VARCHAR:
            case Types.LONGVARCHAR:
            case Types.NCHAR:
            case Types.NVARCHAR:
            case Types.LONGNVARCHAR:
            case Types.CLOB:
            case Types.NCLOB:
                value = rs.getString(index);
                break;
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY:
                value = bytesToHex(rs.getBytes(index));
                break;
            case Types.BLOB:
                value = blobResultValue(rs, index);
                break;
            case Types.SQLXML:
                value = sqlXmlToString(rs.getSQLXML(index));
                break;
            default:
                value = normalizeResultValue(rs.getObject(index));
                break;
        }
        return rs.wasNull() ? null : normalizeNonFiniteValue(value);
    }

    /**
     * JSON has no representation for NaN or infinities. Keep the same text
     * representation the Oracle Go agent uses ("NaN", "+Inf", "-Inf") so every
     * agent can return the value instead of failing the whole RPC response.
     */
    public static Object normalizeNonFiniteValue(Object value) {
        if (value instanceof Double number) {
            return Double.isFinite(number) ? number : nonFiniteText(number);
        }
        if (value instanceof Float number) {
            return Float.isFinite(number) ? number : nonFiniteText(number.doubleValue());
        }
        return value;
    }

    private static String nonFiniteText(double value) {
        if (Double.isNaN(value)) {
            return "NaN";
        }
        return value > 0 ? "+Inf" : "-Inf";
    }

    public static Object stringResultValue(ResultSet rs, int index, int sqlType) throws SQLException {
        Object value;
        switch (sqlType) {
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY:
                value = bytesToHex(rs.getBytes(index));
                break;
            case Types.BLOB:
                value = blobResultValue(rs, index);
                break;
            case Types.SQLXML:
                value = sqlXmlToString(rs.getSQLXML(index));
                break;
            default:
                value = rs.getString(index);
                break;
        }
        return rs.wasNull() ? null : value;
    }

    private static Object blobResultValue(ResultSet rs, int index) throws SQLException {
        Object value = rs.getObject(index);
        if (value instanceof Blob || value instanceof byte[]) {
            return normalizeResultValue(value);
        }
        if (value == null && rs.wasNull()) {
            return null;
        }
        return bytesToHex(rs.getBytes(index));
    }

    public static Object normalizeResultValue(Object value) throws SQLException {
        if (value == null) {
            return null;
        }
        if (value instanceof Clob) {
            Clob clob = (Clob) value;
            return clob.getSubString(1, Math.toIntExact(clob.length()));
        }
        if (value instanceof Blob) {
            Blob blob = (Blob) value;
            return bytesToHex(blob.getBytes(1, Math.toIntExact(blob.length())));
        }
        if (value instanceof SQLXML) {
            SQLXML sqlxml = (SQLXML) value;
            return sqlxml.getString();
        }
        if (value instanceof byte[]) {
            byte[] bytes = (byte[]) value;
            return bytesToHex(bytes);
        }
        return value instanceof Number || value instanceof Boolean ? normalizeNonFiniteValue(value) : value.toString();
    }

    public static String bytesToHex(byte[] bytes) {
        if (bytes == null) {
            return null;
        }
        StringBuilder result = new StringBuilder(bytes.length * 2 + 2);
        result.append("0x");
        for (byte b : bytes) {
            result.append(Character.forDigit((b >> 4) & 0xF, 16));
            result.append(Character.forDigit(b & 0xF, 16));
        }
        return result.toString();
    }

    private static String sqlXmlToString(SQLXML value) throws SQLException {
        return value == null ? null : value.getString();
    }

    private QueryPageResult fetchSessionPage(
        ConcurrentHashMap<String, QuerySession> targetSessions,
        String sessionId,
        int pageSize,
        String missingMessage
    ) {
        QuerySession session = targetSessions.get(sessionId);
        if (session == null) {
            throw new IllegalArgumentException(missingMessage);
        }
        synchronized (session) {
            long fetchStart = System.currentTimeMillis();
            try {
                long phaseStarted = System.nanoTime();
                QueryPageResult page = readSessionPage(targetSessions, session, pageSize, 0L);
                QueryTiming.record("fetch", phaseStarted);
                // A later page reads its rows after `stmt.execute()` has long
                // returned, so it has to measure the fetch itself instead of
                // reporting 0ms while the caller waits.
                page.setExecution_time_ms(System.currentTimeMillis() - fetchStart);
                return page;
            } catch (RuntimeException | Error error) {
                closeSession(targetSessions, sessionId);
                throw error;
            }
        }
    }

    private QueryPageResult readSessionPage(
        ConcurrentHashMap<String, QuerySession> targetSessions,
        QuerySession session,
        int pageSize,
        long executionTimeMs
    ) {
        return unchecked(() -> {
            session.lastAccessedAtMillis = System.currentTimeMillis();
            int effectivePageSize = Math.max(pageSize, 1);
            List<List<Object>> rows = new ArrayList<>(initialRowCapacity(effectivePageSize));
            long pageBytes = 0;

            if (session.pendingRow != null) {
                if (session.maxPageBytes > 0) pageBytes = QueryPageBudget.rowBytes(session.pendingRow);
                rows.add(session.pendingRow);
                session.pendingRow = null;
            }

            while (rows.size() < effectivePageSize && session.rowsRead < session.maxRows
                && (session.maxPageBytes == 0 || pageBytes < session.maxPageBytes)) {
                if (!session.resultSet.next()) {
                    QueryPageResult page = sessionPageResult(session, rows, executionTimeMs, false, null, false);
                    appendStatementReaderMessages(page, closeSessionMessages(targetSessions, session.id));
                    return page;
                }
                List<Object> row = rowValues(session.resultSet, session.valueReader, session.sqlTypeByIndex, session.typeNameByIndex, session.columnTypes);
                session.rowsRead += 1;
                if (session.maxPageBytes > 0) {
                    pageBytes = QueryPageBudget.add(pageBytes, QueryPageBudget.rowBytes(row));
                    if (!rows.isEmpty() && pageBytes > session.maxPageBytes) {
                        session.pendingRow = row;
                        return sessionPageResult(session, rows, executionTimeMs, false, session.id, true);
                    }
                }
                rows.add(row);
            }

            if (session.rowsRead >= session.maxRows) {
                boolean truncated = session.resultSet.next();
                QueryPageResult page = sessionPageResult(session, rows, executionTimeMs, truncated, null, false);
                appendStatementReaderMessages(page, closeSessionMessages(targetSessions, session.id));
                return page;
            }

            if (session.maxPageBytes > 0 && (pageBytes >= session.maxPageBytes || rows.size() >= effectivePageSize)) {
                return sessionPageResult(session, rows, executionTimeMs, false, session.id, true);
            }
            boolean hasMore = session.resultSet.next();
            if (!hasMore) {
                QueryPageResult page = sessionPageResult(session, rows, executionTimeMs, false, null, false);
                appendStatementReaderMessages(page, closeSessionMessages(targetSessions, session.id));
                return page;
            }

            session.pendingRow = rowValues(session.resultSet, session.valueReader, session.sqlTypeByIndex, session.typeNameByIndex, session.columnTypes);
            session.rowsRead += 1;
            return sessionPageResult(session, rows, executionTimeMs, false, session.id, true);
        });
    }

    private static void adjustBoundedCursorFetchSize(
        ResultSet rows, ResultSetMetaData metadata, int[] types, QueryPageOptions options
    ) {
        try {
            long rowBytes = 24;
            for (int i = 0; i < types.length; i++) {
                switch (types[i]) {
                    case Types.CHAR, Types.NCHAR, Types.VARCHAR, Types.NVARCHAR -> {
                        int width = metadata.getColumnDisplaySize(i + 1);
                        if (width <= 0) return;
                        rowBytes += 24 + 6L * width;
                    }
                    case Types.NUMERIC, Types.DECIMAL, Types.BIGINT, Types.INTEGER, Types.SMALLINT, Types.TINYINT -> rowBytes += 128;
                    default -> { return; }
                }
            }
            // The driver retains its raw fetch alongside the decoded RPC page.
            long budget = Math.min(options.getMaxPageBytes() / 2L, 4L * 1024 * 1024);
            int fetchSize = (int) Math.min(Math.min(options.getPageSize(), 640), budget / rowBytes);
            if (fetchSize > 0 && fetchSize > rows.getFetchSize()) rows.setFetchSize(fetchSize);
        } catch (SQLException ignored) {
            // Metadata and fetch size are advisory. Keep the initial fetch on unsupported drivers.
        }
    }

    private static QueryPageResult sessionPageResult(
        QuerySession session,
        List<List<Object>> rows,
        long executionTimeMs,
        boolean truncated,
        String sessionId,
        boolean hasMore
    ) {
        QueryPageResult result = new QueryPageResult(session.columns, session.columnTypes, rows, 0L, executionTimeMs, truncated, sessionId, hasMore);
        QueryResult messages = new QueryResult();
        appendStatementWarnings(messages, session.statement);
        result.setMessages(messages.getMessages());
        result.setCursor_rows_read(session.rowsRead);
        return result;
    }

    private void closeAllSessions(ConcurrentHashMap<String, QuerySession> targetSessions) {
        List<String> ids = new ArrayList<>(targetSessions.keySet());
        for (String id : ids) {
            closeSession(targetSessions, id);
        }
    }

    private boolean closeSession(ConcurrentHashMap<String, QuerySession> targetSessions, String sessionId) {
        return closeSessionMessages(targetSessions, sessionId) != null;
    }

    private List<String> closeSessionMessages(ConcurrentHashMap<String, QuerySession> targetSessions, String sessionId) {
        QuerySession session = targetSessions.remove(sessionId);
        if (session == null) {
            return null;
        }
        synchronized (session) {
            activeStatements.remove(session.statement);
            try {
                session.resultSet.close();
            } catch (Exception ignored) {
            }
            List<String> messages = Collections.emptyList();
            try {
                messages = session.statementMessageReader.close(session.statement);
            } catch (Exception ignored) {
            }
            try {
                session.statement.close();
            } catch (Exception ignored) {
            }
            return messages == null ? Collections.emptyList() : messages;
        }
    }

    static String safeColumnTypeName(ResultSetMetaData meta, int columnIndex) {
        try {
            String name = meta.getColumnTypeName(columnIndex);
            return name == null ? "" : name;
        } catch (SQLException ignored) {
            return "";
        }
    }

    static int safeColumnSqlType(ResultSetMetaData meta, int columnIndex) {
        try {
            return meta.getColumnType(columnIndex);
        } catch (SQLException ignored) {
            return Types.OTHER;
        }
    }

    private List<Object> rowValues(
        ResultSet rs,
        ResultValueReader valueReader,
        int[] sqlTypeByIndex,
        String[] typeNameByIndex,
        List<String> columnTypes
    ) throws SQLException {
        int colCount = sqlTypeByIndex.length;
        List<Object> row = new ArrayList<>(colCount);
        for (int i = 1; i <= colCount; i++) {
            int sqlType = sqlTypeByIndex[i - 1];
            Object value;
            if (valueReader instanceof ColumnAwareResultValueReader) {
                String typeName = typeNameByIndex != null && i - 1 < typeNameByIndex.length
                    ? typeNameByIndex[i - 1]
                    : "";
                value = ((ColumnAwareResultValueReader) valueReader).read(rs, i, sqlType, typeName);
            } else {
                value = valueReader.read(rs, i, sqlType);
            }
            if (value instanceof SpatialValue spatialValue && valueReader instanceof ColumnTypeRefiningResultValueReader refiningReader) {
                String currentType = typeNameByIndex != null && i - 1 < typeNameByIndex.length ? typeNameByIndex[i - 1] : "";
                String refinedType = refiningReader.refineColumnTypeName(currentType, spatialValue);
                if (refinedType != null && !refinedType.equals(currentType)) {
                    if (typeNameByIndex != null && i - 1 < typeNameByIndex.length) {
                        typeNameByIndex[i - 1] = refinedType;
                    }
                    if (columnTypes != null && i - 1 < columnTypes.size()) {
                        columnTypes.set(i - 1, refinedType);
                    }
                }
            }
            row.add(normalizeNonFiniteValue(value));
        }
        return row;
    }

    private static int initialRowCapacity(int requestedRows) {
        if (requestedRows <= 0) {
            return 0;
        }
        return Math.min(requestedRows, 1024);
    }

    private void applySchema(
        Connection conn,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql
    ) throws SQLException {
        try {
            JdbcSchemaSwitcher.apply(conn, schema, setSchemaSql, resetSchemaSql);
        } catch (SQLException e) {
            throw e;
        } catch (Exception e) {
            throw new SQLException(e);
        }
    }

    private static void applyQueryTimeout(Statement stmt, int timeoutSecs) throws SQLException {
        if (timeoutSecs > 0) {
            stmt.setQueryTimeout(timeoutSecs);
        }
    }

    private static QueryResult withStatementMessages(
        QueryResult result,
        Statement stmt,
        int maxRows,
        StatementMessageReader statementMessageReader
    ) {
        if (!result.getColumns().isEmpty() || !result.getRows().isEmpty()) {
            appendStatementWarnings(result, stmt);
            return result;
        }

        List<List<Object>> rows = new ArrayList<>();
        int effectiveMaxRows = Math.max(maxRows, 1);
        boolean truncated = result.getTruncated();
        try {
            Set<SQLWarning> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            for (SQLWarning warning = stmt.getWarnings(); warning != null && seen.add(warning); warning = warning.getNextWarning()) {
                String message = warning.getMessage();
                if (message != null && !message.trim().isEmpty()) {
                    if (rows.size() >= effectiveMaxRows) {
                        truncated = true;
                        break;
                    }
                    rows.add(Collections.singletonList(message));
                    result.addInformationalMessage(message, warning.getSQLState());
                }
            }
            stmt.clearWarnings();
        } catch (SQLException ignored) {
            // Warning retrieval is advisory; a driver bug here must not turn a
            // successfully executed statement into a query failure.
        }

        try {
            List<String> messages = statementMessageReader.read(stmt);
            if (messages != null) {
                for (String message : messages) {
                    if (message == null) {
                        continue;
                    }
                    if (rows.size() >= effectiveMaxRows) {
                        truncated = true;
                        break;
                    }
                    rows.add(Collections.singletonList(message));
                    result.addInformationalMessage(message, null);
                }
            }
        } catch (Exception ignored) {
            // Driver-specific informational output is advisory, like SQLWarning.
        }

        if (rows.isEmpty()) {
            return result;
        }
        QueryResult messageResult = new QueryResult(
            Collections.singletonList("Message"),
            Collections.singletonList("nvarchar"),
            rows,
            result.getAffected_rows(),
            result.getExecution_time_ms(),
            truncated
        );
        messageResult.setMessages(result.getMessages());
        return messageResult;
    }

    private static void appendStatementReaderMessages(
        QueryResult result,
        Statement statement,
        StatementMessageReader reader
    ) {
        try {
            List<String> messages = reader.close(statement);
            if (messages != null) {
                for (String message : messages) {
                    if (message != null) result.addInformationalMessage(message, null);
                }
            }
        } catch (Exception ignored) {
            // Driver-specific informational output is advisory.
        }
    }

    private static void appendStatementReaderMessages(QueryPageResult page, List<String> messages) {
        if (messages == null || messages.isEmpty()) return;
        List<Map<String, Object>> result = new ArrayList<>(page.getMessages());
        for (String message : messages) {
            if (message != null) result.add(Map.of("severity", "INFO", "message", message));
        }
        page.setMessages(result);
    }

    private QueryResult emptyQueryResult(long start) {
        return new QueryResult(
            Collections.emptyList(),
            Collections.emptyList(),
            0L,
            System.currentTimeMillis() - start
        );
    }

    private QueryPageResult emptyQueryPageResult(long start) {
        return new QueryPageResult(
            Collections.emptyList(),
            Collections.emptyList(),
            0L,
            System.currentTimeMillis() - start
        );
    }

    static String trimSql(String sql) {
        String trimmed = stripTrailingSlashDelimiter(sql.trim());
        if (isPlSqlBlock(trimmed)) {
            return trimmed;
        }
        while (trimmed.endsWith(";")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1).trim();
        }
        return trimmed;
    }

    private static String stripTrailingSlashDelimiter(String sql) {
        String trimmed = sql.trim();
        if (!trimmed.endsWith("/")) {
            return trimmed;
        }
        int slashStart = trimmed.length() - 1;
        int lineStart = trimmed.lastIndexOf('\n', slashStart - 1) + 1;
        if (!trimmed.substring(lineStart, slashStart).trim().isEmpty()) {
            return trimmed;
        }
        String beforeSlash = trimmed.substring(0, lineStart).trim();
        return isPlSqlBlock(beforeSlash) ? beforeSlash : trimmed;
    }

    private static boolean isPlSqlBlock(String sql) {
        String upperSql = sql.toUpperCase(Locale.ROOT).trim();
        if (!upperSql.startsWith("DECLARE") && !upperSql.startsWith("BEGIN")) {
            return false;
        }
        return upperSql.matches("(?s).*\\bEND\\s+(?!IF\\b|LOOP\\b|CASE\\b)[A-Z0-9_$#]+\\s*;\\s*$")
            || upperSql.matches("(?s).*\\bEND\\s*;\\s*$");
    }

    private static <T> T unchecked(ThrowingSupplier<T> supplier) {
        try {
            return supplier.get();
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    @FunctionalInterface
    public interface ResultValueReader {
        Object read(ResultSet rs, int index, int sqlType) throws SQLException;
    }

    /** Reads driver-specific informational output that is not exposed as {@link SQLWarning}. */
    @FunctionalInterface
    public interface StatementMessageReader {
        StatementMessageReader NONE = statement -> Collections.emptyList();

        List<String> read(Statement statement) throws SQLException;

        default List<String> close(Statement statement) throws SQLException {
            return Collections.emptyList();
        }
    }

    /**
     * Optional extension of {@link ResultValueReader} that exposes the JDBC
     * {@code getColumnTypeName} alongside the SQL type code, allowing per-driver
     * agents to convert vendor-specific column types (e.g. PostGIS
     * {@code geometry}) without re-querying the metadata.
     */
    public <T> T withActiveStatement(Statement statement, SqlOperation<T> operation) throws SQLException {
        activeStatements.add(statement);
        try {
            return operation.run();
        } finally {
            activeStatements.remove(statement);
        }
    }

    @FunctionalInterface
    public interface SqlOperation<T> {
        T run() throws SQLException;
    }

    public interface ColumnAwareResultValueReader extends ResultValueReader {
        Object read(ResultSet rs, int index, int sqlType, String columnTypeName) throws SQLException;

        @Override
        default Object read(ResultSet rs, int index, int sqlType) throws SQLException {
            return read(rs, index, sqlType, safeColumnTypeName(rs.getMetaData(), index));
        }
    }

    /**
     * Optional extension of {@link ColumnAwareResultValueReader} for drivers
     * whose result metadata reports a declared domain type as a generic
     * container type. Once a cell decodes to {@link SpatialValue}, the reader
     * can refine the cached column type so later rows, null cells, and paged
     * fetches of the same column keep the semantic type.
     */
    public interface ColumnTypeRefiningResultValueReader extends ColumnAwareResultValueReader {
        default String refineColumnTypeName(String columnTypeName, SpatialValue value) {
            return columnTypeName;
        }
    }

    private interface ThrowingSupplier<T> {
        T get() throws Exception;
    }

    private static final class QuerySession {
        private final String id;
        private final Statement statement;
        private final ResultSet resultSet;
        private final List<String> columns;
        private final List<String> columnTypes;
        private final int[] sqlTypeByIndex;
        private final String[] typeNameByIndex;
        private final int maxRows;
        private final int maxPageBytes;
        private final ResultValueReader valueReader;
        private final StatementMessageReader statementMessageReader;
        private int rowsRead;
        private List<Object> pendingRow;
        private long lastAccessedAtMillis;

        private QuerySession(
            String id,
            Statement statement,
            ResultSet resultSet,
            List<String> columns,
            List<String> columnTypes,
            int[] sqlTypeByIndex,
            String[] typeNameByIndex,
            int maxRows,
            int maxPageBytes,
            ResultValueReader valueReader,
            StatementMessageReader statementMessageReader
        ) {
            this.id = id;
            this.statement = statement;
            this.resultSet = resultSet;
            this.columns = columns;
            this.columnTypes = columnTypes;
            this.sqlTypeByIndex = sqlTypeByIndex;
            this.typeNameByIndex = typeNameByIndex;
            this.maxRows = maxRows;
            this.maxPageBytes = maxPageBytes;
            this.valueReader = valueReader;
            this.statementMessageReader = statementMessageReader;
            this.lastAccessedAtMillis = System.currentTimeMillis();
        }
    }
}

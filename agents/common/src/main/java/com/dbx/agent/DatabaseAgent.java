package com.dbx.agent;

import java.sql.Connection;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

public interface DatabaseAgent {
    /** Opt in to request-boundary timing, including pooled connection lifecycle. */
    default boolean supportsQueryTiming() { return false; }

    default boolean supportsBlobBindStatements() { return false; }

    /** Opt in to an operation-owned physical connection for native Job configuration. */
    default boolean supportsNativeJobSessions() { return false; }

    /** Opt in to OB's operation-owned Legacy SUBMIT/first-commit protocol. */
    default boolean supportsNativeLegacyJobs() { return false; }

    /** Opt in only when dictionary-derived owner/name values are preserved without fallback. */
    default boolean supportsExactMetadataIdentity() { return false; }

    /**
     * Opt in when the dialect keeps temporary tables under a reserved SESSION schema that dies
     * with its physical connection (DB2), so references must stay connection-pinned.
     */
    default boolean usesSessionSchemaTemporaryTables() { return false; }

    default QueryResult executeBlobBoundStatements(List<String> previews, List<BlobBoundStatement> statements,
        String schema, int timeoutSecs, boolean transaction) {
        throw new UnsupportedOperationException("BLOB statement binding is not supported by this agent");
    }

    /** A dedicated manual transaction must never migrate to a replacement connection. */
    default boolean permitsAutomaticReconnect() { return true; }

    default List<QueryResult> executeQueryResults(String sql, String schema, ExecuteQueryOptions options) {
        throw new UnsupportedOperationException("Complete manual transaction batches are not supported by this driver");
    }


    void connect(ConnectParams params);

    boolean testConnection(ConnectParams params);

    default List<Map<String, Object>> describeConnectionParameters(ConnectParams params) {
        return Collections.emptyList();
    }

    default Map<String, Object> testConnectionWithInfo(ConnectParams params) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ok", testConnection(params));
        return result;
    }

    default Map<String, String> getDatabaseInfo() {
        return Collections.emptyMap();
    }

    default String getIdentifierQuote() {
        return "";
    }

    List<DatabaseInfo> listDatabases();

    List<String> listSchemas();

    default List<String> listSchemas(List<String> visibleSchemas) {
        if (visibleSchemas == null) {
            return listSchemas();
        }
        Set<String> visible = new HashSet<>(visibleSchemas);
        return listSchemas().stream().filter(visible::contains).collect(Collectors.toList());
    }

    List<TableInfo> listTables(String schema);

    default List<TableInfo> listTables(String schema, List<String> objectTypes) {
        return listTables(schema);
    }

    default List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        // Keep old driver overrides for object type filtering, then apply the new optional constraints locally.
        return normalized.filterTables(listTables(schema, normalized.getObjectTypes()));
    }

    default List<ObjectInfo> listObjects(String schema) {
        List<ObjectInfo> result = new ArrayList<>();
        for (TableInfo table : listTables(schema)) {
            result.add(new ObjectInfo(table.getName(), table.getTable_type(), schema, table.getComment(), table.getValid()));
        }
        return result;
    }

    default List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        return MetadataListConstraints.orNone(constraints).filterObjects(listObjects(schema));
    }

    default List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints, MetadataReadOptions options) {
        return listObjects(schema, constraints);
    }

    default List<String> listDataTypes() {
        return Collections.emptyList();
    }

    default CompletionAssistantResponse completionAssistantSearch(CompletionAssistantRequest request) {
        throw new UnsupportedOperationException("Completion assistant search is not supported by this agent");
    }

    List<ColumnInfo> getColumns(String schema, String table);

    default List<ColumnInfo> getColumnsInContext(String schema, String table, String currentSchema) {
        return getColumns(schema, table);
    }

    default ObjectSource getObjectSource(String schema, String name, String objectType) {
        throw new UnsupportedOperationException("Object source is not supported");
    }

    default ObjectSource getObjectSource(String schema, String name, String objectType, String signature) {
        return getObjectSource(schema, name, objectType);
    }

    default ObjectSource getObjectSource(String schema, String name, String objectType, MetadataReadOptions options) {
        return getObjectSource(schema, name, objectType);
    }

    default ObjectSource getObjectSourceWithOrigin(String schema, String name, String objectType) {
        return getObjectSource(schema, name, objectType);
    }

    default String getTableDdl(String schema, String table) {
        List<IndexInfo> indexes;
        try {
            indexes = listIndexes(schema, table);
        } catch (RuntimeException e) {
            indexes = Collections.emptyList();
        }

        List<ForeignKeyInfo> foreignKeys;
        try {
            foreignKeys = listForeignKeys(schema, table);
        } catch (RuntimeException e) {
            foreignKeys = Collections.emptyList();
        }

        String tableComment = null;
        try {
            tableComment = getTableComment(schema, table);
        } catch (RuntimeException e) {
            // Table comment is optional; DDL generation should still succeed without it.
        }

        return DdlBuilder.buildTableDdl(schema, table, getColumns(schema, table), indexes, foreignKeys, Collections.emptyList(), false, false, tableComment);
    }

    default String getTableDdl(String schema, String table, boolean exactIdentity) {
        return getTableDdl(schema, table);
    }

    /**
     * Returns the comment/description for a table, or null if not available.
     * Default implementation looks up the comment from listTables results.
     * Subclasses can override for more efficient queries.
     */
    default String getTableComment(String schema, String table) {
        try {
            String caseInsensitiveComment = null;
            int caseInsensitiveMatches = 0;
            for (TableInfo info : listTables(schema)) {
                if (!info.getName().equalsIgnoreCase(table)) {
                    continue;
                }
                if (info.getName().equals(table)) {
                    return nonBlankComment(info.getComment());
                }
                caseInsensitiveMatches++;
                caseInsensitiveComment = nonBlankComment(info.getComment());
            }
            // Case-insensitive databases may normalize metadata names, but quoted
            // mixed-case objects must never borrow a sibling table's comment.
            if (caseInsensitiveMatches == 1) {
                return caseInsensitiveComment;
            }
        } catch (RuntimeException e) {
            // Ignore; table comment is optional.
        }
        return null;
    }

    static String nonBlankComment(String comment) {
        if (comment != null && !comment.trim().isEmpty()) {
            return comment;
        }
        return null;
    }

    List<IndexInfo> listIndexes(String schema, String table);

    List<ForeignKeyInfo> listForeignKeys(String schema, String table);

    default List<ConstraintInfo> listConstraints(String schema, String table) {
        throw new UnsupportedOperationException("Constraint metadata is not supported by this driver");
    }

    List<TriggerInfo> listTriggers(String schema, String table);

    default List<TriggerInfo> listTriggers(String schema, String table, MetadataReadOptions options) {
        return listTriggers(schema, table);
    }

    default List<PartitionInfo> listPartitions(String schema, String table) {
        return Collections.emptyList();
    }

    default List<PartitionInfo> listSubpartitions(String schema, String table) {
        return Collections.emptyList();
    }

    default QueryResult executeQuery(String sql, String schema) {
        return executeQuery(sql, schema, new ExecuteQueryOptions());
    }

    QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options);

    default QueryPageResult executeQueryPage(String sql, String schema) {
        return executeQueryPage(sql, schema, new QueryPageOptions());
    }

    default QueryPageResult executeQueryPage(String sql, String schema, QueryPageOptions options) {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return AgentExecutionContext.jdbcExecutor().executePage(
            conn,
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            AgentExecutionContext.jdbcExecutor()::defaultResultValue
        );
    }

    default QueryPageResult fetchQueryPage(String sessionId, int pageSize) {
        return AgentExecutionContext.jdbcExecutor().fetchPage(sessionId, pageSize);
    }

    default boolean closeQuerySession(String sessionId) {
        return AgentExecutionContext.jdbcExecutor().closeQuerySession(sessionId);
    }

    default Object readLargeValueChunk(String valueRef, long offset, int limit) {
        throw new UnsupportedOperationException("LOB snapshot chunks are not supported by this agent");
    }

    default boolean releaseLargeValue(String valueRef) { return false; }

    default void invalidateLargeValues() { }

    default QueryPageResult startTableRead(String sql, String schema, QueryPageOptions options) {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return AgentExecutionContext.jdbcExecutor().startTableRead(
            conn,
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            AgentExecutionContext.jdbcExecutor()::defaultResultValue
        );
    }

    default QueryPageResult fetchTableReadPage(String sessionId, int pageSize) {
        return AgentExecutionContext.jdbcExecutor().fetchTableReadPage(sessionId, pageSize);
    }

    default boolean closeTableReadSession(String sessionId) {
        return AgentExecutionContext.jdbcExecutor().closeTableReadSession(sessionId);
    }

    /**
     * Get DM execution plan. Supports two modes:
     *   mode="explain" (default) — direct plan, no execution
     *   mode="autotrace"         — enable MONITOR_SQL_EXEC, execute SQL, then get plan with actual stats
     * @return plan text
     */
    default String getExplainInfo(String sql, String database, String schema, int timeoutSecs, String mode) {
        throw new UnsupportedOperationException("getExplainInfo is not supported by this agent");
    }

    void disconnect();

    Connection getConnection();

    default QueryResult executeTransaction(List<String> statements, String schema) {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return unchecked(() -> {
            if (!conn.getAutoCommit()) {
                throw new IllegalStateException("Cannot start a one-shot transaction while a manual transaction is open");
            }
            return TransactionExecutor.executeUpdateStatements(
                conn,
                statements,
                schema,
                this::setSchemaSQL,
                this::resetSchemaSQL
            );
        });
    }

    /** Starts an interactive transaction on the current JDBC connection. */
    default Map<String, Object> beginManualTransaction(String schema) {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return unchecked(() -> {
            if (!conn.getAutoCommit()) {
                throw new IllegalStateException("Manual transaction already open");
            }
            if (schema != null && !schema.trim().isEmpty()) {
                JdbcSchemaSwitcher.apply(conn, schema, this::setSchemaSQL, this::resetSchemaSQL);
            }
            conn.setAutoCommit(false);
            JdbcSchemaSwitcher.preserve(conn);
            return Collections.singletonMap("ok", (Object) true);
        });
    }

    /** Commits an interactive transaction on the current JDBC connection. */
    default Map<String, Object> commitManualTransaction() {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return unchecked(() -> {
            if (conn.getAutoCommit()) {
                throw new IllegalStateException("No manual transaction open");
            }
            conn.commit();
            conn.setAutoCommit(true);
            JdbcSchemaSwitcher.releasePreserved(conn);
            return Collections.singletonMap("ok", (Object) true);
        });
    }

    /** Rolls back an interactive transaction on the current JDBC connection. */
    default Map<String, Object> rollbackManualTransaction() {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return unchecked(() -> {
            if (conn.getAutoCommit()) {
                throw new IllegalStateException("No manual transaction open");
            }
            conn.rollback();
            conn.setAutoCommit(true);
            JdbcSchemaSwitcher.releasePreserved(conn);
            return Collections.singletonMap("ok", (Object) true);
        });
    }

    default QueryResult executeBatch(List<String> statements, String schema) {
        Connection conn = getConnection();
        if (conn == null) {
            throw new IllegalStateException("Not connected");
        }
        return BatchExecutor.executeBatchStatements(conn, statements, schema, this::setSchemaSQL, this::resetSchemaSQL);
    }

    default String setSchemaSQL(String schema) {
        return "SET SCHEMA " + JdbcIdentifiers.INSTANCE.doubleQuote(schema);
    }

    default String resetSchemaSQL() {
        return "";
    }

    // ------------------------------------------------------------------
    // PL/SQL debugging (OceanBase Oracle mode). Served by the oceanbase-oracle
    // agent; every other agent keeps the unsupported default. Each session is
    // identified by its immutable start operationId; the native id is diagnostic only.
    // ------------------------------------------------------------------

    default Map<String, Object> plDebugProbe() {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plRoutineInspect(PlDebugStartRequest target) {
        throw new UnsupportedOperationException("Typed routine calls are not supported");
    }

    default Map<String, Object> plRoutineExecute(PlDebugStartRequest target) {
        throw new UnsupportedOperationException("Typed routine calls are not supported");
    }

    default Map<String, Object> plDebugInspect(PlDebugStartRequest target) {
        throw new UnsupportedOperationException("PL/SQL debug inspection is not supported");
    }

    default Map<String, Object> plDebugInspect(PlDebugStartRequest target, long parameterDefaultsDeadlineUnixMs) {
        return plDebugInspect(target);
    }

    /** Read-only metadata for selecting an exact named-target signature. */
    default Map<String, Object> plDebugResolveTarget(PlDebugStartRequest request) {
        throw new UnsupportedOperationException("PL/SQL debug target resolution is not supported");
    }

    default Map<String, Object> plDebugStart(PlDebugStartRequest request) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugCompile(String operationId, PlDebugStartRequest target, Map<String, Object> preview) {
        throw new UnsupportedOperationException("PL/SQL debug compilation is not supported");
    }

    default Map<String, Object> plDebugCompileStatus(String operationId) {
        throw new UnsupportedOperationException("PL/SQL debug compilation is not supported");
    }

    default Map<String, Object> plDebugSetBreakpoints(String debugId, List<PlDebugBreakpoint> breakpoints) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugMutateBreakpoint(String debugId, String action, PlDebugBreakpointMutation request) {
        throw new UnsupportedOperationException("Source-bound breakpoint operations are not supported");
    }

    default Map<String, Object> plDebugDeleteBreakpoints(String debugId, List<PlDebugBreakpoint> breakpoints) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugSetBreakpoints(String debugId, String operationId, Long stopRevision,
                                                     List<PlDebugBreakpoint> breakpoints) {
        return plDebugSetBreakpoints(debugId, breakpoints);
    }

    default Map<String, Object> plDebugDeleteBreakpoints(String debugId, String operationId, Long stopRevision,
                                                        List<PlDebugBreakpoint> breakpoints) {
        return plDebugDeleteBreakpoints(debugId, breakpoints);
    }

    default List<PlDebugBreakpoint> plDebugListBreakpoints(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugResume(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugStepOver(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugStepIn(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugStepOut(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugResumeIgnoreBreakpoints(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugAbort(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetVariables(String debugId, int frame) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    /** Changes a variable through the engine's native debugger, not a query connection. */
    default Map<String, Object> plDebugSetValue(String debugId, String name, int frame, int index, String value) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugSetValue(String debugId, String operationId, Long stopRevision,
                                               String name, int frame, int index, String value) {
        return plDebugSetValue(debugId, name, frame, index, value);
    }

    default Map<String, Object> plDebugOperationStatus(String debugId, String operationId) {
        throw new UnsupportedOperationException("PL/SQL operation result recovery is not supported");
    }

    /** Enables or disables a native breakpoint and preserves the server's result code. */
    default Map<String, Object> plDebugSetBreakpointEnabled(String debugId, int breakpointNumber, boolean enabled) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugSetBreakpointEnabled(String debugId, String operationId, Long stopRevision,
                                                           int breakpointNumber, boolean enabled) {
        return plDebugSetBreakpointEnabled(debugId, breakpointNumber, enabled);
    }

    /**
     * Enables or disables exception mode, which makes resume keep continuing until
     * an exception/handler is reported; the step operations are unaffected.
     */
    default Map<String, Object> plDebugSetExceptionBreakpoint(String debugId, boolean enabled) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetStack(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetLog(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default boolean plDebugClose(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugStatus(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugHeartbeat(String debugId) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetValue(String debugId, String name, int frame) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetLogPage(String debugId, int offset, int limit) {
        throw new UnsupportedOperationException("PL/SQL debugging is not supported");
    }

    default Map<String, Object> plDebugGetResults(String debugId) {
        throw new UnsupportedOperationException("Retained debugger results are not supported by this agent");
    }

    default Map<String, Object> plDebugGetResultPage(String debugId, String generation, String resultId, int offset, int limit) {
        throw new UnsupportedOperationException("Retained debugger results are not supported by this agent");
    }

    default Map<String, Object> plDebugExecute(String debugId, String sql, int maxRows) {
        throw new UnsupportedOperationException("DBMS_DEBUG.EXECUTE is not supported by this agent");
    }

    static String buildTableDdl(
        String schema,
        String table,
        List<ColumnInfo> columns,
        List<IndexInfo> indexes,
        List<ForeignKeyInfo> foreignKeys
    ) {
        return DdlBuilder.buildTableDdl(schema, table, columns, indexes, foreignKeys);
    }

    static String trimSql(String sql) {
        String trimmed = sql.trim();
        while (trimmed.endsWith(";")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1).trim();
        }
        return trimmed;
    }

    static <T> T unchecked(ThrowingSupplier<T> supplier) {
        try {
            return supplier.get();
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    interface ThrowingSupplier<T> {
        T get() throws Exception;
    }
}

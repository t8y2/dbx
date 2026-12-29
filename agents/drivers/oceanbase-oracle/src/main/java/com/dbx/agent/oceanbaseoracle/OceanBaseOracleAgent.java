package com.dbx.agent.oceanbaseoracle;

import com.dbx.agent.ColumnInfo;
import com.dbx.agent.BlobBoundStatement;
import com.dbx.agent.BlobBoundExecutor;
import com.dbx.agent.AgentProtocol;
import com.dbx.agent.CompletionAssistantCandidate;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.CompletionAssistantResponse;
import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.ConstraintInfo;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.DdlBuilder;
import com.dbx.agent.ExecuteQueryOptions;
import com.dbx.agent.ForeignKeyInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.JdbcIdentifiers;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataReadOptions;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.OracleObjectPrivilege;
import com.dbx.agent.OracleTriggerReader;
import com.dbx.agent.PartitionInfo;
import com.dbx.agent.PlDebugBreakpoint;
import com.dbx.agent.PlDebugStartRequest;
import com.dbx.agent.QueryPageOptions;
import com.dbx.agent.QueryPageResult;
import com.dbx.agent.QueryResult;
import com.dbx.agent.QueryTiming;
import com.dbx.agent.SpatialColumn;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;

import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.regex.Matcher;

public final class OceanBaseOracleAgent extends ConfiguredJdbcAgent {
    private static final long MICROS_PER_SECOND = 1_000_000L;
    private static final long UNLIMITED_QUERY_TIMEOUT_MICROS = 3_216_672_000_000_000L;
    private static final String COMPATIBLE_OJDBC_VERSION = "compatibleOjdbcVersion";
    private static final String DEFAULT_COMPATIBLE_OJDBC_VERSION = "compatibleOjdbcVersion=8";
    private static final Set<String> SYSTEM_SCHEMAS = Set.of(
        "SYS", "SYSTEM", "SYSMAN", "DBSNMP", "SYSBACKUP", "SYSDG", "SYSKM", "OUTLN",
        "AUDSYS", "LBACSYS", "DVF", "DVSYS", "APPQOSSYS", "CTXSYS", "MDSYS", "MDDATA",
        "ORDSYS", "ORDDATA", "ORDPLUGINS", "XDB", "ANONYMOUS", "DIP", "EXFSYS",
        "GSMADMIN_INTERNAL", "GSMCATUSER", "GSMUSER", "OJVMSYS", "OLAPSYS",
        "ORACLE_OCM", "SI_INFORMTN_SCHEMA", "WMSYS", "XS$NULL", "DBSFWUSER",
        "REMOTE_SCHEDULER_AGENT", "PDBADMIN", "DGPDB_INT", "OPS$ORACLE",
        "GGSYS", "FLOWS_FILES", "APEX_PUBLIC_USER", "GSMROOTUSER", "SYSRAC"
    );
    private boolean queryTimeoutChanged;
    private Connection managedQueryTimeoutConnection;
    private long managedQueryTimeoutMicros;
    private final OceanBaseLobValues lobValues = new OceanBaseLobValues();
    private boolean deferCharacterLobs;
    private boolean captureDbmsOutput;
    private boolean dbmsOutputEnabled;
    private String dbmsOutputWarning;
    private final PlDebugManager plDebug;
    private final PlDebugCompile.Manager plDebugCompile;

    public static final JdbcAgentProfile OCEANBASE_ORACLE_PROFILE = new JdbcAgentProfile(
        "com.oceanbase.jdbc.Driver",
        "jdbc:oceanbase://{host}:{port}/{database}",
        2883,
        false,
        SYSTEM_SCHEMAS,
        List.of("TABLE", "VIEW", "BASE TABLE")
    ) {
        @Override
        public String schemaSwitchSql(String schema, String quote) {
            return "ALTER SESSION SET CURRENT_SCHEMA = " + quote + schema.replace(quote, quote + quote) + quote;
        }
    };

    public OceanBaseOracleAgent() {
        this(null);
    }

    OceanBaseOracleAgent(PlDebugManager.ConnectionFactory debugConnections) {
        super(OCEANBASE_ORACLE_PROFILE);
        Object debugAdmission = dedicatedAdmission();
        plDebug = debugConnections == null
            ? new PlDebugManager(this::registerPlDebugConnections, debugAdmission, this::compilationInProgress)
            : new PlDebugManager(debugConnections, debugAdmission, this::compilationInProgress);
        plDebugCompile = new PlDebugCompile.Manager(debugAdmission, () -> plDebug.hasUnreleased() || hasNativeJobReservation());
    }

    private boolean compilationInProgress() { return plDebugCompile.hasUnresolved() || hasNativeJobReservation(); }

    @Override
    protected boolean hasDedicatedDebugReservation() { return plDebug.hasUnreleased() || plDebugCompile.hasUnresolved(); }

    @Override
    public boolean supportsQueryTiming() { return true; }

    @Override
    public Map<String, Object> plRoutineInspect(PlDebugStartRequest target) {
        return unchecked(() -> PlDebugTarget.prepareOrdinary(requireConnected(), target,
            System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(30)));
    }

    @Override
    public Map<String, Object> plRoutineExecute(PlDebugStartRequest target) {
        return unchecked(() -> runOrdinaryRoutine(requireConnected(), target));
    }

    private Map<String, Object> runOrdinaryRoutine(Connection connection, PlDebugStartRequest target) throws SQLException {
        if (connection != managedQueryTimeoutConnection || managedQueryTimeoutMicros == UNLIMITED_QUERY_TIMEOUT_MICROS) {
            return PlRoutineCall.execute(connection, target, this::discardConnection);
        }
        long originalTimeout;
        try {
            originalTimeout = readRoutineQueryTimeout(connection);
        } catch (SQLException error) {
            Map<String, Object> result = new LinkedHashMap<>();
            result.put("executionOutcome", "not_started");
            result.put("executionError", error.getMessage());
            if (PlConnectionErrors.connectionFailure(error)) {
                result.put("connectionSafety", "unverified");
                result.put("resourcesReleased", false);
                try {
                    discardConnection(connection);
                } catch (SQLException closeError) {
                    result.put("releaseError", closeError.getMessage());
                }
            }
            return result;
        }
        // An explicit session change takes precedence over the previously applied DBX read limit.
        if (originalTimeout != managedQueryTimeoutMicros) {
            return PlRoutineCall.execute(connection, target, this::discardConnection);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        boolean entered = false;
        try {
            try (var statement = connection.createStatement()) {
                statement.setQueryTimeout(2);
                statement.execute(queryTimeoutSql(0));
            }
            entered = true;
            result.putAll(PlRoutineCall.execute(connection, target, this::discardConnection));
        } catch (SQLException error) {
            result.put("executionOutcome", entered ? "unknown" : "not_started");
            result.put("executionError", error.getMessage());
        } finally {
            if (!"unverified".equals(result.get("connectionSafety"))) {
                try {
                    if (readRoutineQueryTimeout(connection) == UNLIMITED_QUERY_TIMEOUT_MICROS) {
                        try (var statement = connection.createStatement()) {
                            statement.setQueryTimeout(2);
                            statement.execute("ALTER SESSION SET ob_query_timeout = " + originalTimeout);
                        }
                    }
                } catch (SQLException error) {
                    result.put("connectionSafety", "unverified");
                    result.put("resourcesReleased", false);
                    result.put("releaseError", "The original OceanBase query timeout could not be restored");
                    try {
                        discardConnection(connection);
                    } catch (SQLException closeError) {
                        error.addSuppressed(closeError);
                    }
                }
            }
        }
        return result;
    }

    private static long readRoutineQueryTimeout(Connection connection) throws SQLException {
        try (var statement = connection.createStatement()) {
            statement.setQueryTimeout(2);
            try (var rows = statement.executeQuery("SELECT VALUE FROM SYS.TENANT_VIRTUAL_SESSION_VARIABLE WHERE VARIABLE_NAME = 'ob_query_timeout'")) {
                if (!rows.next()) throw new SQLException("The original OceanBase query timeout is unavailable");
                long value = rows.getLong(1);
                if (rows.wasNull() || value < 0 || rows.next()) {
                    throw new SQLException("The original OceanBase query timeout could not be verified");
                }
                return value;
            }
        }
    }

    @Override
    public boolean supportsBlobBindStatements() { return true; }

    @Override
    public boolean supportsNativeLegacyJobs() { return true; }

    @Override
    public QueryResult executeBlobBoundStatements(List<String> previews, List<BlobBoundStatement> statements,
        String schema, int timeoutSecs, boolean transaction) {
        return BlobBoundExecutor.execute(requireConnected(), previews, statements, schema,
            this::setSchemaSQL, this::resetSchemaSQL, timeoutSecs, transaction, OceanBaseLobStatements.binding(this::discardConnection));
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        var lobCheckpoint = lobValues.checkpoint();
        Connection outputConnection = null;
        try (QueryTiming timing = QueryTiming.begin()) {
            prepareLobExecution(sql, options.getDeferLobs());
            captureDbmsOutput = isDbmsOutputStatement(sql);
            outputConnection = requireConnected();
            QueryResult result = super.executeQuery(sql, schema, options);
            var marked = OceanBaseLobValues.mark(result.getColumns(), result.getColumn_types(), result.getRows());
            if (marked != null) {
                var spatialColumns = remapLobSpatialColumns(result.getSpatial_columns(), marked.columns());
                var spatialValues = remapLobSpatialValues(result.getSpatial_values(), marked.columns());
                result.setColumns(marked.columns());
                result.setColumn_types(marked.types());
                result.setRows(marked.rows());
                result.setSpatial_columns(spatialColumns);
                result.setSpatial_values(spatialValues);
            }
            result.setQuery_timings_ms(timing.finish());
            return result;
        } catch (RuntimeException error) {
            if (dbmsOutputEnabled && outputConnection != null) cleanupDbmsOutputAfterFailure(outputConnection, error);
            lobValues.releaseSince(lobCheckpoint);
            throw error;
        } finally {
            captureDbmsOutput = false;
            dbmsOutputEnabled = false;
            dbmsOutputWarning = null;
            deferCharacterLobs = false;
        }
    }

    @Override
    public QueryPageResult executeQueryPage(String sql, String schema, QueryPageOptions options) {
        var lobCheckpoint = lobValues.checkpoint();
        Connection outputConnection = null;
        try (QueryTiming timing = QueryTiming.begin()) {
            prepareLobExecution(sql, options.getDeferLobs());
            captureDbmsOutput = isDbmsOutputStatement(sql);
            long prepareStarted = System.nanoTime();
            outputConnection = requireConnected();
            Connection connection = outputConnection;
            uncheckedVoid(() -> beforeQueryExecution(connection, options.getTimeoutSecs()));
            QueryTiming.record("session_prepare", prepareStarted);
            QueryPageResult result = options.getMaxPageBytes() > 0 && isSelectStatement(sql)
                ? JdbcExecutor.current().executePreparedBoundedPage(
                    connection, sql, schema, this::setSchemaSQL, this::resetSchemaSQL, options, resultValueReader(), statementMessageReader())
                : JdbcExecutor.current().executeBoundedPage(
                    connection, sql, schema, this::setSchemaSQL, this::resetSchemaSQL, options, resultValueReader(), statementMessageReader());
            markLobPage(result);
            result.setQuery_timings_ms(timing.finish());
            return result;
        } catch (RuntimeException error) {
            if (dbmsOutputEnabled && outputConnection != null) cleanupDbmsOutputAfterFailure(outputConnection, error);
            lobValues.releaseSince(lobCheckpoint);
            throw error;
        } finally {
            captureDbmsOutput = false;
            dbmsOutputEnabled = false;
            dbmsOutputWarning = null;
            deferCharacterLobs = false;
        }
    }

    @Override
    public QueryPageResult fetchQueryPage(String sessionId, int pageSize) {
        try (QueryTiming timing = QueryTiming.begin()) {
            QueryPageResult result = super.fetchQueryPage(sessionId, pageSize);
            markLobPage(result);
            result.setQuery_timings_ms(timing.finish());
            return result;
        }
    }

    @Override
    public QueryPageResult startTableRead(String sql, String schema, QueryPageOptions options) {
        var lobCheckpoint = lobValues.checkpoint();
        prepareLobExecution(sql, options.getDeferLobs());
        try {
            QueryPageResult result = super.startTableRead(sql, schema, options);
            markLobPage(result);
            return result;
        } catch (RuntimeException error) {
            lobValues.releaseSince(lobCheckpoint);
            throw error;
        } finally {
            deferCharacterLobs = false;
        }
    }

    @Override
    public QueryPageResult fetchTableReadPage(String sessionId, int pageSize) {
        QueryPageResult result = super.fetchTableReadPage(sessionId, pageSize);
        markLobPage(result);
        return result;
    }

    private static void markLobPage(QueryPageResult result) {
        var marked = OceanBaseLobValues.mark(result.getColumns(), result.getColumn_types(), result.getRows());
        if (marked == null) return;
        var spatialColumns = remapLobSpatialColumns(result.getSpatial_columns(), marked.columns());
        var spatialValues = remapLobSpatialValues(result.getSpatial_values(), marked.columns());
        result.setColumns(marked.columns());
        result.setColumn_types(marked.types());
        result.setRows(marked.rows());
        result.setSpatial_columns(spatialColumns);
        result.setSpatial_values(spatialValues);
    }

    private static List<SpatialColumn> remapLobSpatialColumns(List<SpatialColumn> spatial, List<String> columns) {
        List<Integer> retained = new ArrayList<>();
        for (int index = 0; index < columns.size(); index++) {
            if (!columns.get(index).startsWith(OceanBaseLobValues.MARKER_PREFIX)) retained.add(index);
        }
        List<SpatialColumn> remapped = new ArrayList<>();
        for (SpatialColumn column : spatial) remapped.add(new SpatialColumn(retained.get(column.getColumn_index()), column.getSrid()));
        return remapped;
    }

    private static List<List<Integer>> remapLobSpatialValues(List<List<Integer>> spatial, List<String> columns) {
        List<List<Integer>> remapped = new ArrayList<>();
        for (List<Integer> row : spatial) {
            List<Integer> expanded = new ArrayList<>();
            int sourceIndex = 0;
            for (String column : columns) {
                expanded.add(column.startsWith(OceanBaseLobValues.MARKER_PREFIX) ? null : row.get(sourceIndex++));
            }
            remapped.add(expanded);
        }
        return remapped;
    }

    private void prepareLobExecution(String sql, boolean requested) {
        // Unproven statements may end the transaction or replace an object. Fail closed.
        if (!isSelectStatement(sql)) lobValues.clear();
        deferCharacterLobs = requested;
    }

    private static boolean isSelectStatement(String sql) {
        String leading = sql.replaceFirst("(?s)^(?:\\s|--[^\\r\\n]*(?:\\r?\\n|$)|/\\*.*?\\*/)*", "");
        return leading.matches("(?is)^SELECT\\b.*") || isSelectWithClause(leading);
    }

    // Recognize ordinary subquery factoring only. PL/SQL declarations and unproven
    // WITH forms retain the conservative invalidation behavior.
    private static boolean isSelectWithClause(String sql) {
        if (!sql.matches("(?is)^WITH\\b.*")) return false;
        var matcher = java.util.regex.Pattern.compile("(?s)--[^\\r\\n]*|/\\*.*?\\*/|'(?:''|[^'])*+'|\"(?:\"\"|[^\"])*+\"|[A-Za-z_][A-Za-z0-9_$#]*|\\S").matcher(sql);
        List<String> tokens = new ArrayList<>();
        while (matcher.find()) {
            String token = matcher.group();
            int end = matcher.end();
            if ((token.equalsIgnoreCase("q") || token.equalsIgnoreCase("nq")) && end + 1 < sql.length() && sql.charAt(end) == '\'') {
                char opening = sql.charAt(end + 1);
                char closing = switch (opening) {
                    case '[' -> ']';
                    case '{' -> '}';
                    case '(' -> ')';
                    case '<' -> '>';
                    default -> opening;
                };
                int close = sql.indexOf("" + closing + '\'', end + 2);
                if (Character.isWhitespace(opening) || close < 0) return false;
                tokens.add("'literal'");
                matcher.region(close + 2, sql.length());
                continue;
            }
            if (!token.startsWith("--") && !token.startsWith("/*")) tokens.add(token);
        }
        if (tokens.isEmpty() || !tokens.get(0).equalsIgnoreCase("WITH")) return false;
        int index = 1;
        while (index < tokens.size()) {
            String name = tokens.get(index++);
            if (!name.matches("[A-Za-z_][A-Za-z0-9_$#]*|\"(?:\"\"|[^\"])++\"")) return false;
            if (index < tokens.size() && tokens.get(index).equals("(")) {
                index = afterLobQueryParentheses(tokens, index);
                if (index < 0) return false;
            }
            if (index >= tokens.size() || !tokens.get(index++).equalsIgnoreCase("AS")) return false;
            if (index + 1 >= tokens.size() || !tokens.get(index).equals("(") || !tokens.get(index + 1).equalsIgnoreCase("SELECT")) return false;
            index = afterLobQueryParentheses(tokens, index);
            if (index < 0 || index >= tokens.size()) return false;
            if (tokens.get(index).equals(",")) {
                index++;
                continue;
            }
            if (!tokens.get(index).equalsIgnoreCase("SELECT")) return false;
            for (int rest = index + 1; rest < tokens.size(); rest++) {
                if (tokens.get(rest).equals(";") && rest != tokens.size() - 1) return false;
            }
            return true;
        }
        return false;
    }

    private static int afterLobQueryParentheses(List<String> tokens, int start) {
        int depth = 0;
        for (int index = start; index < tokens.size(); index++) {
            String token = tokens.get(index);
            if (token.equals(";")) return -1;
            if (token.equals("(")) depth++;
            else if (token.equals(")") && --depth == 0) return index + 1;
        }
        return -1;
    }

    @Override
    protected JdbcExecutor.ResultValueReader resultValueReader() {
        if (!deferCharacterLobs) return super.resultValueReader();
        return (JdbcExecutor.ColumnAwareResultValueReader) (rs, index, sqlType, typeName) -> {
            Object preview = lobValues.preview(rs, index, sqlType, typeName);
            return preview == null ? resultValue(rs, index, sqlType) : preview;
        };
    }

    @Override
    protected boolean hasRetainedResultResources() { return lobValues.hasValues(); }

    @Override
    protected void releaseRetainedResultResources() { lobValues.clear(); }

    @Override
    public void invalidateLargeValues() { lobValues.clear(); }

    @Override
    public Object readLargeValueChunk(String valueRef, long offset, int limit) {
        return unchecked(() -> lobValues.fetch(requireConnected(), valueRef, offset, limit));
    }

    @Override
    public boolean releaseLargeValue(String valueRef) { return lobValues.release(valueRef); }

    @Override
    protected String buildJdbcUrl(ConnectParams params) {
        return buildUrl(params);
    }

    @Override
    protected java.util.Properties buildConnectionProperties(ConnectParams params) {
        java.util.Properties properties = super.buildConnectionProperties(params);
        // Connector/J must stop after a failed or timed-out batch item.
        properties.setProperty("continueBatchOnError", "false");
        return properties;
    }

    static String buildUrl(ConnectParams params) {
        return appendDefaultCompatibilityOption(OCEANBASE_ORACLE_PROFILE.buildUrl(params));
    }

    static String typedLobUrl(ConnectParams params) {
        String url = buildUrl(params);
        if (!url.startsWith("jdbc:oceanbase:") || url.indexOf('#') >= 0) {
            throw new IllegalArgumentException("Typed LOB debugging requires an unambiguous OceanBase JDBC URL");
        }
        int queryStart = url.indexOf('?');
        String base = queryStart < 0 ? url : url.substring(0, queryStart);
        List<String> options = new ArrayList<>();
        if (queryStart >= 0) {
            for (String part : url.substring(queryStart + 1).split("[&;]", -1)) {
                if (part.isBlank()) continue;
                int equals = part.indexOf('=');
                String key;
                try {
                    key = java.net.URLDecoder.decode(equals < 0 ? part : part.substring(0, equals), java.nio.charset.StandardCharsets.UTF_8).trim();
                } catch (IllegalArgumentException error) {
                    throw new IllegalArgumentException("Typed LOB debugging could not parse a JDBC option name");
                }
                if (!key.matches("[A-Za-z][A-Za-z0-9_.-]*")) {
                    throw new IllegalArgumentException("Typed LOB debugging encountered an ambiguous JDBC option name");
                }
                if (!key.equalsIgnoreCase("useServerPrepStmts") && !key.equalsIgnoreCase("usePieceData")
                    && !key.equalsIgnoreCase("rewriteBatchedStatements") && !key.equalsIgnoreCase("continueBatchOnError")) options.add(part);
            }
        }
        options.add("useServerPrepStmts=true");
        options.add("usePieceData=true");
        options.add("rewriteBatchedStatements=false");
        options.add("continueBatchOnError=false");
        return base + "?" + String.join("&", options);
    }

    private DedicatedConnectionOwner registerPlDebugConnections(PlDebugStartRequest request, Runnable onRetire, Runnable onCompletion) {
        if (!PlDebugTarget.requiresTypedLobConnection(request)) return registerDedicatedConnections(onRetire, onCompletion);
        return registerDedicatedConnections(onRetire, onCompletion,
            params -> openConnection(params, typedLobUrl(params)));
    }

    @Override
    protected void beforeQueryExecution(Connection connection, int timeoutSecs) throws SQLException {
        // Connector/J's Statement timeout does not update OceanBase's stricter
        // session variable, so synchronize both limits before every execution.
        try (var stmt = connection.createStatement()) {
            try {
                stmt.execute(queryTimeoutSql(timeoutSecs));
                queryTimeoutChanged = true;
                managedQueryTimeoutConnection = connection;
                managedQueryTimeoutMicros = queryTimeoutMicros(timeoutSecs);
            } catch (SQLException error) {
                if (!isReadOnlyTransactionError(error)) throw error;
            }
        }
        dbmsOutputEnabled = captureDbmsOutput;
        dbmsOutputWarning = captureDbmsOutput ? enableDbmsOutput(connection) : null;
    }

    @Override
    protected JdbcExecutor.StatementMessageReader statementMessageReader() {
        if (!captureDbmsOutput) return JdbcExecutor.StatementMessageReader.NONE;
        String setupWarning = dbmsOutputWarning;
        boolean outputEnabled = dbmsOutputEnabled;
        return new JdbcExecutor.StatementMessageReader() {
            private boolean cleaned;

            @Override
            public List<String> read(Statement statement) throws SQLException {
                List<String> lines = new ArrayList<>();
                if (!outputEnabled) {
                    if (setupWarning != null) lines.add(setupWarning);
                    return lines;
                }
                int characters = 0;
                boolean truncated = false;
                try (CallableStatement call = statement.getConnection().prepareCall("{call DBMS_OUTPUT.GET_LINE(?, ?)}")) {
                    call.setQueryTimeout(2);
                    call.registerOutParameter(1, Types.VARCHAR);
                    call.registerOutParameter(2, Types.INTEGER);
                    long deadline = System.nanoTime() + 5_000_000_000L;
                    while (lines.size() < 256 && characters < 65_536) {
                        if (System.nanoTime() >= deadline) {
                            lines.add("DBMS_OUTPUT truncated after 5 seconds");
                            truncated = true;
                            break;
                        }
                        call.execute();
                        if (call.getInt(2) != 0) break;
                        String line = call.getString(1);
                        if (line == null) line = "";
                        int remaining = 65_536 - characters;
                        if (line.length() > remaining) {
                            int end = remaining;
                            if (end > 0 && Character.isHighSurrogate(line.charAt(end - 1))
                                && Character.isLowSurrogate(line.charAt(end))) {
                                end--;
                            }
                            lines.add(line.substring(0, end));
                            lines.add("DBMS_OUTPUT truncated at 65536 characters");
                            truncated = true;
                            break;
                        }
                        lines.add(line);
                        characters += line.length();
                    }
                    if (!truncated && (lines.size() == 256 || characters >= 65_536)) {
                        if (System.nanoTime() >= deadline) {
                            lines.add("DBMS_OUTPUT truncated after 5 seconds");
                        } else {
                            call.execute();
                            if (call.getInt(2) == 0) lines.add("DBMS_OUTPUT truncated at the output limit");
                        }
                    }
                } catch (SQLException ignored) {
                    lines.add("DBMS_OUTPUT could not be read after statement execution");
                } finally {
                    cleanup(statement, lines);
                }
                return lines;
            }

            @Override
            public List<String> close(Statement statement) throws SQLException {
                if (!outputEnabled) return setupWarning == null ? List.of() : List.of(setupWarning);
                return read(statement);
            }

            private void cleanup(Statement statement, List<String> messages) throws SQLException {
                if (cleaned) return;
                cleaned = true;
                appendDbmsOutputCleanupWarning(statement.getConnection(), messages);
            }
        };
    }

    private static boolean isDbmsOutputStatement(String sql) {
        if (sql == null) return false;
        String leading = sql.replaceFirst("(?s)^(?:\\s|--[^\\r\\n]*(?:\\r?\\n|$)|/\\*.*?\\*/)*", "");
        return leading.matches("(?is)^(?:<<\\s*[\\p{L}_][\\p{L}\\p{N}_$#]*\\s*>>\\s*)?(?:BEGIN|DECLARE|CALL|EXEC|EXECUTE)\\b.*")
            || leading.matches("(?is)^\\{\\s*(?:\\?\\s*=\\s*)?CALL\\b.*\\}");
    }

    private String enableDbmsOutput(Connection connection) {
        try (var statement = connection.createStatement()) {
            statement.setQueryTimeout(2);
            statement.execute("BEGIN DBMS_OUTPUT.DISABLE; DBMS_OUTPUT.ENABLE(NULL); END;");
            return null;
        } catch (SQLException error) {
            if (error instanceof SQLTimeoutException || hasConnectionFailure(error)) {
                try {
                    discardConnection(connection);
                } catch (SQLException discardError) {
                    error.addSuppressed(discardError);
                }
                captureDbmsOutput = false;
                dbmsOutputEnabled = false;
                throw new RuntimeException("DBMS_OUTPUT setup failed; the connection was discarded", error);
            }
            if (isExpectedDbmsOutputUnavailable(error)) {
                dbmsOutputEnabled = false;
                return "DBMS_OUTPUT could not be enabled; statement execution continued";
            }
            throw new RuntimeException("DBMS_OUTPUT setup failed", error);
        }
    }

    private static boolean hasConnectionFailure(SQLException error) {
        for (SQLException current = error; current != null; current = current.getNextException()) {
            String state = current.getSQLState();
            if (state != null && state.startsWith("08")) return true;
        }
        return false;
    }

    private static boolean isExpectedDbmsOutputUnavailable(SQLException error) {
        for (SQLException current = error; current != null; current = current.getNextException()) {
            int code = Math.abs(current.getErrorCode());
            String message = current.getMessage();
            String lower = message == null ? "" : message.toLowerCase(Locale.ROOT);
            if (code == 1031 || code == 5543 || code == 5546 || lower.contains("insufficient privilege")
                || (lower.contains("not declared") || lower.contains("must be declared")) && lower.contains("dbms_output")
                || lower.contains("dbms_output") && (lower.contains("not supported") || lower.contains("does not exist"))) {
                return true;
            }
        }
        return false;
    }

    private void appendDbmsOutputCleanupWarning(Connection connection, List<String> messages) {
        try (var statement = connection.createStatement()) {
            statement.setQueryTimeout(2);
            statement.execute("BEGIN DBMS_OUTPUT.DISABLE; END;");
        } catch (SQLException cleanupError) {
            try {
                discardConnection(connection);
                messages.add("DBMS_OUTPUT cleanup failed; the connection was discarded");
            } catch (SQLException discardError) {
                cleanupError.addSuppressed(discardError);
                messages.add("DBMS_OUTPUT cleanup and connection disposal failed");
            }
        }
    }

    private void cleanupDbmsOutputAfterFailure(Connection connection, RuntimeException error) {
        try {
            try (var statement = connection.createStatement()) {
                statement.setQueryTimeout(2);
                statement.execute("BEGIN DBMS_OUTPUT.DISABLE; END;");
            }
        } catch (SQLException cleanupError) {
            error.addSuppressed(cleanupError);
            try {
                discardConnection(connection);
            } catch (SQLException discardError) {
                error.addSuppressed(discardError);
            }
        }
    }

    @Override
    protected void beforePooledConnectionReturn(Connection connection) throws SQLException {
        if (!queryTimeoutChanged) {
            return;
        }
        try (var stmt = connection.createStatement()) {
            stmt.execute(queryTimeoutSql(0));
            queryTimeoutChanged = false;
            managedQueryTimeoutConnection = null;
        }
    }

    @Override
    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        switch (sqlType) {
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY:
            case Types.BLOB:
                return unchecked(() -> JdbcExecutor.stringResultValue(rs, index, sqlType));
            default:
                return super.resultValue(rs, index, sqlType);
        }
    }

    static String queryTimeoutSql(int timeoutSecs) {
        if (timeoutSecs < 0) {
            throw new IllegalArgumentException("Query timeout cannot be negative: " + timeoutSecs);
        }
        return "ALTER SESSION SET ob_query_timeout = " + queryTimeoutMicros(timeoutSecs);
    }

    private static long queryTimeoutMicros(int timeoutSecs) {
        return timeoutSecs == 0 ? UNLIMITED_QUERY_TIMEOUT_MICROS : timeoutSecs * MICROS_PER_SECOND;
    }

    private static boolean isReadOnlyTransactionError(SQLException error) {
        Deque<Throwable> pending = new ArrayDeque<>();
        Set<Throwable> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        pending.add(error);
        while (!pending.isEmpty()) {
            Throwable current = pending.removeFirst();
            if (!seen.add(current)) {
                continue;
            }
            if (current instanceof SQLException) {
                SQLException sqlError = (SQLException) current;
                String message = sqlError.getMessage();
                if ("25006".equals(sqlError.getSQLState())
                    || sqlError.getErrorCode() == 1456
                    || message != null && containsReadOnlyTransactionCode(message)) {
                    return true;
                }
                SQLException next = sqlError.getNextException();
                if (next != null) {
                    pending.addLast(next);
                }
            }
            Throwable cause = current.getCause();
            if (cause != null) {
                pending.addLast(cause);
            }
        }
        return false;
    }

    private static boolean containsReadOnlyTransactionCode(String message) {
        String normalized = message.toUpperCase(Locale.ROOT);
        return normalized.contains("OBE-01456") || normalized.contains("ORA-01456");
    }

    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            for (String schema : querySchemas()) {
                result.add(new DatabaseInfo(schema));
            }
            return result;
        });
    }

    @Override
    public List<String> listSchemas() {
        return unchecked(this::querySchemas);
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return queryTables(schema, MetadataListConstraints.NONE);
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        return queryTables(schema, MetadataListConstraints.orNone(constraints));
    }

    private List<TableInfo> queryTables(String schema, MetadataListConstraints constraints) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            List<String> objectTypes = oceanBaseTableTypes(constraints);
            if (objectTypes.isEmpty()) {
                return List.of();
            }
            String baseSql = """
                SELECT o.OBJECT_NAME,
                    CASE o.OBJECT_TYPE WHEN 'VIEW' THEN 'VIEW' ELSE 'TABLE' END AS TABLE_TYPE,
                    c.COMMENTS
                FROM ALL_OBJECTS o
                LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
                WHERE o.OWNER = ? AND o.OBJECT_TYPE IN (%s)
                """.stripIndent().trim();
            MetadataSql query = oceanBaseMetadataSql(
                String.format(baseSql, placeholders(objectTypes.size())),
                "OBJECT_NAME, TABLE_TYPE, COMMENTS",
                "o.OBJECT_NAME",
                "ORDER BY OBJECT_NAME, o.OBJECT_ID",
                owner,
                objectTypes,
                constraints
            );

            List<TableInfo> result = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(query.sql)) {
                bind(stmt, query.args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString(1), rs.getString(2), rs.getString(3)));
                    }
                }
            }
            return constraints.withoutPaging().filterTables(result);
        });
    }

    @Override
    public List<ObjectInfo> listObjects(String schema) {
        return queryObjects(schema, MetadataListConstraints.NONE);
    }

    @Override
    public boolean supportsExactMetadataIdentity() { return true; }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        return queryObjects(schema, MetadataListConstraints.orNone(constraints));
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints, MetadataReadOptions options) {
        return queryObjects(schema, MetadataListConstraints.orNone(constraints), options != null && options.exact());
    }

    private List<ObjectInfo> queryObjects(String schema, MetadataListConstraints constraints) {
        return queryObjects(schema, constraints, false);
    }

    private List<ObjectInfo> queryObjects(String schema, MetadataListConstraints constraints, boolean exact) {
        return unchecked(() -> {
            if (exact && (schema == null || schema.isEmpty())) throw new IllegalArgumentException("Exact metadata requires an owner");
            String owner = exact ? schema : normalizeSchema(schema);
            List<String> objectTypes = oceanBaseObjectTypes(constraints, exact);
            if (objectTypes.isEmpty()) {
                return List.of();
            }
            String baseSql = """
                SELECT o.OBJECT_NAME, o.OBJECT_TYPE, c.COMMENTS,
                    i.TABLE_OWNER AS PARENT_SCHEMA, i.TABLE_NAME AS PARENT_NAME
                FROM ALL_OBJECTS o
                LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
                    AND o.OBJECT_TYPE IN ('TABLE', 'VIEW')
                LEFT JOIN ALL_INDEXES i ON o.OBJECT_TYPE = 'INDEX'
                    AND i.OWNER = o.OWNER AND i.INDEX_NAME = o.OBJECT_NAME
                WHERE o.OWNER = ? AND o.OBJECT_TYPE IN (%s)
                """.stripIndent().trim();
            MetadataSql query = oceanBaseMetadataSql(
                String.format(baseSql, placeholders(objectTypes.size())),
                "OBJECT_NAME, OBJECT_TYPE, COMMENTS, PARENT_SCHEMA, PARENT_NAME",
                "OBJECT_NAME",
                """
                ORDER BY CASE OBJECT_TYPE
                    WHEN 'TABLE' THEN 0
                    WHEN 'VIEW' THEN 1
                    WHEN 'PROCEDURE' THEN 2
                    WHEN 'FUNCTION' THEN 3
                    WHEN 'PACKAGE' THEN 4
                    WHEN 'PACKAGE BODY' THEN 5
                    WHEN 'SEQUENCE' THEN 6
                    ELSE 7
                END, OBJECT_NAME, o.OBJECT_ID
                """.stripIndent().trim(),
                owner,
                objectTypes,
                constraints
            );

            List<ObjectInfo> result = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(query.sql)) {
                bind(stmt, query.args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String objectType = rs.getString(2);
                        ObjectInfo object = new ObjectInfo(rs.getString(1),
                            objectType.replace(' ', '_'), owner, rs.getString(3));
                        if ("INDEX".equals(objectType)) {
                            object.setParent_schema(rs.getString(4));
                            object.setParent_name(rs.getString(5));
                        }
                        result.add(object);
                    }
                }
            }
            List<ObjectInfo> objects = constraints.withoutPaging().filterObjects(result);
            if (exact && objects.stream().anyMatch(object -> "TRIGGER".equals(object.getObject_type()))) {
                new OracleTriggerReader(requireConnection(), "oceanbase-oracle").enrichObjects(objects, owner);
            }
            return objects;
        });
    }

    @Override
    public CompletionAssistantResponse completionAssistantSearch(CompletionAssistantRequest request) {
        if (hasTableLikeCompletionKind(request.getObject_kinds())) {
            return unchecked(() -> completionAssistantTables(request));
        }
        if (request.getObject_kinds().stream().anyMatch(kind -> kind == CompletionAssistantObjectKind.ROUTINE
            || kind == CompletionAssistantObjectKind.PROCEDURE || kind == CompletionAssistantObjectKind.FUNCTION
            || kind == CompletionAssistantObjectKind.SEQUENCE)) {
            return unchecked(() -> completionAssistantRoutines(request));
        }
        return super.completionAssistantSearch(request);
    }

    private CompletionAssistantResponse completionAssistantRoutines(CompletionAssistantRequest request) throws SQLException {
        if (firstNonBlank(request.getParent_name()) != null) {
            return completionAssistantPackageMembers(request);
        }
        int limit = boundedCompletionLimit(request.getMax_results());
        String preferredSchema = preferredCompletionSchema(request);
        List<CompletionAssistantObjectKind> kinds = request.getObject_kinds();
        List<Object> args = new ArrayList<>();
        String types = kinds.contains(CompletionAssistantObjectKind.ROUTINE)
            || (kinds.contains(CompletionAssistantObjectKind.PROCEDURE) && kinds.contains(CompletionAssistantObjectKind.FUNCTION))
            ? "'PROCEDURE', 'FUNCTION'"
            : kinds.contains(CompletionAssistantObjectKind.PROCEDURE) ? "'PROCEDURE'"
                : kinds.contains(CompletionAssistantObjectKind.FUNCTION) ? "'FUNCTION'" : "";
        if (kinds.contains(CompletionAssistantObjectKind.SEQUENCE)) types += types.isEmpty() ? "'SEQUENCE'" : ", 'SEQUENCE'";
        String pattern = completionLikePattern(request.getMask(), request.getMatch_mode());
        args.add(request.getCase_sensitive() ? pattern : pattern.toUpperCase(Locale.ROOT));
        String ownerFilter = "";
        if (!request.getGlobal_search()) {
            ownerFilter = " AND OWNER = ?";
            args.add(firstNonBlank(request.getParent_schema(), request.getSchema(), preferredSchema));
        }
        args.add(preferredSchema);
        args.add(limit + 1);
        String sql = """
            SELECT OWNER, OBJECT_NAME, OBJECT_TYPE FROM (
                SELECT OWNER, OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS
                WHERE OBJECT_TYPE IN (%s) AND %s%s
                ORDER BY CASE WHEN OWNER = ? THEN 0 ELSE 1 END, OBJECT_NAME, OWNER, OBJECT_TYPE
            ) WHERE ROWNUM <= ?
            """.formatted(types, completionNamePredicate("OBJECT_NAME", request.getCase_sensitive()), ownerFilter);
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        boolean incomplete = false;
        try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
            bindCompletionArgs(stmt, args);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    if (candidates.size() == limit) {
                        incomplete = true;
                        break;
                    }
                    String objectType = rs.getString(3);
                    candidates.add(new CompletionAssistantCandidate(rs.getString(2),
                        "PROCEDURE".equals(objectType) ? CompletionAssistantCandidateKind.PROCEDURE
                            : "SEQUENCE".equals(objectType) ? CompletionAssistantCandidateKind.SEQUENCE : CompletionAssistantCandidateKind.FUNCTION,
                        blankToNull(request.getDatabase()), rs.getString(1), null, null, null, objectType));
                }
            }
        }
        return new CompletionAssistantResponse(candidates, incomplete, false, true);
    }

    private CompletionAssistantResponse completionAssistantPackageMembers(CompletionAssistantRequest request) throws SQLException {
        String owner = firstNonBlank(request.getParent_schema(), request.getSchema(), preferredCompletionSchema(request));
        String packageName = request.getParent_name();
        String objectId;
        try (PreparedStatement stmt = requireConnection().prepareStatement(
            "SELECT OBJECT_ID FROM ALL_OBJECTS WHERE OWNER = ? AND OBJECT_NAME = ? AND OBJECT_TYPE = 'PACKAGE'")) {
            bindCompletionArgs(stmt, List.of(owner, packageName));
            try (ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) throw new SQLException("Package is not visible: " + owner + "." + packageName);
                objectId = rs.getString(1);
            }
        }
        int limit = boundedCompletionLimit(request.getMax_results());
        String pattern = completionLikePattern(request.getMask(), request.getMatch_mode());
        List<Object> args = new ArrayList<>(List.of(owner, packageName, objectId,
            request.getCase_sensitive() ? pattern : pattern.toUpperCase(Locale.ROOT)));
        String kindFilter = request.getObject_kinds().contains(CompletionAssistantObjectKind.ROUTINE)
            || (request.getObject_kinds().contains(CompletionAssistantObjectKind.PROCEDURE)
                && request.getObject_kinds().contains(CompletionAssistantObjectKind.FUNCTION))
            ? "" : request.getObject_kinds().contains(CompletionAssistantObjectKind.FUNCTION)
                ? " WHERE ROUTINE_KIND = 'FUNCTION'" : " WHERE ROUTINE_KIND = 'PROCEDURE'";
        args.add(limit + 1);
        // Limit subprograms before loading arguments, so the last signature cannot be cut in half.
        String sql = """
            SELECT PROCEDURE_NAME, SUBPROGRAM_ID, ROUTINE_KIND FROM (
                SELECT * FROM (
                    SELECT p.PROCEDURE_NAME, p.SUBPROGRAM_ID,
                        CASE WHEN EXISTS (SELECT 1 FROM ALL_ARGUMENTS a
                            WHERE a.OWNER = p.OWNER AND a.OBJECT_ID = p.OBJECT_ID
                              AND a.SUBPROGRAM_ID = p.SUBPROGRAM_ID AND a.DATA_LEVEL = 0 AND a.POSITION = 0)
                            THEN 'FUNCTION' ELSE 'PROCEDURE' END ROUTINE_KIND
                    FROM ALL_PROCEDURES p
                    WHERE p.OWNER = ? AND p.OBJECT_NAME = ? AND p.OBJECT_ID = ?
                      AND p.OBJECT_TYPE = 'PACKAGE' AND p.PROCEDURE_NAME IS NOT NULL AND %s
                )%s ORDER BY PROCEDURE_NAME, SUBPROGRAM_ID
            ) WHERE ROWNUM <= ?
            """.formatted(completionNamePredicate("p.PROCEDURE_NAME", request.getCase_sensitive()), kindFilter);
        List<PackageCompletionMember> members = new ArrayList<>();
        boolean incomplete = false;
        try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
            bindCompletionArgs(stmt, args);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    if (members.size() == limit) { incomplete = true; break; }
                    members.add(new PackageCompletionMember(rs.getString(1), rs.getString(2), "FUNCTION".equals(rs.getString(3))));
                }
            }
        }
        if (!members.isEmpty()) {
            String placeholders = String.join(",", Collections.nCopies(members.size(), "?"));
            String argumentSql = """
                SELECT a.SUBPROGRAM_ID, a.POSITION, a.ARGUMENT_NAME, a.IN_OUT, a.DATA_TYPE,
                    a.TYPE_OWNER, a.TYPE_NAME, a.TYPE_SUBNAME, a.DEFAULTED, type_owner_object.OWNER AS TYPE_SCHEMA
                FROM ALL_ARGUMENTS a
                LEFT JOIN ALL_OBJECTS type_owner_object
                    ON type_owner_object.OBJECT_TYPE = 'DATABASE'
                    AND TO_CHAR(type_owner_object.OBJECT_ID) = TRIM(a.TYPE_OWNER)
                WHERE a.OWNER = ? AND a.OBJECT_ID = ? AND a.DATA_LEVEL = 0 AND a.SUBPROGRAM_ID IN (%s)
                ORDER BY a.SUBPROGRAM_ID, a.POSITION, a.SEQUENCE
                """.formatted(placeholders);
            List<Object> argumentArgs = new ArrayList<>(List.of(owner, objectId));
            Map<String, PackageCompletionMember> byId = new LinkedHashMap<>();
            for (PackageCompletionMember member : members) {
                argumentArgs.add(member.id);
                byId.put(member.id, member);
            }
            try (PreparedStatement stmt = requireConnection().prepareStatement(argumentSql)) {
                bindCompletionArgs(stmt, argumentArgs);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        PackageCompletionMember member = byId.get(rs.getString(1));
                        if (member == null) continue;
                        String typeName = rs.getString(7);
                        String typeOwner = rs.getString(6);
                        // OB can expose a padded database object ID instead of the schema name.
                        if (typeOwner != null && typeOwner.matches("[0-9]+ +")) typeOwner = rs.getString(10);
                        if (typeName != null && typeOwner == null) {
                            member.signatureKnown = false;
                            continue;
                        }
                        String type = typeName == null ? rs.getString(5)
                            : java.util.stream.Stream.of(typeOwner, typeName, rs.getString(8))
                                .filter(value -> value != null && !value.isBlank())
                                .map(OceanBaseOracleAgent::quotePackageCompletionIdentifier)
                                .collect(java.util.stream.Collectors.joining("."));
                        if (rs.getInt(2) == 0) {
                            member.returnType = type;
                            continue;
                        }
                        String name = rs.getString(3);
                        String direction = rs.getString(4);
                        if (name == null || type == null || direction == null) {
                            member.signatureKnown = false;
                            continue;
                        }
                        member.parameters.add(quotePackageCompletionIdentifier(name) + " " + direction + " " + type
                            + ("Y".equals(rs.getString(9)) ? " DEFAULT" : ""));
                    }
                }
            }
        }
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        for (PackageCompletionMember member : members) {
            String identity = owner.length() + ":" + owner + ":" + objectId + ":" + member.id;
            candidates.add(new CompletionAssistantCandidate(member.name,
                member.function ? CompletionAssistantCandidateKind.FUNCTION : CompletionAssistantCandidateKind.PROCEDURE,
                blankToNull(request.getDatabase()), owner, owner, packageName, null, member.returnType,
                member.signatureKnown ? String.join(", ", member.parameters) : null, identity));
        }
        return new CompletionAssistantResponse(candidates, incomplete, false, true);
    }

    private static String quotePackageCompletionIdentifier(String identifier) {
        return identifier.matches("[A-Z][A-Z0-9_$#]*") ? identifier : "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    private static final class PackageCompletionMember {
        final String name;
        final String id;
        final boolean function;
        final List<String> parameters = new ArrayList<>();
        boolean signatureKnown = true;
        String returnType;

        PackageCompletionMember(String name, String id, boolean function) {
            this.name = name;
            this.id = id;
            this.function = function;
        }
    }

    private CompletionAssistantResponse completionAssistantTables(CompletionAssistantRequest request) throws SQLException {
        int limit = boundedCompletionLimit(request.getMax_results());
        int scanLimit = Math.min(1000, Math.max(limit * 3, limit + 1));
        String preferredSchema = preferredCompletionSchema(request);
        CompletionTablesQuery query = buildCompletionTablesQuery(request, preferredSchema, scanLimit + 1);
        List<CompletionTableRow> rows = new ArrayList<>();
        try (PreparedStatement stmt = requireConnection().prepareStatement(query.sql)) {
            bindCompletionArgs(stmt, query.args);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    rows.add(new CompletionTableRow(
                        rs.getString(1),
                        rs.getString(2),
                        rs.getString(3),
                        rs.getString(4),
                        rs.getString(5)
                    ));
                }
            }
        }
        Set<CompletionSynonymTarget> validTargets = validCompletionSynonymTargets(
            rows,
            completionTableObjectTypes(request.getObject_kinds())
        );
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        for (CompletionTableRow row : rows) {
            if (row.name == null || row.name.isBlank()) {
                continue;
            }
            if ("SYNONYM".equalsIgnoreCase(row.objectType)
                && (row.targetOwner == null || row.targetName == null
                    || !validTargets.contains(new CompletionSynonymTarget(row.targetOwner, row.targetName)))) {
                continue;
            }
            CompletionAssistantCandidateKind kind = "VIEW".equalsIgnoreCase(row.objectType)
                ? CompletionAssistantCandidateKind.VIEW
                : CompletionAssistantCandidateKind.TABLE;
            candidates.add(new CompletionAssistantCandidate(
                row.name,
                kind,
                blankToNull(request.getDatabase()),
                "SYNONYM".equalsIgnoreCase(row.objectType) && "__public".equals(row.owner) ? "PUBLIC" : row.owner,
                null,
                null,
                null,
                row.objectType
            ));
        }
        boolean incomplete = candidates.size() > limit;
        if (incomplete) {
            candidates = new ArrayList<>(candidates.subList(0, limit));
        }
        return new CompletionAssistantResponse(candidates, incomplete, false);
    }

    static CompletionTablesQuery buildCompletionTablesQuery(
        CompletionAssistantRequest request,
        String preferredSchema,
        int limit
    ) {
        List<String> objectTypes = completionTableObjectTypes(request.getObject_kinds());
        boolean caseSensitive = request.getCase_sensitive();
        String pattern = completionLikePattern(request.getMask(), request.getMatch_mode());
        // OceanBase Oracle matches metadata the same way as listTables: fold the
        // bind value in Java and compare UPPER(column) LIKE ?. UPPER(?) on binds
        // is unreliable for fuzzy/lowercase masks in this driver.
        if (!caseSensitive) {
            pattern = pattern.toUpperCase(Locale.ROOT);
        }
        List<Object> args = new ArrayList<>();
        String namePredicate = completionNamePredicate("o.OBJECT_NAME", caseSensitive);
        String synonymNamePredicate = completionNamePredicate("s.SYNONYM_NAME", caseSensitive);
        args.add(pattern);

        String ownerPredicate = "";
        String synonymOwnerPredicate = "";
        String owner = "";
        if (!request.getGlobal_search()) {
            owner = firstNonBlank(request.getParent_schema(), request.getSchema(), preferredSchema);
            if (owner == null) {
                owner = "";
            }
            owner = owner.toUpperCase(Locale.ROOT);
            args.add(owner);
            ownerPredicate = " AND UPPER(o.OWNER) = ?";
        }

        args.add(pattern);
        if (!owner.isEmpty()) {
            args.add(owner);
            synonymOwnerPredicate = " AND UPPER(s.OWNER) = ?";
            if (request.getParent_schema() == null || request.getParent_schema().isBlank()) {
                synonymOwnerPredicate = " AND (UPPER(s.OWNER) = ? OR s.OWNER IN ('PUBLIC', '__public'))";
            }
        }
        if (!request.getGlobal_search() && "__PUBLIC".equals(owner)) {
            ownerPredicate += " AND 1 = 0";
            synonymOwnerPredicate += " AND 1 = 0";
        }

        String preferred = preferredSchema == null ? "" : preferredSchema.trim();
        String preferredFolded = caseSensitive ? preferred : preferred.toUpperCase(Locale.ROOT);
        String exactMask = request.getMask() == null ? "" : request.getMask().trim();
        String exactFolded = caseSensitive ? exactMask : exactMask.toUpperCase(Locale.ROOT);
        args.add(preferredFolded);
        args.add(exactFolded);
        args.add(limit);

        String typeList = String.join(", ", objectTypes);
        String baseSql = """
            SELECT o.OWNER,
                   o.OBJECT_NAME,
                   o.OBJECT_TYPE,
                   CAST(NULL AS VARCHAR2(128)) AS TARGET_OWNER,
                   CAST(NULL AS VARCHAR2(128)) AS TARGET_NAME
              FROM ALL_OBJECTS o
             WHERE o.OBJECT_TYPE IN (%s)
               AND %s%s
            UNION ALL
            SELECT s.OWNER,
                   s.SYNONYM_NAME AS OBJECT_NAME,
                   'SYNONYM' AS OBJECT_TYPE,
                   s.TABLE_OWNER AS TARGET_OWNER,
                   s.TABLE_NAME AS TARGET_NAME
              FROM ALL_SYNONYMS s
             WHERE s.DB_LINK IS NULL
               AND %s%s
            """.formatted(typeList, namePredicate, ownerPredicate, synonymNamePredicate, synonymOwnerPredicate)
            .stripIndent()
            .trim();

        String preferredOwnerPredicate = caseSensitive ? "OWNER = ?" : "UPPER(OWNER) = ?";
        String exactNamePredicate = caseSensitive
            ? "OBJECT_NAME = ?"
            : "UPPER(OBJECT_NAME) = ?";
        String orderedSql = """
            SELECT OWNER, OBJECT_NAME, OBJECT_TYPE, TARGET_OWNER, TARGET_NAME
              FROM (
            %s
              )
            ORDER BY CASE
                       WHEN %s THEN 0
                       WHEN OWNER IN ('PUBLIC', '__public') THEN 1
                       WHEN OWNER IN ('SYS','SYSTEM','SYSMAN','DBSNMP','OUTLN','XDB','MDSYS','CTXSYS','WMSYS') THEN 3
                       ELSE 2
                     END,
                     CASE WHEN %s THEN 0 ELSE 1 END,
                     CASE OBJECT_TYPE WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'SYNONYM' THEN 3 ELSE 4 END,
                     OBJECT_NAME,
                     OWNER
            """.formatted(baseSql, preferredOwnerPredicate, exactNamePredicate).stripIndent().trim();

        String sql = """
            SELECT OWNER, OBJECT_NAME, OBJECT_TYPE, TARGET_OWNER, TARGET_NAME
              FROM (
            %s
              )
             WHERE ROWNUM <= ?
            """.formatted(orderedSql).stripIndent().trim();

        return new CompletionTablesQuery(sql, args);
    }

    private static List<String> completionTableObjectTypes(List<CompletionAssistantObjectKind> kinds) {
        List<String> objectTypes = new ArrayList<>();
        boolean any = kinds == null || kinds.isEmpty();
        if (any || kinds.contains(CompletionAssistantObjectKind.TABLE)) {
            objectTypes.add("'TABLE'");
        }
        if (any || kinds.contains(CompletionAssistantObjectKind.VIEW)) {
            objectTypes.add("'VIEW'");
        }
        if (objectTypes.isEmpty()) {
            objectTypes.add("'TABLE'");
            objectTypes.add("'VIEW'");
        }
        return objectTypes;
    }

    private static boolean hasTableLikeCompletionKind(List<CompletionAssistantObjectKind> kinds) {
        if (kinds == null || kinds.isEmpty()) {
            return true;
        }
        for (CompletionAssistantObjectKind kind : kinds) {
            if (kind == CompletionAssistantObjectKind.TABLE || kind == CompletionAssistantObjectKind.VIEW) {
                return true;
            }
        }
        return false;
    }

    private String preferredCompletionSchema(CompletionAssistantRequest request) throws SQLException {
        String preferred = firstNonBlank(request.getSchema());
        if (preferred != null && !preferred.isBlank()) {
            return preferred;
        }
        String current = currentSchema();
        return current == null ? "" : current;
    }

    private static String completionLikePattern(String mask, CompletionAssistantMatchMode matchMode) {
        String escaped = escapeLikePattern(mask == null ? "" : mask.trim());
        if (matchMode == CompletionAssistantMatchMode.CONTAINS) {
            return "%" + escaped + "%";
        }
        return escaped + "%";
    }

    private static String escapeLikePattern(String mask) {
        return mask.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
    }

    private static String completionNamePredicate(String column, boolean caseSensitive) {
        if (caseSensitive) {
            return column + " LIKE ? ESCAPE '\\'";
        }
        return "UPPER(" + column + ") LIKE ? ESCAPE '\\'";
    }

    private static int boundedCompletionLimit(Integer requested) {
        if (requested == null || requested <= 0) {
            return 100;
        }
        return Math.min(requested, 1000);
    }

    private static String firstNonBlank(String... values) {
        if (values == null) {
            return null;
        }
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value.trim();
            }
        }
        return null;
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    private static void bindCompletionArgs(PreparedStatement stmt, List<Object> args) throws SQLException {
        for (int i = 0; i < args.size(); i++) {
            Object arg = args.get(i);
            if (arg instanceof Integer integer) {
                stmt.setInt(i + 1, integer);
            } else {
                stmt.setString(i + 1, arg == null ? null : String.valueOf(arg));
            }
        }
    }

    private Set<CompletionSynonymTarget> validCompletionSynonymTargets(
        List<CompletionTableRow> rows,
        List<String> objectTypes
    ) throws SQLException {
        Set<CompletionSynonymTarget> targets = new LinkedHashSet<>();
        for (CompletionTableRow row : rows) {
            if ("SYNONYM".equalsIgnoreCase(row.objectType) && row.targetOwner != null && row.targetName != null) {
                targets.add(new CompletionSynonymTarget(row.targetOwner, row.targetName));
            }
        }
        Set<CompletionSynonymTarget> valid = new HashSet<>();
        if (targets.isEmpty()) {
            return valid;
        }
        String typeList = String.join(", ", objectTypes);
        List<CompletionSynonymTarget> ordered = new ArrayList<>(targets);
        for (int start = 0; start < ordered.size(); start += 100) {
            List<CompletionSynonymTarget> batch = ordered.subList(start, Math.min(start + 100, ordered.size()));
            List<Object> args = new ArrayList<>();
            List<String> predicates = new ArrayList<>();
            for (CompletionSynonymTarget target : batch) {
                args.add(target.owner());
                args.add(target.name());
                predicates.add("(o.OWNER = ? AND o.OBJECT_NAME = ?)");
            }
            String sql = "SELECT DISTINCT o.OWNER, o.OBJECT_NAME"
                + " FROM ALL_OBJECTS o"
                + " WHERE o.OBJECT_TYPE IN (" + typeList + ")"
                + " AND (" + String.join(" OR ", predicates) + ")";
            try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
                bindCompletionArgs(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        valid.add(new CompletionSynonymTarget(rs.getString(1), rs.getString(2)));
                    }
                }
            }
        }
        return valid;
    }

    record CompletionSynonymTarget(String owner, String name) {
    }

    static final class CompletionTableRow {
        final String owner;
        final String name;
        final String objectType;
        final String targetOwner;
        final String targetName;

        CompletionTableRow(String owner, String name, String objectType, String targetOwner, String targetName) {
            this.owner = owner;
            this.name = name;
            this.objectType = objectType;
            this.targetOwner = targetOwner;
            this.targetName = targetName;
        }
    }

    static final class CompletionTablesQuery {
        final String sql;
        final List<Object> args;

        CompletionTablesQuery(String sql, List<Object> args) {
            this.sql = sql;
            this.args = List.copyOf(args);
        }
    }

    private static MetadataSql oceanBaseMetadataSql(
        String baseSql,
        String selectList,
        String nameColumn,
        String orderSql,
        String owner,
        List<String> objectTypes,
        MetadataListConstraints constraints
    ) {
        List<Object> args = new ArrayList<>();
        args.add(owner);
        args.addAll(objectTypes);
        String sql = baseSql;
        if (constraints.hasFilter()) {
            sql += " AND (UPPER(" + nameColumn + ") LIKE ? ESCAPE '\\'"
                + " OR UPPER(c.COMMENTS) LIKE ? ESCAPE '\\')";
            String pattern = constraints.fuzzyLikePattern().toUpperCase(Locale.ROOT);
            args.add(pattern);
            args.add(pattern);
        }
        sql += "\n" + orderSql;
        if (constraints.hasLimit()) {
            // OceanBase Oracle mode is safest with the classic ordered ROWNUM wrapper for paged metadata.
            int offset = constraints.getOffset() == null ? 0 : constraints.getOffset();
            sql = "SELECT " + selectList + "\nFROM (\n  SELECT DBX_Q.*, ROWNUM AS DBX_RN\n  FROM (\n"
                + sql
                + "\n  ) DBX_Q\n  WHERE ROWNUM <= ?\n)\nWHERE DBX_RN > ?";
            args.add((long) offset + constraints.getLimit());
            args.add(offset);
        } else if (constraints.hasOffset()) {
            sql = "SELECT " + selectList + "\nFROM (\n  SELECT DBX_Q.*, ROWNUM AS DBX_RN\n  FROM (\n"
                + sql
                + "\n  ) DBX_Q\n)\nWHERE DBX_RN > ?";
            args.add(constraints.getOffset());
        }
        if (constraints.hasLimit() || constraints.hasOffset()) {
            sql += "\nORDER BY DBX_RN";
        }
        return new MetadataSql(sql, args);
    }

    private static List<String> oceanBaseTableTypes(MetadataListConstraints constraints) {
        if (!constraints.hasObjectTypes()) {
            return List.of("TABLE", "VIEW");
        }
        List<String> result = new ArrayList<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            result.add("TABLE");
        }
        if (constraints.tableTypeAllowed("VIEW")) {
            result.add("VIEW");
        }
        return result;
    }

    private static List<String> oceanBaseObjectTypes(MetadataListConstraints constraints, boolean exact) {
        List<String> supported = new ArrayList<>(List.of("TABLE", "VIEW", "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE BODY", "SEQUENCE", "SYNONYM", "TYPE", "TYPE BODY", "INDEX"));
        if (exact) supported.add("TRIGGER");
        if (!constraints.hasObjectTypes()) {
            return supported;
        }
        List<String> result = new ArrayList<>();
        for (String objectType : supported) {
            if (constraints.objectTypeAllowed(objectType)) {
                result.add(objectType);
            }
        }
        return result;
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        return getObjectSource(schema, name, objectType, false);
    }

    @Override
    public ObjectSource getObjectSourceWithOrigin(String schema, String name, String objectType) {
        return getObjectSource(schema, name, objectType, true);
    }

    private ObjectSource getObjectSource(String schema, String name, String objectType, boolean exactMetadataKind) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String objectName = normalizeObjectName(name);
            String normalizedType = normalizeObjectSourceType(objectType);
            if (prefersDictionarySource(normalizedType)) {
                return getDictionaryFirstObjectSource(owner, objectName, normalizedType, exactMetadataKind);
            }
            String source;
            SQLException metadataError = null;
            try {
                source = queryDbmsMetadataSource(owner, objectName, normalizedType);
            } catch (SQLException e) {
                metadataError = e;
                source = null;
            }

            if ((source == null || source.trim().isEmpty()) && supportsDictionarySource(normalizedType)) {
                try {
                    // OceanBase versions and tenant privileges differ in DBMS_METADATA coverage.
                    // Oracle-compatible dictionary views keep schema compare and source editing usable.
                    source = queryDictionarySource(owner, objectName, normalizedType);
                } catch (SQLException fallbackError) {
                    if (metadataError != null) {
                        metadataError.addSuppressed(fallbackError);
                        throw metadataError;
                    }
                    throw fallbackError;
                }
            }
            if (metadataError != null && (source == null || source.trim().isEmpty())) {
                throw metadataError;
            }
            return new ObjectSource(objectName, normalizedType, owner, source == null ? "" : source);
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType, MetadataReadOptions options) {
        if (options == null || !options.exact() || !"TRIGGER".equals(normalizeObjectSourceType(objectType))) {
            return getObjectSource(schema, name, objectType);
        }
        return unchecked(() -> new OracleTriggerReader(requireConnection(), "oceanbase-oracle").getObjectSource(schema, name));
    }

    private ObjectSource getDictionaryFirstObjectSource(String owner, String name, String objectType, boolean exactMetadataKind) throws SQLException {
        String source;
        String origin = "oceanbase-dictionary";
        SQLException dictionaryError = null;
        try {
            source = queryDictionarySource(owner, name, objectType);
        } catch (SQLException e) {
            dictionaryError = e;
            source = null;
        }

        if (source == null || source.trim().isEmpty()) {
            try {
                source = queryDbmsMetadataSource(owner, name,
                    exactMetadataKind && "PACKAGE".equals(objectType) ? "PACKAGE_SPEC" : objectType);
                origin = "oracle-metadata";
            } catch (SQLException metadataError) {
                if (dictionaryError != null) {
                    dictionaryError.addSuppressed(metadataError);
                    throw dictionaryError;
                }
                throw metadataError;
            }
        }
        if ("TYPE".equals(objectType) || "TYPE_BODY".equals(objectType)) {
            if (source == null || source.trim().isEmpty()) {
                throw new SQLException("No complete source available for " + owner + "." + name + " (" + objectType + ")");
            }
            return new ObjectSource(name, objectType, owner, source, false);
        }
        ObjectSource result = new ObjectSource(name, objectType, owner, source == null ? "" : source);
        result.setSourceOrigin(origin);
        return result;
    }

    private String queryDbmsMetadataSource(String owner, String name, String objectType) throws SQLException {
        if ("SYNONYM".equals(objectType)) {
            // GET_DDL does not cover synonyms on every supported OB version.
            return OceanBaseSchemaObjects.synonymSource(requireConnection(), owner, name);
        }
        String sql = "SELECT DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL";
        try (var stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, objectType);
            stmt.setString(2, name);
            stmt.setString(3, owner);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? rs.getString(1) : null;
            }
        }
    }

    private String queryDictionarySource(String owner, String name, String objectType) throws SQLException {
        if ("SEQUENCE".equals(objectType)) {
            return OceanBaseSchemaObjects.sequenceSource(requireConnection(), owner, name);
        }
        if ("VIEW".equals(objectType)) {
            String sql = "SELECT TEXT FROM ALL_VIEWS WHERE OWNER = ? AND VIEW_NAME = ?";
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, name);
                try (ResultSet rs = stmt.executeQuery()) {
                    return rs.next() ? rs.getString(1) : null;
                }
            }
        }

        String sourceType = switch (objectType) {
            case "PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE" -> objectType;
            case "PACKAGE_BODY" -> "PACKAGE BODY";
            case "TYPE_BODY" -> "TYPE BODY";
            default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
        };
        String sql = "SELECT TEXT FROM ALL_SOURCE WHERE OWNER = ? AND NAME = ? AND TYPE = ? ORDER BY LINE";
        StringBuilder source = new StringBuilder();
        try (var stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, owner);
            stmt.setString(2, name);
            stmt.setString(3, sourceType);
            stmt.setFetchSize(256);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String line = rs.getString(1);
                    if (line != null) {
                        source.append(line);
                    }
                }
            }
        }
        return editableOracleSource(source.toString());
    }

    private static String normalizeObjectSourceType(String objectType) {
        String normalized = objectType == null
            ? ""
            : objectType.trim().toUpperCase(Locale.ROOT).replace(' ', '_');
        return switch (normalized) {
            case "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "SYNONYM",
                "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY" -> normalized;
            default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
        };
    }

    private static boolean supportsDictionarySource(String objectType) {
        return switch (objectType) {
            case "VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY", "SEQUENCE" -> true;
            default -> false;
        };
    }

    private static boolean prefersDictionarySource(String objectType) {
        return switch (objectType) {
            case "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY", "TRIGGER", "TYPE", "TYPE_BODY" -> true;
            default -> false;
        };
    }

    private static String editableOracleSource(String source) {
        String trimmed = source.trim();
        if (trimmed.isEmpty() || trimmed.regionMatches(true, 0, "CREATE ", 0, "CREATE ".length())) {
            return trimmed;
        }
        return "CREATE OR REPLACE " + trimmed;
    }

    private static String placeholders(int count) {
        return String.join(", ", java.util.Collections.nCopies(count, "?"));
    }

    private static void bind(java.sql.PreparedStatement stmt, List<Object> args) throws SQLException {
        for (int index = 0; index < args.size(); index += 1) {
            Object arg = args.get(index);
            if (arg instanceof Integer) {
                stmt.setInt(index + 1, (Integer) arg);
            } else if (arg instanceof Long) {
                stmt.setLong(index + 1, (Long) arg);
            } else {
                stmt.setString(index + 1, String.valueOf(arg));
            }
        }
    }

    private static final class MetadataSql {
        private final String sql;
        private final List<Object> args;

        private MetadataSql(String sql, List<Object> args) {
            this.sql = sql;
            this.args = args;
        }
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return getColumnsInContext(schema, table, null);
    }

    @Override
    public List<ColumnInfo> getColumnsInContext(String schema, String table, String currentSchema) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema == null || schema.isBlank() ? currentSchema : schema);
            String tableName = normalizeObjectName(table);
            String initialOwner = owner;
            String initialName = tableName;
            boolean publicFallback = false;
            Set<List<String>> visited = new HashSet<>();
            for (int depth = 0; depth <= 32; depth++) {
                if (!visited.add(List.of(owner, tableName))) {
                    throw new SQLException("Synonym cycle detected at " + owner + "." + tableName);
                }
                List<ColumnInfo> columns = getObjectColumns(owner, tableName);
                if (!columns.isEmpty()) {
                    if (depth > 0) {
                        if (publicFallback) verifyPublicColumnTarget(initialOwner, initialName, owner, tableName);
                        String objectType = queryColumnObjectType(owner, tableName);
                        for (ColumnInfo column : columns) {
                            column.setResolved_schema(owner);
                            column.setResolved_table(tableName);
                            column.setResolved_object_type(objectType);
                        }
                    }
                    return columns;
                }
                String objectType = queryColumnObjectType(owner, tableName);
                if (objectType != null && !"SYNONYM".equals(objectType)) {
                    throw new SQLException("Column metadata for " + owner + "." + tableName + " (" + objectType + ") is not accessible or not available");
                }
                SynonymTarget target = queryColumnSynonym(owner, tableName);
                if (target == null && objectType == null && depth == 0 && (schema == null || schema.isBlank())) {
                    target = queryColumnSynonym("PUBLIC", tableName);
                    // OceanBase 4.2.5 exposes public synonyms under its internal dictionary owner.
                    if (target == null) target = queryColumnSynonym("__public", tableName);
                    publicFallback = target != null;
                }
                if (target == null) {
                    throw new SQLException("Object " + owner + "." + tableName + " not found or not accessible for column metadata");
                }
                if (target.databaseLink() != null && !target.databaseLink().isBlank()) {
                    throw new SQLException("Column metadata for DBLink synonyms is not supported: " + owner + "." + tableName);
                }
                if (target.owner() == null || target.owner().isBlank() || target.name() == null || target.name().isBlank()) {
                    throw new SQLException("Incomplete synonym target metadata for " + owner + "." + tableName);
                }
                owner = target.owner();
                tableName = target.name();
            }
            throw new SQLException("Synonym resolution exceeded 32 links");
        });
    }

    private record SynonymTarget(String owner, String name, String databaseLink) {}

    private void verifyPublicColumnTarget(String owner, String name, String targetOwner, String targetName) throws SQLException {
        // ALL_OBJECTS can hide a foreign-schema object that still shadows a public synonym.
        // NAME_RESOLVE stops at DBLinks; no remote resolution is performed here.
        String originalSchema = currentSchema();
        if (originalSchema.isBlank()) throw new SQLException("Cannot determine current schema for public synonym resolution");
        boolean switchSchema = !owner.equals(originalSchema);
        Exception primaryError = null;
        try {
            if (switchSchema) {
                try (var stmt = requireConnection().createStatement()) {
                    stmt.execute(setSchemaSQL(owner));
                }
            }
            try (var stmt = requireConnection().prepareCall("BEGIN DBMS_UTILITY.NAME_RESOLVE(?, ?, ?, ?, ?, ?, ?, ?); END;")) {
                stmt.setString(1, quoteIdentifier(name));
                stmt.setInt(2, 0);
                for (int index = 3; index <= 6; index++) stmt.registerOutParameter(index, Types.VARCHAR);
                stmt.registerOutParameter(7, Types.NUMERIC);
                stmt.registerOutParameter(8, Types.NUMERIC);
                stmt.execute();
                String databaseLink = stmt.getString(6);
                if (databaseLink != null && !databaseLink.isBlank()) {
                    throw new SQLException("Column metadata for DBLink synonyms is not supported: " + owner + "." + name);
                }
                if (!targetOwner.equals(stmt.getString(3)) || !targetName.equals(stmt.getString(4))) {
                    throw new SQLException("Public synonym target does not match database name resolution for " + owner + "." + name
                        + "; a local object may be inaccessible");
                }
            }
        } catch (SQLException | RuntimeException error) {
            primaryError = error;
            throw error;
        } finally {
            if (switchSchema) {
                try (var stmt = requireConnection().createStatement()) {
                    stmt.execute(setSchemaSQL(originalSchema));
                } catch (SQLException restoreError) {
                    if (primaryError == null) throw restoreError;
                    primaryError.addSuppressed(restoreError);
                }
            }
        }
    }

    private SynonymTarget queryColumnSynonym(String owner, String name) throws SQLException {
        String sql = "SELECT TABLE_OWNER, TABLE_NAME, DB_LINK FROM ALL_SYNONYMS WHERE OWNER = ? AND SYNONYM_NAME = ?";
        try (var stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, owner);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? new SynonymTarget(rs.getString("TABLE_OWNER"), rs.getString("TABLE_NAME"), rs.getString("DB_LINK")) : null;
            }
        }
    }

    private String queryColumnObjectType(String owner, String name) throws SQLException {
        String sql = """
            SELECT OBJECT_TYPE FROM ALL_OBJECTS
            WHERE OWNER = ? AND OBJECT_NAME = ?
              AND OBJECT_TYPE IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'SYNONYM',
                'SEQUENCE', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE')
            """;
        try (var stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, owner);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                String type = null;
                while (rs.next()) {
                    String candidate = rs.getString("OBJECT_TYPE");
                    if ("MATERIALIZED VIEW".equals(candidate)) return candidate;
                    if (type == null || "VIEW".equals(candidate)) type = candidate;
                }
                return type;
            }
        }
    }

    private List<ColumnInfo> getObjectColumns(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String sql = """
                SELECT c.COLUMN_NAME, c.DATA_TYPE, c.NULLABLE, c.DATA_PRECISION, c.DATA_SCALE,
                    c.DATA_LENGTH, c.CHAR_LENGTH, c.CHAR_USED, c.DATA_DEFAULT, cc.COMMENTS,
                    CASE WHEN pk.COLUMN_NAME IS NULL THEN 0 ELSE 1 END AS IS_PK
                FROM ALL_TAB_COLUMNS c
                LEFT JOIN ALL_COL_COMMENTS cc
                    ON cc.OWNER = c.OWNER AND cc.TABLE_NAME = c.TABLE_NAME AND cc.COLUMN_NAME = c.COLUMN_NAME
                LEFT JOIN (
                    SELECT cols.COLUMN_NAME
                    FROM ALL_CONS_COLUMNS cols
                    JOIN ALL_CONSTRAINTS cons
                        ON cols.CONSTRAINT_NAME = cons.CONSTRAINT_NAME AND cols.OWNER = cons.OWNER
                    WHERE cons.CONSTRAINT_TYPE = 'P' AND cons.OWNER = ? AND cons.TABLE_NAME = ?
                ) pk ON pk.COLUMN_NAME = c.COLUMN_NAME
                WHERE c.OWNER = ? AND c.TABLE_NAME = ?
                ORDER BY c.COLUMN_ID
                """.stripIndent().trim();

            List<ColumnInfo> result = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                stmt.setString(3, owner);
                stmt.setString(4, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        // Oracle-compatible DATA_DEFAULT is LONG-like; read it before other metadata fields.
                        String defaultValue = rs.getString("DATA_DEFAULT");
                        String name = rs.getString("COLUMN_NAME");
                        String baseType = rs.getString("DATA_TYPE");
                        Integer numPrec = intOrNull(rs, "DATA_PRECISION");
                        Integer numScale = intOrNull(rs, "DATA_SCALE");
                        Integer dataLen = intOrNull(rs, "DATA_LENGTH");
                        Integer charLen = intOrNull(rs, "CHAR_LENGTH");
                        result.add(new ColumnInfo(
                            name,
                            formatDataType(baseType, numPrec, numScale, dataLen, charLen, rs.getString("CHAR_USED")),
                            "Y".equalsIgnoreCase(rs.getString("NULLABLE")),
                            defaultValue,
                            rs.getInt("IS_PK") == 1,
                            null,
                            rs.getString("COMMENTS"),
                            numPrec,
                            numScale,
                            charLen
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public String getTableDdl(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String ddl = queryDbmsMetadataSource(owner, tableName, "TABLE");
            if (ddl == null || ddl.isBlank()) {
                throw new SQLException("DBMS_METADATA.GET_DDL returned empty DDL for " + owner + "." + tableName);
            }
            // OceanBase 4.2.5 omits the owner from CREATE TABLE, even for another schema.
            var header = Pattern.compile("(?i)^(\\s*CREATE\\s+(?:GLOBAL\\s+TEMPORARY\\s+)?TABLE\\s+)"
                + Pattern.quote(quoteIdentifier(tableName)) + "(?=\\s*\\()").matcher(ddl);
            if (header.find()) {
                ddl = header.replaceFirst(Matcher.quoteReplacement(header.group(1) + quoteIdentifier(owner) + "." + quoteIdentifier(tableName)));
            }
            ddl = ddl.strip();
            if (!ddl.endsWith(";")) ddl += ";";

            // GET_DDL(TABLE) includes constraints/partitioning, but not secondary indexes or comments.
            String indexSql = """
                SELECT i.INDEX_NAME FROM ALL_INDEXES i
                WHERE i.TABLE_OWNER = ? AND i.TABLE_NAME = ?
                  AND NOT EXISTS (SELECT 1 FROM ALL_CONSTRAINTS c
                    WHERE c.OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME
                      AND c.CONSTRAINT_TYPE IN ('P', 'U'))
                  AND NOT (i.INDEX_NAME = 'IDX_FOR_HEAP_GTT_' || i.TABLE_NAME
                    AND EXISTS (SELECT 1 FROM ALL_TABLES t WHERE t.OWNER = i.TABLE_OWNER
                      AND t.TABLE_NAME = i.TABLE_NAME AND t.TEMPORARY = 'Y')
                    AND EXISTS (SELECT 1 FROM ALL_IND_COLUMNS c WHERE c.INDEX_OWNER = i.OWNER
                      AND c.INDEX_NAME = i.INDEX_NAME AND c.COLUMN_NAME = 'SYS_SESSION_ID'))
                ORDER BY i.INDEX_NAME
                """;
            List<String> indexNames = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(indexSql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) indexNames.add(rs.getString(1));
                }
            }
            for (String index : indexNames) {
                String indexDdl = null;
                try {
                    indexDdl = queryDbmsMetadataSource(owner, index, "INDEX");
                } catch (RuntimeException | SQLException ignored) {
                    // GET_DDL does not return usable DDL for every index (the
                    // reported case is a function-based index). One unreadable
                    // index must not hide the table DDL, but the script must
                    // not pass as complete either, so it is marked below.
                }
                if (indexDdl != null && !indexDdl.isBlank()) {
                    ddl = DdlBuilder.appendTrailingSql(ddl, indexDdl);
                } else {
                    String indexLabel = (quoteIdentifier(owner) + "." + quoteIdentifier(index)).replace('\r', ' ').replace('\n', ' ');
                    ddl = DdlBuilder.appendTrailingSql(ddl,
                        "-- WARNING: DDL for index " + indexLabel + " could not be retrieved; this script is incomplete.");
                }
            }
            String tableRef = quoteIdentifier(owner) + "." + quoteIdentifier(tableName);
            String comment = getTableComment(owner, tableName);
            if (comment != null && !comment.isBlank()) {
                ddl = DdlBuilder.appendTrailingSql(ddl, "COMMENT ON TABLE " + tableRef + " IS '" + comment.replace("'", "''") + "';");
            }
            String commentSql = "SELECT COLUMN_NAME, COMMENTS FROM ALL_COL_COMMENTS WHERE OWNER = ? AND TABLE_NAME = ? AND COMMENTS IS NOT NULL ORDER BY COLUMN_NAME";
            try (var stmt = requireConnection().prepareStatement(commentSql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String text = rs.getString("COMMENTS");
                        if (text == null || text.isBlank()) continue;
                        ddl = DdlBuilder.appendTrailingSql(ddl, "COMMENT ON COLUMN " + tableRef + "." + quoteIdentifier(rs.getString("COLUMN_NAME")) + " IS '" + text.replace("'", "''") + "';");
                    }
                }
            }
            try {
                ddl = DdlBuilder.appendTrailingSql(ddl, queryObjectGrantSql(owner, tableName));
            } catch (RuntimeException | SQLException ignored) {
                // Privilege metadata remains optional for users without access to grant views.
            }
            return ddl;
        });
    }

    private static String quoteIdentifier(String name) {
        return "\"" + name.replace("\"", "\"\"") + "\"";
    }

    @Override
    public List<PartitionInfo> listPartitions(String schema, String table) {
        return queryPartitions(schema, table, false);
    }

    @Override
    public List<PartitionInfo> listSubpartitions(String schema, String table) {
        return queryPartitions(schema, table, true);
    }

    private List<PartitionInfo> queryPartitions(String schema, String table, boolean subpartition) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String prefix = subpartition ? "SUBPARTITION" : "PARTITION";
            String keysView = subpartition ? "ALL_SUBPART_KEY_COLUMNS" : "ALL_PART_KEY_COLUMNS";
            List<String> keys = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement("SELECT COLUMN_NAME FROM " + keysView
                + " WHERE OWNER = ? AND NAME = ? AND OBJECT_TYPE = 'TABLE' ORDER BY COLUMN_POSITION")) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) keys.add(quoteIdentifier(rs.getString(1)));
                }
            }
            String sql = "SELECT p." + prefix + "_NAME AS NAME, p." + prefix + "_POSITION AS POSITION, p.HIGH_VALUE, t."
                + prefix + "ING_TYPE AS PARTITION_TYPE FROM " + (subpartition ? "ALL_TAB_SUBPARTITIONS" : "ALL_TAB_PARTITIONS")
                + " p JOIN ALL_PART_TABLES t ON t.OWNER = p.TABLE_OWNER AND t.TABLE_NAME = p.TABLE_NAME"
                + " WHERE p.TABLE_OWNER = ? AND p.TABLE_NAME = ? ORDER BY "
                + (subpartition ? "p.PARTITION_NAME, " : "") + "p." + prefix + "_POSITION";
            List<PartitionInfo> result = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String value = rs.getString("HIGH_VALUE");
                        result.add(new PartitionInfo(rs.getString("NAME"), rs.getInt("POSITION"), value == null ? "" : value,
                            rs.getString("PARTITION_TYPE"), String.join(", ", keys)));
                    }
                }
            }
            return result;
        });
    }

    private String queryObjectGrantSql(String owner, String table) throws SQLException {
        List<OracleObjectPrivilege> privileges = new ArrayList<>();
        privileges.addAll(queryTablePrivileges(owner, table));
        try {
            privileges.addAll(queryColumnPrivileges(owner, table));
        } catch (SQLException ignored) {
            // Column privileges are optional when table-level grants are available.
        }
        return DdlBuilder.buildOracleObjectGrantSql(owner, table, privileges);
    }

    private List<OracleObjectPrivilege> queryTablePrivileges(String owner, String table) throws SQLException {
        // DBA_TAB_PRIVS shows every object grant (OWNER column). ALL_TAB_PRIVS is limited to
        // grants where the session user is owner/grantor/grantee (or PUBLIC), so admins
        // browsing another schema often see nothing unless we prefer the DBA view.
        return queryFirstAvailablePrivileges(tablePrivilegeQueries(), owner, table, null);
    }

    private List<OracleObjectPrivilege> queryColumnPrivileges(String owner, String table) throws SQLException {
        return queryFirstAvailablePrivileges(columnPrivilegeQueries(), owner, table, "COLUMN_NAME");
    }

    private List<OracleObjectPrivilege> queryFirstAvailablePrivileges(
        List<String> queries,
        String owner,
        String table,
        String columnNameField
    ) throws SQLException {
        SQLException firstError = null;
        for (String sql : queries) {
            try {
                return queryPrivileges(sql, owner, table, columnNameField);
            } catch (SQLException error) {
                if (firstError == null) {
                    firstError = error;
                } else {
                    firstError.addSuppressed(error);
                }
            }
        }
        throw firstError == null ? new SQLException("No privilege views available") : firstError;
    }

    private static List<String> tablePrivilegeQueries() {
        return List.of(
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE
                FROM DBA_TAB_PRIVS
                WHERE OWNER = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, PRIVILEGE
                """.stripIndent().trim(),
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE
                FROM SYS.DBA_TAB_PRIVS
                WHERE OWNER = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, PRIVILEGE
                """.stripIndent().trim(),
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE
                FROM ALL_TAB_PRIVS
                WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, PRIVILEGE
                """.stripIndent().trim()
        );
    }

    private static List<String> columnPrivilegeQueries() {
        return List.of(
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE, COLUMN_NAME
                FROM DBA_COL_PRIVS
                WHERE OWNER = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, COLUMN_NAME, PRIVILEGE
                """.stripIndent().trim(),
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE, COLUMN_NAME
                FROM SYS.DBA_COL_PRIVS
                WHERE OWNER = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, COLUMN_NAME, PRIVILEGE
                """.stripIndent().trim(),
            """
                SELECT GRANTEE, PRIVILEGE, GRANTABLE, COLUMN_NAME
                FROM ALL_COL_PRIVS
                WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
                ORDER BY GRANTEE, COLUMN_NAME, PRIVILEGE
                """.stripIndent().trim()
        );
    }

    private List<OracleObjectPrivilege> queryPrivileges(
        String sql,
        String owner,
        String table,
        String columnNameField
    ) throws SQLException {
        List<OracleObjectPrivilege> result = new ArrayList<>();
        try (var stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, owner);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(new OracleObjectPrivilege(
                        rs.getString("GRANTEE"),
                        rs.getString("PRIVILEGE"),
                        isYes(rs.getString("GRANTABLE")),
                        columnNameField == null ? null : rs.getString(columnNameField)
                    ));
                }
            }
        }
        return result;
    }

    private static boolean isYes(String value) {
        return value != null && "YES".equalsIgnoreCase(value.trim());
    }

    @Override
    public String getTableComment(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String sql = "SELECT COMMENTS FROM ALL_TAB_COMMENTS WHERE OWNER = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'TABLE'";
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (var rs = stmt.executeQuery()) {
                    if (rs.next()) {
                        String comment = rs.getString("COMMENTS");
                        return (comment != null && !comment.trim().isEmpty()) ? comment : null;
                    }
                }
            }
            return null;
        });
    }

    @Override
    public List<IndexInfo> listIndexes(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String sql = """
                SELECT i.INDEX_NAME, ic.COLUMN_NAME, ic.COLUMN_POSITION, i.UNIQUENESS,
                    c.CONSTRAINT_TYPE, i.INDEX_TYPE, i.PARTITIONED, i.VISIBILITY, ic.DESCEND, ie.COLUMN_EXPRESSION, i.OWNER AS INDEX_OWNER
                FROM ALL_INDEXES i
                JOIN ALL_IND_COLUMNS ic
                    ON i.INDEX_NAME = ic.INDEX_NAME
                    AND i.OWNER = ic.INDEX_OWNER
                    AND i.TABLE_OWNER = ic.TABLE_OWNER
                    AND i.TABLE_NAME = ic.TABLE_NAME
                LEFT JOIN ALL_IND_EXPRESSIONS ie
                    ON ie.INDEX_OWNER = ic.INDEX_OWNER
                    AND ie.INDEX_NAME = ic.INDEX_NAME
                    AND ie.TABLE_OWNER = ic.TABLE_OWNER
                    AND ie.TABLE_NAME = ic.TABLE_NAME
                    AND ie.COLUMN_POSITION = ic.COLUMN_POSITION
                LEFT JOIN ALL_CONSTRAINTS c
                    ON i.INDEX_NAME = c.INDEX_NAME
                    AND i.TABLE_OWNER = c.OWNER
                    AND i.TABLE_NAME = c.TABLE_NAME
                    AND i.OWNER = c.INDEX_OWNER
                    AND c.CONSTRAINT_TYPE = 'P'
                WHERE i.TABLE_OWNER = ? AND i.TABLE_NAME = ?
                ORDER BY i.OWNER, i.INDEX_NAME, ic.COLUMN_POSITION
                """.stripIndent().trim();

            Map<List<String>, IndexInfo> indexesByName = new LinkedHashMap<>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String indexName = rs.getString("INDEX_NAME");
                        String indexOwner = rs.getString("INDEX_OWNER");
                        var identity = java.util.Arrays.asList(indexOwner, indexName);
                        IndexInfo index = indexesByName.get(identity);
                        if (index == null) {
                            IndexInfo item = new IndexInfo(indexName, new ArrayList<>(),
                                "UNIQUE".equalsIgnoreCase(rs.getString("UNIQUENESS")),
                                "P".equalsIgnoreCase(rs.getString("CONSTRAINT_TYPE")),
                                null, rs.getString("INDEX_TYPE"), null, null);
                            item.setKey_is_expression(new ArrayList<>());
                            item.setOwner(indexOwner);
                            item.setKey_directions(new ArrayList<>());
                            item.setKey_metadata_complete(true);
                            item.setVisibility(rs.getString("VISIBILITY"));
                            indexesByName.put(identity, item);
                            index = item;
                        }
                        String column = rs.getString("COLUMN_NAME");
                        String expression = rs.getString("COLUMN_EXPRESSION");
                        String indexType = rs.getString("INDEX_TYPE");
                        String partitioned = rs.getString("PARTITIONED");
                        boolean isExpression = expression != null && !expression.trim().isEmpty();
                        int position = rs.getInt("COLUMN_POSITION");
                        String direction = rs.getString("DESCEND");
                        String visibility = rs.getString("VISIBILITY");
                        if (position != index.getColumns().size() + 1
                            || !("ASC".equals(direction) || "DESC".equals(direction))
                            || !("VISIBLE".equals(visibility) || "INVISIBLE".equals(visibility))
                            || !Objects.equals(index.getVisibility(), visibility)
                            || !"NO".equals(partitioned)
                            || !("NORMAL".equals(indexType) || "FUNCTION-BASED NORMAL".equals(indexType))
                            || (!isExpression && column != null && column.startsWith("SYS_NC") && column.endsWith("$"))) {
                            index.setKey_metadata_complete(false);
                        }
                        index.getColumns().add(isExpression ? expression : Objects.toString(column, ""));
                        index.getKey_is_expression().add(isExpression);
                        index.getKey_directions().add(Objects.toString(direction, ""));
                    }
                }
            }

            return new ArrayList<>(indexesByName.values());
        });
    }

    @Override
    public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            try (var stmt = requireConnection().prepareStatement(
                "SELECT TABLE_NAME FROM SYS.ALL_TABLES WHERE OWNER = ? AND TABLE_NAME = ?")) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    if (!rs.next()) throw new SQLException("Table does not exist or is not accessible", "42000");
                }
            }
            String user;
            try (var stmt = requireConnection().prepareStatement("SELECT USER FROM DUAL");
                 ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) throw new SQLException("Current user is unavailable", "42000");
                user = rs.getString(1);
                if (user == null || user.isEmpty() || rs.next()) throw new SQLException("Invalid current user metadata", "42000");
            }
            // Column-level REFERENCES may hide even the source FK from ALL_CONSTRAINTS.
            boolean ownTable = owner.equals(user);
            String sql = ownTable
                ? "SELECT c.CONSTRAINT_NAME, c.R_OWNER, c.DELETE_RULE FROM SYS.USER_CONSTRAINTS c WHERE c.CONSTRAINT_TYPE = 'R' AND c.TABLE_NAME = ? ORDER BY c.CONSTRAINT_NAME"
                : "SELECT c.CONSTRAINT_NAME, c.R_OWNER, c.DELETE_RULE FROM SYS.ALL_CONSTRAINTS c WHERE c.CONSTRAINT_TYPE = 'R' AND c.OWNER = ? AND c.TABLE_NAME = ? ORDER BY c.CONSTRAINT_NAME";
            record ForeignKeyReference(String name, String owner, String deleteRule) {}
            List<ForeignKeyReference> references = new ArrayList<>();
            var names = new java.util.HashSet<String>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                if (ownTable) {
                    stmt.setString(1, tableName);
                } else {
                    stmt.setString(1, owner);
                    stmt.setString(2, tableName);
                }
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String name = rs.getString(1);
                        if (name == null || !names.add(name)) throw new SQLException("Invalid foreign key metadata", "42000");
                        references.add(new ForeignKeyReference(name, rs.getString(2), rs.getString(3)));
                    }
                }
            }
            List<ForeignKeyInfo> result = new ArrayList<>();
            // ALL_CONS_COLUMNS positions do not retain reordered referenced columns on OceanBase.
            // Read the actual constraint definition rather than guessing pairs from the parent key.
            for (var reference : references) {
                try (var stmt = requireConnection().prepareStatement(
                    "SELECT DBMS_METADATA.GET_DDL('REF_CONSTRAINT', ?, ?) FROM DUAL")) {
                    stmt.setString(1, reference.name());
                    stmt.setString(2, owner);
                    try (ResultSet rs = stmt.executeQuery()) {
                        if (!rs.next()) throw new SQLException("Foreign key definition is unavailable", "42000");
                        result.addAll(OracleForeignKeyDefinition.read(rs.getString(1), owner, tableName,
                            reference.name(), reference.owner(), reference.deleteRule()));
                        if (rs.next()) throw new SQLException("Foreign key definition is ambiguous", "42000");
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<ConstraintInfo> listConstraints(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String sql = """
                SELECT c.CONSTRAINT_NAME, c.CONSTRAINT_TYPE, c.SEARCH_CONDITION,
                       c.STATUS, c.VALIDATED, c.DEFERRABLE, c.DEFERRED, c.GENERATED,
                       c.RELY, c.INDEX_OWNER, c.INDEX_NAME,
                       cc.COLUMN_NAME, tc.NULLABLE
                FROM ALL_TABLES t
                LEFT JOIN ALL_CONSTRAINTS c ON c.OWNER = t.OWNER AND c.TABLE_NAME = t.TABLE_NAME
                    AND c.CONSTRAINT_TYPE IN ('P', 'U', 'C')
                LEFT JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER
                    AND cc.TABLE_NAME = c.TABLE_NAME AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
                LEFT JOIN ALL_TAB_COLUMNS tc ON tc.OWNER = t.OWNER
                    AND tc.TABLE_NAME = t.TABLE_NAME AND tc.COLUMN_NAME = cc.COLUMN_NAME
                WHERE t.OWNER = ? AND t.TABLE_NAME = ?
                ORDER BY c.CONSTRAINT_NAME, cc.POSITION
                """.stripIndent().trim();
            Map<String, ConstraintInfo> result = new LinkedHashMap<>();
            Map<String, ConstraintInfo.OracleConstraintMetadata> oracleMetadata = new LinkedHashMap<>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    boolean visible = false;
                    while (rs.next()) {
                        visible = true;
                        String name = rs.getString("CONSTRAINT_NAME");
                        if (name == null) continue;
                        String column = rs.getString("COLUMN_NAME");
                        String condition = rs.getString("SEARCH_CONDITION");
                        // Oracle represents every NOT NULL column as a system-generated
                        // CHECK; report those as NOT NULL so the constraints tab can show
                        // them beside user-defined CHECK constraints, as for native Oracle.
                        boolean systemNotNull = "C".equals(rs.getString("CONSTRAINT_TYPE"))
                            && "GENERATED NAME".equals(rs.getString("GENERATED"))
                            && "N".equals(rs.getString("NULLABLE"))
                            && column != null && condition != null
                            && condition.matches("\\s*" + Pattern.quote(quoteIdentifier(column))
                                + "\\s+(?i:IS\\s+NOT\\s+NULL)\\s*");
                        ConstraintInfo constraint = result.get(name);
                        if (constraint == null) {
                            String constraintType = rs.getString("CONSTRAINT_TYPE");
                            String type = systemNotNull ? "NOT NULL" : switch (rs.getString("CONSTRAINT_TYPE")) {
                                case "P" -> "PRIMARY KEY";
                                case "U" -> "UNIQUE";
                                default -> "CHECK";
                            };
                            constraint = new ConstraintInfo(name, type, condition,
                                new ArrayList<>(),
                                constraintState(rs.getString("DEFERRABLE"), "DEFERRABLE", "NOT DEFERRABLE"),
                                constraintState(rs.getString("DEFERRED"), "DEFERRED", "IMMEDIATE"),
                                constraintState(rs.getString("STATUS"), "ENABLED", "DISABLED"),
                                constraintState(rs.getString("VALIDATED"), "VALIDATED", "NOT VALIDATED"));
                            result.put(name, constraint);
                            String status = rs.getString("STATUS");
                            String validated = rs.getString("VALIDATED");
                            String deferrable = rs.getString("DEFERRABLE");
                            String deferred = rs.getString("DEFERRED");
                            oracleMetadata.put(name, new ConstraintInfo.OracleConstraintMetadata(
                                status != null && validated != null && deferrable != null && deferred != null
                                    && constraintType != null && ("C".equals(constraintType) ? condition != null : true),
                                owner, constraintType, status, validated, deferrable, deferred,
                                rs.getString("RELY"), rs.getString("INDEX_OWNER"), rs.getString("INDEX_NAME"),
                                null, null));
                        }
                        if (column != null) constraint.columns().add(column);
                    }
                    if (!visible) throw new SQLException("Table does not exist or is not accessible", "42000");
                }
            }
            return result.values().stream().map(constraint -> {
                String definition = constraint.definition();
                if (definition == null) definition = "";
                if (!constraint.constraint_type().equals("CHECK") && !constraint.constraint_type().equals("NOT NULL")) {
                    definition = constraint.constraint_type() + " (" + String.join(", ",
                        constraint.columns().stream().map(OceanBaseOracleAgent::quoteIdentifier).toList()) + ")";
                }
                ConstraintInfo.OracleConstraintMetadata metadata = oracleMetadata.get(constraint.name());
                if ("UNIQUE".equals(constraint.constraint_type()) && metadata != null) {
                    ConstraintInfo.OracleConstraintIndexMetadata index = readOracleUniqueIndexMetadata(
                        owner, tableName, metadata.indexOwner(), metadata.indexName());
                    String sharing = index == null || !index.metadataComplete() ? null
                        : readOracleIndexSharing(owner, tableName, metadata.indexOwner(), metadata.indexName());
                    metadata = new ConstraintInfo.OracleConstraintMetadata(
                        metadata.metadataComplete() && index != null && index.metadataComplete() && sharing != null,
                        metadata.owner(), metadata.constraintType(), metadata.status(), metadata.validated(),
                        metadata.deferrable(), metadata.deferred(), metadata.rely(), metadata.indexOwner(),
                        metadata.indexName(), sharing, index);
                }
                return new ConstraintInfo(constraint.name(), constraint.constraint_type(), definition,
                    constraint.columns(), constraint.deferrable(), constraint.initially_deferred(),
                    constraint.enabled(), constraint.valid(), metadata);
            }).toList();
        });
    }

    private ConstraintInfo.OracleConstraintIndexMetadata readOracleUniqueIndexMetadata(
        String tableOwner, String tableName, String indexOwner, String indexName
    ) {
        var columns = new ArrayList<String>();
        var directions = new ArrayList<String>();
        var expressions = new ArrayList<Boolean>();
        String actualOwner = null, actualTableOwner = null, actualTable = null;
        String indexType = null, uniqueness = null, status = null, partitioned = null, visibility = null, secondary = null;
        try (var statement = requireConnection().prepareStatement("""
                 SELECT i.OWNER, i.TABLE_OWNER, i.TABLE_NAME, i.INDEX_TYPE, i.UNIQUENESS, i.STATUS,
                        i.PARTITIONED, i.VISIBILITY, i.SECONDARY, ic.COLUMN_NAME, ic.DESCEND,
                        ie.COLUMN_EXPRESSION, ic.COLUMN_POSITION
                 FROM ALL_INDEXES i
                 JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME
                 LEFT JOIN ALL_IND_EXPRESSIONS ie ON ie.INDEX_OWNER = ic.INDEX_OWNER
                     AND ie.INDEX_NAME = ic.INDEX_NAME AND ie.TABLE_OWNER = ic.TABLE_OWNER
                     AND ie.TABLE_NAME = ic.TABLE_NAME AND ie.COLUMN_POSITION = ic.COLUMN_POSITION
                 WHERE i.OWNER = ? AND i.INDEX_NAME = ? AND i.TABLE_OWNER = ? AND i.TABLE_NAME = ?
                 ORDER BY ic.COLUMN_POSITION
                 """)) {
            statement.setString(1, indexOwner);
            statement.setString(2, indexName);
            statement.setString(3, tableOwner);
            statement.setString(4, tableName);
            try (var rs = statement.executeQuery()) {
                int expectedPosition = 1;
                while (rs.next()) {
                    actualOwner = rs.getString("OWNER");
                    actualTableOwner = rs.getString("TABLE_OWNER");
                    actualTable = rs.getString("TABLE_NAME");
                    indexType = rs.getString("INDEX_TYPE");
                    uniqueness = rs.getString("UNIQUENESS");
                    status = rs.getString("STATUS");
                    partitioned = rs.getString("PARTITIONED");
                    visibility = rs.getString("VISIBILITY");
                    secondary = rs.getString("SECONDARY");
                    String column = rs.getString("COLUMN_NAME");
                    String direction = rs.getString("DESCEND");
                    String expression = rs.getString("COLUMN_EXPRESSION");
                    int position = rs.getInt("COLUMN_POSITION");
                    if (rs.wasNull() || position != expectedPosition++ || column == null || direction == null) return null;
                    columns.add(column);
                    directions.add(direction);
                    expressions.add(expression != null && !expression.isBlank());
                }
            }
        } catch (SQLException failure) {
            return null;
        }
        boolean complete = actualOwner != null && actualTableOwner != null && actualTable != null
            && indexType != null && uniqueness != null && status != null
            && ("YES".equals(partitioned) || "NO".equals(partitioned)) && visibility != null
            && !columns.isEmpty() && columns.size() == directions.size()
            && columns.size() == expressions.size();
        return new ConstraintInfo.OracleConstraintIndexMetadata(complete,
            actualOwner == null ? indexOwner : actualOwner,
            actualTableOwner == null ? tableOwner : actualTableOwner,
            actualTable == null ? tableName : actualTable,
            indexType == null ? "" : indexType, uniqueness == null ? "" : uniqueness,
            status == null ? "" : status, "YES".equals(partitioned),
            visibility == null ? "" : visibility, secondary,
            List.copyOf(columns), List.copyOf(directions), List.copyOf(expressions), List.of());
    }

    private String readOracleIndexSharing(String tableOwner, String tableName, String indexOwner, String indexName) {
        try (var statement = requireConnection().prepareStatement("""
            SELECT COUNT(*) FROM ALL_CONSTRAINTS
            WHERE OWNER = ? AND TABLE_NAME = ? AND INDEX_OWNER = ? AND INDEX_NAME = ?
                AND CONSTRAINT_TYPE IN ('P', 'U')
            """)) {
            statement.setString(1, tableOwner);
            statement.setString(2, tableName);
            statement.setString(3, indexOwner);
            statement.setString(4, indexName);
            try (var rs = statement.executeQuery()) {
                if (!rs.next()) return null;
                int count = rs.getInt(1);
                if (rs.wasNull() || rs.next() || count < 1) return null;
                return count == 1 ? "exclusive" : "shared";
            }
        } catch (SQLException failure) {
            return null;
        }
    }

    private static Boolean constraintState(String value, String yes, String no) {
        if (yes.equals(value)) return true;
        if (no.equals(value)) return false;
        return null;
    }

    @Override
    public List<TriggerInfo> listTriggers(String schema, String table) {
        return unchecked(() -> {
            String owner = normalizeSchema(schema);
            String tableName = normalizeObjectName(table);
            String sql = """
                SELECT TRIGGER_NAME, TRIGGERING_EVENT, TRIGGER_TYPE
                FROM ALL_TRIGGERS
                WHERE OWNER = ? AND TABLE_NAME = ?
                ORDER BY TRIGGER_NAME
                """.stripIndent().trim();

            List<TriggerInfo> result = new ArrayList<>();
            try (var stmt = requireConnection().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, tableName);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TriggerInfo(rs.getString(1), rs.getString(2), rs.getString(3)));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<TriggerInfo> listTriggers(String schema, String table, MetadataReadOptions options) {
        if (options == null || !options.exact()) return listTriggers(schema, table);
        return unchecked(() -> new OracleTriggerReader(requireConnection(), "oceanbase-oracle").listTriggers(schema, table));
    }

    @Override
    public String setSchemaSQL(String schema) {
        if (schema == null || schema.isBlank()) {
            return "";
        }
        return "ALTER SESSION SET CURRENT_SCHEMA = " + JdbcIdentifiers.INSTANCE.doubleQuote(schema);
    }

    @Override
    public Map<String, Object> plDebugProbe() {
        return PlDebugCapabilities.probe(requireConnected());
    }

    @Override
    public Map<String, Object> plDebugInspect(PlDebugStartRequest target) {
        return plDebugInspect(target, 0);
    }

    @Override
    public Map<String, Object> plDebugInspect(PlDebugStartRequest target, long parameterDefaultsDeadlineUnixMs) {
        if (target != null && "debug_compile".equals(target.getMetadataPreparation())) {
            if (target.getObjectName() == null || target.getObjectName().isEmpty()
                || !("PROCEDURE".equals(target.getObjectType()) || "FUNCTION".equals(target.getObjectType()))) {
                throw new IllegalArgumentException("Debug compilation preview requires an exact named routine");
            }
            return unchecked(() -> PlDebugMetadataInspection.run(this::registerDedicatedConnections, (connection, deadline) -> {
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("capabilities", PlDebugCapabilities.probe(connection));
                result.putAll(PlDebugCompile.inspect(connection, target, deadline));
                return result;
            }));
        }
        if (typePreparationRequested(target)) {
            return unchecked(() -> PlDebugMetadataInspection.run(this::registerDedicatedConnections, (connection, deadline) -> {
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("capabilities", PlDebugCapabilities.probe(connection));
                result.put("targetPreview", PlDebugTarget.previewTypes(connection, target, deadline));
                return result;
            }));
        }
        Connection connection = requireConnected();
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("capabilities", PlDebugCapabilities.probe(connection));
        if (target != null) result.put("targetPreview", unchecked(() -> PlDebugTarget.preview(connection, target, parameterDefaultsDeadlineUnixMs)));
        return result;
    }

    @Override
    public Map<String, Object> plDebugResolveTarget(PlDebugStartRequest request) {
        if (typePreparationRequested(request)) {
            return unchecked(() -> PlDebugMetadataInspection.run(this::registerDedicatedConnections,
                (connection, deadline) -> PlDebugTarget.previewTypes(connection, request, deadline)));
        }
        return unchecked(() -> PlDebugTarget.preview(requireConnected(), request));
    }

    private static boolean typePreparationRequested(PlDebugStartRequest request) {
        if (request == null || request.getMetadataPreparation() == null) return false;
        if (!"type_only".equals(request.getMetadataPreparation())) throw new IllegalArgumentException("Unsupported type metadata preparation policy");
        if (!"PROCEDURE".equals(request.getObjectType()) && !"FUNCTION".equals(request.getObjectType())) {
            throw new IllegalArgumentException("Type metadata preparation requires a named routine");
        }
        return true;
    }

    @Override
    public Map<String, Object> plDebugStart(PlDebugStartRequest request) {
        if (request != null && "debug_compile".equals(request.getMetadataPreparation())) {
            throw new IllegalArgumentException("Debug compilation preparation is only available through inspection");
        }
        return unchecked(() -> plDebug.start(request));
    }

    @Override
    public Map<String, Object> plDebugCompile(String operationId, PlDebugStartRequest target, Map<String, Object> preview) {
        return plDebugCompile.execute(operationId, target, preview, this::registerDedicatedConnections);
    }

    @Override
    public Map<String, Object> plDebugCompileStatus(String operationId) {
        return plDebugCompile.status(operationId);
    }

    @Override
    public Map<String, Object> plDebugSetBreakpoints(String debugId, List<PlDebugBreakpoint> breakpoints) {
        return unchecked(() -> plDebug.map(debugId, session -> session.setBreakpoints(breakpoints)));
    }

    @Override
    public Map<String, Object> plDebugMutateBreakpoint(String debugId, String action, com.dbx.agent.PlDebugBreakpointMutation request) {
        return unchecked(() -> plDebug.mutateBreakpoint(debugId, action, request));
    }

    @Override
    public Map<String, Object> plDebugSetBreakpoints(String debugId, String operationId, Long stopRevision,
                                                    List<PlDebugBreakpoint> breakpoints) {
        if (operationId == null) return plDebugSetBreakpoints(debugId, breakpoints);
        return unchecked(() -> plDebug.changeBreakpoints(debugId, operationId, stopRevision, breakpoints, false));
    }

    @Override
    public Map<String, Object> plDebugDeleteBreakpoints(String debugId, String operationId, Long stopRevision,
                                                       List<PlDebugBreakpoint> breakpoints) {
        if (operationId == null) return plDebugDeleteBreakpoints(debugId, breakpoints);
        return unchecked(() -> plDebug.changeBreakpoints(debugId, operationId, stopRevision, breakpoints, true));
    }

    @Override
    public Map<String, Object> plDebugDeleteBreakpoints(String debugId, List<PlDebugBreakpoint> breakpoints) {
        return unchecked(() -> plDebug.map(debugId, session -> session.deleteBreakpoints(breakpoints)));
    }

    @Override
    public List<PlDebugBreakpoint> plDebugListBreakpoints(String debugId) {
        return unchecked(() -> plDebug.breakpoints(debugId));
    }

    @Override
    public Map<String, Object> plDebugResume(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::resume));
    }

    @Override
    public Map<String, Object> plDebugStepOver(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::stepOver));
    }

    @Override
    public Map<String, Object> plDebugStepIn(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::stepIn));
    }

    @Override
    public Map<String, Object> plDebugStepOut(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::stepOut));
    }

    @Override
    public Map<String, Object> plDebugResumeIgnoreBreakpoints(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::resumeIgnoreBreakpoints));
    }

    @Override
    public Map<String, Object> plDebugAbort(String debugId) {
        return unchecked(() -> plDebug.abort(debugId));
    }

    @Override
    public Map<String, Object> plDebugGetVariables(String debugId, int frame) {
        return unchecked(() -> plDebug.map(debugId, session -> session.variables(frame)));
    }

    @Override
    public Map<String, Object> plDebugGetValue(String debugId, String name, int frame) {
        return unchecked(() -> plDebug.map(debugId, session -> session.variable(name, frame)));
    }

    @Override
    public Map<String, Object> plDebugGetResults(String debugId) {
        return plDebug.results(debugId);
    }

    @Override
    public Map<String, Object> plDebugGetResultPage(String debugId, String generation, String resultId, int offset, int limit) {
        return plDebug.resultPage(debugId, generation, resultId, offset, limit);
    }

    @Override
    public Map<String, Object> plDebugSetValue(String debugId, String name, int frame, int index, String value) {
        return plDebugSetValue(debugId, null, null, name, frame, index, value);
    }

    @Override
    public Map<String, Object> plDebugSetValue(String debugId, String operationId, Long stopRevision,
                                              String name, int frame, int index, String value) {
        return unchecked(() -> plDebug.setValue(debugId, operationId, stopRevision, name, frame, index, value));
    }

    @Override
    public Map<String, Object> plDebugOperationStatus(String debugId, String operationId) {
        return plDebug.operationStatus(debugId, operationId);
    }

    @Override
    public Map<String, Object> plDebugSetBreakpointEnabled(String debugId, int breakpointNumber, boolean enabled) {
        return unchecked(() -> plDebug.map(debugId, session -> session.setBreakpointEnabled(breakpointNumber, enabled)));
    }

    @Override
    public Map<String, Object> plDebugSetBreakpointEnabled(String debugId, String operationId, Long stopRevision,
                                                          int breakpointNumber, boolean enabled) {
        if (operationId == null) return plDebugSetBreakpointEnabled(debugId, breakpointNumber, enabled);
        return unchecked(() -> plDebug.setBreakpointEnabled(debugId, operationId, stopRevision, breakpointNumber, enabled));
    }

    @Override
    public Map<String, Object> plDebugSetExceptionBreakpoint(String debugId, boolean enabled) {
        return unchecked(() -> plDebug.map(debugId, session -> session.setExceptionBreakpoint(enabled)));
    }

    @Override
    public Map<String, Object> plDebugGetStack(String debugId) {
        return unchecked(() -> plDebug.map(debugId, PlDebugSession::stack));
    }

    @Override
    public Map<String, Object> plDebugStatus(String debugId) {
        return plDebug.status(debugId);
    }

    @Override
    public Map<String, Object> plDebugHeartbeat(String debugId) {
        return plDebug.heartbeat(debugId);
    }

    @Override
    public Map<String, Object> plDebugGetLog(String debugId) {
        return plDebug.log(debugId);
    }

    @Override
    public Map<String, Object> plDebugGetLogPage(String debugId, int offset, int limit) {
        return plDebug.log(debugId, offset, limit);
    }

    @Override
    public boolean plDebugClose(String debugId) {
        return unchecked(() -> plDebug.close(debugId));
    }

    @Override
    public Map<String, Object> plDebugExecute(String debugId, String sql, int maxRows) {
        return unchecked(() -> plDebug.map(debugId, session -> {
            throw new UnsupportedOperationException("No verified DBMS_DEBUG.EXECUTE binding is available in this OceanBase adapter; no SQL was dispatched");
        }));
    }

    @Override
    protected void afterDisconnect() throws Exception {
        plDebug.closeAll();
    }

    private List<String> querySchemas() throws SQLException {
        try {
            return querySchemaNames();
        } catch (SQLException primaryError) {
            String current;
            try {
                current = currentSchema();
            } catch (SQLException ignored) {
                throw primaryError;
            }
            if (current == null || current.isBlank()) {
                throw primaryError;
            }
            return List.of(current);
        }
    }

    private List<String> querySchemaNames() throws SQLException {
        String sql = """
            SELECT username
            FROM ALL_USERS
            WHERE username IS NOT NULL
            ORDER BY CASE
                WHEN username = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') THEN 0
                WHEN username = SYS_CONTEXT('USERENV', 'SESSION_USER') THEN 1
                ELSE 2
            END, username
            """.stripIndent().trim();

        List<String> result = new ArrayList<>();
        try (var stmt = requireConnection().createStatement();
             ResultSet rs = stmt.executeQuery(sql)) {
            while (rs.next()) {
                String schema = rs.getString(1);
                if (schema != null && !schema.isBlank()) {
                    result.add(schema);
                }
            }
        }
        return result;
    }

    private static String normalizeObjectName(String name) {
        if (name == null || name.isBlank()) {
            throw new IllegalArgumentException("Object name must not be blank");
        }
        return name;
    }

    private String normalizeSchema(String schema) throws SQLException {
        return schema == null || schema.isBlank() ? currentSchema() : schema;
    }

    private String currentSchema() throws SQLException {
        try (var stmt = requireConnection().createStatement();
             ResultSet rs = stmt.executeQuery("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL")) {
            if (rs.next()) {
                String schema = rs.getString(1);
                if (schema != null && !schema.isBlank()) {
                    return schema;
                }
            }
        }
        return "";
    }

    private static String appendDefaultCompatibilityOption(String url) {
        if (hasQueryKey(url, COMPATIBLE_OJDBC_VERSION)) {
            return url;
        }
        return url + (url.contains("?") ? "&" : "?") + DEFAULT_COMPATIBLE_OJDBC_VERSION;
    }

    private static boolean hasQueryKey(String url, String key) {
        int queryStart = url.indexOf('?');
        if (queryStart < 0) {
            return false;
        }
        String query = url.substring(queryStart + 1);
        int fragmentStart = query.indexOf('#');
        if (fragmentStart >= 0) {
            query = query.substring(0, fragmentStart);
        }
        for (String part : query.split("[&;]")) {
            String normalized = part.trim();
            if (normalized.isEmpty()) {
                continue;
            }
            int equals = normalized.indexOf('=');
            String paramKey = equals >= 0 ? normalized.substring(0, equals) : normalized;
            if (paramKey.trim().equalsIgnoreCase(key)) {
                return true;
            }
        }
        return false;
    }

    private static String formatDataType(String base, Integer numPrec, Integer numScale, Integer dataLen, Integer charLen, String charUsed) {
        if (base == null || base.isBlank()) {
            return "";
        }
        return switch (base.toUpperCase(Locale.ROOT)) {
            case "VARCHAR2", "CHAR" -> {
                if ("B".equalsIgnoreCase(charUsed) && dataLen != null) yield base + "(" + dataLen + " BYTE)";
                if ("C".equalsIgnoreCase(charUsed) && charLen != null) yield base + "(" + charLen + " CHAR)";
                Integer len = charLen == null ? dataLen : charLen;
                yield len == null ? base : base + "(" + len + ")";
            }
            case "NVARCHAR2", "NCHAR" -> {
                Integer len = charLen == null ? dataLen : charLen;
                yield len == null ? base : base + "(" + len + ")";
            }
            case "NUMBER" -> {
                if (numPrec == null && numScale != null) {
                    yield base + "(*," + numScale + ")";
                }
                if (numPrec != null && numScale != null && numScale != 0) {
                    yield base + "(" + numPrec + "," + numScale + ")";
                }
                if (numPrec != null && numPrec > 0) {
                    yield base + "(" + numPrec + ")";
                }
                yield base;
            }
            case "FLOAT" -> numPrec != null && numPrec > 0 ? base + "(" + numPrec + ")" : base;
            case "RAW" -> dataLen == null ? "RAW" : "RAW(" + dataLen + ")";
            default -> base;
        };
    }

    private static Integer intOrNull(ResultSet rs, String column) throws SQLException {
        Object value = rs.getObject(column);
        return value instanceof Number ? ((Number) value).intValue() : null;
    }

    public static void main(String[] args) {
        MultiSessionJsonRpcServer.withNativeLegacyJobs(OceanBaseOracleAgent::new, true)
            .withExactMetadataIdentity().withRoutineInspection().withNativePlDebug(true)
            .withBreakpointOperationStatus().withRetainedPlDebugResults().run();
    }
}

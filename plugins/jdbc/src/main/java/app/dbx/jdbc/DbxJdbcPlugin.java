package app.dbx.jdbc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Reader;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.math.BigDecimal;
import java.net.URL;
import java.net.URLClassLoader;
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
import java.sql.Savepoint;
import java.sql.SQLException;
import java.sql.SQLClientInfoException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLNonTransientConnectionException;
import java.sql.SQLRecoverableException;
import java.sql.SQLTimeoutException;
import java.sql.SQLTransientConnectionException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.sql.Statement;
import java.sql.Time;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.temporal.TemporalAccessor;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.ServiceLoader;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.function.Predicate;
import java.util.logging.Logger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

public final class DbxJdbcPlugin {
    private static final ObjectMapper MAPPER =
        new ObjectMapper().configure(SerializationFeature.WRITE_BIGDECIMAL_AS_PLAIN, true);
    private static final int MAX_ROWS = 10_000;
    static final String CANCEL_STATEMENT_METHOD = "cancelStatement";
    static final String CANCEL_TOKEN_PARAM = "cancelToken";
    private static final String JDBCX_URL_PREFIX = "jdbcx:";
    private static final String JDBCX_EXTENSION_WHITELIST_PROPERTY = "jdbcx.extension.whitelist";
    private static final String JDBCX_HIGH_PRIVILEGE_EXTENSIONS_OPT_IN = "-Ddbx.jdbcx.allowHighPrivilegeExtensions=";
    private static final String JDBCX_SAFE_EXTENSION_WHITELIST = "help,var,version";
    private static final int PHOENIX_VARBINARY_ENCODED_TYPE = 9000;
    private static final String PHOENIX_VARBINARY_ENCODED_TYPE_NAME = "VARBINARY_ENCODED";
    private static final Pattern PHOENIX_SYSTEM_CATALOG_WILDCARD = Pattern.compile(
        "^SELECT\\s+\\*\\s+FROM\\s+(?:SYSTEM|\\\"SYSTEM\\\")\\s*\\.\\s*(?:CATALOG|\\\"CATALOG\\\")$",
        Pattern.CASE_INSENSITIVE
    );
    // Mirrors `trimStatementSQL` in the native oracle-go agent: a PL/SQL unit must keep the
    // `;` after its final END, while a plain Oracle SQL statement must not end with one.
    private static final Pattern ORACLE_PLSQL_BLOCK_START = Pattern.compile(
        "^\\s*(?:DECLARE|BEGIN|CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:EDITIONABLE|NONEDITIONABLE)\\s+)?"
            + "(?:FUNCTION|PROCEDURE|TRIGGER|PACKAGE(?:\\s+BODY)?|TYPE(?:\\s+BODY)?))\\b",
        Pattern.CASE_INSENSITIVE | Pattern.DOTALL
    );
    private static final Pattern ORACLE_RETURN_RESULT = Pattern.compile(
        "(?<![\\w$#])DBMS_SQL\\s*\\.\\s*RETURN_RESULT\\s*\\(", Pattern.CASE_INSENSITIVE
    );
    private static final Pattern ORACLE_PLSQL_BLOCK_END = Pattern.compile("\\bEND\\s*;\\s*$", Pattern.CASE_INSENSITIVE);
    private static final Pattern ORACLE_NAMED_PLSQL_BLOCK_END = Pattern.compile(
        "\\bEND\\s+([A-Z0-9_$#]+)\\s*;\\s*$",
        Pattern.CASE_INSENSITIVE
    );
    private static final String[] DEFAULT_TABLE_TYPES = new String[] {
        "TABLE",
        "VIEW",
        "BASE TABLE",
        "MATERIALIZED VIEW",
        "SYSTEM TABLE",
        "SYSTEM VIEW"
    };
    /**
     * MySQL/PostgreSQL 家族（含金仓、瀚高、优炫、海量这类 PG 衍生库）里 BIT 是位字段/位串：数据库自带
     * 工具和 DBX 的内置驱动都按 `0`/`1`/`10101010` 展示。JDBC 驱动把这些列暴露成裸字节或强制转布尔，
     * 走通用分支就成了 `0x00`/`true`。这类连接由 readBitStringColumnValue 按位串读取。
     * SQL Server 这类把 BIT 当布尔类型的库不在名单内，保持驱动返回的布尔值。
     */
    private static final String[] BIT_STRING_JDBC_URL_PREFIXES = new String[] {
        "jdbc:mysql:",
        "jdbc:mariadb:",
        "jdbc:starrocks:",
        "jdbc:doris:",
        "jdbc:postgresql:",
        "jdbc:kingbase:",
        "jdbc:kingbase8:",
        "jdbc:highgo:",
        "jdbc:uxdb:",
        "jdbc:vastbase:"
    };

    private static final JdbcDriverQuirks DEFAULT_QUIRKS = new JdbcDriverQuirks(
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        false,
        null,
        StatementMaxRowsMode.READ_LOOP_ONLY
    );
    private static final JdbcDriverQuirks USE_CATALOG_QUIRKS = DEFAULT_QUIRKS.withUseCatalogFallbackSql(true);
    private static final String WRAPPED_HIVE2_PREFIX = "jdbc:dualsecurity:hive2:";
    private static final JdbcDriverQuirks HIVE_QUIRKS = USE_CATALOG_QUIRKS.withSchemasAsDatabasesFallback(true);
    private static final JdbcDriverQuirks PHOENIX_THIN_QUIRKS = DEFAULT_QUIRKS.withIgnoreCatalogForSchemaMetadata(true);
    private static final JdbcDriverQuirks KINGBASE_QUIRKS = DEFAULT_QUIRKS.withIgnoreCatalogForSchemaMetadata(true);
    private static final JdbcDriverQuirks SQLSERVER_QUIRKS = DEFAULT_QUIRKS.withMergeEmptyCatalogSchemas(true);
    private static final JdbcDriverQuirks TAOS_QUIRKS = DEFAULT_QUIRKS
        .withPreferExecuteQueryForResultSetSql(true)
        .withDatabaseClientInfoProperty("dbname");
    private static final JdbcDriverQuirks YASHAN_QUIRKS = new JdbcDriverQuirks(
        true,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        null,
        StatementMaxRowsMode.APPLY_STATEMENT_MAX_ROWS
    );
    private static final JdbcDriverQuirks IRIS_QUIRKS = new JdbcDriverQuirks(
        true,
        false,
        true,
        false,
        false,
        false,
        false,
        false,
        null,
        StatementMaxRowsMode.READ_LOOP_ONLY
    );
    private static final JdbcDriverQuirks ORACLE_QUIRKS = new JdbcDriverQuirks(
        false,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
        null,
        StatementMaxRowsMode.APPLY_STATEMENT_MAX_ROWS
    );
    private static final List<JdbcDriverQuirkRule> DRIVER_QUIRK_RULES = List.of(
        new JdbcDriverQuirkRule("jdbc:mysql:", USE_CATALOG_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:mariadb:", USE_CATALOG_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:starrocks:", USE_CATALOG_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:doris:", USE_CATALOG_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:hive2:", HIVE_QUIRKS),
        new JdbcDriverQuirkRule(WRAPPED_HIVE2_PREFIX, HIVE_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:phoenix:thin:", PHOENIX_THIN_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:kingbase", KINGBASE_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:sqlserver:", SQLSERVER_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:jtds:sqlserver:", SQLSERVER_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:yasdb:", YASHAN_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:iris:", IRIS_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:oracle:", ORACLE_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:oceanbase:oracle://", ORACLE_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:dm:", ORACLE_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:taos:", TAOS_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:taos-ws:", TAOS_QUIRKS),
        new JdbcDriverQuirkRule("jdbc:taos-rs:", TAOS_QUIRKS)
    );
    private static String registeredDriverKey = "";
    private static String logicalDriverKey;
    private static Driver registeredDriver;
    private static ClassLoader registeredDriverClassLoader;
    private static final JdbcConnectionState DEFAULT_CONNECTION_STATE = new JdbcConnectionState();
    private static final ThreadLocal<JdbcConnectionState> CONNECTION_STATE =
        ThreadLocal.withInitial(() -> DEFAULT_CONNECTION_STATE);
    private static final Map<String, JdbcConnectionState> LOGICAL_SESSIONS = new java.util.concurrent.ConcurrentHashMap<>();
    private static final ThreadLocal<CancellationRequest> CANCELLATION_REQUEST = new ThreadLocal<>();
    private static volatile boolean shuttingDown;

    private static final class JdbcConnectionState {
        String sharedConnectionKey = "";
        Connection sharedConnection;
        boolean manualTransactionActive;
        boolean phoenixSchemaSelected;
        NativeLegacyJobSession nativeLegacyJob;
        String nativeLegacyJobConnectionKey = "";
        NativeJobSession nativeJobSession;
        boolean deferLobs;
        final Map<String, QuerySession> querySessions = new HashMap<>();
        final Map<String, CancellationRequest> cancellationRequests = new HashMap<>();
        volatile Statement activeStatement;
        volatile boolean closing;
        final java.util.concurrent.locks.ReentrantLock operation = new java.util.concurrent.locks.ReentrantLock();
        final DeferredLobValues largeValues = new DeferredLobValues(call -> {
            Statement previous = activeStatement;
            trackActiveStatement(call);
            try { call.execute(); }
            finally { trackActiveStatement(previous); }
        }, () -> closing || isCancellationRequested(CANCELLATION_REQUEST.get()));
    }

    static final class CancellationRequest {
        final String token;
        boolean cancelled;
        Statement statement;

        CancellationRequest(String token) {
            this.token = token;
        }
    }

    record StatementCancellation(boolean matched, Statement statement) {}

    private static JdbcConnectionState connectionState() {
        return CONNECTION_STATE.get();
    }

    record JdbcDriverQuirks(
        boolean skipExecutionContext,
        boolean useOracleMetadata,
        boolean caseInsensitiveSchemaMetadata,
        boolean useCatalogFallbackSql,
        boolean ignoreCatalogForSchemaMetadata,
        boolean preferExecuteQueryForResultSetSql,
        boolean schemasAsDatabasesFallback,
        boolean mergeEmptyCatalogSchemas,
        String databaseClientInfoProperty,
        StatementMaxRowsMode statementMaxRowsMode
    ) {
        JdbcDriverQuirks withUseCatalogFallbackSql(boolean value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                value,
                ignoreCatalogForSchemaMetadata,
                preferExecuteQueryForResultSetSql,
                schemasAsDatabasesFallback,
                mergeEmptyCatalogSchemas,
                databaseClientInfoProperty,
                statementMaxRowsMode
            );
        }

        JdbcDriverQuirks withIgnoreCatalogForSchemaMetadata(boolean value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                useCatalogFallbackSql,
                value,
                preferExecuteQueryForResultSetSql,
                schemasAsDatabasesFallback,
                mergeEmptyCatalogSchemas,
                databaseClientInfoProperty,
                statementMaxRowsMode
            );
        }

        JdbcDriverQuirks withPreferExecuteQueryForResultSetSql(boolean value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                useCatalogFallbackSql,
                ignoreCatalogForSchemaMetadata,
                value,
                schemasAsDatabasesFallback,
                mergeEmptyCatalogSchemas,
                databaseClientInfoProperty,
                statementMaxRowsMode
            );
        }

        JdbcDriverQuirks withSchemasAsDatabasesFallback(boolean value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                useCatalogFallbackSql,
                ignoreCatalogForSchemaMetadata,
                preferExecuteQueryForResultSetSql,
                value,
                mergeEmptyCatalogSchemas,
                databaseClientInfoProperty,
                statementMaxRowsMode
            );
        }

        JdbcDriverQuirks withMergeEmptyCatalogSchemas(boolean value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                useCatalogFallbackSql,
                ignoreCatalogForSchemaMetadata,
                preferExecuteQueryForResultSetSql,
                schemasAsDatabasesFallback,
                value,
                databaseClientInfoProperty,
                statementMaxRowsMode
            );
        }

        JdbcDriverQuirks withDatabaseClientInfoProperty(String value) {
            return new JdbcDriverQuirks(
                skipExecutionContext,
                useOracleMetadata,
                caseInsensitiveSchemaMetadata,
                useCatalogFallbackSql,
                ignoreCatalogForSchemaMetadata,
                preferExecuteQueryForResultSetSql,
                schemasAsDatabasesFallback,
                mergeEmptyCatalogSchemas,
                value,
                statementMaxRowsMode
            );
        }
    }

    enum StatementMaxRowsMode {
        APPLY_STATEMENT_MAX_ROWS,
        READ_LOOP_ONLY
    }

    private record JdbcDriverQuirkRule(String urlPrefix, JdbcDriverQuirks quirks) {
    }

    private DbxJdbcPlugin() {
    }

    public static void main(String[] args) throws Exception {
        try (
            BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
            BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8))
        ) {
            serve(reader, writer);
        }
    }

    static void serve(BufferedReader reader, BufferedWriter writer) throws Exception {
        // Requests without a logical session run in order on one worker so the reader stays free to
        // handle `cancelStatement` while a statement is still executing on the shared connection.
        java.util.concurrent.ExecutorService defaultRequests = java.util.concurrent.Executors.newSingleThreadExecutor();
        serve(reader, writer, defaultRequests);
    }

    static void serve(BufferedReader reader, BufferedWriter writer,
                      java.util.concurrent.ExecutorService defaultRequests) throws Exception {
        java.util.concurrent.ExecutorService requests = java.util.concurrent.Executors.newCachedThreadPool();
        try {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) {
                    continue;
                }
                JsonNode incoming = MAPPER.readTree(line);
                if (CANCEL_STATEMENT_METHOD.equals(incoming.path("method").asText())) {
                    writeResponse(writer, cancelStatement(incoming));
                    continue;
                }
                if (incoming.path("params").hasNonNull("jdbcSessionId")) {
                    JdbcConnectionState retainedState = retainLogicalState(incoming);
                    requests.execute(() -> {
                        try {
                            writeResponse(writer, handleRequest(incoming, retainedState));
                        } catch (Exception error) {
                            System.err.println("JDBC session response failed: " + error.getClass().getSimpleName());
                        }
                    });
                    continue;
                }
                CancellationRequest cancellationRequest = registerCancellationRequest(incoming);
                if ("close".equals(incoming.path("method").asText())) {
                    shuttingDown = true;
                    String closeLine = line;
                    ObjectNode response = defaultRequests.submit(
                        () -> handleDefaultRequest(closeLine, incoming, cancellationRequest)
                    ).get();
                    writeResponse(writer, response);
                    if (response.path("_dbx_close").asBoolean(false)) {
                        break;
                    }
                    continue;
                }
                String requestLine = line;
                defaultRequests.execute(() -> {
                    try {
                        writeResponse(writer, handleDefaultRequest(requestLine, incoming, cancellationRequest));
                    } catch (Exception error) {
                        System.err.println("JDBC response failed: " + error.getClass().getSimpleName());
                    }
                });
            }
        } finally {
            shuttingDown = true;
            defaultRequests.shutdown();
            for (JdbcConnectionState state : LOGICAL_SESSIONS.values()) {
                closeLogicalSession(state);
            }
            LOGICAL_SESSIONS.clear();
            requests.shutdown();
            if (!defaultRequests.awaitTermination(5, java.util.concurrent.TimeUnit.SECONDS)) {
                cancelActiveStatement(DEFAULT_CONNECTION_STATE);
                defaultRequests.awaitTermination(5, java.util.concurrent.TimeUnit.SECONDS);
            }
            closeSharedConnection();
        }
    }

    private static ObjectNode handleDefaultRequest(String line, JsonNode request,
                                                   CancellationRequest cancellationRequest) throws Exception {
        CANCELLATION_REQUEST.set(cancellationRequest);
        try {
            if (isCancellationRequested(cancellationRequest)) return cancelledResponse(request);
            return handleLine(line);
        } finally {
            finishCancellationRequest(cancellationRequest);
            CANCELLATION_REQUEST.remove();
        }
    }

    static CancellationRequest registerCancellationRequest(JsonNode request) {
        String token = optionalText(request.path("params"), CANCEL_TOKEN_PARAM);
        if (token == null) return null;
        CancellationRequest cancellationRequest = new CancellationRequest(token);
        JdbcConnectionState state = DEFAULT_CONNECTION_STATE;
        synchronized (state) {
            state.cancellationRequests.put(token, cancellationRequest);
        }
        return cancellationRequest;
    }

    private static boolean isCancellationRequested(CancellationRequest cancellationRequest) {
        if (cancellationRequest == null) return false;
        synchronized (DEFAULT_CONNECTION_STATE) {
            return cancellationRequest.cancelled;
        }
    }

    private static ObjectNode cancelledResponse(JsonNode request) {
        JsonNode id = request.path("id");
        ObjectNode response = MAPPER.createObjectNode();
        response.set("id", id.isMissingNode() ? MAPPER.getNodeFactory().numberNode(1) : id);
        response.set("error", MAPPER.createObjectNode().put("message", "JDBC request cancelled"));
        return response;
    }

    static void finishCancellationRequest(CancellationRequest cancellationRequest) {
        JdbcConnectionState state = DEFAULT_CONNECTION_STATE;
        synchronized (state) {
            Statement statement = cancellationRequest == null ? null : cancellationRequest.statement;
            if (cancellationRequest != null) {
                state.cancellationRequests.remove(cancellationRequest.token, cancellationRequest);
                cancellationRequest.statement = null;
            }
            if (cancellationRequest == null || state.activeStatement == statement) {
                state.activeStatement = null;
            }
        }
    }

    /**
     * Cancels the statement of the request that carried the same cancel token. The host sends this
     * when it abandons a request (the user pressed stop); a token that no longer matches belongs to a
     * request that already finished, so a later request on the same connection is never cancelled.
     */
    private static ObjectNode cancelStatement(JsonNode request) {
        JsonNode id = request.path("id");
        ObjectNode response = MAPPER.createObjectNode();
        response.set("id", id.isMissingNode() ? MAPPER.getNodeFactory().numberNode(1) : id);
        String token = optionalText(request.path("params"), CANCEL_TOKEN_PARAM);
        StatementCancellation cancellation = markCancellationRequested(token);
        cancelCapturedStatement(cancellation.statement());
        ObjectNode result = MAPPER.createObjectNode();
        result.put("cancelled", cancellation.matched());
        response.set("result", result);
        return response;
    }

    static StatementCancellation markCancellationRequested(String token) {
        JdbcConnectionState state = DEFAULT_CONNECTION_STATE;
        synchronized (state) {
            CancellationRequest cancellationRequest = token == null ? null : state.cancellationRequests.get(token);
            if (cancellationRequest == null) return new StatementCancellation(false, null);
            cancellationRequest.cancelled = true;
            return new StatementCancellation(true, cancellationRequest.statement);
        }
    }

    static void cancelCapturedStatement(Statement statement) {
        if (statement == null) return;
        try {
            statement.cancel();
        } catch (SQLException ignored) {
            // The statement finished or was closed while the cancel was in flight.
        }
    }

    private static void cancelActiveStatement(JdbcConnectionState state) {
        cancelCapturedStatement(state.activeStatement);
    }

    private static void trackActiveStatement(Statement statement) {
        trackActiveStatement(statement, CANCELLATION_REQUEST.get());
    }

    static void trackActiveStatement(Statement statement, CancellationRequest cancellationRequest) {
        JdbcConnectionState state = connectionState();
        boolean cancelRequested;
        synchronized (state) {
            state.activeStatement = statement;
            if (cancellationRequest != null) cancellationRequest.statement = statement;
            cancelRequested = cancellationRequest != null && cancellationRequest.cancelled;
        }
        // A cancel can arrive before the request created its statement.
        if (cancelRequested) cancelCapturedStatement(statement);
    }

    private static void writeResponse(BufferedWriter writer, ObjectNode response) throws IOException {
        if (response.has("error") && !responseFitsBudget(response, 64 * 1024 * 1024)) {
            ObjectNode bounded = MAPPER.createObjectNode();
            bounded.set("id", response.path("id"));
            bounded.set("error", MAPPER.createObjectNode().put("message", RESPONSE_LIMIT_MESSAGE));
            response = bounded;
        }
        synchronized (writer) {
            writer.write(MAPPER.writeValueAsString(response));
            writer.write('\n');
            writer.flush();
        }
    }

    private static final String RESPONSE_LIMIT_MESSAGE = "JDBC response exceeds the 64 MiB transport limit. The statement was not retried; changes may already have taken effect. Reduce the selected data and verify any writes before retrying.";

    static void checkResponseBudget(JsonNode id, JsonNode result, JsonNode params, int maximum) throws SQLException {
        ObjectNode response = MAPPER.createObjectNode();
        response.set("id", id);
        response.set("result", result);
        try {
            if (responseFitsBudget(response, maximum)) return;
        } catch (IOException error) {
            throw new SQLException("Failed to encode JDBC response", error);
        }
        String sessionId = optionalText(result, "session_id");
        for (JsonNode cell : result.path("large_value_cells")) connectionState().largeValues.release(cell.path("value_ref").asText());
        if (sessionId == null) sessionId = optionalText(params, "sessionId");
        if (sessionId != null) discardQuerySession(sessionId);
        throw new SQLException(RESPONSE_LIMIT_MESSAGE);
    }

    private static boolean responseFitsBudget(JsonNode response, int maximum) throws IOException {
        try {
            MAPPER.writeValue(new java.io.OutputStream() {
                private int remaining = maximum - 1;
                @Override public void write(int value) throws IOException {
                    if (remaining-- <= 0) throw new ResponseLimitException();
                }
                @Override public void write(byte[] bytes, int offset, int count) throws IOException {
                    if (count > remaining) throw new ResponseLimitException();
                    remaining -= count;
                }
            }, response);
            return true;
        } catch (IOException error) {
            Throwable cause = error;
            while (cause != null && !(cause instanceof ResponseLimitException)) cause = cause.getCause();
            if (cause == null) throw error;
            return false;
        }
    }

    private static final class ResponseLimitException extends IOException {}

    private static void closeLogicalSession(JdbcConnectionState state) {
        state.closing = true;
        boolean locked = false;
        while (!locked) {
            Statement statement = state.activeStatement;
            if (statement != null) {
                try {
                    statement.cancel();
                } catch (SQLException ignored) {
                }
            }
            try {
                locked = state.operation.tryLock(50, java.util.concurrent.TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
            }
        }
        try {
            JdbcConnectionState previous = connectionState();
            CONNECTION_STATE.set(state);
            try {
                closeSharedConnection();
            } finally {
                CONNECTION_STATE.set(previous);
            }
        } finally {
            state.operation.unlock();
        }
    }

    private static JdbcConnectionState retainLogicalState(JsonNode request) {
        JsonNode params = request.path("params");
        if (!params.hasNonNull("jdbcSessionId") || shuttingDown) return null;
        String sessionId = params.path("jdbcSessionId").asText();
        String method = request.path("method").asText();
        if ("openJdbcSession".equals(method)) {
            return LOGICAL_SESSIONS.computeIfAbsent(sessionId, ignored -> new JdbcConnectionState());
        }
        if ("closeJdbcSession".equals(method)) {
            JdbcConnectionState state = LOGICAL_SESSIONS.remove(sessionId);
            if (state != null) state.closing = true;
            return state;
        }
        return LOGICAL_SESSIONS.get(sessionId);
    }

    private static JsonNode handleLogicalSession(JsonNode requestId, String method, JsonNode params, JsonNode connection,
                                                  JdbcConnectionState state) throws Exception {
        String id = requireText(params, "jdbcSessionId");
        if ("closeJdbcSession".equals(method)) {
            if (state != null) {
                closeLogicalSession(state);
                if (!nativeDisposalConfirmed(state)) {
                    throw new SQLException("native_job_session_dispose_unknown");
                }
            }
            return okResult();
        }
        if (state == null) throw new SQLException("Unknown JDBC logical session");
        state.operation.lock();
        try {
            if (shuttingDown || state.closing) throw new SQLException("JDBC logical session is closed");
            if ("openJdbcSession".equals(method)) return okResult();
            if (isValidateConnection(method)) {
                CONNECTION_STATE.set(state);
                try {
                    return validateConnection(connection, positiveInt(params, "timeoutSecs", 5));
                } finally {
                    state.activeStatement = null;
                    CONNECTION_STATE.remove();
                }
            }
            authorizeNativeJobRequest(state, method, params, connection);
            if (state.nativeLegacyJob != null && !NativeLegacyJobSession.isMethod(method)) {
                throw new SQLException("native_job_session_reserved");
            }
            CONNECTION_STATE.set(state);
            Set<String> checkpoint = state.largeValues.checkpoint();
            try {
                if (state.nativeJobSession == null && !NativeJobSession.isClose(method)
                    && (state.nativeLegacyJob == null || !NativeLegacyJobSession.isMethod(method))) registerDrivers(connection);
                JsonNode result = handle(method, params, connection);
                checkResponseBudget(requestId, result, params, 64 * 1024 * 1024);
                return result;
            } catch (Exception | LinkageError error) {
                state.largeValues.releaseSince(checkpoint);
                if ("connect".equals(method)
                    && (state.sharedConnection == null || !usesPostgresDatabaseRouting(optionalText(connection, "connection_string")))) {
                    closeSharedConnection();
                    state.closing = true;
                    LOGICAL_SESSIONS.remove(id, state);
                }
                throw error;
            } finally {
                state.activeStatement = null;
                CONNECTION_STATE.remove();
            }
        } finally {
            state.operation.unlock();
        }
    }

    private static ObjectNode handleLine(String line) throws Exception {
        JsonNode request = MAPPER.readTree(line);
        return handleRequest(request, retainLogicalState(request));
    }

    private static ObjectNode handleRequest(JsonNode request, JdbcConnectionState retainedState) throws Exception {
        JsonNode id = request.path("id");
        ObjectNode response = MAPPER.createObjectNode();
        response.set("id", id.isMissingNode() ? MAPPER.getNodeFactory().numberNode(1) : id);

        JsonNode connection = MAPPER.createObjectNode();
        Set<String> checkpoint = request.path("params").hasNonNull("jdbcSessionId") ? null : connectionState().largeValues.checkpoint();
        try {
            String method = requireText(request, "method");
            JsonNode params = request.path("params");
            connection = params.path("connection");
            if ("jdbcSessionProtocol".equals(method)) {
                ObjectNode protocol = MAPPER.createObjectNode().put("version", 2);
                protocol.putArray("capabilities").add("native_job_legacy_v1").add("native_job_session_v1").add("native_job_legacy_ob_v1").add("exact_metadata_identity_v1");
                response.set("result", protocol);
                return response;
            }
            if (params.hasNonNull("jdbcSessionId")) {
                response.set("result", handleLogicalSession(response.path("id"), method, params, connection, retainedState));
                return response;
            }
            if ("close".equals(method)) {
                boolean nativeDisposed = true;
                for (JdbcConnectionState state : LOGICAL_SESSIONS.values()) {
                    closeLogicalSession(state);
                    nativeDisposed &= nativeDisposalConfirmed(state);
                }
                LOGICAL_SESSIONS.clear();
                closeSharedConnection();
                nativeDisposed &= nativeDisposalConfirmed(DEFAULT_CONNECTION_STATE);
                DEFAULT_CONNECTION_STATE.nativeLegacyJob = null;
                DEFAULT_CONNECTION_STATE.nativeLegacyJobConnectionKey = "";
                DEFAULT_CONNECTION_STATE.nativeJobSession = null;
                response.put("_dbx_close", true);
                if (!nativeDisposed) throw new SQLException("native_job_session_dispose_unknown");
                ObjectNode result = MAPPER.createObjectNode();
                result.put("ok", true);
                response.set("result", result);
                return response;
            }
            if (isValidateConnection(method)) {
                response.set("result", validateConnection(connection, positiveInt(params, "timeoutSecs", 5)));
                return response;
            }
            // Native Job callers own a Core metadata process; serve() serializes default requests.
            authorizeNativeJobRequest(connectionState(), method, params, connection);
            if (connectionState().nativeLegacyJob != null && !NativeLegacyJobSession.isMethod(method)) {
                throw new SQLException("native_job_session_reserved");
            }
            if (connectionState().nativeLegacyJob == null && connectionState().nativeJobSession == null
                && !NativeJobSession.isClose(method)) registerDrivers(connection);
            JsonNode result = handle(method, params, connection);
            checkResponseBudget(response.path("id"), result, params, 64 * 1024 * 1024);
            response.set("result", result);
        } catch (Throwable error) {
            if (checkpoint != null) connectionState().largeValues.releaseSince(checkpoint);
            if (NativeJobSession.isControl(request.path("method").asText())) {
                boolean notStarted = error instanceof NativeJobSession.ProtocolFailure failure && failure.notStarted;
                String reason = error instanceof NativeJobSession.ProtocolFailure failure
                    ? failure.reason : "native_job_protocol_failed";
                String operation = request.path("params").path("operationId").asText("");
                if (operation.length() > 128 || operation.indexOf('\0') >= 0) operation = "";
                response.set("result", NativeJobSession.failure(operation, notStarted ? "not_started" : "unknown", reason, error));
                return response;
            }
            if ("executeQuery".equals(request.path("method").asText())
                && request.path("params").path("nativeDiagnostics").asBoolean(false)) {
                response.set("result", JdbcErrorDiagnostics.queryFailure(error));
                return response;
            }
            if (NativeLegacyJobSession.isMethod(request.path("method").asText())) {
                response.set("result", NativeLegacyJobSession.failure(request.path("params").path("operationId").asText(),
                    "unknown", "native_job_protocol_failed", error));
                return response;
            }
            // The plugin protocol boundary must report linkage errors from vendor drivers instead of exiting silently.
            ObjectNode errorNode = MAPPER.createObjectNode();
            errorNode.put("message", enrichDriverHint(connection, throwableMessage(error)));
            response.set("error", errorNode);
        }
        return response;
    }

    private static final Pattern ORACLE_UNSUPPORTED_CHARSET_PATTERN =
        Pattern.compile("(?i)unsupported charset|不支持的字符集");

    // Inceptor/Hive adhoc engine error code. Matched with word boundaries so that
    // incidental substrings (ports, durations like 107500 or 10750ms) do not trigger
    // the adhoc hint retry.
    private static final Pattern HIVE_ADHOC_ERROR_CODE_PATTERN = Pattern.compile("\\b10750\\b");

    // The base Oracle thin driver jar ships converters for a handful of charsets only;
    // databases such as ZHS16GBK need orai18n.jar, otherwise every metadata call that
    // reads dictionary comments fails wholesale.
    static String enrichDriverHint(JsonNode connection, String message) {
        if (message == null || !ORACLE_UNSUPPORTED_CHARSET_PATTERN.matcher(message).find()) {
            return message;
        }
        if (!isOracleUrl(jdbcUrl(connection))) {
            return message;
        }
        String hint = message.contains("不支持的字符集")
            ? "。请在 设置 → JDBC 驱动 中为该 Oracle 驱动一并导入同版本的 orai18n.jar，或改用 DBX 内置 Oracle 连接（默认驱动已支持中文多字节字符集）"
            : ". Import orai18n.jar (same version as the ojdbc driver) next to the Oracle driver under Settings -> JDBC Drivers, or use DBX's built-in Oracle connection instead, whose default driver supports multibyte Chinese charsets";
        return message.endsWith(hint) ? message : message + hint;
    }

    private static String throwableMessage(Throwable error) {
        List<Throwable> causes = new ArrayList<>();
        Throwable cause = error;
        while (cause != null && !causes.contains(cause)) {
            causes.add(cause);
            cause = cause.getCause();
        }
        for (int i = causes.size() - 1; i >= 0; i--) {
            Throwable current = causes.get(i);
            String message = informativeThrowableMessage(current);
            if (message != null) {
                return message;
            }
            for (Throwable suppressed : current.getSuppressed()) {
                message = informativeThrowableMessage(suppressed);
                if (message != null) {
                    return message;
                }
            }
        }
        return causes.isEmpty() ? error.toString() : causes.get(causes.size() - 1).toString();
    }

    private static String informativeThrowableMessage(Throwable error) {
        String message = error.getMessage();
        if (error instanceof ClassNotFoundException || error instanceof NoClassDefFoundError) {
            String trimmed = message == null ? "" : message.trim();
            String className = trimmed.replace('/', '.');
            if (className.startsWith("io.modelcontextprotocol.")) {
                return "Missing JDBCX MCP runtime class " + className
                    + ". Install io.github.jdbcx:io.modelcontextprotocol with the version required by the selected JDBCX runtime.";
            }
            if (!className.isEmpty()) {
                return "Missing Java class " + className + ". Install the required runtime dependency.";
            }
        }
        if (error instanceof UnsupportedOperationException || error instanceof AbstractMethodError) {
            return describeThrowable(error);
        }
        if (message == null || message.isBlank()) {
            return null;
        }
        String trimmed = message.trim();
        return trimmed.equals(error.getClass().getName()) || trimmed.equals(error.getClass().getSimpleName())
            ? null
            : trimmed;
    }

    private static JsonNode handle(String method, JsonNode params, JsonNode connection) throws Exception {
        connectionState().deferLobs = params.path("deferLobs").asBoolean(false)
            && Set.of("executeQuery", "executeQueryPage", "execute_query_page", "executeInManualTransaction", "execute_in_manual_transaction").contains(method);
        String database = optionalText(params, "database");
        boolean exactIdentity = params.path("exact_identity").asBoolean(false);
        if (exactIdentity && !driverQuirks(connection).useOracleMetadata()) {
            throw new SQLException("Exact metadata identity is not supported for this JDBC dialect");
        }
        if (usesPostgresDatabaseRouting(optionalText(connection, "connection_string"))) {
            database = postgresDatabase(params);
            if (database != null) {
                ObjectNode targeted = connection.deepCopy();
                targeted.put("database", database);
                connection = targeted;
            }
        }
        return switch (method) {
            case "openNativeJobSession", "open_native_job_session", "closeNativeJobSession", "close_native_job_session" ->
                nativeJobSession(method, params, connection);
            case "prepareLegacyJob", "prepare_legacy_job", "commitLegacyJob", "commit_legacy_job",
                "rollbackLegacyJob", "rollback_legacy_job", "legacyJobStatus", "legacy_job_status" ->
                nativeLegacyJob(method, params, connection);
            case "read_large_value_chunk" -> MAPPER.valueToTree(connectionState().largeValues.fetch(
                connectionState().sharedConnection, requireText(params, "valueRef"),
                params.path("offset").asLong(-1), params.path("limit").asInt(0)));
            case "release_large_value" -> MAPPER.valueToTree(Map.of("released",
                connectionState().largeValues.release(requireText(params, "valueRef"))));
            case "connectionParameters" -> MAPPER.valueToTree(connectionParameters(connection));
            case "testConnection" -> connectionTestResult(openConnection(connection));
            case "connect" -> {
                Connection opened = openConnection(connection);
                if (isKingbaseUrl(optionalText(connection, "connection_string"))) {
                    yield connectionTestResult(opened);
                }
                ObjectNode result = MAPPER.createObjectNode();
                result.put("ok", true);
                yield result;
            }
            case "connectionInfo" -> databaseInfoResult(connectionState().nativeJobSession == null
                ? openConnection(connection) : connectionState().nativeJobSession.connection());
            case "executeQuery" -> executeQuery(
                connection,
                connectionState().nativeJobSession == null ? requireText(params, "sql") : NativeJobSession.sql(params),
                database,
                requestSchema(params, connection, false),
                positiveInt(params, "maxRows", MAX_ROWS),
                nonNegativeInt(params, "fetchSize", 0),
                nonNegativeInt(params, "rowOffset", 0),
                nonNegativeInt(params, "timeoutSecs", -1)
            );
            case "beginManualTransaction", "begin_manual_transaction" -> beginManualTransaction(
                connection,
                database,
                requestSchema(params, connection, false)
            );
            case "executeInManualTransaction", "execute_in_manual_transaction" -> executeInManualTransaction(
                connection,
                requireText(params, "sql"),
                database,
                requestSchema(params, connection, false),
                positiveInt(params, "maxRows", MAX_ROWS),
                nonNegativeInt(params, "fetchSize", 0),
                nonNegativeInt(params, "rowOffset", 0),
                nonNegativeInt(params, "timeoutSecs", -1)
            );
            case "commitManualTransaction", "commit_manual_transaction" -> commitManualTransaction();
            case "rollbackManualTransaction", "rollback_manual_transaction" -> rollbackManualTransaction();
            case "executeQueryPage", "execute_query_page" -> executeQueryPage(
                connection,
                requireText(params, "sql"),
                database,
                requestSchema(params, connection, false),
                positiveInt(params, "pageSize", 100),
                positiveInt(params, "maxRows", MAX_ROWS),
                nonNegativeInt(params, "fetchSize", 0),
                nonNegativeInt(params, "timeoutSecs", -1)
            );
            case "fetchQueryPage", "fetch_query_page" -> fetchQueryPage(
                requireText(params, "sessionId"),
                positiveInt(params, "pageSize", 100)
            );
            case "closeQuerySession", "close_query_session" -> closeQuerySessionResult(requireText(params, "sessionId"));
            case "listDatabases" -> listDatabases(connection);
            case "listSchemas" -> listSchemas(connection, database);
            case "listTables" -> listTables(
                connection,
                database,
                requestSchema(params, connection, exactIdentity),
                optionalText(params, "filter"),
                nonNegativeInt(params, "limit", 0),
                nonNegativeInt(params, "offset", 0),
                optionalStringList(params, "object_types"), exactIdentity
            );
            case "listObjects", "list_objects" -> exactMetadataRead(params) ? listTriggerObjects(
                connection,
                database,
                triggerMetadataText(params, "schema", false),
                optionalText(params, "filter"),
                nonNegativeInt(params, "limit", 0),
                nonNegativeInt(params, "offset", 0),
                optionalStringList(params, "object_types"),
                true
            ) : listObjects(
                connection,
                database,
                requestSchema(params, connection, exactIdentity),
                optionalText(params, "filter"),
                nonNegativeInt(params, "limit", 0),
                nonNegativeInt(params, "offset", 0),
                optionalStringList(params, "object_types"), exactIdentity
            );
            case "listTriggers", "list_triggers" -> listTriggers(connection,
                triggerMetadataText(params, "schema", false), triggerMetadataText(params, "table", true), exactMetadataRead(params));
            case "listIndexes", "list_indexes" -> listIndexes(
                connection,
                database,
                requestSchema(params, connection, exactIdentity),
                metadataText(params, "table", exactIdentity), exactIdentity
            );
            case "listDataTypes", "list_data_types" -> listDataTypes(connection, database);
            case "getObjectSource", "get_object_source" -> exactMetadataRead(params) ? getTriggerObjectSource(
                connection,
                database,
                triggerMetadataText(params, "schema", false),
                triggerMetadataText(params, "name", true),
                requireText(params, "object_type"),
                true
            ) : getObjectSource(
                connection,
                database,
                requestSchema(params, connection, exactIdentity),
                exactIdentity ? metadataText(params, "name", true) : requireText(params, "name"),
                requireText(params, "object_type"), exactIdentity,
                params.path("include_source_origin").asBoolean(false)
            );
            case "getColumns" -> getColumns(
                connection,
                database,
                requestSchema(params, connection, exactIdentity),
                metadataText(params, "table", exactIdentity), exactIdentity
            );
            case "getExplainInfo" -> getExplainInfo(
                connection,
                requireText(params, "sql"),
                database,
                requestSchema(params, connection, false),
                nonNegativeInt(params, "timeoutSecs", -1),
                optionalText(params, "mode")
            );
            default -> throw new IllegalArgumentException("Unsupported JDBC plugin method: " + method);
        };
    }

    private static ObjectNode connectionTestResult(Connection connection) {
        ObjectNode result = MAPPER.createObjectNode();
        result.put("ok", true);
        ObjectNode databaseInfo = databaseInfo(connection);
        if (!databaseInfo.isEmpty()) {
            result.set("databaseInfo", databaseInfo);
        }
        return result;
    }

    private static boolean isValidateConnection(String method) {
        return "validateConnection".equals(method) || "validate_connection".equals(method);
    }

    private static ObjectNode validateConnection(JsonNode connection, int timeoutSecs) {
        JdbcConnectionState state = connectionState();
        if (state.nativeJobSession != null || state.nativeLegacyJob != null) {
            return connectionVerdict(null);
        }
        String failure = sharedConnectionFailure(state, optionalText(connection, "connection_string"), timeoutSecs);
        if (failure != null) {
            closeSharedConnection();
        }
        return connectionVerdict(failure);
    }

    private static ObjectNode connectionVerdict(String failure) {
        ObjectNode verdict = MAPPER.createObjectNode();
        verdict.put("valid", failure == null);
        if (failure != null) {
            verdict.put("reason", failure);
        }
        return verdict;
    }

    private static String sharedConnectionFailure(JdbcConnectionState state, String url, int timeoutSecs) {
        Connection active = state.sharedConnection;
        if (active == null) {
            return "JDBC connection is not open";
        }
        if (reportsClosed(active)) {
            return "JDBC connection is closed";
        }
        if (state.manualTransactionActive || hasActiveQuerySession(active)) {
            return null;
        }
        return answersValidationProbe(active, url, timeoutSecs) ? null : "JDBC connection is not valid";
    }

    private static boolean reportsClosed(Connection connection) {
        try {
            return connection.isClosed();
        } catch (SQLException | RuntimeException | LinkageError ignored) {
            return false;
        }
    }

    private static boolean answersValidationProbe(Connection connection, String url, int timeoutSecs) {
        try {
            return connection.isValid(timeoutSecs);
        } catch (SQLException | RuntimeException | LinkageError ignored) {
        }
        String probeSql = jdbcValidationQuery(url);
        if (probeSql == null) {
            return true;
        }
        try (Statement statement = connection.createStatement()) {
            trackActiveStatement(statement);
            try {
                statement.setQueryTimeout(timeoutSecs);
            } catch (SQLException | RuntimeException | LinkageError ignored) {
            }
            statement.execute(probeSql);
            return true;
        } catch (SQLException error) {
            return !provesConnectionLost(connection, error);
        } catch (RuntimeException | LinkageError ignored) {
            return true;
        }
    }

    private static boolean provesConnectionLost(Connection connection, SQLException error) {
        if (reportsClosed(connection)) {
            return true;
        }
        Throwable cause = error;
        for (int depth = 0; cause != null && depth < 16; depth++) {
            if (cause instanceof IOException
                || cause instanceof SQLNonTransientConnectionException
                || cause instanceof SQLTransientConnectionException
                || cause instanceof SQLRecoverableException
                || cause instanceof SQLTimeoutException) {
                return true;
            }
            if (cause instanceof SQLException sqlError
                && sqlError.getSQLState() != null
                && sqlError.getSQLState().startsWith("08")) {
                return true;
            }
            cause = cause.getCause();
        }
        return false;
    }

    private static final List<String> SELECT_ONE_VALIDATION_URL_PREFIXES = List.of(
        "jdbc:sqlserver:",
        "jdbc:jtds:sqlserver:",
        "jdbc:postgresql:",
        "jdbc:mysql:",
        "jdbc:mariadb:",
        "jdbc:starrocks:",
        "jdbc:doris:",
        "jdbc:clickhouse:",
        "jdbc:kingbase:",
        "jdbc:kingbase8:",
        "jdbc:gaussdb:",
        "jdbc:opengauss:",
        "jdbc:h2:",
        "jdbc:sqlite:",
        "jdbc:duckdb:"
    );

    private static String jdbcValidationQuery(String url) {
        if (urlMatchesPrefix(url, "jdbc:oracle:")
            || urlMatchesPrefix(url, "jdbc:dm:")
            || urlMatchesPrefix(url, "jdbc:oceanbase:oracle:")) {
            return "SELECT 1 FROM DUAL";
        }
        if (urlMatchesPrefix(url, "jdbc:db2:")) {
            return "SELECT 1 FROM SYSIBM.SYSDUMMY1";
        }
        for (String prefix : SELECT_ONE_VALIDATION_URL_PREFIXES) {
            if (urlMatchesPrefix(url, prefix)) {
                return "SELECT 1";
            }
        }
        return null;
    }

    private static ObjectNode databaseInfoResult(Connection connection) {
        ObjectNode result = MAPPER.createObjectNode();
        ObjectNode databaseInfo = databaseInfo(connection);
        if (!databaseInfo.isEmpty()) {
            result.set("databaseInfo", databaseInfo);
        }
        return result;
    }

    private static void applyKingbaseMode(Connection connection, DatabaseMetaData metadata, ObjectNode info) {
        if (metadata == null) return;
        try {
            String product = info.path("productName").asText();
            if (!"KingbaseES".equalsIgnoreCase(product) && !"Kingbase".equalsIgnoreCase(product)
                && !isKingbaseUrl(metadata.getURL())) return;
            // A failed optional probe must never abort a user's transaction.
            if (!connection.getAutoCommit()) return;
            String value = kingbaseDatabaseMode(connection);
            if (value == null) return;
            String mode = value.trim().toLowerCase(Locale.ROOT);
            switch (mode) {
                case "pg", "postgres", "postgresql", "oracle", "mysql", "sqlserver" -> info.put("compatibilityMode", mode);
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            // Older drivers may not expose database_mode. Retain the ordinary metadata.
        }
    }

    private static ObjectNode databaseInfo(Connection connection) {
        try {
            DatabaseMetaData metadata = connection.getMetaData();
            ObjectNode info = metadata == null ? MAPPER.createObjectNode() : databaseInfo(metadata);
            if ("OceanBase".equalsIgnoreCase(info.path("productName").asText())) {
                try (Statement statement = connection.createStatement()) {
                    statement.setQueryTimeout(5);
                    try (ResultSet rows = statement.executeQuery("SHOW VARIABLES LIKE 'ob_compatibility_mode'")) {
                        if (rows.next() && "ob_compatibility_mode".equalsIgnoreCase(rows.getString(1))) {
                            String mode = rows.getString(2);
                            if (mode != null && (mode.equalsIgnoreCase("oracle") || mode.equalsIgnoreCase("mysql")) && !rows.next()) {
                                info.put("compatibilityMode", mode.toLowerCase(Locale.ROOT));
                            }
                        }
                    }
                } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
                    // Optional mode facts must not make ordinary JDBC metadata unavailable.
                }
            }
            applyKingbaseMode(connection, metadata, info);
            applyGaussdbProductVersion(connection, info);
            return info;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return MAPPER.createObjectNode();
        }
    }

    /**
     * JDBC {@link DatabaseMetaData} reports the PostgreSQL-compatibility layer
     * version for GaussDB; the real product version lives in {@code pg_settings}.
     * Surface {@code product_version} (with the {@code hotpatch_version} appended
     * when the server runs one) instead of the compatibility-layer string.
     */
    private static void applyGaussdbProductVersion(Connection connection, ObjectNode info) {
        if (!info.path("productName").asText().toLowerCase(Locale.ROOT).contains("gaussdb")) {
            return;
        }
        String serverVersion = gaussdbSettingValue(connection, "product_version");
        if (serverVersion == null) {
            // Keep the JDBC-reported product version when the setting is absent.
            return;
        }
        String hotpatchVersion = gaussdbSettingValue(connection, "hotpatch_version");
        info.put("productVersion", hotpatchVersion == null ? serverVersion : serverVersion + " (" + hotpatchVersion + ")");
    }

    private static String gaussdbSettingValue(Connection connection, String name) {
        try (Statement statement = connection.createStatement()) {
            statement.setQueryTimeout(5);
            try (ResultSet rows = statement.executeQuery("SELECT setting FROM pg_settings WHERE name = '" + name + "'")) {
                if (rows.next()) {
                    String value = rows.getString(1);
                    if (value != null && !value.trim().isEmpty()) {
                        return value.trim();
                    }
                }
            }
            return null;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    private static ObjectNode databaseInfo(DatabaseMetaData metadata) {
        ObjectNode info = MAPPER.createObjectNode();
        putMetadataText(info, "productName", metadata::getDatabaseProductName);
        putMetadataText(info, "productVersion", metadata::getDatabaseProductVersion);
        putIdentifierCase(
            info,
            "unquotedIdentifierCase",
            metadata::storesLowerCaseIdentifiers,
            metadata::storesUpperCaseIdentifiers,
            metadata::storesMixedCaseIdentifiers
        );
        putIdentifierCase(
            info,
            "quotedIdentifierCase",
            metadata::storesLowerCaseQuotedIdentifiers,
            metadata::storesUpperCaseQuotedIdentifiers,
            metadata::storesMixedCaseQuotedIdentifiers
        );
        putMetadataText(info, "driverName", metadata::getDriverName);
        putMetadataText(info, "driverVersion", metadata::getDriverVersion);
        Boolean supportsTransactions = readMetadata(metadata::supportsTransactions);
        if (supportsTransactions != null) {
            info.put("supportsTransactions", supportsTransactions);
        }

        Integer jdbcMajor = readMetadata(metadata::getJDBCMajorVersion);
        Integer jdbcMinor = readMetadata(metadata::getJDBCMinorVersion);
        if (jdbcMajor != null && jdbcMinor != null && jdbcMajor >= 0 && jdbcMinor >= 0) {
            info.put("jdbcVersion", jdbcMajor + "." + jdbcMinor);
        }
        return info;
    }

    private static void putMetadataText(ObjectNode target, String key, SqlSupplier<String> supplier) {
        String value = readMetadata(supplier);
        if (value != null && !value.trim().isEmpty()) {
            target.put(key, value.trim());
        }
    }

    private static void putIdentifierCase(
        ObjectNode target,
        String key,
        SqlSupplier<Boolean> lower,
        SqlSupplier<Boolean> upper,
        SqlSupplier<Boolean> mixed
    ) {
        if (Boolean.TRUE.equals(readMetadata(lower))) {
            target.put(key, "lower");
        } else if (Boolean.TRUE.equals(readMetadata(upper))) {
            target.put(key, "upper");
        } else if (Boolean.TRUE.equals(readMetadata(mixed))) {
            target.put(key, "mixed");
        }
    }

    private static <T> T readMetadata(SqlSupplier<T> supplier) {
        try {
            return supplier.get();
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    private interface SqlSupplier<T> {
        T get() throws SQLException;
    }

    private static synchronized void registerDrivers(JsonNode connection) throws Exception {
        String driverKey = driverKey(connection);
        if (logicalDriverKey != null && !logicalDriverKey.equals(driverKey)) {
            throw new SQLException("JDBC logical sessions require the same selected driver");
        }
        if (connectionState() != DEFAULT_CONNECTION_STATE) logicalDriverKey = driverKey;
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverKey.equals(registeredDriverKey) && registeredDriver != null) {
            if (driverClass != null && LegacyJdbcDriverClass.isLegacyAlias(driverClass)) {
                LegacyJdbcDriverClass.load(
                    driverClass,
                    optionalText(connection, "connection_string"),
                    registeredDriverClassLoader != null
                        ? registeredDriverClassLoader
                        : Thread.currentThread().getContextClassLoader()
                );
            }
            if (registeredDriverClassLoader != null) {
                Thread.currentThread().setContextClassLoader(registeredDriverClassLoader);
            }
            return;
        }
        closeSharedConnection();
        registeredDriver = null;
        List<URL> urls = new ArrayList<>();
        JsonNode paths = connection.path("jdbc_driver_paths");
        if (paths.isArray()) {
            for (JsonNode path : paths) {
                String value = path.asText("").trim();
                if (!value.isEmpty()) {
                    urls.add(expandHome(value).toUri().toURL());
                }
            }
        }

        ClassLoader loader = urls.isEmpty()
            ? Thread.currentThread().getContextClassLoader()
            : new URLClassLoader(urls.toArray(URL[]::new), ClassLoader.getPlatformClassLoader());
        Thread.currentThread().setContextClassLoader(loader);
        registeredDriverClassLoader = loader;

        if (driverClass != null) {
            Constructor<?> constructor = LegacyJdbcDriverClass.load(
                driverClass, optionalText(connection, "connection_string"), loader
            ).getDeclaredConstructor();
            constructor.setAccessible(true);
            Driver driver = (Driver) constructor.newInstance();
            registeredDriver = new DriverShim(driver);
            DriverManager.registerDriver(registeredDriver);
            registeredDriverKey = driverKey;
            return;
        }

        boolean loaded = false;
        Driver first = null;
        for (Driver driver : ServiceLoader.load(Driver.class, loader)) {
            Driver shim = new DriverShim(driver);
            if (first == null) {
                first = shim;
            }
            DriverManager.registerDriver(shim);
            loaded = true;
        }
        if (!loaded && !urls.isEmpty()) {
            throw new IllegalArgumentException("No JDBC driver was discovered. Enter the driver class name for this JAR.");
        }
        registeredDriver = first;
        registeredDriverKey = driverKey;
    }

    private static Connection openConnection(JsonNode connection) throws SQLException {
        String url = jdbcUrl(connection);
        if (url == null) {
            throw new IllegalArgumentException("JDBC URL is required.");
        }
        String key = connectionKey(connection);
        JdbcConnectionState state = connectionState();
        if (state.sharedConnection != null && key.equals(state.sharedConnectionKey) && !isConnectionClosed(state.sharedConnection)) {
            configureOrdinaryAutoCommit(state.sharedConnection);
            return state.sharedConnection;
        }
        boolean routed = usesPostgresDatabaseRouting(url);
        if (routed && state.sharedConnection != null
            && (state.manualTransactionActive || hasActiveQuerySession(state.sharedConnection))) {
            throw new SQLException("Cannot change database while a transaction or query session is active");
        }
        if (!routed) closeSharedConnection();

        JdbcUrlCredentials urlCredentials = extractJdbcUrlCredentials(url);
        url = urlCredentials.url;
        Properties properties = new Properties();
        applyPhoenixUrlProperties(url, properties);
        String username = optionalText(connection, "username");
        String password = optionalText(connection, "password");
        if (username == null) {
            username = urlCredentials.username;
        }
        if (password == null) {
            password = urlCredentials.password;
        }
        if (username != null) {
            properties.setProperty("user", username);
        }
        if (password != null) {
            properties.setProperty("password", password);
        }
        applyConnectTimeout(connection, properties);
        applyJdbcxExtensionSecurity(connection, url, properties);
        if (isOracleUrl(url)) {
            applyOracleProperties(connection, properties);
        }
        // Prefer the explicitly registered driver. DriverManager.getConnection only catches
        // SQLException; Hive/Inceptor drivers may throw UnsupportedOperationException for optional
        // methods, which aborts connect before the intended driver is reached.
        Connection opened = connectWithRegisteredDriver(url, properties);
        if (routed) {
            try {
                configureOrdinaryAutoCommit(opened);
            } catch (SQLException | RuntimeException | Error error) {
                try {
                    opened.close();
                } catch (SQLException closeError) {
                    error.addSuppressed(closeError);
                }
                throw error;
            }
            closeSharedConnection();
        }
        state.sharedConnection = opened;
        state.phoenixSchemaSelected = false;
        state.sharedConnectionKey = key;
        configureOrdinaryAutoCommit(state.sharedConnection);
        return state.sharedConnection;
    }

    private static Connection connectWithRegisteredDriver(String url, Properties properties) throws SQLException {
        if (registeredDriver != null) {
            try {
                Connection connection = registeredDriver.connect(url, properties);
                if (connection != null) {
                    return connection;
                }
            } catch (UnsupportedOperationException | AbstractMethodError error) {
                throw new SQLException("JDBC driver rejected connect for URL '" + url + "'", error);
            }
        }
        try {
            return DriverManager.getConnection(url, properties);
        } catch (UnsupportedOperationException | AbstractMethodError error) {
            throw new SQLException("JDBC DriverManager rejected connect for URL '" + url + "'", error);
        }
    }

    private static String describeThrowable(Throwable error) {
        if (error == null) {
            return "unknown error";
        }
        String message = error.getMessage();
        if (message != null && !message.isBlank()
            && !message.equals(error.getClass().getName())
            && !message.equals(error.getClass().getSimpleName())) {
            return error.getClass().getName() + ": " + message.trim();
        }
        StackTraceElement[] stack = error.getStackTrace();
        if (stack != null && stack.length > 0) {
            StackTraceElement top = stack[0];
            return error.getClass().getName() + " at " + top.getClassName() + "." + top.getMethodName()
                + "(" + top.getFileName() + ":" + top.getLineNumber() + ")";
        }
        return error.getClass().getName();
    }

    private static boolean isConnectionClosed(Connection connection) {
        try {
            return connection.isClosed();
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            // Hive-based drivers may throw UnsupportedOperationException for optional Connection methods.
            return true;
        }
    }

    private static void configureOrdinaryAutoCommit(Connection jdbcConnection) throws SQLException {
        if (connectionState().manualTransactionActive || hasActiveQuerySession(jdbcConnection) || jdbcConnection.getAutoCommit()) {
            return;
        }
        jdbcConnection.setAutoCommit(true);
    }

    private static boolean hasActiveQuerySession(Connection jdbcConnection) {
        return connectionState().querySessions.values().stream().anyMatch(session -> session.connection == jdbcConnection);
    }

    private static boolean isPhoenixConnection(JsonNode connection, String url) {
        if (isPhoenixUrl(url)) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        return driverClass != null && driverClass.equalsIgnoreCase("org.apache.phoenix.jdbc.PhoenixDriver");
    }

    private static void applyPhoenixUrlProperties(String url, Properties properties) {
        if (!isPhoenixDirectUrl(url)) {
            return;
        }
        int propertiesStart = url.indexOf(';');
        if (propertiesStart < 0) {
            return;
        }
        // Phoenix builds its HBase client configuration from Driver.connect Properties,
        // while arbitrary semicolon URL attributes are not merged into QueryServices.
        for (String part : url.substring(propertiesStart + 1).split(";")) {
            int equals = part.indexOf('=');
            if (equals <= 0) {
                continue;
            }
            String key = part.substring(0, equals).trim();
            if (!key.isEmpty()) {
                properties.setProperty(key, part.substring(equals + 1).trim());
            }
        }
    }

    private static boolean isPhoenixDirectUrl(String url) {
        return isPhoenixUrl(url) && !urlMatchesPrefix(url, "jdbc:phoenix:thin:");
    }

    private static boolean isPhoenixUrl(String url) {
        String prefix = "jdbc:phoenix";
        if (url == null || !url.regionMatches(true, 0, prefix, 0, prefix.length())) {
            return false;
        }
        return url.length() == prefix.length() || url.charAt(prefix.length()) == ':' || url.charAt(prefix.length()) == ';';
    }

    private static void applyJdbcxExtensionSecurity(JsonNode connection, String url, Properties properties) {
        if (isJdbcxUrl(url) && !jdbcxHighPrivilegeExtensionsEnabled(connection)) {
            properties.setProperty(JDBCX_EXTENSION_WHITELIST_PROPERTY, JDBCX_SAFE_EXTENSION_WHITELIST);
        }
    }

    private static boolean isJdbcxUrl(String url) {
        return url != null && url.regionMatches(true, 0, JDBCX_URL_PREFIX, 0, JDBCX_URL_PREFIX.length());
    }

    private static boolean jdbcxHighPrivilegeExtensionsEnabled(JsonNode connection) {
        JsonNode options = connection.path("agent_java_options");
        if (!options.isArray()) {
            return false;
        }
        for (int i = options.size() - 1; i >= 0; i--) {
            String option = options.path(i).asText("").trim();
            if (option.startsWith(JDBCX_HIGH_PRIVILEGE_EXTENSIONS_OPT_IN)) {
                return Boolean.parseBoolean(option.substring(JDBCX_HIGH_PRIVILEGE_EXTENSIONS_OPT_IN.length()));
            }
        }
        return false;
    }

    private static void applyConnectTimeout(JsonNode connection, Properties properties) {
        int connectTimeoutSecs = positiveInt(connection, "connect_timeout_secs", 30);
        DriverManager.setLoginTimeout(connectTimeoutSecs);
        if (isPrestoOrTrinoConnection(connection) || isHive2Connection(connection)
            || urlMatchesPrefix(jdbcUrl(connection), "jdbc:duckdb:")) {
            // These drivers reject or inconsistently handle unknown timeout properties.
            // Keep DriverManager login timeout without injecting vendor-specific keys.
            return;
        }
        String value = Integer.toString(connectTimeoutSecs);
        properties.putIfAbsent("loginTimeout", value);
        if (!jdbcUrlHasParameter(jdbcUrl(connection), "connectTimeout")) {
            properties.putIfAbsent("connectTimeout", connectTimeoutPropertyValue(connection, connectTimeoutSecs));
        }
    }

    private static boolean isHive2Url(String url) {
        return urlMatchesPrefix(url, "jdbc:hive2:") || urlMatchesPrefix(url, WRAPPED_HIVE2_PREFIX);
    }

    private static boolean isHive2Connection(JsonNode connection) {
        String url = jdbcUrl(connection);
        if (isHive2Url(url)) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.contains("hive") || normalized.contains("inceptor") || normalized.contains("kyuubi");
    }

    private static String connectTimeoutPropertyValue(JsonNode connection, int connectTimeoutSecs) {
        if (usesMillisecondConnectTimeout(connection)) {
            return Integer.toString(connectTimeoutSecs * 1000);
        }
        return Integer.toString(connectTimeoutSecs);
    }

    private static boolean usesMillisecondConnectTimeout(JsonNode connection) {
        String url = jdbcUrl(connection);
        if (
            urlMatchesPrefix(url, "jdbc:mysql:") ||
            urlMatchesPrefix(url, "jdbc:mariadb:") ||
            urlMatchesPrefix(url, "jdbc:starrocks:") ||
            urlMatchesPrefix(url, "jdbc:doris:")
        ) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.equals("com.mysql.cj.jdbc.driver") ||
            normalized.equals("com.mysql.jdbc.driver") ||
            normalized.equals("org.mariadb.jdbc.driver");
    }

    private static boolean isPostgresConnection(JsonNode connection) {
        if (urlMatchesPrefix(jdbcUrl(connection), "jdbc:postgresql:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        return driverClass != null && driverClass.equalsIgnoreCase("org.postgresql.Driver");
    }

    private static boolean usesBitStringColumns(JsonNode connection) {
        String url = jdbcUrl(connection);
        for (String prefix : BIT_STRING_JDBC_URL_PREFIXES) {
            if (urlMatchesPrefix(url, prefix)) {
                return true;
            }
        }
        return false;
    }

    private static boolean usesFullPrecisionIntegers(JsonNode connection) {
        String url = jdbcUrl(connection);
        if (urlMatchesPrefix(url, "jdbc:cache:") || urlMatchesPrefix(url, "jdbc:iris:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        return "com.intersys.jdbc.CacheDriver".equals(driverClass)
            || "com.intersystems.jdbc.IRISDriver".equals(driverClass);
    }

    private static boolean isPrestoOrTrinoConnection(JsonNode connection) {
        String url = jdbcUrl(connection);
        if (urlMatchesPrefix(url, "jdbc:presto:") || urlMatchesPrefix(url, "jdbc:trino:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.equals("io.prestosql.jdbc.prestodriver") ||
            normalized.equals("com.facebook.presto.jdbc.prestodriver") ||
            normalized.equals("io.trino.jdbc.trinodriver");
    }

    private static void applyOracleProperties(JsonNode connection, Properties properties) {
        properties.putIfAbsent("oracle.net.disableOob", "true");
        properties.putIfAbsent("remarksReporting", "false");
        properties.putIfAbsent("restrictGetTables", "true");
        properties.putIfAbsent("includeSynonyms", "false");
        properties.putIfAbsent("oracle.jdbc.defaultRowPrefetch", "100");
        if (connection.path("sysdba").asBoolean(false)) {
            properties.putIfAbsent("internal_logon", "sysdba");
        }
    }

    private static ZoneId tdengineTimestampZone(JsonNode connection, Connection jdbcConnection) {
        String url = jdbcUrl(connection);
        if (
            !urlMatchesPrefix(url, "jdbc:taos:") &&
            !urlMatchesPrefix(url, "jdbc:taos-ws:") &&
            !urlMatchesPrefix(url, "jdbc:taos-rs:")
        ) {
            return null;
        }
        try (
            Statement statement = jdbcConnection.createStatement();
            ResultSet result = statement.executeQuery("SELECT timezone()")
        ) {
            return result.next() ? parseTdengineTimezone(result.getString(1)) : null;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    static ZoneId parseTdengineTimezone(String value) {
        if (value == null || value.isBlank()) {
            return null;
        }
        String name = value.trim().split("\\s+", 2)[0];
        try {
            return ZoneId.of(name);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static JsonNode executeQuery(
        JsonNode connection,
        String sql,
        String database,
        String schema,
        int maxRows,
        int fetchSize,
        int rowOffset,
        int timeoutSecs
    ) throws Exception {
        Connection conn = connectionState().nativeJobSession == null
            ? openConnection(connection) : connectionState().nativeJobSession.connection();
        return executeQueryOnConnection(connection, conn, sql, database, schema, maxRows, fetchSize, rowOffset, timeoutSecs);
    }

    private static boolean shouldRetryWithAdhocHint(SQLException error) {
        String msg = error == null ? null : error.getMessage();
        if (msg == null) {
            return false;
        }
        String lower = msg.toLowerCase(Locale.ROOT);
        return lower.contains("adhoc") || HIVE_ADHOC_ERROR_CODE_PATTERN.matcher(msg).find() || lower.contains("stream query");
    }

    private static boolean isPlainSelectStatement(String sql) {
        if (sql == null || sql.isBlank()) {
            return false;
        }
        // Only plain SELECT statements are retried with the hint. WITH ... SELECT is
        // excluded because the hint would be injected before the first SELECT inside
        // the CTE body instead of the outer query; DML and other statements are not
        // silently rewritten and re-executed.
        return "SELECT".equals(firstSqlKeyword(sql));
    }

    private static String injectAdhocHint(String sql) {
        if (sql == null) {
            return null;
        }
        String trimmed = sql.trim();
        if (trimmed.isEmpty() || trimmed.toLowerCase(Locale.ROOT).contains("adhoc")) {
            return trimmed;
        }
        String body = stripLeadingSqlComments(trimmed);
        if (!body.regionMatches(true, 0, "SELECT", 0, 6)) {
            return trimmed;
        }
        int bodyStart = trimmed.length() - body.length();
        return trimmed.substring(0, bodyStart) + body.replaceFirst("(?i)^SELECT\\s+", "SELECT /*+ adhoc */ ");
    }

    private static ExecutedStatement executeStatementForResultWithAdhocRetry(
        JsonNode connection,
        Statement statement,
        String sql,
        JdbcDriverQuirks quirks
    ) throws SQLException {
        try {
            if (isOracleConnection(connection) && isAnonymousOracleBlock(sql)
                && ORACLE_RETURN_RESULT.matcher(stripCommentsAndLiterals(sql, true)).find()) {
                // 匿名块可能先返回更新计数，沿用原语句读取第一个隐式游标，避免重复执行过程。
                boolean hasResult = statement.execute(sql);
                int count = hasResult ? -1 : statement.getUpdateCount();
                while (!hasResult) {
                    hasResult = statement.getMoreResults();
                    if (!hasResult && statement.getUpdateCount() == -1) return new ExecutedStatement(null, count);
                }
                return new ExecutedStatement(statement.getResultSet(), -1);
            }
            return executeStatementForResult(statement, sql, quirks);
        } catch (SQLException error) {
            if (isHive2RoutinesConnection(connection)
                && isPlainSelectStatement(sql)
                && shouldRetryWithAdhocHint(error)) {
                return executeStatementForResult(statement, injectAdhocHint(sql), quirks);
            }
            throw error;
        }
    }

    private static JsonNode executeQueryOnConnection(
        JsonNode connection,
        Connection conn,
        String sql,
        String database,
        String schema,
        int maxRows,
        int fetchSize,
        int rowOffset,
        int timeoutSecs
    ) throws Exception {
        long start = System.nanoTime();
        applyExecutionContext(connection, conn, database, schema);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        boolean preserveOracleDateTime = isOracleUrl(jdbcUrl(connection));
        ZoneId timestampZone = tdengineTimestampZone(connection, conn);
        boolean bitStringColumns = usesBitStringColumns(connection);
        boolean fullPrecisionIntegers = usesFullPrecisionIntegers(connection);
        Boolean deferredOceanbase = deferredLobMode(connection, conn);
        try (Statement statement = conn.createStatement()) {
            trackActiveStatement(statement);
            if (connectionState().closing) throw new SQLException("JDBC logical session is closed");
            applyStatementOptions(statement, maxRows, fetchSize, timeoutSecs, quirks);
            boolean nativeJob = connectionState().nativeJobSession != null;
            String trimmedSql = nativeJob ? sql : trimStatementSql(sql, isOracleUrl(jdbcUrl(connection)));
            String effectiveSql = nativeJob ? trimmedSql : rewritePhoenixSystemCatalogQuery(connection, conn, trimmedSql);
            ExecutedStatement executed;
            if (nativeJob) {
                boolean hasResult = statement.execute(effectiveSql);
                executed = new ExecutedStatement(hasResult ? statement.getResultSet() : null,
                    hasResult ? -1 : statement.getUpdateCount());
            } else {
                executed = executeStatementForResultWithAdhocRetry(connection, statement, effectiveSql, quirks);
            }
            ObjectNode result = MAPPER.createObjectNode();
            ArrayNode columns = MAPPER.createArrayNode();
            ArrayNode columnTypes = MAPPER.createArrayNode();
            ArrayNode rows = MAPPER.createArrayNode();
            ArrayNode largeCells = MAPPER.createArrayNode();
            boolean truncated = false;

            try (ResultSet rs = executed.resultSet()) {
                if (rs != null) {
                    ResultSetMetaData meta = rs.getMetaData();
                    int columnCount = meta.getColumnCount();
                    for (int i = 1; i <= columnCount; i++) {
                        String label = meta.getColumnLabel(i);
                        columns.add(label == null || label.isBlank() ? meta.getColumnName(i) : label);
                    }
                    columnTypes = columnTypeNames(meta, columnCount);
                    for (int skipped = 0; skipped < rowOffset && rs.next(); skipped++) {
                        // Caché/IRIS does not support SQL offset pagination; advance
                        // the forward-only JDBC cursor before collecting this page.
                    }
                    while (rs.next()) {
                        if (rows.size() >= maxRows) {
                            truncated = true;
                            break;
                        }
                        ResultRow row = readResultRow(rs, meta, preserveOracleDateTime, timestampZone, bitStringColumns, fullPrecisionIntegers, deferredOceanbase);
                        appendLargeCells(largeCells, row, rows.size());
                        rows.add(row.values());
                    }
                }
            }

            result.set("columns", columns);
            result.set("column_types", columnTypes);
            result.set("rows", rows);
            result.set("large_value_cells", largeCells);
            result.put("affected_rows", columns.isEmpty() ? Math.max(executed.updateCount(), 0) : 0);
            result.put("execution_time_ms", (System.nanoTime() - start) / 1_000_000);
            result.put("truncated", truncated);
            return result;
        }
    }

    private static void authorizeNativeJobRequest(JdbcConnectionState state, String method, JsonNode params,
                                                   JsonNode connection) throws SQLException {
        if (state.nativeJobSession != null) {
            state.nativeJobSession.authorize(method, params, nativeJobConnectionKey(connection));
        } else if (params.has("nativeJobOperationId") || params.has("nativeJobSessionToken")) {
            throw new NativeJobSession.ProtocolFailure("native_job_session_unavailable", true);
        } else if (NativeJobSession.isOpen(method)) {
            NativeJobSession.operationId(params);
            if (state.nativeLegacyJob != null || state.manualTransactionActive || !state.querySessions.isEmpty()
                || (state.sharedConnection != null && !isConnectionClosed(state.sharedConnection)
                    && !state.sharedConnection.getAutoCommit())) {
                throw new NativeJobSession.ProtocolFailure("native_job_session_busy", true);
            }
            if (state.sharedConnection != null && (!connectionKey(connection).equals(state.sharedConnectionKey)
                || !driverKey(connection).equals(registeredDriverKey))) {
                throw new NativeJobSession.ProtocolFailure("native_job_connection_changed", true);
            }
        }
    }

    private static String nativeJobConnectionKey(JsonNode connection) {
        return driverKey(connection) + "\n" + connectionKey(connection);
    }

    private static ObjectNode nativeJobSession(String method, JsonNode params, JsonNode connection) throws SQLException {
        JdbcConnectionState state = connectionState();
        if (NativeJobSession.isClose(method)) {
            if (state.nativeJobSession == null) {
                return NativeJobSession.failure(NativeJobSession.operationId(params), "unknown", "native_job_session_unavailable", null);
            }
            return state.nativeJobSession.close(params);
        }
        String operationId = NativeJobSession.operationId(params);
        if (state.nativeJobSession != null) return state.nativeJobSession.openedFor(operationId);
        NativeJobSession candidate = new NativeJobSession(params, nativeJobConnectionKey(connection));
        try {
            Connection owned = openConnection(connection);
            state.sharedConnection = null;
            state.sharedConnectionKey = "";
            state.nativeJobSession = candidate;
            candidate.open(owned);
        } catch (SQLException | RuntimeException | LinkageError error) {
            Connection owned = state.sharedConnection;
            state.sharedConnection = null;
            state.sharedConnectionKey = "";
            state.nativeJobSession = candidate;
            candidate.openFailed(owned, error);
        }
        return candidate.openedFor(operationId);
    }

    private static boolean nativeDisposalConfirmed(JdbcConnectionState state) {
        return (state.nativeLegacyJob == null || state.nativeLegacyJob.disposalConfirmed())
            && (state.nativeJobSession == null || state.nativeJobSession.disposalConfirmed());
    }

    private static ObjectNode nativeLegacyJob(String method, JsonNode params, JsonNode connection) throws SQLException {
        JdbcConnectionState state = connectionState();
        String operationId = params.path("operationId").asText();
        String key = connectionKey(connection);
        if (state.nativeLegacyJob != null && !key.equals(state.nativeLegacyJobConnectionKey)) {
            return NativeLegacyJobSession.failure(operationId, "unknown", "native_job_connection_changed", null);
        }
        if (NativeLegacyJobSession.isPrepare(method)) {
            NativeLegacyJobSession candidate;
            try {
                candidate = new NativeLegacyJobSession(params);
            } catch (NativeLegacyJobSession.InvalidRequest error) {
                return NativeLegacyJobSession.failure(operationId, "not_started", error.reason, null);
            }
            if (state.nativeLegacyJob != null) {
                return state.nativeLegacyJob.sameRequest(candidate) ? state.nativeLegacyJob.status(operationId)
                    : NativeLegacyJobSession.failure(operationId, "unknown", "native_job_operation_mismatch", null);
            }
            if (state.manualTransactionActive || !state.querySessions.isEmpty()
                || (state.sharedConnection != null && !isConnectionClosed(state.sharedConnection)
                    && !state.sharedConnection.getAutoCommit())) {
                return NativeLegacyJobSession.failure(operationId, "not_started", "native_job_session_busy", null);
            }
            try {
                Connection owned = openConnection(connection);
                // This dedicated logical session now owns the physical connection exclusively.
                state.sharedConnection = null;
                state.sharedConnectionKey = "";
                state.nativeLegacyJob = candidate;
                state.nativeLegacyJobConnectionKey = key;
                candidate.prepare(owned);
            } catch (SQLException | RuntimeException | LinkageError error) {
                state.nativeLegacyJob = candidate;
                state.nativeLegacyJobConnectionKey = key;
                candidate.openFailed(error);
            }
            return candidate.status(operationId);
        }
        if (state.nativeLegacyJob == null) {
            return NativeLegacyJobSession.failure(operationId, "unknown", "native_job_session_unavailable", null);
        }
        if ("legacyJobStatus".equals(method) || "legacy_job_status".equals(method)) return state.nativeLegacyJob.status(operationId);
        return state.nativeLegacyJob.finish(operationId, params.path("jobId").asText(),
            "commitLegacyJob".equals(method) || "commit_legacy_job".equals(method));
    }

    private static ObjectNode beginManualTransaction(JsonNode connection, String database, String schema)
        throws SQLException {
        if (connectionState().manualTransactionActive) {
            throw new SQLException("A manual transaction is already active");
        }
        Connection conn = openConnection(connection);
        DatabaseMetaData metadata = readMetadata(conn::getMetaData);
        Boolean supportsTransactions = metadata == null ? null : readMetadata(metadata::supportsTransactions);
        if (Boolean.FALSE.equals(supportsTransactions)) {
            throw new SQLFeatureNotSupportedException("This JDBC driver does not support transactions");
        }
        applyExecutionContext(connection, conn, database, schema);
        conn.setAutoCommit(false);
        connectionState().manualTransactionActive = true;
        return okResult();
    }

    private static JsonNode executeInManualTransaction(
        JsonNode connection,
        String sql,
        String database,
        String schema,
        int maxRows,
        int fetchSize,
        int rowOffset,
        int timeoutSecs
    ) throws Exception {
        Connection conn = activeManualTransactionConnection(connection);
        return executeQueryOnConnection(connection, conn, sql, database, schema, maxRows, fetchSize, rowOffset, timeoutSecs);
    }

    private static ObjectNode commitManualTransaction() throws SQLException {
        Connection conn = activeManualTransactionConnection(null);
        conn.commit();
        conn.setAutoCommit(true);
        connectionState().manualTransactionActive = false;
        return okResult();
    }

    private static ObjectNode rollbackManualTransaction() throws SQLException {
        Connection conn = activeManualTransactionConnection(null);
        conn.rollback();
        conn.setAutoCommit(true);
        connectionState().manualTransactionActive = false;
        return okResult();
    }

    private static Connection activeManualTransactionConnection(JsonNode connection) throws SQLException {
        JdbcConnectionState state = connectionState();
        if (!state.manualTransactionActive || state.sharedConnection == null || state.sharedConnection.isClosed()) {
            throw new SQLException("No manual transaction is active");
        }
        if (connection != null && !connectionKey(connection).equals(state.sharedConnectionKey)) {
            throw new SQLException("The manual transaction belongs to a different JDBC connection");
        }
        return state.sharedConnection;
    }

    private static ObjectNode okResult() {
        ObjectNode result = MAPPER.createObjectNode();
        result.put("ok", true);
        return result;
    }

    private record ExecutedStatement(ResultSet resultSet, int updateCount) {
    }

    private static final class QuerySession {
        private final String id;
        private final Statement statement;
        private final ResultSet resultSet;
        private final ResultSetMetaData meta;
        private final ArrayNode columns;
        /** 建会话时就取好：每页都去问 meta 的话，游标关掉之后行为按 JDBC 规范是未定义的。 */
        private final ArrayNode columnTypes;
        private final int maxRows;
        private final long startNanos;
        private final Connection connection;
        private final boolean restoreAutoCommit;
        private final boolean preserveOracleDateTime;
        private final ZoneId timestampZone;
        private final boolean bitStringColumns;
        private final boolean fullPrecisionIntegers;
        private final Boolean deferredOceanbase;
        private int rowsReturned;
        private ResultRow pendingRow;

        private QuerySession(
            String id,
            Statement statement,
            ResultSet resultSet,
            ResultSetMetaData meta,
            ArrayNode columns,
            ArrayNode columnTypes,
            int maxRows,
            long startNanos,
            Connection connection,
            boolean restoreAutoCommit,
            boolean preserveOracleDateTime,
            ZoneId timestampZone,
            boolean bitStringColumns,
            boolean fullPrecisionIntegers,
            Boolean deferredOceanbase
        ) {
            this.id = id;
            this.statement = statement;
            this.resultSet = resultSet;
            this.meta = meta;
            this.columns = columns;
            this.columnTypes = columnTypes;
            this.maxRows = Math.max(1, maxRows);
            this.startNanos = startNanos;
            this.connection = connection;
            this.restoreAutoCommit = restoreAutoCommit;
            this.preserveOracleDateTime = preserveOracleDateTime;
            this.timestampZone = timestampZone;
            this.bitStringColumns = bitStringColumns;
            this.fullPrecisionIntegers = fullPrecisionIntegers;
            this.deferredOceanbase = deferredOceanbase;
        }
    }

    private static JsonNode executeQueryPage(
        JsonNode connection,
        String sql,
        String database,
        String schema,
        int pageSize,
        int maxRows,
        int fetchSize,
        int timeoutSecs
    ) throws Exception {
        long start = System.nanoTime();
        Connection conn = openConnection(connection);
        applyExecutionContext(connection, conn, database, schema);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        boolean preserveOracleDateTime = isOracleUrl(jdbcUrl(connection));
        ZoneId timestampZone = tdengineTimestampZone(connection, conn);
        boolean bitStringColumns = usesBitStringColumns(connection);
        // DDL has no cursor to keep alive across pages, and wrapping it in the
        // paged transaction changes how PostgreSQL-compatible engines execute
        // it (see pagedQueryCannotReturnRows).
        boolean restoreAutoCommit = !pagedQueryCannotReturnRows(sql) && beginPagedQueryTransaction(connection, conn);
        Statement statement;
        boolean cleanupTransferred = false;
        try {
            statement = createPagedQueryStatement(conn);
            trackActiveStatement(statement);
        } catch (Exception | LinkageError error) {
            restorePagedQueryTransaction(conn, restoreAutoCommit);
            throw error;
        }
        try {
            if (connectionState().closing) throw new SQLException("JDBC logical session is closed");
            applyStatementOptions(statement, maxRows, fetchSize, timeoutSecs, quirks);
            String trimmedSql = trimStatementSql(sql, isOracleUrl(jdbcUrl(connection)));
            String effectiveSql = rewritePhoenixSystemCatalogQuery(connection, conn, trimmedSql);
            ExecutedStatement executed = executeStatementForResultWithAdhocRetry(connection, statement, effectiveSql, quirks);
            ResultSet rs = executed.resultSet();
            if (rs == null) {
                ObjectNode result = MAPPER.createObjectNode();
                result.set("columns", MAPPER.createArrayNode());
                result.set("column_types", MAPPER.createArrayNode());
                result.set("rows", MAPPER.createArrayNode());
                result.put("affected_rows", Math.max(executed.updateCount(), 0));
                result.put("execution_time_ms", (System.nanoTime() - start) / 1_000_000);
                result.put("truncated", false);
                result.putNull("session_id");
                result.put("has_more", false);
                statement.close();
                // No cursor survives this statement, so end the transaction by
                // committing: rollback here silently undid DDL/DML such as
                // DROP TABLE or CREATE TABLE AS while reporting success (#13644).
                cleanupTransferred = true;
                commitPagedQueryTransaction(conn, restoreAutoCommit);
                return result;
            }

            ResultSetMetaData meta = rs.getMetaData();
            ArrayNode columns = MAPPER.createArrayNode();
            int columnCount = meta.getColumnCount();
            for (int i = 1; i <= columnCount; i++) {
                String label = meta.getColumnLabel(i);
                columns.add(label == null || label.isBlank() ? meta.getColumnName(i) : label);
            }
            String sessionId = UUID.randomUUID().toString();
            QuerySession session = new QuerySession(
                sessionId,
                statement,
                rs,
                meta,
                columns,
                columnTypeNames(meta, columnCount),
                maxRows,
                start,
                conn,
                restoreAutoCommit,
                preserveOracleDateTime,
                timestampZone,
                bitStringColumns,
                usesFullPrecisionIntegers(connection),
                deferredLobMode(connection, conn)
            );
            connectionState().querySessions.put(sessionId, session);
            cleanupTransferred = true;
            return readQuerySessionPage(session, pageSize);
        } catch (Exception | LinkageError error) {
            // The registered cursor or commit handler already owns cleanup,
            // including rollback and restoring auto-commit on failure.
            if (cleanupTransferred) throw error;
            try {
                statement.close();
            } catch (Exception | LinkageError ignored) {
            }
            restorePagedQueryTransaction(conn, restoreAutoCommit);
            throw error;
        }
    }

    private static Statement createPagedQueryStatement(Connection connection) throws SQLException {
        try {
            return connection.createStatement(ResultSet.TYPE_FORWARD_ONLY, ResultSet.CONCUR_READ_ONLY);
        } catch (SQLFeatureNotSupportedException | UnsupportedOperationException | AbstractMethodError ignored) {
            return connection.createStatement();
        }
    }

    /**
     * Keywords for statements that never leave a result-set cursor behind.
     * The paged transaction exists only to keep a cursor readable across pages;
     * for these statements it changes engine semantics instead of adding value
     * (issue #14243: PostgreSQL-compatible engines may commit a `CREATE TABLE AS`
     * on their own while the selected rows stay inside the transaction, so the
     * client sees 42P07 on a retry and an empty table is left behind). Running
     * them in auto-commit matches psql and DBeaver.
     */
    private static final Set<String> NO_RESULT_SET_KEYWORDS = Set.of(
        "ALTER",
        "ANALYZE",
        "CLUSTER",
        "COMMENT",
        "CREATE",
        "DROP",
        "GRANT",
        "REINDEX",
        "REFRESH",
        "REVOKE",
        "TRUNCATE",
        "VACUUM"
    );

    private static boolean pagedQueryCannotReturnRows(String sql) {
        return NO_RESULT_SET_KEYWORDS.contains(firstSqlKeyword(sql));
    }

    private static boolean beginPagedQueryTransaction(JsonNode connectionConfig, Connection connection)
        throws SQLException {
        if (!isPostgresConnection(connectionConfig) || !connection.getAutoCommit()) {
            return false;
        }
        connection.setAutoCommit(false);
        return true;
    }

    private static void restorePagedQueryTransaction(Connection connection, boolean restoreAutoCommit) {
        if (!restoreAutoCommit) {
            return;
        }
        try {
            connection.rollback();
        } catch (SQLException | RuntimeException | LinkageError ignored) {
        }
        try {
            connection.setAutoCommit(true);
        } catch (SQLException | RuntimeException | LinkageError ignored) {
        }
    }

    /**
     * Ends the transaction begun by {@link #beginPagedQueryTransaction} after a
     * statement completed without leaving a cursor behind, or after a paged
     * cursor was fully drained. The statement's effects are the user's intent,
     * so the transaction is committed, not rolled back: a rolled-back DROP
     * TABLE or CREATE TABLE AS silently vanished while DBX reported success
     * (#13644). Only the caller that flipped auto-commit off owns the
     * transaction; manual transactions end through their own commit/rollback
     * entry points.
     *
     * <p>A failed commit is rethrown after a best-effort connection restore:
     * a deferred constraint failure or a connection dropped during commit must
     * reach the caller as an error, not as a success whose effects vanish.
     * Secondary failures while clearing the broken transaction are ignored so
     * the original commit error is what surfaces.
     */
    private static void commitPagedQueryTransaction(Connection connection, boolean ownedTransaction) throws SQLException {
        if (!ownedTransaction) {
            return;
        }
        try {
            connection.commit();
        } catch (SQLException | RuntimeException | Error error) {
            restorePagedQueryTransaction(connection, true);
            throw error;
        }
        try {
            connection.setAutoCommit(true);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static JsonNode fetchQueryPage(String sessionId, int pageSize) throws SQLException {
        QuerySession session = connectionState().querySessions.get(sessionId);
        if (session == null) {
            throw new IllegalArgumentException("Unknown query session: " + sessionId);
        }
        return readQuerySessionPage(session, pageSize);
    }

    private static JsonNode readQuerySessionPage(QuerySession session, int pageSize) throws SQLException {
        int effectivePageSize = Math.max(1, pageSize);
        ArrayNode rows = MAPPER.createArrayNode();
        ArrayNode largeCells = MAPPER.createArrayNode();
        boolean truncated = false;

        try {
        trackActiveStatement(session.statement);
        if (connectionState().closing) throw new SQLException("JDBC logical session is closed");
        while (rows.size() < effectivePageSize && session.rowsReturned < session.maxRows) {
            ResultRow row;
            if (session.pendingRow != null) {
                row = session.pendingRow;
                session.pendingRow = null;
            } else {
                if (!session.resultSet.next()) {
                    closeQuerySession(session.id);
                    return queryPageResult(session, rows, largeCells, false, false);
                }
                row = readResultRow(session.resultSet, session.meta, session.preserveOracleDateTime, session.timestampZone, session.bitStringColumns, session.fullPrecisionIntegers, session.deferredOceanbase);
            }
            appendLargeCells(largeCells, row, rows.size());
            rows.add(row.values());
            session.rowsReturned++;
        }

        if (session.rowsReturned >= session.maxRows) {
            truncated = session.pendingRow != null || session.resultSet.next();
            closeQuerySession(session.id);
            return queryPageResult(session, rows, largeCells, truncated, false);
        }

        boolean hasMore = session.resultSet.next();
        if (!hasMore) {
            closeQuerySession(session.id);
            return queryPageResult(session, rows, largeCells, false, false);
        }

        session.pendingRow = readResultRow(session.resultSet, session.meta, session.preserveOracleDateTime, session.timestampZone, session.bitStringColumns, session.fullPrecisionIntegers, session.deferredOceanbase);
        return queryPageResult(session, rows, largeCells, false, true);
        } catch (SQLException | RuntimeException | LinkageError error) {
            for (JsonNode cell : largeCells) connectionState().largeValues.release(cell.path("value_ref").asText());
            discardQuerySession(session.id);
            throw error;
        }
    }

    private static ObjectNode queryPageResult(QuerySession session, ArrayNode rows, ArrayNode largeCells, boolean truncated, boolean hasMore) {
        ObjectNode result = MAPPER.createObjectNode();
        result.set("columns", session.columns.deepCopy());
        result.set("column_types", session.columnTypes.deepCopy());
        result.set("rows", rows);
        result.set("large_value_cells", largeCells);
        result.put("affected_rows", 0);
        result.put("execution_time_ms", (System.nanoTime() - session.startNanos) / 1_000_000);
        result.put("truncated", truncated);
        if (hasMore) {
            result.put("session_id", session.id);
        } else {
            result.putNull("session_id");
        }
        result.put("has_more", hasMore);
        return result;
    }

    private static ObjectNode closeQuerySessionResult(String sessionId) throws SQLException {
        ObjectNode result = MAPPER.createObjectNode();
        result.put("ok", closeQuerySession(sessionId));
        return result;
    }

    /**
     * Success-path close: the cursor completed or the caller explicitly closed
     * it, so the paging transaction ends by committing. JDBC reports -1 as the
     * update count whenever the current result is a result set -- including
     * INSERT ... RETURNING -- so effects cannot be classified from the driver;
     * committing every completed statement is what keeps returned rows durable
     * (#13644). A commit failure propagates ({@link #commitPagedQueryTransaction})
     * instead of reporting the session as closed-ok.
     */
    private static boolean closeQuerySession(String sessionId) throws SQLException {
        QuerySession session = connectionState().querySessions.remove(sessionId);
        if (session == null) {
            return false;
        }
        LinkageError closeError = closeQuerySessionResources(session);
        if (closeError != null) {
            restorePagedQueryTransaction(session.connection, session.restoreAutoCommit);
            throw closeError;
        }
        commitPagedQueryTransaction(session.connection, session.restoreAutoCommit);
        return true;
    }

    /**
     * Error-path cleanup: a page failed or was cancelled, so an owned paging
     * transaction ends with a rollback and never commits, and the cleanup does
     * not mask the original error with a commit failure.
     */
    private static void discardQuerySession(String sessionId) {
        QuerySession session = connectionState().querySessions.remove(sessionId);
        if (session == null) {
            return;
        }
        closeQuerySessionResources(session);
        restorePagedQueryTransaction(session.connection, session.restoreAutoCommit);
    }

    private static LinkageError closeQuerySessionResources(QuerySession session) {
        if (session.pendingRow != null) releaseRowValues(session.pendingRow);
        LinkageError closeError = null;
        try {
            session.resultSet.close();
        } catch (LinkageError error) {
            closeError = error;
        } catch (Exception ignored) {
        }
        try {
            session.statement.close();
        } catch (LinkageError error) {
            if (closeError == null) {
                closeError = error;
            } else if (closeError != error) {
                closeError.addSuppressed(error);
            }
        } catch (Exception ignored) {
        }
        return closeError;
    }

    private static void closeAllQuerySessions() {
        List<String> sessionIds = new ArrayList<>(connectionState().querySessions.keySet());
        for (String sessionId : sessionIds) {
            try {
                closeQuerySession(sessionId);
            } catch (SQLException ignored) {
            }
        }
    }

    private static Boolean deferredLobMode(JsonNode config, Connection connection) throws SQLException {
        if (!connectionState().deferLobs) return null;
        String url = jdbcUrl(config);
        if (isOracleUrl(url)) return false;
        if (!urlMatchesPrefix(url, "jdbc:oceanbase:")) return null;
        try {
            var protocolMethod = connection.getClass().getMethod("getProtocol");
            Object protocol = protocolMethod.invoke(connection);
            boolean oracle = (boolean) protocolMethod.getReturnType().getMethod("isOracleMode").invoke(protocol);
            return oracle ? Boolean.TRUE : null;
        } catch (ReflectiveOperationException error) {
            throw new SQLException("Cannot verify OceanBase LOB mode", error);
        }
    }

    private record ResultRow(ArrayNode values, ArrayNode largeCells) {}

    private static ResultRow readResultRow(ResultSet rs, ResultSetMetaData meta, boolean preserveOracleDateTime,
        ZoneId timestampZone, boolean bitStringColumns, boolean fullPrecisionIntegers, Boolean oceanbase) throws SQLException {
        if (oceanbase == null) return new ResultRow(readRow(rs, meta, preserveOracleDateTime, timestampZone, bitStringColumns, fullPrecisionIntegers), MAPPER.createArrayNode());
        ArrayNode row = MAPPER.createArrayNode();
        ArrayNode cells = MAPPER.createArrayNode();
        DeferredLobValues values = connectionState().largeValues;
        Set<String> checkpoint = values.checkpoint();
        try {
            for (int i = 1; i <= meta.getColumnCount(); i++) {
                int type = meta.getColumnType(i);
                if (type == Types.CLOB || type == Types.BLOB) {
                    Object locator = type == Types.BLOB ? rs.getBlob(i) : rs.getClob(i);
                    DeferredLobValues.Preview preview = values.capture(connectionState().sharedConnection, locator, oceanbase);
                    row.add(preview.text());
                    if (preview.ref() != null) cells.add(MAPPER.createObjectNode()
                        .put("column_index", i - 1).put("original_bytes", preview.originalBytes()).put("value_ref", preview.ref()));
                } else {
                    row.add(MAPPER.valueToTree(readValue(rs, meta, i, preserveOracleDateTime, timestampZone, bitStringColumns, fullPrecisionIntegers)));
                }
            }
            return new ResultRow(row, cells);
        } catch (SQLException error) {
            values.releaseSince(checkpoint);
            throw error;
        }
    }

    private static void appendLargeCells(ArrayNode cells, ResultRow row, int rowIndex) {
        for (JsonNode cell : row.largeCells()) {
            ObjectNode target = cell.deepCopy();
            target.put("row_index", rowIndex);
            cells.add(target);
        }
    }

    private static void releaseRowValues(ResultRow row) {
        for (JsonNode cell : row.largeCells()) connectionState().largeValues.release(cell.path("value_ref").asText());
    }

    private static ArrayNode readRow(
        ResultSet rs,
        ResultSetMetaData meta,
        boolean preserveOracleDateTime,
        ZoneId timestampZone,
        boolean bitStringColumns,
        boolean fullPrecisionIntegers
    ) throws SQLException {
        ArrayNode row = MAPPER.createArrayNode();
        for (int i = 1; i <= meta.getColumnCount(); i++) {
            row.add(MAPPER.valueToTree(readValue(rs, meta, i, preserveOracleDateTime, timestampZone, bitStringColumns, fullPrecisionIntegers)));
        }
        return row;
    }

    private static ExecutedStatement executeStatementForResult(
        Statement statement,
        String sql,
        JdbcDriverQuirks quirks
    ) throws SQLException {
        if (quirks.preferExecuteQueryForResultSetSql() && looksLikeResultSetSql(sql)) {
            return new ExecutedStatement(statement.executeQuery(sql), -1);
        }
        boolean hasResultSet = statement.execute(sql);
        int updateCount = hasResultSet ? -1 : statement.getUpdateCount();
        ResultSet rs = hasResultSet ? statement.getResultSet() : null;
        if (rs == null && shouldRetryWithExecuteQuery(sql, hasResultSet, updateCount)) {
            rs = statement.executeQuery(sql);
        }
        return new ExecutedStatement(rs, updateCount);
    }

    private static boolean shouldRetryWithExecuteQuery(String sql, boolean hasResultSet, int updateCount) {
        if (hasResultSet) {
            return true;
        }
        return updateCount < 0 && looksLikeResultSetSql(sql);
    }

    static boolean looksLikeResultSetSql(String sql) {
        String keyword = firstSqlKeyword(sql);
        return switch (keyword) {
            case "SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "VALUES", "TABLE", "PRAGMA" -> true;
            default -> false;
        };
    }

    private static String firstSqlKeyword(String sql) {
        String text = stripLeadingSqlComments(sql).trim();
        int end = 0;
        while (end < text.length() && Character.isLetter(text.charAt(end))) {
            end++;
        }
        return text.substring(0, end).toUpperCase(Locale.ROOT);
    }

    private static String stripLeadingSqlComments(String sql) {
        String text = sql.trim();
        boolean changed;
        do {
            changed = false;
            if (text.startsWith("--")) {
                int lineEnd = text.indexOf('\n');
                if (lineEnd < 0) {
                    return "";
                }
                text = text.substring(lineEnd + 1).trim();
                changed = true;
            } else if (text.startsWith("/*")) {
                int commentEnd = text.indexOf("*/", 2);
                if (commentEnd < 0) {
                    return "";
                }
                text = text.substring(commentEnd + 2).trim();
                changed = true;
            }
        } while (changed);
        return text;
    }

    /**
     * Get DM execution plan using DmdbConnection.getExplainInfo() via reflection.
     *
     * Two modes:
     *   mode="explain" (default) — dmConn.getExplainInfo(sqlStr) — direct plan, no execution
     *   mode="autotrace"         — execute SQL, then dmConn.getExplainInfo(stmt) — actual stats
     *
     * Falls back to standard EXPLAIN if DM driver is not available.
     */
    private static JsonNode getExplainInfo(
        JsonNode connection,
        String sql,
        String database,
        String schema,
        int timeoutSecs,
        String mode
    ) throws Exception {
        Connection conn = openConnection(connection);
        applyExecutionContext(connection, conn, database, schema);

        boolean autotrace = "autotrace".equalsIgnoreCase(mode);
        String planText = null;
        String dmMethod = null;

        if (!autotrace && isOracleConnection(connection)) {
            planText = getOracleExplainInfo(conn, sql, timeoutSecs);
            dmMethod = "oracle-plan-table";
        }

        if (autotrace) {
            if (!isSafeAutotraceSql(sql)) {
                throw new IllegalArgumentException("unsafe");
            }
            // ── Autotrace mode: execute SQL first, then getExplainInfo(stmt) ──
            boolean monitorEnabled = false;
            try (Statement s = conn.createStatement()) {
                s.execute("SF_SET_SESSION_PARA_VALUE('MONITOR_SQL_EXEC', 1)");
                monitorEnabled = true;
            } catch (Exception ignored) {}

            try {
                try (Statement stmt = conn.createStatement()) {
                    applyQueryTimeout(stmt, timeoutSecs);
                    boolean hasResultSet = stmt.execute(trimStatementSql(sql));
                    if (hasResultSet) {
                        try (ResultSet rs = stmt.getResultSet()) {
                            while (rs.next()) { /* consume */ }
                        }
                    }

                    // Try DM getExplainInfo(Statement)
                    try {
                        Class<?> dmConnClass = Class.forName("dm.jdbc.driver.DmdbConnection");
                        if (dmConnClass.isInstance(conn)) {
                            Method m = dmConnClass.getMethod("getExplainInfo", Statement.class);
                            planText = (String) m.invoke(dmConnClass.cast(conn), stmt);
                            dmMethod = "getExplainInfo(stmt)";
                        }
                    } catch (ClassNotFoundException | NoSuchMethodException e) {
                        // Not DM or DM driver version doesn't support it
                    }
                }
            } finally {
                if (monitorEnabled) {
                    try (Statement s = conn.createStatement()) {
                        s.execute("SF_SET_SESSION_PARA_VALUE('MONITOR_SQL_EXEC', 0)");
                    } catch (Exception ignored) {}
                }
            }
        } else if (planText == null) {
            // ── Explain mode: direct plan via getExplainInfo(sqlStr), no execution ──
            try {
                Class<?> dmConnClass = Class.forName("dm.jdbc.driver.DmdbConnection");
                if (dmConnClass.isInstance(conn)) {
                    Method m = dmConnClass.getMethod("getExplainInfo", String.class);
                    planText = (String) m.invoke(dmConnClass.cast(conn), sql);
                    dmMethod = "getExplainInfo(sql)";
                }
            } catch (ClassNotFoundException | NoSuchMethodException e) {
                // Not DM or DM driver version doesn't support it
            }
        }

        // Fallback: if DM method didn't work, try standard EXPLAIN
        if (planText == null || planText.trim().isEmpty()) {
            try (Statement explainStmt = conn.createStatement();
                 ResultSet rs = explainStmt.executeQuery("EXPLAIN " + sql)) {
                StringBuilder sb = new StringBuilder();
                while (rs.next()) {
                    sb.append(rs.getString(1)).append("\n");
                }
                planText = sb.toString().trim();
            }
            dmMethod = "explain(sql)";
        }

        ObjectNode result = MAPPER.createObjectNode();
        result.put("ok", true);
        result.put("plan", planText != null ? planText : "");
        result.put("has_actual_stats", "getExplainInfo(stmt)".equals(dmMethod));
        result.put("mode", autotrace ? "autotrace" : "explain");
        return result;
    }

    private static boolean isOracleConnection(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        return url != null && url.regionMatches(true, 0, "jdbc:oracle:", 0, "jdbc:oracle:".length());
    }

    private static String getOracleExplainInfo(Connection connection, String sql, int timeoutSecs) throws SQLException {
        String statementId = "DBX_" + UUID.randomUUID().toString().replace("-", "").substring(0, 26);
        String statementSql = trimStatementSql(sql);
        StringBuilder plan = new StringBuilder();
        // EXPLAIN PLAN and DBMS_XPLAN.DISPLAY are two separately autocommitted statements. A
        // schema that ships its own PLAN_TABLE as GLOBAL TEMPORARY TABLE ... ON COMMIT DELETE
        // ROWS loses the plan rows at the commit in between, so DISPLAY answers with
        // "cannot fetch plan for statement_id '...'". Run both inside one transaction to keep
        // the rows written by EXPLAIN PLAN visible for the read.
        //
        // The read must also name the same table Oracle wrote to. EXPLAIN PLAN resolves its plan
        // table in the session user's schema, while a bare 'PLAN_TABLE' inside DBMS_XPLAN.DISPLAY
        // resolves in CURRENT_SCHEMA — and DBX switches CURRENT_SCHEMA whenever a connection
        // browses another schema. Without the explicit name the write and the read can land on
        // two different objects, which is the other way "cannot fetch plan for statement_id"
        // shows up.
        String planTable = oracleExplainPlanTable(connection);
        String displayTable = planTable == null ? "PLAN_TABLE" : planTable;
        boolean explainTransaction = beginOracleExplainTransaction(connection);
        try {
            try (PreparedStatement explain = connection.prepareStatement(
                "EXPLAIN PLAN SET STATEMENT_ID = '" + statementId + "' FOR " + statementSql
            )) {
                applyQueryTimeout(explain, timeoutSecs);
                nullBindExplainParameters(explain, statementSql);
                explain.execute();
            }
            try (PreparedStatement read = connection.prepareStatement(
                "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY('" + displayTable + "', ?, 'TYPICAL +PREDICATE'))"
            )) {
                applyQueryTimeout(read, timeoutSecs);
                read.setString(1, statementId);
                try (ResultSet rows = read.executeQuery()) {
                    while (rows.next()) {
                        if (plan.length() > 0) plan.append('\n');
                        plan.append(rows.getString(1));
                    }
                }
            }
            return plan.toString();
        } finally {
            try (PreparedStatement cleanup = connection.prepareStatement(
                "DELETE FROM " + displayTable + " WHERE STATEMENT_ID = ?"
            )) {
                applyQueryTimeout(cleanup, timeoutSecs);
                cleanup.setString(1, statementId);
                cleanup.executeUpdate();
            } catch (SQLException ignored) {}
            endOracleExplainTransaction(connection, explainTransaction);
        }
    }

    /**
     * Explicitly qualified name of the plan table that EXPLAIN PLAN resolves for this session:
     * the session user's own object named PLAN_TABLE when it exists, otherwise the table behind the
     * PUBLIC synonym (usually SYS.PLAN_TABLE$). Passing that name to DBMS_XPLAN.DISPLAY keeps the
     * read on the table Oracle wrote to even when CURRENT_SCHEMA points at another schema. Returns
     * null when neither can be resolved, so callers fall back to the unqualified name.
     */
    private static String oracleExplainPlanTable(Connection connection) {
        String sql = "SELECT"
            + " (SELECT OWNER || '.' || OBJECT_NAME FROM ALL_OBJECTS"
            + " WHERE OWNER = USER AND OBJECT_NAME = 'PLAN_TABLE' AND ROWNUM = 1),"
            + " (SELECT TABLE_OWNER || '.' || TABLE_NAME FROM ALL_SYNONYMS"
            + " WHERE OWNER = 'PUBLIC' AND SYNONYM_NAME = 'PLAN_TABLE' AND ROWNUM = 1)"
            + " FROM DUAL";
        try (PreparedStatement probe = connection.prepareStatement(sql);
             ResultSet rows = probe.executeQuery()) {
            if (!rows.next()) {
                return null;
            }
            String sessionPlanTable = rows.getString(1);
            if (sessionPlanTable != null && !sessionPlanTable.isBlank()) {
                return sessionPlanTable;
            }
            String publicPlanTable = rows.getString(2);
            if (publicPlanTable != null && !publicPlanTable.isBlank()) {
                return publicPlanTable;
            }
            return null;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    /**
     * Oracle JDBC commits each statement in auto-commit mode, which is exactly what discards
     * plan rows held by a session plan table created as ON COMMIT DELETE ROWS. Switch the
     * connection into a short-lived transaction so EXPLAIN PLAN and the DBMS_XPLAN read share
     * one commit point. Skipped when the shared connection is already inside a manual
     * transaction or holds an open query session, and when the driver cannot toggle
     * auto-commit at all.
     */
    private static boolean beginOracleExplainTransaction(Connection connection) {
        try {
            if (
                !connection.getAutoCommit()
                    || connectionState().manualTransactionActive
                    || hasActiveQuerySession(connection)
            ) {
                return false;
            }
            connection.setAutoCommit(false);
            return true;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return false;
        }
    }

    private static void endOracleExplainTransaction(Connection connection, boolean explainTransaction) {
        if (!explainTransaction) {
            return;
        }
        try {
            // Commit instead of rollback so the plan-row cleanup above is not undone.
            connection.commit();
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
        try {
            connection.setAutoCommit(true);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    /**
     * SQL passed to EXPLAIN PLAN may legitimately contain Oracle bind markers
     * (":1", ":name", or "?") that aren't meant to be executed with real
     * values — e.g. statements copied from V$SQL/AWR reports. A PreparedStatement
     * still requires every marker to be bound before execute(), or Oracle throws
     * "ORA-17041: Missing IN or OUT parameter". The plan doesn't depend on the
     * actual bind values, so null them all out.
     */
    private static void nullBindExplainParameters(PreparedStatement statement, String sql) throws SQLException {
        int parameterCount = -1;
        try {
            ParameterMetaData metadata = statement.getParameterMetaData();
            if (metadata != null) {
                parameterCount = metadata.getParameterCount();
            }
        } catch (SQLException ignored) {
        }
        if (parameterCount < 0) {
            parameterCount = oracleExplainBindMarkerCount(sql);
        }
        for (int index = 1; index <= parameterCount; index++) {
            statement.setNull(index, Types.VARCHAR);
        }
    }

    private static int oracleExplainBindMarkerCount(String sql) {
        int count = 0;
        for (int index = 0; index < sql.length(); index++) {
            char ch = sql.charAt(index);
            if (ch == '\'') {
                index = skipSingleQuotedSql(sql, index);
            } else if (ch == '"') {
                index = skipDoubleQuotedSql(sql, index);
            } else if (ch == 'q' || ch == 'Q') {
                int end = skipOracleAlternativeQuotedSql(sql, index);
                if (end != index) {
                    index = end;
                }
            } else if (ch == '-' && index + 1 < sql.length() && sql.charAt(index + 1) == '-') {
                index = skipLineCommentSql(sql, index);
            } else if (ch == '/' && index + 1 < sql.length() && sql.charAt(index + 1) == '*') {
                index = skipBlockCommentSql(sql, index);
            } else if (ch == '?') {
                count++;
            } else if (ch == ':') {
                int end = oracleBindMarkerEnd(sql, index);
                if (end > index) {
                    count++;
                    index = end - 1;
                }
            }
        }
        return count;
    }

    private static int oracleBindMarkerEnd(String sql, int index) {
        if (index + 1 >= sql.length() || (index > 0 && sql.charAt(index - 1) == ':')) {
            return index;
        }
        char next = sql.charAt(index + 1);
        int end = index + 2;
        if (next >= '0' && next <= '9') {
            while (end < sql.length() && sql.charAt(end) >= '0' && sql.charAt(end) <= '9') {
                end++;
            }
            return end;
        }
        if (!isOracleIdentifierStart(next)) {
            return index;
        }
        while (end < sql.length() && isOracleIdentifierPart(sql.charAt(end))) {
            end++;
        }
        return end;
    }

    private static boolean isOracleIdentifierStart(char ch) {
        return (ch >= 'a' && ch <= 'z')
            || (ch >= 'A' && ch <= 'Z')
            || ch == '_'
            || ch == '$'
            || ch == '#';
    }

    private static boolean isOracleIdentifierPart(char ch) {
        return isOracleIdentifierStart(ch) || (ch >= '0' && ch <= '9');
    }

    private static int skipSingleQuotedSql(String sql, int index) {
        for (int current = index + 1; current < sql.length(); current++) {
            if (sql.charAt(current) != '\'') {
                continue;
            }
            if (current + 1 < sql.length() && sql.charAt(current + 1) == '\'') {
                current++;
                continue;
            }
            return current;
        }
        return sql.length() - 1;
    }

    private static int skipDoubleQuotedSql(String sql, int index) {
        for (int current = index + 1; current < sql.length(); current++) {
            if (sql.charAt(current) != '"') {
                continue;
            }
            if (current + 1 < sql.length() && sql.charAt(current + 1) == '"') {
                current++;
                continue;
            }
            return current;
        }
        return sql.length() - 1;
    }

    private static int skipOracleAlternativeQuotedSql(String sql, int index) {
        if (index + 2 >= sql.length() || sql.charAt(index + 1) != '\'') {
            return index;
        }
        char open = sql.charAt(index + 2);
        char close = switch (open) {
            case '[' -> ']';
            case '{' -> '}';
            case '(' -> ')';
            case '<' -> '>';
            default -> open;
        };
        for (int current = index + 3; current + 1 < sql.length(); current++) {
            if (sql.charAt(current) == close && sql.charAt(current + 1) == '\'') {
                return current + 1;
            }
        }
        return sql.length() - 1;
    }

    private static int skipLineCommentSql(String sql, int index) {
        for (int current = index; current < sql.length(); current++) {
            char ch = sql.charAt(current);
            if (ch == '\n' || ch == '\r') {
                return current;
            }
        }
        return sql.length() - 1;
    }

    private static int skipBlockCommentSql(String sql, int index) {
        int end = sql.indexOf("*/", index + 2);
        return end < 0 ? sql.length() - 1 : end + 1;
    }

    private static void applyQueryTimeout(Statement statement, int timeoutSecs) throws SQLException {
        if (timeoutSecs < 0) return;
        try {
            statement.setQueryTimeout(timeoutSecs);
        } catch (SQLFeatureNotSupportedException | UnsupportedOperationException ignored) {
        } catch (SQLException error) {
            // Some drivers report an optional JDBC feature through a plain SQLException.
            String state = error.getSQLState();
            if (state != null && state.startsWith("0A")) return;
            String message = error.getMessage();
            if (message != null && message.toLowerCase(Locale.ROOT).contains("unsupported feature - setquerytimeout()")) return;
            throw error;
        }
    }

    private static void applyStatementOptions(
        Statement statement,
        int maxRows,
        int fetchSize,
        int timeoutSecs,
        JdbcDriverQuirks quirks
    )
        throws SQLException {
        if (quirks.statementMaxRowsMode() == StatementMaxRowsMode.APPLY_STATEMENT_MAX_ROWS) {
            statement.setMaxRows((int) Math.min(Integer.MAX_VALUE, (long) maxRows + 1L));
        }
        if (fetchSize > 0) {
            try {
                statement.setFetchSize(fetchSize);
            } catch (SQLFeatureNotSupportedException | UnsupportedOperationException ignored) {
            }
        }
        applyQueryTimeout(statement, timeoutSecs);
    }

    private static String trimStatementSql(String sql) {
        return sql == null ? "" : sql.trim().replaceFirst(";\\s*$", "");
    }

    static String trimStatementSql(String sql, boolean oracle) {
        if (!oracle) {
            return trimStatementSql(sql);
        }
        String trimmed = stripTrailingOracleSlashDelimiter(sql == null ? "" : sql.trim());
        return isOraclePlSqlBlock(trimmed) ? trimmed : trimStatementSql(trimmed);
    }

    private static String stripTrailingOracleSlashDelimiter(String sql) {
        if (!sql.endsWith("/")) {
            return sql;
        }
        int slash = sql.length() - 1;
        int lineStart = sql.lastIndexOf('\n', slash - 1) + 1;
        if (!sql.substring(lineStart, slash).isBlank()) {
            return sql;
        }
        String beforeSlash = sql.substring(0, lineStart).trim();
        // A standalone `/` line is the SQL*Plus command that runs a PL/SQL unit; the
        // driver needs only the unit itself.
        return isOraclePlSqlBlock(beforeSlash) ? beforeSlash : sql;
    }

    private static boolean isAnonymousOracleBlock(String sql) {
        String keyword = firstSqlKeyword(sql);
        return "BEGIN".equals(keyword) || "DECLARE".equals(keyword);
    }

    private static boolean isOraclePlSqlBlock(String sql) {
        if (!ORACLE_PLSQL_BLOCK_START.matcher(stripLeadingSqlComments(sql)).find()) {
            return false;
        }
        if (ORACLE_PLSQL_BLOCK_END.matcher(sql).find()) {
            return true;
        }
        Matcher named = ORACLE_NAMED_PLSQL_BLOCK_END.matcher(sql);
        if (!named.find()) {
            return false;
        }
        String label = named.group(1).toUpperCase(Locale.ROOT);
        return !label.equals("IF") && !label.equals("LOOP") && !label.equals("CASE");
    }

    private static boolean isSafeAutotraceSql(String sql) {
        String stripped = stripCommentsAndLiterals(trimStatementSql(sql));
        if (stripped.isBlank()) {
            return false;
        }
        String[] statements = stripped.split(";", -1);
        for (int i = 1; i < statements.length; i++) {
            if (!statements[i].isBlank()) {
                return false;
            }
        }
        String lower = statements[0].stripLeading().toLowerCase(Locale.ROOT);
        boolean readOnly = lower.equals("select")
            || lower.startsWith("select ")
            || lower.startsWith("select\n")
            || lower.equals("with")
            || lower.startsWith("with ")
            || lower.startsWith("with\n")
            || lower.equals("table")
            || lower.startsWith("table ")
            || lower.startsWith("table\n")
            || lower.equals("values")
            || lower.startsWith("values ")
            || lower.startsWith("values\n");
        if (!readOnly) {
            return false;
        }
        for (String keyword : new String[] {"drop", "delete", "truncate", "alter", "update", "merge", "replace", "insert", "create"}) {
            if (containsWord(lower, keyword)) {
                return false;
            }
        }
        return true;
    }

    private static boolean containsWord(String source, String word) {
        int index = source.indexOf(word);
        while (index >= 0) {
            boolean before = index == 0 || !isIdentifierChar(source.charAt(index - 1));
            int afterIndex = index + word.length();
            boolean after = afterIndex >= source.length() || !isIdentifierChar(source.charAt(afterIndex));
            if (before && after) {
                return true;
            }
            index = source.indexOf(word, index + 1);
        }
        return false;
    }

    private static boolean isIdentifierChar(char ch) {
        return Character.isLetterOrDigit(ch) || ch == '_';
    }

    private static String stripCommentsAndLiterals(String sql) {
        return stripCommentsAndLiterals(sql, false);
    }

    private static String stripCommentsAndLiterals(String sql, boolean oracle) {
        StringBuilder output = new StringBuilder(sql.length());
        boolean inLineComment = false;
        boolean inBlockComment = false;
        boolean inSingleQuote = false;
        boolean inDoubleQuote = false;

        for (int i = 0; i < sql.length(); i++) {
            char ch = sql.charAt(i);
            char next = i + 1 < sql.length() ? sql.charAt(i + 1) : '\0';

            if (inLineComment) {
                if (ch == '\n') {
                    inLineComment = false;
                    output.append(' ');
                }
                continue;
            }
            if (inBlockComment) {
                if (ch == '*' && next == '/') {
                    i++;
                    inBlockComment = false;
                    output.append(' ');
                }
                continue;
            }
            if (inSingleQuote) {
                if (ch == '\'' && next == '\'') {
                    i++;
                } else if (ch == '\'') {
                    inSingleQuote = false;
                }
                output.append(' ');
                continue;
            }
            if (inDoubleQuote) {
                if (ch == '"' && next == '"') {
                    i++;
                } else if (ch == '"') {
                    inDoubleQuote = false;
                }
                output.append(' ');
                continue;
            }

            if (ch == '-' && next == '-') {
                i++;
                inLineComment = true;
                continue;
            }
            if (oracle && (ch == 'q' || ch == 'Q')) {
                int end = skipOracleAlternativeQuotedSql(sql, i);
                if (end != i) {
                    i = end;
                    output.append(' ');
                    continue;
                }
            }
            if (oracle && ch == '"') {
                // 仅保留完整匹配的系统标识符，不能把其他引号名称里的文本当成调用。
                int end = skipDoubleQuotedSql(sql, i);
                String name = sql.substring(i, end + 1);
                switch (name) {
                    case "\"DBMS_SQL\"" -> output.append("DBMS_SQL");
                    case "\"RETURN_RESULT\"" -> output.append("RETURN_RESULT");
                    default -> output.append(' ');
                }
                i = end;
                continue;
            }
            if (!oracle && ch == '#') {
                inLineComment = true;
                continue;
            }
            if (ch == '/' && next == '*') {
                i++;
                inBlockComment = true;
                continue;
            }
            if (ch == '\'') {
                inSingleQuote = true;
                output.append(' ');
                continue;
            }
            if (ch == '"') {
                inDoubleQuote = true;
                output.append(' ');
                continue;
            }
            output.append(ch);
        }
        return output.toString();
    }

    private static void applyExecutionContext(JsonNode connection, Connection conn, String database, String schema) throws SQLException {
        JdbcDriverQuirks quirks = driverQuirks(connection);
        if (quirks.skipExecutionContext()) {
            return;
        }
        String catalog = emptyToNull(database);
        if (quirks == PHOENIX_THIN_QUIRKS) {
            String target = emptyToNull(schema) != null ? schema : catalog;
            // 默认模式没有名称，复用已切换过模式的连接时才需要清空上次的选择。
            JdbcConnectionState state = connectionState();
            if (target != null) {
                // Phoenix normalizes this JDBC property by stripping only the outer quotes
                // or uppercasing an unquoted value. Pass the catalog name verbatim inside them.
                conn.setSchema("\"" + target + "\"");
                state.phoenixSchemaSelected = true;
            } else if (state.phoenixSchemaSelected) {
                // Avatica会省略空属性。带引号的空标识符可传到远端，Phoenix去掉引号后得到默认模式。
                String reset = quoteAnsiIdentifier("");
                conn.setSchema(reset);
                String current = conn.getSchema();
                if (current != null && !current.isEmpty() && !reset.equals(current)) {
                    throw new SQLException("Phoenix Thin did not reset the default schema");
                }
                state.phoenixSchemaSelected = false;
            }
            return;
        }
        if (catalog != null) {
            try {
                conn.setCatalog(catalog);
            } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
            if (quirks.databaseClientInfoProperty() != null) {
                try {
                    conn.setClientInfo(quirks.databaseClientInfoProperty(), catalog);
                } catch (SQLClientInfoException | AbstractMethodError | UnsupportedOperationException ignored) {
                }
            }
            if (quirks.useCatalogFallbackSql()) {
                applyUseCatalogFallback(conn, catalog);
            }
        }
        if (schema != null) {
            try {
                conn.setSchema(schema);
            } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
    }

    private static void applyUseCatalogFallback(Connection conn, String catalog) {
        try (Statement statement = conn.createStatement()) {
            statement.execute("USE " + quoteJdbcIdentifier(catalog));
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static String quoteJdbcIdentifier(String identifier) {
        if (identifier != null && identifier.matches("[A-Za-z_][A-Za-z0-9_]*")) {
            return identifier;
        }
        return "`" + identifier.replace("`", "``") + "`";
    }

    static JdbcDriverQuirks driverQuirks(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        for (JdbcDriverQuirkRule rule : DRIVER_QUIRK_RULES) {
            if (rule.quirks() == KINGBASE_QUIRKS ? isKingbaseUrl(url) : urlMatchesPrefix(url, rule.urlPrefix())) {
                return rule.quirks();
            }
        }
        if (isSqlServerConnection(connection)) {
            return SQLSERVER_QUIRKS;
        }
        if (isKyuubiDriver(connection)) {
            return HIVE_QUIRKS;
        }
        return DEFAULT_QUIRKS;
    }

    private static boolean isSqlServerConnection(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        if (urlMatchesPrefix(url, "jdbc:sqlserver:") || urlMatchesPrefix(url, "jdbc:jtds:sqlserver:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.contains("sqlserver") || normalized.contains("jtds");
    }

    private static boolean isKyuubiDriver(JsonNode connection) {
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass != null && driverClass.toLowerCase(Locale.ROOT).contains("kyuubi")) {
            return true;
        }
        JsonNode paths = connection.path("jdbc_driver_paths");
        if (!paths.isArray()) {
            return false;
        }
        for (JsonNode path : paths) {
            if (path.asText("").toLowerCase(Locale.ROOT).contains("kyuubi")) {
                return true;
            }
        }
        return false;
    }

    private static boolean urlMatchesPrefix(String url, String prefix) {
        return url != null && url.regionMatches(true, 0, prefix, 0, prefix.length());
    }

    private static JsonNode listDatabases(JsonNode connection) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        Connection conn = openConnection(connection);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        if (quirks.useOracleMetadata() || isZenithConnection(connection, conn)) {
            return result;
        }
        DatabaseMetaData metadata = conn.getMetaData();
        SQLException catalogFailure = null;
        try (ResultSet rs = metadata.getCatalogs()) {
            while (rs.next()) {
                String name = rs.getString("TABLE_CAT");
                addDatabase(result, name);
            }
        } catch (AbstractMethodError | UnsupportedOperationException ignored) {
            // Hive/Inceptor often throw UnsupportedOperationException for optional metadata methods.
        } catch (SQLException e) {
            catalogFailure = e;
        }
        if (result.size() <= 1 && isPanweiJdbcUrl(optionalText(connection, "connection_string"))
            && !connectionState().manualTransactionActive && !hasActiveQuerySession(conn)) {
            addPanweiDatabases(conn, result);
        }
        if (result.isEmpty() && quirks.useCatalogFallbackSql()) {
            addDatabasesFromShowDatabases(conn, result);
        }
        if (result.isEmpty() && isSqliteMetadataUrl(metadata)) {
            addDatabasesFromSqlitePragma(conn, result);
        }
        if (quirks == PHOENIX_THIN_QUIRKS) {
            // Query Server可能把远端不支持Catalog的异常包装成普通SQLException。
            if (catalogFailure != null && !(catalogFailure instanceof SQLFeatureNotSupportedException)
                && !String.valueOf(catalogFailure.getMessage()).contains("java.sql.SQLFeatureNotSupportedException")) {
                throw catalogFailure;
            }
            if (result.isEmpty()) {
                try (ResultSet schemas = metadata.getSchemas()) {
                    boolean hasDefault = false;
                    while (schemas.next()) {
                        String name = schemas.getString("TABLE_SCHEM");
                        if (name == null || name.isBlank()) hasDefault = true;
                        else addDatabase(result, name);
                    }
                    if (!hasDefault) {
                    // With namespace mapping enabled, getSchemas lists registered namespaces,
                    // which can omit the default namespace even when it contains tables.
                    try (ResultSet tables = metadata.getTables(null, "", "%", jdbcTableTypes(metadata))) {
                        hasDefault = tables.next();
                    }
                }
                if (hasDefault) result.insertObject(0).put("name", "");
                }
            }
            addDatabase(result, optionalText(connection, "database"));
            return result;
        }
        if (catalogFailure != null && result.isEmpty()) {
            // Only tolerate getCatalogs failures when a catalog fallback recovered them.
            throw catalogFailure;
        }
        if (result.isEmpty() && quirks.schemasAsDatabasesFallback()) {
            addSchemaDatabases(result, metadata);
        }
        addDatabase(result, optionalText(connection, "database"));
        try {
            addDatabase(result, conn.getCatalog());
        } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
        return result;
    }

    // PanWeiDB drivers can report only the URL's database through getCatalogs().
    // Keep the original metadata if a restricted login cannot read pg_database.
    private static void addPanweiDatabases(Connection conn, ArrayNode result) {
        List<String> names = new ArrayList<>();
        try (Statement statement = conn.createStatement()) {
            if (statement == null) return;
            try (ResultSet rs = statement.executeQuery(
                "SELECT d.datname FROM pg_catalog.pg_database d "
                    + "WHERE d.datallowconn AND NOT d.datistemplate "
                    + "AND pg_catalog.has_database_privilege(d.oid, 'CONNECT') ORDER BY d.datname"
            )) {
                while (rs.next()) names.add(rs.getString(1));
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return;
        }
        for (String name : names) addDatabase(result, name);
    }

    private static void addSchemaDatabases(ArrayNode result, DatabaseMetaData metadata) {
        try (ResultSet rs = metadata.getSchemas()) {
            while (rs.next()) {
                addDatabase(result, rs.getString("TABLE_SCHEM"));
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static void addDatabasesFromShowDatabases(Connection conn, ArrayNode result) {
        try (Statement statement = conn.createStatement()) {
            if (statement == null) {
                // Proxied or broken drivers may return null; let the schemas fallback take over.
                return;
            }
            try (ResultSet rs = statement.executeQuery("SHOW DATABASES")) {
                while (rs.next()) {
                    addDatabase(result, rs.getString(1));
                }
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static void addDatabasesFromSqlitePragma(Connection conn, ArrayNode result) {
        try (Statement statement = conn.createStatement()) {
            if (statement == null) {
                // Proxied or broken drivers may return null; let the schemas fallback take over.
                return;
            }

            try (ResultSet rs = statement.executeQuery("PRAGMA database_list")) {
                while (rs.next()) {
                    // PRAGMA database_list columns:
                    // 1 = seq
                    // 2 = name
                    // 3 = file
                    String dbName = rs.getString(2);
                    if (dbName != null && !"temp".equalsIgnoreCase(dbName.trim())) {
                        addDatabase(result, dbName);
                    }
                }
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static void addDatabase(ArrayNode result, String name) {
        if (name == null || name.isBlank()) {
            return;
        }
        for (JsonNode item : result) {
            if (name.equals(item.path("name").asText())) {
                return;
            }
        }
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        result.add(item);
    }

    private static JsonNode listSchemas(JsonNode connection, String database) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        Connection conn = openConnection(connection);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        if (quirks == PHOENIX_THIN_QUIRKS) {
            // 库节点已经对应单个模式，默认库下直接列出表。
            if (database != null) result.add(database);
            return result;
        }
        String catalog = metadataCatalog(database, quirks);
        if (quirks.useOracleMetadata()) {
            return oracleListSchemas(conn);
        }
        if (catalog != null && usePrestoInformationSchemaTables(connection)) {
            // Hetu 的 JDBC 元数据可能不返回 schema，按所选 catalog 查目录以保留空 schema 并避免跨库混入。
            String sql = "SELECT schema_name FROM " + quoteAnsiIdentifier(catalog) +
                ".information_schema.schemata ORDER BY schema_name";
            try (PreparedStatement ps = conn.prepareStatement(sql); ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    addSchema(result, rs.getString(1), false);
                }
                return result;
            } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                result.removeAll();
            }
            // 驱动可能忽略目录参数，只保留明确属于所选目录的 schema，不回退到全局或会话默认值。
            try (ResultSet rs = conn.getMetaData().getSchemas(catalog, null)) {
                while (rs.next()) {
                    if (catalog.equals(rs.getString("TABLE_CATALOG"))) {
                        addSchema(result, rs.getString("TABLE_SCHEM"), false);
                    }
                }
            } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                result.removeAll();
            }
            return result;
        }
        if (isZenithConnection(connection, conn)) {
            return zenithListSchemas(conn);
        }
        DatabaseMetaData meta = conn.getMetaData();
        if (quirks.caseInsensitiveSchemaMetadata()) {
            try (ResultSet rs = meta.getSchemas(catalog, null)) {
                appendSchemas(result, rs, true);
            } catch (SQLException | AbstractMethodError ignored) {
                // Legacy/incomplete JDBC drivers reject the two-arg overload: jTDS against
                // SQL Server 2000 throws AbstractMethodError (#11127); Informix/GBase 8s
                // (IfxDatabaseMetaData) throws a plain SQLException("不支持方法") (#12213).
                try (ResultSet rs = meta.getSchemas()) {
                    appendSchemas(result, rs, true);
                } catch (SQLException | AbstractMethodError ignored2) {
                }
            }
            try (ResultSet rs = meta.getSchemas(null, null)) {
                appendSchemas(result, rs, true);
            } catch (SQLException | AbstractMethodError ignored) {
            }
        } else {
            try (ResultSet rs = meta.getSchemas(catalog, null)) {
                appendSchemas(result, rs, false);
            } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                // See the SQLException/AbstractMethodError note above: same legacy-driver
                // fallback (SQLFeatureNotSupportedException is a SQLException subclass).
                try (ResultSet rs = meta.getSchemas()) {
                    appendSchemas(result, rs, false);
                } catch (SQLException | AbstractMethodError ignored2) {
                }
            }
            if (quirks.mergeEmptyCatalogSchemas() && catalog != null && !catalog.isEmpty()) {
                try (ResultSet rs = meta.getSchemas("", null)) {
                    appendSchemas(result, rs, false);
                } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                }
            }
            if (result.isEmpty() && catalog != null) {
                try (ResultSet rs = meta.getSchemas(null, null)) {
                    appendSchemas(result, rs, false);
                } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                }
            }
        }
        if (result.isEmpty()) {
            try {
                String schema = conn.getSchema();
                if (schema != null) {
                    addSchema(result, schema, quirks.caseInsensitiveSchemaMetadata());
                }
            } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        return result;
    }

    private static boolean isDlcConnection(JsonNode connection) {
        return urlMatchesPrefix(optionalText(connection, "connection_string"), "jdbc:dlc:")
            || "com.tencent.cloud.dlc.jdbc.DlcDriver".equalsIgnoreCase(optionalText(connection, "jdbc_driver_class"));
    }

    private record DlcTableScope(String catalog, String database) {}

    private static DlcTableScope dlcTableScope(JsonNode connection, String database, String schema) {
        if (!isDlcConnection(connection)) return null;
        String selectedSchema = emptyToNull(schema);
        if (selectedSchema != null) return new DlcTableScope(emptyToNull(database), selectedSchema);
        String selectedDatabase = emptyToNull(database);
        return selectedDatabase == null ? null : new DlcTableScope(null, selectedDatabase);
    }

    private static boolean matchesDlcTableScope(ResultSet rs, DlcTableScope scope) throws SQLException {
        if (scope == null) return true;
        // DLC can ignore JDBC metadata filters. Check the returned scope before paging.
        String schema = emptyToNull(rs.getString("TABLE_SCHEM"));
        String catalog = emptyToNull(rs.getString("TABLE_CAT"));
        if (schema == null) return scope.database().equals(catalog);
        return scope.database().equals(schema)
            && (scope.catalog() == null || catalog == null || scope.catalog().equals(catalog));
    }

    private static JsonNode listTables(
        JsonNode connection,
        String database,
        String schema,
        String filter,
        int limit,
        int offset,
        List<String> objectTypes,
        boolean exactIdentity
    ) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        Connection conn = openConnection(connection);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        if (quirks.useOracleMetadata()) {
            return filterMetadataNodes(
                (ArrayNode) oracleListTables(conn, exactIdentity ? schema : oracleEffectiveSchema(conn, schema), exactIdentity),
                filter,
                limit,
                offset,
                objectTypes,
                "table_type",
                true
            );
        }
        if (usePrestoInformationSchemaTables(connection)) {
            return prestoListTables(conn, database, schema, filter, limit, offset, objectTypes);
        }
        if (isZenithConnection(connection, conn)) {
            return filterMetadataNodes(
                (ArrayNode) zenithListTables(conn, zenithEffectiveSchema(conn, schema), false, null),
                filter,
                limit,
                offset,
                objectTypes,
                "table_type",
                true
            );
        }
        if (isKingbaseUrl(optionalText(connection, "connection_string"))) {
            return filterMetadataNodes(
                (ArrayNode) kingbaseListTables(conn, schema, false),
                filter,
                limit,
                offset,
                objectTypes,
                "table_type",
                true
            );
        }
        DatabaseMetaData meta = conn.getMetaData();
        String[] types = constrainedJdbcTableTypes(jdbcTableTypes(meta), objectTypes);
        if (types.length == 0) {
            return result;
        }
        String catalog = metadataCatalog(database, quirks);
        String schemaPattern = resolveSchemaPattern(meta, database, schema, quirks);
        DlcTableScope dlc = dlcTableScope(connection, database, schema);
        boolean catalogHadTables = appendTables(result, meta, catalog, schemaPattern, types, filter, limit, offset, dlc);
        if (!catalogHadTables && catalog != null) {
            appendTables(result, meta, null, schemaPattern, types, filter, limit, offset, dlc);
        }
        return result;
    }

    private static JsonNode listTriggerObjects(JsonNode connection, String database, String schema, String filter,
                                        int limit, int offset, List<String> objectTypes, boolean exact) throws SQLException {
        if (!exact) return listObjects(connection, database, schema, filter, limit, offset, objectTypes, false);
        Connection conn = openConnection(connection);
        OracleTriggerMetadataReader.Profile profile = OracleTriggerMetadataReader.profile(conn);
        if (profile == null) throw new SQLFeatureNotSupportedException("Exact Oracle-family trigger metadata is unavailable for the connected product");
        return new OracleTriggerMetadataReader(conn, profile).listObjects(schema, filter, limit, offset, objectTypes);
    }

    private static JsonNode listTriggers(JsonNode connection, String schema, String table, boolean exact) throws SQLException {
        Connection conn = openConnection(connection);
        OracleTriggerMetadataReader.Profile profile = OracleTriggerMetadataReader.profile(conn);
        if (profile == null) {
            if (exact) throw new SQLFeatureNotSupportedException("Exact Oracle-family trigger metadata is unavailable for the connected product");
            return MAPPER.createArrayNode();
        }
        ArrayNode triggers = new OracleTriggerMetadataReader(conn, profile).listTriggers(exact ? schema : oracleEffectiveSchema(conn, schema), table);
        if (!exact) triggers.forEach(trigger -> ((ObjectNode) trigger).remove("oracle_metadata"));
        return triggers;
    }

    private static JsonNode listObjects(
        JsonNode connection,
        String database,
        String schema,
        String filter,
        int limit,
        int offset,
        List<String> objectTypes,
        boolean exactIdentity
    ) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        Connection conn = openConnection(connection);
        if (driverQuirks(connection).useOracleMetadata()) {
            String owner = exactIdentity ? schema : oracleEffectiveSchema(conn, schema);
            Set<String> types = normalizedObjectTypes(objectTypes);
            boolean indexes = types.contains("INDEX") || (exactIdentity && types.isEmpty());
            ArrayNode objects = types.size() == 1 && indexes ? MAPPER.createArrayNode() : (ArrayNode) oracleListObjects(conn, owner, schema);
            if (indexes) {
                appendOracleSchemaIndexes(conn, owner, objects);
            }
            if (types.isEmpty() || types.contains("TYPE") || types.contains("TYPE_BODY")) {
                String typeOwner = schema != null ? schema : conn.getMetaData().getUserName();
                try {
                    oracleAppendTypeObjects(conn, typeOwner, objects);
                } catch (SQLException error) {
                    // Preserve the existing best-effort broad catalog/JDBC fallback.
                    // Explicit type-group requests must report an unreadable catalog.
                    if (!types.isEmpty()) throw error;
                }
            }
            ArrayNode page = filterMetadataNodes(
                objects,
                filter,
                limit,
                offset,
                objectTypes,
                "object_type",
                false
            );
            if (isOracleConnection(connection) && (types.isEmpty() || types.contains("PROCEDURE") || types.contains("FUNCTION"))) {
                oracleAppendRoutineTimestamps(conn, owner, page);
            }
            return page;
        }
        if (usePrestoInformationSchemaTables(connection)) {
            return prestoListObjects(conn, database, schema, filter, limit, offset, objectTypes);
        }
        if (isZenithConnection(connection, conn)) {
            return filterMetadataNodes(
                (ArrayNode) zenithListObjects(conn, zenithEffectiveSchema(conn, schema), schema),
                filter,
                limit,
                offset,
                objectTypes,
                "object_type",
                false
            );
        }
        boolean kingbase = isKingbaseUrl(optionalText(connection, "connection_string"));
        if (kingbase) {
            result.addAll((ArrayNode) kingbaseListTables(conn, schema, true));
        }
        DatabaseMetaData meta = conn.getMetaData();
        JdbcDriverQuirks quirks = driverQuirks(connection);
        String catalog = metadataCatalog(database, quirks);
        String schemaPattern = resolveSchemaPattern(meta, database, schema, quirks);
        Set<String> allowedObjectTypes = normalizedObjectTypes(objectTypes);

        boolean loadedRoutinesFromSystemTables = false;
        if (isHive2RoutinesConnection(connection)) {
            loadedRoutinesFromSystemTables = appendInceptorRoutinesFromSystemTables(
                conn,
                database,
                schema,
                filter,
                result,
                objectTypes
            );
        }

        if (!kingbase) {
            String[] tableTypes = constrainedJdbcTableTypes(jdbcTableTypes(meta), objectTypes);
            if (tableTypes.length > 0) {
                DlcTableScope dlc = dlcTableScope(connection, database, schema);
                appendTableObjects(result, meta, catalog, schemaPattern, schema, tableTypes, dlc);
                if (result.isEmpty() && catalog != null) {
                    appendTableObjects(result, meta, null, schemaPattern, schema, tableTypes, dlc);
                }
            }
        }

        if (!loadedRoutinesFromSystemTables && (allowedObjectTypes.isEmpty() || allowedObjectTypes.contains("PROCEDURE"))) {
            try (ResultSet rs = meta.getProcedures(catalog, schemaPattern, "%")) {
                while (rs != null && rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("PROCEDURE_NAME"));
                    item.put("object_type", "PROCEDURE");
                    putNullable(item, "schema", schema);
                    putNullable(item, "comment", rs.getString("REMARKS"));
                    result.add(item);
                }
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }

        Set<String> procedureNames = new HashSet<>();
        for (JsonNode node : result) {
            if ("PROCEDURE".equals(node.path("object_type").asText())) {
                procedureNames.add(node.path("name").asText());
            }
        }
        if (!loadedRoutinesFromSystemTables && (allowedObjectTypes.isEmpty() || allowedObjectTypes.contains("FUNCTION"))) {
            try (ResultSet rs = meta.getFunctions(catalog, schemaPattern, "%")) {
                while (rs != null && rs.next()) {
                    String name = rs.getString("FUNCTION_NAME");
                    if (!procedureNames.contains(name)) {
                        ObjectNode item = MAPPER.createObjectNode();
                        item.put("name", name);
                        item.put("object_type", "FUNCTION");
                        putNullable(item, "schema", schema);
                        putNullable(item, "comment", rs.getString("REMARKS"));
                        result.add(item);
                    }
                }
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }

        if ((allowedObjectTypes.isEmpty() || allowedObjectTypes.contains("EVENT")) && isMysqlFamilyConnection(connection)) {
            appendMysqlEvents(result, conn, database, schema);
        }

        return filterMetadataNodes(result, filter, limit, offset, objectTypes, "object_type", false);
    }

    private static boolean isHive2RoutinesConnection(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        if (isHive2Url(url)) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.contains("inceptor") || normalized.contains("transwarp") || normalized.contains("hive");
    }

    private static boolean appendInceptorRoutinesFromSystemTables(
        Connection conn,
        String database,
        String schema,
        String filter,
        ArrayNode result,
        List<String> objectTypes
    ) {
        Set<String> allowedTypes = normalizedObjectTypes(objectTypes);
        boolean wantAll = allowedTypes.isEmpty();
        boolean wantProcedures = wantAll || allowedTypes.contains("PROCEDURE");
        boolean wantFunctions = wantAll || allowedTypes.contains("FUNCTION");
        if (!wantProcedures && !wantFunctions) {
            return false;
        }

        String trimmedFilter = filter == null ? "" : filter.trim();
        String likePattern = trimmedFilter.isEmpty() ? "%" : "%" + trimmedFilter + "%";

        LinkedHashSet<String> candidates = new LinkedHashSet<>();
        String db = emptyToNull(database);
        if (db != null) {
            candidates.add(db);
        }
        String sc = emptyToNull(schema);
        if (sc != null) {
            candidates.add(sc);
        }
        if (candidates.isEmpty()) {
            return false;
        }

        int added = 0;
        try {
            for (String candidateDb : candidates) {
                if (wantProcedures) {
                    String sql =
                        "SELECT procedure_name FROM system.procedures_v " +
                            "WHERE lower(database_name) = lower(?) AND lower(procedure_name) LIKE lower(?) " +
                            "ORDER BY procedure_name";
                    try (PreparedStatement ps = conn.prepareStatement(sql)) {
                        ps.setString(1, candidateDb);
                        ps.setString(2, likePattern);
                        try (ResultSet rs = ps.executeQuery()) {
                            while (rs.next()) {
                                ObjectNode item = MAPPER.createObjectNode();
                                item.put("name", rs.getString(1));
                                item.put("object_type", "PROCEDURE");
                                putNullable(item, "schema", schema);
                                item.putNull("comment");
                                result.add(item);
                                added++;
                            }
                        }
                    }
                }

                if (wantFunctions) {
                    String sql =
                        "SELECT function_name FROM system.functions_v " +
                            "WHERE lower(database_name) = lower(?) AND lower(function_name) LIKE lower(?) " +
                            "ORDER BY function_name";
                    try (PreparedStatement ps = conn.prepareStatement(sql)) {
                        ps.setString(1, candidateDb);
                        ps.setString(2, likePattern);
                        try (ResultSet rs = ps.executeQuery()) {
                            while (rs.next()) {
                                ObjectNode item = MAPPER.createObjectNode();
                                item.put("name", rs.getString(1));
                                item.put("object_type", "FUNCTION");
                                putNullable(item, "schema", schema);
                                item.putNull("comment");
                                result.add(item);
                                added++;
                            }
                        }
                    }
                }

                if (added > 0) {
                    break;
                }
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return added > 0;
        }

        return added > 0;
    }

    private static String stripRoutineSignature(String name) {
        if (name == null) {
            return null;
        }
        String trimmed = name.trim();
        int paren = trimmed.indexOf('(');
        return paren > 0 ? trimmed.substring(0, paren).trim() : trimmed;
    }

    private static boolean isMysqlFamilyConnection(JsonNode connection) {
        String url = jdbcUrl(connection);
        return urlMatchesPrefix(url, "jdbc:mysql:") || urlMatchesPrefix(url, "jdbc:mariadb:") || urlMatchesPrefix(url, "jdbc:tidb:");
    }

    private static void appendMysqlEvents(ArrayNode result, Connection conn, String database, String schema) {
        String eventSchema = emptyToNull(schema) != null ? schema : database;
        if (eventSchema == null || eventSchema.isBlank()) return;
        String sql = "SELECT EVENT_NAME, EVENT_SCHEMA, EVENT_COMMENT, CREATED, LAST_ALTERED FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?";
        try (PreparedStatement statement = conn.prepareStatement(sql)) {
            statement.setString(1, eventSchema);
            try (ResultSet rs = statement.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("EVENT_NAME"));
                    item.put("object_type", "EVENT");
                    putNullable(item, "schema", rs.getString("EVENT_SCHEMA"));
                    putNullable(item, "comment", rs.getString("EVENT_COMMENT"));
                    putNullable(item, "created_at", rs.getString("CREATED"));
                    putNullable(item, "updated_at", rs.getString("LAST_ALTERED"));
                    result.add(item);
                }
            }
        } catch (SQLException ignored) {
            // Lack of EVENT privilege must not hide tables and routines.
        }
    }

    private static JsonNode listDataTypes(JsonNode connection, String database) throws SQLException {
        Connection conn = openConnection(connection);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        String catalog = metadataCatalog(database, quirks);
        if (catalog != null) {
            try {
                conn.setCatalog(catalog);
            } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        ArrayNode result = MAPPER.createArrayNode();
        Set<String> seen = new HashSet<>();
        try (ResultSet rs = conn.getMetaData().getTypeInfo()) {
            while (rs.next()) {
                String name = rs.getString("TYPE_NAME");
                if (name == null || name.isBlank()) {
                    continue;
                }
                String trimmed = name.trim();
                if (seen.add(trimmed.toLowerCase(Locale.ROOT))) {
                    result.add(trimmed);
                }
            }
        }
        return result;
    }

    private static JsonNode listIndexes(JsonNode connection, String database, String schema, String table) throws SQLException {
        return listIndexes(connection, database, schema, table, false);
    }

    private static JsonNode listIndexes(JsonNode connection, String database, String schema, String table, boolean exactIdentity)
        throws SQLException {
        Connection conn = openConnection(connection);
        JdbcDriverQuirks quirks = driverQuirks(connection);
        if (quirks.useOracleMetadata()) {
            String owner = exactIdentity ? schema : oracleEffectiveSchema(conn, schema);
            String resolvedTable = exactIdentity ? table : oracleResolveTable(conn, owner, table);
            return oracleListIndexes(conn, owner, resolvedTable == null ? table : resolvedTable, exactIdentity);
        }
        if (isZenithConnection(connection, conn)) {
            String owner = zenithEffectiveSchema(conn, schema);
            return zenithListIndexes(conn, owner, zenithResolveTable(conn, owner, table));
        }

        DatabaseMetaData meta = conn.getMetaData();
        String catalog = metadataCatalog(database, quirks);
        String schemaPattern = resolveSchemaPattern(meta, database, schema, quirks);
        Set<String> primaryIndexNames = new HashSet<>();
        Map<Integer, String> primaryColumnsBySequence = new TreeMap<>();
        try (ResultSet rs = meta.getPrimaryKeys(catalog, schemaPattern, table)) {
            while (rs != null && rs.next()) {
                String name = rs.getString("PK_NAME");
                if (name != null && !name.isBlank()) {
                    primaryIndexNames.add(name);
                }
                String column = rs.getString("COLUMN_NAME");
                if (column != null && !column.isBlank()) {
                    primaryColumnsBySequence.put((int) rs.getShort("KEY_SEQ"), column);
                }
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
        if (primaryColumnsBySequence.isEmpty() && isSybaseConnection(connection) && schemaPattern != null) {
            try (ResultSet rs = meta.getPrimaryKeys(catalog, null, table)) {
                while (rs != null && rs.next()) {
                    String name = rs.getString("PK_NAME");
                    if (name != null && !name.isBlank()) {
                        primaryIndexNames.add(name);
                    }
                    String column = rs.getString("COLUMN_NAME");
                    if (column != null && !column.isBlank()) {
                        primaryColumnsBySequence.put((int) rs.getShort("KEY_SEQ"), column);
                    }
                }
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }

        // Presto/Trino JDBC throws SQLFeatureNotSupportedException from getIndexInfo, and
        // drivers compiled before JDBC 4 surface unimplemented DatabaseMetaData methods as
        // AbstractMethodError. Both must degrade to an empty list, matching the metadata
        // error tolerance used by the other DatabaseMetaData readers in this plugin.
        LinkedHashMap<String, ObjectNode> indexes = new LinkedHashMap<>();
        try (ResultSet rs = meta.getIndexInfo(catalog, schemaPattern, table, false, false)) {
            appendJdbcIndexes(indexes, primaryIndexNames, rs);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
        if (indexes.isEmpty() && isSybaseConnection(connection) && schemaPattern != null) {
            try (ResultSet rs = meta.getIndexInfo(catalog, null, table, false, false)) {
                appendJdbcIndexes(indexes, primaryIndexNames, rs);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        if (indexes.isEmpty() && catalog != null) {
            try (ResultSet rs = meta.getIndexInfo(null, schemaPattern, table, false, false)) {
                appendJdbcIndexes(indexes, primaryIndexNames, rs);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        if (indexes.isEmpty() && isSybaseConnection(connection) && schemaPattern != null && catalog != null) {
            try (ResultSet rs = meta.getIndexInfo(null, null, table, false, false)) {
                appendJdbcIndexes(indexes, primaryIndexNames, rs);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        markPrimaryIndexByColumns(indexes.values(), new ArrayList<>(primaryColumnsBySequence.values()));
        ArrayNode result = MAPPER.createArrayNode();
        indexes.values().forEach(result::add);
        return result;
    }

    private static void markPrimaryIndexByColumns(Iterable<ObjectNode> indexes, List<String> primaryColumns) {
        if (primaryColumns.isEmpty()) {
            return;
        }
        for (ObjectNode index : indexes) {
            if (index.path("is_primary").asBoolean()) {
                return;
            }
        }
        for (ObjectNode index : indexes) {
            JsonNode columns = index.path("columns");
            if (columns.size() != primaryColumns.size()) {
                continue;
            }
            boolean matches = true;
            for (int i = 0; i < primaryColumns.size(); i++) {
                if (!primaryColumns.get(i).equalsIgnoreCase(columns.path(i).asText())) {
                    matches = false;
                    break;
                }
            }
            if (matches) {
                index.put("is_primary", true);
                return;
            }
        }
    }

    private static void appendJdbcIndexes(
        Map<String, ObjectNode> indexes,
        Set<String> primaryIndexNames,
        ResultSet rs
    ) throws SQLException {
        while (rs != null && rs.next()) {
            String name = rs.getString("INDEX_NAME");
            String column = rs.getString("COLUMN_NAME");
            if (name == null || name.isBlank() || column == null || column.isBlank()) {
                continue;
            }
            ObjectNode item = indexes.get(name);
            if (item == null) {
                item = indexNode(
                    name,
                    !rs.getBoolean("NON_UNIQUE"),
                    primaryIndexNames.contains(name),
                    jdbcIndexType(rs.getShort("TYPE"))
                );
                indexes.put(name, item);
            }
            ((ArrayNode) item.path("columns")).add(column);
        }
    }

    private static String jdbcIndexType(short type) {
        return switch (type) {
            case DatabaseMetaData.tableIndexClustered -> "CLUSTERED";
            case DatabaseMetaData.tableIndexHashed -> "HASHED";
            case DatabaseMetaData.tableIndexOther -> "OTHER";
            default -> null;
        };
    }

    private static ObjectNode indexNode(String name, boolean unique, boolean primary, String indexType) {
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        item.set("columns", MAPPER.createArrayNode());
        item.put("is_unique", unique);
        item.put("is_primary", primary);
        item.putNull("filter");
        putNullable(item, "index_type", indexType);
        item.putNull("included_columns");
        item.putNull("comment");
        return item;
    }

    private static JsonNode getColumns(JsonNode connection, String database, String schema, String table) throws SQLException {
        return getColumns(connection, database, schema, table, false);
    }

    private static JsonNode getColumns(JsonNode connection, String database, String schema, String table, boolean exactIdentity) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        Connection conn = openConnection(connection);
        if (driverQuirks(connection).useOracleMetadata()) {
            return oracleGetColumns(conn, exactIdentity ? schema : oracleEffectiveSchema(conn, schema), table, exactIdentity);
        }
        if (isZenithConnection(connection, conn)) {
            return zenithGetColumns(conn, zenithEffectiveSchema(conn, schema), table);
        }
        if (isKingbaseUrl(optionalText(connection, "connection_string"))) {
            return kingbaseGetColumns(conn, schema, table);
        }
        if (usePrestoInformationSchemaTables(connection)) {
            return prestoGetColumns(conn, database, schema, table);
        }
        DatabaseMetaData meta = conn.getMetaData();
        JdbcDriverQuirks quirks = driverQuirks(connection);
        String catalog = metadataCatalog(database, quirks);
        String schemaPattern = resolveSchemaPattern(meta, database, schema, quirks);
        JdbcMetadataIdentity identity = appendColumns(result, meta, catalog, schemaPattern, table);
        if (result.isEmpty() && isSybaseConnection(connection) && schemaPattern != null) {
            identity = appendColumns(result, meta, catalog, null, table);
        }
        if (result.isEmpty() && catalog != null) {
            identity = appendColumns(result, meta, null, schemaPattern, table);
            if (result.isEmpty() && isSybaseConnection(connection) && schemaPattern != null) {
                identity = appendColumns(result, meta, null, null, table);
            }
        }
        Set<String> primaryKeys = safePrimaryKeys(meta, identity.catalog(), identity.schema(), identity.table());
        if (primaryKeys.isEmpty() && isSybaseConnection(connection) && identity.schema() != null) {
            primaryKeys = safePrimaryKeys(meta, identity.catalog(), null, identity.table());
        }
        markPrimaryKeyColumns(result, primaryKeys);
        if (quirks.useCatalogFallbackSql()) {
            mergeShowFullColumnMetadata(conn, result, schemaPattern, table);
        }
        return result;
    }

    private static void appendSchemas(ArrayNode result, ResultSet rs, boolean caseInsensitive) throws SQLException {
        while (rs.next()) {
            String schema = rs.getString("TABLE_SCHEM");
            addSchema(result, schema, caseInsensitive);
        }
    }

    private static void addSchema(ArrayNode result, String schema, boolean caseInsensitive) {
        if (schema == null || schema.isBlank()) {
            return;
        }
        String key = schemaKey(schema, caseInsensitive);
        for (int i = 0; i < result.size(); i++) {
            String existing = result.get(i).asText("");
            if (schemaKey(existing, caseInsensitive).equals(key)) {
                if (preferSchemaDisplayName(existing, schema)) {
                    result.set(i, MAPPER.getNodeFactory().textNode(schema));
                }
                return;
            }
        }
        result.add(schema);
    }

    static boolean preferSchemaDisplayName(String existing, String candidate) {
        return isAllUppercaseIdentifier(existing) && !isAllUppercaseIdentifier(candidate);
    }

    private static boolean isAllUppercaseIdentifier(String value) {
        return value != null && value.equals(value.toUpperCase(Locale.ROOT)) && !value.equals(value.toLowerCase(Locale.ROOT));
    }

    private static String schemaKey(String schema, boolean caseInsensitive) {
        return caseInsensitive ? schema.toLowerCase(Locale.ROOT) : schema;
    }

    private static String metadataCatalog(String database, JdbcDriverQuirks quirks) {
        if (quirks.caseInsensitiveSchemaMetadata() || quirks.ignoreCatalogForSchemaMetadata()) {
            return null;
        }
        return emptyToNull(database);
    }

    private static String resolveSchemaPattern(
        DatabaseMetaData meta,
        String database,
        String schema,
        JdbcDriverQuirks quirks
    ) throws SQLException {
        String schemaPattern = emptyToNull(schema);
        if (schemaPattern == null && quirks == PHOENIX_THIN_QUIRKS) return database == null ? "" : database;
        if (schemaPattern == null || !quirks.caseInsensitiveSchemaMetadata()) {
            return schemaPattern;
        }
        String resolved = null;
        try {
            resolved = findSchemaPattern(meta, metadataCatalog(database, quirks), schemaPattern);
        } catch (SQLException ignored) {
        }
        if (resolved != null) {
            return resolved;
        }
        resolved = findSchemaPattern(meta, null, schemaPattern);
        return resolved == null ? schemaPattern : resolved;
    }

    private static String findSchemaPattern(DatabaseMetaData meta, String catalog, String schema) throws SQLException {
        try (ResultSet rs = meta.getSchemas(catalog, null)) {
            String fallback = null;
            while (rs.next()) {
                String candidate = rs.getString("TABLE_SCHEM");
                if (candidate == null || candidate.isBlank()) {
                    continue;
                }
                if (candidate.equals(schema)) {
                    return candidate;
                }
                if (candidate.equalsIgnoreCase(schema) && (fallback == null || preferSchemaDisplayName(fallback, candidate))) {
                    fallback = candidate;
                }
            }
            return fallback;
        } catch (SQLFeatureNotSupportedException | UnsupportedOperationException ignored) {
            return null;
        }
    }

    private static boolean appendTables(
        ArrayNode result,
        DatabaseMetaData meta,
        String catalog,
        String schema,
        String[] types,
        String filter,
        int limit,
        int offset,
        DlcTableScope dlc
    ) throws SQLException {
        String normalizedFilter = filter == null ? "" : filter.trim().toLowerCase(Locale.ROOT);
        int skipped = 0;
        int max = limit <= 0 ? Integer.MAX_VALUE : limit;
        boolean found = false;
        try (ResultSet rs = meta.getTables(catalog, schema, "%", types)) {
            while (rs.next()) {
                if (!matchesDlcTableScope(rs, dlc)) continue;
                found = true;
                String name = rs.getString("TABLE_NAME");
                String comment = rs.getString("REMARKS");
                if (!metadataNameOrCommentMatches(name, comment, normalizedFilter)) {
                    continue;
                }
                if (skipped++ < Math.max(0, offset)) {
                    continue;
                }
                ObjectNode item = MAPPER.createObjectNode();
                item.put("name", name);
                item.put("table_type", rs.getString("TABLE_TYPE"));
                putNullable(item, "comment", rs.getString("REMARKS"));
                result.add(item);
                if (result.size() >= max) {
                    break;
                }
            }
        }
        return found;
    }

    static String[] jdbcTableTypes(DatabaseMetaData meta) throws SQLException {
        Set<String> allowed = new HashSet<>();
        for (String type : DEFAULT_TABLE_TYPES) {
            allowed.add(type.toUpperCase(Locale.ROOT));
        }
        try (ResultSet rs = meta.getTableTypes()) {
            List<String> types = new ArrayList<>();
            while (rs.next()) {
                String type = rs.getString("TABLE_TYPE");
                if (type != null && allowed.contains(type.toUpperCase(Locale.ROOT))) {
                    types.add(type);
                }
            }
            if (!types.isEmpty()) {
                return types.toArray(new String[0]);
            }
        } catch (SQLFeatureNotSupportedException | UnsupportedOperationException ignored) {
        }
        return DEFAULT_TABLE_TYPES;
    }

    private static String[] constrainedJdbcTableTypes(String[] tableTypes, List<String> objectTypes) {
        Set<String> allowed = normalizedObjectTypes(objectTypes);
        if (allowed.isEmpty()) {
            return tableTypes;
        }
        List<String> result = new ArrayList<>();
        for (String tableType : tableTypes) {
            if (allowed.contains(normalizeTableObjectType(tableType))) {
                result.add(tableType);
            }
        }
        return result.toArray(new String[0]);
    }

    private static ArrayNode filterMetadataNodes(
        ArrayNode source,
        String filter,
        int limit,
        int offset,
        List<String> objectTypes,
        String typeField,
        boolean defaultBlankTypeToTable
    ) {
        ArrayNode result = MAPPER.createArrayNode();
        Set<String> allowedTypes = normalizedObjectTypes(objectTypes);
        String normalizedFilter = filter == null ? "" : filter.trim().toLowerCase(Locale.ROOT);
        int start = Math.max(0, offset);
        int max = limit <= 0 ? Integer.MAX_VALUE : limit;
        int skipped = 0;
        for (JsonNode item : source) {
            String name = item.path("name").asText("");
            String comment = item.hasNonNull("comment") ? item.path("comment").asText("") : null;
            if (!metadataNameOrCommentMatches(name, comment, normalizedFilter)) {
                continue;
            }
            String type = item.path(typeField).asText("");
            String normalizedType = defaultBlankTypeToTable ? normalizeTableObjectType(type) : normalizeObjectType(type);
            if (!allowedTypes.isEmpty() && (normalizedType.isEmpty() || !allowedTypes.contains(normalizedType))) {
                continue;
            }
            if (skipped++ < start) {
                continue;
            }
            if (result.size() >= max) {
                break;
            }
            result.add(item);
        }
        return result;
    }

    private static boolean metadataNameOrCommentMatches(String name, String comment, String filter) {
        if (filter == null || filter.isEmpty()) {
            return true;
        }
        if (metadataNameMatches(name, filter)) {
            return true;
        }
        return comment != null && !comment.isEmpty() && metadataNameMatches(comment, filter);
    }

    private static boolean metadataNameMatches(String name, String filter) {
        if (filter == null || filter.isEmpty()) {
            return true;
        }
        String candidate = name == null ? "" : name.toLowerCase(Locale.ROOT);
        return candidate.contains(filter) || (filter.length() >= 2 && fuzzySubsequenceMatches(candidate, filter));
    }

    private static boolean fuzzySubsequenceMatches(String candidate, String expected) {
        int cursor = 0;
        for (int i = 0; i < expected.length(); i++) {
            cursor = candidate.indexOf(expected.charAt(i), cursor);
            if (cursor < 0) {
                return false;
            }
            cursor++;
        }
        return true;
    }

    private static Set<String> normalizedObjectTypes(List<String> objectTypes) {
        Set<String> result = new HashSet<>();
        if (objectTypes == null) {
            return result;
        }
        for (String objectType : objectTypes) {
            String normalized = normalizeObjectType(objectType);
            if (!normalized.isEmpty()) {
                result.add(normalized);
            }
        }
        return result;
    }

    private static String normalizeTableObjectType(String value) {
        String normalized = normalizeObjectType(value);
        return normalized.isEmpty() ? "TABLE" : normalized;
    }

    private static String normalizeObjectType(String value) {
        if (value == null || value.isBlank()) {
            return "";
        }
        String upper = value.trim().toUpperCase(Locale.ROOT).replace(' ', '_');
        if (upper.contains("MATERIALIZED") && upper.contains("VIEW")) {
            return "MATERIALIZED_VIEW";
        }
        if ("BASE_TABLE".equals(upper) || upper.contains("TABLE")) {
            return "TABLE";
        }
        if (upper.contains("VIEW")) {
            return "VIEW";
        }
        return upper;
    }

    private static void appendTableObjects(
        ArrayNode result,
        DatabaseMetaData meta,
        String catalog,
        String schemaPattern,
        String schema,
        String[] tableTypes,
        DlcTableScope dlc
    ) throws SQLException {
        try (ResultSet rs = meta.getTables(catalog, schemaPattern, "%", tableTypes)) {
            while (rs.next()) {
                if (!matchesDlcTableScope(rs, dlc)) continue;
                ObjectNode item = MAPPER.createObjectNode();
                item.put("name", rs.getString("TABLE_NAME"));
                item.put("object_type", rs.getString("TABLE_TYPE"));
                putNullable(item, "schema", schema);
                putNullable(item, "comment", rs.getString("REMARKS"));
                result.add(item);
            }
        }
    }

    private static boolean usePrestoInformationSchemaTables(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        return urlMatchesPrefix(url, "jdbc:presto:") || urlMatchesPrefix(url, "jdbc:trino:");
    }

    private static JsonNode prestoListTables(
        Connection conn,
        String database,
        String schema,
        String filter,
        int limit,
        int offset,
        List<String> objectTypes
    ) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        int queryLimit = limit > 0 ? Math.max(1, limit + Math.max(0, offset)) : 0;
        try (PreparedStatement ps = conn.prepareStatement(prestoInformationSchemaTablesSql(database, filter, queryLimit))) {
            ps.setString(1, schema);
            if (emptyToNull(filter) != null) {
                ps.setString(2, escapeLikePattern(filter.toLowerCase(Locale.ROOT)) + "%");
            }
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString(1));
                    item.put("table_type", normalizeInformationSchemaTableType(rs.getString(2)));
                    item.putNull("comment");
                    result.add(item);
                }
            }
        }
        return filterMetadataNodes(result, filter, limit, offset, objectTypes, "table_type", true);
    }

    private static JsonNode prestoListObjects(
        Connection conn,
        String database,
        String schema,
        String filter,
        int limit,
        int offset,
        List<String> objectTypes
    ) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        int queryLimit = limit > 0 ? Math.max(1, limit + Math.max(0, offset)) : 0;
        try (PreparedStatement ps = conn.prepareStatement(prestoInformationSchemaTablesSql(database, filter, queryLimit))) {
            ps.setString(1, schema);
            if (emptyToNull(filter) != null) {
                ps.setString(2, escapeLikePattern(filter.toLowerCase(Locale.ROOT)) + "%");
            }
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString(1));
                    item.put("object_type", normalizeInformationSchemaTableType(rs.getString(2)));
                    putNullable(item, "schema", schema);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        }
        return filterMetadataNodes(result, filter, limit, offset, objectTypes, "object_type", false);
    }

    private static JsonNode prestoGetColumns(Connection conn, String database, String schema, String table) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        try (PreparedStatement ps = conn.prepareStatement(prestoInformationSchemaColumnsSql(database))) {
            ps.setString(1, schema);
            ps.setString(2, table);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String dataType = rs.getString(2);
                    ObjectNode item = columnNode(result, rs.getString(1));
                    item.put("data_type", dataType);
                    item.put("is_nullable", !"NO".equalsIgnoreCase(rs.getString(3)));
                    putNullablePreferValue(item, "column_default", rs.getString(4));
                    item.put("is_primary_key", false);
                    item.putNull("extra");
                    putNullablePreferValue(item, "comment", rs.getString(5));
                    // Presto/Trino information_schema.columns does not expose precision/length fields.
                    putNullableInt(item, "numeric_precision", prestoNumericPrecision(dataType));
                    putNullableInt(item, "numeric_scale", prestoNumericScale(dataType));
                    putNullableInt(item, "character_maximum_length", prestoCharacterMaximumLength(dataType));
                }
            }
        }
        return result;
    }

    static String prestoInformationSchemaTablesSql(String database, String filter, int limit) {
        String source = emptyToNull(database) == null
            ? "information_schema.tables"
            : quoteAnsiIdentifier(database) + ".information_schema.tables";
        StringBuilder sql = new StringBuilder("SELECT table_name, table_type FROM " + source +
            " WHERE table_schema = ? AND table_type IN ('BASE TABLE', 'VIEW')" +
            (emptyToNull(filter) == null ? "" : " AND lower(table_name) LIKE ? ESCAPE '\\'") +
            " ORDER BY table_type, table_name");
        if (limit > 0) {
            sql.append(" LIMIT ").append(limit);
        }
        return sql.toString();
    }

    static String prestoInformationSchemaColumnsSql(String database) {
        String source = emptyToNull(database) == null
            ? "information_schema.columns"
            : quoteAnsiIdentifier(database) + ".information_schema.columns";
        return "SELECT column_name, data_type, is_nullable, column_default, comment FROM " + source +
            " WHERE table_schema = ? AND table_name = ?" +
            " ORDER BY ordinal_position";
    }

    private static Integer prestoNumericPrecision(String dataType) {
        return prestoTypeArgument(dataType, 0, "decimal", "numeric");
    }

    private static Integer prestoNumericScale(String dataType) {
        return prestoTypeArgument(dataType, 1, "decimal", "numeric");
    }

    private static Integer prestoCharacterMaximumLength(String dataType) {
        return prestoTypeArgument(dataType, 0, "char", "varchar");
    }

    private static Integer prestoTypeArgument(String dataType, int argumentIndex, String... typeNames) {
        if (dataType == null) {
            return null;
        }
        int open = dataType.indexOf('(');
        int close = open < 0 ? -1 : dataType.indexOf(')', open + 1);
        if (open <= 0 || close <= open) {
            return null;
        }
        String name = dataType.substring(0, open).trim().toLowerCase(Locale.ROOT);
        boolean matches = false;
        for (String typeName : typeNames) {
            if (typeName.equals(name)) {
                matches = true;
                break;
            }
        }
        if (!matches) {
            return null;
        }
        String[] arguments = dataType.substring(open + 1, close).split(",");
        if (argumentIndex >= arguments.length) {
            return null;
        }
        try {
            return Integer.valueOf(arguments[argumentIndex].trim());
        } catch (NumberFormatException e) {
            return null;
        }
    }

    static String normalizeInformationSchemaTableType(String tableType) {
        if (tableType == null) {
            return "TABLE";
        }
        String normalized = tableType.trim().toUpperCase(Locale.ROOT).replace(' ', '_');
        return switch (normalized) {
            case "BASE_TABLE" -> "TABLE";
            case "MATERIALIZED_VIEW" -> "MATERIALIZED_VIEW";
            case "VIEW" -> "VIEW";
            default -> tableType;
        };
    }

    private static JsonNode kingbaseListTables(Connection conn, String schema, boolean objectNodes) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String effectiveSchema = kingbaseEffectiveSchema(conn, schema);
        KingbaseTableCatalogMode catalogMode = kingbaseTableCatalogMode(conn);
        String sql = switch (catalogMode) {
            case SYS_CATALOG -> kingbaseCastSafeTablesSql();
            case POSTGRES_CATALOG -> kingbasePostgresTablesSql();
            case INFORMATION_SCHEMA -> kingbaseCompatibilityTablesSql();
        };
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, effectiveSchema);
            if (catalogMode == KingbaseTableCatalogMode.SYS_CATALOG) {
                ps.setString(2, effectiveSchema);
                ps.setString(3, effectiveSchema);
            }
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String tableName = rs.getString("table_name");
                    String tableType = normalizeInformationSchemaTableType(rs.getString("table_type"));
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", tableName);
                    if (objectNodes) {
                        item.put("object_type", tableType);
                        item.put("schema", effectiveSchema);
                    } else {
                        item.put("table_type", tableType);
                    }
                    putNullable(item, "comment", rs.getString("remarks"));
                    result.add(item);
                }
            }
        }
        return result;
    }

    private enum KingbaseTableCatalogMode {
        SYS_CATALOG,
        POSTGRES_CATALOG,
        INFORMATION_SCHEMA
    }

    private static KingbaseTableCatalogMode kingbaseTableCatalogMode(Connection conn) throws SQLException {
        if (!kingbaseCatalogExists(conn, "sys_catalog.sys_namespace")) {
            return kingbaseCatalogExists(conn, "pg_catalog.pg_namespace")
                ? KingbaseTableCatalogMode.POSTGRES_CATALOG
                : KingbaseTableCatalogMode.INFORMATION_SCHEMA;
        }
        return "mysql".equalsIgnoreCase(kingbaseDatabaseMode(conn))
            ? KingbaseTableCatalogMode.INFORMATION_SCHEMA
            : KingbaseTableCatalogMode.SYS_CATALOG;
    }

    // A failed catalog lookup can abort a Kingbase transaction. Isolate only
    // the probe, and never try another query if restoring the savepoint fails.
    private static <T> T kingbaseProbe(Connection conn, SqlSupplier<T> query, Predicate<SQLException> optional)
        throws SQLException {
        Savepoint guard = null;
        if (!conn.getAutoCommit()) {
            guard = conn.setSavepoint();
            if (guard == null) throw new SQLException("Metadata probe requires a savepoint inside a transaction");
        }
        T result;
        try {
            result = query.get();
        } catch (SQLException | RuntimeException | AbstractMethodError error) {
            if (guard != null) {
                try {
                    conn.rollback(guard);
                    conn.releaseSavepoint(guard);
                } catch (SQLException cleanup) {
                    error.addSuppressed(cleanup);
                    throw error;
                }
            }
            if (error instanceof SQLException sql && optional.test(sql)) return null;
            if ((error instanceof UnsupportedOperationException || error instanceof AbstractMethodError)
                && optional.test(new SQLFeatureNotSupportedException(error))) return null;
            throw error;
        }
        if (guard != null) conn.releaseSavepoint(guard);
        return result;
    }

    private static boolean optionalKingbaseDiscovery(SQLException e) {
        String state = e.getSQLState();
        return !(e instanceof SQLTimeoutException || "57014".equals(state)
            || (state != null && (state.startsWith("08") || state.startsWith("25") || state.startsWith("40"))));
    }

    private static String kingbaseDatabaseMode(Connection conn) throws SQLException {
        // Match the native driver's probe order. sql_mode may be present
        // even in Oracle or PostgreSQL mode and is not a database mode.
        for (String sql : List.of(
            "SELECT setting FROM sys_catalog.sys_settings WHERE LOWER(name) = 'database_mode'",
            "SELECT setting FROM pg_catalog.pg_settings WHERE LOWER(name) = 'database_mode'",
            "SHOW database_mode"
        )) {
            String mode = kingbaseProbe(conn, () -> {
                try (Statement statement = conn.createStatement()) {
                    statement.setQueryTimeout(5);
                    try (ResultSet rows = statement.executeQuery(sql)) {
                        if (!rows.next()) return null;
                        String value = emptyToNull(rows.getString(1));
                        // Ambiguous results, like unknown modes, must stop probing.
                        return rows.next() ? "" : value;
                    }
                }
            }, DbxJdbcPlugin::optionalKingbaseDiscovery);
            if (mode != null) return mode.trim();
        }
        return null;
    }

    private static boolean kingbaseCatalogExists(Connection conn, String catalog) throws SQLException {
        return Boolean.TRUE.equals(kingbaseProbe(conn, () -> {
            try (Statement statement = conn.createStatement();
                 ResultSet ignored = statement.executeQuery("SELECT 1 FROM " + catalog + " WHERE 1 = 0")) {
                return true;
            }
        }, DbxJdbcPlugin::optionalKingbaseDiscovery));
    }

    private static String kingbaseCompatibilityTablesSql() {
        return """
            SELECT CAST(table_name AS varchar(256)) AS table_name,
                CASE UPPER(CAST(table_type AS varchar(64)))
                    WHEN 'VIEW' THEN 'VIEW'
                    WHEN 'MATERIALIZED VIEW' THEN 'MATERIALIZED_VIEW'
                    ELSE 'TABLE'
                END AS table_type,
                NULL AS remarks
            FROM information_schema.tables
            WHERE CAST(table_schema AS varchar(256)) = ?
                AND UPPER(CAST(table_type AS varchar(64))) IN ('BASE TABLE', 'TABLE', 'VIEW', 'MATERIALIZED VIEW')
            ORDER BY CAST(table_name AS varchar(256))
            """;
    }

    private static String kingbasePostgresTablesSql() {
        return """
            SELECT CAST(c.relname AS varchar(256)) AS table_name,
                CASE c.relkind
                    WHEN 'v' THEN 'VIEW'
                    WHEN 'm' THEN 'MATERIALIZED_VIEW'
                    WHEN 'f' THEN 'FOREIGN TABLE'
                    ELSE 'TABLE'
                END AS table_type,
                CAST(obj_description(c.oid) AS varchar(4000)) AS remarks
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = ?
                AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            ORDER BY c.relname
            """;
    }

    private static String kingbaseCastSafeTablesSql() {
        return """
            SELECT table_name, table_type, remarks
            FROM (
                SELECT CAST(c.relname AS varchar(256)) AS table_name,
                    'TABLE' AS table_type,
                    CAST(d.description AS varchar(4000)) AS remarks
                FROM sys_catalog.sys_class c
                JOIN sys_catalog.sys_namespace n
                    ON CAST(n.oid AS varchar(64)) = CAST(c.relnamespace AS varchar(64))
                LEFT JOIN sys_catalog.sys_description d
                    ON CAST(d.objoid AS varchar(64)) = CAST(c.oid AS varchar(64)) AND d.objsubid = 0
                WHERE CAST(n.nspname AS varchar(256)) = ?
                    AND (
                        EXISTS (
                            SELECT 1 FROM sys_catalog.sys_tables t
                            WHERE CAST(t.schemaname AS varchar(256)) = CAST(n.nspname AS varchar(256))
                                AND CAST(t.tablename AS varchar(256)) = CAST(c.relname AS varchar(256))
                        )
                        OR EXISTS (
                            SELECT 1 FROM sys_catalog.sys_foreign_table ft
                            WHERE CAST(ft.ftrelid AS varchar(64)) = CAST(c.oid AS varchar(64))
                        )
                    )
                UNION ALL
                SELECT CAST(v.viewname AS varchar(256)) AS table_name,
                    'VIEW' AS table_type,
                    CAST(d.description AS varchar(4000)) AS remarks
                FROM sys_catalog.sys_views v
                JOIN sys_catalog.sys_namespace n
                    ON CAST(n.nspname AS varchar(256)) = CAST(v.schemaname AS varchar(256))
                JOIN sys_catalog.sys_class c
                    ON CAST(c.relnamespace AS varchar(64)) = CAST(n.oid AS varchar(64))
                    AND CAST(c.relname AS varchar(256)) = CAST(v.viewname AS varchar(256))
                LEFT JOIN sys_catalog.sys_description d
                    ON CAST(d.objoid AS varchar(64)) = CAST(c.oid AS varchar(64)) AND d.objsubid = 0
                WHERE CAST(v.schemaname AS varchar(256)) = ?
                UNION ALL
                SELECT CAST(mv.matviewname AS varchar(256)) AS table_name,
                    'MATERIALIZED_VIEW' AS table_type,
                    CAST(d.description AS varchar(4000)) AS remarks
                FROM sys_catalog.sys_matviews mv
                JOIN sys_catalog.sys_namespace n
                    ON CAST(n.nspname AS varchar(256)) = CAST(mv.schemaname AS varchar(256))
                JOIN sys_catalog.sys_class c
                    ON CAST(c.relnamespace AS varchar(64)) = CAST(n.oid AS varchar(64))
                    AND CAST(c.relname AS varchar(256)) = CAST(mv.matviewname AS varchar(256))
                LEFT JOIN sys_catalog.sys_description d
                    ON CAST(d.objoid AS varchar(64)) = CAST(c.oid AS varchar(64)) AND d.objsubid = 0
                WHERE CAST(mv.schemaname AS varchar(256)) = ?
            ) metadata_tables
            ORDER BY table_name
            """;
    }

    private static boolean kingbasePrefersPgCatalog(Connection conn) throws SQLException {
        if (conn.getAutoCommit()) return false;
        // Check visibility on this connection before trying an absent
        // sys_catalog in a manual transaction. Some drivers hide system schemas.
        return Boolean.TRUE.equals(kingbaseProbe(conn, () -> {
            boolean pg = false;
            DatabaseMetaData metadata = conn.getMetaData();
            if (metadata == null) return false;
            try (ResultSet schemas = metadata.getSchemas()) {
                if (schemas == null) return false;
                while (schemas.next()) {
                    String schema = schemas.getString("TABLE_SCHEM");
                    if ("sys_catalog".equalsIgnoreCase(schema)) return false;
                    if ("pg_catalog".equalsIgnoreCase(schema)) pg = true;
                }
            }
            return pg;
        }, DbxJdbcPlugin::optionalKingbaseDiscovery));
    }

    private static String kingbaseViewDefinition(Connection conn, String sql, String schema, String name,
        SQLException unavailable) throws SQLException {
        return kingbaseProbe(conn, () -> {
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                ps.setString(1, schema);
                ps.setString(2, name);
                try (ResultSet rows = ps.executeQuery()) {
                    return rows.next() ? emptyToNull(rows.getString(1)) : null;
                }
            }
        }, error -> {
            String code = error.getSQLState();
            if (!("42883".equals(code) || "42P01".equals(code)
                || "3F000".equals(code) || "42703".equals(code))) return false;
            unavailable.addSuppressed(error);
            return true;
        });
    }

    static String kingbaseViewSource(Connection conn, String schema, String name, boolean materialized)
        throws SQLException {
        SQLException unavailable = new SQLException("View definition unavailable");
        if (!materialized) {
            String definition = kingbaseViewDefinition(conn,
                "SELECT view_definition FROM information_schema.views WHERE table_schema = ? AND table_name = ?",
                schema, name, unavailable);
            if (definition != null) return definition;
        }
        String kind = materialized ? "m" : "v";
        List<String> prefixes = kingbasePrefersPgCatalog(conn) ? List.of("pg", "sys") : List.of("sys", "pg");
        for (String prefix : prefixes) {
            String catalog = prefix + "_catalog." + prefix;
            String lookup = "(c.oid) FROM " + catalog + "_class c JOIN " + catalog
                + "_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ? AND c.relname = ? AND c.relkind = '" + kind + "'";
            // Some releases expose sys_catalog but only the pg_get_viewdef function.
            if (prefix.equals("sys")) {
                String definition = kingbaseViewDefinition(conn, "SELECT sys_get_viewdef" + lookup, schema, name, unavailable);
                if (definition != null) return definition;
            }
            String definition = kingbaseViewDefinition(conn, "SELECT pg_get_viewdef" + lookup, schema, name, unavailable);
            if (definition != null) return definition;
        }
        throw unavailable;
    }

    private static String kingbaseEffectiveSchema(Connection conn, String schema) {
        String effectiveSchema = emptyToNull(schema);
        if (effectiveSchema != null) {
            return effectiveSchema;
        }
        try {
            effectiveSchema = emptyToNull(conn.getSchema());
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
        return effectiveSchema == null ? "PUBLIC" : effectiveSchema;
    }

    private static JsonNode kingbaseGetColumns(Connection conn, String schema, String table) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String effectiveSchema = kingbaseEffectiveSchema(conn, schema);
        Set<String> primaryKeys = kingbasePrimaryKeys(conn, effectiveSchema, table);
        String sql = "SELECT a.attname AS column_name, " +
            "CASE WHEN t.typname = 'json' THEN 'json' WHEN t.typname = '_json' THEN 'json[]' ELSE format_type(a.atttypid, a.atttypmod) END AS data_type, " +
            "NOT a.attnotnull AS is_nullable, " +
            "sys_get_expr(ad.adbin, ad.adrelid) AS column_default, " +
            "d.description AS column_comment, " +
            "CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 " +
            "THEN ((a.atttypmod - 4) >> 16) & 65535 ELSE NULL END AS numeric_precision, " +
            "CASE WHEN t.typname = 'numeric' AND a.atttypmod > 0 " +
            "THEN (a.atttypmod - 4) & 65535 ELSE NULL END AS numeric_scale, " +
            "CASE WHEN t.typname IN ('varchar', 'bpchar') AND a.atttypmod > 0 " +
            "THEN a.atttypmod - 4 ELSE NULL END AS character_maximum_length " +
            "FROM sys_catalog.sys_attribute a " +
            "JOIN sys_catalog.sys_type t ON t.oid = a.atttypid " +
            "JOIN sys_catalog.sys_class c ON c.oid = a.attrelid " +
            "JOIN sys_catalog.sys_namespace n ON n.oid = c.relnamespace " +
            "LEFT JOIN sys_catalog.sys_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum " +
            "LEFT JOIN sys_catalog.sys_description d ON d.objoid = a.attrelid AND d.objsubid = a.attnum " +
            "WHERE n.nspname = " + sqlString(effectiveSchema) +
            " AND c.relname = " + sqlString(table) + " " +
            "AND a.attnum > 0 AND NOT a.attisdropped " +
            "ORDER BY a.attnum";
        try (Statement statement = conn.createStatement()) {
            try (ResultSet rs = statement.executeQuery(sql)) {
                while (rs.next()) {
                    String name = rs.getString("column_name");
                    ObjectNode item = columnNode(result, name);
                    item.put("data_type", rs.getString("data_type"));
                    item.put("is_nullable", rs.getBoolean("is_nullable"));
                    putNullablePreferValue(item, "column_default", rs.getString("column_default"));
                    item.put("is_primary_key", primaryKeys.contains(name));
                    item.putNull("extra");
                    putNullablePreferValue(item, "comment", rs.getString("column_comment"));
                    putNullableInt(item, "numeric_precision", rs.getObject("numeric_precision"));
                    putNullableInt(item, "numeric_scale", rs.getObject("numeric_scale"));
                    putNullableInt(item, "character_maximum_length", rs.getObject("character_maximum_length"));
                }
            }
        }
        return result;
    }

    private static Set<String> kingbasePrimaryKeys(Connection conn, String schema, String table) {
        Set<String> primaryKeys = new HashSet<>();
        String sql = "SELECT a.attname AS column_name " +
            "FROM sys_catalog.sys_constraint co " +
            "JOIN sys_catalog.sys_class c ON c.oid = co.conrelid " +
            "JOIN sys_catalog.sys_namespace n ON n.oid = c.relnamespace " +
            "JOIN LATERAL (SELECT unnest(co.conkey) AS attnum, generate_series(1, array_length(co.conkey, 1)) AS ord) AS pk_cols ON true " +
            "JOIN sys_catalog.sys_attribute a ON a.attrelid = c.oid AND a.attnum = pk_cols.attnum " +
            "WHERE co.contype = 'p' " +
            "AND n.nspname = " + sqlString(schema) + " " +
            "AND c.relname = " + sqlString(table) + " " +
            "ORDER BY pk_cols.ord";
        try (Statement statement = conn.createStatement()) {
            try (ResultSet rs = statement.executeQuery(sql)) {
                while (rs.next()) {
                    primaryKeys.add(rs.getString("column_name"));
                }
            }
        } catch (SQLException ignored) {
            return Collections.emptySet();
        }
        return primaryKeys;
    }

    private static boolean isKingbaseUrl(String url) {
        return urlMatchesPrefix(url, "jdbc:kingbase:") || urlMatchesPrefix(url, "jdbc:kingbase8:");
    }

    // --- Zenith (GaussDB 100) metadata methods ---
    //
    // The Zenith driver's DatabaseMetaData queries Oracle's ALL_* views, which
    // Zenith does not have (its dictionary is DB_*/ADM_*/MY_*), so getSchemas(),
    // getTables(), getColumns() and getIndexInfo() all fail with GS-00843, and
    // getSchemas(String, String) / Connection.getSchema() are unimplemented.
    // Zenith has no catalogs: schema = user. Read the DB_* views directly.

    private static final String ZENITH_DRIVER_CLASS = "com.huawei.gauss.jdbc.ZenithDriver";

    static boolean isZenithConnection(JsonNode connection) {
        if (urlMatchesPrefix(optionalText(connection, "connection_string"), "jdbc:zenith:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        return driverClass != null && ZENITH_DRIVER_CLASS.equals(driverClass.trim());
    }

    private static boolean isZenithConnection(JsonNode connection, Connection conn) {
        if (isZenithConnection(connection)) {
            return true;
        }
        try {
            DatabaseMetaData meta = conn.getMetaData();
            String product = meta == null ? null : meta.getDatabaseProductName();
            return product != null && product.regionMatches(true, 0, "Zenith", 0, 6);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return false;
        }
    }

    private static String zenithEffectiveSchema(Connection conn, String schema) throws SQLException {
        if (schema != null && !schema.isBlank()) {
            return zenithResolveOwner(conn, schema);
        }
        try (Statement stmt = conn.createStatement(); ResultSet rs = stmt.executeQuery("SELECT USER FROM DUAL")) {
            String current = rs.next() ? rs.getString(1) : null;
            if (current != null && !current.isBlank()) {
                return current;
            }
        } catch (SQLException ignored) {
        }
        String username = conn.getMetaData().getUserName();
        if (username == null || username.isBlank()) {
            // An empty owner would make every dictionary query silently return nothing.
            throw new SQLException("Unable to determine the current Zenith user; specify a schema explicitly");
        }
        return zenithResolveOwner(conn, username);
    }

    private static String zenithResolveOwner(Connection conn, String owner) throws SQLException {
        String sql = "SELECT USERNAME FROM DB_USERS WHERE USERNAME = ?";
        String exact = oracleFindIdentifier(conn, sql, owner);
        if (exact != null) {
            return exact;
        }
        exact = oracleFindIdentifier(conn, sql, owner.toUpperCase(Locale.ROOT));
        return exact == null ? owner : exact;
    }

    private static String zenithResolveTable(Connection conn, String owner, String table) throws SQLException {
        String sql = "SELECT OBJECT_NAME FROM DB_OBJECTS WHERE OWNER = ? AND OBJECT_NAME = ?";
        String exact = oracleFindIdentifier(conn, sql, owner, table);
        if (exact != null) {
            return exact;
        }
        exact = oracleFindIdentifier(conn, sql, owner, table.toUpperCase(Locale.ROOT));
        return exact == null ? table : exact;
    }

    private static JsonNode zenithListSchemas(Connection conn) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        try (Statement stmt = conn.createStatement();
             ResultSet rs = stmt.executeQuery("SELECT USERNAME FROM DB_USERS ORDER BY USERNAME")) {
            while (rs.next()) {
                String name = rs.getString(1);
                if (name != null && !name.isBlank()) {
                    result.add(name);
                }
            }
        } catch (SQLException e) {
            // Without DB_USERS access the login user's own schema is still browsable.
            // If that fallback fails too, report the original DB_USERS error.
            try {
                result.add(zenithEffectiveSchema(conn, null));
            } catch (SQLException fallback) {
                e.addSuppressed(fallback);
                throw e;
            }
        }
        return result;
    }

    private static JsonNode zenithListTables(Connection conn, String owner, boolean objectNodes, String schemaLabel)
        throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String tableSql =
            "SELECT t.TABLE_NAME AS NAME, c.COMMENTS AS COMMENTS FROM DB_TABLES t " +
            "LEFT JOIN DB_TAB_COMMENTS c ON c.OWNER = t.OWNER AND c.TABLE_NAME = t.TABLE_NAME " +
            "WHERE t.OWNER = ? ORDER BY t.TABLE_NAME";
        String viewSql =
            "SELECT v.VIEW_NAME AS NAME, c.COMMENTS AS COMMENTS FROM DB_VIEWS v " +
            "LEFT JOIN DB_TAB_COMMENTS c ON c.OWNER = v.OWNER AND c.TABLE_NAME = v.VIEW_NAME " +
            "WHERE v.OWNER = ? ORDER BY v.VIEW_NAME";
        appendZenithTables(result, conn, tableSql, owner, "TABLE", objectNodes, schemaLabel);
        appendZenithTables(result, conn, viewSql, owner, "VIEW", objectNodes, schemaLabel);
        return result;
    }

    private static void appendZenithTables(
        ArrayNode result,
        Connection conn,
        String sql,
        String owner,
        String type,
        boolean objectNodes,
        String schemaLabel
    ) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("NAME"));
                    item.put(objectNodes ? "object_type" : "table_type", type);
                    if (objectNodes) {
                        putNullable(item, "schema", schemaLabel);
                    }
                    putNullable(item, "comment", emptyToNull(rs.getString("COMMENTS")));
                    result.add(item);
                }
            }
        }
    }

    private static JsonNode zenithListObjects(Connection conn, String owner, String schemaLabel) throws SQLException {
        ArrayNode result = (ArrayNode) zenithListTables(conn, owner, true, schemaLabel);
        // Procedures and functions live only in DB_PROCEDURES, not in DB_OBJECTS.
        appendZenithObjects(
            result,
            conn,
            "SELECT DISTINCT OBJECT_NAME, OBJECT_TYPE FROM DB_PROCEDURES " +
                "WHERE OWNER = ? AND OBJECT_TYPE IN ('PROCEDURE', 'FUNCTION') ORDER BY OBJECT_TYPE, OBJECT_NAME",
            owner,
            null,
            schemaLabel
        );
        appendZenithObjects(
            result,
            conn,
            "SELECT SEQUENCE_NAME FROM DB_SEQUENCES WHERE SEQUENCE_OWNER = ? ORDER BY SEQUENCE_NAME",
            owner,
            "SEQUENCE",
            schemaLabel
        );
        appendZenithObjects(
            result,
            conn,
            "SELECT SYNONYM_NAME FROM DB_SYNONYMS WHERE OWNER = ? ORDER BY SYNONYM_NAME",
            owner,
            "SYNONYM",
            schemaLabel
        );
        return result;
    }

    private static void appendZenithObjects(
        ArrayNode result,
        Connection conn,
        String sql,
        String owner,
        String objectType,
        String schemaLabel
    ) {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString(1));
                    item.put("object_type", objectType == null ? rs.getString(2) : objectType);
                    putNullable(item, "schema", schemaLabel);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        } catch (SQLException ignored) {
            // Routines, sequences and synonyms are optional; they must not hide tables.
        }
    }

    private static JsonNode zenithGetColumns(Connection conn, String owner, String table) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String resolvedTable = zenithResolveTable(conn, owner, table);
        Set<String> pks = zenithPrimaryKeys(conn, owner, resolvedTable);
        // The driver's getColumns() reports DATA_TYPE=0, shifts precision/scale and
        // drops comments and defaults, so the dictionary view is the only reliable source.
        String sql =
            "SELECT c.DATA_DEFAULT, c.COLUMN_NAME, c.DATA_TYPE, c.DATA_LENGTH, c.DATA_PRECISION, c.DATA_SCALE, " +
            "c.CHAR_LENGTH, c.NULLABLE, c.AUTO_INCREMENT, m.COMMENTS " +
            "FROM DB_TAB_COLUMNS c " +
            "LEFT JOIN DB_COL_COMMENTS m ON m.OWNER = c.OWNER AND m.TABLE_NAME = c.TABLE_NAME AND m.COLUMN_NAME = c.COLUMN_NAME " +
            "WHERE c.OWNER = ? AND c.TABLE_NAME = ? ORDER BY c.COLUMN_ID";
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, resolvedTable);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String dataDefault = rs.getString("DATA_DEFAULT");
                    String name = rs.getString("COLUMN_NAME");
                    String dataType = rs.getString("DATA_TYPE");
                    ObjectNode item = columnNode(result, name);
                    item.put("data_type", dataType);
                    item.put("is_nullable", !"N".equalsIgnoreCase(rs.getString("NULLABLE")));
                    putNullablePreferValue(item, "column_default", dataDefault == null ? null : dataDefault.trim());
                    item.put("is_primary_key", pks.contains(name));
                    if ("Y".equalsIgnoreCase(rs.getString("AUTO_INCREMENT"))) {
                        item.put("extra", "auto_increment");
                    } else {
                        item.putNull("extra");
                    }
                    putNullablePreferValue(item, "comment", rs.getString("COMMENTS"));
                    putNullableInt(item, "numeric_precision", rs.getObject("DATA_PRECISION"));
                    putNullableInt(item, "numeric_scale", rs.getObject("DATA_SCALE"));
                    putNullableInt(
                        item,
                        "character_maximum_length",
                        zenithCharacterLength(dataType, rs.getObject("CHAR_LENGTH"), rs.getObject("DATA_LENGTH"))
                    );
                }
            }
        }
        return result;
    }

    private static final Set<String> ZENITH_LENGTH_TYPES = Set.of(
        "CHAR", "NCHAR", "VARCHAR", "VARCHAR2", "NVARCHAR", "NVARCHAR2", "BINARY", "VARBINARY", "RAW"
    );

    static Object zenithCharacterLength(String dataType, Object charLength, Object dataLength) {
        if (charLength instanceof Number number && number.intValue() > 0) {
            return number;
        }
        // DATA_LENGTH is the storage size in bytes, which only means "length" for string/binary types.
        String type = dataType == null ? "" : dataType.trim().toUpperCase(Locale.ROOT);
        return ZENITH_LENGTH_TYPES.contains(type) ? dataLength : null;
    }

    private static Set<String> zenithPrimaryKeys(Connection conn, String owner, String table) {
        String sql = "SELECT COLUMNS FROM DB_INDEXES WHERE OWNER = ? AND TABLE_NAME = ? AND IS_PRIMARY = 'Y'";
        Set<String> keys = new LinkedHashSet<>();
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, table);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    keys.addAll(splitZenithIndexColumns(rs.getString(1)));
                }
            }
        } catch (SQLException ignored) {
            // Primary-key flags are optional detail; the column list must still load.
        }
        return keys;
    }

    /** DB_INDEXES.COLUMNS is a ", "-separated column list, e.g. "ORDER_ID, REGION_ID, STATUS". */
    static List<String> splitZenithIndexColumns(String columns) {
        List<String> result = new ArrayList<>();
        if (columns == null) {
            return result;
        }
        for (String column : columns.split(",")) {
            String trimmed = column.trim();
            if (!trimmed.isEmpty()) {
                result.add(trimmed);
            }
        }
        return result;
    }

    private static JsonNode zenithListIndexes(Connection conn, String owner, String table) {
        // DB_IND_COLUMNS has no OWNER column; it joins on INDEX_OWNER.
        String sql =
            "SELECT i.INDEX_NAME, i.IS_PRIMARY, i.IS_UNIQUE, ic.COLUMN_NAME FROM DB_INDEXES i " +
            "JOIN DB_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME " +
            "WHERE i.OWNER = ? AND i.TABLE_NAME = ? ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION";
        LinkedHashMap<String, ObjectNode> indexes = new LinkedHashMap<>();
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, table);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString("INDEX_NAME");
                    ObjectNode item = indexes.get(name);
                    if (item == null) {
                        item = indexNode(
                            name,
                            "Y".equalsIgnoreCase(rs.getString("IS_UNIQUE")),
                            "Y".equalsIgnoreCase(rs.getString("IS_PRIMARY")),
                            null
                        );
                        indexes.put(name, item);
                    }
                    String column = rs.getString("COLUMN_NAME");
                    if (column != null && !column.isBlank()) {
                        ((ArrayNode) item.path("columns")).add(column);
                    }
                }
            }
        } catch (SQLException ignored) {
            // Index metadata is optional detail, matching the other index readers.
            indexes.clear();
        }
        ArrayNode result = MAPPER.createArrayNode();
        indexes.values().forEach(result::add);
        return result;
    }

    private static JsonNode zenithObjectSource(Connection conn, String owner, String name, String objectType)
        throws SQLException {
        String normalizedType = normalizeObjectType(objectType);
        String source;
        if ("VIEW".equals(normalizedType)) {
            String text = zenithSingleText(conn, "SELECT TEXT FROM DB_VIEWS WHERE OWNER = ? AND VIEW_NAME = ?", owner, name);
            source = "CREATE OR REPLACE VIEW " + zenithQuoteIdentifier(owner) + "." + zenithQuoteIdentifier(name) + " AS\n" + text;
        } else if ("PROCEDURE".equals(normalizedType) || "FUNCTION".equals(normalizedType)) {
            // DB_SOURCE.LINE is NULL on Zenith, so the routine body must come from DB_PROCEDURES.SOURCE.
            source = zenithSingleText(
                conn,
                "SELECT SOURCE FROM DB_PROCEDURES WHERE OWNER = ? AND OBJECT_NAME = ? AND OBJECT_TYPE = ?",
                owner,
                stripRoutineSignature(name),
                normalizedType
            );
        } else {
            throw new SQLException("Object source is not supported by this JDBC driver");
        }
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        item.put("object_type", objectType);
        putNullable(item, "schema", owner);
        item.put("source", source);
        // Read-only until the generated DDL has been verified against a live Zenith server.
        item.put("editable", false);
        return item;
    }

    private static String zenithSingleText(Connection conn, String sql, String... params) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            for (int i = 0; i < params.length; i++) {
                ps.setString(i + 1, params[i]);
            }
            try (ResultSet rs = ps.executeQuery()) {
                if (!rs.next()) {
                    throw new SQLException("Object source not found");
                }
                String text = rs.getString(1);
                return text == null ? "" : text;
            }
        }
    }

    private static String zenithQuoteIdentifier(String identifier) {
        return "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    private static boolean isSybaseConnection(JsonNode connection) {
        String url = optionalText(connection, "connection_string");
        if (urlMatchesPrefix(url, "jdbc:sybase:") || urlMatchesPrefix(url, "jdbc:jtds:sybase:")) {
            return true;
        }
        String driverClass = optionalText(connection, "jdbc_driver_class");
        if (driverClass == null) {
            return false;
        }
        String normalized = driverClass.toLowerCase(Locale.ROOT);
        return normalized.contains("sybdriver") || normalized.contains("sybase");
    }

    private static String quoteAnsiIdentifier(String identifier) {
        return "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    private static String sqlString(String value) {
        return "'" + (value == null ? "" : value).replace("'", "''") + "'";
    }

    private static JdbcMetadataIdentity appendColumns(
        ArrayNode result,
        DatabaseMetaData meta,
        String catalog,
        String schema,
        String table
    ) throws SQLException {
        String schemaPattern = escapeJdbcMetadataPattern(meta, schema);
        String tablePattern = escapeJdbcMetadataPattern(meta, table);
        JdbcMetadataIdentity target = new JdbcMetadataIdentity(catalog, schema, table);
        int before = result.size();
        JdbcMetadataIdentity identity = appendMatchingColumns(result, meta, target, schemaPattern, tablePattern);
        if (result.size() == before && (!tablePattern.equals(table) || (schema != null && !schema.equals(schemaPattern)))) {
            return appendMatchingColumns(result, meta, target, schema, table);
        }
        return identity;
    }

    private static JdbcMetadataIdentity appendMatchingColumns(
        ArrayNode result,
        DatabaseMetaData meta,
        JdbcMetadataIdentity target,
        String schemaPattern,
        String tablePattern
    ) throws SQLException {
        String catalog = target.catalog();
        String schema = target.schema();
        String table = target.table();
        JdbcMetadataIdentity identity = target;
        boolean identityResolved = false;
        try (ResultSet rs = meta.getColumns(catalog, schemaPattern, tablePattern, "%")) {
            while (rs.next()) {
                // A driver without pattern escaping may return columns of
                // neighboring tables for names containing '_' or '%'.
                if ((schema != null && (schema.contains("_") || schema.contains("%"))
                    && !schema.equals(metadataIdentityValue(rs, "TABLE_SCHEM", schema, false)))
                    || ((table.contains("_") || table.contains("%"))
                    && !table.equals(metadataIdentityValue(rs, "TABLE_NAME", table, false)))) {
                    continue;
                }
                if (!identityResolved) {
                    identity = new JdbcMetadataIdentity(
                        metadataIdentityValue(rs, "TABLE_CAT", catalog, true),
                        metadataIdentityValue(rs, "TABLE_SCHEM", schema, true),
                        metadataIdentityValue(rs, "TABLE_NAME", table, false)
                    );
                    identityResolved = true;
                }
                String name = rs.getString("COLUMN_NAME");
                ObjectNode item = columnNode(result, name);
                item.put("data_type", rs.getString("TYPE_NAME"));
                item.put("is_nullable", columnIsNullable(rs));
                putNullablePreferValue(item, "column_default", rs.getString("COLUMN_DEF"));
                item.put("is_primary_key", false);
                item.putNull("extra");
                putNullablePreferValue(item, "comment", rs.getString("REMARKS"));
                putNullableInt(item, "numeric_precision", rs.getObject("COLUMN_SIZE"));
                putNullableInt(item, "numeric_scale", rs.getObject("DECIMAL_DIGITS"));
                putNullableInt(item, "character_maximum_length", rs.getObject("COLUMN_SIZE"));
            }
        }
        return identity;
    }

    private static String metadataIdentityValue(ResultSet rs, String field, String fallback, boolean nullIsMeaningful) {
        try {
            String value = rs.getString(field);
            if (value == null) {
                return nullIsMeaningful ? null : fallback;
            }
            return value.isBlank() ? fallback : value;
        } catch (SQLException ignored) {
            return fallback;
        }
    }

    private static void markPrimaryKeyColumns(ArrayNode columns, Set<String> primaryKeys) {
        Map<String, ObjectNode> exactMatches = new HashMap<>();
        Map<String, ObjectNode> caseInsensitiveMatches = new HashMap<>();
        for (JsonNode column : columns) {
            if (!(column instanceof ObjectNode objectNode)) {
                continue;
            }
            String columnName = objectNode.path("name").asText();
            exactMatches.put(columnName, objectNode);
            String normalizedName = columnName.toLowerCase(Locale.ROOT);
            if (caseInsensitiveMatches.containsKey(normalizedName)) {
                caseInsensitiveMatches.put(normalizedName, null);
            } else {
                caseInsensitiveMatches.put(normalizedName, objectNode);
            }
        }
        for (String primaryKey : primaryKeys) {
            if (primaryKey == null) {
                continue;
            }
            ObjectNode exactMatch = exactMatches.get(primaryKey);
            if (exactMatch != null) {
                exactMatch.put("is_primary_key", true);
                continue;
            }
            ObjectNode caseInsensitiveMatch = caseInsensitiveMatches.get(primaryKey.toLowerCase(Locale.ROOT));
            if (caseInsensitiveMatch != null) {
                caseInsensitiveMatch.put("is_primary_key", true);
            }
        }
    }

    private record JdbcMetadataIdentity(String catalog, String schema, String table) {}

    private static boolean columnIsNullable(ResultSet rs) throws SQLException {
        try {
            String isNullableStr = rs.getString("IS_NULLABLE");
            if ("YES".equalsIgnoreCase(isNullableStr)) {
                return true;
            }
            if ("NO".equalsIgnoreCase(isNullableStr)) {
                return false;
            }
        } catch (SQLException ignored) {
        }
        return rs.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls;
    }

    private static void mergeShowFullColumnMetadata(Connection conn, ArrayNode result, String schema, String table) {
        String target = qualifiedJdbcTableName(schema, table);
        try (Statement statement = conn.createStatement(); ResultSet rs = statement.executeQuery("SHOW FULL COLUMNS FROM " + target)) {
            int fieldIndex = resultSetColumnIndex(rs, "Field");
            int typeIndex = resultSetColumnIndex(rs, "Type");
            int extraIndex = resultSetColumnIndex(rs, "Extra");
            int commentIndex = resultSetColumnIndex(rs, "Comment");
            if (fieldIndex <= 0) {
                return;
            }
            while (rs.next()) {
                String name = rs.getString(fieldIndex);
                if (name != null) {
                    ObjectNode item = columnNode(result, name);
                    if (typeIndex > 0) {
                        putNullablePreferValue(item, "data_type", rs.getString(typeIndex));
                    }
                    if (extraIndex > 0) {
                        putNullablePreferValue(item, "extra", rs.getString(extraIndex));
                    }
                    if (commentIndex > 0) {
                        putNullablePreferValue(item, "comment", rs.getString(commentIndex));
                    }
                }
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
        }
    }

    private static String qualifiedJdbcTableName(String schema, String table) {
        String tableName = quoteJdbcIdentifier(table);
        String schemaName = emptyToNull(schema);
        return schemaName == null ? tableName : quoteJdbcIdentifier(schemaName) + "." + tableName;
    }

    private static int resultSetColumnIndex(ResultSet rs, String label) throws SQLException {
        ResultSetMetaData meta = rs.getMetaData();
        for (int i = 1; i <= meta.getColumnCount(); i++) {
            if (label.equalsIgnoreCase(meta.getColumnLabel(i)) || label.equalsIgnoreCase(meta.getColumnName(i))) {
                return i;
            }
        }
        return -1;
    }

    private static void closeSharedConnection() {
        JdbcConnectionState state = connectionState();
        closeAllQuerySessions();
        if (state.nativeLegacyJob != null) state.nativeLegacyJob.dispose();
        if (state.nativeJobSession != null) state.nativeJobSession.dispose();
        state.largeValues.clear();
        if (state.sharedConnection != null) {
            if (state.manualTransactionActive) {
                try {
                    state.sharedConnection.rollback();
                } catch (SQLException ignored) {
                }
            }
            try {
                state.sharedConnection.close();
            } catch (SQLException ignored) {
            }
            state.sharedConnection = null;
            state.sharedConnectionKey = "";
        }
        state.manualTransactionActive = false;
    }

    private static String driverKey(JsonNode connection) {
        return optionalText(connection, "jdbc_driver_class") + "|" + connection.path("jdbc_driver_paths").toString();
    }

    private static String connectionKey(JsonNode connection) {
        String connectionString = optionalText(connection, "connection_string");
        if (usesPostgresDatabaseRouting(connectionString)) connectionString = jdbcUrl(connection);
        String jdbcxSecurityKey = isJdbcxUrl(connectionString)
            ? "|jdbcxHighPrivilegeExtensions=" + jdbcxHighPrivilegeExtensionsEnabled(connection)
            : "";
        return connectionString
            + "|" + optionalText(connection, "url_params")
            + "|" + optionalText(connection, "username")
            + "|" + optionalText(connection, "password")
            + "|" + connection.path("sysdba").asBoolean(false)
            + jdbcxSecurityKey;
    }

    private static Set<String> primaryKeys(DatabaseMetaData meta, String database, String schema, String table) throws SQLException {
        Set<String> primaryKeys = new HashSet<>();
        try (ResultSet rs = meta.getPrimaryKeys(emptyToNull(database), emptyToNull(schema), table)) {
            while (rs.next()) {
                primaryKeys.add(rs.getString("COLUMN_NAME"));
            }
        }
        return primaryKeys;
    }

    private static Set<String> safePrimaryKeys(DatabaseMetaData meta, String database, String schema, String table) {
        try {
            return primaryKeys(meta, database, schema, table);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return Collections.emptySet();
        }
    }

    // --- Oracle-specific metadata methods ---

    private static boolean isOracleUrl(String url) {
        return url != null && url.regionMatches(true, 0, "jdbc:oracle:", 0, 12);
    }

    static String jdbcUrlWithPasswordKey(String url, String password) {
        if (url == null || password == null || password.isBlank() || !isSqliteUrl(url)) {
            return url;
        }
        if (!urlHasQueryParam(url, "cipher") || urlHasQueryParam(url, "key")) {
            return url;
        }
        return appendJdbcUrlParam(url, "key", password);
    }

    static List<Map<String, Object>> connectionParameters(JsonNode connection) throws SQLException {
        String url = jdbcUrl(connection);
        if (url == null || url.isBlank()) return List.of();
        Properties properties = new Properties();
        String username = optionalText(connection, "username");
        String password = optionalText(connection, "password");
        if (username != null) properties.setProperty("user", username);
        if (password != null) properties.setProperty("password", password);
        Driver driver = registeredDriver == null ? DriverManager.getDriver(url) : registeredDriver;
        return JdbcConnectionParameters.describe(driver, url, properties);
    }

    static String jdbcUrl(JsonNode connection) {
        String url = appendJdbcUrlParams(optionalText(connection, "connection_string"), optionalText(connection, "url_params"));
        url = postgresDatabaseUrl(url, postgresDatabase(connection));
        return jdbcUrlWithPasswordKey(url, optionalText(connection, "password"));
    }

    private static boolean isPanweiJdbcUrl(String url) {
        return urlMatchesPrefix(url, "jdbc:panweidb:");
    }

    private static boolean usesPostgresDatabaseRouting(String url) {
        // Kingbase also needs to select the physical database before probing database_mode.
        return url != null && (url.startsWith("jdbc:postgresql:") || isPanweiJdbcUrl(url) || isKingbaseUrl(url));
    }

    private static String postgresDatabase(JsonNode node) {
        String database = node.path("database").asText(null);
        return database == null || database.isBlank() ? null : database;
    }

    private static String postgresDatabaseUrl(String url, String database) {
        if (!usesPostgresDatabaseRouting(url)) return url;
        boolean kingbase = isKingbaseUrl(url);
        String prefix = url.substring(0, url.indexOf(':', "jdbc:".length()) + 1);
        int queryStart = url.indexOf('?');
        String location = url.substring(prefix.length(), queryStart < 0 ? url.length() : queryStart);
        // A saved endpoint with no initial database has no slash. Kingbase
        // requires the separator even when the driver chooses the default.
        if (kingbase && location.startsWith("//") && location.indexOf('/', 2) < 0) {
            if (location.length() == 2) throw new IllegalArgumentException("Missing Kingbase JDBC endpoint");
            location += "/";
            if (database == null) return prefix + location + (queryStart < 0 ? "" : url.substring(queryStart));
        }
        if (database == null) return url;
        String authority = "";
        String originalDatabase = location;
        if (!kingbase && (location.equals("//") || location.equals("///"))) {
            originalDatabase = "";
        } else if (location.startsWith("//")) {
            int slash = location.indexOf('/', 2);
            if (slash < 0 || location.indexOf('/', slash + 1) >= 0) {
                throw new IllegalArgumentException("Invalid PostgreSQL JDBC URL database path");
            }
            authority = location.substring(0, slash + 1);
            originalDatabase = location.substring(slash + 1);
        } else if (location.startsWith("/")) {
            throw new IllegalArgumentException("Invalid PostgreSQL JDBC URL database path");
        }
        try {
            URLDecoder.decode(originalDatabase, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("Invalid PostgreSQL JDBC URL database encoding");
        }
        String targeted = prefix + authority + URLEncoder.encode(database, StandardCharsets.UTF_8);
        if (queryStart < 0) return targeted;
        List<String> parameters = new ArrayList<>();
        for (String part : url.substring(queryStart + 1).split("&", -1)) {
            String name = partName(part);
            // Kingbase's DBNAME option overrides the database in the URL path.
            if (name.equals("PGDBNAME") || name.equals("dbname") || (kingbase && name.equals("DBNAME"))) continue;
            parameters.add(part);
        }
        if (kingbase && parameters.isEmpty()) return targeted;
        return targeted + "?" + String.join("&", parameters);
    }

    private record JdbcUrlCredentials(String url, String username, String password) {}

    static JdbcUrlCredentials extractJdbcUrlCredentials(String url) {
        if (url == null) {
            return new JdbcUrlCredentials(null, null, null);
        }
        int queryStart = url.indexOf('?');
        if (queryStart < 0) {
            return new JdbcUrlCredentials(url, null, null);
        }

        int fragmentStart = url.indexOf('#', queryStart + 1);
        String base = url.substring(0, queryStart);
        String query = fragmentStart < 0 ? url.substring(queryStart + 1) : url.substring(queryStart + 1, fragmentStart);
        String fragment = fragmentStart < 0 ? "" : url.substring(fragmentStart);

        String username = null;
        String password = null;
        boolean foundCredential = false;
        List<String> keptParams = new ArrayList<>();
        for (String part : splitJdbcUrlParams(query)) {
            String name = partName(part);
            String key = decodeQueryPart(name).trim().toLowerCase(Locale.ROOT);
            if ("user".equals(key)) {
                username = decodeQueryPart(partValue(part));
                foundCredential = true;
            } else if ("password".equals(key)) {
                password = decodeQueryPart(partValue(part));
                foundCredential = true;
            } else {
                keptParams.add(part);
            }
        }

        if (!foundCredential) {
            return new JdbcUrlCredentials(url, null, null);
        }
        String sanitizedQuery = joinJdbcUrlParams(keptParams);
        String sanitizedUrl = sanitizedQuery.isEmpty() ? base + fragment : base + "?" + sanitizedQuery + fragment;
        return new JdbcUrlCredentials(sanitizedUrl, username, password);
    }

    private static List<String> splitJdbcUrlParams(String query) {
        List<String> result = new ArrayList<>();
        int start = 0;
        for (int i = 0; i < query.length(); i++) {
            char ch = query.charAt(i);
            if (ch == '&') {
                result.add(query.substring(start, i));
                start = i + 1;
            }
        }
        result.add(query.substring(start));
        return result;
    }

    private static String joinJdbcUrlParams(List<String> params) {
        return params.stream().filter(param -> !param.isEmpty()).collect(Collectors.joining("&"));
    }

    private static String partName(String part) {
        int equals = part.indexOf('=');
        return equals < 0 ? part : part.substring(0, equals);
    }

    private static String partValue(String part) {
        int equals = part.indexOf('=');
        return equals < 0 ? "" : part.substring(equals + 1);
    }

    private static String decodeQueryPart(String value) {
        try {
            return URLDecoder.decode(value, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException ignored) {
            return value;
        }
    }

    private static boolean isSqliteUrl(String url) {
        return url != null && url.regionMatches(true, 0, "jdbc:sqlite:", 0, 12);
    }

    private static boolean isSqliteMetadataUrl(DatabaseMetaData metadata) {
        try {
            return metadata != null && isSqliteUrl(metadata.getURL());
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return false;
        }
    }

    private static boolean urlHasQueryParam(String url, String key) {
        return jdbcUrlHasParameter(url, key);
    }

    private static boolean jdbcUrlHasParameter(String url, String key) {
        if (url == null) {
            return false;
        }
        int queryStart = url.indexOf('?');
        if (queryStart < 0) {
            return false;
        }
        int fragmentStart = url.indexOf('#', queryStart + 1);
        String query = fragmentStart < 0 ? url.substring(queryStart + 1) : url.substring(queryStart + 1, fragmentStart);
        for (String part : query.split("[&;]")) {
            int equals = part.indexOf('=');
            String name = equals < 0 ? part : part.substring(0, equals);
            if (name.equalsIgnoreCase(key)) {
                return true;
            }
        }
        return false;
    }

    private static String appendJdbcUrlParam(String url, String key, String value) {
        int fragmentStart = url.indexOf('#');
        String base = fragmentStart < 0 ? url : url.substring(0, fragmentStart);
        String fragment = fragmentStart < 0 ? "" : url.substring(fragmentStart);
        String separator = base.contains("?") ? (base.endsWith("?") || base.endsWith("&") ? "" : "&") : "?";
        String encodedValue = URLEncoder.encode(value, StandardCharsets.UTF_8);
        return base + separator + key + "=" + encodedValue + fragment;
    }

    static String appendJdbcUrlParams(String url, String urlParams) {
        if (url == null || urlParams == null || urlParams.isBlank()) {
            return url;
        }
        String params = urlParams.trim();
        while (params.startsWith("?") || params.startsWith("&") || params.startsWith(";") || params.startsWith(":")) {
            params = params.substring(1).trim();
        }
        if (params.isEmpty()) {
            return url;
        }

        int fragmentStart = url.indexOf('#');
        String base = fragmentStart < 0 ? url : url.substring(0, fragmentStart);
        String fragment = fragmentStart < 0 ? "" : url.substring(fragmentStart);
        if (jdbcUrlUsesColonProperties(base) && !params.endsWith(";")) {
            params = params + ";";
        }
        String separator = jdbcUrlParamSeparator(base);
        return base + separator + params + fragment;
    }

    private static String jdbcUrlParamSeparator(String base) {
        if (
            urlMatchesPrefix(base, "jdbc:sqlserver:") ||
            urlMatchesPrefix(base, "jdbc:dremio:") ||
            isPhoenixUrl(base)
        ) {
            return base.endsWith(";") ? "" : ";";
        }
        if (jdbcUrlUsesColonProperties(base)) {
            if (base.endsWith(":") || base.endsWith(";")) {
                return "";
            }
            return jdbcUrlHasColonProperties(base) ? ";" : ":";
        }
        return base.contains("?") ? (base.endsWith("?") || base.endsWith("&") ? "" : "&") : "?";
    }

    private static boolean jdbcUrlUsesColonProperties(String base) {
        return urlMatchesPrefix(base, "jdbc:db2:") || urlMatchesPrefix(base, "jdbc:informix-sqli:");
    }

    private static boolean jdbcUrlHasColonProperties(String base) {
        int schemeEnd = base.indexOf("://");
        if (schemeEnd < 0) {
            return false;
        }
        int pathStart = base.indexOf('/', schemeEnd + 3);
        if (pathStart < 0) {
            return false;
        }
        return base.indexOf(':', pathStart + 1) >= 0;
    }

    private static String oracleEffectiveSchema(Connection conn, String schema) throws SQLException {
        if (schema != null && !schema.isBlank()) {
            return oracleResolveOwner(conn, schema);
        }
        String username = conn.getMetaData().getUserName();
        return username == null || username.isBlank() ? username : oracleResolveOwner(conn, username);
    }

    private static String oracleResolveOwner(Connection conn, String owner) throws SQLException {
        String exact = oracleFindIdentifier(
            conn,
            "SELECT username FROM all_users WHERE username = ?",
            owner
        );
        if (exact != null) {
            return exact;
        }
        String upper = owner.toUpperCase();
        exact = oracleFindIdentifier(
            conn,
            "SELECT username FROM all_users WHERE username = ?",
            upper
        );
        return exact == null ? owner : exact;
    }

    private static String oracleResolveTable(Connection conn, String owner, String table) throws SQLException {
        String exact = oracleFindIdentifier(
            conn,
            "SELECT table_name FROM all_tab_comments WHERE owner = ? AND table_name = ?",
            owner,
            table
        );
        if (exact != null) {
            return exact;
        }
        String upper = table.toUpperCase();
        exact = oracleFindIdentifier(
            conn,
            "SELECT table_name FROM all_tab_comments WHERE owner = ? AND table_name = ?",
            owner,
            upper
        );
        return exact == null ? table : exact;
    }

    private static String oracleFindIdentifier(Connection conn, String sql, String first) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, first);
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    return rs.getString(1);
                }
            }
        } catch (SQLException ignored) {
        }
        return null;
    }

    private static String oracleFindIdentifier(Connection conn, String sql, String first, String second) throws SQLException {
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, first);
            ps.setString(2, second);
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) {
                    return rs.getString(1);
                }
            }
        } catch (SQLException ignored) {
        }
        return null;
    }

    private static JsonNode oracleListSchemas(Connection conn) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        try (Statement stmt = conn.createStatement();
             ResultSet rs = stmt.executeQuery("SELECT username FROM all_users ORDER BY username")) {
            while (rs.next()) {
                String name = rs.getString(1);
                if (name != null && !name.isBlank()) {
                    result.add(name);
                }
            }
            return result;
        } catch (SQLException e) {
            result.removeAll();
            try {
                try (ResultSet rs = conn.getMetaData().getSchemas()) {
                    appendSchemas(result, rs, false);
                }
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
            return result;
        }
    }

    private static JsonNode oracleListTables(Connection conn, String owner) throws SQLException {
        return oracleListTables(conn, owner, false);
    }

    private static JsonNode oracleListTables(Connection conn, String owner, boolean exactIdentity) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String sql =
            "SELECT table_name AS name, 'TABLE' AS table_type, comments " +
            "FROM all_tab_comments WHERE owner = ? AND table_type = 'TABLE' " +
            "UNION ALL " +
            "SELECT table_name AS name, 'VIEW' AS table_type, comments " +
            "FROM all_tab_comments WHERE owner = ? AND table_type = 'VIEW' " +
            "ORDER BY name";
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("table_type", rs.getString("table_type"));
                    putNullable(item, "comment", rs.getString("comments"));
                    result.add(item);
                }
                return result;
            }
        } catch (SQLException e) {
            if (exactIdentity) throw e;
            result.removeAll();
            try {
                appendTables(result, conn.getMetaData(), null, owner, new String[]{"TABLE", "VIEW"}, null, 0, 0, null);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
            return result;
        }
    }

    private static void oracleAppendRoutineTimestamps(Connection conn, String owner, ArrayNode page) throws SQLException {
        // 只为过滤、分页后返回的独立过程和函数补时间，不改变目录可见性或列表顺序。
        record RoutineKey(String name, String type) {}
        Map<RoutineKey, ObjectNode> routines = new LinkedHashMap<>();
        for (JsonNode item : page) {
            String type = item.path("object_type").asText();
            if ("PROCEDURE".equals(type) || "FUNCTION".equals(type)) {
                routines.put(new RoutineKey(item.path("name").asText(), type), (ObjectNode) item);
            }
        }
        // Oracle 11g 的 IN 列表至多包含 1000 项，与原生驱动保持相同的批次大小。
        List<RoutineKey> keys = new ArrayList<>(routines.keySet());
        for (int start = 0; start < keys.size(); start += 500) {
            var batch = keys.subList(start, Math.min(start + 500, keys.size()));
            String sql = "SELECT object_name, object_type, TO_CHAR(created, 'YYYY-MM-DD HH24:MI:SS'), " +
                "TO_CHAR(last_ddl_time, 'YYYY-MM-DD HH24:MI:SS') FROM all_objects " +
                "WHERE owner = ? AND subobject_name IS NULL AND object_type IN ('PROCEDURE', 'FUNCTION') " +
                "AND object_name IN (" + String.join(", ", Collections.nCopies(batch.size(), "?")) + ")";
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                ps.setString(1, owner);
                for (int i = 0; i < batch.size(); i++) ps.setString(i + 2, batch.get(i).name());
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        ObjectNode item = routines.get(new RoutineKey(rs.getString(1), rs.getString(2)));
                        if (item == null) continue;
                        putNullable(item, "created_at", rs.getString(3));
                        putNullable(item, "updated_at", rs.getString(4));
                    }
                }
            } catch (SQLException error) {
                // 可选时间列或目录不可见时，保留已有的过程列表，不用其他模式的数据替代。
                if (error.getErrorCode() == 904 || error.getErrorCode() == 942 || error.getErrorCode() == 1031) return;
                throw error;
            }
        }
    }

    private static JsonNode oracleListObjects(Connection conn, String owner, String schemaLabel) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String tableSql =
            "SELECT table_name AS name, table_type AS object_type, comments " +
            "FROM all_tab_comments WHERE owner = ? ORDER BY name";
        try (PreparedStatement ps = conn.prepareStatement(tableSql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", rs.getString("object_type"));
                    putNullable(item, "schema", schemaLabel);
                    putNullable(item, "comment", rs.getString("comments"));
                    result.add(item);
                }
            }
        } catch (SQLException e) {
            result.removeAll();
            try {
                appendTableObjects(result, conn.getMetaData(), null, owner, schemaLabel, new String[]{"TABLE", "VIEW"}, null);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        String procSql =
            "SELECT object_name AS name, object_type " +
            "FROM all_procedures WHERE owner = ? AND object_type IN ('PROCEDURE', 'FUNCTION') " +
            "AND procedure_name IS NULL ORDER BY object_name";
        try (PreparedStatement ps = conn.prepareStatement(procSql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", rs.getString("object_type"));
                    putNullable(item, "schema", schemaLabel);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        } catch (SQLException e) {
            try {
                DatabaseMetaData meta = conn.getMetaData();
                try (ResultSet rs = meta.getProcedures(null, owner, "%")) {
                    while (rs != null && rs.next()) {
                        ObjectNode item = MAPPER.createObjectNode();
                        item.put("name", rs.getString("PROCEDURE_NAME"));
                        item.put("object_type", "PROCEDURE");
                        putNullable(item, "schema", schemaLabel);
                        putNullable(item, "comment", rs.getString("REMARKS"));
                        result.add(item);
                    }
                }
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        String packageSql =
            "SELECT object_name AS name, CASE object_type WHEN 'PACKAGE BODY' THEN 'PACKAGE_BODY' ELSE object_type END AS object_type " +
            "FROM all_objects WHERE owner = ? AND object_type IN ('PACKAGE', 'PACKAGE BODY') ORDER BY object_type, object_name";
        try (PreparedStatement ps = conn.prepareStatement(packageSql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", rs.getString("object_type"));
                    putNullable(item, "schema", schemaLabel);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        } catch (SQLException ignored) {
        }
        String sequenceSql = "SELECT sequence_name AS name FROM all_sequences WHERE sequence_owner = ? ORDER BY sequence_name";
        try (PreparedStatement ps = conn.prepareStatement(sequenceSql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", "SEQUENCE");
                    putNullable(item, "schema", schemaLabel);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        } catch (SQLException ignored) {
        }
        String synonymSql = "SELECT synonym_name AS name FROM all_synonyms WHERE owner = ? ORDER BY synonym_name";
        try (PreparedStatement ps = conn.prepareStatement(synonymSql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", "SYNONYM");
                    putNullable(item, "schema", schemaLabel);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        } catch (SQLException e) {
            try {
                appendTableObjects(result, conn.getMetaData(), null, owner, schemaLabel, new String[]{"SYNONYM", "ALIAS"}, null);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        return result;
    }

    private static void oracleAppendTypeObjects(Connection conn, String owner, ArrayNode result) throws SQLException {
        String sql =
            "SELECT object_name AS name, CASE object_type WHEN 'TYPE BODY' THEN 'TYPE_BODY' ELSE object_type END AS object_type " +
            "FROM all_objects WHERE owner = ? AND object_type IN ('TYPE', 'TYPE BODY') ORDER BY object_type, object_name";
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", rs.getString("name"));
                    item.put("object_type", rs.getString("object_type"));
                    putNullable(item, "schema", owner);
                    item.putNull("comment");
                    result.add(item);
                }
            }
        }
    }

    private static JsonNode oracleListIndexes(Connection conn, String owner, String table) throws SQLException {
        return oracleListIndexes(conn, owner, table, false);
    }

    private static void appendOracleSchemaIndexes(Connection conn, String owner, ArrayNode result) throws SQLException {
        String sql = "SELECT owner, index_name, table_owner, table_name FROM all_indexes WHERE owner = ? ORDER BY index_name";
        try (PreparedStatement statement = conn.prepareStatement(sql)) {
            statement.setString(1, owner);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    ObjectNode index = MAPPER.createObjectNode();
                    index.put("name", rows.getString("index_name"));
                    index.put("object_type", "INDEX");
                    putNullable(index, "schema", rows.getString("owner"));
                    putNullable(index, "parent_schema", rows.getString("table_owner"));
                    putNullable(index, "parent_name", rows.getString("table_name"));
                    index.putNull("comment");
                    result.add(index);
                }
            }
        }
    }

    private static JsonNode oracleListIndexes(Connection conn, String owner, String table, boolean exactIdentity) throws SQLException {
        String sql =
            "SELECT ie.column_expression, i.index_name, i.uniqueness, i.index_type, ic.column_name, " +
            "ic.column_position, i.partitioned, i.visibility, ic.descend, " +
            "CASE WHEN pk.index_name IS NULL THEN 0 ELSE 1 END AS is_primary, i.owner AS index_owner " +
            "FROM all_indexes i " +
            "JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name " +
            "AND ic.table_owner = i.table_owner AND ic.table_name = i.table_name " +
            "LEFT JOIN all_ind_expressions ie ON ie.index_owner = ic.index_owner AND ie.index_name = ic.index_name " +
            "AND ie.table_owner = ic.table_owner AND ie.table_name = ic.table_name AND ie.column_position = ic.column_position " +
            "LEFT JOIN (SELECT owner, index_owner, index_name, table_name FROM all_constraints WHERE constraint_type = 'P') pk " +
            "ON pk.owner = i.table_owner AND pk.index_owner = i.owner AND pk.index_name = i.index_name AND pk.table_name = i.table_name " +
            "WHERE i.table_owner = ? AND i.table_name = ? " +
            "ORDER BY i.owner, i.index_name, ic.column_position";
        LinkedHashMap<String, ObjectNode> indexes = new LinkedHashMap<>();
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, table);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    // COLUMN_EXPRESSION is LONG on Oracle; read it before the other fields.
                    String expression = rs.getString("column_expression");
                    String name = rs.getString("index_name");
                    String indexOwner = rs.getString("index_owner");
                    String identity = MAPPER.createArrayNode().add(indexOwner).add(name).toString();
                    ObjectNode item = indexes.get(identity);
                    if (item == null) {
                        item = indexNode(
                            name,
                            "UNIQUE".equalsIgnoreCase(rs.getString("uniqueness")),
                            rs.getInt("is_primary") != 0,
                            rs.getString("index_type")
                        );
                        item.set("key_is_expression", MAPPER.createArrayNode());
                        putNullable(item, "owner", indexOwner);
                        item.set("key_directions", MAPPER.createArrayNode());
                        putNullable(item, "visibility", rs.getString("visibility"));
                        item.put("key_metadata_complete", true);
                        indexes.put(identity, item);
                    }
                    String column = rs.getString("column_name");
                    boolean isExpression = expression != null && !expression.isBlank();
                    String direction = rs.getString("descend");
                    String visibility = rs.getString("visibility");
                    String indexType = rs.getString("index_type");
                    if (rs.getInt("column_position") != item.path("columns").size() + 1
                        || !("ASC".equals(direction) || "DESC".equals(direction))
                        || !("VISIBLE".equals(visibility) || "INVISIBLE".equals(visibility))
                        || !java.util.Objects.equals(item.path("visibility").asText(null), visibility)
                        || !"NO".equals(rs.getString("partitioned"))
                        || !("NORMAL".equals(indexType) || "FUNCTION-BASED NORMAL".equals(indexType))
                        || (!isExpression && (column == null || column.isEmpty() || (column.startsWith("SYS_NC") && column.endsWith("$"))))) {
                        item.put("key_metadata_complete", false);
                    }
                    ((ArrayNode) item.path("columns")).add(isExpression ? expression : column == null ? "" : column);
                    ((ArrayNode) item.path("key_is_expression")).add(isExpression);
                    ((ArrayNode) item.path("key_directions")).add(direction == null ? "" : direction);
                }
            }
        } catch (SQLException e) {
            if (exactIdentity) throw e;
            indexes.clear();
            try {
                DatabaseMetaData meta = conn.getMetaData();
                Set<String> primaryIndexNames = new HashSet<>();
                Map<Integer, String> primaryColumnsBySequence = new TreeMap<>();
                try (ResultSet rs = meta.getPrimaryKeys(null, owner, table)) {
                    while (rs != null && rs.next()) {
                        String name = rs.getString("PK_NAME");
                        if (name != null && !name.isBlank()) {
                            primaryIndexNames.add(name);
                        }
                        String column = rs.getString("COLUMN_NAME");
                        if (column != null && !column.isBlank()) {
                            primaryColumnsBySequence.put((int) rs.getShort("KEY_SEQ"), column);
                        }
                    }
                } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
                }
                try (ResultSet rs = meta.getIndexInfo(null, owner, table, false, false)) {
                    appendJdbcIndexes(indexes, primaryIndexNames, rs);
                }
                markPrimaryIndexByColumns(indexes.values(), new ArrayList<>(primaryColumnsBySequence.values()));
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
        }
        ArrayNode result = MAPPER.createArrayNode();
        indexes.values().forEach(result::add);
        return result;
    }

    private static JsonNode getTriggerObjectSource(JsonNode connection, String database, String schema, String name, String objectType, boolean exact)
        throws SQLException {
        if (!exact || !"TRIGGER".equalsIgnoreCase(objectType)) return getObjectSource(connection, database, schema, name, objectType, false);
        Connection conn = openConnection(connection);
        OracleTriggerMetadataReader.Profile profile = OracleTriggerMetadataReader.profile(conn);
        if (profile == null) throw new SQLFeatureNotSupportedException("Exact Oracle-family trigger metadata is unavailable for the connected product");
        return new OracleTriggerMetadataReader(conn, profile).source(schema, name);
    }

    private static JsonNode getObjectSource(JsonNode connection, String database, String schema, String name, String objectType)
        throws SQLException {
        return getObjectSource(connection, database, schema, name, objectType, false);
    }

    private static JsonNode getObjectSource(JsonNode connection, String database, String schema, String name, String objectType, boolean exactIdentity)
        throws SQLException {
        return getObjectSource(connection, database, schema, name, objectType, exactIdentity, false);
    }

    private static JsonNode getObjectSource(JsonNode connection, String database, String schema, String name, String objectType, boolean exactIdentity, boolean includeOrigin)
        throws SQLException {
        Connection conn = openConnection(connection);
        if (driverQuirks(connection).useOracleMetadata()) {
            String metadataType = oracleMetadataObjectType(objectType);
            if ("TYPE".equals(metadataType) || "TYPE_BODY".equals(metadataType)) {
                String owner = schema != null ? schema : conn.getMetaData().getUserName();
                return oracleTypeSource(conn, owner, name, metadataType);
            }
            String owner = exactIdentity ? schema : oracleEffectiveSchema(conn, schema);
            if (includeOrigin && "PACKAGE".equals(metadataType)) {
                metadataType = "PACKAGE_SPEC";
            }
            String sql = "SELECT DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL";
            try (PreparedStatement ps = conn.prepareStatement(sql)) {
                ps.setString(1, metadataType);
                ps.setString(2, name);
                ps.setString(3, owner);
                try (ResultSet rs = ps.executeQuery()) {
                    if (!rs.next()) {
                        throw new SQLException("Object source not found");
                    }
                    ObjectNode item = MAPPER.createObjectNode();
                    item.put("name", name);
                    item.put("object_type", objectType);
                    putNullable(item, "schema", owner);
                    putNullable(item, "source", rs.getString(1));
                    if (includeOrigin) {
                        item.put("source_origin", "oracle-metadata");
                    }
                    return item;
                }
            }
        }

        if (isDlcConnection(connection)) {
            String type = normalizeObjectType(objectType);
            if ("TABLE".equals(type) || "VIEW".equals(type)) {
                DlcTableScope scope = dlcTableScope(connection, database, schema);
                if (scope == null) {
                    throw new SQLException("Object source requires a DLC database");
                }
                // The JDBC URL can point at a different catalog from the selected object.
                String qualifiedName = qualifiedHiveName(scope.database(), name);
                if (scope.catalog() != null) {
                    qualifiedName = quoteHiveBacktickIdentifier(scope.catalog()) + "." + qualifiedName;
                }
                String command = "VIEW".equals(type) ? "SHOW CREATE VIEW " : "SHOW CREATE TABLE ";
                JsonNode source = readShowCreateObjectSource(conn, command + qualifiedName, scope.database(), name, objectType);
                if (source == null) throw new SQLException("Object source not found");
                return source;
            }
        }

        if (isHive2RoutinesConnection(connection)) {
            String routineName = stripRoutineSignature(name);
            String normalizedType = normalizeObjectType(objectType);
            if ("VIEW".equals(normalizedType) || "TABLE".equals(normalizedType) || "MATERIALIZED_VIEW".equals(normalizedType)) {
                return showCreateObjectSource(conn, database, schema, name, objectType, "SHOW CREATE TABLE ");
            }

            LinkedHashSet<String> candidates = new LinkedHashSet<>();
            String db = emptyToNull(database);
            if (db != null) {
                candidates.add(db);
            }
            String sc = emptyToNull(schema);
            if (sc != null) {
                candidates.add(sc);
            }
            if (candidates.isEmpty()) {
                throw new SQLException("Object source requires database context for Hive/Inceptor routines");
            }

            for (String candidateDb : candidates) {
                String sql;
                if ("PROCEDURE".equals(normalizedType)) {
                    sql = "SELECT full_text FROM system.procedures_v " +
                        "WHERE lower(database_name) = lower(?) AND procedure_name = ?";
                } else if ("FUNCTION".equals(normalizedType)) {
                    sql = "SELECT full_text FROM system.functions_v " +
                        "WHERE lower(database_name) = lower(?) AND function_name = ?";
                } else {
                    throw new SQLException("Unsupported object_type for Hive/Inceptor routine source: " + objectType);
                }

                try (PreparedStatement ps = conn.prepareStatement(sql)) {
                    ps.setString(1, candidateDb);
                    ps.setString(2, routineName);
                    try (ResultSet rs = ps.executeQuery()) {
                        if (!rs.next()) {
                            continue;
                        }
                        ObjectNode item = MAPPER.createObjectNode();
                        item.put("name", name);
                        item.put("object_type", objectType);
                        putNullable(item, "schema", emptyToNull(schema) != null ? schema : candidateDb);
                        putNullable(item, "source", rs.getString(1));
                        return item;
                    }
                }
            }

            throw new SQLException("Object source not found");
        }

        if (isKingbaseUrl(optionalText(connection, "connection_string"))) {
            String type = normalizeObjectType(objectType);
            if ("VIEW".equals(type) || "MATERIALIZED_VIEW".equals(type)) {
                String owner = kingbaseEffectiveSchema(conn, schema);
                String source = kingbaseViewSource(conn, owner, name, "MATERIALIZED_VIEW".equals(type));
                return MAPPER.createObjectNode().put("name", name).put("schema", owner)
                    .put("object_type", objectType).put("source", source);
            }
        }

        if (isSybaseConnection(connection) && "VIEW".equals(normalizeObjectType(objectType))) {
            return sybaseViewObjectSource(connection, conn, database, schema, name, objectType);
        }

        if (isZenithConnection(connection, conn) && !"TABLE".equals(normalizeObjectType(objectType))) {
            return zenithObjectSource(conn, zenithEffectiveSchema(conn, schema), name, objectType);
        }

        if ("TABLE".equals(normalizeObjectType(objectType))) {
            return genericTableObjectSource(connection, database, schema, name);
        }

        String normalizedType = normalizeObjectType(objectType);
        if (!isSybaseConnection(connection) && ("PROCEDURE".equals(normalizedType) || "FUNCTION".equals(normalizedType))) {
            return genericRoutineObjectSource(connection, conn, database, schema, name, normalizedType);
        }

        throw new SQLException("Object source is not supported by this JDBC driver");
    }

    private static JsonNode oracleTypeSource(Connection conn, String owner, String name, String objectType) throws SQLException {
        String source = null;
        SQLException ddlError = null;
        try (PreparedStatement ps = conn.prepareStatement("SELECT DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL")) {
            ps.setString(1, objectType);
            ps.setString(2, name);
            ps.setString(3, owner);
            try (ResultSet rs = ps.executeQuery()) {
                if (rs.next()) source = rs.getString(1);
            }
        } catch (SQLException error) {
            ddlError = error;
        }
        if (source == null || source.isBlank()) {
            StringBuilder text = new StringBuilder();
            try (PreparedStatement ps = conn.prepareStatement(
                "SELECT text FROM all_source WHERE owner = ? AND name = ? AND type = ? ORDER BY line"
            )) {
                ps.setString(1, owner);
                ps.setString(2, name);
                ps.setString(3, objectType.replace('_', ' '));
                try (ResultSet rs = ps.executeQuery()) {
                    while (rs.next()) {
                        String line = rs.getString(1);
                        if (line == null) continue;
                        if (!text.isEmpty() && text.charAt(text.length() - 1) != '\n' && text.charAt(text.length() - 1) != '\r') text.append('\n');
                        text.append(line);
                    }
                }
            } catch (SQLException error) {
                if (ddlError != null) error.addSuppressed(ddlError);
                throw error;
            }
            source = text.toString();
        }
        if (source.isBlank()) throw new SQLException("Complete type source is unavailable", ddlError);
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        item.put("object_type", objectType);
        putNullable(item, "schema", owner);
        item.put("source", source);
        item.put("editable", false);
        return item;
    }

    /**
     * Generic JDBC does not define a routine DDL API. Return the structured
     * parameter metadata that it does define and leave source empty/read-only.
     * Drivers are allowed to omit or reject this optional metadata; that must
     * not turn opening an already-listed routine into a fatal error.
     */
    private static JsonNode genericRoutineObjectSource(
        JsonNode connection,
        Connection conn,
        String database,
        String schema,
        String name,
        String objectType
    ) {
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        item.put("object_type", objectType);
        putNullable(item, "schema", emptyToNull(schema));
        item.put("source", "");
        item.put("editable", false);

        try {
            DatabaseMetaData meta = conn.getMetaData();
            JdbcDriverQuirks quirks = driverQuirks(connection);
            String catalog = metadataCatalog(database, quirks);
            String schemaPattern = escapeJdbcMetadataPattern(meta, resolveSchemaPattern(meta, database, schema, quirks));
            String routineName = escapeJdbcMetadataPattern(meta, stripRoutineSignature(name));
            ResultSet columns = "PROCEDURE".equals(objectType)
                ? meta.getProcedureColumns(catalog, schemaPattern, routineName, "%")
                : meta.getFunctionColumns(catalog, schemaPattern, routineName, "%");
            if (columns == null) {
                return item;
            }
            try (columns) {
                List<ObjectNode> parameters = new ArrayList<>();
                while (columns.next()) {
                    parameters.add(genericRoutineParameter(columns, "PROCEDURE".equals(objectType)));
                }
                parameters.sort((left, right) -> {
                    JsonNode leftOrdinal = left.get("ordinal");
                    JsonNode rightOrdinal = right.get("ordinal");
                    int leftValue = leftOrdinal == null ? Integer.MAX_VALUE : leftOrdinal.asInt();
                    int rightValue = rightOrdinal == null ? Integer.MAX_VALUE : rightOrdinal.asInt();
                    return Integer.compare(leftValue, rightValue);
                });
                ArrayNode result = MAPPER.createArrayNode();
                result.addAll(parameters);
                item.set("routine_parameters", result);
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            // Parameter metadata is optional. The empty read-only source still
            // lets the details dialog open when a driver does not implement it.
        }
        return item;
    }

    private static ObjectNode genericRoutineParameter(ResultSet columns, boolean procedure) {
        ObjectNode parameter = MAPPER.createObjectNode();
        Integer columnType = metadataInteger(columns, "COLUMN_TYPE");
        String mode = routineParameterMode(columnType, procedure);
        String name = metadataString(columns, "COLUMN_NAME");
        if ((name == null || name.isBlank()) && "RETURN".equals(mode)) {
            name = "RETURN";
        }
        putNullable(parameter, "name", name);
        parameter.put("mode", mode);
        putOptionalInt(parameter, "jdbc_type", metadataInteger(columns, "DATA_TYPE"));
        putNullable(parameter, "type_name", metadataString(columns, "TYPE_NAME"));
        putOptionalInt(parameter, "precision", metadataInteger(columns, "PRECISION"));
        putOptionalInt(parameter, "length", metadataInteger(columns, "LENGTH"));
        putOptionalInt(parameter, "scale", metadataInteger(columns, "SCALE"));
        Integer nullable = metadataInteger(columns, "NULLABLE");
        if (nullable != null && nullable != DatabaseMetaData.procedureNullableUnknown) {
            parameter.put("nullable", nullable != DatabaseMetaData.procedureNoNulls);
        }
        putOptionalInt(parameter, "ordinal", metadataInteger(columns, "ORDINAL_POSITION"));
        return parameter;
    }

    private static String routineParameterMode(Integer columnType, boolean procedure) {
        if (columnType == null) {
            return "UNKNOWN";
        }
        if (procedure) {
            return switch (columnType) {
                case DatabaseMetaData.procedureColumnIn -> "IN";
                case DatabaseMetaData.procedureColumnInOut -> "INOUT";
                case DatabaseMetaData.procedureColumnOut -> "OUT";
                case DatabaseMetaData.procedureColumnReturn -> "RETURN";
                default -> "UNKNOWN";
            };
        }
        return switch (columnType) {
            case DatabaseMetaData.functionColumnIn -> "IN";
            case DatabaseMetaData.functionColumnInOut -> "INOUT";
            case DatabaseMetaData.functionColumnOut -> "OUT";
            case DatabaseMetaData.functionReturn -> "RETURN";
            default -> "UNKNOWN";
        };
    }

    private static String metadataString(ResultSet result, String column) {
        try {
            return result.getString(column);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    private static Integer metadataInteger(ResultSet result, String column) {
        try {
            Object value = result.getObject(column);
            if (value instanceof Number number) {
                return number.intValue();
            }
            if (value instanceof String text && !text.isBlank()) {
                return Integer.valueOf(text.trim());
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException | NumberFormatException ignored) {
        }
        return null;
    }

    private static String escapeJdbcMetadataPattern(DatabaseMetaData meta, String value) {
        if (value == null) {
            return null;
        }
        try {
            String escape = meta.getSearchStringEscape();
            if (escape == null || escape.isEmpty()) {
                return value;
            }
            return value.replace(escape, escape + escape).replace("%", escape + "%").replace("_", escape + "_");
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            return value;
        }
    }

    private static void putOptionalInt(ObjectNode node, String field, Integer value) {
        if (value != null) {
            node.put(field, value);
        }
    }

    private static JsonNode sybaseViewObjectSource(
        JsonNode connection,
        Connection conn,
        String database,
        String schema,
        String name,
        String objectType
    ) throws SQLException {
        applyExecutionContext(connection, conn, database, schema);
        String sql = "SELECT sc.text FROM sysobjects so, syscomments sc "
            + "WHERE user_name(so.uid) = ? AND so.name = ? AND sc.id = so.id ORDER BY sc.colid";
        StringBuilder source = new StringBuilder();
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, schema);
            ps.setString(2, name);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    String fragment = rs.getString(1);
                    if (fragment != null) {
                        source.append(fragment);
                    }
                }
            }
        }
        String ddl = source.toString();
        if (ddl.isBlank()) {
            throw new SQLException("Object source not found");
        }

        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        item.put("object_type", objectType);
        putNullable(item, "schema", emptyToNull(schema));
        item.put("source", ddl);
        return item;
    }

    /**
     * Table source for generic external JDBC drivers (JDBCX wrappers, custom
     * protocol drivers) that expose no vendor DDL statement: assemble CREATE
     * TABLE from {@code DatabaseMetaData} via the same readers the browse RPCs
     * use, so driver quirks (catalog fallback, PK marking, tolerance of
     * unimplemented metadata methods) apply identically.
     */
    private static JsonNode genericTableObjectSource(JsonNode connection, String database, String schema, String table)
        throws SQLException {
        boolean kingbase = isKingbaseUrl(optionalText(connection, "connection_string"));
        if (kingbase) schema = kingbaseEffectiveSchema(openConnection(connection), schema);
        JsonNode columns = getColumns(connection, database, schema, table);
        if (!columns.isArray() || columns.isEmpty()) {
            throw new SQLException("Object source not found");
        }
        JsonNode indexes = listIndexes(connection, database, schema, table);

        JsonNode foreignKeys;
        String tableComment;
        try (Connection conn = openConnection(connection)) {
            DatabaseMetaData meta = conn.getMetaData();
            JdbcDriverQuirks quirks = driverQuirks(connection);
            String catalog = metadataCatalog(database, quirks);
            String schemaPattern = resolveSchemaPattern(meta, database, schema, quirks);
            foreignKeys = listGenericForeignKeys(meta, catalog, schemaPattern, table);
            if (foreignKeys.isEmpty() && isSybaseConnection(connection) && schemaPattern != null) {
                foreignKeys = listGenericForeignKeys(meta, catalog, null, table);
            }
            tableComment = findGenericTableComment(meta, catalog, schemaPattern, table, isSybaseConnection(connection));
        }

        boolean backticks = kingbase && "mysql".equalsIgnoreCase(
            connection.path("database_info").path("compatibilityMode").asText());
        String source = GenericJdbcDdlBuilder.buildTableDdl(
            emptyToNull(schema) != null ? schema : emptyToNull(database),
            table,
            columns,
            indexes,
            foreignKeys,
            tableComment,
            backticks
        );
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", table);
        item.put("object_type", "TABLE");
        putNullable(item, "schema", emptyToNull(schema));
        item.put("source", source);
        return item;
    }

    // A matching table without a remark is a successful lookup. Retrying it with
    // a broader catalog or schema can copy another table's comment into the DDL.
    private record TableCommentMatch(String comment) {}

    static String findGenericTableComment(
        DatabaseMetaData meta,
        String catalog,
        String schema,
        String table,
        boolean allowNullSchema
    ) {
        if (table == null || table.isBlank()) {
            return null;
        }
        JdbcMetadataIdentity target = new JdbcMetadataIdentity(catalog, schema, table);
        String escapedSchema = escapeJdbcMetadataPattern(meta, schema);
        String escapedTable = escapeJdbcMetadataPattern(meta, table);
        String[] catalogs = catalog == null ? new String[] { null } : new String[] { catalog, null };
        String[] schemas = allowNullSchema && schema != null
            ? new String[] { escapedSchema, null } : new String[] { escapedSchema };
        for (String currentCatalog : catalogs) {
            for (String pattern : schemas) {
                TableCommentMatch match = readGenericTableComment(meta, target, currentCatalog, pattern, escapedTable);
                // Some JDBC wrappers compare the pattern literally. Only retry
                // a miss, and still validate the original qualified identity.
                if (match == null && (!escapedTable.equals(table) || (pattern != null && !pattern.equals(schema)))) {
                    match = readGenericTableComment(meta, target, currentCatalog, pattern == null ? null : schema, table);
                }
                if (match != null) {
                    return match.comment();
                }
            }
        }
        return null;
    }

    private static TableCommentMatch readGenericTableComment(
        DatabaseMetaData meta,
        JdbcMetadataIdentity target,
        String catalog,
        String schemaPattern,
        String tablePattern
    ) {
        try (ResultSet rs = meta.getTables(catalog, schemaPattern, tablePattern, null)) {
            TableCommentMatch best = null;
            boolean exact = false;
            boolean ambiguous = false;
            while (rs != null && rs.next()) {
                String name = rs.getString("TABLE_NAME");
                if (name == null || !name.equalsIgnoreCase(target.table())) {
                    continue;
                }
                String owner = metadataIdentityValue(rs, "TABLE_SCHEM", null, true);
                String database = metadataIdentityValue(rs, "TABLE_CAT", null, true);
                if ((target.schema() != null && owner != null && !target.schema().equals(owner))
                    || (target.catalog() != null && database != null && !target.catalog().equals(database))) {
                    continue;
                }
                boolean candidateExact = name.equals(target.table());
                if (best == null || (candidateExact && !exact)) {
                    best = new TableCommentMatch(emptyToNull(rs.getString("REMARKS")));
                    exact = candidateExact;
                    ambiguous = false;
                } else if (candidateExact == exact) {
                    ambiguous = true;
                }
            }
            return ambiguous ? new TableCommentMatch(null) : best;
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            // Table comments are optional detail; generic DDL must still succeed.
            return null;
        }
    }

    private static JsonNode listGenericForeignKeys(DatabaseMetaData meta, String catalog, String schemaPattern, String table) {
        ArrayNode result = MAPPER.createArrayNode();
        try (ResultSet rs = meta.getImportedKeys(catalog, schemaPattern, table)) {
            while (rs != null && rs.next()) {
                String column = rs.getString("FKCOLUMN_NAME");
                String refTable = rs.getString("PKTABLE_NAME");
                String refColumn = rs.getString("PKCOLUMN_NAME");
                if (column == null || column.isBlank() || refTable == null || refTable.isBlank()
                    || refColumn == null || refColumn.isBlank()) {
                    continue;
                }
                ObjectNode item = MAPPER.createObjectNode();
                item.put("name", rs.getString("FK_NAME"));
                item.put("column", column);
                item.put("ref_table", refTable);
                item.put("ref_column", refColumn);
                result.add(item);
            }
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            // Foreign keys are optional detail; generic DDL must still succeed.
        }
        return result;
    }

    private static JsonNode showCreateObjectSource(
        Connection conn,
        String database,
        String schema,
        String name,
        String objectType,
        String command
    ) throws SQLException {
        LinkedHashSet<String> candidates = hive2DatabaseCandidates(database, schema);
        if (candidates.isEmpty()) {
            throw new SQLException("Object source requires database context for Hive/Inceptor objects");
        }

        SQLException lastError = null;
        for (String candidateSchema : candidates) {
            String sql = command + qualifiedHiveName(candidateSchema, name);
            try {
                String sourceSchema = emptyToNull(schema) != null ? schema : candidateSchema;
                JsonNode source = readShowCreateObjectSource(conn, sql, sourceSchema, name, objectType);
                if (source != null) return source;
            } catch (SQLException error) {
                lastError = error;
            }
        }

        if (lastError != null) {
            throw lastError;
        }
        throw new SQLException("Object source not found");
    }

    private static JsonNode readShowCreateObjectSource(
        Connection conn, String sql, String schema, String name, String objectType
    ) throws SQLException {
        try (Statement statement = conn.createStatement();
             ResultSet rs = statement.executeQuery(sql)) {
            StringBuilder source = new StringBuilder();
            while (rs.next()) {
                String line = rs.getString(1);
                if (line == null || line.isBlank()) continue;
                if (!source.isEmpty()) source.append('\n');
                source.append(line);
            }
            if (source.isEmpty()) return null;
            if (source.charAt(source.length() - 1) != '\n') source.append('\n');
            ObjectNode item = MAPPER.createObjectNode();
            item.put("name", name);
            item.put("object_type", objectType);
            putNullable(item, "schema", schema);
            putNullable(item, "source", source.toString());
            return item;
        }
    }

    private static LinkedHashSet<String> hive2DatabaseCandidates(String database, String schema) {
        LinkedHashSet<String> candidates = new LinkedHashSet<>();
        String db = emptyToNull(database);
        if (db != null) {
            candidates.add(db);
        }
        String sc = emptyToNull(schema);
        if (sc != null) {
            candidates.add(sc);
        }
        return candidates;
    }

    private static String qualifiedHiveName(String schema, String table) {
        String trimmedSchema = schema == null ? "" : schema.trim();
        String trimmedTable = table == null ? "" : table.trim();
        if (trimmedSchema.isEmpty()) {
            return quoteHiveBacktickIdentifier(trimmedTable);
        }
        return quoteHiveBacktickIdentifier(trimmedSchema) + "." + quoteHiveBacktickIdentifier(trimmedTable);
    }

    private static String quoteHiveBacktickIdentifier(String identifier) {
        return "`" + identifier.replace("`", "``") + "`";
    }

    private static String oracleMetadataObjectType(String objectType) {
        String normalized = objectType == null ? "" : objectType.trim().toUpperCase().replace(' ', '_');
        return switch (normalized) {
            case "VIEW" -> "VIEW";
            case "PROCEDURE" -> "PROCEDURE";
            case "FUNCTION" -> "FUNCTION";
            case "PACKAGE" -> "PACKAGE";
            case "PACKAGE_BODY" -> "PACKAGE_BODY";
            default -> normalized;
        };
    }

    private static JsonNode oracleGetColumns(Connection conn, String owner, String table) throws SQLException {
        return oracleGetColumns(conn, owner, table, false);
    }

    private static JsonNode oracleGetColumns(Connection conn, String owner, String table, boolean exactIdentity) throws SQLException {
        ArrayNode result = MAPPER.createArrayNode();
        String resolvedTable = exactIdentity ? table : oracleResolveTable(conn, owner, table);
        Set<String> pks = oraclePrimaryKeys(conn, owner, resolvedTable, exactIdentity);
        // data_default is a LONG column — it must be read first in JDBC, before any other
        // column, otherwise the data is truncated. We put it at position 1 for this reason.
        String sql =
            "SELECT c.data_default, c.column_name, c.data_type, c.nullable, " +
            "c.data_precision, c.data_scale, c.char_length, c.data_length, c.char_used, cc.comments " +
            "FROM all_tab_columns c " +
            "LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name " +
            "WHERE c.owner = ? AND c.table_name = ? ORDER BY c.column_id";
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, resolvedTable);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    // data_default is a LONG — read it first, before all other columns.
                    String dataDefault = rs.getString("data_default");
                    String name = rs.getString("column_name");
                    ObjectNode item = columnNode(result, name);
                    item.put("data_type", oracleColumnDataType(rs));
                    item.put("is_nullable", !"N".equals(rs.getString("nullable")));
                    putNullablePreferValue(item, "column_default", dataDefault);
                    item.put("is_primary_key", pks.contains(name));
                    item.putNull("extra");
                    putNullablePreferValue(item, "comment", rs.getString("comments"));
                    putNullableInt(item, "numeric_precision", rs.getObject("data_precision"));
                    putNullableInt(item, "numeric_scale", rs.getObject("data_scale"));
                    putNullableInt(item, "character_maximum_length", rs.getObject("char_length"));
                }
                return result;
            }
        } catch (SQLException e) {
            if (exactIdentity) throw e;
            result.removeAll();
            try {
                DatabaseMetaData meta = conn.getMetaData();
                appendColumns(result, meta, null, owner, resolvedTable);
                markPrimaryKeyColumns(result, pks);
            } catch (SQLException | AbstractMethodError | UnsupportedOperationException ignored) {
            }
            return result;
        }
    }

    private static String oracleColumnDataType(ResultSet rows) throws SQLException {
        String base = rows.getString("data_type");
        if (base == null || base.isBlank()) return "";
        Integer precision = oracleMetadataInteger(rows, "data_precision");
        Integer scale = oracleMetadataInteger(rows, "data_scale");
        Integer bytes = oracleMetadataInteger(rows, "data_length");
        Integer characters = oracleMetadataInteger(rows, "char_length");
        String unit = rows.getString("char_used");
        return switch (base.toUpperCase(Locale.ROOT)) {
            case "VARCHAR2", "CHAR" -> {
                if ("B".equalsIgnoreCase(unit) && bytes != null) yield base + "(" + bytes + " BYTE)";
                if ("C".equalsIgnoreCase(unit) && characters != null) yield base + "(" + characters + " CHAR)";
                Integer length = characters == null ? bytes : characters;
                yield length == null ? base : base + "(" + length + ")";
            }
            case "NVARCHAR2", "NCHAR" -> {
                Integer length = characters == null ? bytes : characters;
                yield length == null ? base : base + "(" + length + ")";
            }
            case "NUMBER" -> {
                if (precision == null && scale != null) yield base + "(*," + scale + ")";
                if (precision != null && scale != null && scale != 0) yield base + "(" + precision + "," + scale + ")";
                if (precision != null && precision > 0) yield base + "(" + precision + ")";
                yield base;
            }
            case "FLOAT" -> precision != null && precision > 0 ? base + "(" + precision + ")" : base;
            case "RAW" -> bytes == null ? base : base + "(" + bytes + ")";
            default -> base;
        };
    }

    private static Integer oracleMetadataInteger(ResultSet rows, String column) throws SQLException {
        Object value = rows.getObject(column);
        return value instanceof Number number ? number.intValue() : null;
    }

    private static Set<String> oraclePrimaryKeys(Connection conn, String owner, String table) throws SQLException {
        return oraclePrimaryKeys(conn, owner, table, false);
    }

    private static Set<String> oraclePrimaryKeys(Connection conn, String owner, String table, boolean exactIdentity) throws SQLException {
        String sql =
            "SELECT cols.column_name FROM all_constraints cons " +
            "JOIN all_cons_columns cols ON cons.constraint_name = cols.constraint_name AND cons.owner = cols.owner " +
            "WHERE cons.constraint_type = 'P' AND cons.owner = ? AND cons.table_name = ?";
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, owner);
            ps.setString(2, table);
            try (ResultSet rs = ps.executeQuery()) {
                Set<String> keys = new HashSet<>();
                while (rs.next()) {
                    keys.add(rs.getString("column_name"));
                }
                return keys;
            }
        } catch (SQLException e) {
            if (exactIdentity) throw e;
            return safePrimaryKeys(conn.getMetaData(), null, owner, table);
        }
    }

    private static Object readValue(
        ResultSet rs,
        ResultSetMetaData meta,
        int index,
        boolean preserveOracleDateTime
    ) throws SQLException {
        return readValue(rs, meta, index, preserveOracleDateTime, null, false);
    }

    private static Object readValue(
        ResultSet rs,
        ResultSetMetaData meta,
        int index,
        boolean preserveOracleDateTime,
        ZoneId timestampZone,
        boolean bitStringColumns
    ) throws SQLException {
        return readValue(rs, meta, index, preserveOracleDateTime, timestampZone, bitStringColumns, false);
    }

    private static Object readValue(
        ResultSet rs,
        ResultSetMetaData meta,
        int index,
        boolean preserveOracleDateTime,
        ZoneId timestampZone,
        boolean bitStringColumns,
        boolean fullPrecisionIntegers
    ) throws SQLException {
        int columnType = meta.getColumnType(index);

        if (fullPrecisionIntegers && (columnType == Types.TINYINT || columnType == Types.SMALLINT
            || columnType == Types.INTEGER || columnType == Types.BIGINT)) {
            return decimalText(rs.getBigDecimal(index));
        }

        if (columnType == Types.BOOLEAN) {
            boolean boolValue = rs.getBoolean(index);
            if (!rs.wasNull()) {
                return boolValue;
            }
            return null;
        }

        if (columnType == Types.CHAR
            || columnType == Types.VARCHAR
            || columnType == Types.LONGVARCHAR
            || columnType == Types.NCHAR
            || columnType == Types.NVARCHAR
            || columnType == Types.LONGNVARCHAR) {
            return rs.getString(index);
        }

        // Phoenix exposes VARBINARY_ENCODED as a private type id (9000). Read it through the
        // binary JDBC accessor before a generic getObject() path can ask the driver for an
        // unsupported Java representation.
        if (isPhoenixEncodedBinaryColumn(meta, index, columnType)) {
            byte[] bytes = rs.getBytes(index);
            return bytes == null ? null : binaryToHex(bytes);
        }

        if (bitStringColumns && isBitStringColumn(meta, index, columnType)) {
            Object bitValue = readBitStringColumnValue(rs, meta, index);
            if (bitValue != BIT_COLUMN_UNSUPPORTED) {
                return bitValue;
            }
        }

        if (columnType == -101 || columnType == -102) {
            String typeName = meta.getColumnTypeName(index);
            if (typeName != null) {
                String normalizedType = typeName.trim().toUpperCase(Locale.ROOT);
                if ((columnType == -101 && normalizedType.equals("TIMESTAMP WITH TIME ZONE"))
                    || (columnType == -102 && normalizedType.equals("TIMESTAMP WITH LOCAL TIME ZONE"))) {
                    return rs.getString(index);
                }
            }
        }

        Object value = rs.getObject(index);
        if (value == null) {
            return null;
        }
        if (value instanceof byte[] bytes) {
            if (columnType == Types.BIT && bytes.length == 1 && (bytes[0] == 't' || bytes[0] == 'f')) {
                return bytes[0] == 't';
            }
            // 位串列即使没命中 BIT_STRING_JDBC_URL_PREFIXES（自定义/代理 URL、按驱动类推断的连接），
            // 也不能落到 binaryToHex 变成 0x00/0x01；这里复用同一套位串解码。类型名缺失时保持
            // 原来的 0x.. 展示：Types.BIT 在部分驱动上也用于数值列，没有位宽就无法安全展开。
            if (isNamedBitStringColumn(meta, index)) {
                Object bitValue = bitStringColumnValue(bytes, bitColumnPrecision(meta, index));
                if (bitValue != BIT_COLUMN_UNSUPPORTED) {
                    return bitValue;
                }
            }
            return binaryToHex(bytes);
        }
        if (value instanceof Clob clob) {
            return clobToString(clob);
        }
        if (isBinaryColumn(meta, index)) {
            byte[] bytes = rs.getBytes(index);
            return bytes == null ? null : binaryToHex(bytes);
        }
        Object temporalValue = readTemporalValue(rs, meta, index, preserveOracleDateTime, timestampZone);
        if (temporalValue != null) {
            return temporalValue;
        }
        if (value instanceof Timestamp timestamp) {
            return formatTimestamp(timestamp, timestampZone);
        }
        if (value instanceof Date || value instanceof Time || value instanceof TemporalAccessor) {
            return value.toString();
        }
        if (value instanceof BigDecimal decimal) {
            return decimalText(decimal);
        }
        if (value instanceof Number || value instanceof Boolean || value instanceof String) {
            return value;
        }
        return value.toString();
    }

    // 精确十进制一律按字符串回传：Jackson 把 BigDecimal 写成 JSON number，前端 JSON.parse 再转
    // double，17 位有效数字的 NUMBER 末位就被改掉（#18049）。Go agent 和原生驱动本来就返回字符串。
    private static Object decimalText(BigDecimal value) {
        return value == null ? null : value.toPlainString();
    }

    // 列类型名要跟着结果一起回传，否则下游只看到一串文本：结果网格的大小比较会退化成
    // localeCompare（"10" 排在 "9" 前），XLSX 导出会写成文本单元格。驱动不给类型名就留空串，
    // 下游按未知类型处理，和这个插件以前完全不发 column_types 时一样。
    private static ArrayNode columnTypeNames(ResultSetMetaData meta, int columnCount) {
        ArrayNode types = MAPPER.createArrayNode();
        for (int i = 1; i <= columnCount; i++) {
            types.add(columnTypeName(meta, i));
        }
        return types;
    }

    private static String clobToString(Clob clob) throws SQLException {
        try (Reader reader = clob.getCharacterStream()) {
            StringBuilder out = new StringBuilder();
            char[] buffer = new char[8192];
            int count;
            while ((count = reader.read(buffer)) != -1) {
                out.append(buffer, 0, count);
            }
            return out.toString();
        } catch (IOException error) {
            throw new SQLException("Failed to read CLOB value", error);
        }
    }

    private static Object readTemporalValue(
        ResultSet rs,
        ResultSetMetaData meta,
        int index,
        boolean preserveOracleDateTime,
        ZoneId timestampZone
    ) throws SQLException {
        return switch (meta.getColumnType(index)) {
            case Types.DATE -> {
                if (preserveOracleDateTime) {
                    Timestamp timestamp = rs.getTimestamp(index);
                    yield timestamp == null ? null : timestamp.toString();
                }
                Date date = rs.getDate(index);
                yield date == null ? null : date.toString();
            }
            case Types.TIME -> {
                Time time = rs.getTime(index);
                yield time == null ? null : time.toString();
            }
            case Types.TIMESTAMP -> {
                Timestamp timestamp = rs.getTimestamp(index);
                yield timestamp == null ? null : formatTimestamp(timestamp, timestampZone);
            }
            default -> null;
        };
    }

    static String formatTimestamp(Timestamp timestamp, ZoneId timestampZone) {
        if (timestampZone == null) {
            return timestamp.toString();
        }
        LocalDateTime local = LocalDateTime.ofInstant(timestamp.toInstant(), timestampZone);
        return Timestamp.valueOf(local).toString();
    }

    private static boolean isBinaryColumn(ResultSetMetaData meta, int index) throws SQLException {
        return switch (meta.getColumnType(index)) {
            case Types.BINARY,
                 Types.VARBINARY,
                 Types.LONGVARBINARY,
                 Types.BLOB -> true;
            default -> false;
        };
    }

    private static boolean isPhoenixEncodedBinaryColumn(
        ResultSetMetaData meta,
        int index,
        int columnType
    ) throws SQLException {
        return columnType == PHOENIX_VARBINARY_ENCODED_TYPE
            && PHOENIX_VARBINARY_ENCODED_TYPE_NAME.equalsIgnoreCase(meta.getColumnTypeName(index));
    }

    private static boolean isPhoenixEncodedBinaryType(int sqlType, String typeName) {
        return sqlType == PHOENIX_VARBINARY_ENCODED_TYPE
            || PHOENIX_VARBINARY_ENCODED_TYPE_NAME.equalsIgnoreCase(typeName);
    }

    static String rewritePhoenixSystemCatalogQuery(
        JsonNode connection,
        Connection jdbcConnection,
        String sql
    ) {
        String url = jdbcUrl(connection);
        String normalizedSql = stripLeadingSqlComments(trimStatementSql(sql));
        if (
            !isPhoenixConnection(connection, url)
                || !PHOENIX_SYSTEM_CATALOG_WILDCARD.matcher(normalizedSql).matches()
        ) {
            return sql;
        }

        List<String> projections = new ArrayList<>();
        boolean hasEncodedColumn = false;
        try (ResultSet columns = jdbcConnection.getMetaData().getColumns(null, "SYSTEM", "CATALOG", "%")) {
            while (columns.next()) {
                String columnName = columns.getString("COLUMN_NAME");
                if (columnName == null || columnName.isBlank()) {
                    continue;
                }
                int sqlType = columns.getInt("DATA_TYPE");
                String typeName = columns.getString("TYPE_NAME");
                String quotedColumn = quotePhoenixIdentifier(columnName);
                if (isPhoenixEncodedBinaryType(sqlType, typeName)) {
                    projections.add("CAST(" + quotedColumn + " AS VARBINARY) AS " + quotedColumn);
                    hasEncodedColumn = true;
                } else {
                    projections.add(quotedColumn);
                }
            }
        } catch (SQLException | RuntimeException ignored) {
            // Keep the original SQL when a driver cannot expose its column metadata. The
            // compatibility path must not turn an optional workaround into a new failure.
            return sql;
        }

        if (!hasEncodedColumn || projections.isEmpty()) {
            return sql;
        }
        return "SELECT " + String.join(", ", projections)
            + " FROM " + quotePhoenixIdentifier("SYSTEM") + "." + quotePhoenixIdentifier("CATALOG");
    }

    private static String quotePhoenixIdentifier(String identifier) {
        return "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    /**
     * readBitStringColumnValue 的哨兵：驱动读不出位串（例如 mssql-jdbc 不允许把 BIT 读成 byte[]），
     * 调用方据此回落到原来的取值路径。SQL NULL 用 null 表示，两者必须分开。
     */
    private static final Object BIT_COLUMN_UNSUPPORTED = new Object();

    private static boolean isBitStringColumn(ResultSetMetaData meta, int index, int columnType) {
        if (isNamedBitStringColumn(meta, index)) {
            return true;
        }
        return columnType == Types.BIT;
    }

    /** 类型名（而不是 JDBC 类型码）明确是位串列。`bool`/`boolean` 列同样上报 Types.BIT，必须排除。 */
    private static boolean isNamedBitStringColumn(ResultSetMetaData meta, int index) {
        String normalized = columnTypeName(meta, index).trim().toLowerCase(Locale.ROOT);
        if (normalized.equals("bool") || normalized.equals("boolean")) {
            // 金仓/PostgreSQL 的布尔列走 Types.BIT 上报，它们继续保持布尔值。
            return false;
        }
        return normalized.equals("bit") || normalized.equals("varbit") || normalized.startsWith("bit ")
            || normalized.startsWith("bit(") || normalized.startsWith("bit varying");
    }

    private static String columnTypeName(ResultSetMetaData meta, int index) {
        try {
            String typeName = meta.getColumnTypeName(index);
            return typeName == null ? "" : typeName;
        } catch (SQLException | RuntimeException error) {
            return "";
        }
    }

    private static Object readBitStringColumnValue(ResultSet rs, ResultSetMetaData meta, int index) throws SQLException {
        byte[] payload;
        try {
            payload = rs.getBytes(index);
        } catch (SQLException | AbstractMethodError | UnsupportedOperationException error) {
            return BIT_COLUMN_UNSUPPORTED;
        }
        if (payload == null) {
            // wasNull() 区分 SQL NULL 与「驱动不支持按字节读取」。
            return rs.wasNull() ? null : BIT_COLUMN_UNSUPPORTED;
        }
        return bitStringColumnValue(payload, bitColumnPrecision(meta, index));
    }

    /**
     * 位串列载荷的取值规则（readBitStringColumnValue 与 readValue 的通用 byte[] 分支共用）：
     * 布尔位串保持布尔、数值型 tinyint(1) 保持数值、其余还原成位串文本；
     * 位宽不可信时返回 BIT_COLUMN_UNSUPPORTED，由调用方保持原来的 `0x..` 展示。
     */
    private static Object bitStringColumnValue(byte[] payload, int precision) {
        if (payload.length == 1 && precision <= 1 && (payload[0] == 't' || payload[0] == 'f')) {
            // GaussDB/金仓的布尔位串按 't'/'f' 返回，保持布尔语义；位宽大于 1 的列是位字段而不是布尔。
            return payload[0] == 't';
        }
        if (payload.length == 1 && precision == 1 && payload[0] != 0x00 && payload[0] != 0x01
            && payload[0] != '0' && payload[0] != '1') {
            // Connector/J 默认把 tinyint(1) 上报成 Types.BIT 且位宽为 1，载荷超出 0/1 说明是数值列：
            // 截成单个比特会静默丢数据，按有符号字节十进制展示（`'0'`/`'1'` 文本是驱动的位串形式，除外）。
            return payload[0];
        }
        String bitString = bitStringFromPayload(payload, precision);
        return bitString == null ? BIT_COLUMN_UNSUPPORTED : bitString;
    }

    private static int bitColumnPrecision(ResultSetMetaData meta, int index) {
        try {
            return meta.getPrecision(index);
        } catch (SQLException | RuntimeException error) {
            return 0;
        }
    }

    /**
     * 把 BIT 列的字节载荷还原成位串：
     *
     * - `0x30`/`0x31`（`'0'`/`'1'` 文本）是 PG 家族驱动的文本形式，位串长度等于声明位宽；
     * - 其余载荷是裸位字段（MySQL 的 `bit(n)`、驱动不返回文本的 PG 列），按声明位宽展开；
     * - 声明位宽超出载荷容量时返回 null，交给调用方保持原有的 `0x..` 展示。
     */
    private static String bitStringFromPayload(byte[] payload, int precision) {
        if (payload.length == 0) {
            return "";
        }
        if (isAsciiBitStringPayload(payload) && (precision <= 0 || payload.length == precision)) {
            return new String(payload, StandardCharsets.US_ASCII);
        }
        int width = precision > 0 ? precision : significantBitWidth(payload);
        if (width > payload.length * 8) {
            return null;
        }
        StringBuilder bits = new StringBuilder(width);
        for (int bit = width - 1; bit >= 0; bit--) {
            int value = payload[payload.length - 1 - bit / 8];
            bits.append(((value >> bit % 8) & 1) == 1 ? '1' : '0');
        }
        return bits.toString();
    }

    private static boolean isAsciiBitStringPayload(byte[] payload) {
        for (byte value : payload) {
            if (value != '0' && value != '1') {
                return false;
            }
        }
        return true;
    }

    /** 没有声明位宽时，用能表达该数值的最短位宽（`0x00` -> 1 位，`0xaa` -> 8 位）。 */
    private static int significantBitWidth(byte[] payload) {
        for (int index = 0; index < payload.length; index++) {
            int value = payload[index] & 0xff;
            if (value != 0) {
                return (payload.length - index - 1) * 8 + (32 - Integer.numberOfLeadingZeros(value));
            }
        }
        return 1;
    }

    private static String binaryToHex(byte[] bytes) {
        StringBuilder out = new StringBuilder(2 + bytes.length * 2);
        out.append("0x");
        for (byte b : bytes) {
            out.append(Character.forDigit((b >> 4) & 0x0f, 16));
            out.append(Character.forDigit(b & 0x0f, 16));
        }
        return out.toString();
    }

    private static void putNullable(ObjectNode node, String field, String value) {
        if (value == null) {
            node.putNull(field);
        } else {
            node.put(field, value);
        }
    }

    private static ObjectNode columnNode(ArrayNode result, String name) {
        for (JsonNode node : result) {
            if (name.equals(node.path("name").asText()) && node instanceof ObjectNode objectNode) {
                return objectNode;
            }
        }
        ObjectNode item = MAPPER.createObjectNode();
        item.put("name", name);
        result.add(item);
        return item;
    }

    private static void putNullablePreferValue(ObjectNode node, String field, String value) {
        if (value == null || value.isBlank()) {
            if (!node.has(field)) {
                node.putNull(field);
            }
            return;
        }
        node.put(field, value);
    }

    private static void putNullableInt(ObjectNode node, String field, Object value) {
        if (value instanceof Number number) {
            node.put(field, number.intValue());
        } else {
            node.putNull(field);
        }
    }

    private static boolean exactMetadataRead(JsonNode params) {
        JsonNode mode = params.get("identity_mode"), alias = params.get("identityMode");
        if (mode == null || mode.isNull()) mode = alias;
        if (mode == null || mode.isNull()) return false;
        if (!mode.isTextual() || !mode.asText().equals("exact") || alias != null && !alias.isNull() && !mode.equals(alias)) {
            throw new IllegalArgumentException("Unsupported or conflicting metadata identity mode");
        }
        return true;
    }

    private static String triggerMetadataText(JsonNode params, String field, boolean required) {
        if (!exactMetadataRead(params)) return required ? requireText(params, field) : optionalText(params, field);
        JsonNode value = params.get(field);
        if (value == null || value.isNull()) {
            if (required) throw new IllegalArgumentException(field + " is required.");
            return null;
        }
        if (!value.isTextual() || required && value.asText().isEmpty()) throw new IllegalArgumentException(field + " must be a non-empty string.");
        return value.asText();
    }

    private static String requireText(JsonNode node, String field) {
        String value = optionalText(node, field);
        if (value == null) {
            throw new IllegalArgumentException(field + " is required.");
        }
        return value;
    }

    private static String requestSchema(JsonNode params, JsonNode connection, boolean exactIdentity) {
        // Quoted Kingbase schemas can differ only by leading/trailing spaces.
        if (!exactIdentity && isKingbaseUrl(optionalText(connection, "connection_string"))) {
            return emptyToNull(params.path("schema").asText(null));
        }
        return metadataText(params, "schema", exactIdentity);
    }

    private static String metadataText(JsonNode node, String field, boolean exactIdentity) {
        if (!exactIdentity) return "table".equals(field) ? requireText(node, field) : optionalText(node, field);
        JsonNode value = node.path(field);
        if (!value.isTextual() || value.asText().isEmpty()) throw new IllegalArgumentException(field + " is required for exact metadata identity");
        return value.asText();
    }

    private static String optionalText(JsonNode node, String field) {
        JsonNode value = node.path(field);
        if (value.isMissingNode() || value.isNull()) {
            return null;
        }
        String text = value.asText("").trim();
        return text.isEmpty() ? null : text;
    }

    private static List<String> optionalStringList(JsonNode node, String field) {
        JsonNode value = node.path(field);
        if (value.isMissingNode() || value.isNull()) {
            return null;
        }
        List<String> result = new ArrayList<>();
        if (value.isArray()) {
            for (JsonNode item : value) {
                String text = item.asText("").trim();
                if (!text.isEmpty()) {
                    result.add(text);
                }
            }
            return result;
        }
        String text = value.asText("").trim();
        if (text.isEmpty()) {
            return null;
        }
        for (String part : text.split(",")) {
            String item = part.trim();
            if (!item.isEmpty()) {
                result.add(item);
            }
        }
        return result;
    }

    private static int positiveInt(JsonNode node, String field, int defaultValue) {
        return Math.max(1, nonNegativeInt(node, field, defaultValue));
    }

    private static int nonNegativeInt(JsonNode node, String field, int defaultValue) {
        JsonNode value = node.path(field);
        if (value.isMissingNode() || value.isNull()) {
            return defaultValue;
        }
        if (!value.canConvertToInt()) {
            return defaultValue;
        }
        return Math.max(0, value.asInt(defaultValue));
    }

    private static String emptyToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    private static String escapeLikePattern(String value) {
        return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
    }

    private static Path expandHome(String path) {
        if (path.equals("~") || path.startsWith("~/")) {
            return Path.of(System.getProperty("user.home") + path.substring(1));
        }
        return Path.of(path);
    }

    private static final class DriverShim implements Driver {
        private final Driver driver;

        private DriverShim(Driver driver) {
            this.driver = driver;
        }

        @Override
        public Connection connect(String url, Properties info) throws SQLException {
            return driver.connect(url, info);
        }

        @Override
        public boolean acceptsURL(String url) throws SQLException {
            return driver.acceptsURL(url);
        }

        @Override
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) throws SQLException {
            return driver.getPropertyInfo(url, info);
        }

        @Override
        public int getMajorVersion() {
            return driver.getMajorVersion();
        }

        @Override
        public int getMinorVersion() {
            return driver.getMinorVersion();
        }

        @Override
        public boolean jdbcCompliant() {
            return driver.jdbcCompliant();
        }

        @Override
        public Logger getParentLogger() throws SQLFeatureNotSupportedException {
            return driver.getParentLogger();
        }
    }
}

package com.dbx.agent.dameng;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.CompletionAssistantCandidate;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.CompletionAssistantResponse;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseInfo;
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
import com.dbx.agent.OracleTriggerReader;
import com.dbx.agent.PartitionInfo;
import com.dbx.agent.QueryPageOptions;
import com.dbx.agent.QueryPageResult;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;
import com.dbx.agent.StandardJdbcMetadata;
import java.io.PrintStream;
import java.io.Reader;
import java.net.SocketTimeoutException;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLFeatureNotSupportedException;
import java.sql.SQLNonTransientConnectionException;
import java.sql.SQLRecoverableException;
import java.sql.SQLSyntaxErrorException;
import java.sql.SQLTimeoutException;
import java.sql.SQLTransientConnectionException;
import java.sql.SQLXML;
import java.sql.Statement;
import java.sql.Struct;
import java.sql.Types;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.logging.Level;
import java.util.logging.Logger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class DamengAgent extends AbstractJdbcAgent {
    private static final Logger LOGGER = Logger.getLogger("com.dbx.agent.dameng");
    private static final String AGENT_VERSION = "9999.06.04.1-fix-default";
    private static final int DBMS_OUTPUT_ENABLE_TIMEOUT_SECS = 5;
    private static final int DBMS_OUTPUT_ENABLE_NETWORK_TIMEOUT_MILLIS = 5_000;
    private static final int VIEW_VALIDITY_BATCH_SIZE = 500;
    // Dameng encodes the declared length unit of a character column in SCALE: see
    // declaredWithCharacterLength.
    private static final int CHARACTER_SCALE_VARIABLE = 7;
    private static final int CHARACTER_SCALE_FIXED = 8;
    private static final Pattern VIEW_DECLARATION =
        Pattern.compile("(?i)CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:FORCE\\s+)?VIEW\\s+");
    private static final Pattern DATABASE_VERSION_MAJOR_PATTERN = Pattern.compile("(\\d+)\\.");
    // Word-boundary match so a type or default merely containing the letters is not mistaken
    // for the IDENTITY keyword.
    private static final Pattern DDL_IDENTITY_KEYWORD_PATTERN =
        Pattern.compile("(?i)(?<![A-Z0-9_$#])IDENTITY(?![A-Z0-9_$#])");
    private static final JdbcAgentProfile DM6_METADATA_PROFILE = new JdbcAgentProfile(
        "dm6.jdbc.driver.DmDriver",
        "jdbc:dm6://{host}:{port}/{database}",
        5236,
        true
    );
    private static final List<String> ORDINARY_TABLE_TYPES = List.of("TABLE");
    private static final String DAMENG_CLASSIFIED_OBJECT_TYPE_SQL =
        "CASE WHEN o.OBJECT_TYPE = 'MATERIALIZED VIEW' OR (o.OBJECT_TYPE = 'VIEW' AND mv.MVIEW_NAME IS NOT NULL) "
            + "THEN 'MATERIALIZED_VIEW' ELSE o.OBJECT_TYPE END";
    // DM8 does not expose ALL_MVIEWS; SYSOBJECTS provides the owning schema through SCHID.
    private static final String DAMENG_SYSTEM_MATERIALIZED_VIEW_JOIN_SQL = """
        LEFT JOIN (
            SELECT schema_object.NAME AS OWNER, materialized_view.NAME AS MVIEW_NAME
            FROM SYS.SYSOBJECTS materialized_view
            JOIN SYS.SYSOBJECTS schema_object
              ON schema_object.ID = materialized_view.SCHID AND schema_object.TYPE$ = 'SCH'
            WHERE materialized_view.TYPE$ = 'SCHOBJ'
              AND materialized_view.SUBTYPE$ = 'VIEW'
              AND (materialized_view.INFO1 & 0x200) > 0
        ) mv ON mv.OWNER = o.OWNER AND mv.MVIEW_NAME = o.OBJECT_NAME
        """.stripIndent().trim();
    private static final String DAMENG_ACCESSIBLE_MATERIALIZED_VIEW_JOIN_SQL = """
        LEFT JOIN (
            SELECT DISTINCT OWNER, NAME AS MVIEW_NAME
            FROM ALL_DEPENDENCIES
            WHERE TYPE IN ('MATERIALIZED VIEW', 'MATERIALIZED_VIEW')
        ) mv ON mv.OWNER = o.OWNER AND mv.MVIEW_NAME = o.OBJECT_NAME
        """.stripIndent().trim();
    private static final String DAMENG_USER_MATERIALIZED_VIEW_JOIN_SQL = """
        LEFT JOIN (
            SELECT DISTINCT schema_object.OWNER, m.MVIEW_NAME
            FROM USER_MVIEWS m
            JOIN ALL_OBJECTS schema_object
              ON schema_object.OBJECT_ID = m.SCHID AND schema_object.OBJECT_TYPE = 'SCH'
        ) mv ON mv.OWNER = o.OWNER AND mv.MVIEW_NAME = o.OBJECT_NAME
        """.stripIndent().trim();
    private String connectedUsername;
    private DamengDriverLoader.LoadedDriver externalDriver;

    @Override
    protected JdbcExecutor.ResultValueReader resultValueReader() {
        return (JdbcExecutor.ColumnAwareResultValueReader) this::readDamengValue;
    }

    private Object readDamengValue(ResultSet resultSet, int index, int sqlType, String columnTypeName) throws SQLException {
        if ("VARCHAR2".equalsIgnoreCase(columnTypeName == null ? "" : columnTypeName.trim())) {
            String value = resultSet.getString(index);
            return resultSet.wasNull() ? null : value;
        }
        // Retain the Dameng-specific FLOAT, LOB, BIT and spatial conversions.
        return resultValue(resultSet, index, sqlType);
    }

    // DM FLOAT is double precision (the driver reports precision 53); getFloat would round it to 7 digits.
    private static Double readFloatColumn(ResultSet resultSet, int index) throws SQLException {
        double value = resultSet.getDouble(index);
        return resultSet.wasNull() ? null : value;
    }

    private volatile boolean manualTransactionPinned;
    private volatile boolean legacyJdbcMetadata;
    private volatile boolean dbmsOutputInitializationSupported = true;
    private final Map<Object, Boolean> dbmsOutputInitializedConnections =
        Collections.synchronizedMap(new WeakHashMap<>());

    @Override
    protected String driverClass() {
        return "dm.jdbc.driver.DmDriver";
    }

    @Override
    protected String buildJdbcUrl(ConnectParams params) {
        return buildUrl(params);
    }

    @Override
    protected java.sql.Driver connectionMetadataDriver(String jdbcUrl) throws Exception {
        return externalDriver == null ? super.connectionMetadataDriver(jdbcUrl) : externalDriver.driver();
    }

    @Override
    protected void loadDriver(ConnectParams params) throws Exception {
        withSuppressedStdout(() -> {
            if (params.getJdbc_driver_paths() == null || params.getJdbc_driver_paths().isEmpty()) {
                externalDriver = null;
                super.loadDriver(params);
                return;
            }
            externalDriver = DamengDriverLoader.loadExternal(params.getJdbc_driver_paths(), params.getJdbc_driver_class());
        });
    }

    @Override
    protected String loadedDriverIdentity() {
        return externalDriver == null ? null : externalDriver.identity();
    }

    @Override
    protected Connection openConnection(ConnectParams params) throws Exception {
        return withSuppressedStdout(() -> {
            if (externalDriver == null) {
                return DriverManager.getConnection(buildUrl(params), params.getUsername(), params.getPassword());
            }
            Properties properties = new Properties();
            if (params.getUsername() != null) {
                properties.setProperty("user", params.getUsername());
            }
            if (params.getPassword() != null) {
                properties.setProperty("password", params.getPassword());
            }
            Connection connection = externalDriver.driver().connect(buildUrl(params), properties);
            if (connection == null) {
                throw new SQLException("Selected Dameng JDBC driver does not accept URL: " + buildUrl(params));
            }
            return connection;
        });
    }

    @Override
    protected String connectionValidationQuery() {
        return "SELECT 1";
    }

    @Override
    public synchronized void disconnect() {
        // External drivers are process-scoped because pooled physical
        // connections may still use classes loaded from their class loader.
        // DamengDriverLoader owns their lifecycle; a logical session must not
        // close or clear the shared driver here.
        super.disconnect();
        manualTransactionPinned = false;
    }

    @Override
    public Map<String, Object> beginManualTransaction(String schema) {
        Map<String, Object> result = super.beginManualTransaction(schema);
        // Without the JDBC pool the RPC server normally validates and may
        // replace the connection between requests. A backup must fail on
        // connection loss instead of continuing outside its transaction.
        manualTransactionPinned = true;
        Map<String, Object> receipt = new LinkedHashMap<>(result);
        receipt.put("manualTransactionPinned", true);
        return receipt;
    }

    @Override
    public boolean permitsAutomaticReconnect() {
        return !manualTransactionPinned;
    }

    @Override
    public Map<String, Object> commitManualTransaction() {
        Map<String, Object> result = super.commitManualTransaction();
        manualTransactionPinned = false;
        return result;
    }

    @Override
    public Map<String, Object> rollbackManualTransaction() {
        Map<String, Object> result = super.rollbackManualTransaction();
        manualTransactionPinned = false;
        return result;
    }

    @Override
    protected void afterConnect(ConnectParams params, Connection connection) {
        manualTransactionPinned = false;
        connectedUsername = params.getUsername();
        legacyJdbcMetadata = usesLegacyJdbcMetadata(connection);
    }

    static boolean usesLegacyJdbcMetadata(Connection connection) {
        try {
            int major = connection.getMetaData().getDatabaseMajorVersion();
            if (major > 0) {
                return major < 7;
            }
        } catch (Exception | AbstractMethodError ignored) {
        }
        try {
            String version = connection.getMetaData().getDatabaseProductVersion();
            if (version == null) {
                return false;
            }
            Matcher matcher = DATABASE_VERSION_MAJOR_PATTERN.matcher(version);
            return matcher.find() && Integer.parseInt(matcher.group(1)) < 7;
        } catch (Exception | AbstractMethodError ignored) {
            return false;
        }
    }

    @Override
    protected void afterPhysicalConnect(ConnectParams params, Connection connection) {
        // DBMS_OUTPUT is initialized lazily because some DM versions can block here indefinitely.
    }

    private void initializeDbmsOutputIfNeeded(String sql) throws SQLException {
        if (legacyJdbcMetadata || !dbmsOutputInitializationSupported || !isDbmsOutputStatement(sql)) {
            return;
        }

        Connection connection = requireConnected();
        Object physicalConnection = physicalConnectionIdentity(connection);
        synchronized (dbmsOutputInitializedConnections) {
            if (dbmsOutputInitializedConnections.containsKey(physicalConnection)) {
                return;
            }
            dbmsOutputInitializedConnections.put(physicalConnection, Boolean.TRUE);
        }

        Integer originalNetworkTimeout = applyDbmsOutputNetworkTimeout(connection);
        SQLException setupError = null;
        try (Statement statement = connection.createStatement()) {
            statement.setQueryTimeout(DBMS_OUTPUT_ENABLE_TIMEOUT_SECS);
            statement.execute("BEGIN DBMS_OUTPUT.ENABLE(1000000); END;");
        } catch (SQLException error) {
            setupError = error;
        }

        boolean setupTimedOut = setupError != null && isTimeoutError(setupError);
        if (originalNetworkTimeout != null && !setupTimedOut) {
            try {
                connection.setNetworkTimeout(Runnable::run, originalNetworkTimeout);
            } catch (SQLException restoreError) {
                dbmsOutputInitializationSupported = false;
                if (setupError != null) {
                    restoreError.addSuppressed(setupError);
                }
                throw restoreError;
            }
        }

        if (setupError == null) {
            return;
        }
        if (setupTimedOut) {
            // Force Hikari to discard this connection. Its retry uses the same agent
            // instance and skips optional DBMS_OUTPUT initialization.
            dbmsOutputInitializationSupported = false;
            throw setupError;
        }
        if (isIgnorableDbmsOutputError(setupError)) {
            dbmsOutputInitializationSupported = false;
            return;
        }
        throw setupError;
    }

    private static boolean isDbmsOutputStatement(String sql) {
        if (sql == null) {
            return false;
        }
        int start = skipSqlTrivia(sql, 0);
        return startsWithKeyword(sql, start, "CALL")
            || startsWithKeyword(sql, start, "BEGIN")
            || startsWithKeyword(sql, start, "DECLARE")
            || startsWithKeyword(sql, start, "EXEC")
            || startsWithKeyword(sql, start, "EXECUTE");
    }

    private Object physicalConnectionIdentity(Connection connection) {
        try {
            String driverClassName = externalDriver == null ? driverClass() : externalDriver.driver().getClass().getName();
            int packageSeparator = driverClassName.lastIndexOf('.');
            if (packageSeparator < 0) {
                return connection;
            }
            String connectionClassName = driverClassName.substring(0, packageSeparator + 1) + "DmdbConnection";
            ClassLoader loader = externalDriver == null
                ? getClass().getClassLoader()
                : externalDriver.classLoader();
            Class<?> connectionClass = Class.forName(connectionClassName, false, loader);
            return connection.unwrap(connectionClass);
        } catch (Exception | AbstractMethodError ignored) {
            return connection;
        }
    }

    private static boolean startsWithKeyword(String sql, int start, String keyword) {
        int end = start + keyword.length();
        return end <= sql.length()
            && sql.regionMatches(true, start, keyword, 0, keyword.length())
            && (end == sql.length() || !isIdentifierPart(sql.charAt(end)));
    }

    private static Integer applyDbmsOutputNetworkTimeout(Connection connection) throws SQLException {
        try {
            int originalNetworkTimeout = connection.getNetworkTimeout();
            connection.setNetworkTimeout(Runnable::run, DBMS_OUTPUT_ENABLE_NETWORK_TIMEOUT_MILLIS);
            return originalNetworkTimeout;
        } catch (SQLFeatureNotSupportedException | AbstractMethodError | UnsupportedOperationException ignored) {
            return null;
        }
    }

    private static boolean isTimeoutError(Throwable error) {
        return isTimeoutError(error, Collections.newSetFromMap(new IdentityHashMap<>()));
    }

    private static boolean isTimeoutError(Throwable error, Set<Throwable> visited) {
        if (error == null || !visited.add(error)) {
            return false;
        }
        if (error instanceof SQLTimeoutException || error instanceof SocketTimeoutException) {
            return true;
        }
        String message = error.getMessage();
        if (message != null) {
            String normalized = message.toLowerCase(Locale.ROOT);
            if (normalized.contains("timeout") || normalized.contains("timed out") || normalized.contains("超时")) {
                return true;
            }
        }
        if (error instanceof SQLException sqlError && isTimeoutError(sqlError.getNextException(), visited)) {
            return true;
        }
        return isTimeoutError(error.getCause(), visited);
    }

    private static boolean isIgnorableDbmsOutputError(SQLException error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof SQLException sqlError) {
                for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                    if (isConnectionError(candidate)) {
                        return false;
                    }
                }
            }
        }
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof SQLException sqlError) {
                for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                    if (candidate instanceof SQLFeatureNotSupportedException
                        || candidate instanceof SQLSyntaxErrorException
                        || candidate instanceof SQLTimeoutException) {
                        return true;
                    }
                    String sqlState = candidate.getSQLState();
                    if ("0A000".equalsIgnoreCase(sqlState)
                        || "42000".equalsIgnoreCase(sqlState)
                        || "42501".equalsIgnoreCase(sqlState)
                        // DM 在无 DBMS_OUTPUT 权限时用 28000（invalid authorization
                        // specification），与 Oracle 的 42000/42501 对应。
                        || "28000".equalsIgnoreCase(sqlState)) {
                        return true;
                    }
                    // 达梦中文环境只回「权限不足」（vendorCode -5669，SQLState 28000），消息里
                    // 不含 `dbms_output` 字样，无法走 isDbmsOutputUnavailableMessage 的匹配。
                    // DBMS_OUTPUT.ENABLE 是可选步骤，这里执行的也只可能是这一句，因此权限类失败
                    // 一律只让该功能降级，不能阻断用户自己的 SQL（#11875）。
                    if (isDamengPermissionError(candidate)) {
                        return true;
                    }
                    String message = candidate.getMessage();
                    if (message != null && isDbmsOutputUnavailableMessage(message.toLowerCase(Locale.ROOT))) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private static boolean isConnectionError(SQLException error) {
        String sqlState = error.getSQLState();
        return error instanceof SQLNonTransientConnectionException
            || error instanceof SQLRecoverableException
            || error instanceof SQLTransientConnectionException
            || (sqlState != null && sqlState.toUpperCase(Locale.ROOT).startsWith("08"));
    }

    private static boolean isDbmsOutputUnavailableMessage(String message) {
        if (!message.contains("dbms_output")) {
            return false;
        }
        return message.contains("权限")
            || message.contains("privilege")
            || message.contains("permission")
            || message.contains("access denied")
            || message.contains("not authorized")
            || message.contains("不支持")
            || message.contains("unsupported")
            || message.contains("not supported")
            || message.contains("不存在")
            || message.contains("not exist")
            || message.contains("not found")
            || message.contains("未找到")
            || message.contains("undefined")
            || message.contains("未定义");
    }

    /**
     * The DM JDBC driver writes a banner to {@code System.out} during
     * {@code Class.forName} / driver initialization.  This corrupts the
     * JSON-RPC stdout protocol.  Temporarily redirect {@code System.out}
     * to {@code System.err} so driver output lands on stderr instead.
     */
    private static <T> T withSuppressedStdout(ThrowingSupplier<T> action) throws Exception {
        PrintStream originalOut = System.out;
        try {
            System.setOut(System.err);
            return action.get();
        } finally {
            System.setOut(originalOut);
        }
    }

    private static void withSuppressedStdout(ThrowingRunnable action) throws Exception {
        PrintStream originalOut = System.out;
        try {
            System.setOut(System.err);
            action.run();
        } finally {
            System.setOut(originalOut);
        }
    }

    @Override
    public List<DatabaseInfo> listDatabases() {
        if (legacyJdbcMetadata) {
            return unchecked(() -> listJdbcSchemas().stream().map(DatabaseInfo::new).toList());
        }
        // DM8 ALL_USERS is privilege-filtered: a normal user only sees itself, so prefer the
        // full SYS.SYSOBJECTS catalog (mirroring listSchemas; newer/hardened builds require
        // the SOI role) and fall back to ALL_USERS when the catalog is not readable.
        return unchecked(() -> {
            try {
                return listVisibleSchemas().stream().map(DatabaseInfo::new).toList();
            } catch (SQLException catalogError) {
                try {
                    return listVisibleUsers().stream().map(DatabaseInfo::new).toList();
                } catch (Exception fallbackError) {
                    catalogError.addSuppressed(fallbackError);
                    throw catalogError;
                }
            }
        });
    }

    @Override
    public List<String> listSchemas() {
        if (legacyJdbcMetadata) {
            return StandardJdbcMetadata.INSTANCE.listSchemas(requireConnected(), DM6_METADATA_PROFILE);
        }
        return unchecked(() -> {
            try {
                return listVisibleSchemas();
            } catch (SQLException catalogError) {
                try {
                    return listJdbcSchemas();
                } catch (Exception fallbackError) {
                    catalogError.addSuppressed(fallbackError);
                    throw catalogError;
                }
            }
        });
    }

    private List<String> listVisibleUsers() throws Exception {
        List<String> result = new ArrayList<>();
        String sql = "SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME";
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(rs.getString(1));
                }
            }
        }
        return result;
    }

    private List<String> listJdbcSchemas() throws Exception {
        Set<String> schemas = new LinkedHashSet<>();
        try (ResultSet rs = requireConnected().getMetaData().getSchemas()) {
            while (rs.next()) {
                String schema = rs.getString("TABLE_SCHEM");
                if (schema != null && !schema.isBlank()) {
                    schemas.add(schema);
                }
            }
        }
        return schemas.stream().sorted().toList();
    }

    private List<String> listVisibleSchemas() throws Exception {
        List<String> result = new ArrayList<>();
        String sql = "SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$ = 'SCH' ORDER BY NAME";
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(rs.getString(1));
                }
            }
        }
        return result;
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return queryConstrainedTables(schema, MetadataListConstraints.NONE);
    }

    @Override
    public boolean supportsExactMetadataIdentity() { return !legacyJdbcMetadata; }

    @Override
    public List<TableInfo> listTables(String schema, List<String> objectTypes) {
        return queryConstrainedTables(schema, new MetadataListConstraints(null, null, null, objectTypes));
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        return queryConstrainedTables(schema, MetadataListConstraints.orNone(constraints));
    }

    private List<TableInfo> queryConstrainedTables(String rawSchema, MetadataListConstraints constraints) {
        final String schema = normalizeSchema(rawSchema);
        if (constraints.isExactIdentity()) {
            if (legacyJdbcMetadata) throw new UnsupportedOperationException("Legacy DM metadata does not support exact_metadata_identity_v1");
            return withViewValidity(executeConstrainedTables(buildAccessibleConstrainedTablesQuery(schema, constraints), constraints), schema);
        }
        if (legacyJdbcMetadata) {
            return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
        }
        if (!constraints.includesTableLikeTypes()) {
            return List.of();
        }
        List<TableInfo> tables;
        try {
            tables = executeConstrainedTables(buildConstrainedTablesQuery(schema, constraints), constraints);
        } catch (RuntimeException e) {
            if (isDamengInvalidDatetimeMetadataError(e)) {
                return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
            }
            if (!isDamengMetadataDictionaryUnavailableError(e)) {
                throw e;
            }
            return recoverRestrictedTables(schema, constraints, e);
        }
        if ((!constraints.hasObjectTypes() || ORDINARY_TABLE_TYPES.equals(constraints.getObjectTypes()))
            && connectedUsername != null && !connectedUsername.isBlank()
            && rawSchema != null && !rawSchema.isBlank() && !schemaMatchesConnectedUser(schema)
            && tables.stream().noneMatch(table -> "TABLE".equals(table.getTable_type()))) {
            tables = supplementCrossSchemaTables(schema, constraints, tables);
        }
        return withViewValidity(tables, schema);
    }

    private List<TableInfo> supplementCrossSchemaTables(
        String schema, MetadataListConstraints constraints, List<TableInfo> tables
    ) {
        boolean simpleList = !constraints.hasObjectTypes();
        // A view-only page or an empty search does not establish that ALL_OBJECTS has no tables.
        boolean incomplete = constraints.hasFilter() || constraints.hasOffset()
            || (constraints.hasLimit() && !tables.isEmpty());
        if (incomplete) {
            MetadataListConstraints probe = new MetadataListConstraints(null, 1, null, ORDINARY_TABLE_TYPES);
            if (!executeConstrainedTables(buildConstrainedTablesQuery(schema, probe), probe).isEmpty()) {
                return tables;
            }
        }
        if (!simpleList) {
            return executeJdbcMetadataTables(schema, constraints, true);
        }

        // Keep dictionary views and use JDBC for the missing ordinary tables. The requested
        // search and page must apply to the combined list, including rows outside the initial page.
        List<TableInfo> catalog = incomplete
            ? executeConstrainedTables(
                buildConstrainedTablesQuery(schema, MetadataListConstraints.NONE), MetadataListConstraints.NONE
            )
            : tables;
        if (catalog.isEmpty()) {
            return executeJdbcMetadataTables(schema, constraints, true);
        }
        MetadataListConstraints ordinaryTables = new MetadataListConstraints(null, null, null, ORDINARY_TABLE_TYPES);
        List<TableInfo> jdbcTables = executeJdbcMetadataTables(schema, ordinaryTables, true);
        if (jdbcTables.isEmpty()) {
            return tables;
        }
        Map<String, TableInfo> byName = new LinkedHashMap<>();
        for (TableInfo table : catalog) {
            byName.putIfAbsent(table.getName(), table);
        }
        for (TableInfo table : jdbcTables) {
            byName.putIfAbsent(table.getName(), table);
        }
        List<TableInfo> combined = new ArrayList<>(byName.values());
        sortTableMetadataByName(combined);
        return constraints.filterTables(combined);
    }

    private List<TableInfo> recoverRestrictedTables(String schema, MetadataListConstraints constraints, RuntimeException permissionError) {
        if (needsMaterializedViewClassification(constraints)) {
            try {
                return withViewValidity(executeConstrainedTables(
                    buildAccessibleConstrainedTablesQuery(schema, constraints),
                    constraints
                ), schema);
            } catch (RuntimeException e) {
                if (isDamengInvalidDatetimeMetadataError(e)) {
                    return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
                }
                if (!isDamengMetadataDictionaryUnavailableError(e)) {
                    throw e;
                }
                permissionError.addSuppressed(e);
            }
        }
        if (needsMaterializedViewClassification(constraints) && schemaMatchesConnectedUser(schema)) {
            try {
                return withViewValidity(executeConstrainedTables(
                    buildConstrainedTablesQuery(schema, constraints, DAMENG_USER_MATERIALIZED_VIEW_JOIN_SQL),
                    constraints
                ), schema);
            } catch (RuntimeException e) {
                if (isDamengInvalidDatetimeMetadataError(e)) {
                    return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
                }
                if (!isDamengMetadataDictionaryUnavailableError(e)) {
                    throw e;
                }
                permissionError.addSuppressed(e);
            }
        }
        try {
            return withViewValidity(executeRawConstrainedTables(schema, constraints), schema);
        } catch (RuntimeException e) {
            if (isDamengInvalidDatetimeMetadataError(e)) {
                return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
            }
            if (!isDamengMetadataDictionaryUnavailableError(e)) {
                throw e;
            }
            permissionError.addSuppressed(e);
        }
        try {
            return withViewValidity(executeJdbcMetadataTables(schema, constraints), schema);
        } catch (RuntimeException e) {
            e.addSuppressed(permissionError);
            throw e;
        }
    }

    private static void sortTableMetadataByName(List<TableInfo> tables) {
        tables.sort((left, right) -> left.getName().compareToIgnoreCase(right.getName()));
    }

    private List<TableInfo> executeJdbcMetadataTables(String schema, MetadataListConstraints constraints) {
        return executeJdbcMetadataTables(schema, constraints, false);
    }

    private List<TableInfo> executeJdbcMetadataTables(String schema, MetadataListConstraints constraints, boolean exactOwner) {
        return unchecked(() -> {
            DatabaseMetaData metadata = requireConnected().getMetaData();
            String schemaPattern = escapeJdbcMetadataPattern(metadata, schema);
            List<String> supportedTypes = damengTableObjectTypes(constraints);
            List<TableInfo> result = new ArrayList<>();
            try (ResultSet rs = metadata.getTables(null, schemaPattern, "%", null)) {
                while (rs.next()) {
                    // JDBC accepts a pattern, not an exact owner. Check before filtering and paging.
                    if (exactOwner && !schema.equals(rs.getString("TABLE_SCHEM"))) continue;
                    String name = rs.getString("TABLE_NAME");
                    String tableType = normalizeObjectType(rs.getString("TABLE_TYPE"));
                    if (name == null || name.isBlank() || !supportedTypes.contains(tableType)) {
                        continue;
                    }
                    if ("TABLE".equals(tableType) && name.startsWith("MTAB$_")) {
                        continue;
                    }
                    result.add(new TableInfo(name, tableType, rs.getString("REMARKS")));
                }
            }
            sortTableMetadataByName(result);
            return constraints.filterTables(result);
        });
    }

    private static String escapeJdbcMetadataPattern(DatabaseMetaData metadata, String value) throws SQLException {
        if (value == null || value.isEmpty()) {
            return value;
        }
        String escape = metadata.getSearchStringEscape();
        if (escape == null || escape.isEmpty()) {
            return value;
        }
        return value
            .replace(escape, escape + escape)
            .replace("_", escape + "_")
            .replace("%", escape + "%");
    }

    private static boolean isDamengInvalidDatetimeMetadataError(Throwable error) {
        // DM7 ALL_OBJECTS casts SYSOBJINFOS.ALTTIME text to DATETIME and can fail on legacy catalog values.
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                if (candidate.getErrorCode() == -6118) {
                    return true;
                }
            }
        }
        return false;
    }

    private static boolean isDamengMetadataPermissionError(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                String message = candidate.getMessage();
                if (message == null) {
                    continue;
                }
                String normalized = message.toLowerCase(Locale.ROOT);
                boolean metadataObject = looksLikeCoreMetadataObject(normalized);
                boolean permissionDenied = normalized.contains("权限")
                    || normalized.contains("privilege")
                    || normalized.contains("permission denied")
                    || normalized.contains("access denied")
                    || normalized.contains("not authorized");
                if (metadataObject && permissionDenied) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * DM reports a missing dictionary view as {@code 无效的表或视图名[ALL_OBJECTS]} (vendor code
     * -2106) on instances that do not expose {@code ALL_OBJECTS}. That is the same dead end as a
     * privilege error, so metadata listing must degrade to JDBC metadata instead of failing the
     * object tree with an agent error.
     */
    private static boolean isDamengMissingMetadataViewError(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                String message = candidate.getMessage();
                if (message == null) {
                    continue;
                }
                String normalized = message.toLowerCase(Locale.ROOT);
                boolean metadataObject = looksLikeCoreMetadataObject(normalized);
                // -2106 is DM's generic "invalid table or view name"; the metadataObject guard
                // is what keeps unrelated user errors out of this branch.
                boolean missingView = candidate.getErrorCode() == -2106
                    || normalized.contains("无效的表或视图名")
                    || normalized.contains("invalid table or view")
                    || normalized.contains("table or view does not exist");
                if (metadataObject && missingView) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Dictionary metadata is unusable when the session may not read the system views or when the
     * views themselves are missing. Both cases fall through to JDBC {@link DatabaseMetaData}.
     */
    private static boolean isDamengMetadataDictionaryUnavailableError(Throwable error) {
        return isDamengMetadataPermissionError(error) || isDamengMissingMetadataViewError(error);
    }

    /** Dictionary relations whose absence or inaccessibility degrades metadata to JDBC. */
    private static boolean looksLikeCoreMetadataObject(String normalized) {
        return normalized.contains("all_objects")
            || normalized.contains("sysobjects")
            || normalized.contains("all_dependencies")
            || normalized.contains("all_tab_comments")
            || normalized.contains("all_tab_columns")
            || normalized.contains("all_col_comments")
            || normalized.contains("dbms_metadata")
            || normalized.contains("get_ddl");
    }

    /**
     * 判断错误是否属于「元数据不可用」：DBMS_METADATA 系统包未安装/无权限、
     * 或系统字典视图缺失/无权限。典型 DM 错误码：[‑3325] 包/对象解析失败、
     * [‑2207] 无法解析的成员访问表达式（如 SF_DBMS_METADATA_RETURN_DDL）。
     * 此类错误应触发源码/DDL 降级，而不是让双击对象查看源码直接报错。
     */
    private static boolean isDamengMetadataUnavailableError(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                int errorCode = candidate.getErrorCode();
                if (errorCode == -3325 || errorCode == -2207) {
                    return true;
                }
                if (isDamengPermissionError(candidate)) {
                    return true;
                }
                String message = candidate.getMessage();
                if (message == null) {
                    continue;
                }
                String normalized = message.toLowerCase(Locale.ROOT);
                boolean metadataObject = normalized.contains("all_objects")
                    || normalized.contains("sysobjects")
                    || normalized.contains("all_dependencies")
                    || normalized.contains("all_tab_comments")
                    || normalized.contains("dbms_metadata")
                    || normalized.contains("get_ddl")
                    || normalized.contains("return_ddl")
                    || normalized.contains("all_source")
                    || normalized.contains("all_views")
                    || normalized.contains("all_triggers")
                    || normalized.contains("all_sequences")
                    || normalized.contains("systexts")
                    // DM8 may report a view's metadata failure as an internal
                    // index lookup error without mentioning DBMS_METADATA.
                    || normalized.contains("内部索引")
                    || normalized.contains("internal index");
                boolean permissionDenied = normalized.contains("权限")
                    || normalized.contains("privilege")
                    || normalized.contains("permission")
                    || normalized.contains("access denied")
                    || normalized.contains("not authorized");
                boolean missingObject = normalized.contains("解析失败")
                    || normalized.contains("无法解析")
                    || normalized.contains("不存在")
                    || normalized.contains("未找到")
                    || normalized.contains("not exist")
                    || normalized.contains("does not exist")
                    || normalized.contains("not found")
                    || normalized.contains("未发现");
                if (metadataObject && (permissionDenied || missingObject)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * 达梦中文环境在无权限时只返回「权限不足」（vendorCode -5669），消息里不带对象名，
     * 无法通过 {@link #isDamengMetadataUnavailableError} 的对象名匹配识别。
     * 这类错误同样应按「元数据不可用」处理：走字典视图降级，而不是让查看对象直接报错。
     */
    private static boolean isDamengPermissionError(SQLException error) {
        if (error.getErrorCode() == -5669) {
            return true;
        }
        String message = error.getMessage();
        if (message == null) {
            return false;
        }
        String normalized = message.toLowerCase(Locale.ROOT);
        return normalized.contains("权限")
            || normalized.contains("privilege")
            || normalized.contains("permission")
            || normalized.contains("access denied")
            || normalized.contains("not authorized");
    }

    /** 连接类错误（断连/超时等）不属于元数据不可用，必须继续上抛。 */
    private static boolean isDamengConnectionError(Throwable error) {
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (current instanceof SQLRecoverableException
                || current instanceof SQLNonTransientConnectionException
                || current instanceof SQLTransientConnectionException) {
                return true;
            }
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                String message = candidate.getMessage();
                if (message == null) {
                    continue;
                }
                String normalized = message.toLowerCase(Locale.ROOT);
                if (normalized.contains("connection reset")
                    || normalized.contains("connection lost")
                    || normalized.contains("connection closed")
                    || normalized.contains("关闭的连接")
                    || normalized.contains("网络通信异常")
                    || normalized.contains("通信异常")
                    || normalized.contains("socket")
                    || normalized.contains("timed out")
                    || normalized.contains("超时")) {
                    return true;
                }
            }
        }
        return false;
    }

    private List<TableInfo> executeConstrainedTables(MetadataQuery query, MetadataListConstraints constraints) {
        return unchecked(() -> {
            List<TableInfo> result = new ArrayList<>();
            try (PreparedStatement stmt = requireConnected().prepareStatement(query.sql())) {
                bind(stmt, query.args());
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString("TABLE_NAME"), normalizeObjectType(rs.getString("TABLE_TYPE")), rs.getString("COMMENTS")));
                    }
                }
            }
            return constraints.withoutPaging().filterTables(result);
        });
    }

    private List<TableInfo> executeRawConstrainedTables(String schema, MetadataListConstraints constraints) {
        List<TableInfo> candidates = executeConstrainedTables(
            buildRawConstrainedTablesQuery(schema, constraints),
            MetadataListConstraints.NONE
        );
        return constraints.filterTables(candidates);
    }

    static MetadataQuery buildConstrainedTablesQuery(String schema, MetadataListConstraints constraints) {
        return buildConstrainedTablesQuery(schema, constraints, DAMENG_SYSTEM_MATERIALIZED_VIEW_JOIN_SQL);
    }

    static MetadataQuery buildAccessibleConstrainedTablesQuery(
        String schema,
        MetadataListConstraints constraints
    ) {
        return buildConstrainedTablesQuery(schema, constraints, DAMENG_ACCESSIBLE_MATERIALIZED_VIEW_JOIN_SQL);
    }

    static MetadataQuery buildRawConstrainedTablesQuery(
        String schema,
        MetadataListConstraints constraints
    ) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        List<String> objectTypes = rawDamengTableObjectTypes(normalized);
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder("""
            SELECT o.OBJECT_NAME AS TABLE_NAME,
                   o.OBJECT_TYPE AS TABLE_TYPE,
                   c.COMMENTS
            FROM ALL_OBJECTS o
            LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
            WHERE o.OWNER = ?
            """.stripIndent().trim());
        args.add(schema);
        appendRawObjectTypePredicate(sql, args, objectTypes);
        sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
        appendNameFilter(sql, args, "o.OBJECT_NAME", normalized);
        sql.append(" ORDER BY o.OBJECT_NAME");
        return new MetadataQuery(sql.toString(), args);
    }

    private static MetadataQuery buildConstrainedTablesQuery(
        String schema,
        MetadataListConstraints constraints,
        String materializedViewJoinSql
    ) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        boolean classifyMaterializedViews = needsMaterializedViewClassification(normalized);
        String objectTypeSql = classifyMaterializedViews ? DAMENG_CLASSIFIED_OBJECT_TYPE_SQL : "o.OBJECT_TYPE";
        String classificationJoinSql = classifyMaterializedViews ? materializedViewJoinSql : "";
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder(("""
            SELECT o.OBJECT_NAME AS TABLE_NAME,
                   %s AS TABLE_TYPE,
                   c.COMMENTS
            FROM ALL_OBJECTS o
            LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
            %s
            WHERE o.OWNER = ?
            """).formatted(objectTypeSql, classificationJoinSql).stripIndent().trim());
        args.add(schema);
        appendDamengObjectTypePredicate(sql, args, normalized, true, objectTypeSql);
        sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
        appendNameFilter(sql, args, "o.OBJECT_NAME", normalized);
        sql.append(" ORDER BY o.OBJECT_NAME");
        appendLimitOffset(sql, args, normalized);
        return new MetadataQuery(sql.toString(), args);
    }

    private boolean schemaMatchesConnectedUser(String schema) {
        return connectedUsername != null
            && schema != null
            && !connectedUsername.isBlank()
            && schema.equalsIgnoreCase(connectedUsername);
    }

    /**
     * DM resolves an unqualified object name in the session's current schema, and dbx sends an
     * unqualified metadata request whenever the editor's source table has no schema selected
     * (the same Oracle-like contract `oracle` and `oceanbase-oracle` follow). Looking up
     * `OWNER = ''` instead reported "no columns" for tables that exist, so column comments never
     * reached the result-column tooltip (issue #10221).
     */
    private String normalizeSchema(String schema) {
        if (schema != null && !schema.isBlank()) {
            return schema;
        }
        return effectiveMetadataSchema(currentSchemaOrBlank(), connectedUsername);
    }

    static String effectiveMetadataSchema(String currentSchema, String connectedUsername) {
        if (currentSchema != null && !currentSchema.isBlank()) {
            return currentSchema;
        }
        return connectedUsername == null ? "" : connectedUsername;
    }

    private String currentSchemaOrBlank() {
        try (Statement stmt = requireConnected().createStatement();
             ResultSet rs = stmt.executeQuery("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL")) {
            if (rs.next()) {
                String current = rs.getString(1);
                if (current != null && !current.isBlank()) {
                    return current;
                }
            }
        } catch (Exception error) {
            // Current schema resolution is best-effort: any failure (including environments without
            // SYS_CONTEXT support, query execution errors, or pathological drivers returning a null
            // Statement) falls back to an empty string, allowing the caller to fall back to the
            // connected username.
        }
        return "";
    }

    private static boolean includesSupportedObjectTypes(MetadataListConstraints constraints) {
        return constraints.includesTableLikeTypes()
            || constraints.objectTypeAllowed("PROCEDURE")
            || constraints.objectTypeAllowed("FUNCTION")
            || constraints.objectTypeAllowed("SEQUENCE")
            || constraints.objectTypeAllowed("PACKAGE")
            || constraints.objectTypeAllowed("PACKAGE_BODY")
            || constraints.hasObjectTypes() && constraints.objectTypeAllowed("TRIGGER")
            || constraints.objectTypeAllowed("TYPE")
            || constraints.objectTypeAllowed("TYPE_BODY");
    }

    private static void appendDamengObjectTypePredicate(
        StringBuilder sql,
        List<Object> args,
        MetadataListConstraints constraints,
        boolean tableOnly,
        String objectTypeSql
    ) {
        List<String> objectTypes = tableOnly ? damengTableObjectTypes(constraints) : damengObjectTypes(constraints);
        if (objectTypes.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND ").append(objectTypeSql)
            .append(" IN (").append(placeholders(objectTypes.size())).append(")");
        args.addAll(objectTypes);
    }

    private static List<String> damengTableObjectTypes(MetadataListConstraints constraints) {
        List<String> result = new ArrayList<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            result.add("TABLE");
        }
        if (constraints.tableTypeAllowed("VIEW")) {
            result.add("VIEW");
        }
        if (constraints.tableTypeAllowed("MATERIALIZED_VIEW")) {
            result.add("MATERIALIZED_VIEW");
        }
        return result;
    }

    private static List<String> damengObjectTypes(MetadataListConstraints constraints) {
        List<String> result = damengTableObjectTypes(constraints);
        if (constraints.objectTypeAllowed("PROCEDURE")) {
            result.add("PROCEDURE");
        }
        if (constraints.objectTypeAllowed("FUNCTION")) {
            result.add("FUNCTION");
        }
        if (constraints.objectTypeAllowed("SEQUENCE")) {
            result.add("SEQUENCE");
        }
        if (constraints.objectTypeAllowed("PACKAGE")) {
            result.add("PACKAGE");
        }
        if (constraints.objectTypeAllowed("PACKAGE_BODY")) {
            result.add("PACKAGE BODY");
        }
        if (constraints.hasObjectTypes() && constraints.objectTypeAllowed("TRIGGER")) result.add("TRIGGER");
        if (constraints.objectTypeAllowed("TYPE")) {
            result.add("TYPE");
        }
        if (constraints.objectTypeAllowed("TYPE_BODY")) {
            result.add("TYPE BODY");
        }
        return result;
    }

    private static List<String> rawDamengTableObjectTypes(MetadataListConstraints constraints) {
        LinkedHashSet<String> result = new LinkedHashSet<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            result.add("TABLE");
        }
        if (constraints.tableTypeAllowed("VIEW") || constraints.tableTypeAllowed("MATERIALIZED_VIEW")) {
            // DM8 may expose a materialized view as VIEW in ALL_OBJECTS. Keep
            // the direct catalog type too for versions that report it accurately.
            result.add("VIEW");
            result.add("MATERIALIZED VIEW");
        }
        return new ArrayList<>(result);
    }

    private static List<String> rawDamengObjectTypes(MetadataListConstraints constraints) {
        List<String> result = rawDamengTableObjectTypes(constraints);
        if (constraints.objectTypeAllowed("PROCEDURE")) {
            result.add("PROCEDURE");
        }
        if (constraints.objectTypeAllowed("FUNCTION")) {
            result.add("FUNCTION");
        }
        if (constraints.objectTypeAllowed("SEQUENCE")) {
            result.add("SEQUENCE");
        }
        if (constraints.objectTypeAllowed("PACKAGE")) {
            result.add("PACKAGE");
        }
        if (constraints.objectTypeAllowed("PACKAGE_BODY")) {
            result.add("PACKAGE BODY");
        }
        if (constraints.hasObjectTypes() && constraints.objectTypeAllowed("TRIGGER")) result.add("TRIGGER");
        if (constraints.objectTypeAllowed("TYPE")) {
            result.add("TYPE");
        }
        if (constraints.objectTypeAllowed("TYPE_BODY")) {
            result.add("TYPE BODY");
        }
        return result;
    }

    private static void appendRawObjectTypePredicate(
        StringBuilder sql,
        List<Object> args,
        List<String> objectTypes
    ) {
        if (objectTypes.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND o.OBJECT_TYPE IN (").append(placeholders(objectTypes.size())).append(")");
        args.addAll(objectTypes);
    }

    private static boolean needsMaterializedViewClassification(MetadataListConstraints constraints) {
        return constraints.tableTypeAllowed("VIEW") || constraints.tableTypeAllowed("MATERIALIZED_VIEW");
    }

    private static void appendNameFilter(StringBuilder sql, List<Object> args, String column, MetadataListConstraints constraints) {
        if (!constraints.hasFilter()) {
            return;
        }
        sql.append(" AND UPPER(").append(column).append(") LIKE ? ESCAPE '~'");
        args.add(constraints.fuzzyLikePattern('~').toUpperCase(Locale.ROOT));
    }

    private static void appendLimitOffset(StringBuilder sql, List<Object> args, MetadataListConstraints constraints) {
        if (!constraints.hasLimit()) {
            return;
        }
        sql.append(" LIMIT ?");
        args.add(constraints.getLimit());
        if (constraints.hasOffset()) {
            sql.append(" OFFSET ?");
            args.add(constraints.getOffset());
        }
    }

    private static String placeholders(int count) {
        return String.join(", ", java.util.Collections.nCopies(count, "?"));
    }

    private static void bind(PreparedStatement stmt, List<Object> args) throws Exception {
        for (int index = 0; index < args.size(); index += 1) {
            Object arg = args.get(index);
            if (arg instanceof Integer) {
                stmt.setInt(index + 1, (Integer) arg);
            } else if (arg == null) {
                stmt.setObject(index + 1, null);
            } else {
                stmt.setString(index + 1, String.valueOf(arg));
            }
        }
    }

    static final class MetadataQuery {
        private final String sql;
        private final List<Object> args;

        MetadataQuery(String sql, List<Object> args) {
            this.sql = sql;
            this.args = args;
        }

        String sql() {
            return sql;
        }

        List<Object> args() {
            return args;
        }
    }

    private static String normalizeObjectType(String value) {
        String upper = value == null ? "" : value.trim().toUpperCase(Locale.ROOT).replace(' ', '_').replace('-', '_');
        if (upper.contains("MATERIALIZED") && upper.contains("VIEW")) {
            return "MATERIALIZED_VIEW";
        }
        if (upper.contains("VIEW")) {
            return "VIEW";
        }
        if (upper.contains("TABLE")) {
            return "TABLE";
        }
        return upper;
    }

    @Override
    public CompletionAssistantResponse completionAssistantSearch(CompletionAssistantRequest request) {
        if (request == null) {
            return new CompletionAssistantResponse(List.of(), false, false);
        }
        List<CompletionAssistantObjectKind> kinds = request.getObject_kinds();
        boolean wantsColumns = kinds.contains(CompletionAssistantObjectKind.COLUMN);
        boolean wantsTables = kinds.isEmpty()
            || kinds.contains(CompletionAssistantObjectKind.TABLE)
            || kinds.contains(CompletionAssistantObjectKind.VIEW);
        boolean wantsSchemas = kinds.contains(CompletionAssistantObjectKind.SCHEMA);
        if (!wantsColumns && !wantsTables && !wantsSchemas) {
            return super.completionAssistantSearch(request);
        }
        if (legacyJdbcMetadata) {
            return StandardJdbcMetadata.INSTANCE.completionAssistantSearch(
                requireConnected(),
                DM6_METADATA_PROFILE,
                getConfiguredDatabase(),
                request
            );
        }
        if (wantsColumns && !wantsTables && !wantsSchemas) {
            return completionAssistantColumns(request);
        }
        if (wantsSchemas && !wantsTables && !wantsColumns) {
            return completionAssistantSchemas(request);
        }
        if (wantsTables && !wantsColumns && !wantsSchemas) {
            return completionAssistantTables(request);
        }
        int limit = boundedCompletionLimit(request.getMax_results());
        List<CompletionAssistantCandidate> merged = new ArrayList<>();
        boolean incomplete = false;
        if (wantsSchemas && merged.size() < limit) {
            CompletionAssistantResponse schemas = completionAssistantSchemas(request);
            appendBoundedCandidates(merged, schemas.getCandidates(), limit);
            incomplete = incomplete || schemas.getIncomplete();
        }
        if (wantsTables && merged.size() < limit) {
            CompletionAssistantResponse tables = completionAssistantTables(request);
            appendBoundedCandidates(merged, tables.getCandidates(), limit);
            incomplete = incomplete || tables.getIncomplete();
        }
        if (wantsColumns && merged.size() < limit) {
            CompletionAssistantResponse columns = completionAssistantColumns(request);
            appendBoundedCandidates(merged, columns.getCandidates(), limit);
            incomplete = incomplete || columns.getIncomplete();
        }
        return new CompletionAssistantResponse(merged, incomplete, false);
    }

    private CompletionAssistantResponse completionAssistantSchemas(CompletionAssistantRequest request) {
        int limit = boundedCompletionLimit(request.getMax_results());
        String mask = request.getMask().trim();
        boolean caseSensitive = request.getCase_sensitive();
        CompletionAssistantMatchMode matchMode = request.getMatch_mode();
        String database = blankToNull(request.getDatabase());
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        boolean incomplete = false;
        for (String schema : listSchemas()) {
            if (schema == null || schema.isBlank()) {
                continue;
            }
            if (!matchesCompletionMask(schema, mask, matchMode, caseSensitive)) {
                continue;
            }
            if (candidates.size() == limit) {
                incomplete = true;
                break;
            }
            candidates.add(new CompletionAssistantCandidate(
                schema,
                CompletionAssistantCandidateKind.SCHEMA,
                database,
                schema,
                null,
                null,
                null,
                "SCHEMA"
            ));
        }
        return new CompletionAssistantResponse(candidates, incomplete, false);
    }

    private static boolean completionDictionaryUnavailable(RuntimeException error, boolean columns) {
        if (isDamengConnectionError(error) || isTimeoutError(error)) return false;
        boolean denied = false;
        if (error.getCause() instanceof SQLException sql) {
            // 补全查询只读数据字典，达梦可能仅返回权限错误码而不带字典名。
            for (Throwable cause : sql) {
                if (!(cause instanceof SQLException candidate)) continue;
                if (isConnectionError(candidate)) return false;
                if (candidate.getErrorCode() == -5669) denied = true;
            }
            if (columns && isMissingColumnTypeFunction(sql)) return true;
        }
        return denied || isDamengMetadataDictionaryUnavailableError(error)
            || (!columns && isDamengInvalidDatetimeMetadataError(error));
    }

    private CompletionAssistantResponse completionAssistantTables(CompletionAssistantRequest request) {
        int limit = boundedCompletionLimit(request.getMax_results());
        boolean caseSensitive = request.getCase_sensitive();
        String mask = request.getMask().trim();
        CompletionAssistantMatchMode matchMode = request.getMatch_mode();
        List<String> objectTypes = completionTableObjectTypes(request.getObject_kinds());
        String database = blankToNull(request.getDatabase());
        String owner = normalizeSchema(request.getGlobal_search()
            ? firstNonBlank(caseSensitive, request.getSchema(), request.getParent_schema())
            : firstNonBlank(caseSensitive, request.getParent_schema(), request.getSchema()));
        try {
            if (request.getGlobal_search()) {
                return queryCompletionTablesGlobal(
                    owner,
                    objectTypes,
                    mask,
                    matchMode,
                    caseSensitive,
                    limit,
                    database
                );
            }
            if (owner.isEmpty()) {
                return new CompletionAssistantResponse(List.of(), false, false);
            }
            CompletionAssistantResponse exact = queryCompletionTablesScoped(
                owner,
                false,
                objectTypes,
                mask,
                matchMode,
                caseSensitive,
                limit,
                database
            );
            if (!exact.getCandidates().isEmpty() || caseSensitive) {
                return exact;
            }
            String upperOwner = owner.toUpperCase(Locale.ROOT);
            if (!upperOwner.equals(owner)) {
                CompletionAssistantResponse upper = queryCompletionTablesScoped(
                    upperOwner,
                    false,
                    objectTypes,
                    mask,
                    matchMode,
                    false,
                    limit,
                    database
                );
                if (!upper.getCandidates().isEmpty()) {
                    return upper;
                }
            }
            return queryCompletionTablesScoped(
                owner,
                true,
                objectTypes,
                mask,
                matchMode,
                false,
                limit,
                database
            );
        } catch (RuntimeException error) {
            if (!completionDictionaryUnavailable(error, false)) throw error;
            if (request.getGlobal_search()) {
                return StandardJdbcMetadata.INSTANCE.completionAssistantSearch(
                    requireConnected(),
                    DM6_METADATA_PROFILE,
                    getConfiguredDatabase(),
                    request
                );
            }
            // JDBC 的模式名是匹配串，必须先核对当前模式，再按补全规则过滤和截断。
            MetadataListConstraints constraints = new MetadataListConstraints(null, null, null, objectTypes);
            List<TableInfo> tables = executeJdbcMetadataTables(owner, constraints, true);
            // 会话当前模式已经是实际名称，只有显式传入的非精确标识符可以再按大写查找。
            if (tables.isEmpty() && !caseSensitive && firstNonBlank(request.getParent_schema(), request.getSchema()) != null) {
                String upperOwner = owner.toUpperCase(Locale.ROOT);
                if (!upperOwner.equals(owner)) {
                    owner = upperOwner;
                    tables = executeJdbcMetadataTables(owner, constraints, true);
                }
            }
            List<CompletionAssistantCandidate> candidates = new ArrayList<>();
            for (TableInfo table : tables) {
                if (!matchesCompletionMask(table.getName(), mask, matchMode, caseSensitive)) continue;
                if (candidates.size() == limit) return new CompletionAssistantResponse(candidates, true, false);
                CompletionAssistantCandidateKind kind = "TABLE".equals(table.getTable_type())
                    ? CompletionAssistantCandidateKind.TABLE : CompletionAssistantCandidateKind.VIEW;
                candidates.add(new CompletionAssistantCandidate(table.getName(), kind, database, owner,
                    null, null, table.getComment(), table.getTable_type()));
            }
            return new CompletionAssistantResponse(candidates, false, false);
        }
    }

    private CompletionAssistantResponse queryCompletionTablesScoped(
        String owner,
        boolean caseInsensitiveOwner,
        List<String> objectTypes,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive,
        int limit,
        String database
    ) {
        return unchecked(() -> {
            List<Object> args = new ArrayList<>();
            StringBuilder sql = new StringBuilder("""
                SELECT /*+ PARALLEL(1) */
                       o.OWNER,
                       o.OBJECT_NAME AS TABLE_NAME,
                       o.OBJECT_TYPE AS TABLE_TYPE,
                       c.COMMENTS
                FROM ALL_OBJECTS o
                LEFT JOIN ALL_TAB_COMMENTS c
                    ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
                WHERE
                """.stripIndent().trim());
            sql.append(caseInsensitiveOwner ? " UPPER(o.OWNER) = UPPER(?)" : " o.OWNER = ?");
            args.add(owner);
            appendRawObjectTypePredicate(sql, args, objectTypes);
            sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
            appendCompletionMaskPredicate(sql, args, "o.OBJECT_NAME", mask, matchMode, caseSensitive);
            sql.append(" ORDER BY o.OBJECT_NAME, o.OWNER LIMIT ?");
            args.add(limit + 1);
            return executeCompletionTablesQuery(sql.toString(), args, limit, database);
        });
    }

    private CompletionAssistantResponse queryCompletionTablesGlobal(
        String preferredSchema,
        List<String> objectTypes,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive,
        int limit,
        String database
    ) {
        return unchecked(() -> {
            List<Object> args = new ArrayList<>();
            StringBuilder sql = new StringBuilder("""
                SELECT /*+ PARALLEL(1) */
                       o.OWNER,
                       o.OBJECT_NAME AS TABLE_NAME,
                       o.OBJECT_TYPE AS TABLE_TYPE,
                       c.COMMENTS
                FROM ALL_OBJECTS o
                LEFT JOIN ALL_TAB_COMMENTS c
                    ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
                WHERE 1 = 1
                """.stripIndent().trim());
            appendRawObjectTypePredicate(sql, args, objectTypes);
            sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
            appendCompletionMaskPredicate(sql, args, "o.OBJECT_NAME", mask, matchMode, caseSensitive);
            if (!preferredSchema.isEmpty()) {
                sql.append(" ORDER BY CASE WHEN UPPER(o.OWNER) = UPPER(?) THEN 0 ELSE 1 END, o.OBJECT_NAME, o.OWNER LIMIT ?");
                args.add(preferredSchema);
            } else {
                sql.append(" ORDER BY o.OBJECT_NAME, o.OWNER LIMIT ?");
            }
            args.add(limit + 1);
            return executeCompletionTablesQuery(sql.toString(), args, limit, database);
        });
    }

    private CompletionAssistantResponse executeCompletionTablesQuery(
        String sql,
        List<Object> args,
        int limit,
        String database
    ) throws Exception {
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        boolean incomplete = false;
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            bind(stmt, args);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString("TABLE_NAME");
                    if (name == null || name.isBlank()) {
                        continue;
                    }
                    if (candidates.size() == limit) {
                        incomplete = true;
                        break;
                    }
                    String owner = rs.getString("OWNER");
                    String objectType = normalizeObjectType(rs.getString("TABLE_TYPE"));
                    CompletionAssistantCandidateKind kind = "VIEW".equals(objectType) || "MATERIALIZED_VIEW".equals(objectType)
                        ? CompletionAssistantCandidateKind.VIEW
                        : CompletionAssistantCandidateKind.TABLE;
                    candidates.add(new CompletionAssistantCandidate(
                        name,
                        kind,
                        database,
                        owner,
                        null,
                        null,
                        rs.getString("COMMENTS"),
                        objectType
                    ));
                }
            }
        }
        return new CompletionAssistantResponse(candidates, incomplete, false);
    }

    private CompletionAssistantResponse completionAssistantColumns(CompletionAssistantRequest request) {
        boolean caseSensitive = request.getCase_sensitive();
        String parentName = firstNonBlank(caseSensitive, request.getParent_name());
        if (parentName == null) {
            return new CompletionAssistantResponse(List.of(), false, false);
        }
        String owner = normalizeSchema(firstNonBlank(caseSensitive, request.getParent_schema(), request.getSchema()));
        if (owner.isEmpty()) {
            return new CompletionAssistantResponse(List.of(), false, false);
        }
        int limit = boundedCompletionLimit(request.getMax_results());
        String mask = request.getMask().trim();
        CompletionAssistantMatchMode matchMode = request.getMatch_mode();
        String database = blankToNull(request.getDatabase());
        try {
            CompletionAssistantResponse exact = queryCompletionColumnsExact(
                owner,
                parentName,
                mask,
                matchMode,
                caseSensitive,
                limit,
                database
            );
            if (!exact.getCandidates().isEmpty() || caseSensitive) {
                return exact;
            }
            String upperOwner = owner.toUpperCase(Locale.ROOT);
            String upperTable = parentName.toUpperCase(Locale.ROOT);
            if (!upperOwner.equals(owner) || !upperTable.equals(parentName)) {
                CompletionAssistantResponse upper = queryCompletionColumnsExact(
                    upperOwner,
                    upperTable,
                    mask,
                    matchMode,
                    false,
                    limit,
                    database
                );
                if (!upper.getCandidates().isEmpty()) {
                    return upper;
                }
            }
            String[] resolved = resolveUniqueCaseInsensitiveColumnTarget(owner, parentName);
            if (resolved == null) {
                return exact;
            }
            boolean sameAsExact = resolved[0].equals(owner) && resolved[1].equals(parentName);
            boolean sameAsUpper = resolved[0].equals(upperOwner) && resolved[1].equals(upperTable);
            if (sameAsExact || sameAsUpper) {
                return exact;
            }
            return queryCompletionColumnsExact(
                resolved[0],
                resolved[1],
                mask,
                matchMode,
                false,
                limit,
                database
            );
        } catch (RuntimeException error) {
            if (!completionDictionaryUnavailable(error, true)) throw error;
            String rowOwner = owner;
            String rowTable = parentName;
            List<ColumnInfo> columns = unchecked(() -> columnsFromJdbcMetadata(owner, parentName, Set.of(), Set.of()));
            if (columns.isEmpty() && !caseSensitive) {
                String upperOwner = firstNonBlank(request.getParent_schema(), request.getSchema()) == null
                    ? owner : owner.toUpperCase(Locale.ROOT);
                String upperTable = parentName.toUpperCase(Locale.ROOT);
                if (!upperOwner.equals(owner) || !upperTable.equals(parentName)) {
                    columns = unchecked(() -> columnsFromJdbcMetadata(upperOwner, upperTable, Set.of(), Set.of()));
                    rowOwner = upperOwner;
                    rowTable = upperTable;
                }
                if (columns.isEmpty()) {
                    String[] resolved = resolveUniqueJdbcCompletionColumnTarget(owner, upperOwner, parentName);
                    if (resolved != null
                        && (!resolved[0].equals(owner) || !resolved[1].equals(parentName))
                        && (!resolved[0].equals(upperOwner) || !resolved[1].equals(upperTable))) {
                        columns = unchecked(() -> columnsFromJdbcMetadata(resolved[0], resolved[1], Set.of(), Set.of()));
                        rowOwner = resolved[0];
                        rowTable = resolved[1];
                    }
                }
            }
            List<CompletionAssistantCandidate> candidates = new ArrayList<>();
            for (ColumnInfo column : columns) {
                if (!matchesCompletionMask(column.getName(), mask, matchMode, caseSensitive)) continue;
                if (candidates.size() == limit) return new CompletionAssistantResponse(candidates, true, false);
                candidates.add(new CompletionAssistantCandidate(column.getName(), CompletionAssistantCandidateKind.COLUMN,
                    database, rowOwner, rowOwner, rowTable, column.getComment(), column.getData_type()));
            }
            return new CompletionAssistantResponse(candidates, false, false);
        }
    }

    private CompletionAssistantResponse queryCompletionColumnsExact(
        String owner,
        String table,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive,
        int limit,
        String database
    ) {
        return unchecked(() -> {
            List<Object> args = new ArrayList<>();
            StringBuilder sql = new StringBuilder("""
                SELECT /*+ PARALLEL(1) */
                       c.OWNER,
                       c.TABLE_NAME,
                       c.COLUMN_NAME,
                       c.DATA_TYPE,
                       c.DATA_PRECISION,
                       c.DATA_SCALE,
                       c.DATA_LENGTH,
                       c.CHAR_LENGTH,
                       c.CHAR_USED,
                       cc.COMMENTS
                FROM ALL_TAB_COLUMNS c
                LEFT JOIN ALL_COL_COMMENTS cc
                    ON cc.OWNER = c.OWNER
                    AND cc.TABLE_NAME = c.TABLE_NAME
                    AND cc.COLUMN_NAME = c.COLUMN_NAME
                WHERE c.OWNER = ? AND c.TABLE_NAME = ?
                """.stripIndent().trim());
            args.add(owner);
            args.add(table);
            appendCompletionMaskPredicate(sql, args, "c.COLUMN_NAME", mask, matchMode, caseSensitive);
            sql.append(" ORDER BY c.COLUMN_ID LIMIT ?");
            args.add(limit + 1);

            List<CompletionAssistantCandidate> candidates = new ArrayList<>();
            boolean incomplete = false;
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String columnName = rs.getString("COLUMN_NAME");
                        if (columnName == null || columnName.isBlank()) {
                            continue;
                        }
                        if (candidates.size() == limit) {
                            incomplete = true;
                            break;
                        }
                        String rowOwner = firstNonBlank(rs.getString("OWNER"), owner);
                        String rowTable = firstNonBlank(rs.getString("TABLE_NAME"), table);
                        String baseType = rs.getString("DATA_TYPE");
                        String dataType = baseType == null ? "" : formatDataType(
                            baseType,
                            intObject(rs, "DATA_PRECISION"),
                            intObject(rs, "DATA_SCALE"),
                            intObject(rs, "DATA_LENGTH"),
                            intObject(rs, "CHAR_LENGTH"),
                            rs.getString("CHAR_USED"),
                            null
                        );
                        candidates.add(new CompletionAssistantCandidate(
                            columnName,
                            CompletionAssistantCandidateKind.COLUMN,
                            database,
                            rowOwner,
                            rowOwner,
                            rowTable,
                            rs.getString("COMMENTS"),
                            dataType
                        ));
                    }
                }
            }
            return new CompletionAssistantResponse(candidates, incomplete, false);
        });
    }

    private String[] resolveUniqueJdbcCompletionColumnTarget(String owner, String upperOwner, String table) {
        List<String> owners = owner.equals(upperOwner) ? List.of(owner) : List.of(owner, upperOwner);
        String[] match = null;
        for (String candidateOwner : owners) {
            List<String> matches = executeJdbcMetadataTables(candidateOwner, MetadataListConstraints.NONE, true).stream()
                .map(TableInfo::getName)
                .filter(table::equalsIgnoreCase)
                .distinct()
                .limit(2)
                .toList();
            if (matches.size() > 1 || (match != null && !matches.isEmpty())) {
                return null;
            }
            if (!matches.isEmpty()) {
                match = new String[] { candidateOwner, matches.getFirst() };
            }
        }
        return match;
    }

    private String[] resolveUniqueCaseInsensitiveColumnTarget(String owner, String table) {
        return unchecked(() -> {
            String sql = """
                SELECT /*+ PARALLEL(1) */ DISTINCT c.OWNER, c.TABLE_NAME
                FROM ALL_TAB_COLUMNS c
                WHERE UPPER(c.OWNER) = UPPER(?) AND UPPER(c.TABLE_NAME) = UPPER(?)
                LIMIT 2
                """.stripIndent().trim();
            List<String[]> matches = new ArrayList<>();
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, owner);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String rowOwner = rs.getString("OWNER");
                        String rowTable = rs.getString("TABLE_NAME");
                        if (rowOwner != null && !rowOwner.isBlank() && rowTable != null && !rowTable.isBlank()) {
                            matches.add(new String[] { rowOwner, rowTable });
                        }
                    }
                }
            }
            return matches.size() == 1 ? matches.get(0) : null;
        });
    }

    private static List<String> completionTableObjectTypes(List<CompletionAssistantObjectKind> kinds) {
        LinkedHashSet<String> types = new LinkedHashSet<>();
        boolean any = kinds == null || kinds.isEmpty();
        if (any || kinds.contains(CompletionAssistantObjectKind.TABLE)) {
            types.add("TABLE");
        }
        if (any || kinds.contains(CompletionAssistantObjectKind.VIEW)) {
            types.add("VIEW");
            types.add("MATERIALIZED VIEW");
        }
        if (types.isEmpty()) {
            types.add("TABLE");
            types.add("VIEW");
            types.add("MATERIALIZED VIEW");
        }
        return new ArrayList<>(types);
    }

    private static void appendCompletionMaskPredicate(
        StringBuilder sql,
        List<Object> args,
        String column,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive
    ) {
        if (mask == null || mask.isEmpty()) {
            return;
        }
        String escaped = mask.replace("~", "~~").replace("%", "~%").replace("_", "~_");
        String pattern = matchMode == CompletionAssistantMatchMode.CONTAINS
            ? "%" + escaped + "%"
            : escaped + "%";
        if (caseSensitive) {
            sql.append(" AND ").append(column).append(" LIKE ? ESCAPE '~'");
            args.add(pattern);
        } else {
            sql.append(" AND UPPER(").append(column).append(") LIKE ? ESCAPE '~'");
            args.add(pattern.toUpperCase(Locale.ROOT));
        }
    }

    private static boolean matchesCompletionMask(
        String value,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive
    ) {
        if (mask == null || mask.isEmpty()) {
            return true;
        }
        String candidate = caseSensitive ? value : value.toUpperCase(Locale.ROOT);
        String needle = caseSensitive ? mask : mask.toUpperCase(Locale.ROOT);
        return matchMode == CompletionAssistantMatchMode.CONTAINS
            ? candidate.contains(needle)
            : candidate.startsWith(needle);
    }

    private static int boundedCompletionLimit(Integer requested) {
        if (requested == null || requested <= 0) {
            return 200;
        }
        return Math.min(requested, 1000);
    }

    private static void appendBoundedCandidates(
        List<CompletionAssistantCandidate> target,
        List<CompletionAssistantCandidate> incoming,
        int limit
    ) {
        for (CompletionAssistantCandidate candidate : incoming) {
            if (target.size() >= limit) {
                break;
            }
            target.add(candidate);
        }
    }

    private static String firstNonBlank(String... values) {
        return firstNonBlank(false, values);
    }

    private static String firstNonBlank(boolean preserveWhitespace, String... values) {
        if (values == null) {
            return null;
        }
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return preserveWhitespace ? value : value.trim();
            }
        }
        return null;
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }

    @Override
    public List<ObjectInfo> listObjects(String schema) {
        return queryConstrainedObjects(schema, MetadataListConstraints.NONE);
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        return queryConstrainedObjects(schema, MetadataListConstraints.orNone(constraints));
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints, MetadataReadOptions options) {
        if (options == null || !options.exact() || legacyJdbcMetadata) return listObjects(schema, constraints);
        if (schema == null || schema.isEmpty()) throw new IllegalArgumentException("Exact metadata requires an owner");
        MetadataListConstraints requested = MetadataListConstraints.orNone(constraints);
        if (!requested.hasObjectTypes()) {
            List<String> kinds = damengObjectTypes(MetadataListConstraints.NONE);
            kinds.add("TRIGGER");
            requested = new MetadataListConstraints(requested.getFilter(), requested.getLimit(), requested.getOffset(), kinds);
        }
        List<ObjectInfo> objects = queryConstrainedObjectsWithoutValidity(schema, requested, true);
        applyViewValidity(objects, schema);
        if (objects.stream().anyMatch(object -> "TRIGGER".equals(object.getObject_type()))) {
            uncheckedVoid(() -> new OracleTriggerReader(requireConnected(), "dm").enrichObjects(objects, schema));
        }
        return objects;
    }

    private List<ObjectInfo> queryConstrainedObjects(String rawSchema, MetadataListConstraints constraints) {
        final String schema = normalizeSchema(rawSchema);
        List<ObjectInfo> objects;
        if (constraints.objectTypeAllowed("INDEX") && (constraints.hasObjectTypes() || constraints.isExactIdentity())) {
            // Merge before paging: separate dictionary sources must not each consume the offset.
            objects = new ArrayList<>();
            List<String> otherTypes = damengObjectTypes(constraints);
            if (!otherTypes.isEmpty()) {
                objects.addAll(queryConstrainedObjectsWithoutValidity(schema,
                    new MetadataListConstraints(constraints.getFilter(), null, null, otherTypes, constraints.isExactIdentity())));
            }
            objects.addAll(querySchemaIndexes(schema, constraints.withoutPaging()));
            objects.sort(java.util.Comparator.comparing(ObjectInfo::getName).thenComparing(ObjectInfo::getObject_type));
            objects = constraints.filterObjects(objects);
        } else {
            objects = queryConstrainedObjectsWithoutValidity(schema, constraints);
        }
        applyViewValidity(objects, schema);
        return objects;
    }

    private List<ObjectInfo> querySchemaIndexes(String schema, MetadataListConstraints constraints) {
        return unchecked(() -> {
            List<Object> args = new ArrayList<>();
            args.add(schema);
            StringBuilder sql = new StringBuilder("SELECT OWNER, INDEX_NAME, TABLE_OWNER, TABLE_NAME FROM ALL_INDEXES i WHERE i.OWNER = ?");
            appendNameFilter(sql, args, "i.INDEX_NAME", constraints);
            sql.append(" ORDER BY i.INDEX_NAME");
            List<ObjectInfo> objects = new ArrayList<>();
            try (PreparedStatement statement = requireConnected().prepareStatement(sql.toString())) {
                bind(statement, args);
                try (ResultSet rows = statement.executeQuery()) {
                    while (rows.next()) {
                        ObjectInfo index = new ObjectInfo(rows.getString(2), "INDEX", rows.getString(1), null);
                        index.setParent_schema(rows.getString(3));
                        index.setParent_name(rows.getString(4));
                        objects.add(index);
                    }
                }
            }
            return constraints.filterObjects(objects);
        });
    }

    private List<ObjectInfo> queryConstrainedObjectsWithoutValidity(String schema, MetadataListConstraints constraints) {
        return queryConstrainedObjectsWithoutValidity(schema, constraints, false);
    }

    private List<ObjectInfo> queryConstrainedObjectsWithoutValidity(String schema, MetadataListConstraints constraints, boolean exactOwner) {
        if (constraints.isExactIdentity()) {
            if (legacyJdbcMetadata) throw new UnsupportedOperationException("Legacy DM metadata does not support exact_metadata_identity_v1");
            return executeConstrainedObjects(schema, buildAccessibleConstrainedObjectsQuery(schema, constraints), constraints);
        }
        if (legacyJdbcMetadata) {
            return executeJdbcMetadataObjects(schema, constraints, false);
        }
        if (!includesSupportedObjectTypes(constraints)) {
            return List.of();
        }
        RuntimeException permissionError;
        try {
            return executeConstrainedObjects(schema, buildConstrainedObjectsQuery(schema, constraints), constraints);
        } catch (RuntimeException e) {
            if (!isDamengMetadataDictionaryUnavailableError(e)) {
                throw e;
            }
            permissionError = e;
        }
        if (needsMaterializedViewClassification(constraints)) {
            try {
                return executeConstrainedObjects(
                    schema,
                    buildAccessibleConstrainedObjectsQuery(schema, constraints),
                    constraints
                );
            } catch (RuntimeException e) {
                if (!isDamengMetadataDictionaryUnavailableError(e)) {
                    throw e;
                }
                permissionError.addSuppressed(e);
            }
        }
        if (needsMaterializedViewClassification(constraints) && schemaMatchesConnectedUser(schema)) {
            try {
                return executeConstrainedObjects(
                    schema,
                    buildConstrainedObjectsQuery(schema, constraints, DAMENG_USER_MATERIALIZED_VIEW_JOIN_SQL),
                    constraints
                );
            } catch (RuntimeException e) {
                if (!isDamengMetadataDictionaryUnavailableError(e)) {
                    throw e;
                }
                permissionError.addSuppressed(e);
            }
        }
        try {
            return executeRawConstrainedObjects(schema, constraints);
        } catch (RuntimeException e) {
            if (!isDamengMetadataDictionaryUnavailableError(e)) {
                throw e;
            }
            permissionError.addSuppressed(e);
        }
        // Only missing or inaccessible dictionary views reach here. JDBC can still list tables
        // for mixed trigger discovery, but cannot satisfy a dedicated exact read.
        boolean mixedTriggerDiscovery = constraints.includesTableLikeTypes()
            && constraints.objectTypeAllowed("TRIGGER")
            && !constraints.objectTypeAllowed("INDEX");
        if (exactOwner && !mixedTriggerDiscovery) {
            throw permissionError;
        }
        try {
            return executeJdbcMetadataObjects(schema, constraints, exactOwner);
        } catch (RuntimeException e) {
            e.addSuppressed(permissionError);
            throw e;
        }
    }

    private List<ObjectInfo> executeJdbcMetadataObjects(String schema, MetadataListConstraints constraints, boolean exactOwner) {
        if (!constraints.includesTableLikeTypes()) {
            return List.of();
        }
        List<ObjectInfo> objects = new ArrayList<>();
        for (TableInfo table : executeJdbcMetadataTables(schema, constraints, exactOwner)) {
            objects.add(new ObjectInfo(table.getName(), table.getTable_type(), schema, table.getComment(), table.getValid()));
        }
        return objects;
    }

    private List<ObjectInfo> executeConstrainedObjects(
        String schema,
        MetadataQuery query,
        MetadataListConstraints constraints
    ) {
        return unchecked(() -> {
            List<ObjectInfo> result = new ArrayList<>();
            try (PreparedStatement stmt = requireConnected().prepareStatement(query.sql())) {
                bind(stmt, query.args());
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(
                            rs.getString("OBJECT_NAME"),
                            normalizeObjectType(rs.getString("OBJECT_TYPE")),
                            schema,
                            rs.getString("COMMENTS")
                        ));
                    }
                }
            }
            return constraints.withoutPaging().filterObjects(result);
        });
    }

    private void applyViewValidity(List<ObjectInfo> objects, String schema) {
        List<String> viewNames = objects.stream()
            .filter(object -> "VIEW".equals(object.getObject_type()))
            .map(ObjectInfo::getName)
            .toList();
        Map<String, Boolean> validityByName = loadViewValidity(schema, viewNames);
        for (ObjectInfo object : objects) {
            if ("VIEW".equals(object.getObject_type())) {
                object.setValid(validityByName.get(object.getName()));
            }
        }
    }

    private List<TableInfo> withViewValidity(List<TableInfo> tables, String schema) {
        applyTableViewValidity(tables, schema);
        return tables;
    }

    private void applyTableViewValidity(List<TableInfo> tables, String schema) {
        List<String> viewNames = tables.stream()
            .filter(table -> "VIEW".equals(table.getTable_type()))
            .map(TableInfo::getName)
            .toList();
        Map<String, Boolean> validityByName = loadViewValidity(schema, viewNames);
        for (TableInfo table : tables) {
            if ("VIEW".equals(table.getTable_type())) {
                table.setValid(validityByName.get(table.getName()));
            }
        }
    }

    private Map<String, Boolean> loadViewValidity(String schema, List<String> viewNames) {
        Map<String, Boolean> validityByName = new HashMap<>();
        List<String> names = new ArrayList<>(new LinkedHashSet<>(viewNames));
        for (int offset = 0; offset < names.size(); offset += VIEW_VALIDITY_BATCH_SIZE) {
            List<String> batch = names.subList(offset, Math.min(offset + VIEW_VALIDITY_BATCH_SIZE, names.size()));
            try {
                unchecked(() -> {
                    try (PreparedStatement stmt = requireConnected().prepareStatement(
                        "SELECT OWNER, OBJECT_NAME, OBJECT_TYPE, STATUS "
                            + "FROM DBA_OBJECTS "
                            + "WHERE OBJECT_TYPE = 'VIEW' AND OWNER = ? AND OBJECT_NAME IN ("
                            + String.join(", ", Collections.nCopies(batch.size(), "?")) + ")"
                    )) {
                        stmt.setString(1, schema);
                        for (int index = 0; index < batch.size(); index++) {
                            stmt.setString(index + 2, batch.get(index));
                        }
                        try (ResultSet rs = stmt.executeQuery()) {
                            while (rs.next()) {
                                String name = rs.getString("OBJECT_NAME");
                                String status = rs.getString("STATUS");
                                if (name == null || status == null) {
                                    continue;
                                }
                                Boolean valid = switch (status.trim().toUpperCase(Locale.ROOT)) {
                                    case "VALID" -> Boolean.TRUE;
                                    case "INVALID" -> Boolean.FALSE;
                                    default -> null;
                                };
                                if (valid != null) {
                                    validityByName.put(name, valid);
                                }
                            }
                        }
                    }
                    return null;
                });
            } catch (RuntimeException error) {
                LOGGER.log(Level.FINE, "Unable to load Dameng view validity for schema " + schema, error);
            }
        }
        return validityByName;
    }

    private List<ObjectInfo> executeRawConstrainedObjects(String schema, MetadataListConstraints constraints) {
        List<ObjectInfo> candidates = executeConstrainedObjects(
            schema,
            buildRawConstrainedObjectsQuery(schema, constraints),
            MetadataListConstraints.NONE
        );
        return constraints.filterObjects(candidates);
    }

    static MetadataQuery buildConstrainedObjectsQuery(String schema, MetadataListConstraints constraints) {
        return buildConstrainedObjectsQuery(schema, constraints, DAMENG_SYSTEM_MATERIALIZED_VIEW_JOIN_SQL);
    }

    static MetadataQuery buildAccessibleConstrainedObjectsQuery(
        String schema,
        MetadataListConstraints constraints
    ) {
        return buildConstrainedObjectsQuery(schema, constraints, DAMENG_ACCESSIBLE_MATERIALIZED_VIEW_JOIN_SQL);
    }

    static MetadataQuery buildRawConstrainedObjectsQuery(
        String schema,
        MetadataListConstraints constraints
    ) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        List<String> objectTypes = rawDamengObjectTypes(normalized);
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder("""
            SELECT o.OBJECT_NAME,
                   o.OBJECT_TYPE,
                   c.COMMENTS
            FROM ALL_OBJECTS o
            LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
            WHERE o.OWNER = ?
            """.stripIndent().trim());
        args.add(schema);
        appendRawObjectTypePredicate(sql, args, objectTypes);
        sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
        appendNameFilter(sql, args, "o.OBJECT_NAME", normalized);
        sql.append(" ORDER BY o.OBJECT_NAME");
        return new MetadataQuery(sql.toString(), args);
    }

    private static MetadataQuery buildConstrainedObjectsQuery(
        String schema,
        MetadataListConstraints constraints,
        String materializedViewJoinSql
    ) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        boolean classifyMaterializedViews = needsMaterializedViewClassification(normalized);
        String objectTypeSql = classifyMaterializedViews ? DAMENG_CLASSIFIED_OBJECT_TYPE_SQL : "o.OBJECT_TYPE";
        String classificationJoinSql = classifyMaterializedViews ? materializedViewJoinSql : "";
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder(("""
            SELECT o.OBJECT_NAME,
                   %s AS OBJECT_TYPE,
                   c.COMMENTS
            FROM ALL_OBJECTS o
            LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = o.OWNER AND c.TABLE_NAME = o.OBJECT_NAME
            %s
            WHERE o.OWNER = ?
            """).formatted(objectTypeSql, classificationJoinSql).stripIndent().trim());
        args.add(schema);
        appendDamengObjectTypePredicate(sql, args, normalized, false, objectTypeSql);
        sql.append(" AND (o.OBJECT_TYPE <> 'TABLE' OR o.OBJECT_NAME NOT LIKE 'MTAB$_%')");
        appendNameFilter(sql, args, "o.OBJECT_NAME", normalized);
        sql.append(" ORDER BY CASE ").append(objectTypeSql)
            .append(" WHEN 'TABLE' THEN 0")
            .append(" WHEN 'VIEW' THEN 1")
            .append(" WHEN 'MATERIALIZED_VIEW' THEN 2")
            .append(" WHEN 'PROCEDURE' THEN 3")
            .append(" WHEN 'FUNCTION' THEN 4")
            .append(" ELSE 9 END, o.OBJECT_NAME");
        appendLimitOffset(sql, args, normalized);
        return new MetadataQuery(sql.toString(), args);
    }

    @Override
    public ObjectSource getObjectSource(String rawSchema, String name, String objectType) {
        final String schema = normalizeSchema(rawSchema);
        return unchecked(() -> {
            String dbmsType = damengDdlObjectType(objectType);
            RuntimeException dbmsError;
            try {
                String source = readDbmsMetadataObjectSource(dbmsType, name, schema);
                if (isOracleFamilyType(objectType) && !notBlank(source)) {
                    dbmsError = new IllegalStateException("DM8 returned empty type source for " + schema + "." + name);
                } else {
                    return new ObjectSource(name, objectType, schema, source, !isOracleFamilyType(objectType));
                }
            } catch (Exception error) {
                // 检查型异常（SQLException 等）由 unchecked 透传后在此处统一处理。
                RuntimeException runtimeError = error instanceof RuntimeException runtime ? runtime : new RuntimeException(error);
                if (!isDamengMetadataUnavailableError(runtimeError)) {
                    throw runtimeError;
                }
                dbmsError = runtimeError;
            }
            try {
                ObjectSource source = buildCatalogObjectSource(schema, name, objectType, dbmsError);
                if (isOracleFamilyType(objectType)) {
                    if (source == null || !notBlank(source.getSource()) || source.getSource().startsWith(CATALOG_BODY_HINT)) {
                        throw new IllegalStateException("DM8 could not read complete type source for " + schema + "." + name, dbmsError);
                    }
                    return new ObjectSource(name, objectType, schema, source.getSource(), false);
                }
                return source;
            } catch (RuntimeException fallbackError) {
                fallbackError.addSuppressed(dbmsError);
                throw fallbackError;
            }
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType, MetadataReadOptions options) {
        if (options == null || !options.exact() || legacyJdbcMetadata || !"TRIGGER".equalsIgnoreCase(objectType)) {
            return getObjectSource(schema, name, objectType);
        }
        return unchecked(() -> new OracleTriggerReader(requireConnected(), "dm").getObjectSource(schema, name));
    }

    private static boolean isOracleFamilyType(String objectType) {
        String normalized = normalizeObjectSourceType(objectType);
        return "TYPE".equals(normalized) || "TYPE_BODY".equals(normalized);
    }

    private String readDbmsMetadataObjectSource(String dbmsType, String name, String schema) throws Exception {
        String sql = "SELECT /*+ PARALLEL(1) */ DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL";
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, dbmsType);
            stmt.setString(2, name);
            stmt.setString(3, schema);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? coalesce(readTextColumn(rs, 1)) : "";
            }
        }
    }

    /**
     * 在 DBMS_METADATA 系统包缺失/无权限时（典型错误：[‑3325] 包/对象解析失败、
     * [‑2207] 无法解析的成员访问表达式，如 SF_DBMS_METADATA_RETURN_DDL），
     * 从系统字典视图重建对象源码：
     * <ul>
     *   <li>VIEW → SYS.SYSTEXTS 中的原始建视图语句，再回退至 ALL_VIEWS.TEXT</li>
     *   <li>MATERIALIZED_VIEW → ALL_VIEWS.TEXT</li>
     *   <li>TRIGGER → ALL_TRIGGERS.TRIGGER_BODY</li>
     *   <li>SEQUENCE → 由 ALL_SEQUENCES 元数据重建 CREATE SEQUENCE 语句</li>
     *   <li>PROCEDURE/FUNCTION/PACKAGE/PACKAGE_BODY/TYPE/TYPE_BODY → ALL_SOURCE 按 LINE 拼接，
     *       再以 SYS.SYSOBJECTS + SYS.SYSTEXTS(TXT/SEQNO) 作为最后一层</li>
     * </ul>
     * 所有字典来源都不可用时返回带原因说明的占位源码（不可编辑），避免双击对象查看源码直接报错；
     * 连接类错误（断连/超时等）不属于元数据不可用，继续上抛由上层处理会话。
     */
    private ObjectSource buildCatalogObjectSource(
        String schema,
        String name,
        String objectType,
        RuntimeException dbmsError
    ) throws Exception {
        String type = normalizeObjectSourceType(objectType);
        switch (type) {
            case "VIEW", "MATERIALIZED_VIEW" -> {
                if ("VIEW".equals(type)) {
                    ObjectSource original = originalViewSource(schema, name, objectType);
                    if (original != null) {
                        return original;
                    }
                }
                ObjectSource fromView = catalogTextSource(
                    schema,
                    name,
                    objectType,
                    "SELECT TEXT FROM ALL_VIEWS WHERE OWNER = ? AND VIEW_NAME = ?",
                    false
                );
                if (fromView != null) {
                    return fromView;
                }
            }
            case "TRIGGER" -> {
                ObjectSource fromTrigger = catalogTextSource(
                    schema,
                    name,
                    objectType,
                    "SELECT TRIGGER_BODY FROM ALL_TRIGGERS WHERE OWNER = ? AND TRIGGER_NAME = ?",
                    false
                );
                if (fromTrigger != null) {
                    return fromTrigger;
                }
            }
            case "SEQUENCE" -> {
                ObjectSource fromSequence = catalogSequenceSource(schema, name, objectType);
                if (fromSequence != null) {
                    return fromSequence;
                }
            }
            case "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY" -> {
                ObjectSource fromAllSource = catalogRoutineSource(schema, name, objectType);
                if (fromAllSource != null) {
                    return fromAllSource;
                }
                ObjectSource fromSystemText = catalogRoutineSystemText(schema, name, objectType);
                if (fromSystemText != null) {
                    return fromSystemText;
                }
            }
            default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
        }
        if (isOracleFamilyType(objectType)) {
            throw new IllegalStateException("DM8 could not read complete type source for " + schema + "." + name + " (" + objectType + ")", dbmsError);
        }
        return unavailableObjectSource(schema, name, objectType, dbmsError);
    }

    /**
     * 字典视图来源（ALL_VIEWS.TEXT / ALL_TRIGGERS.TRIGGER_BODY）通常只包含对象正文、
     * 不含完整的 CREATE/ALTER 语句头，不能作为可执行 DDL 保存，故标记为不可在线编辑。
     */
    private static final String CATALOG_BODY_HINT =
        "-- 以下内容来自系统字典视图，仅为对象正文，可能不包含完整语句头，不可在线编辑。\n";

    /** 读取单行单列文本（视图/触发器源码），空结果返回空串。 */
    private String scalarText(String sql, String schema, String name) throws Exception {
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? coalesce(readTextColumn(rs, 1)) : "";
            }
        }
    }

    private ObjectSource originalViewSource(String schema, String name, String objectType) {
        // Only SEQNO 0 holds the original declaration. SEQNO 1 repeats the normalized SELECT.
        ObjectSource original = catalogTextSource(schema, name, objectType, """
            SELECT t.TXT FROM SYS.SYSTEXTS t
            JOIN ALL_OBJECTS o ON o.OBJECT_ID = t.ID
            WHERE o.OWNER = ? AND o.OBJECT_NAME = ? AND o.OBJECT_TYPE = 'VIEW' AND t.SEQNO = 0
            """, true);
        if (original == null) {
            return null;
        }
        String ddl = original.getSource();
        return VIEW_DECLARATION.matcher(ddl).region(skipSqlTrivia(ddl, 0), ddl.length()).lookingAt() ? original : null;
    }

    private ObjectSource catalogTextSource(String schema, String name, String objectType, String sql, boolean editable) {
        try {
            String text = scalarText(sql, schema, name);
            if (!notBlank(text)) {
                return null;
            }
            if (!editable) {
                text = CATALOG_BODY_HINT + text;
            }
            return new ObjectSource(name, objectType, schema, text, editable);
        } catch (RuntimeException error) {
            return metadataTierError(error);
        } catch (Exception error) {
            return metadataTierError(new RuntimeException(error));
        }
    }

    private ObjectSource catalogSequenceSource(String schema, String name, String objectType) {
        try {
            String sql = """
                SELECT MIN_VALUE, MAX_VALUE, INCREMENT_BY, CYCLE_FLAG, ORDER_FLAG, CACHE_SIZE
                FROM ALL_SEQUENCES
                WHERE SEQUENCE_OWNER = ? AND SEQUENCE_NAME = ?
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, name);
                try (ResultSet rs = stmt.executeQuery()) {
                    if (!rs.next()) {
                        return null;
                    }
                    StringBuilder ddl = new StringBuilder("CREATE SEQUENCE ").append(qualifiedName(schema, name));
                    String minValue = rs.getString("MIN_VALUE");
                    String maxValue = rs.getString("MAX_VALUE");
                    String increment = rs.getString("INCREMENT_BY");
                    if (increment != null && !"1".equals(increment.trim())) {
                        ddl.append(" INCREMENT BY ").append(increment.trim());
                    }
                    if (minValue != null && !"1".equals(minValue.trim())) {
                        ddl.append(" MINVALUE ").append(minValue.trim());
                    }
                    if (maxValue != null) {
                        ddl.append(" MAXVALUE ").append(maxValue.trim());
                    }
                    String cache = rs.getString("CACHE_SIZE");
                    if (cache != null && !"0".equals(cache.trim())) {
                        ddl.append(" CACHE ").append(cache.trim());
                    } else {
                        ddl.append(" NOCACHE");
                    }
                    ddl.append("Y".equalsIgnoreCase(rs.getString("CYCLE_FLAG")) ? " CYCLE" : " NOCYCLE");
                    ddl.append("Y".equalsIgnoreCase(rs.getString("ORDER_FLAG")) ? " ORDER" : " NOORDER");
                    ddl.append(";");
                    // 序列 DDL 由元数据重建，不提供在线编辑。
                    return new ObjectSource(name, objectType, schema, ddl.toString(), false);
                }
            }
        } catch (RuntimeException error) {
            return metadataTierError(error);
        } catch (Exception error) {
            return metadataTierError(new RuntimeException(error));
        }
    }

    private ObjectSource catalogRoutineSource(String schema, String name, String objectType) {
        try {
            String type = normalizeObjectSourceType(objectType);
            List<String> typeCandidates = switch (type) {
                case "FUNCTION", "PROCEDURE" -> List.of("PROC", type);
                case "PACKAGE" -> List.of("PACKAGE");
                case "PACKAGE_BODY" -> List.of("PACKAGE BODY", "PACKAGE_BODY");
                case "TYPE" -> List.of("TYPE");
                case "TYPE_BODY" -> List.of("TYPE BODY", "TYPE_BODY");
                default -> List.of();
            };
            for (String candidate : typeCandidates) {
                String source = readAllSourceLines(schema, name, candidate);
                if (notBlank(source) && routineSourceMatchesRequestedType(schema, name, type, candidate, source)) {
                    return catalogRoutineObjectSource(schema, name, objectType, source);
                }
            }
            return null;
        } catch (RuntimeException error) {
            return metadataTierError(error);
        } catch (Exception error) {
            return metadataTierError(new RuntimeException(error));
        }
    }

    private String readAllSourceLines(String schema, String name, String sourceType) throws Exception {
        String sql = "SELECT TEXT FROM ALL_SOURCE WHERE OWNER = ? AND NAME = ? AND TYPE = ? ORDER BY LINE";
        StringBuilder source = new StringBuilder();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            stmt.setString(3, sourceType);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String line = coalesce(readTextColumn(rs, 1));
                    source.append(line);
                    if (!line.endsWith("\n")) {
                        source.append("\n");
                    }
                }
            }
        }
        return source.toString();
    }

    private boolean routineSourceMatchesRequestedType(
        String schema,
        String name,
        String objectType,
        String sourceType,
        String source
    ) {
        if (isOracleFamilyType(objectType)) {
            return oracleFamilyTypeSourceMatches(source, objectType);
        }
        if (!("FUNCTION".equals(objectType) || "PROCEDURE".equals(objectType))
            || !"PROC".equalsIgnoreCase(sourceType)) {
            return true;
        }
        String catalogType = readDamengRoutineObjectType(schema, name);
        return catalogType != null
            ? objectType.equals(catalogType)
            : routineSourceStartsWithType(source, objectType);
    }

    private static boolean oracleFamilyTypeSourceMatches(String source, String objectType) {
        String expected = "TYPE_BODY".equals(normalizeObjectSourceType(objectType)) ? "TYPE BODY" : "TYPE";
        String firstDeclaration = oracleFamilyTypeDeclaration(source.stripLeading());
        return expected.equals(firstDeclaration);
    }

    private static String oracleFamilyTypeDeclaration(String source) {
        String candidate = stripTypeDdlPrefix(source);
        if (startsWithRoutineDeclaration(candidate, "TYPE BODY")) {
            return "TYPE BODY";
        }
        return startsWithRoutineDeclaration(candidate, "TYPE") ? "TYPE" : "";
    }

    private static String stripTypeDdlPrefix(String source) {
        String upper = source.toUpperCase(Locale.ROOT);
        for (String prefix : List.of("CREATE OR REPLACE ", "CREATE ", "ALTER ")) {
            if (upper.startsWith(prefix)) {
                return source.substring(prefix.length()).stripLeading();
            }
        }
        return source;
    }

    private String readDamengRoutineObjectType(String schema, String name) {
        String sql = """
            SELECT o.INFO1
            FROM SYS.SYSOBJECTS o
            JOIN SYS.SYSOBJECTS s ON s.ID = o.SCHID AND s.TYPE$ = 'SCH'
            WHERE o.SUBTYPE$ = 'PROC' AND s.NAME = ? AND o.NAME = ?
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) {
                    return null;
                }
                String info1 = rs.getString(1);
                return switch (info1 == null ? "" : info1.trim()) {
                    case "0" -> "FUNCTION";
                    case "1" -> "PROCEDURE";
                    default -> "PROCEDURE";
                };
            }
        } catch (RuntimeException error) {
            if (isDamengConnectionError(error)) {
                throw error;
            }
            return null;
        } catch (Exception error) {
            if (isDamengConnectionError(error)) {
                throw new RuntimeException(error);
            }
            return null;
        }
    }

    private static boolean routineSourceStartsWithType(String source, String objectType) {
        String normalizedSource = source.stripLeading().toUpperCase(Locale.ROOT);
        String normalizedType = objectType.toUpperCase(Locale.ROOT);
        return startsWithRoutineDeclaration(normalizedSource, normalizedType)
            || startsWithRoutineDeclaration(normalizedSource, "CREATE " + normalizedType)
            || startsWithRoutineDeclaration(normalizedSource, "CREATE OR REPLACE " + normalizedType)
            || startsWithRoutineDeclaration(normalizedSource, "ALTER " + normalizedType);
    }

    private static ObjectSource catalogRoutineObjectSource(
        String schema,
        String name,
        String objectType,
        String source
    ) {
        String normalizedSource = source.stripLeading();
        String upperSource = normalizedSource.toUpperCase(Locale.ROOT);
        boolean executable = upperSource.startsWith("CREATE ") || upperSource.startsWith("ALTER ");
        if (!executable) {
            String declarationType = normalizeObjectSourceType(objectType).replace('_', ' ');
            if (startsWithRoutineDeclaration(normalizedSource, declarationType)) {
                normalizedSource = "CREATE OR REPLACE " + normalizedSource;
                executable = true;
            }
        }
        if (!executable) {
            normalizedSource = CATALOG_BODY_HINT + normalizedSource;
        }
        return new ObjectSource(name, objectType, schema, normalizedSource, executable);
    }

    private static boolean startsWithRoutineDeclaration(String source, String declarationType) {
        if (!source.regionMatches(true, 0, declarationType, 0, declarationType.length())) {
            return false;
        }
        return source.length() == declarationType.length()
            || Character.isWhitespace(source.charAt(declarationType.length()));
    }

    private ObjectSource catalogRoutineSystemText(String schema, String name, String objectType) {
        try {
            // DM 将过程/函数/包/类型的定义文本按行存放在 SYS.SYSTEXTS，
            // SYS.SYSOBJECTS 的 SCHID 关联所属 schema；适用于 ALL_SOURCE 不可用的实例。
            String sql = """
                SELECT t.TXT
                FROM SYS.SYSTEXTS t
                JOIN SYS.SYSOBJECTS o ON o.ID = t.ID
                JOIN SYS.SYSOBJECTS s ON s.ID = o.SCHID AND s.TYPE$ = 'SCH' AND s.NAME = ?
                WHERE o.NAME = ?
                """.stripIndent().trim();
            boolean typedType = isOracleFamilyType(objectType);
            if (typedType) {
                sql += " AND EXISTS (SELECT 1 FROM ALL_OBJECTS a WHERE a.OBJECT_ID = o.ID"
                    + " AND a.OWNER = s.NAME AND a.OBJECT_NAME = o.NAME AND a.OBJECT_TYPE = ?)";
            }
            sql += " ORDER BY t.SEQNO";
            StringBuilder source = new StringBuilder();
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, name);
                if (typedType) {
                    stmt.setString(3, "TYPE_BODY".equals(normalizeObjectSourceType(objectType)) ? "TYPE BODY" : "TYPE");
                }
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String line = coalesce(readTextColumn(rs, 1));
                        source.append(line);
                        if (!line.endsWith("\n")) {
                            source.append("\n");
                        }
                    }
                }
            }
            return notBlank(source.toString())
                && routineSourceMatchesRequestedType(
                    schema,
                    name,
                    normalizeObjectSourceType(objectType),
                    "PROC",
                    source.toString()
                )
                ? catalogRoutineObjectSource(schema, name, objectType, source.toString())
                : null;
        } catch (RuntimeException error) {
            return metadataTierError(error);
        } catch (Exception error) {
            return metadataTierError(new RuntimeException(error));
        }
    }

    /**
     * 元数据降级分层中的单层错误处理：连接类错误继续上抛（会话处理需要真实错误），
     * 元数据不可用/未知错误返回 {@code null} 让调用方尝试下一层。
     */
    private static ObjectSource metadataTierError(RuntimeException error) {
        if (isDamengConnectionError(error)) {
            throw error;
        }
        LOGGER.log(
            Level.FINE,
            "Dameng metadata catalog tier unavailable for source fallback: " + firstLine(error.getMessage()),
            error
        );
        return null;
    }

    /** 所有降级来源都不可用时返回带原因说明的占位源码，避免双击对象查看源码直接报错。 */
    private ObjectSource unavailableObjectSource(
        String schema,
        String name,
        String objectType,
        RuntimeException dbmsError
    ) {
        String reason = dbmsError == null ? "未知" : firstLine(dbmsError.getMessage());
        String source = "-- 无法获取 " + qualifiedName(schema, name) + "（" + objectType + "）的完整定义。\n"
            + "-- 当前连接缺少 DBMS_METADATA 系统包（未安装或无执行权限），系统字典中也没有可用源码。\n"
            + "-- 如需完整 DDL，请由 DBA 执行 SP_CREATE_SYSTEM_PACKAGES(1) 安装系统包后重试。\n"
            + "-- 底层错误：" + reason;
        return new ObjectSource(name, objectType, schema, source, false);
    }

    private static String firstLine(String message) {
        if (message == null || message.isEmpty()) {
            return "未知";
        }
        int newline = message.indexOf('\n');
        return newline < 0 ? message.trim() : message.substring(0, newline).trim();
    }

    private static String normalizeObjectSourceType(String objectType) {
        String value = objectType == null ? "" : objectType.trim().toUpperCase(Locale.ROOT);
        return value.replace(' ', '_');
    }

    static String damengDdlObjectType(String objectType) {
        return switch (objectType.toUpperCase(Locale.ROOT)) {
            case "VIEW" -> "VIEW";
            case "MATERIALIZED_VIEW", "MATERIALIZED VIEW" -> "MATERIALIZED_VIEW";
            case "PROCEDURE" -> "PROCEDURE";
            case "FUNCTION" -> "FUNCTION";
            case "SEQUENCE" -> "SEQUENCE";
            case "PACKAGE" -> "PKG_SPEC";
            case "PACKAGE_BODY", "PACKAGE BODY" -> "PKG_BODY";
            // DM DBMS_METADATA accepts TRIGGER directly and returns executable CREATE OR REPLACE DDL.
            case "TRIGGER" -> "TRIGGER";
            // 用户自定义类型：与 Oracle 兼容的 DBMS_METADATA 对象类型名。
            case "TYPE" -> "TYPE";
            case "TYPE_BODY", "TYPE BODY" -> "TYPE BODY";
            default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
        };
    }

    @Override
    protected boolean includeColumnCommentsInTableDdl() {
        return true;
    }

    @Override
    public String getTableComment(String rawSchema, String table) {
        final String schema = normalizeSchema(rawSchema);
        try {
            String comment = tableComment(schema, table);
            if (comment != null) {
                // The view has a row for every table, also for one without a comment.
                return notBlank(comment) ? comment : null;
            }
        } catch (Exception ignored) {
        }
        return super.getTableComment(schema, table);
    }

    @Override
    public String getTableDdl(String rawSchema, String table) {
        return getTableDdl(rawSchema, table, false);
    }

    @Override
    public String getTableDdl(String rawSchema, String table, boolean exactIdentity) {
        final String schema = normalizeSchema(rawSchema);
        if (legacyJdbcMetadata) {
            if (exactIdentity) throw new UnsupportedOperationException("Legacy DM metadata does not support exact_metadata_identity_v1");
            return super.getTableDdl(schema, table);
        }
        try {
            return unchecked(() -> {
                String sql = "SELECT /*+ PARALLEL(1) */ DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL";
                String ddl = null;
                try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                    stmt.setString(1, "TABLE");
                    stmt.setString(2, table);
                    stmt.setString(3, schema);
                    try (ResultSet rs = stmt.executeQuery()) {
                        if (rs.next()) {
                            ddl = coalesce(readTextColumn(rs, 1));
                        }
                    }
                }
                if (ddl != null) {
                    ddl = appendTableAndColumnComments(ddl, schema, table);
                    return appendIndependentIndexDdl(ddl, schema, table);
                }
                throw new IllegalArgumentException("Table not found: " + schema + "." + table);
            });
        } catch (RuntimeException error) {
            if (exactIdentity) throw error;
            if (!isDamengMetadataUnavailableError(error)) {
                throw error;
            }
            String catalogDdl = catalogTableLikeDdl(schema, table);
            if (catalogDdl != null) {
                return catalogDdl;
            }
            try {
                return super.getTableDdl(schema, table);
            } catch (RuntimeException fallbackError) {
                fallbackError.addSuppressed(error);
                throw fallbackError;
            }
        }
    }

    /**
     * DBMS_METADATA.GET_DDL('TABLE', ...) is also used for views by the generic
     * table-DDL endpoint. DM8 can reject that call with an internal-index error,
     * even though the view definition is available in ALL_VIEWS.
     */
    private String catalogTableLikeDdl(String schema, String table) throws RuntimeException {
        if (schemaMatchesConnectedUser(schema)) {
            try {
                String materializedQuery = readCatalogText(
                    "SELECT QUERY FROM USER_MVIEWS WHERE MVIEW_NAME = ?",
                    table
                );
                if (notBlank(materializedQuery)) {
                    return buildCatalogTableLikeDdl(schema, table, "MATERIALIZED VIEW", materializedQuery);
                }
            } catch (RuntimeException error) {
                if (!isDamengMetadataUnavailableError(error)) {
                    throw error;
                }
            }
        }

        ObjectSource original = originalViewSource(schema, table, "VIEW");
        if (original != null) {
            return original.getSource();
        }
        String viewText = readCatalogText(
            "SELECT TEXT FROM ALL_VIEWS WHERE OWNER = ? AND VIEW_NAME = ?",
            schema,
            table
        );
        if (notBlank(viewText)) {
            return buildCatalogTableLikeDdl(schema, table, "VIEW", viewText);
        }
        return null;
    }

    private String readCatalogText(String sql, String... params) {
        return unchecked(() -> {
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                for (int i = 0; i < params.length; i++) {
                    stmt.setString(i + 1, params[i]);
                }
                try (ResultSet rs = stmt.executeQuery()) {
                    return rs.next() ? coalesce(readTextColumn(rs, 1)) : "";
                }
            }
        });
    }

    private static String buildCatalogTableLikeDdl(String schema, String table, String objectType, String body) {
        String normalizedBody = body.trim();
        String statement = "CREATE " + objectType + " " + qualifiedName(schema, table) + " AS " + normalizedBody;
        return ensureStatementTerminator(statement);
    }

    @Override
    public List<ColumnInfo> getColumns(String rawSchema, String table) {
        final String schema = normalizeSchema(rawSchema);
        if (legacyJdbcMetadata) {
            return StandardJdbcMetadata.INSTANCE.getColumns(
                requireConnected(),
                DM6_METADATA_PROFILE,
                getConfiguredDatabase(),
                schema,
                table
            );
        }
        return unchecked(() -> {
            Set<String> pkColumns = new java.util.HashSet<>();
            String pkSql = """
                SELECT /*+ PARALLEL(1) */ cols.COLUMN_NAME FROM ALL_CONS_COLUMNS cols
                JOIN ALL_CONSTRAINTS cons ON cols.CONSTRAINT_NAME = cons.CONSTRAINT_NAME AND cols.OWNER = cons.OWNER
                WHERE cons.CONSTRAINT_TYPE = 'P' AND cons.OWNER = ? AND cons.TABLE_NAME = ?
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(pkSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        pkColumns.add(rs.getString(1));
                    }
                }
            }
            if (pkColumns.isEmpty()) {
                // ALL_CONS_COLUMNS/ALL_CONSTRAINTS return no rows — rather than an error — for
                // accounts that cannot see the constraint dictionary, which is indistinguishable
                // from a table that genuinely has no primary key. Re-ask through the driver,
                // which reports primary keys to the table owner regardless of dictionary grants.
                pkColumns.addAll(primaryKeyColumnsFromJdbcMetadata(schema, table));
            }

            Set<String> identityColumns = identityColumns(schema, table);
            // Lazily filled in only when a column's declared length is not visible in
            // ALL_TAB_COLUMNS; the dictionary lookup costs an extra round trip.
            Map<String, Integer> declaredColumnLengths = null;
            List<ColumnInfo> result = new ArrayList<>();
            // DATA_DEFAULT is a LONG column — it must be selected first and read first
            // in JDBC, otherwise the data is truncated.
            String colSql = """
                SELECT /*+ PARALLEL(1) */ c.DATA_DEFAULT,
                    c.COLUMN_NAME,
                    c.DATA_TYPE,
                    c.NULLABLE,
                    c.DATA_PRECISION,
                    c.DATA_SCALE,
                    c.DATA_LENGTH,
                    c.CHAR_LENGTH,
                    c.CHAR_USED,
                    cc.COMMENTS
                FROM ALL_TAB_COLUMNS c
                LEFT JOIN ALL_COL_COMMENTS cc
                    ON cc.OWNER = c.OWNER
                    AND cc.TABLE_NAME = c.TABLE_NAME
                    AND cc.COLUMN_NAME = c.COLUMN_NAME
                WHERE c.OWNER = ? AND c.TABLE_NAME = ?
                ORDER BY c.COLUMN_ID
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(colSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        // DATA_DEFAULT is a LONG — must be read first, before all other columns.
                        String dataDefault = readLongColumn(rs, "DATA_DEFAULT");
                        String name = rs.getString("COLUMN_NAME");
                        String baseType = rs.getString("DATA_TYPE");
                        Integer numPrec = intObject(rs, "DATA_PRECISION");
                        Integer numScale = intObject(rs, "DATA_SCALE");
                        Integer dataLen = intObject(rs, "DATA_LENGTH");
                        Integer charLen = intObject(rs, "CHAR_LENGTH");
                        String charUsed = rs.getString("CHAR_USED");
                        Integer declaredCharLen = null;
                        if (needsDeclaredCharacterLength(baseType, numScale, charLen)) {
                            if (declaredColumnLengths == null) {
                                declaredColumnLengths = declaredColumnLengths(schema, table);
                            }
                            declaredCharLen = declaredColumnLengths.get(name);
                        }
                        String dataType =
                            formatDataType(baseType, numPrec, numScale, dataLen, charLen, charUsed, declaredCharLen);

                        result.add(new ColumnInfo(
                            name,
                            dataType,
                            "Y".equals(rs.getString("NULLABLE")),
                            dataDefault,
                            pkColumns.contains(name),
                            identityColumns.contains(name) ? "identity" : null,
                            rs.getString("COMMENTS"),
                            numPrec,
                            numScale,
                            charLen
                        ));
                    }
                }
            } catch (SQLException error) {
                // 部分 DM8 的 ALL_TAB_COLUMNS.DATA_TYPE 依赖无法解析的 SF_GET_TYPE_WITH_LENGTH。
                // JDBC 驱动直接读取系统目录，不再经过同样依赖该函数的 USER/DBA_TAB_COLUMNS。
                if (!isMissingColumnTypeFunction(error)) throw error;
                try {
                    result = columnsFromJdbcMetadata(schema, table, pkColumns, identityColumns);
                } catch (Exception fallbackError) {
                    if (fallbackError != error) fallbackError.addSuppressed(error);
                    throw fallbackError;
                }
                // 不要把不可见或未匹配的表误报成没有列的表。
                if (result.isEmpty()) throw error;
            }
            fillMissingColumnComments(schema, table, result);
            return result;
        });
    }

    private static boolean isMissingColumnTypeFunction(SQLException error) {
        if (isDamengConnectionError(error) || isTimeoutError(error)) return false;
        boolean missing = false;
        for (Throwable cause : error) {
            if (!(cause instanceof SQLException sql)) continue;
            if (isConnectionError(sql)) return false;
            if (sql.getErrorCode() == -2207
                && coalesce(sql.getMessage()).toUpperCase(Locale.ROOT).contains("SF_GET_TYPE_WITH_LENGTH")) {
                missing = true;
            }
        }
        return missing;
    }

    private List<ColumnInfo> columnsFromJdbcMetadata(
        String schema, String table, Set<String> pkColumns, Set<String> identityColumns
    ) throws Exception {
        DatabaseMetaData metadata = requireConnected().getMetaData();
        List<ColumnInfo> result = new ArrayList<>();
        String ownerPattern = escapeJdbcMetadataPattern(metadata, schema);
        String tablePattern = escapeJdbcMetadataPattern(metadata, table);
        try (ResultSet rs = metadata.getColumns(null, ownerPattern, tablePattern, "%")) {
            while (rs.next()) {
                // JDBC 接收的是模式串，不能把相似名称的表或其他模式的列混入结构编辑器。
                if (!schema.equals(rs.getString("TABLE_SCHEM")) || !table.equals(rs.getString("TABLE_NAME"))) continue;
                String name = rs.getString("COLUMN_NAME");
                String base = rs.getString("TYPE_NAME");
                Integer size = intObject(rs, "COLUMN_SIZE");
                Integer scale = intObject(rs, "DECIMAL_DIGITS");
                String type = base.toUpperCase(Locale.ROOT);
                Integer precision = switch (type) {
                    case "NUMBER", "NUMERIC", "DECIMAL" -> size;
                    default -> null;
                };
                Integer charLen = switch (type) {
                    case "VARCHAR", "VARCHAR2", "CHAR", "NVARCHAR2", "NCHAR" -> size;
                    default -> null;
                };
                // 达梦 JDBC 的 DECIMAL_DIGITS 可能包含字符列的原始 SCALE，单位未知时不猜测。
                String charUsed = charLen != null && Integer.valueOf(0).equals(scale) ? "B" : null;
                String dataType = formatDataType(base, precision, scale, size, charLen, charUsed, null);
                String comment = rs.getString("REMARKS");
                String defaultValue = readLongColumn(rs, "COLUMN_DEF");
                boolean nullable = "YES".equalsIgnoreCase(rs.getString("IS_NULLABLE"));
                boolean identity = identityColumns.contains(name) || "YES".equalsIgnoreCase(rs.getString("IS_AUTOINCREMENT"));
                result.add(new ColumnInfo(
                    name, dataType, nullable, defaultValue, pkColumns.contains(name), identity ? "identity" : null,
                    comment, precision, scale, charLen
                ));
            }
        }
        return result;
    }

    private Set<String> identityColumns(String schema, String table) {
        try {
            return identityColumnsFromSystemCatalog(schema, table);
        } catch (Exception systemCatalogError) {
            // SYS.SYSCOLUMNS is not granted to PUBLIC, so ordinary (non-DBA) accounts fail here
            // with a permission error. Reporting that as an empty set is indistinguishable from
            // "this table has no identity column", and the data grid then sends the identity
            // value on INSERT — which the server rejects, while leaving it out trips the NOT NULL
            // check. Fall back to the table DDL, which the table owner can always read.
            //
            // Any failure triggers the fallback, not just a permission error: the server message
            // is localized, so matching on its text would silently stop working on a non-Chinese
            // server, and every other failure mode wants the same fallback anyway.
            return identityColumnsFromTableDdl(schema, table);
        }
    }

    private Set<String> identityColumnsFromSystemCatalog(String schema, String table) throws Exception {
        Set<String> result = new java.util.HashSet<>();
        String sql = """
            SELECT /*+ PARALLEL(1) */ c.NAME
            FROM SYS.SYSCOLUMNS c
            JOIN SYS.SYSOBJECTS t ON c.ID = t.ID
            JOIN SYS.SYSOBJECTS s ON t.SCHID = s.ID
            WHERE s.NAME = ? AND t.NAME = ? AND (c.INFO2 & 0x01) = 0x01
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String column = rs.getString(1);
                    if (notBlank(column)) {
                        result.add(column);
                    }
                }
            }
        }
        return result;
    }

    private Set<String> identityColumnsFromTableDdl(String schema, String table) {
        String ddl = null;
        String sql = "SELECT /*+ PARALLEL(1) */ DBMS_METADATA.GET_DDL(?, ?, ?) FROM DUAL";
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, "TABLE");
            stmt.setString(2, table);
            stmt.setString(3, schema);
            try (ResultSet rs = stmt.executeQuery()) {
                if (rs.next()) {
                    ddl = readTextColumn(rs, 1);
                }
            }
        } catch (Exception ignored) {
            // DBMS_METADATA is unavailable on some deployments (and on views); identity
            // information stays unknown, which is the best this path can do.
        }
        return identityColumnsFromDdlText(ddl);
    }

    /**
     * Reads the identity columns out of a {@code CREATE TABLE} statement, e.g.
     * {@code "ID" INT IDENTITY(1, 1) NOT NULL}. Quoted names and string defaults are skipped so a
     * column called {@code "IDENTITY"} or a default of {@code 'IDENTITY(1,1)'} is not misread.
     */
    static Set<String> identityColumnsFromDdlText(String ddl) {
        Set<String> result = new java.util.HashSet<>();
        for (String definition : splitTableDdlDefinitions(ddl)) {
            String trimmed = definition.trim();
            if (trimmed.isEmpty() || trimmed.charAt(0) != '"') {
                // Table-level constraint (PRIMARY KEY(...), CHECK(...)), not a column definition.
                continue;
            }
            StringBuilder name = new StringBuilder();
            int index = 1;
            while (index < trimmed.length()) {
                char ch = trimmed.charAt(index);
                if (ch == '"') {
                    if (index + 1 < trimmed.length() && trimmed.charAt(index + 1) == '"') {
                        name.append('"');
                        index += 2;
                        continue;
                    }
                    break;
                }
                name.append(ch);
                index++;
            }
            if (index >= trimmed.length() || name.length() == 0) {
                continue;
            }
            String rest = stripSingleQuotedLiterals(trimmed.substring(index + 1));
            if (DDL_IDENTITY_KEYWORD_PATTERN.matcher(rest).find()) {
                result.add(name.toString());
            }
        }
        return result;
    }

    /**
     * Splits the column list of a {@code CREATE TABLE} statement on its top-level commas, so that
     * {@code IDENTITY(1, 1)} and {@code VARCHAR(64)} stay attached to their column.
     */
    private static List<String> splitTableDdlDefinitions(String ddl) {
        List<String> definitions = new ArrayList<>();
        if (ddl == null) {
            return definitions;
        }
        StringBuilder current = new StringBuilder();
        int depth = 0;
        boolean inLiteral = false;
        boolean inQuotedName = false;
        for (int i = 0; i < ddl.length(); i++) {
            char ch = ddl.charAt(i);
            if (inLiteral) {
                current.append(ch);
                if (ch == '\'') {
                    inLiteral = false;
                }
                continue;
            }
            if (inQuotedName) {
                current.append(ch);
                if (ch == '"') {
                    inQuotedName = false;
                }
                continue;
            }
            if (ch == '\'') {
                inLiteral = true;
                current.append(ch);
                continue;
            }
            if (ch == '"') {
                inQuotedName = true;
                current.append(ch);
                continue;
            }
            if (ch == '(') {
                depth++;
                if (depth == 1) {
                    // Opening paren of the column list; drop the CREATE TABLE prefix before it.
                    current.setLength(0);
                } else {
                    current.append(ch);
                }
                continue;
            }
            if (ch == ')') {
                depth--;
                if (depth == 0) {
                    addTableDdlDefinition(definitions, current);
                    break;
                }
                current.append(ch);
                continue;
            }
            if (ch == ',' && depth == 1) {
                addTableDdlDefinition(definitions, current);
                continue;
            }
            if (depth > 0) {
                current.append(ch);
            }
        }
        return definitions;
    }

    private static void addTableDdlDefinition(List<String> definitions, StringBuilder current) {
        String definition = current.toString().trim();
        current.setLength(0);
        if (!definition.isEmpty()) {
            definitions.add(definition);
        }
    }

    private static String stripSingleQuotedLiterals(String text) {
        StringBuilder out = new StringBuilder(text.length());
        boolean inLiteral = false;
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (inLiteral) {
                if (ch == '\'') {
                    inLiteral = false;
                }
                continue;
            }
            if (ch == '\'') {
                inLiteral = true;
                out.append(' ');
                continue;
            }
            out.append(ch);
        }
        return out.toString();
    }

    private Set<String> primaryKeyColumnsFromJdbcMetadata(String schema, String table) {
        Set<String> result = new java.util.HashSet<>();
        try (ResultSet rs = requireConnected().getMetaData().getPrimaryKeys(null, schema, table)) {
            while (rs.next()) {
                String column = rs.getString("COLUMN_NAME");
                if (notBlank(column)) {
                    result.add(column);
                }
            }
        } catch (Exception ignored) {
            // The table is then reported without a primary key, as before this fallback existed.
        }
        return result;
    }

    @Override
    public List<IndexInfo> listIndexes(String rawSchema, String table) {
        final String schema = normalizeSchema(rawSchema);
        if (legacyJdbcMetadata) {
            List<IndexInfo> indexes = StandardJdbcMetadata.INSTANCE.listIndexes(
                requireConnected(),
                DM6_METADATA_PROFILE,
                getConfiguredDatabase(),
                schema,
                table
            );
            return unchecked(() -> withPrimaryKeyFromJdbcMetadata(indexes, schema, table));
        }
        return unchecked(() -> tableIndexes(schema, table));
    }

    /**
     * JDBC lists the index behind a primary key like any other unique index. Dropping the key
     * takes the name of its constraint, which only getPrimaryKeys tells.
     */
    private List<IndexInfo> withPrimaryKeyFromJdbcMetadata(List<IndexInfo> indexes, String schema, String table) throws SQLException {
        IndexInfo key = readNamedPrimaryKeyFromJdbcMetadata(null, schema, table);
        String configuredDatabase = getConfiguredDatabase();
        if (key == null && DM6_METADATA_PROFILE.getCatalogFallbackEnabled() && notBlank(configuredDatabase)) {
            key = readNamedPrimaryKeyFromJdbcMetadata(configuredDatabase, schema, table);
        }
        if (key == null) {
            return indexes;
        }

        String name = key.getName();
        List<IndexInfo> result = new ArrayList<>(indexes);
        IndexInfo primary = null;
        for (IndexInfo index : result) {
            boolean named = name.equals(index.getName());
            if (named || (primary == null && index.getIs_unique() && key.getColumns().equals(index.getColumns()))) {
                primary = index;
            }
        }
        if (primary == null) {
            primary = key;
            result.add(primary);
        }
        primary.setIs_primary(true);
        primary.setPrimary_key_constraint_name(name);
        return result;
    }

    private IndexInfo readNamedPrimaryKeyFromJdbcMetadata(String catalog, String schema, String table) throws SQLException {
        String name = null;
        java.util.TreeMap<Short, String> columns = new java.util.TreeMap<>();
        try (ResultSet rs = requireConnected().getMetaData().getPrimaryKeys(catalog, notBlank(schema) ? schema : null, table)) {
            while (rs.next()) {
                columns.put(rs.getShort("KEY_SEQ"), rs.getString("COLUMN_NAME"));
                name = rs.getString("PK_NAME");
            }
        } catch (SQLException error) {
            if (isDamengConnectionError(error) || isTimeoutError(error)) {
                throw error;
            }
            // The legacy driver can still supply index metadata when a PK lookup is unavailable.
            return null;
        }
        return columns.isEmpty() || !notBlank(name) ? null : new IndexInfo(name, new ArrayList<>(columns.values()), true, true);
    }

    private List<IndexInfo> tableIndexes(String schema, String table) throws Exception {
        try {
            return indexesFromSystemCatalog(schema, table);
        } catch (Exception systemCatalogError) {
            if (isDamengConnectionError(systemCatalogError)) {
                throw systemCatalogError;
            }
            try {
                return indexesFromDictionaryViews(schema, table);
            } catch (Exception dictionaryViewError) {
                dictionaryViewError.addSuppressed(systemCatalogError);
                throw dictionaryViewError;
            }
        }
    }

    private List<IndexInfo> indexesFromSystemCatalog(String schema, String table) throws Exception {
        List<IndexInfo> result = new ArrayList<>();
        // ALL_INDEXES applies visibility checks across the complete catalog. Resolve the one table
        // first, then inspect only its index children; the official catalog exposes key order via
        // SF_GET_INDEX_KEY_SEQ and constraint ownership through SYSCONS.
        String sql = """
            SELECT /*+ PARALLEL(1) */ index_object.NAME,
                LISTAGG(column_object.NAME, ',') WITHIN GROUP (
                    ORDER BY SF_GET_INDEX_KEY_SEQ(index_metadata.KEYNUM, index_metadata.KEYINFO, column_object.COLID)
                ) AS COLUMNS,
                index_metadata.ISUNIQUE,
                MAX(CASE WHEN constraint_metadata.TYPE$ = 'P' THEN 1 ELSE 0 END) AS IS_PK,
                index_metadata.TYPE$,
                MAX(CASE WHEN constraint_metadata.TYPE$ IN ('P', 'U') THEN 1 ELSE 0 END) AS CONSTRAINT_BACKED,
                index_metadata.FLAG, index_schema_object.NAME AS INDEX_OWNER,
                MAX(CASE WHEN constraint_metadata.TYPE$ = 'P' THEN constraint_object.NAME END) AS PK_NAME
            FROM SYS.SYSOBJECTS schema_object
            JOIN SYS.SYSOBJECTS table_object ON table_object.SCHID = schema_object.ID
                AND table_object.TYPE$ = 'SCHOBJ' AND table_object.SUBTYPE$ = 'UTAB'
            JOIN SYS.SYSOBJECTS index_object ON index_object.PID = table_object.ID
                AND index_object.SUBTYPE$ = 'INDEX'
            JOIN SYS.SYSOBJECTS index_schema_object ON index_schema_object.ID = index_object.SCHID
                AND index_schema_object.TYPE$ = 'SCH'
            JOIN SYS.SYSINDEXES index_metadata ON index_metadata.ID = index_object.ID
            JOIN SYS.SYSCOLUMNS column_object ON column_object.ID = table_object.ID
                AND SF_COL_IS_IDX_KEY(
                    index_metadata.KEYNUM,
                    index_metadata.KEYINFO,
                    column_object.COLID
                ) = 1
            LEFT JOIN SYS.SYSCONS constraint_metadata ON constraint_metadata.TABLEID = table_object.ID
                AND constraint_metadata.INDEXID = index_metadata.ID
                AND constraint_metadata.TYPE$ IN ('P', 'U')
            LEFT JOIN SYS.SYSOBJECTS constraint_object ON constraint_object.ID = constraint_metadata.ID
                AND constraint_object.SUBTYPE$ = 'CONS'
            WHERE schema_object.TYPE$ = 'SCH' AND schema_object.NAME = ? AND table_object.NAME = ?
            GROUP BY index_schema_object.NAME, index_object.NAME, index_metadata.ISUNIQUE, index_metadata.TYPE$, index_metadata.FLAG
            ORDER BY index_schema_object.NAME, index_object.NAME
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    boolean isPrimary = "1".equals(rs.getString(4));
                    boolean constraintBacked = "1".equals(rs.getString(6));
                    IndexInfo index = new IndexInfo(
                        rs.getString(1),
                        splitNonEmpty(coalesce(rs.getString(2)), ","),
                        "Y".equalsIgnoreCase(rs.getString(3)),
                        isPrimary,
                        null,
                        damengSystemIndexType(rs.getString(5), rs.getInt(7), constraintBacked),
                        null,
                        null
                    );
                    index.setConstraint_backed(constraintBacked);
                    index.setOwner(rs.getString(8));
                    index.setPrimary_key_constraint_name(rs.getString(9));
                    result.add(index);
                }
            }
        }
        return result;
    }

    private List<IndexInfo> indexesFromDictionaryViews(String schema, String table) throws Exception {
        List<IndexInfo> result = new ArrayList<>();
        // The LEFT JOIN also matches 'U': a UNIQUE constraint owns its backing index the same
        // way a primary key does, and neither can be altered with index-level DDL (#7959).
        String sql = """
            SELECT /*+ PARALLEL(1) */ i.INDEX_NAME,
                LISTAGG(ic.COLUMN_NAME, ',') WITHIN GROUP (ORDER BY ic.COLUMN_POSITION) AS COLUMNS,
                i.UNIQUENESS,
                CASE WHEN c.CONSTRAINT_TYPE = 'P' THEN 1 ELSE 0 END AS IS_PK,
                i.INDEX_TYPE,
                CASE WHEN c.CONSTRAINT_TYPE IN ('P', 'U') THEN 1 ELSE 0 END AS CONSTRAINT_BACKED, i.OWNER AS INDEX_OWNER,
                MAX(CASE WHEN c.CONSTRAINT_TYPE = 'P' THEN c.CONSTRAINT_NAME END) AS PK_NAME
            FROM ALL_INDEXES i
            JOIN ALL_IND_COLUMNS ic ON i.INDEX_NAME = ic.INDEX_NAME AND i.OWNER = ic.INDEX_OWNER AND i.TABLE_OWNER = ic.TABLE_OWNER
            LEFT JOIN ALL_CONSTRAINTS c ON i.INDEX_NAME = c.INDEX_NAME AND i.TABLE_OWNER = c.OWNER
                AND i.TABLE_NAME = c.TABLE_NAME AND c.CONSTRAINT_TYPE IN ('P', 'U')
            WHERE i.TABLE_OWNER = ? AND i.TABLE_NAME = ?
            GROUP BY i.OWNER, i.INDEX_NAME, i.UNIQUENESS, c.CONSTRAINT_TYPE, i.INDEX_TYPE
            ORDER BY i.OWNER, i.INDEX_NAME
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    IndexInfo index = new IndexInfo(
                        rs.getString(1),
                        splitNonEmpty(coalesce(rs.getString(2)), ","),
                        "UNIQUE".equals(rs.getString(3)),
                        "1".equals(rs.getString(4)),
                        null,
                        rs.getString(5),
                        null,
                        null
                    );
                    index.setConstraint_backed("1".equals(rs.getString(6)));
                    index.setOwner(rs.getString(7));
                    index.setPrimary_key_constraint_name(rs.getString(8));
                    result.add(index);
                }
            }
        }
        return result;
    }

    @Override
    public List<ForeignKeyInfo> listForeignKeys(String rawSchema, String table) {
        final String schema = normalizeSchema(rawSchema);
        if (legacyJdbcMetadata) {
            return StandardJdbcMetadata.INSTANCE.listForeignKeys(requireConnected(), schema, table);
        }
        return unchecked(() -> foreignKeys(schema, table));
    }

    private List<ForeignKeyInfo> foreignKeys(String schema, String table) throws Exception {
        try {
            return foreignKeysFromSystemCatalog(schema, table);
        } catch (Exception systemCatalogError) {
            if (isDamengConnectionError(systemCatalogError)) {
                throw systemCatalogError;
            }
            try {
                return foreignKeysFromDictionaryViews(schema, table);
            } catch (Exception dictionaryViewError) {
                dictionaryViewError.addSuppressed(systemCatalogError);
                throw dictionaryViewError;
            }
        }
    }

    private List<ForeignKeyInfo> foreignKeysFromSystemCatalog(String schema, String table) throws Exception {
        List<ForeignKeyInfo> result = new ArrayList<>();
        String sql = """
            SELECT /*+ MAX_OPT_N_TABLES(5) PARALLEL(1) */ constraint_object.NAME,
                local_column.NAME,
                referenced_table.NAME,
                referenced_column.NAME
            FROM SYS.SYSOBJECTS schema_object
            JOIN SYS.SYSOBJECTS table_object ON table_object.SCHID = schema_object.ID
                AND table_object.TYPE$ = 'SCHOBJ' AND table_object.SUBTYPE$ = 'UTAB'
            JOIN SYS.SYSCONS foreign_key ON foreign_key.TABLEID = table_object.ID
                AND foreign_key.TYPE$ = 'F'
            JOIN SYS.SYSOBJECTS constraint_object ON constraint_object.ID = foreign_key.ID
                AND constraint_object.PID = table_object.ID
                AND constraint_object.SUBTYPE$ = 'CONS'
            JOIN SYS.SYSINDEXES local_index ON local_index.ID = foreign_key.INDEXID
            JOIN SYS.SYSCOLUMNS local_column ON local_column.ID = table_object.ID
                AND SF_COL_IS_IDX_KEY(local_index.KEYNUM, local_index.KEYINFO, local_column.COLID) = 1
            JOIN SYS.SYSOBJECTS referenced_index_object ON referenced_index_object.ID = foreign_key.FINDEXID
                AND referenced_index_object.SUBTYPE$ = 'INDEX'
            JOIN SYS.SYSINDEXES referenced_index ON referenced_index.ID = referenced_index_object.ID
            JOIN SYS.SYSOBJECTS referenced_table ON referenced_table.ID = referenced_index_object.PID
                AND referenced_table.TYPE$ = 'SCHOBJ' AND referenced_table.SUBTYPE$ = 'UTAB'
            JOIN SYS.SYSCOLUMNS referenced_column ON referenced_column.ID = referenced_table.ID
                AND SF_COL_IS_IDX_KEY(
                    referenced_index.KEYNUM,
                    referenced_index.KEYINFO,
                    referenced_column.COLID
                ) = 1
                AND SF_GET_INDEX_KEY_SEQ(local_index.KEYNUM, local_index.KEYINFO, local_column.COLID)
                    = SF_GET_INDEX_KEY_SEQ(
                        referenced_index.KEYNUM,
                        referenced_index.KEYINFO,
                        referenced_column.COLID
                    )
            WHERE schema_object.TYPE$ = 'SCH' AND schema_object.NAME = ? AND table_object.NAME = ?
            ORDER BY constraint_object.NAME,
                SF_GET_INDEX_KEY_SEQ(local_index.KEYNUM, local_index.KEYINFO, local_column.COLID)
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(new ForeignKeyInfo(
                        rs.getString(1),
                        rs.getString(2),
                        rs.getString(3),
                        rs.getString(4)
                    ));
                }
            }
        }
        return result;
    }

    private List<ForeignKeyInfo> foreignKeysFromDictionaryViews(String schema, String table) throws Exception {
        List<ForeignKeyInfo> result = new ArrayList<>();
        String sql = """
            SELECT /*+ PARALLEL(1) */ c.CONSTRAINT_NAME, cc.COLUMN_NAME, rc.TABLE_NAME, rcc.COLUMN_NAME
            FROM ALL_CONSTRAINTS c
            JOIN ALL_CONS_COLUMNS cc ON c.CONSTRAINT_NAME = cc.CONSTRAINT_NAME AND c.OWNER = cc.OWNER
            JOIN ALL_CONSTRAINTS rc ON c.R_CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND c.R_OWNER = rc.OWNER
            JOIN ALL_CONS_COLUMNS rcc ON rc.CONSTRAINT_NAME = rcc.CONSTRAINT_NAME AND rc.OWNER = rcc.OWNER
                AND cc.POSITION = rcc.POSITION
            WHERE c.CONSTRAINT_TYPE = 'R' AND c.OWNER = ? AND c.TABLE_NAME = ?
            ORDER BY c.CONSTRAINT_NAME, cc.POSITION
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(new ForeignKeyInfo(
                        rs.getString(1),
                        rs.getString(2),
                        rs.getString(3),
                        rs.getString(4)
                    ));
                }
            }
        }
        return result;
    }

    @Override
    public List<TriggerInfo> listTriggers(String rawSchema, String table) {
        final String schema = normalizeSchema(rawSchema);
        if (legacyJdbcMetadata) {
            return StandardJdbcMetadata.INSTANCE.listTriggers(schema, table);
        }
        return unchecked(() -> {
            try {
                return readTriggerDetails(schema, table);
            } catch (Exception error) {
                // 字典视图不可读（权限/旧版本视图缺失）时退回只取名字与事件的实现，
                // 保证表结构编辑器的触发器列表不会因为新增列整体失败。
                if (isDamengConnectionError(error)) {
                    throw error;
                }
                return readTriggerNames(schema, table);
            }
        });
    }

    @Override
    public List<TriggerInfo> listTriggers(String schema, String table, MetadataReadOptions options) {
        if (options == null || !options.exact() || legacyJdbcMetadata) return listTriggers(schema, table);
        return unchecked(() -> new OracleTriggerReader(requireConnected(), "dm").listTriggers(schema, table));
    }

    @Override
    public List<PartitionInfo> listPartitions(String rawSchema, String table) {
        return queryPartitions(rawSchema, table, false);
    }

    @Override
    public List<PartitionInfo> listSubpartitions(String rawSchema, String table) {
        return queryPartitions(rawSchema, table, true);
    }

    private List<PartitionInfo> queryPartitions(String rawSchema, String table, boolean subpartition) {
        if (legacyJdbcMetadata || !notBlank(table)) {
            return List.of();
        }
        final String owner = normalizeSchema(rawSchema);
        return unchecked(() -> {
            try {
                return readPartitionRows(owner, table, subpartition, false);
            } catch (Exception allViewsError) {
                if (isDamengConnectionError(allViewsError) || !isDamengPartitionMetadataUnavailableError(allViewsError)) {
                    throw allViewsError;
                }
                if (!schemaMatchesConnectedUserOrCurrent(owner)) {
                    LOGGER.log(Level.FINE, "Dameng partition dictionary unavailable for schema " + owner, allViewsError);
                    return List.of();
                }
                try {
                    return readPartitionRows(owner, table, subpartition, true);
                } catch (Exception userViewsError) {
                    if (isDamengConnectionError(userViewsError) || !isDamengPartitionMetadataUnavailableError(userViewsError)) {
                        userViewsError.addSuppressed(allViewsError);
                        throw userViewsError;
                    }
                    LOGGER.log(Level.FINE, "Dameng USER partition dictionary unavailable for table " + table, userViewsError);
                    return List.of();
                }
            }
        });
    }

    private List<PartitionInfo> readPartitionRows(
        String owner,
        String table,
        boolean subpartition,
        boolean useUserViews
    ) throws Exception {
        String partitionKey = readPartitionKeyColumns(owner, table, subpartition, useUserViews);
        String prefix = subpartition ? "SUBPARTITION" : "PARTITION";
        String scope = useUserViews ? "USER" : "ALL";
        String partView = scope + (subpartition ? "_TAB_SUBPARTITIONS" : "_TAB_PARTITIONS");
        String tableView = scope + "_PART_TABLES";
        // HIGH_VALUE is a LONG column in DM8/Oracle; select and read it first to avoid JDBC truncation.
        String sql = useUserViews
            ? "SELECT /*+ PARALLEL(1) */ p.HIGH_VALUE, p." + prefix + "_NAME AS NAME, p."
                + prefix + "_POSITION AS POSITION, t." + prefix + "ING_TYPE AS PARTITION_TYPE"
                + " FROM " + partView + " p LEFT JOIN " + tableView + " t ON t.TABLE_NAME = p.TABLE_NAME"
                + " WHERE p.TABLE_NAME = ? ORDER BY "
                + (subpartition ? "p.PARTITION_NAME, " : "") + "p." + prefix + "_POSITION, p." + prefix + "_NAME"
            : "SELECT /*+ PARALLEL(1) */ p.HIGH_VALUE, p." + prefix + "_NAME AS NAME, p."
                + prefix + "_POSITION AS POSITION, t." + prefix + "ING_TYPE AS PARTITION_TYPE"
                + " FROM " + partView + " p LEFT JOIN " + tableView + " t"
                + " ON t.OWNER = p.TABLE_OWNER AND t.TABLE_NAME = p.TABLE_NAME"
                + " WHERE p.TABLE_OWNER = ? AND p.TABLE_NAME = ? ORDER BY "
                + (subpartition ? "p.PARTITION_NAME, " : "") + "p." + prefix + "_POSITION, p." + prefix + "_NAME";
        List<PartitionInfo> result = new ArrayList<>();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            if (useUserViews) {
                stmt.setString(1, table);
            } else {
                stmt.setString(1, owner);
                stmt.setString(2, table);
            }
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String highValue = readLongColumn(rs, "HIGH_VALUE");
                    String name = rs.getString("NAME");
                    if (!notBlank(name)) {
                        continue;
                    }
                    int position = rs.getInt("POSITION");
                    String partitionType = coalesce(rs.getString("PARTITION_TYPE")).trim();
                    result.add(new PartitionInfo(
                        name,
                        position,
                        highValue == null ? "" : highValue.trim(),
                        partitionType,
                        partitionKey
                    ));
                }
            }
        }
        return result;
    }

    private String readPartitionKeyColumns(
        String owner,
        String table,
        boolean subpartition,
        boolean useUserViews
    ) throws Exception {
        String keyView = (useUserViews ? "USER" : "ALL") + (subpartition ? "_SUBPART_KEY_COLUMNS" : "_PART_KEY_COLUMNS");
        String sql = useUserViews
            ? "SELECT /*+ PARALLEL(1) */ COLUMN_NAME FROM " + keyView
                + " WHERE NAME = ? AND OBJECT_TYPE = 'TABLE' ORDER BY COLUMN_POSITION"
            : "SELECT /*+ PARALLEL(1) */ COLUMN_NAME FROM " + keyView
                + " WHERE OWNER = ? AND NAME = ? AND OBJECT_TYPE = 'TABLE' ORDER BY COLUMN_POSITION";
        try {
            return queryPartitionKeyColumnList(sql, owner, table, useUserViews);
        } catch (Exception error) {
            if (isDamengConnectionError(error)) {
                throw error;
            }
            if (!useUserViews && isDamengPartitionMetadataUnavailableError(error) && schemaMatchesConnectedUserOrCurrent(owner)) {
                String userKeyView = "USER" + (subpartition ? "_SUBPART_KEY_COLUMNS" : "_PART_KEY_COLUMNS");
                String userSql = "SELECT /*+ PARALLEL(1) */ COLUMN_NAME FROM " + userKeyView
                    + " WHERE NAME = ? AND OBJECT_TYPE = 'TABLE' ORDER BY COLUMN_POSITION";
                try {
                    return queryPartitionKeyColumnList(userSql, owner, table, true);
                } catch (Exception fallbackError) {
                    if (isDamengConnectionError(fallbackError)) {
                        throw fallbackError;
                    }
                    return "";
                }
            }
            if (isDamengPartitionMetadataUnavailableError(error)) {
                return "";
            }
            throw error;
        }
    }

    private String queryPartitionKeyColumnList(
        String sql,
        String owner,
        String table,
        boolean useUserViews
    ) throws Exception {
        List<String> keys = new ArrayList<>();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            if (useUserViews) {
                stmt.setString(1, table);
            } else {
                stmt.setString(1, owner);
                stmt.setString(2, table);
            }
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String columnName = rs.getString(1);
                    if (notBlank(columnName)) {
                        keys.add(JdbcIdentifiers.INSTANCE.doubleQuote(columnName));
                    }
                }
            }
        }
        return String.join(", ", keys);
    }

    private static boolean isDamengPartitionMetadataUnavailableError(Throwable error) {
        if (isDamengConnectionError(error)) {
            return false;
        }
        for (Throwable current = error; current != null; current = current.getCause()) {
            if (!(current instanceof SQLException sqlError)) {
                continue;
            }
            for (SQLException candidate = sqlError; candidate != null; candidate = candidate.getNextException()) {
                if (isDamengPermissionError(candidate)) {
                    return true;
                }
                String message = candidate.getMessage();
                if (message == null) {
                    continue;
                }
                String normalized = message.toLowerCase(Locale.ROOT);
                boolean partitionObject = normalized.contains("all_tab_partitions")
                    || normalized.contains("all_tab_subpartitions")
                    || normalized.contains("all_part_tables")
                    || normalized.contains("all_part_key_columns")
                    || normalized.contains("all_subpart_key_columns")
                    || normalized.contains("user_tab_partitions")
                    || normalized.contains("user_tab_subpartitions")
                    || normalized.contains("user_part_tables")
                    || normalized.contains("user_part_key_columns")
                    || normalized.contains("user_subpart_key_columns");
                boolean missingView = candidate.getErrorCode() == -2106
                    || normalized.contains("无效的表或视图名")
                    || normalized.contains("invalid table or view")
                    || normalized.contains("does not exist")
                    || normalized.contains("not exist")
                    || normalized.contains("not found");
                if (partitionObject && missingView) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * 读取表上触发器的完整字典信息，供表结构编辑器的触发器页签展示与编辑。
     *
     * <p>达梦不同版本的 ALL_TRIGGERS 列并不完全一致（部分版本没有 Oracle 的 TRIGGER_TYPE、
     * WHEN_CLAUSE、TRIGGER_BODY 等列），所以这里用 SELECT * 后再按列名容错读取：
     * 有列就带回正文/类型/状态，缺列只影响对应字段，不会让整个触发器列表失败。</p>
     */
    private List<TriggerInfo> readTriggerDetails(String schema, String table) throws Exception {
        List<TriggerInfo> result = new ArrayList<>();
        String sql = """
            SELECT * FROM ALL_TRIGGERS
            WHERE OWNER = ? AND TABLE_NAME = ?
            ORDER BY TRIGGER_NAME
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = triggerColumnText(rs, "TRIGGER_NAME").trim();
                    if (name.isEmpty()) {
                        continue;
                    }
                    TriggerInfo trigger = new TriggerInfo(name, triggerColumnText(rs, "TRIGGERING_EVENT"), "");
                    trigger.setTiming(normalizeTriggerTiming(triggerColumnText(rs, "TRIGGER_TYPE")));
                    trigger.setStatement(triggerColumnText(rs, "TRIGGER_BODY"));
                    trigger.setCondition(triggerColumnText(rs, "WHEN_CLAUSE"));
                    trigger.setEnabled(triggerEnabledState(triggerColumnText(rs, "STATUS")));
                    result.add(trigger);
                }
            }
        }
        return result;
    }

    /** 修复前的降级实现：字典视图缺列时只返回触发器名字与事件。 */
    private List<TriggerInfo> readTriggerNames(String schema, String table) throws Exception {
        List<TriggerInfo> result = new ArrayList<>();
        String sql = """
            SELECT TRIGGER_NAME, TRIGGERING_EVENT, '' AS TRIGGER_TYPE
            FROM ALL_TRIGGERS
            WHERE OWNER = ? AND TABLE_NAME = ?
            ORDER BY TRIGGER_NAME
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(new TriggerInfo(rs.getString(1), rs.getString(2), rs.getString(3)));
                }
            }
        }
        return result;
    }

    /** 按列名读取字典文本；当前达梦版本的视图没有该列时返回空串而不是抛错。 */
    private static String triggerColumnText(ResultSet rs, String column) {
        try {
            return coalesce(readTextColumn(rs, rs.findColumn(column)));
        } catch (Exception ignored) {
            return "";
        }
    }

    /** TRIGGER_TYPE 与 Oracle 一致（BEFORE/AFTER + STATEMENT/EACH ROW），只做空白与大小写归一化。 */
    private static String normalizeTriggerTiming(String value) {
        return coalesce(value).trim().replaceAll("\\s+", " ").toUpperCase(Locale.ROOT);
    }

    private static Boolean triggerEnabledState(String status) {
        String normalized = coalesce(status).trim().toUpperCase(Locale.ROOT);
        if ("ENABLED".equals(normalized) || "ENABLE".equals(normalized) || "Y".equals(normalized)) {
            return Boolean.TRUE;
        }
        if ("DISABLED".equals(normalized) || "DISABLE".equals(normalized) || "N".equals(normalized)) {
            return Boolean.FALSE;
        }
        return null;
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        String explainSql = explainTargetSql(sql);
        if (explainSql != null) {
            // DM JDBC reports raw EXPLAIN as an update count; its driver API is the only source of plan rows.
            return executeExplainQuery(explainSql, schema, options);
        }
        uncheckedVoid(() -> initializeDbmsOutputIfNeeded(sql));
        return JdbcExecutor.current().execute(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            () -> "",
            options.getMaxRows(),
            options.getFetchSize(),
            options.getTimeoutSecs(),
            resultValueReader(),
            DamengAgent::statementPrintMessages
        );
    }

    @Override
    public List<QueryResult> executeQueryResults(String sql, String schema, ExecuteQueryOptions options) {
        if (!isDbmsOutputStatement(sql)) {
            return List.of(executeQuery(sql, schema, options));
        }
        uncheckedVoid(() -> initializeDbmsOutputIfNeeded(sql));
        return JdbcExecutor.current().executeAll(
            requireConnected(), sql, options.getMaxRows(), options.getFetchSize(), options.getTimeoutSecs(),
            resultValueReader(), schema, this::setSchemaSQL, DamengAgent::statementPrintMessages
        );
    }

    static List<String> statementPrintMessages(Statement statement) {
        try {
            Object target = statement;
            Method method;
            try {
                method = statement.getClass().getMethod("getPrintMsg");
            } catch (NoSuchMethodException ignored) {
                // Pooled connections expose a Hikari proxy rather than DmdbStatement directly.
                Class<?> damengStatementClass = Class.forName("dm.jdbc.driver.DmdbStatement");
                target = statement.unwrap(damengStatementClass);
                method = damengStatementClass.getMethod("getPrintMsg");
            }
            Object value = method.invoke(target);
            if (!(value instanceof String)) {
                return List.of();
            }
            String message = (String) value;
            return message.isEmpty() ? List.of() : message.lines().toList();
        } catch (Exception | AbstractMethodError ignored) {
            return List.of();
        }
    }

    private QueryResult executeExplainQuery(String sql, String schema, ExecuteQueryOptions options) {
        return explainQueryResult(sql, schema, options.getTimeoutSecs(), options.getMaxRows());
    }

    private QueryResult explainQueryResult(String sql, String schema, int timeoutSecs, int maxRows) {
        long start = System.currentTimeMillis();
        String planText = getExplainInfo(sql, null, schema, timeoutSecs, "explain");
        int effectiveMaxRows = Math.max(maxRows, 1);
        List<List<Object>> rows = new ArrayList<>();
        boolean truncated = false;
        for (String line : planText.split("\\R")) {
            if (line.trim().isEmpty()) {
                continue;
            }
            if (rows.size() >= effectiveMaxRows) {
                truncated = true;
                break;
            }
            rows.add(List.of(line));
        }
        return new QueryResult(
            List.of("PLAN"),
            List.of("VARCHAR"),
            rows,
            0,
            System.currentTimeMillis() - start,
            truncated
        );
    }

    static String explainTargetSql(String sql) {
        if (sql == null) {
            return null;
        }
        int index = skipSqlTrivia(sql, 0);
        int keywordEnd = index + "EXPLAIN".length();
        if (keywordEnd > sql.length()
            || !sql.regionMatches(true, index, "EXPLAIN", 0, "EXPLAIN".length())
            || (keywordEnd < sql.length() && isIdentifierPart(sql.charAt(keywordEnd)))) {
            return null;
        }
        String targetSql = sql.substring(keywordEnd).trim();
        while (targetSql.endsWith(";")) {
            targetSql = targetSql.substring(0, targetSql.length() - 1).trim();
        }
        return targetSql.isEmpty() ? null : targetSql;
    }

    private static int skipSqlTrivia(String sql, int start) {
        int index = start;
        while (index < sql.length()) {
            if (Character.isWhitespace(sql.charAt(index))) {
                index++;
            } else if (sql.startsWith("--", index)) {
                int lineEnd = sql.indexOf('\n', index + 2);
                index = lineEnd < 0 ? sql.length() : lineEnd + 1;
            } else if (sql.startsWith("/*", index)) {
                int commentEnd = sql.indexOf("*/", index + 2);
                index = commentEnd < 0 ? sql.length() : commentEnd + 2;
            } else {
                break;
            }
        }
        return index;
    }

    private static boolean isIdentifierPart(char value) {
        return Character.isLetterOrDigit(value) || value == '_' || value == '$';
    }

    @Override
    public QueryPageResult executeQueryPage(String sql, String schema, QueryPageOptions options) {
        String explainSql = explainTargetSql(sql);
        if (explainSql != null) {
            QueryResult result = explainQueryResult(explainSql, schema, options.getTimeoutSecs(), options.getMaxRows());
            return new QueryPageResult(
                result.getColumns(),
                result.getColumn_types(),
                result.getRows(),
                result.getAffected_rows(),
                result.getExecution_time_ms(),
                result.getTruncated(),
                null,
                false
            );
        }
        uncheckedVoid(() -> initializeDbmsOutputIfNeeded(sql));
        return JdbcExecutor.current().executePage(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            options,
            resultValueReader(),
            DamengAgent::statementPrintMessages
        );
    }

    @Override
    public QueryPageResult startTableRead(String sql, String schema, QueryPageOptions options) {
        return JdbcExecutor.current().startTableRead(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            options,
            resultValueReader()
        );
    }

    @Override
    public String setSchemaSQL(String schema) {
        return "SET SCHEMA " + JdbcIdentifiers.INSTANCE.doubleQuote(schema);
    }

    @Override
    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        return unchecked(() -> {
            Object value = switch (sqlType) {
                case Types.BIGINT -> rs.getLong(index);
                case Types.INTEGER, Types.SMALLINT, Types.TINYINT -> rs.getInt(index);
                case Types.FLOAT -> readFloatColumn(rs, index);
                case Types.REAL -> rs.getFloat(index);
                case Types.DOUBLE -> rs.getDouble(index);
                case Types.DECIMAL, Types.NUMERIC -> rs.getBigDecimal(index);
                case Types.BOOLEAN -> rs.getBoolean(index);
                case Types.BIT -> rs.getByte(index);
                case Types.CHAR, Types.VARCHAR, Types.LONGVARCHAR,
                    Types.NCHAR, Types.NVARCHAR, Types.LONGNVARCHAR,
                    Types.CLOB, Types.NCLOB -> rs.getString(index);
                case Types.BINARY, Types.VARBINARY, Types.LONGVARBINARY,
                    Types.BLOB -> bytesToHex(rs.getBytes(index));
                case Types.SQLXML -> sqlXmlToString(rs.getSQLXML(index));
                default -> normalizeResultValue(rs.getObject(index));
            };
            return rs.wasNull() ? null : value;
        });
    }

    private static Object normalizeResultValue(Object value) {
        if (value == null) return null;
        if (value instanceof Struct struct) {
            return unchecked(() -> geometryOrStructText(struct));
        }
        if (value instanceof Clob) {
            Clob clob = (Clob) value;
            return unchecked(() -> clob.getSubString(1, Math.toIntExact(clob.length())));
        }
        if (value instanceof Blob) {
            Blob blob = (Blob) value;
            return unchecked(() -> bytesToHex(blob.getBytes(1, Math.toIntExact(blob.length()))));
        }
        if (value instanceof SQLXML) {
            SQLXML sqlxml = (SQLXML) value;
            return unchecked(sqlxml::getString);
        }
        if (value instanceof byte[]) {
            return bytesToHex((byte[]) value);
        }
        return value instanceof Number || value instanceof Boolean ? value : value.toString();
    }

    private static String geometryOrStructText(Struct struct) throws SQLException {
        Object[] attributes;
        try {
            if (!"sysgeo.ST_GEOMETRY".equalsIgnoreCase(struct.getSQLTypeName())) {
                return struct.toString();
            }
            attributes = struct.getAttributes();
        } catch (SQLFeatureNotSupportedException | UnsupportedOperationException | AbstractMethodError unsupported) {
            return struct.toString();
        }
        // DmdbStruct.toString() renders the nested WKB as a DmdbBlob object identity.
        if (attributes != null && attributes.length == 3 && attributes[0] instanceof Number srid
            && (attributes[1] instanceof Blob || attributes[1] instanceof byte[])
            && attributes[2] instanceof Number kind) {
            return "sysgeo.ST_GEOMETRY(" + srid + "," + normalizeResultValue(attributes[1]) + "," + kind + ")";
        }
        return struct.toString();
    }

    private static String sqlXmlToString(SQLXML value) {
        return value == null ? null : unchecked(value::getString);
    }

    private static String readTextColumn(ResultSet rs, int columnIndex) throws Exception {
        try (Reader reader = rs.getCharacterStream(columnIndex)) {
            String value = readAll(reader);
            if (value != null) {
                return value;
            }
        } catch (Exception ignored) {
        }
        try {
            Clob clob = rs.getClob(columnIndex);
            if (clob != null) {
                return clob.getSubString(1, Math.toIntExact(clob.length()));
            }
        } catch (Exception ignored) {
        }
        return rs.getString(columnIndex);
    }

    private static String bytesToHex(byte[] bytes) {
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

    private static String buildUrl(ConnectParams params) {
        String connectionString = params.getConnection_string() == null ? "" : params.getConnection_string().trim();
        if (!connectionString.isEmpty()
            && !connectionString.regionMatches(true, 0, "dm://", 0, "dm://".length())) {
            return connectionString;
        }
        String database = params.getDatabase() == null ? "" : params.getDatabase().trim();
        String suffix = database.isEmpty() ? "" : "/" + database;
        String url = "jdbc:dm://" + params.getHost() + ":" + params.getPort() + suffix;
        String urlParams = params.getUrl_params() == null ? "" : params.getUrl_params().trim();
        while (urlParams.startsWith("?") || urlParams.startsWith("&") || urlParams.startsWith(";")) {
            urlParams = urlParams.substring(1);
        }
        if (urlParams.isEmpty()) {
            return url;
        }

        // DM8 SSL options are JDBC URL query parameters; dropping them makes the driver initialize SSL with defaults.
        return url + "?" + urlParams;
    }

    private static String formatDataType(
        String base,
        Integer numPrec,
        Integer numScale,
        Integer dataLen,
        Integer charLen,
        String charUsed,
        Integer declaredCharLen
    ) {
        return switch (base.toUpperCase(Locale.ROOT)) {
            case "VARCHAR2", "VARCHAR", "CHAR" -> {
                String unit = characterLengthUnit(base, numScale, charUsed);
                Integer length = characterLength(dataLen, charLen, unit, declaredCharLen);
                yield length != null ? base + "(" + length + unit + ")" : base;
            }
            case "NVARCHAR2", "NCHAR" -> {
                Integer length = firstPositive(charLen, declaredCharLen, dataLen);
                yield length != null ? base + "(" + length + ")" : base;
            }
            case "NUMBER", "NUMERIC", "DECIMAL" -> {
                if (numPrec != null && numScale != null && numScale > 0) {
                    yield base + "(" + numPrec + "," + numScale + ")";
                }
                yield numPrec != null && numPrec > 0 ? base + "(" + numPrec + ")" : base;
            }
            case "RAW" -> dataLen != null ? "RAW(" + dataLen + ")" : "RAW";
            default -> base;
        };
    }

    private static Integer characterLength(Integer dataLen, Integer charLen, String unit, Integer declaredCharLen) {
        if (" BYTE".equals(unit)) {
            return firstPositive(dataLen, declaredCharLen, charLen);
        }
        return firstPositive(charLen, declaredCharLen, dataLen);
    }

    private static String characterLengthUnit(String base, Integer numScale, String charUsed) {
        if (declaredWithCharacterLength(base, numScale)) {
            return " CHAR";
        }
        if (charUsed == null || charUsed.isBlank()) {
            return "";
        }
        return switch (charUsed.trim().toUpperCase(Locale.ROOT)) {
            case "B", "BYTE" -> " BYTE";
            case "C", "CHAR" -> " CHAR";
            default -> "";
        };
    }

    private static Integer firstPositive(Integer... values) {
        for (Integer value : values) {
            if (value != null && value > 0) {
                return value;
            }
        }
        return null;
    }

    /**
     * Dameng keeps a character column's declared length unit in its SCALE field instead of in
     * CHAR_USED, which reads 'B' for byte- and character-length columns alike: SCALE is 7 for
     * VARCHAR/VARCHAR2/NVARCHAR2 and 8 for CHAR/NCHAR columns declared with character
     * semantics, and 0 for byte semantics. Reading CHAR_USED alone rendered a column created as
     * <code>VARCHAR2(100 CHAR)</code> as <code>VARCHAR2(400 BYTE)</code> on a UTF-8 server.
     */
    private static boolean declaredWithCharacterLength(String base, Integer numScale) {
        if (numScale == null) {
            return false;
        }
        return switch (base.toUpperCase(Locale.ROOT)) {
            case "VARCHAR2", "VARCHAR", "NVARCHAR2" -> numScale == CHARACTER_SCALE_VARIABLE;
            case "CHAR", "NCHAR" -> numScale == CHARACTER_SCALE_FIXED;
            default -> false;
        };
    }

    /**
     * NVARCHAR2/NCHAR columns leave CHAR_LENGTH at 0 in ALL_TAB_COLUMNS, and a character-length
     * column always reports DATA_LENGTH in bytes, so the declared length has to come from
     * elsewhere. Only ask when the cheaper columns cannot answer.
     */
    private static boolean needsDeclaredCharacterLength(String base, Integer numScale, Integer charLen) {
        if (charLen != null && charLen > 0) {
            return false;
        }
        String type = base.toUpperCase(Locale.ROOT);
        return switch (type) {
            case "NVARCHAR2", "NCHAR" -> true;
            case "VARCHAR2", "VARCHAR", "CHAR" -> declaredWithCharacterLength(type, numScale);
            default -> false;
        };
    }

    /**
     * SYS.SYSCOLUMNS.LENGTH$ keeps the length exactly as declared, which ALL_TAB_COLUMNS cannot
     * report for NVARCHAR2/NCHAR. The view is not granted to PUBLIC, so a permission error just
     * means the caller keeps using the ALL_TAB_COLUMNS values instead of failing the request.
     */
    private Map<String, Integer> declaredColumnLengths(String schema, String table) {
        Map<String, Integer> result = new HashMap<>();
        String sql = """
            SELECT /*+ PARALLEL(1) */ c.NAME, c.LENGTH$
            FROM SYS.SYSCOLUMNS c
            JOIN SYS.SYSOBJECTS t ON c.ID = t.ID
            JOIN SYS.SYSOBJECTS s ON t.SCHID = s.ID
            WHERE s.NAME = ? AND t.NAME = ?
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString(1);
                    int length = rs.getInt(2);
                    if (notBlank(name) && length > 0) {
                        result.put(name, length);
                    }
                }
            }
        } catch (Exception error) {
            LOGGER.log(Level.FINE, "Unable to read declared column lengths for " + schema + "." + table, error);
            return Map.of();
        }
        return result;
    }

    private static Integer intObject(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value == null ? null : ((Number) value).intValue();
    }

    // DATA_DEFAULT is stored as a LONG column in Oracle/Dameng. JDBC requires LONG
    // columns to be read before other columns. We also try getCharacterStream as a
    // fallback because some drivers don't support getString on LONG columns.
    private static String readLongColumn(ResultSet rs, String column) throws Exception {
        try {
            String value = rs.getString(column);
            if (value != null) {
                return value;
            }
        } catch (Exception ignored) {
        }
        try (Reader reader = rs.getCharacterStream(column)) {
            return readAll(reader);
        }
    }

    private static String readAll(Reader reader) throws Exception {
        if (reader == null) {
            return null;
        }
        StringBuilder sb = new StringBuilder();
        char[] buf = new char[4096];
        int n;
        while ((n = reader.read(buf)) != -1) {
            sb.append(buf, 0, n);
        }
        return sb.toString();
    }

    private static List<String> splitNonEmpty(String value, String delimiter) {
        List<String> result = new ArrayList<>();
        Arrays.stream(value.split(delimiter))
            .filter(part -> !part.isEmpty())
            .forEach(result::add);
        return result;
    }

    private static String coalesce(String value) {
        return value == null ? "" : value;
    }

    private boolean schemaMatchesConnectedUserOrCurrent(String schema) {
        if (schema == null || schema.isBlank()) {
            return true;
        }
        if (schemaMatchesConnectedUser(schema)) {
            return true;
        }
        // Short-circuit before the SYS_CONTEXT probe: when we don't know the connected username
        // there is nothing to compare the probe result against, so skip the extra DB round-trip.
        if (connectedUsername == null || connectedUsername.isBlank()) {
            return true;
        }
        String currentSchema = currentSchemaOrBlank();
        if (!currentSchema.isBlank()) {
            return schema.equalsIgnoreCase(currentSchema);
        }
        return false;
    }

    private void fillMissingColumnComments(String schema, String table, List<ColumnInfo> columns) {
        if (columns.stream().noneMatch(column -> !notBlank(column.getComment()))) {
            return;
        }
        Map<String, String> comments = new HashMap<>();
        queryColumnComments(
            comments,
            "SELECT /*+ PARALLEL(1) */ COLNAME, COMMENT$ FROM SYS.SYSCOLUMNCOMMENTS WHERE SCHNAME = ? AND TVNAME = ?",
            schema,
            table
        );
        queryColumnComments(
            comments,
            "SELECT /*+ PARALLEL(1) */ COLUMN_NAME, COMMENTS FROM ALL_COL_COMMENTS WHERE UPPER(OWNER) = UPPER(?) AND UPPER(TABLE_NAME) = UPPER(?)",
            schema,
            table
        );
        if (schemaMatchesConnectedUserOrCurrent(schema)) {
            queryColumnComments(
                comments,
                "SELECT /*+ PARALLEL(1) */ COLUMN_NAME, COMMENTS FROM USER_COL_COMMENTS WHERE TABLE_NAME = ?",
                table
            );
        }
        for (ColumnInfo column : columns) {
            if (notBlank(column.getComment())) {
                continue;
            }
            String comment = comments.get(column.getName().toUpperCase(Locale.ROOT));
            if (notBlank(comment)) {
                column.setComment(comment);
            }
        }
    }

    private void queryColumnComments(Map<String, String> comments, String sql, String... params) {
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            for (int i = 0; i < params.length; i++) {
                stmt.setString(i + 1, params[i]);
            }
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String column = rs.getString(1);
                    String comment = rs.getString(2);
                    if (notBlank(column) && notBlank(comment)) {
                        comments.putIfAbsent(column.toUpperCase(Locale.ROOT), comment);
                    }
                }
            }
        } catch (Exception ignored) {
            // Some Dameng versions or users do not expose every comment view.
        }
    }

    private String appendTableAndColumnComments(String ddl, String schema, String table) throws Exception {
        StringBuilder result = new StringBuilder(ddl == null ? "" : ddl.trim());
        String tableRef = qualifiedName(schema, table);
        String tableComment = tableComment(schema, table);
        if (notBlank(tableComment) && !containsCommentOnTable(result.toString(), schema, table)) {
            appendCommentStatement(result, "COMMENT ON TABLE " + tableRef + " IS '" + sqlStringBody(tableComment) + "';");
        }
        for (Map.Entry<String, String> column : tableColumnComments(schema, table).entrySet()) {
            if (containsCommentOnColumn(result.toString(), schema, table, column.getKey())) {
                continue;
            }
            appendCommentStatement(result, "COMMENT ON COLUMN " + tableRef + "." + JdbcIdentifiers.INSTANCE.doubleQuote(column.getKey()) + " IS '" + sqlStringBody(column.getValue()) + "';");
        }
        return result.toString();
    }

    private Map<String, String> tableColumnComments(String schema, String table) throws Exception {
        Map<String, String> result = new LinkedHashMap<>();
        String sql = """
            SELECT /*+ PARALLEL(1) */ COLUMN_NAME, COMMENTS
            FROM ALL_COL_COMMENTS
            WHERE OWNER = ? AND TABLE_NAME = ? AND COMMENTS IS NOT NULL
            ORDER BY COLUMN_NAME
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String column = rs.getString(1);
                    String comment = rs.getString(2);
                    if (notBlank(column) && notBlank(comment)) {
                        result.put(column, comment);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        if (result.isEmpty()) {
            queryTableColumnComments(
                result,
                "SELECT /*+ PARALLEL(1) */ COLNAME, COMMENT$ FROM SYS.SYSCOLUMNCOMMENTS WHERE SCHNAME = ? AND TVNAME = ?",
                schema,
                table
            );
        }
        if (result.isEmpty()) {
            queryTableColumnComments(
                result,
                "SELECT /*+ PARALLEL(1) */ COLUMN_NAME, COMMENTS FROM ALL_COL_COMMENTS WHERE UPPER(OWNER) = UPPER(?) AND UPPER(TABLE_NAME) = UPPER(?)",
                schema,
                table
            );
        }
        if (result.isEmpty() && schemaMatchesConnectedUserOrCurrent(schema)) {
            queryTableColumnComments(
                result,
                "SELECT /*+ PARALLEL(1) */ COLUMN_NAME, COMMENTS FROM USER_COL_COMMENTS WHERE TABLE_NAME = ?",
                table
            );
        }
        if (result.isEmpty()) {
            try {
                for (ColumnInfo column : getColumns(schema, table)) {
                    if (notBlank(column.getName()) && notBlank(column.getComment())) {
                        result.put(column.getName(), column.getComment());
                    }
                }
            } catch (Exception ignored) {
            }
        }
        return result;
    }

    private void queryTableColumnComments(Map<String, String> comments, String sql, String... params) {
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            for (int i = 0; i < params.length; i++) {
                stmt.setString(i + 1, params[i]);
            }
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String column = rs.getString(1);
                    String comment = rs.getString(2);
                    if (notBlank(column) && notBlank(comment)) {
                        comments.putIfAbsent(column, comment);
                    }
                }
            }
        } catch (Exception ignored) {
            // Some Dameng versions or users do not expose every comment view.
        }
    }

    private String appendIndependentIndexDdl(String ddl, String schema, String table) throws Exception {
        StringBuilder result = new StringBuilder(ddl == null ? "" : ddl.trim());
        for (IndexInfo index : independentIndexes(schema, table)) {
            String indexName = index.getName();
            if (isInternalIndexMetadata(index) || index.getColumns().isEmpty()) {
                continue;
            }
            if (containsCreateIndex(result.toString(), schema, indexName)) {
                continue;
            }
            appendDdlStatement(result, indexDdl(schema, table, index));
        }
        return result.toString();
    }

    private List<IndexInfo> independentIndexes(String schema, String table) throws Exception {
        return tableIndexes(schema, table).stream()
            .filter(index -> !index.getConstraint_backed())
            .toList();
    }

    private static String damengSystemIndexType(String catalogType, int flags, boolean constraintBacked) {
        if ((flags & 1) != 0 || ((flags & 2) != 0 && !constraintBacked)) {
            return "INTERNAL";
        }
        String normalized = coalesce(catalogType).trim().toUpperCase(Locale.ROOT);
        return switch (normalized) {
            case "BT" -> "NORMAL";
            case "BM" -> "BITMAP";
            case "ST" -> "SPATIAL";
            default -> catalogType;
        };
    }

    static String indexDdl(String schema, String table, IndexInfo index) {
        StringBuilder ddl = new StringBuilder("CREATE ");
        if (index.getIs_unique()) {
            ddl.append("UNIQUE ");
        }
        if ("SPATIAL".equalsIgnoreCase(coalesce(index.getIndex_type()).trim())) {
            ddl.append("SPATIAL ");
        }
        ddl.append("INDEX ")
            .append(qualifiedName(schema, index.getName()))
            .append(" ON ")
            .append(qualifiedName(schema, table))
            .append(" (");
        for (int i = 0; i < index.getColumns().size(); i++) {
            if (i > 0) {
                ddl.append(", ");
            }
            ddl.append(JdbcIdentifiers.INSTANCE.doubleQuote(index.getColumns().get(i)));
        }
        ddl.append(");");
        return ddl.toString();
    }

    private static boolean isInternalIndexMetadata(IndexInfo index) {
        String indexType = coalesce(index.getIndex_type()).toUpperCase(Locale.ROOT);
        return indexType.contains("INNER") || indexType.contains("INTERNAL");
    }

    /** The comment, empty when the table has none, or null when the table is not listed. */
    private String tableComment(String schema, String table) throws Exception {
        String sql = """
            SELECT /*+ PARALLEL(1) */ COMMENTS
            FROM ALL_TAB_COMMENTS
            WHERE OWNER = ? AND TABLE_NAME = ?
            """.stripIndent().trim();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? coalesce(rs.getString(1)) : null;
            }
        }
    }

    private static void appendCommentStatement(StringBuilder ddl, String statement) {
        appendDdlStatement(ddl, statement);
    }

    private static void appendDdlStatement(StringBuilder ddl, String statement) {
        if (!ddl.isEmpty()) {
            if (ddl.charAt(ddl.length() - 1) != '\n') {
                ddl.append("\n");
            }
            ddl.append("\n");
        }
        ddl.append(statement);
    }

    private static String ensureStatementTerminator(String statement) {
        String trimmed = coalesce(statement).trim();
        if (trimmed.isEmpty() || trimmed.endsWith(";")) {
            return trimmed;
        }
        return trimmed + ";";
    }

    private static boolean containsCommentOnTable(String ddl, String schema, String table) {
        return normalizedDdl(ddl).contains("COMMENT ON TABLE " + normalizedQualifiedName(schema, table));
    }

    private static boolean containsCommentOnColumn(String ddl, String schema, String table, String column) {
        return normalizedDdl(ddl).contains("COMMENT ON COLUMN " + normalizedQualifiedName(schema, table) + "." + normalizedIdentifier(column));
    }

    private static boolean containsCreateIndex(String ddl, String schema, String indexName) {
        String normalized = normalizedDdl(ddl);
        return normalized.contains(" INDEX " + normalizedQualifiedName(schema, indexName) + " ")
            || normalized.contains(" INDEX " + normalizedIdentifier(indexName) + " ");
    }

    private static String qualifiedName(String schema, String name) {
        if (!notBlank(schema)) {
            return JdbcIdentifiers.INSTANCE.doubleQuote(name);
        }
        return JdbcIdentifiers.INSTANCE.doubleQuote(schema) + "." + JdbcIdentifiers.INSTANCE.doubleQuote(name);
    }

    private static String normalizedQualifiedName(String schema, String name) {
        if (!notBlank(schema)) {
            return normalizedIdentifier(name);
        }
        return normalizedIdentifier(schema) + "." + normalizedIdentifier(name);
    }

    private static String normalizedIdentifier(String value) {
        return JdbcIdentifiers.INSTANCE.doubleQuote(value).toUpperCase(Locale.ROOT);
    }

    private static String normalizedDdl(String ddl) {
        return coalesce(ddl).toUpperCase(Locale.ROOT).replaceAll("\\s+", " ");
    }

    private static boolean notBlank(String value) {
        return value != null && !value.trim().isEmpty();
    }

    private static String sqlStringBody(String value) {
        return value.replace("'", "''");
    }

    @Override
    public String getExplainInfo(String sql, String database, String schema, int timeoutSecs, String mode) {
        return unchecked(() -> {
            Connection conn = requireConnected();
            if (schema != null && !schema.trim().isEmpty()) {
                try (Statement schemaStmt = conn.createStatement()) {
                    schemaStmt.execute(setSchemaSQL(schema));
                }
            }
            boolean autotrace = "autotrace".equalsIgnoreCase(mode);
            String planText = null;

            if (autotrace) {
                boolean monitorEnabled = false;
                try (Statement s = conn.createStatement()) {
                    s.execute("SF_SET_SESSION_PARA_VALUE('MONITOR_SQL_EXEC', 1)");
                    monitorEnabled = true;
                } catch (Exception ignored) {}

                try (Statement stmt = conn.createStatement()) {
                    if (timeoutSecs >= 0) {
                        try { stmt.setQueryTimeout(timeoutSecs); } catch (Exception ignored) {}
                    }
                    boolean hasResultSet = stmt.execute(sql);
                    if (hasResultSet) {
                        try (ResultSet rs = stmt.getResultSet()) {
                            while (rs.next()) { /* consume all rows */ }
                        }
                    }
                    try {
                        Class<?> dmConnClass = Class.forName("dm.jdbc.driver.DmdbConnection");
                        Object dmConnection = unwrapConnection(conn, dmConnClass);
                        if (dmConnection != null) {
                            Method m = dmConnClass.getMethod("getExplainInfo", Statement.class);
                            planText = (String) m.invoke(dmConnection, stmt);
                        }
                    } catch (Exception ignored) {}
                } finally {
                    if (monitorEnabled) {
                        try (Statement s = conn.createStatement()) {
                            s.execute("SF_SET_SESSION_PARA_VALUE('MONITOR_SQL_EXEC', 0)");
                        } catch (Exception ignored) {}
                    }
                }
            } else {
                try {
                    Class<?> dmConnClass = Class.forName("dm.jdbc.driver.DmdbConnection");
                    Object dmConnection = unwrapConnection(conn, dmConnClass);
                    if (dmConnection != null) {
                        Method m = dmConnClass.getMethod("getExplainInfo", String.class);
                        planText = (String) m.invoke(dmConnection, sql);
                    }
                } catch (Exception ignored) {}
            }

            if (planText == null || planText.trim().isEmpty()) {
                try (Statement explainStmt = conn.createStatement();
                     ResultSet rs = explainStmt.executeQuery("EXPLAIN " + sql)) {
                    StringBuilder sb = new StringBuilder();
                    while (rs.next()) {
                        sb.append(rs.getString(1)).append("\n");
                    }
                    planText = sb.toString().trim();
                } catch (Exception ignored) {}
            }
            return planText != null ? planText : "";
        });
    }

    @Override
    public boolean supportsNativeJobSessions() { return true; }

    public static void main(String[] args) {
        MultiSessionJsonRpcServer.withNativeJobSessions(DamengAgent::new).withExactMetadataIdentity().run();
    }
}

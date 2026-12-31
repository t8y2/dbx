package com.dbx.agent;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Paths;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.TreeMap;
import java.util.concurrent.Callable;

public abstract class AbstractJdbcAgent extends BaseDatabaseAgent {
    private static final String GAUSSDB_COMPATIBILITY_SQL =
        "SELECT datcompatibility FROM pg_catalog.pg_database WHERE datname = current_database()";

    private volatile Connection connection;
    private String configuredDatabase = "";
    private String identifierQuote = "";
    private JdbcConnectionPoolRegistry poolRegistry;
    private JdbcConnectionPoolRegistry physicalRegistry;
    private boolean ownsPhysicalRegistry;
    private JdbcConnectionPoolRegistry.Lease pooledLease;
    private ConnectParams connectParams;
    private String poolIdentity;
    private JdbcConnectionPoolRegistry.ConnectionFactory pooledConnectionFactory;
    private boolean requestActive;
    private boolean leasePinnedAtRequestStart;
    private boolean sessionAffinity;
    private boolean pooledConnectionPoisoned;
    private boolean nativeJobConnection;
    private final Object dedicatedAdmission = new Object();
    private java.util.function.BooleanSupplier nativeJobReservation;

    protected final Object dedicatedAdmission() { return dedicatedAdmission; }

    final void bindNativeJobReservation(java.util.function.BooleanSupplier reservation) {
        synchronized (dedicatedAdmission) {
            if (nativeJobReservation != null) throw new IllegalStateException("Native job reservation is already bound");
            nativeJobReservation = reservation;
        }
    }

    protected final boolean hasNativeJobReservation() {
        synchronized (dedicatedAdmission) {
            return nativeJobReservation != null && nativeJobReservation.getAsBoolean();
        }
    }

    protected boolean hasDedicatedDebugReservation() { return false; }

    @Override
    public boolean supportsQueryTiming() { return true; }

    @Override
    public final Connection getConnection() {
        return connection;
    }

    @Override
    public String getIdentifierQuote() {
        return identifierQuote;
    }

    @Override
    public final void connect(ConnectParams params) {
        uncheckedVoid(() -> {
            closeCurrentConnection();
            sessionAffinity = false;
            requestActive = false;
            leasePinnedAtRequestStart = false;
            pooledConnectionPoisoned = false;
            nativeJobConnection = false;
            loadDriver(params);
            configuredDatabase = params.getDatabase();
            connectParams = params;
            poolIdentity = buildPoolIdentity(params);
            if (poolRegistry == null) {
                connection = openInitializedConnection(params);
                afterConnect(params, connection);
                identifierQuote = resolveIdentifierQuote(params, connection);
                return;
            }

            Callable<Connection> opener = capturePoolConnection(params);
            pooledConnectionFactory = () -> openInitializedConnection(params, opener);
            JdbcConnectionPoolRegistry.Lease lease = borrowPooledConnection(
                poolRegistry, poolIdentity, params, pooledConnectionFactory
            );
            connection = lease.connection();
            try {
                afterConnect(params, connection);
                identifierQuote = resolveIdentifierQuote(params, connection);
            } catch (Exception error) {
                lease.evict();
                throw error;
            } finally {
                if (!preparePooledConnectionForReturn()) {
                    lease.evict();
                } else {
                    lease.close();
                }
                connection = null;
            }
        });
    }

    @Override
    public final boolean testConnection(ConnectParams params) {
        return Boolean.TRUE.equals(testConnectionWithInfo(params).get("ok"));
    }

    @Override
    public final Map<String, Object> testConnectionWithInfo(ConnectParams params) {
        return unchecked(() -> {
            loadDriver(params);
            try (Connection conn = openTestConnection(params)) {
                String validationQuery = connectionValidationQuery();
                boolean valid = isConnectionValid(conn, 5);
                Map<String, Object> result = new LinkedHashMap<>();
                result.put("ok", valid);
                result.put(
                    "validation",
                    validationQuery == null || validationQuery.isBlank() ? "jdbc_connection_isValid" : validationQuery
                );
                if (valid) {
                    Map<String, String> databaseInfo = JdbcDatabaseInfo.from(conn);
                    if (!databaseInfo.isEmpty()) {
                        result.put("databaseInfo", databaseInfo);
                    }
                } else {
                    result.put(
                        "error",
                        "Connection opened, but validation failed (method: "
                            + (validationQuery == null || validationQuery.isBlank() ? "Connection.isValid" : validationQuery)
                            + ")"
                    );
                }
                return result;
            }
        });
    }

    @Override
    public final Map<String, String> getDatabaseInfo() {
        return JdbcDatabaseInfo.from(getConnection());
    }

    protected void loadDriver(ConnectParams params) throws Exception {
        List<String> driverPaths = params.getJdbc_driver_paths();
        String driverClass = params.getJdbc_driver_class();
        if (driverClass == null || driverClass.isEmpty()) {
            driverClass = driverClass();
        }
        if (driverPaths != null && !driverPaths.isEmpty()) {
            List<URL> urls = new ArrayList<>();
            for (String path : driverPaths) {
                urls.add(Paths.get(path).toUri().toURL());
            }
            URLClassLoader loader = new URLClassLoader(urls.toArray(new URL[0]), getClass().getClassLoader());
            Driver driver = (Driver) Class.forName(driverClass, true, loader).getDeclaredConstructor().newInstance();
            DriverManager.registerDriver(new DriverShim(driver));
        } else {
            Class.forName(driverClass);
        }
    }

    private static final class DriverShim implements Driver {
        private final Driver driver;

        DriverShim(Driver driver) {
            this.driver = driver;
        }

        @Override
        public Connection connect(String url, java.util.Properties info) throws java.sql.SQLException {
            return driver.connect(url, info);
        }

        @Override
        public boolean acceptsURL(String url) throws java.sql.SQLException {
            return driver.acceptsURL(url);
        }

        @Override
        public java.sql.DriverPropertyInfo[] getPropertyInfo(String url, java.util.Properties info) throws java.sql.SQLException {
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
        public java.util.logging.Logger getParentLogger() throws java.sql.SQLFeatureNotSupportedException {
            return driver.getParentLogger();
        }
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        long prepareStarted = System.nanoTime();
        Connection conn = requireConnected();
        uncheckedVoid(() -> beforeQueryExecution(conn, options.getTimeoutSecs()));
        QueryTiming.record("session_prepare", prepareStarted);
        return JdbcExecutor.current().execute(
            conn,
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options.getMaxRows(),
            options.getFetchSize(),
            options.getTimeoutSecs(),
            resultValueReader(),
            statementMessageReader(),
            advancePastUpdateCounts()
        );
    }

    @Override
    public QueryPageResult executeQueryPage(String sql, String schema, QueryPageOptions options) {
        long prepareStarted = System.nanoTime();
        Connection conn = requireConnected();
        uncheckedVoid(() -> beforeQueryExecution(conn, options.getTimeoutSecs()));
        QueryTiming.record("session_prepare", prepareStarted);
        return JdbcExecutor.current().executePage(
            conn,
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            resultValueReader(),
            statementMessageReader(),
            advancePastUpdateCounts()
        );
    }

    @Override
    public QueryPageResult fetchQueryPage(String sessionId, int pageSize) {
        return JdbcExecutor.current().fetchPage(sessionId, pageSize);
    }

    @Override
    public boolean closeQuerySession(String sessionId) {
        return JdbcExecutor.current().closeQuerySession(sessionId);
    }

    @Override
    public QueryPageResult startTableRead(String sql, String schema, QueryPageOptions options) {
        Connection conn = requireConnected();
        uncheckedVoid(() -> beforeQueryExecution(conn, options.getTimeoutSecs()));
        return JdbcExecutor.current().startTableRead(
            conn,
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            resultValueReader()
        );
    }

    @Override
    public QueryPageResult fetchTableReadPage(String sessionId, int pageSize) {
        return JdbcExecutor.current().fetchTableReadPage(sessionId, pageSize);
    }

    @Override
    public boolean closeTableReadSession(String sessionId) {
        return JdbcExecutor.current().closeTableReadSession(sessionId);
    }

    @Override
    public QueryResult executeTransaction(List<String> statements, String schema) {
        Connection conn = requireConnected();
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

    @Override
    public synchronized void disconnect() {
        uncheckedVoid(() -> {
            closeCurrentConnection();
            afterDisconnect();
            if (ownsPhysicalRegistry && physicalRegistry != null) {
                physicalRegistry.close();
                physicalRegistry = null;
                ownsPhysicalRegistry = false;
            }
            connectParams = null;
            poolIdentity = null;
            pooledConnectionFactory = null;
            sessionAffinity = false;
            requestActive = false;
            leasePinnedAtRequestStart = false;
            pooledConnectionPoisoned = false;
            nativeJobConnection = false;
            identifierQuote = "";
        });
    }

    final synchronized void attachConnectionPoolRegistry(JdbcConnectionPoolRegistry registry) {
        if (connectParams != null || connection != null || pooledLease != null) {
            throw new IllegalStateException("JDBC pool registry must be attached before connecting");
        }
        physicalRegistry = registry;
        poolRegistry = registry.isEnabled() && supportsConnectionPooling() ? registry : null;
    }

    public boolean supportsConnectionPooling() {
        return true;
    }

    final boolean isConnectionValid(Connection connection, int timeoutSecs) {
        if (connection == null) {
            return false;
        }
        try {
            if (connection.isClosed()) {
                return false;
            }
            String validationQuery = connectionValidationQuery();
            if (validationQuery == null || validationQuery.isBlank()) {
                return connection.isValid(timeoutSecs);
            }
            try (Statement statement = connection.createStatement()) {
                try {
                    statement.setQueryTimeout(timeoutSecs);
                } catch (Exception | AbstractMethodError ignored) {
                }
                statement.execute(validationQuery);
                return true;
            }
        } catch (Exception | AbstractMethodError ignored) {
            return false;
        }
    }

    final synchronized boolean usesConnectionPool() {
        return poolRegistry != null;
    }

    final synchronized boolean hasActivePooledLeases() {
        return poolRegistry != null && poolIdentity != null && poolRegistry.hasActiveLeases(poolIdentity);
    }

    final synchronized boolean quarantinePooledConnection() {
        pooledConnectionPoisoned = true;
        return requestActive && pooledLease != null && pooledLease.quarantine();
    }

    final void beginPooledRequest() throws Exception {
        ConnectParams params;
        String identity;
        JdbcConnectionPoolRegistry registry;
        JdbcConnectionPoolRegistry.ConnectionFactory factory;
        synchronized (this) {
            if (nativeJobConnection) return;
            if (poolRegistry == null) {
                return;
            }
            if (connectParams == null || poolIdentity == null) {
                throw new IllegalStateException("Not connected");
            }
            requestActive = true;
            leasePinnedAtRequestStart = pooledLease != null;
            if (pooledLease != null) {
                connection = pooledLease.connection();
                return;
            }
            params = connectParams;
            identity = poolIdentity;
            registry = poolRegistry;
            factory = pooledConnectionFactory;
        }

        JdbcConnectionPoolRegistry.Lease borrowed;
        try {
            borrowed = borrowPooledConnection(registry, identity, params, factory);
        } catch (Exception error) {
            synchronized (this) {
                requestActive = false;
                leasePinnedAtRequestStart = false;
            }
            throw error;
        }

        synchronized (this) {
            if (pooledConnectionPoisoned) {
                requestActive = false;
                leasePinnedAtRequestStart = false;
                borrowed.evict();
                throw new IllegalStateException("JDBC Session was quarantined while waiting for a connection");
            }
            pooledLease = borrowed;
            connection = borrowed.connection();
        }
    }

    final synchronized void finishPooledRequest(
        JdbcExecutor executor,
        boolean succeeded,
        boolean requiresSessionAffinity,
        boolean evictAfterRequest,
        boolean endsSessionAffinity,
        boolean preservesSchemaContext
    ) {
        if (nativeJobConnection) return;
        if (poolRegistry == null) {
            return;
        }
        requestActive = false;
        if (pooledConnectionPoisoned) {
            releasePooledConnection(true);
            return;
        }
        if (succeeded && requiresSessionAffinity) {
            sessionAffinity = true;
            if (!preservesSchemaContext) {
                JdbcSchemaSwitcher.forget(connection);
            }
        }
        if (succeeded && endsSessionAffinity) {
            sessionAffinity = false;
        }
        if (pooledLease == null) {
            connection = null;
            return;
        }
        if (evictAfterRequest && leasePinnedAtRequestStart) {
            sessionAffinity = true;
        } else if (evictAfterRequest || (!succeeded && !leasePinnedAtRequestStart)) {
            releasePooledConnection(true);
            return;
        }
        if (sessionAffinity || executor.hasOpenSessions() || executor.hasActiveStatements() || hasRetainedResultResources()) {
            return;
        }
        releasePooledConnection(!preparePooledConnectionForReturn());
    }

    final synchronized void releaseIdlePooledConnection(JdbcExecutor executor) {
        if (poolRegistry == null || requestActive || pooledLease == null) {
            return;
        }
        if (pooledConnectionPoisoned) {
            releasePooledConnection(true);
            return;
        }
        if (sessionAffinity) {
            return;
        }
        if (executor.hasOpenSessions() || executor.hasActiveStatements() || hasRetainedResultResources()) {
            return;
        }
        releasePooledConnection(!preparePooledConnectionForReturn());
    }

    final synchronized void requireIdleNativeJobSession(JdbcExecutor executor) throws Exception {
        if (connectParams == null) throw new IllegalStateException("Not connected");
        if (JdbcSessionRole.from(connectParams.getSessionRole()) != JdbcSessionRole.METADATA) {
            throw new IllegalStateException("native_job_metadata_session_required");
        }
        if (nativeJobConnection || requestActive || pooledLease != null || sessionAffinity
            || executor.hasOpenSessions() || executor.hasActiveStatements() || hasRetainedResultResources()
            || (connection != null && !connection.getAutoCommit())) {
            throw new IllegalStateException("native_job_session_busy");
        }
    }

    final synchronized Connection openNativeJobConnection() throws Exception {
        nativeJobConnection = true;
        try {
            ConnectParams params = connectParams;
            if (connection == null) {
                connection = poolRegistry == null ? openInitializedConnection(params)
                    : poolRegistry.openDedicatedConnection(() -> openInitializedConnection(params));
                afterConnect(params, connection);
            }
            connection.setAutoCommit(false);
            return connection;
        } catch (Exception | LinkageError error) {
            try {
                closeNativeJobConnection();
            } catch (Exception | LinkageError closeError) {
                error.addSuppressed(closeError);
                throw AgentRpcError.resource("close",
                    new JdbcConnectionPoolRegistry.PhysicalConnectionStateUnknownException(error));
            }
            if (!JdbcConnectionPoolRegistry.requiresRuntimeReplacement(error)) nativeJobConnection = false;
            throw error;
        }
    }

    final synchronized void closeNativeJobConnection() throws Exception {
        if (!nativeJobConnection) return;
        Connection owned = connection;
        connection = null;
        if (owned != null) owned.close();
    }

    final synchronized boolean hasNativeJobConnection() {
        return nativeJobConnection;
    }

    private static String resolveIdentifierQuote(ConnectParams params, Connection connection) {
        if (isPostgresCompatibleJdbc(params)) {
            try (Statement statement = connection.createStatement()) {
                statement.setQueryTimeout(5);
                try (ResultSet result = statement.executeQuery(GAUSSDB_COMPATIBILITY_SQL)) {
                    if (result.next()) {
                        String quote = gaussdbIdentifierQuote(result.getString(1));
                        if (quote != null) {
                            return quote;
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }
        try {
            String quote = connection.getMetaData().getIdentifierQuoteString();
            if (quote == null || quote.trim().isEmpty()) {
                return "";
            }
            return sanitizeInformixFamilyBacktickQuote(params, connection, quote.trim());
        } catch (Exception ignored) {
            return "";
        }
    }

    // GBase 8s and other Informix-family JDBC drivers report "`" from
    // getIdentifierQuoteString() even though their servers reject backtick-quoted
    // identifiers with "illegal character in statement" outside MySQL compatibility
    // mode (SQLMODE=mysql). An empty quote makes clients emit unquoted identifiers,
    // which both SQL modes accept.
    private static String sanitizeInformixFamilyBacktickQuote(ConnectParams params, Connection connection, String quote) {
        if (!"`".equals(quote) || !isInformixFamilyJdbc(params, connection) || isInformixFamilyMysqlCompat(params, connection)) {
            return quote;
        }
        return "";
    }

    private static boolean isInformixFamilyJdbc(ConnectParams params, Connection connection) {
        StringBuilder identity = new StringBuilder();
        appendJdbcIdentity(identity, params.getConnection_string());
        appendJdbcIdentity(identity, params.getJdbc_driver_class());
        List<String> driverPaths = params.getJdbc_driver_paths();
        if (driverPaths != null) {
            for (String path : driverPaths) {
                appendJdbcIdentity(identity, path);
            }
        }
        appendJdbcIdentity(identity, connectionUrl(connection));
        String normalized = identity.toString().toLowerCase(Locale.ROOT);
        return normalized.contains("jdbc:gbasedbt")
            || normalized.contains("jdbc:informix")
            || normalized.contains("com.gbasedbt")
            || normalized.contains("com.informix");
    }

    private static boolean isInformixFamilyMysqlCompat(ConnectParams params, Connection connection) {
        if (params.isMysql_compat_mode()) {
            return true;
        }
        String identity = (params.getConnection_string() + "\n" + connectionUrl(connection)).toLowerCase(Locale.ROOT);
        return identity.contains("sqlmode=mysql");
    }

    private static String connectionUrl(Connection connection) {
        try {
            String url = connection.getMetaData().getURL();
            return url == null ? "" : url;
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String gaussdbIdentifierQuote(String compatibilityMode) {
        if (compatibilityMode == null) {
            return null;
        }
        String normalized = compatibilityMode.trim().toUpperCase(Locale.ROOT);
        if ("M".equals(normalized) || "B".equals(normalized) || "MYSQL".equals(normalized)) {
            return "`";
        }
        if ("A".equals(normalized) || "PG".equals(normalized) || "ORA".equals(normalized) || "POSTGRESQL".equals(normalized)) {
            return "\"";
        }
        return null;
    }

    private static boolean isPostgresCompatibleJdbc(ConnectParams params) {
        StringBuilder identity = new StringBuilder();
        appendJdbcIdentity(identity, params.getConnection_string());
        appendJdbcIdentity(identity, params.getJdbc_driver_class());
        List<String> driverPaths = params.getJdbc_driver_paths();
        if (driverPaths != null) {
            for (String path : driverPaths) {
                appendJdbcIdentity(identity, path);
            }
        }
        String normalized = identity.toString().toLowerCase(Locale.ROOT);
        return normalized.contains("jdbc:postgresql:")
            || normalized.contains("jdbc:opengauss:")
            || normalized.contains("jdbc:gaussdb:")
            || normalized.contains("org.postgresql")
            || normalized.contains("org.opengauss")
            || normalized.contains("com.huawei.gaussdb")
            || normalized.contains("postgresql")
            || normalized.contains("opengauss")
            || normalized.contains("gaussdb");
    }

    private static void appendJdbcIdentity(StringBuilder identity, String value) {
        if (value == null || value.isEmpty()) {
            return;
        }
        if (identity.length() > 0) {
            identity.append('\n');
        }
        identity.append(value);
    }

    protected abstract String driverClass();

    protected abstract String buildJdbcUrl(ConnectParams params);

    protected Connection openConnection(ConnectParams params) throws Exception {
        return openConnection(params, buildJdbcUrl(params));
    }

    protected final Connection openConnection(ConnectParams params, String jdbcUrl) throws Exception {
        return DriverManager.getConnection(jdbcUrl, buildConnectionProperties(params));
    }

    protected Properties buildConnectionProperties(ConnectParams params) {
        Properties properties = new Properties();
        applyDriverProperties(properties, params);
        // Preserve explicit connection credentials; only fall back to user/password in
        // jdbc_driver_properties when the dedicated credential field is empty.
        String username = params.getUsername();
        if (username != null && (!username.isEmpty() || !properties.containsKey("user"))) {
            properties.setProperty("user", username);
        }
        String password = params.getPassword();
        if (password != null && (!password.isEmpty() || !properties.containsKey("password"))) {
            properties.setProperty("password", password);
        }
        return properties;
    }

    protected static void applyDriverProperties(Properties properties, ConnectParams params) {
        for (Map.Entry<String, String> entry : normalizedDriverProperties(params).entrySet()) {
            properties.setProperty(entry.getKey(), entry.getValue());
        }
    }

    static Map<String, String> normalizedDriverProperties(ConnectParams params) {
        Map<String, String> raw = params == null ? null : params.getJdbc_driver_properties();
        if (raw == null || raw.isEmpty()) {
            return java.util.Collections.emptyMap();
        }
        Map<String, String> normalized = new TreeMap<>();
        for (Map.Entry<String, String> entry : raw.entrySet()) {
            String key = entry.getKey();
            if (key == null) {
                continue;
            }
            String trimmedKey = key.trim();
            if (trimmedKey.isEmpty()) {
                continue;
            }
            String value = entry.getValue();
            normalized.put(trimmedKey, value == null ? "" : value);
        }
        return normalized;
    }

    @Override
    public final List<Map<String, Object>> describeConnectionParameters(ConnectParams params) {
        return unchecked(() -> {
            loadDriver(params);
            String url = buildJdbcUrl(params);
            return JdbcConnectionParameters.describe(connectionMetadataDriver(url), url, buildConnectionProperties(params));
        });
    }

    protected Driver connectionMetadataDriver(String jdbcUrl) throws Exception {
        return DriverManager.getDriver(jdbcUrl);
    }

    protected Connection openTestConnection(ConnectParams params) throws Exception {
        return openConnection(params);
    }

    protected void afterPhysicalConnect(ConnectParams params, Connection connection) throws Exception {
    }

    protected void afterConnect(ConnectParams params, Connection connection) throws Exception {
    }

    protected void afterDisconnect() throws Exception {
    }

    protected String connectionValidationQuery() {
        return null;
    }

    protected void beforeQueryExecution(Connection connection, int timeoutSecs) throws Exception {
    }

    protected JdbcExecutor.StatementMessageReader statementMessageReader() {
        return JdbcExecutor.StatementMessageReader.NONE;
    }

    /** Called for each session RPC before its SQL can replace the connection's last trace ID. */
    protected void beforeAgentMethod(String method, String querySessionId) {
    }

    protected boolean advancePastUpdateCounts() {
        return false;
    }

    protected void beforePooledConnectionReturn(Connection connection) throws Exception {
    }

    protected final void applySchemaContext(Connection connection, String schema) throws Exception {
        JdbcSchemaSwitcher.apply(connection, schema, this::setSchemaSQL, this::resetSchemaSQL);
    }

    protected String getConfiguredDatabase() {
        return configuredDatabase;
    }

    protected static <T> T unwrapConnection(Connection connection, Class<T> connectionType) {
        if (connectionType.isInstance(connection)) {
            return connectionType.cast(connection);
        }
        try {
            if (connection.isWrapperFor(connectionType)) {
                return connection.unwrap(connectionType);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        return unchecked(() -> {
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
                default:
                    value = rs.getString(index);
                    break;
            }
            return rs.wasNull() ? null : JdbcExecutor.normalizeNonFiniteValue(value);
        });
    }

    protected JdbcExecutor.ResultValueReader resultValueReader() {
        return this::resultValue;
    }

    /** Capture any driver state that must stay fixed for the lifetime of the pool key. */
    protected Callable<Connection> capturePoolConnection(ConnectParams params) {
        return () -> openConnection(params);
    }

    protected final Connection openInitializedConnection(ConnectParams params) throws Exception {
        return openInitializedConnection(params, () -> openConnection(params));
    }

    private Connection openInitializedConnection(ConnectParams params, Callable<Connection> opener) throws Exception {
        Connection opened = opener.call();
        try {
            afterPhysicalConnect(params, opened);
            return opened;
        } catch (Exception error) {
            try {
                opened.close();
            } catch (Exception closeError) {
                error.addSuppressed(closeError);
                throw AgentRpcError.resource(
                    "close",
                    new JdbcConnectionPoolRegistry.PhysicalConnectionStateUnknownException(error)
                );
            }
            throw error;
        }
    }

    /** Ownership outlives an RPC wait, including a driver that returns a connection late. */
    public interface DedicatedConnectionOwner extends AutoCloseable {
        Connection open() throws Exception;
        default Connection openUntil(long deadlineNanos) throws Exception {
            throw new UnsupportedOperationException("Absolute-deadline dedicated open is not supported; no connection was opened");
        }
        default boolean closeConnectionUntil(Connection connection, long deadlineNanos) throws java.sql.SQLException {
            throw new UnsupportedOperationException("Absolute-deadline dedicated close is not supported; no close was submitted");
        }
        default boolean closeUnreturnedConnectionsUntil(long deadlineNanos) throws java.sql.SQLException {
            throw new UnsupportedOperationException("Absolute-deadline unreturned cleanup is not supported; no close was submitted");
        }
        boolean resourcesReleased();
        /** Retry cleanup of failed allocations only; never close a delivered business connection. */
        default void closeUnreturnedConnections() throws Exception { }
        /** Release the owner only after its connections and cleanup continuations have finished. */
        @Override void close();
    }

    protected final DedicatedConnectionOwner registerDedicatedConnections(Runnable onRetire, Runnable onCompletion) {
        return registerDedicatedConnections(onRetire, onCompletion, this::openConnection);
    }

    @FunctionalInterface
    protected interface DedicatedConnectionOpener {
        Connection open(ConnectParams params) throws Exception;
    }

    protected final DedicatedConnectionOwner registerDedicatedConnections(
        Runnable onRetire, Runnable onCompletion, DedicatedConnectionOpener opener
    ) {
        synchronized (this) {
            ConnectParams params = connectParams;
            if (params == null) throw new IllegalStateException("Not connected");
            if (physicalRegistry == null) {
                physicalRegistry = new JdbcConnectionPoolRegistry();
                ownsPhysicalRegistry = true;
            }
            return physicalRegistry.registerDedicatedOwner(
                () -> opener.open(params),
                opened -> afterPhysicalConnect(params, opened),
                onRetire,
                onCompletion
            );
        }
    }

    private JdbcConnectionPoolRegistry.Lease borrowPooledConnection(
        JdbcConnectionPoolRegistry registry,
        String identity,
        ConnectParams params,
        JdbcConnectionPoolRegistry.ConnectionFactory factory
    ) throws Exception {
        return registry.borrow(
            identity,
            JdbcSessionRole.from(params.getSessionRole()),
            connectionValidationQuery(),
            factory
        );
    }

    protected boolean hasRetainedResultResources() { return false; }

    protected void releaseRetainedResultResources() { }

    private void closeCurrentConnection() throws Exception {
        releaseRetainedResultResources();
        if (pooledLease != null) {
            boolean evict = pooledConnectionPoisoned || sessionAffinity || !preparePooledConnectionForReturn();
            releasePooledConnection(evict);
        } else if (connection != null) {
            connection.close();
            connection = null;
        }
    }

    private boolean preparePooledConnectionForReturn() {
        try {
            beforePooledConnectionReturn(connection);
        } catch (Exception ignored) {
            return false;
        }
        return JdbcSchemaSwitcher.resetBeforeReturn(connection);
    }

    protected final synchronized void discardConnection(Connection failedConnection) throws java.sql.SQLException {
        if (pooledLease != null && connection == failedConnection) {
            // Evict the checked-out lease before closing its proxy; close alone returns it to the pool.
            releasePooledConnection(true);
        } else {
            failedConnection.close();
        }
    }

    private void releasePooledConnection(boolean evict) {
        releaseRetainedResultResources();
        JdbcConnectionPoolRegistry.Lease lease = pooledLease;
        pooledLease = null;
        connection = null;
        leasePinnedAtRequestStart = false;
        if (lease == null) {
            return;
        }
        if (evict) {
            lease.evict();
        } else {
            lease.close();
        }
    }

    /** Drivers that allow in-place JAR updates must distinguish versions at the same path. */
    protected String loadedDriverIdentity() { return null; }

    private String buildPoolIdentity(ConnectParams params) {
        StringBuilder identity = new StringBuilder();
        appendPoolIdentity(identity, "agentClass", getClass().getName());
        appendPoolIdentity(identity, "driverClass", effectiveDriverClass(params));
        appendPoolIdentity(identity, "jdbcUrl", buildJdbcUrl(params));
        appendPoolIdentity(identity, "host", params.getHost());
        appendPoolIdentity(identity, "port", Integer.toString(params.getPort()));
        appendPoolIdentity(identity, "database", params.getDatabase());
        appendPoolIdentity(identity, "username", params.getUsername());
        appendPoolIdentity(identity, "password", params.getPassword());
        appendPoolIdentity(identity, "urlParams", params.getUrl_params());
        appendPoolIdentity(identity, "connectionString", params.getConnection_string());
        appendPoolIdentity(identity, "portExplicit", Boolean.toString(params.isPort_explicit()));
        appendPoolIdentity(identity, "mysqlCompatMode", Boolean.toString(params.isMysql_compat_mode()));
        appendPoolIdentity(identity, "ssl", Boolean.toString(params.isSsl()));
        appendPoolIdentity(identity, "caCertPath", params.getCa_cert_path());
        appendPoolIdentity(identity, "clientCertPath", params.getClient_cert_path());
        appendPoolIdentity(identity, "clientKeyPath", params.getClient_key_path());
        appendPoolIdentity(identity, "gbaseServer", params.getGbase_server());
        appendPoolIdentity(identity, "informixServer", params.getInformix_server());
        List<String> driverPaths = params.getJdbc_driver_paths();
        if (driverPaths != null) {
            for (int index = 0; index < driverPaths.size(); index++) {
                appendPoolIdentity(identity, "driverPath" + index, driverPaths.get(index));
            }
        }
        appendPoolIdentity(identity, "driverProfile", params.getDriver_profile());
        for (Map.Entry<String, String> entry : normalizedDriverProperties(params).entrySet()) {
            appendPoolIdentity(identity, "driverProperty:" + entry.getKey(), entry.getValue());
        }
        String loadedDriver = loadedDriverIdentity();
        if (loadedDriver != null) {
            appendPoolIdentity(identity, "loadedDriver", loadedDriver);
        }
        return identity.toString();
    }

    private String effectiveDriverClass(ConnectParams params) {
        String configured = params.getJdbc_driver_class();
        return configured == null || configured.isEmpty() ? driverClass() : configured;
    }

    private static void appendPoolIdentity(StringBuilder identity, String key, String value) {
        String normalized = value == null ? "" : value;
        identity.append(key.length()).append(':').append(key)
            .append('=').append(normalized.length()).append(':').append(normalized).append(';');
    }
}

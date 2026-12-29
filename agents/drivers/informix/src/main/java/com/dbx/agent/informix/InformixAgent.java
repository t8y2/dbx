package com.dbx.agent.informix;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.ExecuteQueryOptions;
import com.dbx.agent.ForeignKeyInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataSqlSupport;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

public final class InformixAgent extends AbstractJdbcAgent {
    static final int DATABASE_LOCALE_MISMATCH_ERROR_CODE = -23197;
    private static final String DEFAULT_UTF8_LOCALE = "en_US.utf8";
    private static final int LOCALE_PROBE_LOGIN_TIMEOUT_SECS = 10;
    // Whitelist for a JDBC locale value (language_territory.codeset) read from sysmaster:sysdbslocale.
    private static final Pattern SAFE_DATABASE_LOCALE = Pattern.compile("[A-Za-z0-9_.\\-]{1,64}");

    @FunctionalInterface
    interface ConnectionOpener {
        Connection open(String url, ConnectParams params) throws SQLException;
    }

    private final ConnectionOpener connectionOpener;
    private final Map<String, String> resolvedLocaleByDatabase = new ConcurrentHashMap<>();
    private String loginOwner = "";

    public InformixAgent() {
        this((url, params) -> DriverManager.getConnection(url, params.getUsername(), params.getPassword()));
    }

    InformixAgent(ConnectionOpener connectionOpener) {
        this.connectionOpener = Objects.requireNonNull(connectionOpener, "connectionOpener");
    }

    @Override
    protected String driverClass() {
        return "com.informix.jdbc.IfxDriver";
    }

    @Override
    protected String buildJdbcUrl(ConnectParams params) {
        return jdbcUrl(params);
    }

    @Override
    protected void afterConnect(ConnectParams params, Connection connection) {
        loginOwner = normalizeOwner(params.getUsername());
    }

    @Override
    protected void afterDisconnect() {
        loginOwner = "";
        resolvedLocaleByDatabase.clear();
    }

    public static String jdbcUrl(ConnectParams params) {
        String rawConnectionString = params.getConnection_string();
        String connectionString = rawConnectionString == null ? "" : rawConnectionString.trim();
        String rawDatabase = params.getDatabase();
        String trimmedDatabase = rawDatabase == null ? "" : rawDatabase.trim();
        if (!connectionString.isEmpty()) {
            return trimmedDatabase.isEmpty()
                ? connectionString
                : replaceDatabaseInConnectionString(connectionString, trimmedDatabase);
        }

        String extraParams = normalizeUrlParams(params.getUrl_params());
        String database = effectiveDatabase(params);

        // Determine INFORMIXSERVER: from dedicated field, url_params, or default
        String informixServer = params.getInformix_server();
        informixServer = informixServer == null ? "" : informixServer.trim();
        if (informixServer.isEmpty()) {
            informixServer = hasUrlParameter(extraParams, "INFORMIXSERVER") ? "" : defaultInformixServer(params.getHost());
        }
        String serverParam = informixServer.isEmpty() ? "" : "INFORMIXSERVER=" + informixServer;

        List<String> jdbcParams = new ArrayList<>();
        if (!serverParam.isEmpty()) {
            jdbcParams.add(serverParam);
        }
        if (!extraParams.isEmpty()) {
            jdbcParams.add(extraParams);
        }
        return "jdbc:informix-sqli://" + params.getHost() + ":" + params.getPort() + "/" + database + ":"
            + String.join(";", jdbcParams);
    }

    static String replaceDatabaseInConnectionString(String connectionString, String database) {
        String target = database == null ? "" : database.trim();
        if (connectionString == null || connectionString.isEmpty() || target.isEmpty()) {
            return connectionString == null ? "" : connectionString;
        }
        for (int i = 0; i < target.length(); i++) {
            char ch = target.charAt(i);
            if (ch == ':' || ch == ';' || ch == '/' || ch == '\\' || ch == '?' || ch == '#' || ch == '\r' || ch == '\n') {
                throw new IllegalArgumentException("Invalid Informix database name for JDBC URL: " + target);
            }
        }
        int schemeEnd = connectionString.indexOf("://");
        if (schemeEnd < 0) {
            return connectionString;
        }
        int authorityStart = schemeEnd + 3;
        int databaseStart = connectionString.indexOf('/', authorityStart);
        if (databaseStart >= 0) {
            int suffixStart = connectionString.length();
            for (int i = databaseStart + 1; i < connectionString.length(); i++) {
                char ch = connectionString.charAt(i);
                if (ch == ':' || ch == ';' || ch == '?' || ch == '#') {
                    suffixStart = i;
                    break;
                }
            }
            return connectionString.substring(0, databaseStart + 1) + target + connectionString.substring(suffixStart);
        }
        int i = authorityStart;
        if (i < connectionString.length() && connectionString.charAt(i) == '[') {
            int closeBracket = connectionString.indexOf(']', i + 1);
            i = closeBracket >= 0 ? closeBracket + 1 : connectionString.length();
        } else {
            while (i < connectionString.length()) {
                char ch = connectionString.charAt(i);
                if (ch == ':' || ch == ';' || ch == '?' || ch == '#') {
                    break;
                }
                i++;
            }
        }
        if (i < connectionString.length() && connectionString.charAt(i) == ':') {
            int portStart = i + 1;
            int portEnd = portStart;
            while (portEnd < connectionString.length() && Character.isDigit(connectionString.charAt(portEnd))) {
                portEnd++;
            }
            if (portEnd > portStart && (portEnd == connectionString.length()
                || connectionString.charAt(portEnd) == ':' || connectionString.charAt(portEnd) == ';'
                || connectionString.charAt(portEnd) == '?' || connectionString.charAt(portEnd) == '#')) {
                i = portEnd;
            }
        }
        return connectionString.substring(0, i) + "/" + target + connectionString.substring(i);
    }

    private static String defaultInformixServer(String host) {
        return isIpAddress(host) ? "informix" : host;
    }

    private static boolean isIpAddress(String host) {
        return host.matches("\\d{1,3}(\\.\\d{1,3}){3}") || host.contains(":");
    }

    /**
     * Map Informix coltype integer codes to type names.
     * See Informix documentation for coltype values.
     */
    public static String mapColType(int coltype) {
        int baseType = coltype % 256;
        return switch (baseType) {
            case 0 -> "CHAR";
            case 1 -> "SMALLINT";
            case 2 -> "INTEGER";
            case 3 -> "FLOAT";
            case 4 -> "SMALLFLOAT";
            case 5 -> "DECIMAL";
            case 6 -> "SERIAL";
            case 7 -> "DATE";
            case 8 -> "MONEY";
            case 9 -> "NULL";
            case 10 -> "DATETIME";
            case 11 -> "BYTE";
            case 12 -> "TEXT";
            case 13 -> "VARCHAR";
            case 14 -> "INTERVAL";
            case 15 -> "NCHAR";
            case 16 -> "NVARCHAR";
            case 17 -> "INT8";
            case 18 -> "SERIAL8";
            case 19 -> "SET";
            case 20 -> "MULTISET";
            case 21 -> "LIST";
            case 22 -> "ROW";
            case 23 -> "COLLECTION";
            case 40 -> "LVARCHAR";
            case 41 -> "BOOLEAN";
            case 43, 52 -> "BIGINT";
            case 44, 53 -> "BIGSERIAL";
            default -> "UNKNOWN(" + baseType + ")";
        };
    }

    /** DECIMAL and MONEY store precision * 256 + scale in collength. */
    static Integer numericPrecision(int coltype, int length) {
        return isDecimal(coltype) ? (Integer) ((length >> 8) & 0xff) : null;
    }

    /** Scale 255 marks a floating-point DECIMAL(p), which was declared without a scale. */
    static Integer numericScale(int coltype, int length) {
        int scale = length & 0xff;
        return isDecimal(coltype) && scale != 255 ? (Integer) scale : null;
    }

    /** VARCHAR and NVARCHAR store reserved space * 256 + maximum size in collength. */
    static Integer characterMaximumLength(int coltype, int length) {
        return switch (coltype % 256) {
            case 0, 15, 40 -> length;
            case 13, 16 -> length & 0xff;
            default -> null;
        };
    }

    private static boolean isDecimal(int coltype) {
        int baseType = coltype % 256;
        return baseType == 5 || baseType == 8;
    }

    public static Set<Integer> primaryKeyColumnNumbers(List<Integer> parts) {
        Set<Integer> result = new HashSet<>();
        for (Integer part : parts) {
            if (part == null) {
                continue;
            }
            int value = Math.abs(part);
            if (value > 0) {
                result.add(value);
            }
        }
        return result;
    }

    public static String databaseCatalogSql() {
        return "SELECT name FROM sysmaster:sysdatabases ORDER BY name";
    }

    @Override
    protected Connection openConnection(ConnectParams params) throws SQLException {
        sanitizeNonAsciiUserDir();
        String cacheKey = localeCacheKey(params);
        String cachedLocale = resolvedLocaleByDatabase.get(cacheKey);
        ConnectParams initialParams = cachedLocale == null ? params : withLocaleOverride(params, cachedLocale);
        String initialUrl = jdbcUrl(initialParams);
        try {
            return connectionOpener.open(initialUrl, initialParams);
        } catch (SQLException error) {
            if (!isDatabaseLocaleMismatch(error)) {
                throw wrapConnectionFailure(initialUrl, error);
            }
            if (cachedLocale != null) {
                resolvedLocaleByDatabase.remove(cacheKey, cachedLocale);
            }
            return retryWithResolvedDatabaseLocale(params, cacheKey, initialUrl, cachedLocale != null, error);
        }
    }

    private Connection retryWithResolvedDatabaseLocale(
        ConnectParams params,
        String cacheKey,
        String failedUrl,
        boolean usedCachedLocale,
        SQLException originalError
    ) throws SQLException {
        String database = effectiveDatabase(params);
        String candidateLocale = "sysmaster".equalsIgnoreCase(database) ? "" : probeDatabaseLocale(params, database);
        List<String> candidates = new ArrayList<>();
        if (!candidateLocale.isEmpty()) {
            candidates.add(candidateLocale);
        }
        if (usedCachedLocale) {
            candidates.add(""); // Retry the configured URL without a stale override.
        }
        if (!hasExplicitLocaleParams(params)) {
            candidates.add(DEFAULT_UTF8_LOCALE);
        }

        Set<String> attemptedUrls = new java.util.TreeSet<>(String.CASE_INSENSITIVE_ORDER);
        attemptedUrls.add(failedUrl);
        for (String locale : candidates) {
            ConnectParams retryParams = locale.isEmpty() ? params : withLocaleOverride(params, locale);
            String retryUrl = jdbcUrl(retryParams);
            if (!attemptedUrls.add(retryUrl)) {
                continue;
            }
            try {
                Connection connection = connectionOpener.open(retryUrl, retryParams);
                if (!locale.isEmpty()) {
                    resolvedLocaleByDatabase.put(cacheKey, locale);
                }
                return connection;
            } catch (SQLException retryError) {
                if (!isDatabaseLocaleMismatch(retryError)) {
                    throw wrapConnectionFailure(retryUrl, retryError);
                }
                if (retryError != originalError) {
                    originalError.addSuppressed(retryError);
                }
            }
        }

        throw wrapConnectionFailure(failedUrl, originalError);
    }

    private String probeDatabaseLocale(ConnectParams params, String database) {
        ConnectParams defaultProbe = probeParamsForSysmaster(params);
        try (Connection connection = openSysmasterProbeConnection(defaultProbe);
             PreparedStatement stmt = connection.prepareStatement(
                 "SELECT dbs_collate FROM sysmaster:sysdbslocale WHERE LOWER(dbs_dbsname) = ?")) {
            stmt.setString(1, database.toLowerCase(Locale.ROOT));
            try (ResultSet rs = stmt.executeQuery()) {
                if (rs.next()) {
                    String collate = normalizeOwner(rs.getString(1));
                    return isSafeDatabaseLocale(collate) ? collate : "";
                }
            }
        } catch (Exception ignored) {
            // Fall through when sysmaster catalog is unreachable or restricted.
        }
        return "";
    }

    private Connection openSysmasterProbeConnection(ConnectParams defaultProbe) throws SQLException {
        String probeUrl = jdbcUrl(defaultProbe);
        try {
            return connectionOpener.open(probeUrl, defaultProbe);
        } catch (SQLException error) {
            if (!isDatabaseLocaleMismatch(error)) {
                throw error;
            }
            ConnectParams utf8Probe = withLocaleOverride(defaultProbe, DEFAULT_UTF8_LOCALE);
            return connectionOpener.open(jdbcUrl(utf8Probe), utf8Probe);
        }
    }

    static boolean isDatabaseLocaleMismatch(Throwable error) {
        Set<Throwable> visited = Collections.newSetFromMap(new java.util.IdentityHashMap<>());
        Throwable current = error;
        while (current != null && visited.add(current)) {
            if (current instanceof SQLException sqlError) {
                for (SQLException next = sqlError; next != null; next = next.getNextException()) {
                    if (next.getErrorCode() == DATABASE_LOCALE_MISMATCH_ERROR_CODE) {
                        return true;
                    }
                    if (!visited.add(next) && next != sqlError) {
                        break;
                    }
                }
            }
            current = current.getCause();
        }
        return false;
    }

    static String overrideLocaleParams(String rawUrlParams, String locale) {
        String normalizedLocale = normalizeOwner(locale);
        String original = rawUrlParams == null ? "" : rawUrlParams;
        if (!isSafeDatabaseLocale(normalizedLocale)) {
            return original;
        }
        String extraParams = normalizeUrlParams(rawUrlParams);
        List<String> segments = new ArrayList<>();
        boolean replacedClient = false;
        boolean replacedDb = false;
        if (!extraParams.isEmpty()) {
            for (String segment : extraParams.split(";")) {
                String trimmed = segment.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                String key = urlParameterKey(trimmed);
                if ("CLIENT_LOCALE".equalsIgnoreCase(key)) {
                    if (!replacedClient) {
                        segments.add("CLIENT_LOCALE=" + normalizedLocale);
                        replacedClient = true;
                    }
                } else if ("DB_LOCALE".equalsIgnoreCase(key)) {
                    if (!replacedDb) {
                        segments.add("DB_LOCALE=" + normalizedLocale);
                        replacedDb = true;
                    }
                } else {
                    segments.add(trimmed);
                }
            }
        }
        if (!replacedClient) {
            segments.add("CLIENT_LOCALE=" + normalizedLocale);
        }
        if (!replacedDb) {
            segments.add("DB_LOCALE=" + normalizedLocale);
        }
        return String.join(";", segments);
    }

    static String stripLocaleParams(String rawUrlParams) {
        String extraParams = normalizeUrlParams(rawUrlParams);
        if (extraParams.isEmpty()) {
            return "";
        }
        List<String> segments = new ArrayList<>();
        for (String segment : extraParams.split(";")) {
            String trimmed = segment.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            String key = urlParameterKey(trimmed);
            if (!"CLIENT_LOCALE".equalsIgnoreCase(key) && !"DB_LOCALE".equalsIgnoreCase(key)) {
                segments.add(trimmed);
            }
        }
        return String.join(";", segments);
    }

    private static boolean isSafeDatabaseLocale(String locale) {
        return locale != null && SAFE_DATABASE_LOCALE.matcher(locale).matches();
    }

    // 自定义地址的属性属于 URL 本身，探测和重试必须改写驱动实际读取的属性段。
    private static String connectionOptions(ConnectParams params) {
        String url = params.getConnection_string();
        if (url == null || url.isBlank()) {
            return normalizeUrlParams(params.getUrl_params());
        }
        String routed = replaceDatabaseInConnectionString(url.trim(), effectiveDatabase(params));
        int slash = routed.indexOf('/', routed.indexOf("://") + 3);
        if (slash < 0) {
            return "";
        }
        return normalizeUrlParams(routed.substring(slash + 1 + effectiveDatabase(params).length()));
    }

    private static boolean hasExplicitLocaleParams(ConnectParams params) {
        String extraParams = connectionOptions(params);
        return hasUrlParameter(extraParams, "DB_LOCALE") || hasUrlParameter(extraParams, "CLIENT_LOCALE");
    }

    private static ConnectParams withLocaleOverride(ConnectParams params, String locale) {
        return copyConnectParams(params, params.getDatabase(), overrideLocaleParams(connectionOptions(params), locale));
    }

    private static ConnectParams probeParamsForSysmaster(ConnectParams params) {
        String stripped = stripLocaleParams(connectionOptions(params));
        String urlParams = stripped;
        if (!hasUrlParameter(stripped, "LOGINTIMEOUT") && !hasUrlParameter(stripped, "INFORMIXCONTIME")) {
            urlParams = stripped.isEmpty()
                ? "LOGINTIMEOUT=" + LOCALE_PROBE_LOGIN_TIMEOUT_SECS
                : stripped + ";LOGINTIMEOUT=" + LOCALE_PROBE_LOGIN_TIMEOUT_SECS;
        }
        return copyConnectParams(params, "sysmaster", urlParams);
    }

    private static ConnectParams copyConnectParams(ConnectParams params, String database, String urlParams) {
        String custom = params.getConnection_string();
        if (custom != null && !custom.isBlank()) {
            String target = database == null || database.isBlank() ? effectiveDatabase(params) : database.trim();
            String routed = replaceDatabaseInConnectionString(custom.trim(), target);
            int slash = routed.indexOf('/', routed.indexOf("://") + 3);
            if (slash >= 0) {
                custom = routed.substring(0, slash + 1 + target.length()) + ":" + urlParams;
            }
        }
        ConnectParams copy = new ConnectParams(
            params.getHost(),
            params.getPort(),
            database,
            params.getUsername(),
            params.getPassword(),
            urlParams,
            custom,
            params.isMysql_compat_mode(),
            params.getJdbc_driver_class(),
            params.getJdbc_driver_paths()
        );
        copy.setPort_explicit(params.isPort_explicit());
        copy.setSsl(params.isSsl());
        copy.setCa_cert_path(params.getCa_cert_path());
        copy.setClient_cert_path(params.getClient_cert_path());
        copy.setClient_key_path(params.getClient_key_path());
        copy.setGbase_server(params.getGbase_server());
        copy.setInformix_server(params.getInformix_server());
        copy.setSessionRole(params.getSessionRole());
        copy.setDriver_profile(params.getDriver_profile());
        copy.setInit_batches(params.getInit_batches());
        return copy;
    }

    private static String localeCacheKey(ConnectParams params) {
        String extraParams = connectionOptions(params);
        String server = normalizeOwner(params.getInformix_server());
        if (server.isEmpty()) {
            server = hasUrlParameter(extraParams, "INFORMIXSERVER") ? "" : defaultInformixServer(params.getHost());
        }
        return params.getHost() + "|" + params.getPort() + "|" + server
            + "|" + effectiveDatabase(params).toLowerCase(Locale.ROOT)
            + "|" + extraParams;
    }

    private static String effectiveDatabase(ConnectParams params) {
        String rawDatabase = params.getDatabase();
        if (rawDatabase != null && !rawDatabase.isBlank()) {
            return rawDatabase.trim();
        }
        String custom = params.getConnection_string();
        if (custom != null && custom.contains("://")) {
            int slash = custom.indexOf('/', custom.indexOf("://") + 3);
            if (slash >= 0) {
                String name = custom.substring(slash + 1).split("[:;?#]", 2)[0].trim();
                if (!name.isEmpty()) {
                    return name;
                }
            }
        }
        return "sysmaster";
    }

    private static String normalizeUrlParams(String rawUrlParams) {
        return rawUrlParams == null ? "" : trimEnd(trimStart(rawUrlParams.trim(), ':', ';'), ';');
    }

    private static String urlParameterKey(String segment) {
        int separator = segment.indexOf('=');
        return separator < 0 ? "" : segment.substring(0, separator).trim();
    }

    private static SQLException wrapConnectionFailure(String url, SQLException error) {
        return new SQLException(
            "Informix connection failed.\nURL: " + url.replaceAll("//[^@]+@", "//***@") + "\nError: " + error.getMessage(),
            error.getSQLState(),
            error.getErrorCode(),
            error
        );
    }

    /**
     * Informix JDBC encodes {@code System.getProperty("user.dir")} with strict ISO-8859-1 during
     * ASF handshake ({@code Connection.encodeEnvPInfo}), failing with -23103 before any bytes hit
     * the wire when the agent directory contains non-ISO-8859-1 characters (e.g. CJK Windows user
     * profiles), and emitting raw Latin-1 bytes into UTF-8 sessions for 0x80-0xFF paths. Replacing
     * non-ASCII {@code user.dir} with {@code "."} after JVM boot keeps {@code new File(".")}
     * pointing at the real OS working directory while keeping the handshake payload pure ASCII.
     */
    static void sanitizeNonAsciiUserDir() {
        String userDir = System.getProperty("user.dir");
        if (userDir != null && !isAscii(userDir)) {
            System.setProperty("user.dir", ".");
        }
    }

    private static boolean isAscii(String value) {
        for (int index = 0; index < value.length(); index++) {
            if (value.charAt(index) > 0x7F) {
                return false;
            }
        }
        return true;
    }

    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery(databaseCatalogSql())) {
                while (rs.next()) {
                    result.add(new DatabaseInfo(rs.getString(1).trim()));
                }
            }
            return result;
        });
    }

    @Override
    public List<String> listSchemas() {
        return unchecked(() -> {
            List<String> catalogOwners = new ArrayList<>();
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery(schemaCatalogSql())) {
                while (rs.next()) {
                    String owner = normalizeOwner(rs.getString(1));
                    if (!owner.isEmpty()) {
                        catalogOwners.add(owner);
                    }
                }
            }
            return normalizeSchemaOwners(catalogOwners);
        });
    }

    static String schemaCatalogSql() {
        // Informix schemas are object owners. Include routine-only owners because
        // the same sidebar node also exposes procedures and functions.
        return "SELECT owner FROM systables WHERE tabid >= 100 AND owner IS NOT NULL "
                + "UNION SELECT owner FROM sysprocedures WHERE owner IS NOT NULL ORDER BY owner";
    }

    static List<String> normalizeSchemaOwners(List<String> catalogOwners) {
        Set<String> owners = new LinkedHashSet<>();
        for (String owner : catalogOwners) {
            String normalized = normalizeOwner(owner);
            if (!normalized.isEmpty()) {
                owners.add(normalized);
            }
        }
        return new ArrayList<>(owners);
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return unchecked(() -> {
            List<TableInfo> result = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            StringBuilder sql = new StringBuilder("""
                SELECT tabname,
                    CASE tabtype WHEN 'T' THEN 'TABLE' WHEN 'V' THEN 'VIEW' ELSE tabtype END
                FROM systables
                WHERE tabid >= 100
                """.stripIndent().trim());
            appendOwnerPredicate(sql, args, "owner", schema);
            sql.append(" ORDER BY tabname");
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString(1).trim(), rs.getString(2).trim(), null));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        if (isUnconstrained(normalized)) {
            return listTables(schema);
        }
        if (!normalized.includesTableLikeTypes()) {
            return List.of();
        }
        try {
            return queryConstrainedTables(schema, normalized);
        } catch (RuntimeException e) {
            return normalized.filterTables(listTables(schema));
        }
    }

    private List<TableInfo> queryConstrainedTables(String schema, MetadataListConstraints constraints) {
        return unchecked(() -> {
            List<TableInfo> result = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            StringBuilder sql = new StringBuilder("SELECT ");
            MetadataSqlSupport.appendLiteralSkipFirst(sql, constraints);
            sql.append("tabname, CASE tabtype WHEN 'T' THEN 'TABLE' WHEN 'V' THEN 'VIEW' ELSE tabtype END ")
                .append("FROM systables WHERE tabid >= 100");
            appendInformixTableTypePredicate(sql, constraints);
            appendOwnerPredicate(sql, args, "owner", schema);
            MetadataSqlSupport.appendNameFilter(sql, args, "tabname", constraints);
            sql.append(" ORDER BY tabname");
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString(1).trim(), rs.getString(2).trim(), null));
                    }
                }
            }
            return constraints.withoutPaging().filterTables(result);
        });
    }

    @Override
    public List<ObjectInfo> listObjects(String schema) {
        return unchecked(() -> {
            List<ObjectInfo> result = new ArrayList<>();
            for (TableInfo table : listTables(schema)) {
                result.add(new ObjectInfo(table.getName(), table.getTable_type(), schema, table.getComment(), table.getValid()));
            }

            appendRoutineObjects(result, schema, "f", "FUNCTION");
            appendRoutineObjects(result, schema, "t", "PROCEDURE");
            return result;
        });
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        if (isUnconstrained(normalized)) {
            return listObjects(schema);
        }
        if (!includesSupportedObjects(normalized)) {
            return List.of();
        }
        try {
            return queryConstrainedObjects(schema, normalized);
        } catch (RuntimeException e) {
            return normalized.filterObjects(listObjects(schema));
        }
    }

    private List<ObjectInfo> queryConstrainedObjects(String schema, MetadataListConstraints constraints) {
        return unchecked(() -> {
            List<ObjectInfo> result = new ArrayList<>();
            List<String> branches = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            if (constraints.includesTableLikeTypes()) {
                StringBuilder tableSql = new StringBuilder("SELECT tabname AS object_name, CASE tabtype WHEN 'T' THEN 'TABLE' WHEN 'V' THEN 'VIEW' ELSE tabtype END AS object_type, 0 AS object_order FROM systables WHERE tabid >= 100");
                appendInformixTableTypePredicate(tableSql, constraints);
                appendOwnerPredicate(tableSql, args, "owner", schema);
                MetadataSqlSupport.appendNameFilter(tableSql, args, "tabname", constraints);
                branches.add(tableSql.toString());
            }
            if (constraints.objectTypeAllowed("FUNCTION")) {
                StringBuilder functionSql = new StringBuilder("SELECT procname AS object_name, 'FUNCTION' AS object_type, 1 AS object_order FROM sysprocedures WHERE isproc = 'f'");
                appendRoutineOwnerPredicate(functionSql, args, schema);
                MetadataSqlSupport.appendNameFilter(functionSql, args, "procname", constraints);
                branches.add(functionSql.toString());
            }
            if (constraints.objectTypeAllowed("PROCEDURE")) {
                StringBuilder procedureSql = new StringBuilder("SELECT procname AS object_name, 'PROCEDURE' AS object_type, 2 AS object_order FROM sysprocedures WHERE isproc = 't'");
                appendRoutineOwnerPredicate(procedureSql, args, schema);
                MetadataSqlSupport.appendNameFilter(procedureSql, args, "procname", constraints);
                branches.add(procedureSql.toString());
            }
            if (branches.isEmpty()) {
                return List.of();
            }
            StringBuilder sql = new StringBuilder("SELECT ");
            MetadataSqlSupport.appendLiteralSkipFirst(sql, constraints);
            sql.append("object_name, object_type FROM (")
                .append(String.join(" UNION ALL ", branches))
                .append(") metadata_objects ORDER BY object_order, object_name");
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString(1).trim(), rs.getString(2).trim(), schema, null));
                    }
                }
            }
            return constraints.withoutPaging().filterObjects(result);
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        return unchecked(() -> {
            List<Object> args = new ArrayList<>();
            args.add(name);
            StringBuilder sql = new StringBuilder("""
                SELECT b.data FROM sysprocbody b
                JOIN sysprocedures p ON b.procid = p.procid
                WHERE p.procname = ? AND b.datakey = 'T'
                """.stripIndent().trim());
            appendOwnerPredicate(sql, args, "p.owner", schema);
            sql.append(" ORDER BY b.seqno");
            StringBuilder sb = new StringBuilder();
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String value = rs.getString(1);
                        sb.append(value == null ? "" : value);
                    }
                }
            }
            return new ObjectSource(name, objectType, schema, sb.toString());
        });
    }

    @Override
    protected boolean moneyTakesPrecision() {
        return true;
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return unchecked(() -> {
            Connection conn = requireConnected();
            Set<Integer> primaryKeyColumns = getPrimaryKeyColumnNumbers(conn, schema, table);
            List<ColumnInfo> result = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            args.add(table);
            StringBuilder sql = new StringBuilder("""
                SELECT c.colname, c.coltype, c.colno, c.collength
                FROM syscolumns c
                JOIN systables t ON t.tabid = c.tabid
                WHERE t.tabname = ?
                """.stripIndent().trim());
            appendOwnerPredicate(sql, args, "t.owner", schema);
            sql.append(" ORDER BY c.colno");
            try (PreparedStatement stmt = conn.prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String colname = rs.getString(1).trim();
                        int coltype = rs.getInt(2);
                        int length = rs.getInt(4);
                        result.add(new ColumnInfo(
                            colname,
                            mapColType(coltype),
                            (coltype & 256) == 0,
                            null,
                            primaryKeyColumns.contains(rs.getInt(3)),
                            null,
                            null,
                            numericPrecision(coltype, length),
                            numericScale(coltype, length),
                            characterMaximumLength(coltype, length)
                        ));
                    }
                }
            }
            return result;
        });
    }

    private Set<Integer> getPrimaryKeyColumnNumbers(Connection conn, String schema, String table) throws Exception {
        List<Object> args = new ArrayList<>();
        args.add(table);
        StringBuilder sql = new StringBuilder("""
            SELECT i.part1, i.part2, i.part3, i.part4, i.part5, i.part6, i.part7, i.part8,
                   i.part9, i.part10, i.part11, i.part12, i.part13, i.part14, i.part15, i.part16
            FROM sysconstraints c
            JOIN sysindexes i ON i.idxname = c.idxname AND i.tabid = c.tabid
            JOIN systables t ON t.tabid = c.tabid
            WHERE t.tabname = ? AND c.constrtype = 'P'
            """.stripIndent().trim());
        appendOwnerPredicate(sql, args, "t.owner", schema);

        try (PreparedStatement stmt = conn.prepareStatement(sql.toString())) {
            MetadataSqlSupport.bind(stmt, args);
            try (ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) {
                    return Collections.emptySet();
                }
                List<Integer> parts = new ArrayList<>();
                for (int index = 1; index <= 16; index++) {
                    int value = rs.getInt(index);
                    parts.add(rs.wasNull() ? null : value);
                }
                return primaryKeyColumnNumbers(parts);
            }
        }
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
        return unchecked(() -> {
            List<TriggerInfo> result = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            args.add(table);
            StringBuilder sql = new StringBuilder("""
                SELECT t.trigname, t.event, 'TRIGGER'
                FROM systriggers t
                JOIN systables s ON t.tabid = s.tabid
                WHERE s.tabname = ?
                """.stripIndent().trim());
            appendOwnerPredicate(sql, args, "s.owner", schema);
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TriggerInfo(rs.getString(1).trim(), rs.getString(2).trim(), rs.getString(3).trim()));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        String normalizedSql = switch (trimEnd(sql.trim(), ';').toUpperCase(Locale.ROOT)) {
            case "BEGIN WORK" -> "BEGIN";
            case "COMMIT WORK" -> "COMMIT";
            case "ROLLBACK WORK" -> "ROLLBACK";
            default -> sql;
        };
        return JdbcExecutor.current().execute(
            requireConnected(),
            normalizedSql,
            schema,
            this::setSchemaSQL,
            options.getMaxRows(),
            options.getFetchSize(),
            options.getTimeoutSecs(),
            this::resultValue
        );
    }

    @Override
    public String setSchemaSQL(String schema) {
        return "";
    }

    @Override
    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        return unchecked(() -> {
            Object value = rs.getObject(index);
            return rs.wasNull() ? null : value == null ? null : value.toString();
        });
    }

    private static boolean isUnconstrained(MetadataListConstraints constraints) {
        return !constraints.hasFilter() && !constraints.hasLimit() && !constraints.hasOffset() && !constraints.hasObjectTypes();
    }

    private static boolean includesSupportedObjects(MetadataListConstraints constraints) {
        return constraints.includesTableLikeTypes()
            || constraints.objectTypeAllowed("PROCEDURE")
            || constraints.objectTypeAllowed("FUNCTION");
    }

    private void appendRoutineObjects(List<ObjectInfo> result, String schema, String routineKind, String objectType)
        throws Exception {
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder("SELECT procname FROM sysprocedures WHERE isproc = ?");
        args.add(routineKind);
        appendRoutineOwnerPredicate(sql, args, schema);
        sql.append(" ORDER BY procname");
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
            MetadataSqlSupport.bind(stmt, args);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    result.add(new ObjectInfo(rs.getString(1).trim(), objectType, schema, null));
                }
            }
        }
    }

    private void appendOwnerPredicate(StringBuilder sql, List<Object> args, String ownerColumn, String schema) {
        String owner = metadataOwner(schema);
        sql.append(" AND ").append(ownerColumn).append(" = ?");
        args.add(owner);
    }

    private void appendRoutineOwnerPredicate(StringBuilder sql, List<Object> args, String schema) {
        String owner = metadataOwner(schema);
        sql.append(" AND owner = ?");
        args.add(owner);
    }

    private String metadataOwner(String schema) {
        String owner = normalizeOwner(schema);
        if (!owner.isEmpty()) {
            return owner;
        }
        owner = normalizeOwner(loginOwner);
        if (!owner.isEmpty()) {
            return owner;
        }
        throw new IllegalStateException("Informix metadata owner is unavailable for an unqualified request");
    }

    private static String normalizeOwner(String schema) {
        return schema == null ? "" : schema.trim();
    }

    private static void appendInformixTableTypePredicate(StringBuilder sql, MetadataListConstraints constraints) {
        if (!constraints.hasObjectTypes()) {
            return;
        }
        List<String> types = new ArrayList<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            types.add("'T'");
        }
        if (constraints.tableTypeAllowed("VIEW")) {
            types.add("'V'");
        }
        if (types.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND tabtype IN (").append(String.join(", ", types)).append(")");
    }

    private static String trimStart(String value, char... chars) {
        int index = 0;
        while (index < value.length() && contains(chars, value.charAt(index))) {
            index++;
        }
        return value.substring(index);
    }

    private static String trimEnd(String value, char... chars) {
        int end = value.length();
        while (end > 0 && contains(chars, value.charAt(end - 1))) {
            end--;
        }
        return value.substring(0, end);
    }

    private static boolean contains(char[] chars, char value) {
        for (char candidate : chars) {
            if (candidate == value) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasUrlParameter(String urlParams, String parameterName) {
        for (String urlParam : urlParams.split(";")) {
            int separator = urlParam.indexOf('=');
            if (separator < 0) {
                continue;
            }
            String key = urlParam.substring(0, separator).trim();
            if (key.equalsIgnoreCase(parameterName)) {
                return true;
            }
        }
        return false;
    }

    public static void main(String[] args) {
        sanitizeNonAsciiUserDir();
        new MultiSessionJsonRpcServer(InformixAgent::new).run();
    }
}

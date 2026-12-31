package com.dbx.agent.goldendb;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.ExecuteQueryOptions;
import com.dbx.agent.ForeignKeyInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.JdbcIdentifiers;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataSqlSupport;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

public final class GoldendbAgent extends AbstractJdbcAgent {
    private volatile GoldendbDriverLoader.LoadedDriver externalDriver;

    @Override
    protected String driverClass() {
        return "com.mysql.cj.jdbc.Driver";
    }

    @Override
    protected String buildJdbcUrl(ConnectParams params) {
        return buildUrl(params);
    }

    @Override
    protected Driver connectionMetadataDriver(String jdbcUrl) throws Exception {
        GoldendbDriverLoader.LoadedDriver loaded = externalDriver;
        return loaded == null ? super.connectionMetadataDriver(jdbcUrl) : loaded.driver();
    }

    @Override
    protected void loadDriver(ConnectParams params) throws Exception {
        if (params.getJdbc_driver_paths() == null || params.getJdbc_driver_paths().isEmpty()) {
            externalDriver = null;
            super.loadDriver(params);
            return;
        }
        externalDriver = GoldendbDriverLoader.loadExternal(
            params.getJdbc_driver_paths(),
            params.getJdbc_driver_class()
        );
    }

    @Override
    protected String loadedDriverIdentity() {
        GoldendbDriverLoader.LoadedDriver loaded = externalDriver;
        return loaded == null ? null : loaded.identity();
    }

    @Override
    protected Connection openConnection(ConnectParams params) throws Exception {
        GoldendbDriverLoader.LoadedDriver loaded = externalDriver;
        if (loaded == null) {
            return super.openConnection(params);
        }
        String url = buildUrl(params);
        Connection opened = loaded.driver().connect(url, buildConnectionProperties(params));
        if (opened == null) {
            throw new SQLException("Selected GoldenDB JDBC driver does not accept URL: " + url);
        }
        return opened;
    }

    /**
     * GoldenDB 8.9 access nodes reject the MySQL COM_PING command with
     * `ERR 10004 (HY000): Parametric information is abnormal`, so
     * `Connection.isValid()` always fails. HikariCP validates every physical
     * connection with `isValid()` when the agent declares no validation query,
     * which makes the pool retry until the connection attempt times out.
     * Validate with a statement instead, the same way the Dameng, Transwarp and
     * SQL Server legacy agents do.
     */
    @Override
    protected String connectionValidationQuery() {
        return "SELECT 1";
    }

    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery("SHOW DATABASES")) {
                while (rs.next()) {
                    result.add(new DatabaseInfo(rs.getString(1)));
                }
            }
            return result;
        });
    }

    @Override
    public List<String> listSchemas() {
        List<String> result = new ArrayList<>();
        for (DatabaseInfo database : listDatabases()) {
            result.add(database.getName());
        }
        return result;
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return unchecked(() -> {
            List<TableInfo> result = new ArrayList<>();
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                "SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME"
            )) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String tableType = rs.getString("TABLE_TYPE");
                        if ("BASE TABLE".equals(tableType)) {
                            tableType = "TABLE";
                        }
                        result.add(new TableInfo(rs.getString("TABLE_NAME"), tableType, emptyToNull(rs.getString("TABLE_COMMENT"))));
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
            StringBuilder sql = new StringBuilder("SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?");
            args.add(schema);
            appendInformationSchemaTableTypePredicate(sql, args, constraints);
            MetadataSqlSupport.appendNameFilter(sql, args, "TABLE_NAME", constraints);
            sql.append(" ORDER BY TABLE_NAME");
            MetadataSqlSupport.appendLiteralLimitOffset(sql, constraints);
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString("TABLE_NAME"), normalizeTableType(rs.getString("TABLE_TYPE")), emptyToNull(rs.getString("TABLE_COMMENT"))));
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

            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                "SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME"
            )) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString(1), rs.getString(2), schema, null));
                    }
                }
            }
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
                StringBuilder tableSql = new StringBuilder("SELECT TABLE_NAME AS OBJECT_NAME, TABLE_TYPE AS OBJECT_TYPE, TABLE_COMMENT AS OBJECT_COMMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?");
                args.add(schema);
                appendInformationSchemaTableTypePredicate(tableSql, args, constraints);
                MetadataSqlSupport.appendNameFilter(tableSql, args, "TABLE_NAME", constraints);
                branches.add(tableSql.toString());
            }
            if (constraints.objectTypeAllowed("PROCEDURE") || constraints.objectTypeAllowed("FUNCTION")) {
                StringBuilder routineSql = new StringBuilder("SELECT ROUTINE_NAME AS OBJECT_NAME, ROUTINE_TYPE AS OBJECT_TYPE, NULL AS OBJECT_COMMENT FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?");
                args.add(schema);
                appendRoutineTypePredicate(routineSql, args, constraints);
                MetadataSqlSupport.appendNameFilter(routineSql, args, "ROUTINE_NAME", constraints);
                branches.add(routineSql.toString());
            }
            if (branches.isEmpty()) {
                return List.of();
            }
            StringBuilder sql = new StringBuilder("SELECT OBJECT_NAME, OBJECT_TYPE, OBJECT_COMMENT FROM (")
                .append(String.join(" UNION ALL ", branches))
                .append(") metadata_objects ORDER BY CASE OBJECT_TYPE WHEN 'BASE TABLE' THEN 0 WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'PROCEDURE' THEN 2 WHEN 'FUNCTION' THEN 3 ELSE 9 END, OBJECT_NAME");
            MetadataSqlSupport.appendLiteralLimitOffset(sql, constraints);
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString("OBJECT_NAME"), normalizeTableType(rs.getString("OBJECT_TYPE")), schema, emptyToNull(rs.getString("OBJECT_COMMENT"))));
                    }
                }
            }
            return constraints.withoutPaging().filterObjects(result);
        });
    }

    @Override
    public String getTableDdl(String schema, String table) {
        return unchecked(() -> {
            String qualifiedTable = JdbcIdentifiers.INSTANCE.backtick(table);
            if (schema != null && !schema.isBlank()) {
                qualifiedTable = JdbcIdentifiers.INSTANCE.backtick(schema) + "." + qualifiedTable;
            }
            try (java.sql.Statement statement = requireConnected().createStatement();
                 ResultSet result = statement.executeQuery("SHOW CREATE TABLE " + qualifiedTable)) {
                if (result.next()) {
                    String ddl = result.getString(2);
                    if (ddl != null && !ddl.isBlank()) {
                        return ddl;
                    }
                }
                throw new IllegalStateException("DDL not found for " + qualifiedTable);
            }
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        return unchecked(() -> {
            String quotedName = JdbcIdentifiers.INSTANCE.backtick(name);
            String sql = switch (objectType.toUpperCase(Locale.ROOT)) {
                case "VIEW" -> "SHOW CREATE VIEW " + quotedName;
                case "PROCEDURE" -> "SHOW CREATE PROCEDURE " + quotedName;
                case "FUNCTION" -> "SHOW CREATE FUNCTION " + quotedName;
                default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
            };

            String source = "";
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery(sql)) {
                if (rs.next()) {
                    int sourceIndex = "VIEW".equals(objectType.toUpperCase(Locale.ROOT)) ? 2 : 3;
                    String value = rs.getString(sourceIndex);
                    source = value == null ? "" : value;
                }
            }
            return new ObjectSource(name, objectType, schema, source);
        });
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return unchecked(() -> {
            Set<String> primaryKeys = new HashSet<>();
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                """
                SELECT COLUMN_NAME
                FROM information_schema.KEY_COLUMN_USAGE
                WHERE TABLE_SCHEMA = ?
                    AND TABLE_NAME = ?
                    AND CONSTRAINT_NAME = 'PRIMARY'
                """
            )) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        primaryKeys.add(rs.getString("COLUMN_NAME"));
                    }
                }
            }

            List<ColumnInfo> result = new ArrayList<>();
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                """
                SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT,
                       NUMERIC_PRECISION, NUMERIC_SCALE, CHARACTER_MAXIMUM_LENGTH,
                       CHARACTER_SET_NAME, COLLATION_NAME
                FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
                ORDER BY ORDINAL_POSITION
                """
            )) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String columnName = rs.getString("COLUMN_NAME");
                        result.add(new ColumnInfo(
                            columnName,
                            rs.getString("COLUMN_TYPE"),
                            "YES".equals(rs.getString("IS_NULLABLE")),
                            rs.getString("COLUMN_DEFAULT"),
                            primaryKeys.contains(columnName),
                            rs.getString("EXTRA"),
                            emptyToNull(rs.getString("COLUMN_COMMENT")),
                            integerOrNull(rs, "NUMERIC_PRECISION"),
                            integerOrNull(rs, "NUMERIC_SCALE"),
                            numberToIntOrNull(rs, "CHARACTER_MAXIMUM_LENGTH"),
                            emptyToNull(rs.getString("CHARACTER_SET_NAME")),
                            emptyToNull(rs.getString("COLLATION_NAME"))
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<IndexInfo> listIndexes(String schema, String table) {
        return unchecked(() -> {
            Map<String, List<IndexColumn>> indexMap = new TreeMap<>();
            Map<String, Boolean> uniqueMap = new HashMap<>();
            Map<String, String> typeMap = new HashMap<>();
            String quotedTable = JdbcIdentifiers.INSTANCE.backtick(table);
            String quotedSchema = JdbcIdentifiers.INSTANCE.backtick(schema);

            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery("SHOW INDEX FROM " + quotedTable + " FROM " + quotedSchema)) {
                while (rs.next()) {
                    String indexName = rs.getString("Key_name");
                    String columnName = rs.getString("Column_name");
                    int seqInIndex = rs.getInt("Seq_in_index");
                    int nonUnique = rs.getInt("Non_unique");
                    String indexType = rs.getString("Index_type");

                    indexMap.computeIfAbsent(indexName, ignored -> new ArrayList<>())
                        .add(new IndexColumn(seqInIndex, columnName));
                    uniqueMap.put(indexName, nonUnique == 0);
                    typeMap.put(indexName, indexType);
                }
            }

            List<IndexInfo> result = new ArrayList<>();
            for (Map.Entry<String, List<IndexColumn>> entry : indexMap.entrySet()) {
                List<IndexColumn> columns = entry.getValue();
                columns.sort((left, right) -> Integer.compare(left.ordinal, right.ordinal));
                List<String> columnNames = new ArrayList<>();
                for (IndexColumn column : columns) {
                    columnNames.add(column.name);
                }

                String indexName = entry.getKey();
                result.add(new IndexInfo(
                    indexName,
                    columnNames,
                    Boolean.TRUE.equals(uniqueMap.get(indexName)),
                    "PRIMARY".equals(indexName),
                    null,
                    typeMap.get(indexName),
                    null,
                    null
                ));
            }
            return result;
        });
    }

    @Override
    public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
        return unchecked(() -> {
            List<ForeignKeyInfo> result = new ArrayList<>();
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                """
                SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
                FROM information_schema.KEY_COLUMN_USAGE
                WHERE TABLE_SCHEMA = ?
                    AND TABLE_NAME = ?
                    AND REFERENCED_TABLE_NAME IS NOT NULL
                ORDER BY CONSTRAINT_NAME
                """
            )) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ForeignKeyInfo(
                            rs.getString("CONSTRAINT_NAME"),
                            rs.getString("COLUMN_NAME"),
                            rs.getString("REFERENCED_TABLE_NAME"),
                            rs.getString("REFERENCED_COLUMN_NAME")
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<TriggerInfo> listTriggers(String schema, String table) {
        return unchecked(() -> {
            List<TriggerInfo> result = new ArrayList<>();
            try (java.sql.PreparedStatement stmt = requireConnected().prepareStatement(
                """
                SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING
                FROM information_schema.TRIGGERS
                WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
                ORDER BY TRIGGER_NAME
                """
            )) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TriggerInfo(
                            rs.getString("TRIGGER_NAME"),
                            rs.getString("EVENT_MANIPULATION"),
                            rs.getString("ACTION_TIMING")
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        return JdbcExecutor.current().execute(
            requireConnected(),
            sql,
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
        return "USE " + JdbcIdentifiers.INSTANCE.backtick(schema);
    }

    @Override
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
                case Types.BINARY:
                case Types.VARBINARY:
                case Types.LONGVARBINARY:
                case Types.BLOB:
                    value = JdbcExecutor.bytesToHex(rs.getBytes(index));
                    break;
                default:
                    value = rs.getString(index);
                    break;
            }
            return rs.wasNull() ? null : value;
        });
    }

    static String buildUrl(ConnectParams params) {
        String connectionString = params.getConnection_string() == null ? "" : params.getConnection_string().trim();
        if (!connectionString.isEmpty()
            && !connectionString.regionMatches(true, 0, "goldendb://", 0, "goldendb://".length())) {
            return appendMissingUrlParams(connectionString, params.getUrl_params());
        }
        String authority = formatAuthority(params.getHost(), params.getPort());
        String database = params.getDatabase() == null ? "" : params.getDatabase().trim();
        if (isCustomDriverParams(params)) {
            String scheme = authority.contains(",") ? "jdbc:goldendb:masterslave://" : "jdbc:goldendb://";
            String baseUrl = scheme + authority + (database.isEmpty() ? "" : "/" + database);
            return appendMissingUrlParams(baseUrl, params.getUrl_params());
        }
        String baseUrl = "jdbc:mysql://" + authority + "/" + database;
        return appendDefaultAndCustomParams(baseUrl, params.getUrl_params());
    }

    private static boolean isCustomDriverParams(ConnectParams params) {
        List<String> driverPaths = params.getJdbc_driver_paths();
        if (driverPaths != null) {
            for (String path : driverPaths) {
                if (path != null && !path.isBlank()) {
                    return true;
                }
            }
        }
        String profile = params.getDriver_profile();
        return profile != null && "goldendb-custom".equalsIgnoreCase(profile.trim());
    }

    private static String appendMissingUrlParams(String url, String rawUrlParams) {
        String cleaned = rawUrlParams == null ? "" : rawUrlParams.trim();
        while (cleaned.startsWith("?") || cleaned.startsWith("&")) {
            cleaned = cleaned.substring(1).trim();
        }
        if (cleaned.isEmpty()) {
            return url;
        }
        Set<String> existingKeys = new HashSet<>();
        int queryIdx = url.indexOf('?');
        if (queryIdx >= 0 && queryIdx + 1 < url.length()) {
            for (String part : url.substring(queryIdx + 1).split("&")) {
                String trimmed = part.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                int eq = trimmed.indexOf('=');
                String key = (eq >= 0 ? trimmed.substring(0, eq) : trimmed).trim();
                if (!key.isEmpty()) {
                    existingKeys.add(key.toLowerCase(Locale.ROOT));
                }
            }
        }
        List<String> additions = new ArrayList<>();
        for (String part : cleaned.split("&")) {
            String trimmed = part.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            int eq = trimmed.indexOf('=');
            String key = (eq >= 0 ? trimmed.substring(0, eq) : trimmed).trim();
            String normalizedKey = key.toLowerCase(Locale.ROOT);
            if (!normalizedKey.isEmpty() && !existingKeys.add(normalizedKey)) {
                continue;
            }
            additions.add(trimmed);
        }
        if (additions.isEmpty()) {
            return url;
        }
        String separator = queryIdx < 0 ? "?" : (url.endsWith("?") || url.endsWith("&") ? "" : "&");
        return url + separator + String.join("&", additions);
    }

    private static String formatAuthority(String rawHost, int defaultPort) {
        String host = rawHost == null ? "" : rawHost.trim();
        int port = defaultPort > 0 ? defaultPort : 3306;
        if (!host.contains(",")) {
            return formatSingleEndpoint(host.isEmpty() ? "127.0.0.1" : host, port);
        }
        String[] parts = host.split(",");
        List<String> endpoints = new ArrayList<>();
        for (String part : parts) {
            String trimmed = part.trim();
            if (!trimmed.isEmpty()) {
                endpoints.add(formatSingleEndpoint(trimmed, port));
            }
        }
        return endpoints.isEmpty() ? "127.0.0.1:" + port : String.join(",", endpoints);
    }

    private static String formatSingleEndpoint(String endpoint, int defaultPort) {
        if (endpoint.startsWith("[")) {
            int closingBracket = endpoint.indexOf(']');
            if (closingBracket > 0 && closingBracket + 1 < endpoint.length() && endpoint.charAt(closingBracket + 1) == ':') {
                return endpoint;
            }
            return endpoint + ":" + defaultPort;
        }
        int firstColon = endpoint.indexOf(':');
        int lastColon = endpoint.lastIndexOf(':');
        if (firstColon > 0 && firstColon == lastColon) {
            return endpoint;
        }
        if (firstColon != lastColon) {
            return "[" + endpoint + "]:" + defaultPort;
        }
        return endpoint + ":" + defaultPort;
    }

    private static String appendDefaultAndCustomParams(String baseUrl, String rawUrlParams) {
        String cleaned = rawUrlParams == null ? "" : rawUrlParams.trim();
        while (cleaned.startsWith("?") || cleaned.startsWith("&")) {
            cleaned = cleaned.substring(1).trim();
        }
        boolean hasUseSsl = false;
        boolean hasAllowPublicKeyRetrieval = false;
        List<String> customParts = new ArrayList<>();
        if (!cleaned.isEmpty()) {
            for (String part : cleaned.split("&")) {
                String trimmed = part.trim();
                if (trimmed.isEmpty()) {
                    continue;
                }
                int eq = trimmed.indexOf('=');
                String key = (eq >= 0 ? trimmed.substring(0, eq) : trimmed).trim();
                if (key.equalsIgnoreCase("useSSL")) {
                    hasUseSsl = true;
                } else if (key.equalsIgnoreCase("allowPublicKeyRetrieval")) {
                    hasAllowPublicKeyRetrieval = true;
                }
                customParts.add(trimmed);
            }
        }
        List<String> allParts = new ArrayList<>();
        if (!hasUseSsl) {
            allParts.add("useSSL=false");
        }
        if (!hasAllowPublicKeyRetrieval) {
            allParts.add("allowPublicKeyRetrieval=true");
        }
        allParts.addAll(customParts);
        return baseUrl + "?" + String.join("&", allParts);
    }

    private static boolean isUnconstrained(MetadataListConstraints constraints) {
        return !constraints.hasFilter() && !constraints.hasLimit() && !constraints.hasOffset() && !constraints.hasObjectTypes();
    }

    private static boolean includesSupportedObjects(MetadataListConstraints constraints) {
        return constraints.includesTableLikeTypes()
            || constraints.objectTypeAllowed("PROCEDURE")
            || constraints.objectTypeAllowed("FUNCTION");
    }

    private static void appendInformationSchemaTableTypePredicate(StringBuilder sql, List<Object> args, MetadataListConstraints constraints) {
        if (!constraints.hasObjectTypes()) {
            return;
        }
        List<String> types = new ArrayList<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            types.add("BASE TABLE");
        }
        if (constraints.tableTypeAllowed("VIEW")) {
            types.add("VIEW");
        }
        if (types.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND TABLE_TYPE IN (").append(MetadataSqlSupport.placeholders(types.size())).append(")");
        args.addAll(types);
    }

    private static void appendRoutineTypePredicate(StringBuilder sql, List<Object> args, MetadataListConstraints constraints) {
        if (!constraints.hasObjectTypes()) {
            return;
        }
        List<String> types = new ArrayList<>();
        if (constraints.objectTypeAllowed("PROCEDURE")) {
            types.add("PROCEDURE");
        }
        if (constraints.objectTypeAllowed("FUNCTION")) {
            types.add("FUNCTION");
        }
        if (types.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND ROUTINE_TYPE IN (").append(MetadataSqlSupport.placeholders(types.size())).append(")");
        args.addAll(types);
    }

    private static String normalizeTableType(String tableType) {
        return "BASE TABLE".equals(tableType) ? "TABLE" : tableType;
    }

    private static String emptyToNull(String value) {
        return value == null || value.isEmpty() ? null : value;
    }

    private static Integer integerOrNull(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value instanceof Integer ? (Integer) value : null;
    }

    private static Integer numberToIntOrNull(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value instanceof Number ? ((Number) value).intValue() : null;
    }

    private static final class IndexColumn {
        private final int ordinal;
        private final String name;

        private IndexColumn(int ordinal, String name) {
            this.ordinal = ordinal;
            this.name = name;
        }
    }

    public static void main(String[] args) {
        MultiSessionJsonRpcServer server = new MultiSessionJsonRpcServer(GoldendbAgent::new);
        // GoldenDB official JDBC drivers log connection and cluster events
        // (including background blacklist/failover threads) directly to System.out.
        // Redirect System.out to System.err after the server captures protocol stdout.
        System.setOut(System.err);
        server.run();
    }
}

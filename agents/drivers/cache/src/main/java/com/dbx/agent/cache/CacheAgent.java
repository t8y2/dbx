package com.dbx.agent.cache;

import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.StandardJdbcMetadata;
import com.dbx.agent.TableInfo;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

public final class CacheAgent extends ConfiguredJdbcAgent {
    public static final JdbcAgentProfile CACHE_PROFILE = new JdbcAgentProfile(
        "com.intersys.jdbc.CacheDriver",
        "jdbc:Cache://{host}:{port}/{database}",
        1972,
        true
    );

    private String configuredDatabase = "";

    public CacheAgent() {
        super(CACHE_PROFILE);
    }

    @Override
    protected void afterConnect(ConnectParams params, Connection connection) {
        super.afterConnect(params, connection);
        configuredDatabase = params.getDatabase();
    }

    @Override
    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        switch (sqlType) {
            case Types.BIGINT:
            case Types.INTEGER:
            case Types.SMALLINT:
            case Types.TINYINT:
                // Caché can expose values outside the Java primitive range
                // implied by its JDBC metadata. Preserve them without narrowing.
                return unchecked(() -> {
                    Object value = rs.getBigDecimal(index);
                    return rs.wasNull() ? null : value;
                });
            case Types.BIT:
            case Types.BOOLEAN:
                // Caché has no boolean type: %Boolean is stored as 1/0 and only
                // the JDBC driver turns it into a Java boolean, which would
                // surface as true/false in the grid. Report the stored 1/0.
                return unchecked(() -> {
                    int value = rs.getInt(index);
                    return rs.wasNull() ? null : value;
                });
            case Types.OTHER:
                return unchecked(() -> JdbcExecutor.normalizeResultValue(rs.getObject(index)));
            default:
                return super.resultValue(rs, index, sqlType);
        }
    }

    @Override
    public List<String> listSchemas() {
        return dedupeCaseInsensitiveSchemas(StandardJdbcMetadata.INSTANCE.listSchemas(requireConnection(), CACHE_PROFILE));
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return listTables(schema, MetadataListConstraints.NONE);
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        List<String> tableTypes = new ArrayList<>();
        for (String tableType : CACHE_PROFILE.getTableTypes()) {
            if (normalized.tableTypeAllowed(tableType)) {
                tableTypes.add(tableType);
            }
        }
        if (tableTypes.isEmpty()) {
            return Collections.emptyList();
        }
        return unchecked(() -> {
            Connection connection = requireConnection();
            try {
                return readTables(connection, schema, normalized, tableTypes);
            } catch (SQLException error) {
                if (!isInformationSchemaUnavailable(error)) {
                    throw error;
                }
                return StandardJdbcMetadata.INSTANCE.listTables(connection, CACHE_PROFILE, configuredDatabase, schema, normalized);
            }
        });
    }

    /**
     * Caché reports a missing INFORMATION_SCHEMA as "Table or View not found".
     * Older drivers leave {@link SQLException#getErrorCode()} at 0 and the
     * SQLSTATE empty, so the SQLCODE only shows up in the message:
     * {@code [SQLCODE: <-30>:<Table or View not found>] ... [%msg:<Table
     * 'INFORMATION_SCHEMA.TABLES' not found>]}. Match that text as well,
     * otherwise those servers surface the raw error instead of falling back to
     * plain JDBC metadata (#15090).
     */
    static boolean isInformationSchemaUnavailable(SQLException error) {
        if (error.getErrorCode() == -30 || "42S02".equals(error.getSQLState())) {
            return true;
        }
        String message = error.getMessage();
        if (message == null) {
            return false;
        }
        String normalized = message.toLowerCase(Locale.ROOT);
        return normalized.contains("sqlcode: <-30>")
            || normalized.contains("table or view not found")
            || (normalized.contains("information_schema") && normalized.contains("not found"));
    }

    private static List<TableInfo> readTables(
        Connection connection,
        String schema,
        MetadataListConstraints constraints,
        List<String> tableTypes
    ) throws SQLException {
        int offset = constraints.hasOffset() ? constraints.getOffset() : 0;
        int limit = constraints.hasLimit() ? constraints.getLimit() : Integer.MAX_VALUE;
        long fetchLimit = (long) offset + limit;
        StringBuilder sql = new StringBuilder("SELECT ");
        if (constraints.hasLimit() && !constraints.hasFilter() && fetchLimit <= Integer.MAX_VALUE) {
            sql.append("TOP ").append(fetchLimit).append(' ');
        }
        sql.append("TABLE_NAME, TABLE_TYPE, DESCRIPTION FROM INFORMATION_SCHEMA.TABLES WHERE ");
        if (!isBlank(schema)) {
            sql.append("TABLE_SCHEMA = ? AND ");
        }
        sql.append("TABLE_TYPE IN (").append(String.join(", ", Collections.nCopies(tableTypes.size(), "?")))
            .append(')');
        // 模糊模式按 UTF-16 单元插入通配符，遇到代理对时保留原有的本地匹配。
        boolean filterCandidates = constraints.hasFilter()
            && constraints.getFilter().chars().noneMatch(ch -> Character.isSurrogate((char) ch));
        if (filterCandidates) {
            sql.append(" AND (LOWER(TABLE_NAME) LIKE ? ESCAPE '~' OR LOWER(DESCRIPTION) LIKE ? ESCAPE '~')");
        }
        sql.append(" ORDER BY TABLE_NAME, TABLE_SCHEMA");

        List<TableInfo> tables = new ArrayList<>();
        try (PreparedStatement statement = connection.prepareStatement(sql.toString())) {
            int parameter = 1;
            if (!isBlank(schema)) {
                statement.setString(parameter++, schema.trim());
            }
            for (String tableType : tableTypes) {
                statement.setString(parameter++, tableType);
            }
            if (filterCandidates) {
                String pattern = constraints.fuzzyLikePattern('~');
                statement.setString(parameter++, pattern);
                statement.setString(parameter, pattern);
            }
            try (ResultSet result = statement.executeQuery()) {
                int skipped = 0;
                while (tables.size() < limit && result.next()) {
                    String name = result.getString("TABLE_NAME");
                    String comment = result.getString("DESCRIPTION");
                    if (!constraints.nameOrCommentMatches(name, comment)) {
                        continue;
                    }
                    if (skipped < offset) {
                        skipped++;
                        continue;
                    }
                    String tableType = result.getString("TABLE_TYPE");
                    tables.add(new TableInfo(name, "BASE TABLE".equalsIgnoreCase(tableType) ? "TABLE" : tableType, comment));
                }
            }
        }
        return tables;
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return cacheColumns(requireConnection(), getProfile(), configuredDatabase, schema, table);
    }

    static List<ColumnInfo> cacheColumns(Connection conn, JdbcAgentProfile profile, String configuredDatabase, String schema, String table) {
        List<ColumnInfo> columns;
        try {
            columns = informationSchemaColumns(conn, schema, table);
        } catch (Exception informationSchemaUnavailable) {
            // Caché releases before 2012.1 do not expose INFORMATION_SCHEMA;
            // plain JDBC metadata keeps those servers browsable.
            return StandardJdbcMetadata.INSTANCE.getColumns(conn, profile, configuredDatabase, schema, table);
        }
        if (!hasPrimaryKey(columns)) {
            markPrimaryKeys(columns, cachePrimaryKeys(conn, schema, table));
        }
        return columns;
    }

    static List<ColumnInfo> informationSchemaColumns(Connection conn, String schema, String table) {
        return unchecked(() -> {
            List<ColumnInfo> columns = new ArrayList<>();
            try (PreparedStatement stmt = conn.prepareStatement(columnSql(schema))) {
                int index = 1;
                if (!isBlank(schema)) {
                    stmt.setString(index++, schema.trim());
                }
                stmt.setString(index, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String name = rs.getString("COLUMN_NAME");
                        if (isBlank(name)) {
                            continue;
                        }
                        columns.add(new ColumnInfo(
                            name,
                            stringOrDefault(rs, "DATA_TYPE", "Unknown"),
                            !"NO".equalsIgnoreCase(stringOrNull(rs, "IS_NULLABLE")),
                            stringOrNull(rs, "COLUMN_DEFAULT"),
                            "YES".equalsIgnoreCase(stringOrNull(rs, "PRIMARY_KEY")),
                            null,
                            stringOrNull(rs, "DESCRIPTION"),
                            intOrNull(rs, "NUMERIC_PRECISION"),
                            intOrNull(rs, "NUMERIC_SCALE"),
                            intOrNull(rs, "CHARACTER_MAXIMUM_LENGTH")
                        ));
                    }
                }
            }
            return columns;
        });
    }

    static List<String> dedupeCaseInsensitiveSchemas(List<String> schemas) {
        Map<String, String> byNormalizedName = new LinkedHashMap<>();
        for (String schema : schemas) {
            if (schema == null || schema.trim().isEmpty()) {
                continue;
            }
            String name = schema.trim();
            byNormalizedName.putIfAbsent(name.toUpperCase(Locale.ROOT), name);
        }
        return new ArrayList<>(byNormalizedName.values());
    }

    private static Set<String> cachePrimaryKeys(Connection conn, String schema, String table) {
        Set<String> keys = jdbcPrimaryKeys(conn, schema, table);
        return keys.isEmpty() ? nativePrimaryKeys(conn, schema, table) : keys;
    }

    private static Set<String> jdbcPrimaryKeys(Connection conn, String schema, String table) {
        Set<String> keys = new LinkedHashSet<>();
        try {
            DatabaseMetaData meta = conn.getMetaData();
            try (ResultSet rs = meta.getPrimaryKeys(null, isBlank(schema) ? null : schema.trim(), table)) {
                addPrimaryKeys(keys, rs);
            }
        } catch (Exception ignored) {
        }
        return keys;
    }

    private static Set<String> nativePrimaryKeys(Connection conn, String schema, String table) {
        Set<String> keys = new LinkedHashSet<>();
        try (PreparedStatement stmt = conn.prepareStatement(primaryKeySql(schema))) {
            int index = 1;
            if (!isBlank(schema)) {
                stmt.setString(index++, schema.trim());
            }
            stmt.setString(index, table);
            try (ResultSet rs = stmt.executeQuery()) {
                addPrimaryKeys(keys, rs);
            }
        } catch (Exception ignored) {
            // Primary key metadata is optional for display; column listing must keep working.
        }
        return keys;
    }

    private static String columnSql(String schema) {
        StringBuilder sql = new StringBuilder(
            "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, "
                + "PRIMARY_KEY, DESCRIPTION, NUMERIC_PRECISION, NUMERIC_SCALE, CHARACTER_MAXIMUM_LENGTH "
                + "FROM INFORMATION_SCHEMA.COLUMNS WHERE "
        );
        if (!isBlank(schema)) {
            sql.append("UPPER(TABLE_SCHEMA) = UPPER(?) AND ");
        }
        sql.append("UPPER(TABLE_NAME) = UPPER(?) ORDER BY ORDINAL_POSITION");
        return sql.toString();
    }

    private static void addPrimaryKeys(Set<String> keys, ResultSet rs) throws Exception {
        while (rs.next()) {
            String column = rs.getString("COLUMN_NAME");
            if (!isBlank(column)) {
                keys.add(column.toUpperCase(Locale.ROOT));
            }
        }
    }

    private static boolean hasPrimaryKey(List<ColumnInfo> columns) {
        for (ColumnInfo column : columns) {
            if (column.getIs_primary_key()) {
                return true;
            }
        }
        return false;
    }

    private static void markPrimaryKeys(List<ColumnInfo> columns, Set<String> primaryKeys) {
        for (ColumnInfo column : columns) {
            if (primaryKeys.contains(column.getName().toUpperCase(Locale.ROOT))) {
                column.setIs_primary_key(true);
            }
        }
    }

    private static String primaryKeySql(String schema) {
        StringBuilder sql = new StringBuilder(
            "SELECT k.COLUMN_NAME "
                + "FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k "
                + "WHERE k.CONSTRAINT_TYPE = 'PRIMARY KEY' AND "
        );
        if (!isBlank(schema)) {
            sql.append("UPPER(k.TABLE_SCHEMA) = UPPER(?) AND ");
        }
        sql.append("UPPER(k.TABLE_NAME) = UPPER(?) ORDER BY k.ORDINAL_POSITION");
        return sql.toString();
    }

    private static String stringOrDefault(ResultSet rs, String column, String fallback) throws Exception {
        String value = stringOrNull(rs, column);
        return isBlank(value) ? fallback : value;
    }

    private static String stringOrNull(ResultSet rs, String column) throws Exception {
        String value = rs.getString(column);
        return rs.wasNull() ? null : value;
    }

    private static Integer intOrNull(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value instanceof Number ? ((Number) value).intValue() : null;
    }

    private static boolean isBlank(String value) {
        return value == null || value.trim().isEmpty();
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(CacheAgent::new).run();
    }
}

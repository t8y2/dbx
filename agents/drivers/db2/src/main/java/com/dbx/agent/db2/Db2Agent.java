package com.dbx.agent.db2;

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
import com.dbx.agent.QueryPageOptions;
import com.dbx.agent.QueryPageResult;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.TriggerInfo;
import java.math.BigDecimal;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

public final class Db2Agent extends AbstractJdbcAgent {
    private static final String LARGE_VALUE_BYTES_COLUMN_PREFIX = "__DBX_LARGE_VALUE_BYTES_";
    private static final String DEFERRED_LOB_MARKER = "D:1";
    private static final int UNDECODABLE_CATALOG_VALUE_ERROR = -4220;
    private static final int ROUTINE_PARM_BATCH_SIZE = 200;
    private static final String USER_FUNCTION_PREDICATE =
        "ROUTINESCHEMA = ? AND ROUTINETYPE = 'F' AND ROUTINEMODULENAME IS NULL AND ORIGIN NOT IN ('B', 'R', 'S', 'T')";
    private static final Set<String> NUMERIC_PRECISION_TYPES = Set.of(
        "DECIMAL", "NUMERIC", "INTEGER", "SMALLINT", "BIGINT", "REAL", "DOUBLE", "FLOAT"
    );
    private static final Set<String> NUMERIC_SCALE_TYPES = Set.of("DECIMAL", "NUMERIC");
    private static final Set<String> CHARACTER_LENGTH_TYPES = Set.of("VARCHAR", "CHAR", "CLOB", "GRAPHIC", "VARGRAPHIC");
    private final Set<String> deferredQuerySessions = ConcurrentHashMap.newKeySet();
    private final Set<String> deferredTableReadSessions = ConcurrentHashMap.newKeySet();

    @Override
    protected String driverClass() {
        return "com.ibm.db2.jcc.DB2Driver";
    }

    @Override
    public boolean usesSessionSchemaTemporaryTables() {
        return true;
    }

    @Override
    public String setSchemaSQL(String schema) {
        return "SET SCHEMA " + JdbcIdentifiers.INSTANCE.doubleQuote(schema);
    }

    @Override
    protected String buildJdbcUrl(ConnectParams params) {
        return buildUrl(params);
    }

    @Override
    protected Properties buildConnectionProperties(ConnectParams params) {
        Properties properties = super.buildConnectionProperties(params);
        String url = buildJdbcUrl(params);
        int database = url.indexOf('/', "jdbc:db2://".length());
        int suffix = database < 0 ? -1 : url.indexOf(':', database);
        if (suffix < 0) return properties;
        // JCC 拒绝同时在 URL 和 Properties 中指定同一个登录属性，值不一致时保留冲突让驱动报错。
        for (String property : url.substring(suffix + 1).split(";")) {
            int equals = property.indexOf('=');
            if (equals < 1) continue;
            String key = property.substring(0, equals).trim().toLowerCase(Locale.ROOT);
            if (!key.equals("user") && !key.equals("password")) continue;
            String field = properties.getProperty(key);
            if (field != null && (field.isEmpty() || field.equals(property.substring(equals + 1)))) {
                properties.remove(key);
            }
        }
        return properties;
    }

    @Override
    protected void afterDisconnect() {
        deferredQuerySessions.clear();
        deferredTableReadSessions.clear();
    }

    @Override
    public String getExplainInfo(String sql, String database, String schema, int timeoutSecs, String mode) {
        return unchecked(() -> Db2ExplainPlan.read(requireConnected(), sql, schema, timeoutSecs, mode));
    }
    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            String sql = "SELECT CURRENT_SERVER FROM SYSIBM.SYSDUMMY1";
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery(sql)) {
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
            List<String> result = new ArrayList<>();
            String sql = "SELECT SCHEMANAME FROM SYSCAT.SCHEMATA ORDER BY SCHEMANAME";
            try (java.sql.Statement stmt = requireConnected().createStatement();
                 ResultSet rs = stmt.executeQuery(sql)) {
                while (rs.next()) {
                    result.add(rs.getString(1).trim());
                }
            }
            return result;
        });
    }

    @Override
    public List<TableInfo> listTables(String schema) {
        return unchecked(() -> {
            List<TableInfo> result = new ArrayList<>();
            String sql = "SELECT TABNAME, TYPE, REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TYPE IN ('T','N','A','V') ORDER BY TABNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString(1).trim(), db2TableType(rs.getString(2)), metadataString(rs, 3)));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = db2Constraints(constraints);
        if (isUnconstrained(normalized)) {
            return listTables(schema);
        }
        if (db2TableTypes(normalized).isEmpty()) {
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
            StringBuilder sql = new StringBuilder("SELECT TABNAME, TYPE, REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ?");
            args.add(schema);
            appendDb2TableTypePredicate(sql, args, constraints);
            MetadataSqlSupport.appendNameFilter(sql, args, "TABNAME", constraints);
            sql.append(" ORDER BY TABNAME");
            MetadataSqlSupport.appendLiteralOffsetFetch(sql, constraints);
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TableInfo(rs.getString(1).trim(), db2TableType(rs.getString(2)), metadataString(rs, 3)));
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

            String procedureSql = "SELECT PROCNAME, 'PROCEDURE' FROM SYSCAT.PROCEDURES WHERE PROCSCHEMA = ? ORDER BY PROCNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(procedureSql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString(1).trim(), rs.getString(2), schema, null));
                    }
                }
            }

            List<FunctionListingRow> functions = new ArrayList<>();
            String functionSql = "SELECT ROUTINENAME, SPECIFICNAME, REMARKS FROM SYSCAT.ROUTINES WHERE "
                + USER_FUNCTION_PREDICATE
                + " ORDER BY ROUTINENAME, SPECIFICNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(functionSql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        ObjectInfo object = new ObjectInfo(rs.getString(1).trim(), "FUNCTION", schema, metadataString(rs, 3));
                        functions.add(new FunctionListingRow(object, trimNullable(rs.getString(2))));
                    }
                }
            }
            attachOverloadedFunctionSignatures(schema, functions);
            for (FunctionListingRow function : functions) {
                result.add(function.object());
            }
            return result;
        });
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = db2Constraints(constraints);
        if (isUnconstrained(normalized)) {
            return listObjects(schema);
        }
        try {
            return queryConstrainedObjects(schema, normalized);
        } catch (RuntimeException e) {
            return normalized.filterObjects(listObjects(schema));
        }
    }

    private static final String SPECIFIC_PREFIX = "SPECIFIC:";

    private List<ObjectInfo> queryConstrainedObjects(String schema, MetadataListConstraints constraints) {
        return unchecked(() -> {
            List<ObjectInfo> result = new ArrayList<>();
            List<FunctionListingRow> functions = new ArrayList<>();
            List<String> branches = new ArrayList<>();
            List<Object> args = new ArrayList<>();
            if (!db2TableTypes(constraints).isEmpty()) {
                StringBuilder tableSql = new StringBuilder(
                    "SELECT TABNAME AS OBJECT_NAME, CASE TYPE WHEN 'T' THEN 'TABLE' WHEN 'N' THEN 'NICKNAME' WHEN 'A' THEN 'ALIAS' WHEN 'V' THEN 'VIEW' ELSE TYPE END AS OBJECT_TYPE, REMARKS AS OBJECT_COMMENT, CAST(NULL AS VARCHAR(128)) AS SPECIFIC_NAME FROM SYSCAT.TABLES WHERE TABSCHEMA = ?"
                );
                args.add(schema);
                appendDb2TableTypePredicate(tableSql, args, constraints);
                MetadataSqlSupport.appendNameFilter(tableSql, args, "TABNAME", constraints);
                branches.add(tableSql.toString());
            }
            if (constraints.objectTypeAllowed("PROCEDURE")) {
                StringBuilder procedureSql = new StringBuilder(
                    "SELECT PROCNAME AS OBJECT_NAME, 'PROCEDURE' AS OBJECT_TYPE, CAST(NULL AS VARCHAR(254)) AS OBJECT_COMMENT, CAST(NULL AS VARCHAR(128)) AS SPECIFIC_NAME FROM SYSCAT.PROCEDURES WHERE PROCSCHEMA = ?"
                );
                args.add(schema);
                MetadataSqlSupport.appendNameFilter(procedureSql, args, "PROCNAME", constraints);
                branches.add(procedureSql.toString());
            }
            if (constraints.objectTypeAllowed("FUNCTION")) {
                // 同名函数可能分布在不同页，必须在 OFFSET/FETCH 之前判定重载。
                String identity = constraints.hasLimit() || constraints.hasOffset()
                    ? "CASE WHEN COUNT(*) OVER (PARTITION BY ROUTINENAME) > 1 THEN SPECIFICNAME END"
                    : "SPECIFICNAME";
                StringBuilder functionSql = new StringBuilder(
                    "SELECT ROUTINENAME AS OBJECT_NAME, 'FUNCTION' AS OBJECT_TYPE, REMARKS AS OBJECT_COMMENT, "
                        + identity + " AS SPECIFIC_NAME FROM SYSCAT.ROUTINES WHERE "
                        + USER_FUNCTION_PREDICATE
                );
                args.add(schema);
                MetadataSqlSupport.appendNameFilter(functionSql, args, "ROUTINENAME", constraints);
                branches.add(functionSql.toString());
            }
            if (branches.isEmpty()) {
                return List.of();
            }
            StringBuilder sql = new StringBuilder("SELECT OBJECT_NAME, OBJECT_TYPE, OBJECT_COMMENT, SPECIFIC_NAME FROM (")
                .append(String.join(" UNION ALL ", branches))
                .append(") metadata_objects ORDER BY CASE OBJECT_TYPE WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'PROCEDURE' THEN 2 WHEN 'FUNCTION' THEN 3 ELSE 9 END, OBJECT_NAME, SPECIFIC_NAME");
            MetadataSqlSupport.appendLiteralOffsetFetch(sql, constraints);
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String objectName = rs.getString(1).trim();
                        String objectType = rs.getString(2).trim();
                        ObjectInfo object = new ObjectInfo(objectName, objectType, schema, metadataString(rs, 3));
                        result.add(object);
                        if ("FUNCTION".equals(objectType)) {
                            String specificName = trimNullable(rs.getString(4));
                            if (constraints.hasLimit() || constraints.hasOffset()) {
                                if (specificName != null && !specificName.isEmpty()) {
                                    object.setSignature(SPECIFIC_PREFIX + specificName);
                                }
                            } else {
                                functions.add(new FunctionListingRow(object, specificName));
                            }
                        }
                    }
                }
            }
            attachOverloadedFunctionSignatures(schema, functions);
            return constraints.withoutPaging().filterObjects(result);
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        return getObjectSource(schema, name, objectType, (String) null);
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType, String signature) {
        return unchecked(() -> {
            String normalizedType = objectType == null ? "" : objectType.trim().toUpperCase(Locale.ROOT);
            // View definitions live in SYSCAT.VIEWS; SYSCAT.ROUTINES covers procedures and functions.
            if ("VIEW".equals(normalizedType)) {
                String sql = "SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?";
                return new ObjectSource(name, objectType, schema, readSingleSource(sql, schema, name));
            }
            String routineType = routineTypeCode(normalizedType);
            if (routineType == null) {
                String sql = "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ?";
                return new ObjectSource(name, objectType, schema, readSingleSource(sql, schema, name));
            }
            if (signature == null) {
                String sql = "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ? AND ROUTINETYPE = ? AND ROUTINEMODULENAME IS NULL ORDER BY SPECIFICNAME";
                String source;
                try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                    stmt.setString(1, schema);
                    stmt.setString(2, name);
                    stmt.setString(3, routineType);
                    try (ResultSet rs = stmt.executeQuery()) {
                        source = rs.next() ? coalesce(rs.getString(1)) : "";
                    }
                }
                return new ObjectSource(name, objectType, schema, source);
            }
            String sql = "SELECT SPECIFICNAME, TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ? AND ROUTINETYPE = ? AND ROUTINEMODULENAME IS NULL ORDER BY SPECIFICNAME";
            Map<String, String> textBySpecificName = new LinkedHashMap<>();
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, name);
                stmt.setString(3, routineType);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String specificName = trimToEmpty(rs.getString(1));
                        textBySpecificName.put(specificName, coalesce(rs.getString(2)));
                    }
                }
            }
            String source = selectOverloadedRoutineSource(schema, signature, textBySpecificName);
            return new ObjectSource(name, objectType, schema, source);
        });
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return unchecked(() -> {
            Set<String> pkColumns = new java.util.HashSet<>();
            String pkSql = """
                SELECT kc.COLNAME FROM SYSCAT.KEYCOLUSE kc
                JOIN SYSCAT.TABCONST tc ON kc.CONSTNAME = tc.CONSTNAME AND kc.TABSCHEMA = tc.TABSCHEMA AND kc.TABNAME = tc.TABNAME
                WHERE tc.TYPE = 'P' AND tc.TABSCHEMA = ? AND tc.TABNAME = ?
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(pkSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        pkColumns.add(rs.getString(1).trim());
                    }
                }
            }

            List<ColumnInfo> result = new ArrayList<>();
            String colSql = """
                SELECT COLNAME, TYPENAME, NULLS, DEFAULT, LENGTH, SCALE, REMARKS
                FROM SYSCAT.COLUMNS
                WHERE TABSCHEMA = ? AND TABNAME = ?
                ORDER BY COLNO
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(colSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String name = rs.getString("COLNAME").trim();
                        String typeName = rs.getString("TYPENAME").trim();
                        Integer length = intObject(rs, "LENGTH");
                        Integer scale = intObject(rs, "SCALE");
                        String dataType = formatDataType(typeName, length, scale);

                        result.add(new ColumnInfo(
                            name,
                            dataType,
                            "Y".equals(rs.getString("NULLS").trim()),
                            trimNullable(metadataString(rs, "DEFAULT")),
                            pkColumns.contains(name),
                            null,
                            metadataString(rs, "REMARKS"),
                            NUMERIC_PRECISION_TYPES.contains(typeName) ? length : null,
                            NUMERIC_SCALE_TYPES.contains(typeName) ? scale : null,
                            CHARACTER_LENGTH_TYPES.contains(typeName) ? length : null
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
            List<IndexInfo> result = new ArrayList<>();
            String sql = "SELECT INDNAME, COLNAMES, UNIQUERULE FROM SYSCAT.INDEXES WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY INDNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String colNames = trimToEmpty(rs.getString(2));
                        List<String> columns = splitColumns(colNames, "[+-]");
                        String uniqueRule = trimToEmpty(rs.getString(3));
                        result.add(new IndexInfo(
                            rs.getString(1).trim(),
                            columns,
                            "U".equals(uniqueRule) || "P".equals(uniqueRule),
                            "P".equals(uniqueRule),
                            null,
                            null,
                            null,
                            null
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
        return unchecked(() -> {
            List<ForeignKeyInfo> result = new ArrayList<>();
            String sql = "SELECT CONSTNAME, FK_COLNAMES, REFTABNAME, PK_COLNAMES FROM SYSCAT.REFERENCES WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY CONSTNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        List<String> fkColList = splitColumns(trimToEmpty(rs.getString(2)), "\\s+");
                        List<String> pkColList = splitColumns(trimToEmpty(rs.getString(4)), "\\s+");
                        String refTable = rs.getString(3).trim();
                        String constName = rs.getString(1).trim();
                        for (int i = 0; i < fkColList.size(); i++) {
                            result.add(new ForeignKeyInfo(
                                constName,
                                fkColList.get(i),
                                refTable,
                                i < pkColList.size() ? pkColList.get(i) : ""
                            ));
                        }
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
            String sql = "SELECT TRIGNAME, TRIGEVENT, TRIGTIME FROM SYSCAT.TRIGGERS WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY TRIGNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new TriggerInfo(
                            rs.getString(1).trim(),
                            rs.getString(2).trim(),
                            rs.getString(3).trim()
                        ));
                    }
                }
            }
            return result;
        });
    }

    @Override
    public QueryResult executeQuery(String sql, String schema, ExecuteQueryOptions options) {
        boolean deferLobs = shouldDeferLobs(sql, options.getDeferLobs());
        JdbcExecutor.ResultValueReader valueReader = deferLobs
            ? (JdbcExecutor.ColumnAwareResultValueReader) this::deferredResultValue
            : this::resultValue;
        QueryResult result = JdbcExecutor.current().execute(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            options.getMaxRows(),
            options.getFetchSize(),
            options.getTimeoutSecs(),
            valueReader
        );
        return deferLobs ? addDeferredLobMarkers(result) : result;
    }

    @Override
    public QueryPageResult executeQueryPage(String sql, String schema, QueryPageOptions options) {
        boolean deferLobs = shouldDeferLobs(sql, options.getDeferLobs());
        JdbcExecutor.ResultValueReader valueReader = deferLobs
            ? (JdbcExecutor.ColumnAwareResultValueReader) this::deferredResultValue
            : this::resultValue;
        QueryPageResult result = JdbcExecutor.current().executePage(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            valueReader,
            advancePastUpdateCounts()
        );
        rememberDeferredSession(deferredQuerySessions, result, deferLobs);
        return deferLobs ? addDeferredLobMarkers(result) : result;
    }

    @Override
    public QueryPageResult fetchQueryPage(String sessionId, int pageSize) {
        QueryPageResult result = JdbcExecutor.current().fetchPage(sessionId, pageSize);
        return finishDeferredPage(deferredQuerySessions, sessionId, result);
    }

    @Override
    public boolean closeQuerySession(String sessionId) {
        deferredQuerySessions.remove(sessionId);
        return super.closeQuerySession(sessionId);
    }

    @Override
    public QueryPageResult startTableRead(String sql, String schema, QueryPageOptions options) {
        boolean deferLobs = shouldDeferLobs(sql, options.getDeferLobs());
        JdbcExecutor.ResultValueReader valueReader = deferLobs
            ? (JdbcExecutor.ColumnAwareResultValueReader) this::deferredResultValue
            : this::resultValue;
        QueryPageResult result = JdbcExecutor.current().startTableRead(
            requireConnected(),
            sql,
            schema,
            this::setSchemaSQL,
            this::resetSchemaSQL,
            options,
            valueReader
        );
        rememberDeferredSession(deferredTableReadSessions, result, deferLobs);
        return deferLobs ? addDeferredLobMarkers(result) : result;
    }

    @Override
    public QueryPageResult fetchTableReadPage(String sessionId, int pageSize) {
        QueryPageResult result = JdbcExecutor.current().fetchTableReadPage(sessionId, pageSize);
        return finishDeferredPage(deferredTableReadSessions, sessionId, result);
    }

    @Override
    public boolean closeTableReadSession(String sessionId) {
        deferredTableReadSessions.remove(sessionId);
        return super.closeTableReadSession(sessionId);
    }

    @Override
    protected Object resultValue(ResultSet rs, int index, int sqlType) {
        return unchecked(() -> {
            if (sqlType == Types.CLOB || sqlType == Types.NCLOB) {
                String value = rs.getString(index);
                return rs.wasNull() ? null : value;
            }
            if (sqlType == Types.BLOB || sqlType == Types.BINARY || sqlType == Types.VARBINARY || sqlType == Types.LONGVARBINARY) {
                byte[] value = rs.getBytes(index);
                return rs.wasNull() ? null : JdbcExecutor.bytesToHex(value);
            }
            if (sqlType == Types.DECIMAL || sqlType == Types.NUMERIC) {
                BigDecimal value = rs.getBigDecimal(index);
                return value == null ? null : value.toPlainString();
            }
            Object value = rs.getObject(index);
            return rs.wasNull() ? null : value == null ? null : value.toString();
        });
    }

    Object deferredResultValue(ResultSet rs, int index, int sqlType, String typeName) {
        String lobType = deferredLobType(sqlType, typeName);
        if (lobType == null) {
            return resultValue(rs, index, sqlType);
        }
        return unchecked(() -> {
            if ("BLOB".equals(lobType)) {
                Blob value = rs.getBlob(index);
                return value == null || rs.wasNull() ? null : "<BLOB>";
            }
            Clob value = rs.getClob(index);
            return value == null || rs.wasNull() ? null : "<" + lobType + ">";
        });
    }

    static QueryResult addDeferredLobMarkers(QueryResult result) {
        DeferredLobResult deferred = deferredLobResult(result.getColumns(), result.getColumn_types(), result.getRows());
        if (deferred == null) {
            return result;
        }
        result.setColumns(deferred.columns());
        result.setColumn_types(deferred.columnTypes());
        result.setRows(deferred.rows());
        return result;
    }

    static QueryPageResult addDeferredLobMarkers(QueryPageResult result) {
        DeferredLobResult deferred = deferredLobResult(result.getColumns(), result.getColumn_types(), result.getRows());
        if (deferred == null) {
            return result;
        }
        result.setColumns(deferred.columns());
        result.setColumn_types(deferred.columnTypes());
        result.setRows(deferred.rows());
        return result;
    }

    private static DeferredLobResult deferredLobResult(
        List<String> columns,
        List<String> columnTypes,
        List<List<Object>> rows
    ) {
        if (columns.size() != columnTypes.size()
            || columns.stream().anyMatch(column -> column.toUpperCase(Locale.ROOT).startsWith(LARGE_VALUE_BYTES_COLUMN_PREFIX))) {
            return null;
        }
        List<String> deferredTypes = new ArrayList<>(columnTypes.size());
        boolean hasDeferredLob = false;
        for (String columnType : columnTypes) {
            String lobType = deferredLobType(Types.OTHER, columnType);
            deferredTypes.add(lobType);
            hasDeferredLob |= lobType != null;
        }
        if (!hasDeferredLob) {
            return null;
        }

        List<String> expandedColumns = new ArrayList<>(columns.size() + deferredTypes.size());
        List<String> expandedColumnTypes = new ArrayList<>(columnTypes.size() + deferredTypes.size());
        for (int index = 0; index < columns.size(); index++) {
            expandedColumns.add(columns.get(index));
            expandedColumnTypes.add(columnTypes.get(index));
            String lobType = deferredTypes.get(index);
            if (lobType != null) {
                expandedColumns.add(LARGE_VALUE_BYTES_COLUMN_PREFIX + markerAliasKind(lobType) + "_" + index);
                expandedColumnTypes.add("VARCHAR");
            }
        }

        List<List<Object>> expandedRows = new ArrayList<>(rows.size());
        for (List<Object> row : rows) {
            List<Object> expandedRow = new ArrayList<>(expandedColumns.size());
            for (int index = 0; index < columns.size(); index++) {
                Object value = index < row.size() ? row.get(index) : null;
                expandedRow.add(value);
                if (deferredTypes.get(index) != null) {
                    expandedRow.add(value == null ? null : DEFERRED_LOB_MARKER);
                }
            }
            expandedRows.add(expandedRow);
        }
        return new DeferredLobResult(expandedColumns, expandedColumnTypes, expandedRows);
    }

    private static String deferredLobType(int sqlType, String typeName) {
        String normalized = typeName == null ? "" : typeName.trim().toUpperCase(Locale.ROOT);
        int parameterStart = normalized.indexOf('(');
        if (parameterStart >= 0) {
            normalized = normalized.substring(0, parameterStart).trim();
        }
        if (sqlType == Types.BLOB || "BLOB".equals(normalized)) {
            return "BLOB";
        }
        if ("DBCLOB".equals(normalized)) {
            return "DBCLOB";
        }
        if (sqlType == Types.CLOB || sqlType == Types.NCLOB || "CLOB".equals(normalized) || "NCLOB".equals(normalized)) {
            return "CLOB";
        }
        return null;
    }

    private static String markerAliasKind(String lobType) {
        return "BLOB".equals(lobType) ? "L" : "C";
    }

    private static boolean shouldDeferLobs(String sql, boolean requested) {
        return requested && !sql.toUpperCase(Locale.ROOT).contains(LARGE_VALUE_BYTES_COLUMN_PREFIX);
    }

    private static void rememberDeferredSession(Set<String> sessions, QueryPageResult result, boolean deferLobs) {
        if (deferLobs && result.getHas_more() && result.getSession_id() != null) {
            sessions.add(result.getSession_id());
        }
    }

    private static QueryPageResult finishDeferredPage(Set<String> sessions, String sessionId, QueryPageResult result) {
        if (!sessions.contains(sessionId)) {
            return result;
        }
        if (!result.getHas_more()) {
            sessions.remove(sessionId);
        }
        return addDeferredLobMarkers(result);
    }

    private record DeferredLobResult(
        List<String> columns,
        List<String> columnTypes,
        List<List<Object>> rows
    ) {}

    static String buildUrl(ConnectParams params) {
        if (!params.getConnection_string().trim().isEmpty()) {
            return params.getConnection_string();
        }
        String url = "jdbc:db2://" + params.getHost() + ":" + params.getPort() + "/" + params.getDatabase();
        String extraParams = trimDb2UrlParams(params.getUrl_params());
        if (extraParams.isEmpty()) {
            return url;
        }
        return url + ":" + extraParams + (extraParams.endsWith(";") ? "" : ";");
    }

    private static boolean isUnconstrained(MetadataListConstraints constraints) {
        return !constraints.hasFilter() && !constraints.hasLimit() && !constraints.hasOffset() && !constraints.hasObjectTypes();
    }

    private static MetadataListConstraints db2Constraints(MetadataListConstraints constraints) {
        MetadataListConstraints request = MetadataListConstraints.orNone(constraints);
        if (!request.hasObjectTypes() || !request.tableTypeAllowed("TABLE")) {
            return request;
        }
        // The sidebar requests TABLE for all three kinds. Expand before SQL paging
        // and in-memory filtering so the two paths return the same catalog rows.
        List<String> types = new ArrayList<>(request.getObjectTypes());
        types.add("NICKNAME");
        types.add("ALIAS");
        return new MetadataListConstraints(request.getFilter(), request.getLimit(), request.getOffset(), types, request.isExactIdentity());
    }

    private static List<String> db2TableTypes(MetadataListConstraints constraints) {
        return List.of("T", "N", "A", "V").stream()
            .filter(code -> constraints.tableTypeAllowed(db2TableType(code)))
            .toList();
    }

    private String readSingleSource(String sql, String schema, String name) throws SQLException {
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next() ? coalesce(rs.getString(1)) : "";
            }
        }
    }

    private static String routineTypeCode(String normalizedType) {
        if ("FUNCTION".equals(normalizedType)) {
            return "F";
        }
        if ("PROCEDURE".equals(normalizedType)) {
            return "P";
        }
        return null;
    }

    private void attachOverloadedFunctionSignatures(String schema, List<FunctionListingRow> functions) {
        if (functions.size() < 2) {
            return;
        }
        Map<String, Integer> countsByName = new LinkedHashMap<>();
        for (FunctionListingRow row : functions) {
            countsByName.merge(row.object().getName(), 1, Integer::sum);
        }
        List<FunctionListingRow> overloaded = new ArrayList<>();
        List<String> specificNames = new ArrayList<>();
        for (FunctionListingRow row : functions) {
            if (countsByName.getOrDefault(row.object().getName(), 0) > 1) {
                overloaded.add(row);
                if (row.specificName() != null && !row.specificName().isEmpty()) {
                    specificNames.add(row.specificName());
                }
            }
        }
        if (overloaded.isEmpty()) {
            return;
        }
        Map<String, String> signaturesBySpecificName = loadRoutineSignatures(schema, specificNames);
        Map<String, List<FunctionListingRow>> byName = new LinkedHashMap<>();
        for (FunctionListingRow row : overloaded) {
            byName.computeIfAbsent(row.object().getName(), ignored -> new ArrayList<>()).add(row);
        }
        for (List<FunctionListingRow> group : byName.values()) {
            Set<String> seenSignatures = new HashSet<>();
            boolean unique = true;
            for (FunctionListingRow row : group) {
                String sig = row.specificName() == null ? null : signaturesBySpecificName.get(row.specificName());
                if (sig == null || !seenSignatures.add(sig)) {
                    unique = false;
                    break;
                }
            }
            for (FunctionListingRow row : group) {
                if (unique) {
                    row.object().setSignature(signaturesBySpecificName.get(row.specificName()));
                } else if (row.specificName() != null && !row.specificName().isEmpty()) {
                    row.object().setSignature(SPECIFIC_PREFIX + row.specificName());
                }
            }
        }
    }

    private Map<String, String> loadRoutineSignatures(String schema, List<String> specificNames) {
        if (specificNames.isEmpty()) {
            return Map.of();
        }
        Map<String, List<String>> paramsBySpecificName = new LinkedHashMap<>();
        for (String specificName : specificNames) {
            paramsBySpecificName.put(specificName, new ArrayList<>());
        }
        try {
            List<String> uniqueNames = new ArrayList<>(paramsBySpecificName.keySet());
            for (int start = 0; start < uniqueNames.size(); start += ROUTINE_PARM_BATCH_SIZE) {
                List<String> batch = uniqueNames.subList(start, Math.min(start + ROUTINE_PARM_BATCH_SIZE, uniqueNames.size()));
                String sql = "SELECT SPECIFICNAME, TYPESCHEMA, TYPENAME FROM SYSCAT.ROUTINEPARMS "
                    + "WHERE ROUTINESCHEMA = ? AND ROWTYPE IN ('P', 'O', 'B') AND SPECIFICNAME IN ("
                    + MetadataSqlSupport.placeholders(batch.size())
                    + ") ORDER BY SPECIFICNAME, ORDINAL";
                try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                    stmt.setString(1, schema);
                    for (int index = 0; index < batch.size(); index++) {
                        stmt.setString(index + 2, batch.get(index));
                    }
                    try (ResultSet rs = stmt.executeQuery()) {
                        while (rs.next()) {
                            String specificName = trimToEmpty(rs.getString(1));
                            List<String> params = paramsBySpecificName.get(specificName);
                            if (params == null) {
                                continue;
                            }
                            String typeSchema = trimToEmpty(rs.getString(2));
                            String typeName = trimToEmpty(rs.getString(3));
                            if (typeName.isEmpty()) {
                                continue;
                            }
                            params.add(
                                typeSchema.isEmpty() || "SYSIBM".equalsIgnoreCase(typeSchema)
                                    ? typeName
                                    : typeSchema + "." + typeName
                            );
                        }
                    }
                }
            }
        } catch (Exception ignored) {
            // Optional parameter metadata: fall back to SPECIFICNAME so overloaded functions stay visible.
            return Map.of();
        }
        Map<String, String> signatures = new LinkedHashMap<>();
        for (Map.Entry<String, List<String>> entry : paramsBySpecificName.entrySet()) {
            signatures.put(entry.getKey(), String.join(", ", entry.getValue()));
        }
        return signatures;
    }

    private String selectOverloadedRoutineSource(
        String schema,
        String requestedSignature,
        Map<String, String> textBySpecificName
    ) {
        if (textBySpecificName.isEmpty()) {
            return "";
        }
        String trimmed = trimToEmpty(requestedSignature);
        if (trimmed.startsWith(SPECIFIC_PREFIX)) {
            return textBySpecificName.getOrDefault(trimmed.substring(SPECIFIC_PREFIX.length()), "");
        }
        if (!trimmed.isEmpty() && textBySpecificName.containsKey(trimmed)) {
            return textBySpecificName.get(trimmed);
        }
        String normalizedTarget = normalizeRoutineSignature(trimmed);
        Map<String, String> signaturesBySpecificName = loadRoutineSignatures(schema, new ArrayList<>(textBySpecificName.keySet()));
        for (Map.Entry<String, String> entry : signaturesBySpecificName.entrySet()) {
            if (normalizeRoutineSignature(entry.getValue()).equals(normalizedTarget)) {
                return coalesce(textBySpecificName.get(entry.getKey()));
            }
        }
        return "";
    }

    private static String normalizeRoutineSignature(String signature) {
        String trimmed = trimToEmpty(signature);
        if (trimmed.isEmpty()) {
            return "";
        }
        String[] parts = trimmed.split(",");
        List<String> normalized = new ArrayList<>(parts.length);
        for (String part : parts) {
            String item = part.trim().toUpperCase(Locale.ROOT);
            if (!item.isEmpty()) {
                normalized.add(item);
            }
        }
        return String.join(", ", normalized);
    }

    private record FunctionListingRow(ObjectInfo object, String specificName) {}

    private static void appendDb2TableTypePredicate(StringBuilder sql, List<Object> args, MetadataListConstraints constraints) {
        List<String> types = db2TableTypes(constraints);
        sql.append(" AND TYPE IN (").append(MetadataSqlSupport.placeholders(types.size())).append(")");
        args.addAll(types);
    }

    private static String db2TableType(String value) {
        String db2Type = value == null ? "" : value.trim();
        return switch (db2Type) {
            case "T" -> "TABLE";
            case "N" -> "NICKNAME";
            case "A" -> "ALIAS";
            case "V" -> "VIEW";
            default -> db2Type;
        };
    }

    private static String trimDb2UrlParams(String urlParams) {
        String value = urlParams == null ? "" : urlParams.trim();
        while (value.startsWith("?") || value.startsWith("&") || value.startsWith(":") || value.startsWith(";")) {
            value = value.substring(1);
        }
        return value;
    }

    private static String formatDataType(String typeName, Integer length, Integer scale) {
        return switch (typeName.toUpperCase(Locale.ROOT)) {
            case "VARCHAR", "CHAR", "CLOB", "GRAPHIC", "VARGRAPHIC" -> length != null ? typeName + "(" + length + ")" : typeName;
            case "DECIMAL", "NUMERIC" -> {
                if (length != null && scale != null && scale > 0) {
                    yield typeName + "(" + length + "," + scale + ")";
                }
                yield length != null ? typeName + "(" + length + ")" : typeName;
            }
            default -> typeName;
        };
    }

    private static Integer intObject(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value == null ? null : ((Number) value).intValue();
    }

    private static List<String> splitColumns(String value, String regex) {
        List<String> result = new ArrayList<>();
        for (String part : value.split(regex)) {
            if (!part.isBlank()) {
                result.add(part);
            }
        }
        return result;
    }

    /**
     * Reads an optional catalog attribute (comments, defaults). JCC fails the read with
     * ERRORCODE=-4220 when a stored value contains bytes that are invalid for the database
     * encoding (e.g. a comment written by a legacy client in another codeset). These
     * attributes are decorative, so treat such a value as absent instead of failing the
     * whole listing. Any other failure propagates: only the known conversion error is
     * tolerated. Write encoding stays strict: substituting characters on write would
     * silently change user data.
     */
    private static String metadataString(ResultSet rs, int column) throws SQLException {
        try {
            return rs.getString(column);
        } catch (SQLException e) {
            if (e.getErrorCode() != UNDECODABLE_CATALOG_VALUE_ERROR) {
                throw e;
            }
            return null;
        }
    }

    private static String metadataString(ResultSet rs, String column) throws SQLException {
        try {
            return rs.getString(column);
        } catch (SQLException e) {
            if (e.getErrorCode() != UNDECODABLE_CATALOG_VALUE_ERROR) {
                throw e;
            }
            return null;
        }
    }

    private static String trimNullable(String value) {
        return value == null ? null : value.trim();
    }

    private static String trimToEmpty(String value) {
        return value == null ? "" : value.trim();
    }

    private static String coalesce(String value) {
        return value == null ? "" : value;
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(Db2Agent::new).run();
    }
}

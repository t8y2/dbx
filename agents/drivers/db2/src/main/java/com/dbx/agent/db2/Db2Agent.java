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
import java.io.ByteArrayInputStream;
import java.io.OutputStream;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.spec.PKCS8EncodedKeySpec;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

public final class Db2Agent extends AbstractJdbcAgent {
    private static final String LARGE_VALUE_BYTES_COLUMN_PREFIX = "__DBX_LARGE_VALUE_BYTES_";
    private static final String DEFERRED_LOB_MARKER = "D:1";
    private static final int UNDECODABLE_CATALOG_VALUE_ERROR = -4220;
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
        // JCC -4461 (SQLSTATE=42815): a property may not be supplied twice, once in the
        // JDBC URL and once in the Properties object. url_params and connection_string
        // both end up inside the URL, so any key they declare must be dropped here.
        for (String key : properties.stringPropertyNames().toArray(new String[0])) {
            if (urlDeclaresParam(params, key)) {
                properties.remove(key);
            }
        }
        applySslProperties(params, properties);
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
            String sql = "SELECT TABNAME, TYPE, REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TYPE IN ('T','V') ORDER BY TABNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String db2Type = rs.getString(2).trim();
                        String type = switch (db2Type) {
                            case "T" -> "TABLE";
                            case "V" -> "VIEW";
                            default -> db2Type;
                        };
                        result.add(new TableInfo(rs.getString(1).trim(), type, metadataString(rs, 3)));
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

            String sql = "SELECT PROCNAME, 'PROCEDURE' FROM SYSCAT.PROCEDURES WHERE PROCSCHEMA = ? ORDER BY PROCNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString(1).trim(), rs.getString(2), schema, null));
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
                StringBuilder tableSql = new StringBuilder(
                    "SELECT TABNAME AS OBJECT_NAME, CASE TYPE WHEN 'T' THEN 'TABLE' WHEN 'V' THEN 'VIEW' ELSE TYPE END AS OBJECT_TYPE, REMARKS AS OBJECT_COMMENT FROM SYSCAT.TABLES WHERE TABSCHEMA = ?"
                );
                args.add(schema);
                appendDb2TableTypePredicate(tableSql, args, constraints);
                MetadataSqlSupport.appendNameFilter(tableSql, args, "TABNAME", constraints);
                branches.add(tableSql.toString());
            }
            if (constraints.objectTypeAllowed("PROCEDURE")) {
                StringBuilder procedureSql = new StringBuilder(
                    "SELECT PROCNAME AS OBJECT_NAME, 'PROCEDURE' AS OBJECT_TYPE, CAST(NULL AS VARCHAR(254)) AS OBJECT_COMMENT FROM SYSCAT.PROCEDURES WHERE PROCSCHEMA = ?"
                );
                args.add(schema);
                MetadataSqlSupport.appendNameFilter(procedureSql, args, "PROCNAME", constraints);
                branches.add(procedureSql.toString());
            }
            if (branches.isEmpty()) {
                return List.of();
            }
            StringBuilder sql = new StringBuilder("SELECT OBJECT_NAME, OBJECT_TYPE, OBJECT_COMMENT FROM (")
                .append(String.join(" UNION ALL ", branches))
                .append(") metadata_objects ORDER BY CASE OBJECT_TYPE WHEN 'TABLE' THEN 0 WHEN 'VIEW' THEN 1 WHEN 'PROCEDURE' THEN 2 ELSE 9 END, OBJECT_NAME");
            MetadataSqlSupport.appendLiteralOffsetFetch(sql, constraints);
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql.toString())) {
                MetadataSqlSupport.bind(stmt, args);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ObjectInfo(rs.getString(1).trim(), rs.getString(2), schema, metadataString(rs, 3)));
                    }
                }
            }
            return constraints.withoutPaging().filterObjects(result);
        });
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        return unchecked(() -> {
            String normalizedType = objectType == null ? "" : objectType.trim().toUpperCase(Locale.ROOT);
            // View definitions live in SYSCAT.VIEWS; SYSCAT.ROUTINES only covers procedures and functions.
            String sql = "VIEW".equals(normalizedType)
                ? "SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?"
                : "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ?";
            String source;
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, name);
                try (ResultSet rs = stmt.executeQuery()) {
                    source = rs.next() ? coalesce(rs.getString(1)) : "";
                }
            }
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

    // ==================== SSL ====================

    private static final String SSL_STORE_DIR = "dbx-db2-ssl";

    /**
     * JCC 11.5 只接受 JKS/PKCS12 形式的信任库和密钥库，不能直接读 PEM。
     * 这里把表单里给的 PEM 证书/私钥落成临时 PKCS12，再把路径塞进连接属性。
     * 用户若已在附加参数里显式写了同名属性，一律以附加参数为准。
     */
    private static void applySslProperties(ConnectParams params, Properties properties) {
        if (!params.isSsl()) {
            return;
        }
        if (!urlDeclaresParam(params, "sslConnection")) {
            properties.setProperty("sslConnection", "true");
        }

        String caPath = trimToNull(params.getCa_cert_path());
        if (caPath != null && !urlDeclaresParam(params, "sslTrustStoreLocation")) {
            StoreFile trust = materializeStore(caPath, null, "trust");
            properties.setProperty("sslTrustStoreLocation", trust.location());
            properties.setProperty("sslTrustStorePassword", trust.password());
            properties.setProperty("sslTrustStoreType", trust.type());
        }

        String certPath = trimToNull(params.getClient_cert_path());
        String keyPath = trimToNull(params.getClient_key_path());
        if ((certPath == null) != (keyPath == null)) {
            throw new IllegalArgumentException("Client certificate and key must be provided together");
        }
        if (certPath != null && !urlDeclaresParam(params, "sslKeyStoreLocation")) {
            StoreFile key = materializeStore(certPath, keyPath, "key");
            properties.setProperty("sslKeyStoreLocation", key.location());
            properties.setProperty("sslKeyStorePassword", key.password());
            properties.setProperty("sslKeyStoreType", key.type());
        }
    }

    /**
     * URL 里是否已经声明了某个连接属性。url_params 会被 {@link #buildUrl} 拼到 URL 尾部，
     * connection_string 本身就是完整 URL，两者都要检查，否则同一属性会重复出现在
     * URL 与 Properties 中，JCC 直接报 -4461 / SQLSTATE=42815。
     */
    private static boolean urlDeclaresParam(ConnectParams params, String key) {
        return declaresInParams(params.getUrl_params(), key)
            || declaresInParams(params.getConnection_string(), key);
    }

    private static boolean declaresInParams(String raw, String key) {
        if (raw == null || raw.isBlank()) {
            return false;
        }
        for (String part : raw.split("[;&?]")) {
            int equals = part.indexOf('=');
            String name = (equals < 0 ? part : part.substring(0, equals)).trim();
            // connection_string 形如 jdbc:db2://host:50001/SAMPLE:user=xxx，
            // 切分后参数名仍粘着 URL 前缀，取最后一个 ':' 之后的部分才是真正的属性名。
            int colon = name.lastIndexOf(':');
            if (colon >= 0) {
                name = name.substring(colon + 1).trim();
            }
            if (name.equalsIgnoreCase(key)) {
                return true;
            }
        }
        return false;
    }

    private static StoreFile materializeStore(String primaryPath, String keyPath, String role) {
        Path primary = Paths.get(primaryPath);
        byte[] primaryBytes = readBytes(primary, role);

        if (keyPath == null && !looksLikePem(primaryBytes)) {
            throw new IllegalArgumentException(
                role + " store " + primaryPath + " is not PEM; put sslTrustStoreLocation / "
                    + "sslTrustStorePassword / sslTrustStoreType into the extra URL parameters "
                    + "to use a JKS or PKCS12 file directly");
        }

        try {
            byte[] keyBytes = keyPath == null ? null : readBytes(Paths.get(keyPath), role);
            KeyStore store = KeyStore.getInstance("PKCS12");
            store.load(null, null);

            String password = UUID.randomUUID().toString();
            char[] secret = password.toCharArray();
            if (keyBytes == null) {
                int index = 0;
                for (Certificate cert : CertificateFactory.getInstance("X.509")
                        .generateCertificates(new ByteArrayInputStream(primaryBytes))) {
                    store.setCertificateEntry("ca-" + index++, cert);
                }
            } else {
                Certificate cert = CertificateFactory.getInstance("X.509")
                    .generateCertificate(new ByteArrayInputStream(primaryBytes));
                store.setKeyEntry("client", readPrivateKey(keyBytes), secret, new Certificate[] {cert});
            }

            String digest = sha256(primaryBytes) + (keyBytes == null ? "" : "-" + sha256(keyBytes));
            Path target = storeDirectory().resolve(role + "-" + digest + ".p12");
            if (!Files.exists(target)) {
                Path tmp = Files.createTempFile(storeDirectory(), role + "-", ".tmp");
                try (OutputStream out = Files.newOutputStream(tmp)) {
                    store.store(out, secret);
                }
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
            return new StoreFile(target.toAbsolutePath().toString(), password, "PKCS12");
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException(
                "Failed to build " + role + " store from " + primaryPath + ": " + e.getMessage(), e);
        }
    }

    private static Path storeDirectory() throws Exception {
        Path dir = Paths.get(System.getProperty("java.io.tmpdir"), SSL_STORE_DIR);
        Files.createDirectories(dir);
        return dir;
    }

    private static byte[] readBytes(Path path, String role) {
        try {
            return Files.readAllBytes(path);
        } catch (Exception e) {
            throw new IllegalArgumentException("Cannot read " + role + " file " + path + ": " + e.getMessage(), e);
        }
    }

    private static boolean looksLikePem(byte[] bytes) {
        return new String(bytes, StandardCharsets.ISO_8859_1).contains("-----BEGIN");
    }

    private static PrivateKey readPrivateKey(byte[] bytes) throws Exception {
        String pem = new String(bytes, StandardCharsets.ISO_8859_1);
        if (pem.contains("BEGIN RSA PRIVATE KEY")) {
            return KeyFactory.getInstance("RSA")
                .generatePrivate(new PKCS8EncodedKeySpec(wrapPkcs1Rsa(pemBody(pem, "RSA PRIVATE KEY"))));
        }
        if (pem.contains("BEGIN PRIVATE KEY")) {
            PKCS8EncodedKeySpec spec = new PKCS8EncodedKeySpec(pemBody(pem, "PRIVATE KEY"));
            try {
                return KeyFactory.getInstance("RSA").generatePrivate(spec);
            } catch (Exception rsaFailure) {
                return KeyFactory.getInstance("EC").generatePrivate(spec);
            }
        }
        if (pem.contains("BEGIN EC PRIVATE KEY")) {
            throw new IllegalArgumentException(
                "EC PRIVATE KEY (SEC1) is not supported; convert it first: "
                    + "openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem");
        }
        throw new IllegalArgumentException("Unsupported private key format; expected PEM PKCS#8 or PKCS#1");
    }

    private static byte[] pemBody(String pem, String label) {
        String begin = "-----BEGIN " + label + "-----";
        String end = "-----END " + label + "-----";
        int from = pem.indexOf(begin);
        if (from < 0) {
            throw new IllegalArgumentException("Malformed PEM block: " + label);
        }
        int to = pem.indexOf(end, from + begin.length());
        if (to < 0) {
            throw new IllegalArgumentException("Malformed PEM block: " + label);
        }
        String base64 = pem.substring(from + begin.length(), to).replaceAll("\\s", "");
        return Base64.getDecoder().decode(base64);
    }

    /** PKCS#1 -> PKCS#8: SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING } */
    private static byte[] wrapPkcs1Rsa(byte[] pkcs1) {
        byte[] version = {(byte) 0x02, (byte) 0x01, (byte) 0x00};
        byte[] algorithm = {(byte) 0x30, (byte) 0x0d,
            (byte) 0x06, (byte) 0x09, 0x2a, (byte) 0x86, 0x48, (byte) 0x86,
            (byte) 0xf7, 0x0d, 0x01, 0x01, 0x01, (byte) 0x05, (byte) 0x00};
        return derTag((byte) 0x30, concat(version, algorithm, derTag((byte) 0x04, pkcs1)));
    }

    private static byte[] derTag(byte tag, byte[] content) {
        int length = content.length;
        byte[] header;
        if (length < 0x80) {
            header = new byte[] {tag, (byte) length};
        } else if (length <= 0xFF) {
            header = new byte[] {tag, (byte) 0x81, (byte) length};
        } else if (length <= 0xFFFF) {
            header = new byte[] {tag, (byte) 0x82, (byte) (length >> 8), (byte) length};
        } else {
            header = new byte[] {tag, (byte) 0x83, (byte) (length >> 16), (byte) (length >> 8), (byte) length};
        }
        return concat(header, content);
    }

    private static byte[] concat(byte[]... parts) {
        int total = 0;
        for (byte[] part : parts) {
            total += part.length;
        }
        byte[] result = new byte[total];
        int offset = 0;
        for (byte[] part : parts) {
            System.arraycopy(part, 0, result, offset, part.length);
            offset += part.length;
        }
        return result;
    }

    private static String sha256(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private record StoreFile(String location, String password, String type) {}

    private static boolean isUnconstrained(MetadataListConstraints constraints) {
        return !constraints.hasFilter() && !constraints.hasLimit() && !constraints.hasOffset() && !constraints.hasObjectTypes();
    }

    private static boolean includesSupportedObjects(MetadataListConstraints constraints) {
        return constraints.includesTableLikeTypes() || constraints.objectTypeAllowed("PROCEDURE");
    }

    private static void appendDb2TableTypePredicate(StringBuilder sql, List<Object> args, MetadataListConstraints constraints) {
        List<String> types = new ArrayList<>();
        if (constraints.tableTypeAllowed("TABLE")) {
            types.add("T");
        }
        if (constraints.tableTypeAllowed("VIEW")) {
            types.add("V");
        }
        if (types.isEmpty()) {
            sql.append(" AND 1 = 0");
            return;
        }
        sql.append(" AND TYPE IN (").append(MetadataSqlSupport.placeholders(types.size())).append(")");
        args.addAll(types);
    }

    private static String db2TableType(String value) {
        String db2Type = value == null ? "" : value.trim();
        return switch (db2Type) {
            case "T" -> "TABLE";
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

    private static String trimToNull(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }

    private static String coalesce(String value) {
        return value == null ? "" : value;
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(Db2Agent::new).run();
    }
}

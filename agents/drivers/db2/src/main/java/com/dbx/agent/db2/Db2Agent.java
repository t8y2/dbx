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
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataSqlSupport;
import com.dbx.agent.MultiSessionJsonRpcServer;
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
import java.nio.file.attribute.PosixFilePermissions;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.KeyFactory;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.sql.Blob;
import java.sql.Clob;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Base64;
import java.util.concurrent.ConcurrentHashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Properties;
import java.util.Set;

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

    /** Set once per connection; every metadata query below branches on it. */
    private volatile boolean zosCatalog;

    @Override
    protected void afterConnect(ConnectParams params, java.sql.Connection connection) throws Exception {
        super.afterConnect(params, connection);
        zosCatalog = detectZosCatalog(connection);
    }

    /**
     * z/OS reports its release through SYSIBM.SYSDUMMY1 only in the SYSIBM
     * flavor; probe the catalog instead. `SYSIBM.SYSSCHEMATA` exists on LUW
     * (as a compatibility view) and not on z/OS, which is the cheapest
     * discriminator that does not require privileges.
     */
    private static boolean detectZosCatalog(java.sql.Connection connection) {
        try (java.sql.Statement stmt = connection.createStatement()) {
            stmt.executeQuery("SELECT 1 FROM SYSIBM.SYSSCHEMATA FETCH FIRST 1 ROWS ONLY").close();
            return false;
        } catch (SQLException notLuw) {
            // Fall through: check that the z/OS base table is there before trusting it.
        }
        try (java.sql.Statement stmt = connection.createStatement()) {
            stmt.executeQuery("SELECT NAME FROM SYSIBM.SYSTABLES FETCH FIRST 1 ROWS ONLY").close();
            return true;
        } catch (SQLException notZos) {
            return false;
        }
    }

    @Override
    public String getExplainInfo(String sql, String database, String schema, int timeoutSecs, String mode) {
        return unchecked(() -> Db2ExplainPlan.read(requireConnected(), sql, schema, timeoutSecs, mode));
    }
    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            // CURRENT SERVER is a special register and needs the space form.
            // The underscore spelling is accepted on LUW but rejected by z/OS
            // with SQLCODE -206 / SQLSTATE 42703, which broke database listing
            // on every z/OS connection until this was fixed.
            String sql = "SELECT CURRENT SERVER FROM SYSIBM.SYSDUMMY1";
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
            // z/OS has no schema object: a schema is just the CREATOR of a table.
            String sql = zosCatalog
                ? "SELECT DISTINCT CREATOR FROM SYSIBM.SYSTABLES ORDER BY CREATOR"
                : "SELECT SCHEMANAME FROM SYSCAT.SCHEMATA ORDER BY SCHEMANAME";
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
            if (zosCatalog) {
                // z/OS keeps the table type in TYPE; remarks live in a separate
                // table, so they are not fetched here.
                String zosSql = "SELECT NAME, TYPE FROM SYSIBM.SYSTABLES WHERE CREATOR = ? AND TYPE IN ('T','V','A','M','X') ORDER BY NAME";
                try (PreparedStatement stmt = requireConnected().prepareStatement(zosSql)) {
                    stmt.setString(1, schema);
                    try (ResultSet rs = stmt.executeQuery()) {
                        while (rs.next()) {
                            result.add(new TableInfo(rs.getString(1).trim(), zosTableType(rs.getString(2)), null));
                        }
                    }
                }
                return result;
            }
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
        // The LUW pushdown SQL does not match the z/OS catalog column names,
        // so filter the full list in Java instead.
        if (zosCatalog) {
            return normalized.filterTables(listTables(schema));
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

            // SYSROUTINES also holds functions; ROUTINETYPE='P' keeps only
            // procedures, matching what SYSCAT.PROCEDURES returns on LUW.
            String sql = zosCatalog
                ? "SELECT NAME, 'PROCEDURE' FROM SYSIBM.SYSROUTINES WHERE SCHEMA = ? AND ROUTINETYPE = 'P' ORDER BY NAME"
                : "SELECT PROCNAME, 'PROCEDURE' FROM SYSCAT.PROCEDURES WHERE PROCSCHEMA = ? ORDER BY PROCNAME";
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
        // Same reason as listTables: the LUW pushdown SQL does not match the
        // z/OS catalog column names, so filter the full list instead.
        if (zosCatalog) {
            return normalized.filterObjects(listObjects(schema));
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
            // z/OS uses SYSIBM.SYSVIEWS and SYSIBM.SYSROUTINES, and they differ from
            // LUW and from each other:
            //  - SYSVIEWS keys the schema as CREATOR, SYSROUTINES uses SCHEMA.
            //  - SYSVIEWS.TEXT is empty on z/OS. The definition is in STATEMENT,
            //    already formatted as a full CREATE VIEW statement.
            //  - Only SYSVIEWS splits a long definition over several SEQNO rows;
            //    SYSROUTINES has no SEQNO column (SQLCODE -208) and stores the
            //    whole body, which is empty for external procedures.
            String sql;
            if (zosCatalog) {
                sql = "VIEW".equals(normalizedType)
                    ? "SELECT STATEMENT FROM SYSIBM.SYSVIEWS WHERE CREATOR = ? AND NAME = ? ORDER BY SEQNO"
                    : "SELECT TEXT FROM SYSIBM.SYSROUTINES WHERE SCHEMA = ? AND NAME = ?";
            } else {
                sql = "VIEW".equals(normalizedType)
                    ? "SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?"
                    : "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ?";
            }
            String source;
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                stmt.setString(2, name);
                try (ResultSet rs = stmt.executeQuery()) {
                    if (zosCatalog) {
                        StringBuilder joined = new StringBuilder();
                        while (rs.next()) {
                            joined.append(coalesce(rs.getString(1)));
                        }
                        source = joined.toString();
                    } else {
                        source = rs.next() ? coalesce(rs.getString(1)) : "";
                    }
                }
            }
            return new ObjectSource(name, objectType, schema, source);
        });
    }

    @Override
    public List<ColumnInfo> getColumns(String schema, String table) {
        return unchecked(() -> {
            if (zosCatalog) {
                return zosColumns(schema, table);
            }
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

    private List<ColumnInfo> zosColumns(String schema, String table) throws SQLException {
        List<ColumnInfo> result = new ArrayList<>();
        // KEYSEQ is 0 for non-key columns and >=1 for primary-key members; it is
        // the only way z/OS exposes the PK flag without a second catalog join.
        String sql = "SELECT NAME, COLTYPE, LENGTH, SCALE, NULLS, KEYSEQ FROM SYSIBM.SYSCOLUMNS "
            + "WHERE TBCREATOR = ? AND TBNAME = ? ORDER BY COLNO";
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString(1).trim();
                    String typeName = trimToEmpty(rs.getString(2)).trim();
                    int rawLength = rs.getInt(3);
                    Integer length = rs.wasNull() ? null : rawLength;
                    int rawScale = rs.getInt(4);
                    Integer scale = rs.wasNull() ? null : rawScale;
                    int rawKeySeq = rs.getInt(6);
                    boolean primaryKey = !rs.wasNull() && rawKeySeq > 0;
                    result.add(new ColumnInfo(
                        name,
                        formatDataType(typeName, length, scale),
                        "Y".equals(trimToEmpty(rs.getString(5)).trim()),
                        null,
                        primaryKey,
                        null,
                        null,
                        NUMERIC_PRECISION_TYPES.contains(typeName) ? length : null,
                        NUMERIC_SCALE_TYPES.contains(typeName) ? scale : null,
                        CHARACTER_LENGTH_TYPES.contains(typeName) ? length : null
                    ));
                }
            }
        }
        return result;
    }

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
            // z/OS describes relationships in SYSIBM.SYSRELS / SYSIBM.SYSFOREIGNKEYS,
            // one row per column pair. SYSFOREIGNKEYS only stores the referencing
            // side, so ref_column is left empty here: resolving it would need a
            // second lookup into the referenced table's primary-key index.
            if (zosCatalog) {
                // SYSRELS names the owning schema CREATOR on z/OS; TBCREATOR is
                // the DB2 LUW spelling and fails there with SQLCODE -206.
                String relSql = "SELECT RELNAME, REFTBNAME, REFTBCREATOR FROM SYSIBM.SYSRELS "
                    + "WHERE CREATOR = ? AND TBNAME = ? ORDER BY RELNAME";
                String fkSql = "SELECT COLNAME FROM SYSIBM.SYSFOREIGNKEYS "
                    + "WHERE RELNAME = ? AND CREATOR = ? AND TBNAME = ? ORDER BY COLSEQ";
                try (PreparedStatement relStmt = requireConnected().prepareStatement(relSql)) {
                    relStmt.setString(1, schema);
                    relStmt.setString(2, table);
                    List<Object[]> relationships = new ArrayList<>();
                    try (ResultSet rs = relStmt.executeQuery()) {
                        while (rs.next()) {
                            relationships.add(new Object[] {
                                rs.getString(1).trim(), rs.getString(2).trim(), rs.getString(3).trim()
                            });
                        }
                    }
                    try (PreparedStatement fkStmt = requireConnected().prepareStatement(fkSql)) {
                        for (Object[] rel : relationships) {
                            String relName = (String) rel[0];
                            String refTable = (String) rel[1];
                            fkStmt.setString(1, relName);
                            fkStmt.setString(2, schema);
                            // RELNAME is only unique per table on z/OS: system-generated
                            // names such as IDENT are reused across dozens of tables in
                            // one schema. Without TBNAME the columns of every same-named
                            // relationship leak into this table's result.
                            fkStmt.setString(3, table);
                            try (ResultSet rs = fkStmt.executeQuery()) {
                                while (rs.next()) {
                                    result.add(new ForeignKeyInfo(
                                        relName,
                                        trimToEmpty(rs.getString(1)).trim(),
                                        refTable,
                                        ""
                                    ));
                                }
                            }
                        }
                    }
                }
                return result;
            }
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
            // SYSIBM.SYSTRIGGERS uses TBOWNER for the table schema on z/OS;
            // TBCREATOR raises SQLCODE -206 there.
            String sql = zosCatalog
                ? "SELECT NAME, TRIGEVENT, TRIGTIME FROM SYSIBM.SYSTRIGGERS WHERE TBOWNER = ? AND TBNAME = ? ORDER BY NAME"
                : "SELECT TRIGNAME, TRIGEVENT, TRIGTIME FROM SYSCAT.TRIGGERS WHERE TABSCHEMA = ? AND TABNAME = ? ORDER BY TRIGNAME";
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

    /**
     * z/OS SYSIBM.SYSTABLES.TYPE codes that DBX surfaces.
     *
     * <p>`A` is an alias and `M` is a materialized query table; conflating them
     * hid every MQT behind the alias label. Both are kept, but reported as what
     * they are so the UI can treat an MQT like the materialized view it is.
     */
    private static String zosTableType(String value) {
        String zosType = value == null ? "" : value.trim();
        return switch (zosType) {
            case "T" -> "TABLE";
            case "V" -> "VIEW";
            case "A" -> "ALIAS";
            case "M" -> "MATERIALIZED VIEW";
            case "X" -> "AUXILIARY TABLE";
            default -> zosType;
        };
    }

    private static String trimToNull(String value) {
        String trimmed = value == null ? null : value.trim();
        return trimmed == null || trimmed.isEmpty() ? null : trimmed;
    }

    private static String trimToEmpty(String value) {
        return value == null ? "" : value.trim();
    }

    private static String coalesce(String value) {
        return value == null ? "" : value;
    }

    // ==================== SSL ====================

    private static final String SSL_STORE_DIR = "dbx-db2-ssl";

    /**
     * JCC 11.5 only accepts JKS or PKCS12 stores and cannot read PEM directly.
     * The PEM certificate and key from the form are written to a temporary
     * PKCS12 store and its path is passed as a connection property. Properties
     * the user already declared in the extra URL parameters always win.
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
     * Whether the URL already declares a connection property. url_params is
     * appended by {@link #buildUrl}, and connection_string is a complete URL,
     * so both must be checked. Otherwise the same property appears in the URL
     * and in the Properties object, which JCC rejects with -4461 / SQLSTATE=42815.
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
            // connection_string looks like jdbc:db2://host:50001/SAMPLE:user=xxx,
            // so the key still carries the URL prefix. Only the part after the
            // last ':' is the real property name.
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

            // The password must be a pure function of the store contents.
            // An earlier version used a fresh UUID per call while the .p12 was
            // cached by content hash, so a cache hit returned the *new* password
            // for a file encrypted with the *old* one. JCC then failed with
            // -4461 on every second connection or reconnect with the same PEM.
            String digest = sha256(primaryBytes) + (keyBytes == null ? "" : "-" + sha256(keyBytes));
            String password = derivedStorePassword(digest);
            char[] secret = password.toCharArray();

            if (keyBytes == null) {
                List<Certificate> trustChain = readCertificates(primaryBytes);
                if (trustChain.isEmpty()) {
                    // An empty trust store would still be written and handed to
                    // JCC, and the handshake would then fail with an unrelated
                    // "certificate not trusted" error instead of pointing at the
                    // file the user actually picked.
                    throw new IllegalArgumentException(role + " file " + primaryPath + " contains no certificate");
                }
                int index = 0;
                for (Certificate cert : trustChain) {
                    store.setCertificateEntry("ca-" + index++, cert);
                }
            } else {
                // A client certificate PEM usually carries the leaf plus the
                // issuing chain. generateCertificate() would silently drop
                // everything after the first block and the handshake then fails
                // on servers that do not have the intermediate installed.
                List<Certificate> chain = readCertificates(primaryBytes);
                if (chain.isEmpty()) {
                    throw new IllegalArgumentException(role + " file " + primaryPath + " contains no certificate");
                }
                store.setKeyEntry("client", readPrivateKey(keyBytes), secret, chain.toArray(new Certificate[0]));
            }

            Path target = storeDirectory().resolve(role + "-" + digest + ".p12");
            Path tmp = Files.createTempFile(storeDirectory(), role + "-", ".tmp");
            try (OutputStream out = Files.newOutputStream(tmp)) {
                store.store(out, secret);
            }
            Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            return new StoreFile(target.toAbsolutePath().toString(), password, "PKCS12");
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException(
                "Failed to build " + role + " store from " + primaryPath + ": " + e.getMessage(), e);
        }
    }

    /**
     * Passphrase for the generated PKCS12 store, derived from the store's own
     * content hash. Same inputs always produce the same password, which is what
     * makes the on-disk cache safe to reuse.
     *
     * <p>This is not a secret: the .p12 lives in a private temp directory and
     * anyone who can read it can read the source PEM too. Its only job is to
     * satisfy JCC's integrity check without ever drifting out of sync with the
     * cached file.
     */
    private static String derivedStorePassword(String digest) throws Exception {
        byte[] seed = MessageDigest.getInstance("SHA-256")
            .digest(("dbx-db2-ssl-store:" + digest).getBytes(StandardCharsets.UTF_8));
        return HexFormat.of().formatHex(seed).substring(0, 32);
    }

    /**
     * Parse every {@code -----BEGIN CERTIFICATE-----} block in a PEM.
     *
     * <p>Deliberately does not use {@code generateCertificates()} on the whole
     * byte array: when the same file also holds a private key block, that call
     * reports the key block as a parse error on some JDKs, and it gives no
     * ordering guarantee for chain assembly. Splitting on the armour first keeps
     * one bad block from discarding the rest of the chain.
     */
    private static List<Certificate> readCertificates(byte[] pem) throws Exception {
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        String text = new String(pem, StandardCharsets.ISO_8859_1);
        List<Certificate> certificates = new ArrayList<>();
        int cursor = 0;
        while (true) {
            int begin = text.indexOf("-----BEGIN CERTIFICATE-----", cursor);
            if (begin < 0) {
                break;
            }
            int end = text.indexOf("-----END CERTIFICATE-----", begin);
            if (end < 0) {
                throw new IllegalArgumentException("Unterminated PEM certificate block");
            }
            end += "-----END CERTIFICATE-----".length();
            String block = text.substring(begin, end);
            certificates.add(factory.generateCertificate(new ByteArrayInputStream(block.getBytes(StandardCharsets.ISO_8859_1))));
            cursor = end;
        }
        return certificates;
    }

    private static Path storeDirectory() throws Exception {
        Path dir = Paths.get(System.getProperty("java.io.tmpdir"), SSL_STORE_DIR);
        Files.createDirectories(dir);
        // The store holds a private key when a client key is supplied, so keep
        // it owner-only. On Windows this throws UnsupportedOperationException;
        // the temp dir there is already per-user and ACL-protected.
        try {
            Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("rwx------"));
        } catch (UnsupportedOperationException ignored) {
            // Windows / non-POSIX filesystem.
        }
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

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(Db2Agent::new).run();
    }
}

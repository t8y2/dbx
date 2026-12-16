package com.dbx.agent.db2;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.ConstraintInfo;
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
import java.nio.file.attribute.FileTime;
import java.nio.file.attribute.PosixFilePermissions;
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
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.stream.Stream;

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

    /**
     * Driver profile that selects the z/OS catalog surface explicitly. The
     * connection form writes this value, so a z/OS connection never depends on
     * the catalog probe and a LUW connection never runs the z/OS branches.
     */
    private static final String ZOS_DRIVER_PROFILE = "db2-zos";
    /**
     * SYSIBM.SYSTABLES.TYPE values DBX surfaces on z/OS. Every code here must
     * have a branch in {@link #zosTableType}: a code without one reaches the
     * client as a bare letter, and a code whose label does not contain "TABLE"
     * or "VIEW" is dropped by any table-type filter once it normalises to no
     * known kind.
     *
     * <p>This is the documented set. T/V/A/M/X/G actually appear on the DSN4
     * subsystem; H (history), R (archive), C (clone), D (accelerator-only) and P
     * (XML implicit) have no rows there, so their labels cannot be checked
     * against real data - P did turn up on a second catalog pass. They are
     * listed anyway so a subsystem that has them shows them instead of hiding
     * the table from the tree entirely, which is what an unlisted code does.
     */
    private static final String ZOS_TABLE_TYPES = "'T','V','A','M','X','G','P','H','R','C','D'";
    /**
     * SYSIBM.SYSINDEXES.UNIQUERULE values that make an index unique.
     *
     * <p>Verified against a live catalog, where the rule and the constraint it
     * carries line up as follows:
     * <pre>
     *   rule  constraint      count
     *   C     UNIQUE           15
     *   R     UNIQUE            2
     *   P     PRIMARY KEY   11376
     *   P     (none)         2078
     *   U     (none)         2607
     *   N     (none)            7
     *   G     (none)            1
     *   X     (none)            1
     *   D     (none)         4386
     * </pre>
     *
     * <p>R and G are included. R is a unique index kept in random order - both
     * of its rows carry a UNIQUE constraint - so omitting it reported two real
     * unique indexes as non-unique. G is the index DB2 generates for a ROWID or
     * identity column and is unique by construction.
     *
     * <p>N is deliberately <b>not</b> included. It was reported as a missing
     * unique rule on the theory that N indexes are "unique but allow NULL", but
     * the catalog does not support that: measured on the 4.7M-row
     * CNVENDOR.SAMS_PO_MGMT, the N index XSMPOMG4 has FULLKEYCARDF 4738229
     * against 4738354 rows and a COUNT(DISTINCT) of every key column returns
     * 4738354 - one distinct key per row, no duplicates at all - yet the rule is
     * still N and there is no constraint. That is the opposite of what a
     * uniqueness claim needs: N is the code DB2 uses for an index that is
     * declared non-unique, and this one happens to hold unique values because
     * the data does. Encoding N as unique would report other N indexes as
     * unique when their data is not, which is the error a catalog-driven UI must
     * not make.
     *
     * <p>Note that P does not imply a primary key: 2078 primary indexes have no
     * SYSTABCONST row, because P only means "unique with no nullable key".
     * Use SYSTABCONST for the primary-key flag.
     */
    private static final Set<String> ZOS_UNIQUE_INDEX_RULES = Set.of("P", "U", "C", "X", "R", "G");
    /**
     * SYSIBM.SYSCOLUMNS.DEFAULT source codes understood by
     * {@link #zosDefaultLiteral}: the constant codes (1, 3, 4) whose text is in
     * DEFAULTVALUE, and the generated-default codes (A, B, D, E, F, I, J, K, L,
     * Q, R, X, d) whose DEFAULTVALUE is blank. Verified against a live catalog.
     * A code outside this set is treated as "no explicit default" rather than
     * rendering its DEFAULTVALUE as a literal.
     */
    private static final Set<String> KNOWN_DEFAULT_CODES =
        Set.of("1", "3", "4", "A", "B", "D", "E", "F", "I", "J", "K", "L", "Q", "R", "X", "d");

    /** Set once per connection; every z/OS metadata query branches on it. */
    private volatile boolean zosCatalog;

    /**
     * Whether this connection targets z/OS, taken from the driver profile alone.
     * <p>The profile is set by the connection form and travels in ConnectParams,
     * so it is present for every connection created or edited through the UI. A
     * connection that reaches here without it is treated as LUW, which matches
     * how this driver behaved before z/OS support existed.
     */
    @Override
    protected void afterConnect(ConnectParams params, java.sql.Connection connection) throws Exception {
        super.afterConnect(params, connection);
        zosCatalog = isZosDriverProfile(params.getDriver_profile());
    }

    private static boolean isZosDriverProfile(String driverProfile) {
        return driverProfile != null && ZOS_DRIVER_PROFILE.equalsIgnoreCase(driverProfile.trim());
    }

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
        // JCC -4461 (SQLSTATE=42815): a property may not be supplied twice, once in
        // the JDBC URL and once in the Properties object. url_params and
        // connection_string both end up inside the URL, so any key they declare
        // must be dropped here.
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
        // Reset the catalog surface so a pooled agent that later serves a LUW
        // connection does not keep answering with the z/OS SQL.
        zosCatalog = false;
    }

    @Override
    public String getExplainInfo(String sql, String database, String schema, int timeoutSecs, String mode) {
        return unchecked(() -> Db2ExplainPlan.read(requireConnected(), sql, schema, timeoutSecs, mode));
    }
    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            // z/OS only accepts the special register spelling with a space;
            // CURRENT_SERVER raises SQLCODE -206 (SQLERRMC=CURRENT_SERVER).
            String sql = zosCatalog
                ? "SELECT CURRENT SERVER FROM SYSIBM.SYSDUMMY1"
                : "SELECT CURRENT_SERVER FROM SYSIBM.SYSDUMMY1";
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
            // SYSCAT does not exist on z/OS (SQLCODE -204) and neither does
            // SYSIBM.SYSSCHEMATA: only SYSSCHEMATA is absent while the three base
            // catalogues that carry a schema column are not. z/OS also rejects
            // "SELECT S FROM (...) T", so the branches stay a plain UNION.
            String sql = zosCatalog
                ? "SELECT DISTINCT CREATOR FROM SYSIBM.SYSTABLES"
                    + " UNION SELECT DISTINCT CREATOR FROM SYSIBM.SYSVIEWS"
                    + " UNION SELECT DISTINCT SCHEMA FROM SYSIBM.SYSROUTINES"
                    + " ORDER BY 1"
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
            // z/OS keeps the object type in SYSIBM.SYSTABLES.TYPE and the comment
            // in REMARKS of the same row, so one query still serves both.
            String sql = zosCatalog
                ? "SELECT NAME, TYPE, REMARKS FROM SYSIBM.SYSTABLES WHERE CREATOR = ? AND TYPE IN ("
                    + ZOS_TABLE_TYPES + ") ORDER BY NAME"
                : "SELECT TABNAME, TYPE, REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TYPE IN ('T','V') ORDER BY TABNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                stmt.setString(1, schema);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String db2Type = rs.getString(2).trim();
                        String type = zosTableType(db2Type);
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
        // The constrained path is written against SYSCAT, which z/OS does not have.
        // Rather than mirror the paging SQL for SYSIBM as well, filter the already
        // correct z/OS listing in memory: a schema holds far less than the paging
        // threshold, and this keeps one SQL dialect per catalog surface.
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

            // z/OS has no SYSCAT.PROCEDURES (-204) and keeps routines in
            // SYSIBM.SYSROUTINES, whose schema column is SCHEMA rather than a
            // SCHEMA-suffixed name like PROCSCHEMA.
            //
            // SYSROUTINES holds functions and stored procedures side by side, so
            // ROUTINETYPE has to be filtered: this method reports procedures and
            // everything it returns is labelled 'PROCEDURE'. Without the filter a
            // schema that mixes both lists its functions as procedures too, and a
            // function overloaded on different signatures shows up once per
            // signature under the same name (SYSTOOLS returned 14 rows, 13 of them
            // functions and one name repeated, against a single real procedure).
            // SYSCAT.PROCEDURES needs no such filter because it only holds
            // procedures in the first place.
            String sql = zosCatalog
                ? "SELECT NAME, 'PROCEDURE' FROM SYSIBM.SYSROUTINES"
                    + " WHERE SCHEMA = ? AND ROUTINETYPE = 'P' ORDER BY NAME"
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
        // Same reasoning as listTables: this branch is SYSCAT-only, so filter the
        // z/OS listing in memory instead of duplicating the SQL for SYSIBM.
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
            String source;
            if (zosCatalog) {
                // z/OS keeps definitions in SYSIBM.SYSVIEWS / SYSIBM.SYSROUTINES,
                // where the schema column is CREATOR for views and SCHEMA for
                // routines.
                //
                // The view definition lives in STATEMENT, not TEXT: on this
                // platform TEXT and SEQNO are documented as "not used", and a live
                // catalog confirms it - every one of 648 SYSVIEWS rows has TEXT
                // blank (1500 spaces) and STATEMENT filled. Reading TEXT returned an
                // empty string for every view, which also emptied anything generated
                // from the retrieved source. STATEMENT is a CLOB, so it is narrowed
                // with SUBSTR before the CAST; the widest view seen is 9554 bytes.
                //
                // SUBSTR pads a short value with blanks up to the requested length,
                // so the result is trimmed back: without it every view source came
                // back as exactly 32704 characters with the definition followed by
                // 23000 blanks, which also broke any diff against the same view.
                //
                // The routine branch keeps TEXT, which is populated there: also
                // verified against the live catalog. Its bound differs because that
                // TEXT is a LOB rather than a VARCHAR.
                if ("VIEW".equals(normalizedType)) {
                    String sql = "SELECT RTRIM(CAST(SUBSTR(STATEMENT,1,32704) AS VARCHAR(32704))) AS TXT "
                        + "FROM SYSIBM.SYSVIEWS WHERE CREATOR = ? AND NAME = ?";
                    try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                        stmt.setString(1, schema);
                        stmt.setString(2, name);
                        try (ResultSet rs = stmt.executeQuery()) {
                            source = rs.next() ? coalesce(rs.getString(1)) : "";
                        }
                    }
                } else {
                    String sql = "SELECT CAST(SUBSTR(TEXT,1,32704) AS VARCHAR(32704)) AS TXT "
                        + "FROM SYSIBM.SYSROUTINES WHERE SCHEMA = ? AND NAME = ?";
                    try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                        stmt.setString(1, schema);
                        stmt.setString(2, name);
                        try (ResultSet rs = stmt.executeQuery()) {
                            source = rs.next() ? coalesce(rs.getString(1)) : "";
                        }
                    }
                }
                return new ObjectSource(name, objectType, schema, source);
            }
            // View definitions live in SYSCAT.VIEWS; SYSCAT.ROUTINES only covers procedures and functions.
            String sql = "VIEW".equals(normalizedType)
                ? "SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?"
                : "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ?";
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
            // z/OS has no SYSCAT.KEYCOLUSE/TABCONST (-204). Primary key columns are
            // reachable through the constraint's backing index in SYSIBM.SYSKEYS.
            //
            // SYSTABCONST alone is not enough: 2078 of the 13454 primary indexes in a
            // live catalog have no SYSTABCONST row at all, and for those the column
            // list came back empty, so the tree showed no primary key. The index is
            // the authority when the constraint is missing, which is why the second
            // branch reads UNIQUERULE 'P' directly.
            //
            // The constraint branch is preferred when both exist because a table can
            // carry more than one index with UNIQUERULE 'P' - that value means
            // "unique with no nullable key", not "primary key" - and only
            // SYSTABCONST says which one backs the declared constraint. The index
            // branch is restricted to tables with no constraint so it cannot add a
            // competing index's columns.
            String pkSql = zosCatalog
                ? "SELECT K.COLNAME FROM SYSIBM.SYSKEYS K "
                    + "JOIN SYSIBM.SYSINDEXES I ON I.NAME = K.IXNAME AND I.CREATOR = K.IXCREATOR "
                    + "WHERE I.UNIQUERULE = 'P' AND I.TBCREATOR = ? AND I.TBNAME = ? "
                    + "AND NOT EXISTS (SELECT 1 FROM SYSIBM.SYSTABCONST C "
                    + "  WHERE C.TYPE = 'P' AND C.TBCREATOR = ? AND C.TBNAME = ?) "
                    + "UNION "
                    + "SELECT K.COLNAME FROM SYSIBM.SYSTABCONST C "
                    + "JOIN SYSIBM.SYSKEYS K ON K.IXNAME = C.IXNAME AND K.IXCREATOR = C.IXOWNER "
                    + "WHERE C.TYPE = 'P' AND C.TBCREATOR = ? AND C.TBNAME = ?"
                : """
                SELECT kc.COLNAME FROM SYSCAT.KEYCOLUSE kc
                JOIN SYSCAT.TABCONST tc ON kc.CONSTNAME = tc.CONSTNAME AND kc.TABSCHEMA = tc.TABSCHEMA AND kc.TABNAME = tc.TABNAME
                WHERE tc.TYPE = 'P' AND tc.TABSCHEMA = ? AND tc.TABNAME = ?
                """.stripIndent().trim();
            try (PreparedStatement stmt = requireConnected().prepareStatement(pkSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                if (zosCatalog) {
                    stmt.setString(3, schema);
                    stmt.setString(4, table);
                    stmt.setString(5, schema);
                    stmt.setString(6, table);
                }
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        pkColumns.add(rs.getString(1).trim());
                    }
                }
            }

            List<ColumnInfo> result = new ArrayList<>();
            // z/OS spells the table schema TBCREATOR and keeps the ordinal in COLNO,
            // the same column names as LUW but under SYSIBM instead of SYSCAT.
            // z/OS spells the column DEFAULT as a one-character source code ('N'
            // none, 'Y' null, '1' constant, '4' integer, '3' decimal, ...) and keeps
            // the value itself in DEFAULTVALUE. Selecting DEFAULT there returned
            // 'N' as if it were the default, which also produced DEFAULT N in the
            // generated DDL and made it fail with SQLCODE -104.
            String colSql = zosCatalog
                ? "SELECT NAME, TYPENAME, COLTYPE, NULLS, DEFAULTVALUE AS DEFAULT, DEFAULT AS DEFAULT_SOURCE, "
                    + "LENGTH, LENGTH2, SCALE, REMARKS "
                    + "FROM SYSIBM.SYSCOLUMNS WHERE TBCREATOR = ? AND TBNAME = ? ORDER BY COLNO"
                : """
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
                        // z/OS calls the column NAME; LUW calls it COLNAME.
                        String name = (zosCatalog ? rs.getString(1) : rs.getString("COLNAME")).trim();
                        String typeName = zosCatalog ? zosTypeName(rs) : rs.getString(2).trim();
                        Integer length = intObject(rs, "LENGTH");
                        Integer scale = intObject(rs, "SCALE");
                        ZosType zosType = zosCatalog
                            ? zosType(typeName, length, intObject(rs, "LENGTH2"), scale)
                            : null;
                        String dataType = zosCatalog
                            ? zosType.sqlType()
                            : formatDataType(typeName, length, scale);

                        String rawDefault = metadataString(rs, "DEFAULT");
                        boolean nullable = "Y".equals(trimToEmpty(rs.getString("NULLS")).trim());
                        String defaultValue;
                        if (zosCatalog) {
                            // DEFAULT is a source code on z/OS, not the value: the
                            // text lives in DEFAULTVALUE, aliased to DEFAULT here.
                            // The value is not trimmed - a CHAR default of ' ' is
                            // real data, and blank-versus-absent depends on NULLS.
                            defaultValue = zosDefaultLiteral(
                                zosType,
                                metadataString(rs, "DEFAULT_SOURCE"),
                                rawDefault,
                                !nullable);
                        } else {
                            defaultValue = trimNullable(rawDefault);
                        }

                        result.add(new ColumnInfo(
                            name,
                            dataType,
                            nullable,
                            defaultValue,
                            pkColumns.contains(name),
                            null,
                            metadataString(rs, "REMARKS"),
                            zosCatalog
                                ? zosType.numericPrecision()
                                : (NUMERIC_PRECISION_TYPES.contains(typeName) ? length : null),
                            zosCatalog
                                ? zosType.numericScale()
                                : (NUMERIC_SCALE_TYPES.contains(typeName) ? scale : null),
                            zosCatalog
                                ? zosType.characterLength()
                                : (CHARACTER_LENGTH_TYPES.contains(typeName) ? length : null)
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
            if (zosCatalog) {
                return zosIndexes(schema, table);
            }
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
    public String getTableComment(String schema, String table) {
        return unchecked(() -> {
            // z/OS keeps the comment in SYSIBM.SYSTABLES.REMARKS; SYSCAT.TABLES is
            // absent there (-204), which made this optional lookup surface as HTTP
            // 500 after every query.
            String sql = zosCatalog
                ? "SELECT REMARKS FROM SYSIBM.SYSTABLES WHERE CREATOR = ? AND NAME = ? AND TYPE IN ("
                    + ZOS_TABLE_TYPES + ")"
                : "SELECT REMARKS FROM SYSCAT.TABLES WHERE TABSCHEMA = ? AND TABNAME = ?";
            try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                // Both catalogs compare these columns case-sensitively: a lowercase
                // predicate matches 0 rows on z/OS even though the uppercase object
                // exists, and callers do pass lowercase names. Retry with upper case
                // before reporting "no comment", mirroring db2_table_comment.
                for (Object[] names : new Object[][] {
                    {schema, table},
                    {schema == null ? null : schema.trim().toUpperCase(Locale.ROOT),
                     table == null ? null : table.trim().toUpperCase(Locale.ROOT)}
                }) {
                    stmt.setString(1, (String) names[0]);
                    stmt.setString(2, (String) names[1]);
                    try (ResultSet rs = stmt.executeQuery()) {
                        if (!rs.next()) {
                            continue;
                        }
                        String comment = metadataString(rs, 1);
                        if (comment != null && !comment.trim().isEmpty()) {
                            return comment;
                        }
                    }
                }
                return null;
            }
        });
    }

    @Override
    public List<ConstraintInfo> listConstraints(String schema, String table) {
        return unchecked(() -> {
            if (!zosCatalog) {
                throw new UnsupportedOperationException("Constraint metadata is not supported by this driver");
            }
            List<ConstraintInfo> result = new ArrayList<>();
            // z/OS has no SYSCAT.TABCONST/KEYCOLUSE. Primary and unique constraints
            // come from SYSIBM.SYSTABCONST, whose key columns are only reachable
            // through the backing index in SYSIBM.SYSKEYS.
            String tableConstraintSql = "SELECT C.CONSTNAME, C.TYPE, K.COLNAME, K.COLSEQ "
                + "FROM SYSIBM.SYSTABCONST C "
                + "LEFT JOIN SYSIBM.SYSKEYS K ON K.IXNAME = C.IXNAME AND K.IXCREATOR = C.IXOWNER "
                + "WHERE C.TBCREATOR = ? AND C.TBNAME = ? AND C.TYPE IN ('P','U') "
                + "ORDER BY C.CONSTNAME, K.COLSEQ";
            Map<String, String> typeByName = new LinkedHashMap<>();
            Map<String, List<String>> columnsByName = new LinkedHashMap<>();
            try (PreparedStatement stmt = requireConnected().prepareStatement(tableConstraintSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        String name = trimToEmpty(rs.getString(1)).trim();
                        if (name.isEmpty()) {
                            continue;
                        }
                        typeByName.putIfAbsent(name, trimToEmpty(rs.getString(2)).trim());
                        columnsByName.computeIfAbsent(name, key -> new ArrayList<>());
                        String column = trimToEmpty(rs.getString(3)).trim();
                        if (!column.isEmpty()) {
                            columnsByName.get(name).add(column);
                        }
                    }
                }
            }
            for (Map.Entry<String, String> entry : typeByName.entrySet()) {
                String type = "P".equals(entry.getValue()) ? "PRIMARY KEY" : "UNIQUE";
                result.add(new ConstraintInfo(
                    entry.getKey(),
                    type,
                    "",
                    columnsByName.getOrDefault(entry.getKey(), List.of()),
                    null,
                    null,
                    null,
                    null
                ));
            }
            // CHECK constraints only live in SYSIBM.SYSCHECKS on z/OS; they have no
            // SYSTABCONST row. TBOWNER is the z/OS spelling of the table schema.
            String checkSql = "SELECT CHECKNAME, CHECKCONDITION FROM SYSIBM.SYSCHECKS "
                + "WHERE TBOWNER = ? AND TBNAME = ? ORDER BY CHECKNAME";
            try (PreparedStatement stmt = requireConnected().prepareStatement(checkSql)) {
                stmt.setString(1, schema);
                stmt.setString(2, table);
                try (ResultSet rs = stmt.executeQuery()) {
                    while (rs.next()) {
                        result.add(new ConstraintInfo(
                            trimToEmpty(rs.getString(1)).trim(),
                            "CHECK",
                            trimToEmpty(rs.getString(2)).trim(),
                            List.of(),
                            null,
                            null,
                            null,
                            null
                        ));
                    }
                }
            }
            // Referential constraints are reported by listForeignKeys, which owns the
            // SYSRELS/SYSFOREIGNKEYS lookup; they are not duplicated here.
            return result;
        });
    }

    /**
     * z/OS splits index metadata across two catalogs: SYSIBM.SYSINDEXES holds the
     * header (NAME, UNIQUERULE) and SYSIBM.SYSKEYS has one row per key column.
     * There is no COLNAMES column, and SYSCAT.INDEXES does not exist (-204).
     *
     * <p>UNIQUERULE alone is not enough: a UNIQUE or PRIMARY KEY constraint is
     * backed by an index whose rule is C or R, not U. The constraint catalog is
     * authoritative for is_primary, and the rule whitelist covers the rest.
     */
    private List<IndexInfo> zosIndexes(String schema, String table) throws SQLException {
        // The constraint type comes from a correlated scalar subquery rather than a
        // second LEFT JOIN: joining both SYSKEYS and SYSTABCONST multiplies the rows
        // by the number of constraints on the index, duplicating key columns.
        // FETCH FIRST keeps it to one row and the ORDER BY lets PRIMARY KEY win.
        String sql = "SELECT I.NAME, I.UNIQUERULE, K.COLNAME, K.COLSEQ, K.ORDERING, "
            + "(SELECT C.TYPE FROM SYSIBM.SYSTABCONST C "
            + "  WHERE C.IXNAME = I.NAME AND C.IXOWNER = I.CREATOR "
            + "    AND C.TBCREATOR = I.TBCREATOR AND C.TBNAME = I.TBNAME "
            + "  ORDER BY CASE WHEN C.TYPE = 'P' THEN 0 ELSE 1 END "
            + "  FETCH FIRST 1 ROW ONLY) "
            + "FROM SYSIBM.SYSINDEXES I "
            + "LEFT JOIN SYSIBM.SYSKEYS K ON K.IXNAME = I.NAME AND K.IXCREATOR = I.CREATOR "
            + "WHERE I.TBCREATOR = ? AND I.TBNAME = ? ORDER BY I.NAME, K.COLSEQ";
        Map<String, String> ruleByName = new LinkedHashMap<>();
        Map<String, String> constraintTypeByName = new LinkedHashMap<>();
        Map<String, List<String>> columnsByName = new LinkedHashMap<>();
        Map<String, List<String>> directionsByName = new LinkedHashMap<>();
        try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, table);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = trimToEmpty(rs.getString(1)).trim();
                    if (name.isEmpty()) {
                        continue;
                    }
                    ruleByName.putIfAbsent(name, trimToEmpty(rs.getString(2)).trim());
                    String constraintType = trimToEmpty(rs.getString(6)).trim();
                    if (!constraintType.isEmpty()) {
                        constraintTypeByName.putIfAbsent(name, constraintType);
                    }
                    columnsByName.computeIfAbsent(name, key -> new ArrayList<>());
                    directionsByName.computeIfAbsent(name, key -> new ArrayList<>());
                    String column = trimToEmpty(rs.getString(3)).trim();
                    // A LEFT JOIN row without a SYSKEYS match still describes an
                    // index, just without key columns; skip only the column part.
                    if (column.isEmpty()) {
                        continue;
                    }
                    columnsByName.get(name).add(column);
                    // ORDERING is 'A', 'D', or blank when no direction is recorded;
                    // blank means the default ascending.
                    directionsByName.get(name).add("D".equals(trimToEmpty(rs.getString(5)).trim()) ? "DESC" : "ASC");
                }
            }
        }
        List<IndexInfo> result = new ArrayList<>();
        for (Map.Entry<String, List<String>> entry : columnsByName.entrySet()) {
            String name = entry.getKey();
            String rule = ruleByName.getOrDefault(name, "");
            String constraintType = constraintTypeByName.get(name);
            // is_primary must come from the constraint catalog, not UNIQUERULE: on
            // z/OS 'P' means "unique with no nullable key columns", which a plain
            // CREATE UNIQUE INDEX also produces. Reporting those as primary keys
            // made the index page disagree with the empty constraint list.
            boolean primary = "P".equals(constraintType);
            boolean unique = ZOS_UNIQUE_INDEX_RULES.contains(rule);
            IndexInfo index = new IndexInfo(name, entry.getValue(), unique, primary, null, null, null, null);
            index.setConstraint_backed(constraintType != null);
            List<String> directions = directionsByName.get(name);
            index.setKey_directions(directions == null ? null : directions);
            result.add(index);
        }
        return result;
    }

    @Override
    public List<ForeignKeyInfo> listForeignKeys(String schema, String table) {
        return unchecked(() -> {
            List<ForeignKeyInfo> result = new ArrayList<>();
            if (zosCatalog) {
                // z/OS describes relationships in SYSIBM.SYSRELS / SYSIBM.SYSFOREIGNKEYS,
                // and SYSFOREIGNKEYS only stores the referencing side. The referenced
                // column comes from the referenced table's primary key, joined by COLSEQ.
                //
                // The parent is identified by REFTBCREATOR + REFTBNAME, never by name
                // alone. A table name is not unique across schemas - STR_PROV_STR_XREF
                // lives in 7 of them - and the schemas do not hold the same key: for
                // STAGE_PRICING_ACTN the CNPRICE owner has a 4-column primary key while
                // CNSPRICE has one column. Matching on name and picking one owner by
                // MIN(TBCREATOR) resolved 4 real foreign keys against the wrong table,
                // so their referenced column came back as an unrelated column of the
                // same position.
                //
                // The primary key is read from SYSINDEXES (UNIQUERULE 'P') rather than
                // SYSTABCONST: some tables have a primary index with no SYSTABCONST row,
                // which silently drops the referenced column. IXNAME/IXOWNER would name
                // the parent key index directly, but on this platform they are blank for
                // all but 3 of 8859 SYSRELS rows, so the primary index is used instead.
                String sql = "SELECT R.RELNAME, R.REFTBNAME, F.COLNAME AS FK_COL, K.COLNAME AS REF_COL "
                    + "FROM SYSIBM.SYSRELS R "
                    + "JOIN SYSIBM.SYSFOREIGNKEYS F ON F.RELNAME = R.RELNAME "
                    + "AND F.CREATOR = R.CREATOR AND F.TBNAME = R.TBNAME "
                    + "LEFT JOIN SYSIBM.SYSINDEXES I ON I.TBNAME = R.REFTBNAME "
                    + "AND I.TBCREATOR = R.REFTBCREATOR AND I.UNIQUERULE = 'P' "
                    + "LEFT JOIN SYSIBM.SYSKEYS K ON K.IXNAME = I.NAME "
                    + "AND K.IXCREATOR = I.CREATOR AND K.COLSEQ = F.COLSEQ "
                    + "WHERE R.CREATOR = ? AND R.TBNAME = ? ORDER BY R.RELNAME, F.COLSEQ";
                try (PreparedStatement stmt = requireConnected().prepareStatement(sql)) {
                    stmt.setString(1, schema);
                    stmt.setString(2, table);
                    try (ResultSet rs = stmt.executeQuery()) {
                        while (rs.next()) {
                            result.add(new ForeignKeyInfo(
                                trimToEmpty(rs.getString(1)).trim(),
                                trimToEmpty(rs.getString(3)).trim(),
                                trimToEmpty(rs.getString(2)).trim(),
                                trimToEmpty(rs.getString(4)).trim()
                            ));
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
            // z/OS keeps triggers in SYSIBM.SYSTRIGGERS; TBOWNER is the schema
            // column there and TBCREATOR raises SQLCODE -206.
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

    /**
     * Translate a z/OS table type code into the label the tree renders.
     *
     * <p>{@link #ZOS_TABLE_TYPES} admits six codes, and returning the raw letter
     * for the five that are not T or V shows "A", "M", "X" and "G" in the object
     * tree. `A` is an alias, `M` is a materialized query table and `G` is a
     * declared global temporary table; reporting them by name keeps an MQT
     * recognisable as the materialized view it is.
     *
     * <p>The `G` label deliberately ends in "TABLE". {@code MetadataListConstraints}
     * normalises a table type by looking for "MATERIALIZED"/"TABLE"/"VIEW", so
     * "GLOBAL TEMPORARY" would normalise to itself and then be dropped by every
     * table-type filter - the table would appear unfiltered and vanish as soon as
     * the user picked "tables only". "GLOBAL TEMPORARY TABLE" normalises to
     * TABLE and survives.
     */
    private static String zosTableType(String value) {
        String zosType = value == null ? "" : value.trim();
        return switch (zosType) {
            case "T" -> "TABLE";
            case "V" -> "VIEW";
            case "A" -> "ALIAS";
            case "M" -> "MATERIALIZED VIEW";
            case "X" -> "AUXILIARY TABLE";
            case "G" -> "GLOBAL TEMPORARY TABLE";
            case "P" -> "TABLE";
            // Archive, history, clone and accelerator-only tables. Each label has
            // to keep the word TABLE: MetadataListConstraints normalises a type by
            // looking for MATERIALIZED/VIEW/TABLE, and a label that matches none of
            // them stays as-is and is then dropped by every table-type filter -
            // the table would look unfiltered and vanish once the user picked
            // "tables only".
            case "H" -> "HISTORY TABLE";
            case "R" -> "ARCHIVE TABLE";
            case "C" -> "CLONE TABLE";
            case "D" -> "ACCELERATOR TABLE";
            default -> zosType;
        };
    }

    /**
     * Read a z/OS column's catalog type name.
     *
     * <p>z/OS puts the type in TYPENAME, but it is blank for a large part of the
     * catalog - tens of thousands of columns, every one of which has COLTYPE
     * set. When TYPENAME is blank the generated DDL lost the type entirely and
     * rendered a bare value where the type should be, so the DDL did not run.
     * COLTYPE is the same value padded, so it is the fallback.
     *
     * <p>This is the catalog vocabulary, not SQL. {@link #zosType} translates it;
     * on z/OS the two are never the same string for every type.
     */
    private static String zosTypeName(ResultSet rs) throws SQLException {
        String typeName = rs.getString("TYPENAME");
        if (typeName != null && !typeName.trim().isEmpty()) {
            return typeName.trim();
        }
        String colType = rs.getString("COLTYPE");
        return colType == null ? "" : colType.trim();
    }

    /**
     * A z/OS catalog type translated into the SQL type it stands for, together
     * with the length, precision and scale that belong to it.
     *
     * <p>z/OS spells several types differently from LUW and shortens others, and
     * passing the catalog spelling through produced DDL that does not run:
     * {@code TIMESTMP} is not a type ({@code -204}), {@code VARG(10)} and
     * {@code VARBIN(4)} are syntax errors ({@code -104}), and a LOB came out as
     * {@code CLOB(4)} - the 4-byte descriptor in LENGTH, not the 2097152 the
     * column really holds, which is in LENGTH2.
     *
     * @param sqlType          a type name accepted by Db2 for z/OS
     * @param numericPrecision precision for DdlBuilder; null when not numeric
     * @param numericScale     scale for DdlBuilder; null when the type has none
     * @param characterLength  length in characters/bytes for DdlBuilder
     */
    private record ZosType(
        String sqlType,
        Integer numericPrecision,
        Integer numericScale,
        Integer characterLength
    ) {}

    /**
     * Translate a z/OS catalog type into its SQL type.
     *
     * <p>Every branch is driven by the values a live z/OS catalog actually holds,
     * not by the LUW vocabulary: CHAR, VARCHAR, LONGVAR, CLOB, BLOB, DECIMAL,
     * SMALLINT, INTEGER, BIGINT, FLOAT, DATE, TIME, TIMESTMP, BINARY, VARBIN,
     * ROWID and XML. VARG, LONGVARG, TIMESTZ and DECFLOAT appear in IBM's
     * documentation but not in this catalog; they are mapped too so a subsystem
     * that has them does not fall through to a bare code.
     *
     * <p>LENGTH means different things per type, so each branch reads the field
     * that applies rather than guessing:
     * <ul>
     *   <li>CHAR/VARCHAR/BINARY/VARBIN carry the length directly.</li>
     *   <li>LONGVAR/LONGVARG carry a length as well (3186..4028 in this catalog),
     *       which is the VARCHAR bound they map to.</li>
     *   <li>CLOB/BLOB carry 4 in LENGTH - the descriptor - and the real maximum
     *       in LENGTH2, so LENGTH2 is what the SQL type takes.</li>
     *   <li>TIMESTMP/TIMESTZ carry the fractional-seconds precision in SCALE
     *       (6 for the common TIMESTMP(10,6)); LENGTH is the byte size.</li>
     *   <li>TIME on this platform has no fractional seconds (SCALE 0) and
     *       {@code TIME(6)} is a syntax error, so it stays unparameterised.</li>
     *   <li>DECIMAL carries precision in LENGTH and scale in SCALE.</li>
     * </ul>
     */
    private static ZosType zosType(String typeName, Integer length, Integer length2, Integer scale) {
        String upper = typeName.toUpperCase(Locale.ROOT);
        return switch (upper) {
            case "CHAR", "CHARACTER" -> new ZosType(withLength("CHAR", length), null, null, length);
            case "VARCHAR" -> new ZosType(withLength("VARCHAR", length), null, null, length);
            case "LONGVAR" -> new ZosType(withLength("VARCHAR", length), null, null, length);
            case "VARG" -> new ZosType(withLength("VARGRAPHIC", length), null, null, length);
            case "LONGVARG" -> new ZosType(withLength("VARGRAPHIC", length), null, null, length);
            case "GRAPHIC" -> new ZosType(withLength("GRAPHIC", length), null, null, length);
            case "CLOB" -> new ZosType(withLength("CLOB", length2), null, null, length2);
            case "DBCLOB" -> new ZosType(withLength("DBCLOB", length2), null, null, length2);
            case "BLOB" -> new ZosType(withLength("BLOB", length2), null, null, null);
            case "BINARY" -> new ZosType(withLength("BINARY", length), null, null, null);
            case "VARBIN" -> new ZosType(withLength("VARBINARY", length), null, null, null);
            case "DECIMAL", "NUMERIC" ->
                new ZosType(withPrecision("DECIMAL", length, scale), length, scale, null);
            case "DECFLOAT" -> new ZosType(withLength("DECFLOAT", length), null, null, null);
            case "SMALLINT" -> new ZosType("SMALLINT", 5, 0, null);
            case "INTEGER", "INT" -> new ZosType("INTEGER", 10, 0, null);
            case "BIGINT" -> new ZosType("BIGINT", 19, 0, null);
            case "FLOAT" -> {
                // LENGTH 4 is single precision, 8 is double. FLOAT(n) is not a
                // valid z/OS type, so the two are spelled out.
                boolean doublePrecision = length != null && length > 4;
                yield new ZosType(doublePrecision ? "DOUBLE" : "REAL", null, null, null);
            }
            case "REAL" -> new ZosType("REAL", null, null, null);
            case "DOUBLE" -> new ZosType("DOUBLE", null, null, null);
            case "DATE" -> new ZosType("DATE", null, null, null);
            case "TIME" -> new ZosType("TIME", null, null, null);
            case "TIMESTMP", "TIMESTAMP" ->
                new ZosType(withPrecision("TIMESTAMP", scale, null), null, null, null);
            case "TIMESTZ" ->
                new ZosType(withPrecision("TIMESTAMP", scale, null) + " WITH TIME ZONE", null, null, null);
            case "ROWID" -> new ZosType("ROWID", null, null, null);
            case "XML" -> new ZosType("XML", null, null, null);
            default -> new ZosType(upper, null, null, null);
        };
    }

    private static String withLength(String sqlType, Integer length) {
        return length != null && length > 0 ? sqlType + "(" + length + ")" : sqlType;
    }

    private static String withPrecision(String sqlType, Integer precision, Integer scale) {
        if (precision == null || precision <= 0) {
            return sqlType;
        }
        return scale != null && scale > 0
            ? sqlType + "(" + precision + "," + scale + ")"
            : sqlType + "(" + precision + ")";
    }

    /**
     * Convert a z/OS column default into a SQL literal.
     *
     * <p>z/OS splits the information across two columns, and all three inputs
     * matter: {@code DEFAULT} is a source code, {@code DEFAULTVALUE} is the text
     * and {@code NULLS} decides what {@code Y} means.
     *
     * <ul>
     *   <li>{@code N} - no default.</li>
     *   <li>{@code Y} with {@code NULLS='Y'} - DEFAULT NULL.</li>
     *   <li>{@code Y} with {@code NULLS='N'} - NOT NULL WITH DEFAULT, which is
     *       the type's default (0, blanks, empty string, current date/time). This
     *       covers 26998 columns in a live catalog; reporting it as "no default"
     *       dropped the WITH DEFAULT semantics from every one of them.</li>
     *   <li>{@code 1 3 4 5 6} - a constant, read from DEFAULTVALUE. 5 is a hex
     *       string and 6 a UX string; both are emitted as {@code X'...'}.</li>
     *   <li>{@code a S U} - a special register. DEFAULTVALUE holds the expression
     *       for {@code a}; {@code S} is CURRENT SQLID and {@code U} SESSION_USER.
     *       All are SQL expressions and must not be quoted.</li>
     *   <li>the remaining one-letter codes are generated defaults (identity,
     *       ROWID, CURRENT TIMESTAMP and friends) whose DEFAULTVALUE is blank.
     *       They are reported as absent rather than as an empty literal.</li>
     * </ul>
     */
    private static String zosDefaultLiteral(
        ZosType type,
        String defaultCode,
        String value,
        boolean notNull
    ) {
        String code = defaultCode == null ? "" : defaultCode.trim();
        if ("N".equals(code) || code.isEmpty()) {
            return null;
        }
        if ("Y".equals(code)) {
            if (!notNull) {
                return "NULL";
            }
            // NOT NULL WITH DEFAULT: the value is implied by the type, so the
            // generated DDL needs the type's default rather than a literal.
            return typeDefault(type);
        }
        if ("a".equals(code)) {
            String expression = value == null ? "" : value.trim();
            return expression.isEmpty() ? null : expression;
        }
        if ("S".equals(code)) {
            return "CURRENT SQLID";
        }
        if ("U".equals(code)) {
            return "SESSION_USER";
        }
        if (value == null) {
            return null;
        }
        if ("5".equals(code) || "6".equals(code)) {
            // A hex or UX constant is already a bit string, not text.
            String digits = value.trim();
            return digits.isEmpty() ? null : "X'" + digits.replace("'", "''") + "'";
        }
        if (!KNOWN_DEFAULT_CODES.contains(code)) {
            return null;
        }
        if (value.trim().isEmpty() && !isTextual(type.sqlType())) {
            // A blank is not a literal for these types: a TIMESTMP default of
            // '' or ' ' fails with SQLCODE -180, and a numeric one is
            // meaningless. An empty DEFAULTVALUE therefore means the column has
            // no default to render. Without this a TIMESTMP column came out as
            // DEFAULT '' and the generated DDL did not run.
            return null;
        }
        if (needsQuotedDefault(type.sqlType())) {
            // Character defaults are stored unquoted, so any single quote in the
            // text is data and has to be doubled. Trimming would drop a blank
            // padding default, which is a valid value for CHAR.
            return "'" + value.replace("'", "''") + "'";
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    /**
     * The default a NOT NULL column of this type receives from
     * {@code NOT NULL WITH DEFAULT}.
     *
     * <p>Taken from the type the column really has: an empty string for
     * varying-length types, a zero for numbers and a current timestamp for the
     * temporal types, which is what z/OS substitutes when the column is omitted
     * from an INSERT.
     */
    private static String typeDefault(ZosType type) {
        String sql = type.sqlType();
        String upper = sql.toUpperCase(Locale.ROOT);
        if (upper.startsWith("TIMESTAMP") || upper.startsWith("TIMESTZ")) {
            return "CURRENT TIMESTAMP";
        }
        if (upper.startsWith("DATE")) {
            return "CURRENT DATE";
        }
        if (upper.equals("TIME") || upper.startsWith("TIME(")) {
            return "CURRENT TIME";
        }
        if (upper.startsWith("DECIMAL") || upper.startsWith("DECFLOAT")
            || upper.startsWith("SMALLINT") || upper.startsWith("INTEGER")
            || upper.startsWith("BIGINT") || upper.startsWith("REAL")
            || upper.startsWith("DOUBLE")) {
            return "0";
        }
        if (isTextual(sql)) {
            return "''";
        }
        // LOB and every other type have no literal default that is valid here:
        // DEFAULT '' is rejected for CLOB/BLOB, and no expression reproduces the
        // "omitted from INSERT" semantics for them.
        return null;
    }

    /**
     * Whether a default of this type must be quoted to be a valid literal.
     *
     * <p>Character and graphic families always need quotes. DATE, TIME and
     * TIMESTAMP need them too: z/OS stores them as {@code 1900-01-01},
     * {@code 00.00.00} and {@code 1900-01-01-01.01.01.000001}, and bare those
     * are arithmetic or a syntax error rather than a temporal literal - a bare
     * {@code 1900-01-01} evaluates to 1898. Numbers stay bare.
     */
    private static boolean needsQuotedDefault(String sqlType) {
        String upper = sqlType.toUpperCase(Locale.ROOT);
        return isTextual(sqlType)
            || upper.startsWith("DATE")
            || upper.equals("TIME")
            || upper.startsWith("TIME(")
            || upper.startsWith("TIMESTAMP")
            || upper.startsWith("TIMESTZ");
    }

    /**
     * Character types that take a string literal default.
     *
     * <p>Tested on the translated SQL type so the z/OS-only spellings (VARG,
     * LONGVAR, LONGVARG) are covered by the SQL name they map to rather than by
     * another list that can drift.
     *
     * <p>LOB types are excluded on purpose: {@code DEFAULT ''} is not a valid
     * default for a CLOB or BLOB, and the catalog does not record one - those
     * rows carry a blank DEFAULTVALUE under a code that means "no explicit
     * default". Including them emitted {@code DEFAULT ''} on CLOB and BLOB
     * columns of every LOB-bearing table.
     */
    private static boolean isTextual(String sqlType) {
        String upper = sqlType.toUpperCase(Locale.ROOT);
        return upper.startsWith("CHAR")
            || upper.startsWith("VARCHAR")
            || upper.startsWith("GRAPHIC")
            || upper.startsWith("VARGRAPHIC");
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
            try {
                try (OutputStream out = Files.newOutputStream(tmp)) {
                    store.store(out, secret);
                }
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } finally {
                deleteTemporaryStore(tmp);
            }
            return new StoreFile(target.toAbsolutePath().toString(), password, "PKCS12");
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalArgumentException(
                "Failed to build " + role + " store from " + primaryPath + ": " + e.getMessage(), e);
        }
    }

    /**
     * Remove a staging file left behind by a failed store write.
     *
     * <p>{@code createTempFile} picks a fresh random name on every call, so a
     * staging file that survives here is never reused and would accumulate one
     * entry per failure. On the success path {@code Files.move} already
     * consumed the path and this is a no-op.
     *
     * <p>Deliberately swallows failures: the caller is usually unwinding an
     * exception that actually explains the problem, and replacing it with a
     * cleanup error would hide the cause. Windows also refuses to delete a file
     * that still has an open handle, which is not worth surfacing here.
     */
    private static void deleteTemporaryStore(Path tmp) {
        try {
            Files.deleteIfExists(tmp);
        } catch (Exception ignored) {
            // Best effort: the next connection that fails the same way will not
            // collide with this file because the name is random.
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
        expireStaleStores(dir);
        return dir;
    }

    /**
     * How long an unused store may stay on disk.
     *
     * <p>{@code materializeStore} rewrites the target on every call, so its
     * modification time tracks the last time that certificate was actually
     * used, not when it was first created. A store that has not been touched
     * for this long belongs to a certificate the user no longer connects with.
     */
    private static final Duration STORE_RETENTION = Duration.ofDays(7);

    /** Guards {@link #expireStaleStores} so the scan runs once per process. */
    private static final AtomicBoolean STORES_EXPIRED = new AtomicBoolean();

    /**
     * Drop stores nobody has used for {@link #STORE_RETENTION}.
     *
     * <p>The finished store is named after the content hash of the certificate
     * it was built from, so a user with one certificate produces exactly two
     * files forever. The directory only grows when certificates are rotated or
     * re-exported with new content, and nothing else ever removes those old
     * copies. Without this they accumulate for the lifetime of the machine.
     *
     * <p>Runs on the first store lookup only, and deliberately only deletes
     * files that are already stale by the retention window: an agent process
     * lives for a long time and several instances of DBX may share the same
     * temp directory, so scanning must stay cheap and must never race another
     * process's live store. Files created moments ago are far inside the
     * window and are left alone.
     */
    private static void expireStaleStores(Path dir) {
        if (!STORES_EXPIRED.compareAndSet(false, true)) {
            return;
        }
        Instant cutoff = Instant.now().minus(STORE_RETENTION);
        try (Stream<Path> entries = Files.list(dir)) {
            for (Path entry : entries.toList()) {
                String name = entry.getFileName().toString();
                if (!name.endsWith(".p12") && !name.endsWith(".tmp")) {
                    continue;
                }
                try {
                    FileTime modified = Files.getLastModifiedTime(entry);
                    if (modified.toInstant().isBefore(cutoff)) {
                        Files.deleteIfExists(entry);
                    }
                } catch (Exception ignored) {
                    // Another process may be reading or removing the same entry.
                    // Retention is opportunistic; a survivor is retried on the
                    // next process start.
                }
            }
        } catch (Exception ignored) {
            // An unreadable directory is not worth failing a connection over.
        }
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

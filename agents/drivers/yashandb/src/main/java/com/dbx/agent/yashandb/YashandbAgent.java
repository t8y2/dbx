package com.dbx.agent.yashandb;

import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.EwkbWktDecoder;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.JdbcExecutor;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.SpatialValue;
import java.io.IOException;
import java.io.Reader;
import java.io.StringWriter;
import java.sql.Blob;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Struct;
import java.sql.Types;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Locale;
import java.util.Set;

public final class YashandbAgent extends ConfiguredJdbcAgent {
    private static final int MAX_STRUCT_DEPTH = 8;
    /**
     * YashanDB has exposed ST_GEOMETRY in two JDBC forms: older builds return
     * the {@code MDSYS.ST_GEOMETRY} UDT Struct ({@code HEAD(RAW 40)} plus
     * {@code GEOM(BLOB)}), while newer builds (23.4+) return the column value
     * directly as EWKB bytes in a {@code BLOB}/{@code YasBlob}. Both payloads
     * are EWKB, so they decode to the same WKT plus SRID. Bound the blob read
     * so a pathological 4 GB geometry cannot exhaust the agent heap; oversized
     * values keep the previous fallback.
     */
    private static final long MAX_GEOMETRY_BYTES = 64L * 1024 * 1024;
    private static final DateTimeFormatter DATE_FORMAT = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss", Locale.ROOT);
    static final String OBJECT_SOURCE_SQL = """
        SELECT TEXT
        FROM ALL_SOURCE
        WHERE OWNER = ?
          AND NAME = ?
          AND TYPE = ?
        ORDER BY LINE
        """.stripIndent().trim();

    private static final String VIEW_DDL_SQL = "SELECT DBMS_METADATA.GET_DDL('VIEW', ?, ?) FROM DUAL";

    public static final JdbcAgentProfile YASHANDB_PROFILE = new JdbcAgentProfile(
        "com.yashandb.jdbc.Driver",
        "jdbc:yasdb://{host}:{port}/{database}",
        1688,
        true
    );

    public YashandbAgent() {
        super(YASHANDB_PROFILE);
    }

    @Override
    protected JdbcExecutor.ResultValueReader resultValueReader() {
        return new JdbcExecutor.ColumnTypeRefiningResultValueReader() {
            @Override
            public Object read(ResultSet resultSet, int index, int sqlType, String columnTypeName) throws SQLException {
                return readYashandbValue(resultSet, index, sqlType, columnTypeName);
            }

            @Override
            public String refineColumnTypeName(String columnTypeName, SpatialValue value) {
                // Newer YashanDB reports ST_GEOMETRY columns as BLOB; once a cell
                // decodes as EWKB, surface the semantic type so later rows and
                // page fetches of the same column keep geometry handling.
                return isStGeometryType(columnTypeName) ? columnTypeName : "ST_GEOMETRY";
            }
        };
    }

    private Object readYashandbValue(ResultSet resultSet, int index, int sqlType, String columnTypeName) throws SQLException {
        // YashanDB DATE has second precision, but the default JDBC getString omits the time.
        if (sqlType == Types.DATE) {
            LocalDateTime value = resultSet.getObject(index, LocalDateTime.class);
            return value == null ? null : DATE_FORMAT.format(value);
        }
        if (isStGeometryType(columnTypeName)) {
            return readGeometryValue(resultSet, index);
        }
        if (isBlobColumn(sqlType, columnTypeName)) {
            Object geometry = tryReadBlobGeometryValue(resultSet, index);
            if (geometry != null) {
                return geometry;
            }
        }
        if (!isStructuredValue(sqlType, columnTypeName)) {
            return super.resultValue(resultSet, index, sqlType);
        }
        // YashanDB JDBC rejects getString for UDT accessors; materialize the structured object instead.
        Object value = resultSet.getObject(index);
        if (value == null || resultSet.wasNull()) {
            return null;
        }
        if (value instanceof Struct) {
            return normalizeStructuredValue((Struct) value);
        }
        return JdbcExecutor.normalizeResultValue(value);
    }

    private static boolean isBlobColumn(int sqlType, String columnTypeName) {
        if (sqlType == Types.BLOB) {
            return true;
        }
        if (columnTypeName == null) {
            return false;
        }
        String normalized = columnTypeName.trim().toUpperCase(Locale.ROOT);
        int parameter = normalized.indexOf('(');
        if (parameter >= 0) {
            normalized = normalized.substring(0, parameter).trim();
        }
        return "BLOB".equals(normalized);
    }

    /**
     * Newer YashanDB returns ST_GEOMETRY columns directly as EWKB in a
     * BLOB/YasBlob. Try to decode it; return {@code null} when the value is not
     * a complete EWKB payload so ordinary BLOB columns keep their existing
     * driver-text fallback.
     */
    private static Object tryReadBlobGeometryValue(ResultSet resultSet, int index) throws SQLException {
        Object value;
        try {
            value = resultSet.getObject(index);
        } catch (SQLException ignored) {
            return null;
        }
        if (value == null || resultSet.wasNull()) {
            return null;
        }
        return decodeBlobEwkb(value);
    }

    /**
     * Decode a ST_GEOMETRY cell into WKT plus its SRID, matching the PostGIS
     * path so the desktop grid can offer the map preview. Older builds expose
     * the UDT Struct (GEOM attribute is EWKB); newer builds return EWKB bytes
     * directly in a BLOB. If the payload is missing or malformed we keep the
     * previous fallback so the value stays visible instead of failing the whole
     * query.
     */
    private static Object readGeometryValue(ResultSet resultSet, int index) throws SQLException {
        Object value = resultSet.getObject(index);
        if (value == null || resultSet.wasNull()) {
            return new SpatialValue(null, null);
        }
        if (!(value instanceof Struct)) {
            if (value instanceof Blob) {
                SpatialValue decoded = decodeBlobEwkb(value);
                return decoded != null ? decoded : JdbcExecutor.normalizeResultValue(value);
            }
            if (value instanceof byte[] || value instanceof String) {
                SpatialValue decoded = EwkbWktDecoder.decodeSpatial(value);
                if (isDecodedGeometry(decoded)) {
                    return decoded;
                }
            }
            return JdbcExecutor.normalizeResultValue(value);
        }
        Struct struct = (Struct) value;
        Object[] attributes = struct.getAttributes();
        byte[] ewkb = attributes != null && attributes.length >= 2 ? geometryBytes(attributes[1]) : null;
        if (ewkb != null) {
            SpatialValue decoded = EwkbWktDecoder.decodeSpatial(ewkb);
            if (isDecodedGeometry(decoded)) {
                Integer srid = decoded.getSrid();
                if (srid == null && attributes.length > 0) {
                    srid = sridFromHeader(attributes[0]);
                }
                return new SpatialValue(decoded.getWkt(), srid);
            }
        }
        return normalizeStructuredValue(struct);
    }

    private static SpatialValue decodeBlobEwkb(Object value) throws SQLException {
        if (!(value instanceof Blob) && !(value instanceof byte[])) {
            return null;
        }
        byte[] ewkb = geometryBytes(value);
        if (ewkb == null) {
            return null;
        }
        SpatialValue decoded = EwkbWktDecoder.decodeSpatial(ewkb);
        return isDecodedGeometry(decoded) ? decoded : null;
    }

    private static boolean isDecodedGeometry(SpatialValue decoded) {
        return decoded != null && decoded.getWkt() != null && !decoded.getWkt().startsWith("0x");
    }

    private static byte[] geometryBytes(Object attribute) throws SQLException {
        if (attribute instanceof byte[]) {
            byte[] bytes = (byte[]) attribute;
            return bytes.length == 0 || bytes.length > MAX_GEOMETRY_BYTES ? null : bytes;
        }
        if (attribute instanceof Blob) {
            Blob blob = (Blob) attribute;
            long length = blob.length();
            if (length <= 0 || length > MAX_GEOMETRY_BYTES) {
                return null;
            }
            return blob.getBytes(1, (int) length);
        }
        return null;
    }

    /**
     * YashanDB's 40-byte geometry header is
     * {@code version(1) endian(1) type(2) srid(4, endian-aware) bbox(4 doubles)}.
     * EWKB normally already carries the SRID; this is a fallback for payloads
     * that omit it.
     */
    private static Integer sridFromHeader(Object attribute) {
        if (!(attribute instanceof byte[])) {
            return null;
        }
        byte[] header = (byte[]) attribute;
        if (header.length < 8) {
            return null;
        }
        long srid;
        if (header[1] == 0) {
            srid = ((long) (header[4] & 0xFF) << 24)
                | ((long) (header[5] & 0xFF) << 16)
                | ((long) (header[6] & 0xFF) << 8)
                | (long) (header[7] & 0xFF);
        } else {
            srid = ((long) (header[7] & 0xFF) << 24)
                | ((long) (header[6] & 0xFF) << 16)
                | ((long) (header[5] & 0xFF) << 8)
                | (long) (header[4] & 0xFF);
        }
        return srid == 0 || srid > Integer.MAX_VALUE ? null : (int) srid;
    }

    private static boolean isStGeometryType(String columnTypeName) {
        if (columnTypeName == null) {
            return false;
        }
        String normalized = columnTypeName.trim().toUpperCase(Locale.ROOT);
        int parameter = normalized.indexOf('(');
        if (parameter >= 0) {
            normalized = normalized.substring(0, parameter).trim();
        }
        int qualifier = normalized.lastIndexOf('.');
        if (qualifier >= 0) {
            normalized = normalized.substring(qualifier + 1);
        }
        return "ST_GEOMETRY".equals(normalized);
    }

    private static String normalizeStructuredValue(Struct value) throws SQLException {
        Set<Struct> visited = Collections.newSetFromMap(new IdentityHashMap<>());
        return normalizeStructuredValue(value, visited, 0);
    }

    private static String normalizeStructuredValue(Struct value, Set<Struct> visited, int depth) throws SQLException {
        String typeName = value.getSQLTypeName();
        String displayType = typeName == null || typeName.isBlank() ? "STRUCT" : typeName;
        if (depth >= MAX_STRUCT_DEPTH) {
            return displayType + "(<max-depth>)";
        }
        if (!visited.add(value)) {
            return displayType + "(<cycle>)";
        }
        try {
            StringBuilder result = new StringBuilder(displayType).append('(');
            Object[] attributes = value.getAttributes();
            if (attributes != null) {
                for (int i = 0; i < attributes.length; i++) {
                    if (i > 0) {
                        result.append(", ");
                    }
                    Object attribute = attributes[i];
                    Object normalized = attribute instanceof Struct
                        ? normalizeStructuredValue((Struct) attribute, visited, depth + 1)
                        : JdbcExecutor.normalizeResultValue(attribute);
                    result.append(normalized);
                }
            }
            return result.append(')').toString();
        } finally {
            visited.remove(value);
        }
    }

    private static boolean isStructuredValue(int sqlType, String columnTypeName) {
        if (sqlType == Types.STRUCT) {
            return true;
        }
        if (columnTypeName == null) {
            return false;
        }
        String normalized = columnTypeName.trim().toUpperCase(Locale.ROOT);
        int qualifier = normalized.lastIndexOf('.');
        if (qualifier >= 0) {
            normalized = normalized.substring(qualifier + 1);
        }
        return "ST_GEOMETRY".equals(normalized);
    }

    @Override
    protected boolean includeColumnCommentsInTableDdl() {
        // YashanDB accepts Oracle-style COMMENT ON COLUMN and exposes column
        // REMARKS through JDBC; keep them in generated table DDL (#17700).
        return true;
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        String normalizedType = objectType == null ? "" : objectType.trim().toUpperCase(Locale.ROOT);
        String source = switch (normalizedType) {
            case "VIEW" -> unchecked(() -> readViewDdl(schema, name));
            case "FUNCTION", "PROCEDURE" -> unchecked(() -> readRoutineSource(schema, name, normalizedType));
            default -> throw new IllegalArgumentException("Unsupported object type: " + objectType);
        };
        return new ObjectSource(name, normalizedType, schema, source, false);
    }

    private String readViewDdl(String schema, String name) throws SQLException {
        String owner = schema == null || schema.isEmpty() ? null : schema;
        // Read the server-generated CLOB to preserve the view's column list and clauses.
        try (PreparedStatement statement = requireConnection().prepareStatement(VIEW_DDL_SQL)) {
            statement.setString(1, name);
            statement.setString(2, owner);
            try (ResultSet rows = statement.executeQuery();
                 Reader reader = rows.next() ? rows.getCharacterStream(1) : null) {
                StringWriter source = new StringWriter();
                if (reader != null) {
                    reader.transferTo(source);
                }
                String ddl = source.toString();
                if (ddl.isBlank()) {
                    String qualifiedName = owner == null ? name : owner + "." + name;
                    throw new SQLException("DBMS_METADATA.GET_DDL returned no DDL for view " + qualifiedName);
                }
                return ddl;
            } catch (IOException error) {
                throw new SQLException("Failed to read view DDL from DBMS_METADATA.GET_DDL", error);
            }
        }
    }

    private String readRoutineSource(String schema, String name, String objectType) throws SQLException {
        StringBuilder source = new StringBuilder();
        try (PreparedStatement statement = requireConnection().prepareStatement(OBJECT_SOURCE_SQL)) {
            statement.setString(1, schema);
            statement.setString(2, name);
            statement.setString(3, objectType);
            try (ResultSet resultSet = statement.executeQuery()) {
                while (resultSet.next()) {
                    String line = resultSet.getString(1);
                    if (line != null) {
                        source.append(line);
                    }
                }
            }
        }
        return source.toString();
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(YashandbAgent::new).run();
    }
}

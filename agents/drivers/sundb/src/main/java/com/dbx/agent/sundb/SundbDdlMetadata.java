package com.dbx.agent.sundb;

import com.dbx.agent.ColumnInfo;
import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.StandardJdbcMetadata;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class SundbDdlMetadata {
    private static final String TABLE_METADATA = """
        SELECT col.COLUMN_NAME, col.DATA_DEFAULT, cc.COMMENTS AS COLUMN_COMMENT,
               tc.COMMENTS AS TABLE_COMMENT, pk.INDEX_NAME AS PRIMARY_INDEX
        FROM DICTIONARY_SCHEMA.ALL_TAB_COLUMNS col
        LEFT JOIN DICTIONARY_SCHEMA.ALL_COL_COMMENTS cc
          ON cc.TABLE_SCHEMA = col.TABLE_SCHEMA AND cc.TABLE_NAME = col.TABLE_NAME
         AND cc.COLUMN_NAME = col.COLUMN_NAME
        LEFT JOIN DICTIONARY_SCHEMA.ALL_TAB_COMMENTS tc
          ON tc.TABLE_SCHEMA = col.TABLE_SCHEMA AND tc.TABLE_NAME = col.TABLE_NAME
        LEFT JOIN DICTIONARY_SCHEMA.ALL_CONSTRAINTS pk
          ON pk.TABLE_SCHEMA = col.TABLE_SCHEMA AND pk.TABLE_NAME = col.TABLE_NAME AND pk.CONSTRAINT_TYPE = 'P'
        WHERE col.TABLE_SCHEMA = ? AND col.TABLE_NAME = ?
        """;
    private static final String COLUMN_COMMENTS = """
        SELECT COLUMN_NAME, COMMENTS FROM DICTIONARY_SCHEMA.ALL_COL_COMMENTS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        """;
    private static final String TABLE_COMMENT = """
        SELECT COMMENTS FROM DICTIONARY_SCHEMA.ALL_TAB_COMMENTS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
        """;
    private static final String SEQUENCES = """
        SELECT SEQUENCE_NAME, COMMENTS FROM INFORMATION_SCHEMA.SEQUENCES
        WHERE SEQUENCE_SCHEMA = ? ORDER BY SEQUENCE_NAME
        """;
    private static final String SEQUENCE_DEFINITION = """
        SELECT START_VALUE, MINIMUM_VALUE, MAXIMUM_VALUE, "INCREMENT", CYCLE_OPTION, CACHE_SIZE
        FROM INFORMATION_SCHEMA.SEQUENCES WHERE SEQUENCE_SCHEMA = ? AND SEQUENCE_NAME = ?
        """;

    private static final String USER_SEQUENCES = """
        SELECT SEQUENCE_NAME, COMMENTS FROM USER_SEQUENCES
        WHERE SEQUENCE_SCHEMA = ? ORDER BY SEQUENCE_NAME
        """;
    private static final String USER_SEQUENCE_DEFINITION = """
        SELECT LAST_NUMBER, MIN_VALUE, MAX_VALUE, INCREMENT_BY, CYCLE_FLAG, CACHE_SIZE, ORDER_FLAG
        FROM USER_SEQUENCES WHERE SEQUENCE_SCHEMA = ? AND SEQUENCE_NAME = ?
        """;

    private static final String IDENTIFIER = "(?:[\\p{L}_][\\p{L}\\p{N}_$#]*|\"(?:[^\"]|\"\")+\")";
    private static final Pattern BROKEN_SEQUENCE_DEFAULT = Pattern.compile(
        "t\\s+(" + IDENTIFIER + "(?:\\s*\\.\\s*" + IDENTIFIER + ")?\\s*\\.\\s*NEXTVAL)",
        Pattern.CASE_INSENSITIVE
    );
    private static final Pattern NUMERIC_LITERAL = Pattern.compile("[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[Ee][+-]?[0-9]+)?");
    private static final Pattern NUMERIC_TYPE = Pattern.compile(
        "(?:NUMBER|NUMERIC|DECIMAL|DEC|FLOAT|REAL|DOUBLE(?: PRECISION)?|SMALLINT|INTEGER|INT|BIGINT|NATIVE_(?:SMALLINT|INTEGER|BIGINT|REAL|DOUBLE))(?:\\s*\\([^)]*\\))?"
    );
    private static final Pattern ZERO_DATE = Pattern.compile(
        "(?:(?:DATE|TIMESTAMP)\\s+)?'0000-00-00(?: 00:00:00(?:\\.0+)?)?'", Pattern.CASE_INSENSITIVE
    );

    private final Connection connection;

    SundbDdlMetadata(Connection connection) {
        this.connection = connection;
    }

    String resolveSchema(String schema) throws SQLException {
        return schema == null || schema.isBlank() ? connection.getSchema() : schema;
    }

    void fillMissingColumnComments(String schema, String table, List<ColumnInfo> columns) {
        Map<String, ColumnInfo> missing = new HashMap<>();
        for (ColumnInfo column : columns) {
            if (DatabaseAgent.nonBlankComment(column.getComment()) == null) {
                missing.put(column.getName(), column);
            }
        }
        if (missing.isEmpty()) return;
        readComments(COLUMN_COMMENTS, schema, table, rows -> {
            ColumnInfo column = missing.get(rows.getString("COLUMN_NAME"));
            if (column != null) column.setComment(rows.getString("COMMENTS"));
        });
    }

    String tableComment(String schema, String table) {
        List<String> comments = new ArrayList<>();
        readComments(TABLE_COMMENT, schema, table, rows -> comments.add(rows.getString("COMMENTS")));
        return comments.size() == 1 ? DatabaseAgent.nonBlankComment(comments.get(0)) : null;
    }

    private void readComments(String sql, String schema, String table, CommentRow reader) {
        try {
            String owner = resolveSchema(schema);
            if (owner == null || owner.isBlank()) return;
            try (PreparedStatement statement = connection.prepareStatement(sql)) {
                statement.setString(1, owner);
                statement.setString(2, table);
                try (ResultSet rows = statement.executeQuery()) {
                    while (rows.next()) reader.read(rows);
                }
            }
        } catch (SQLException unavailable) {
            return;
        }
    }

    @FunctionalInterface
    private interface CommentRow {
        void read(ResultSet rows) throws SQLException;
    }

    String enrichTable(
        String schema, String table, List<ColumnInfo> columns, List<IndexInfo> indexes
    ) {
        TableMetadata metadata = readTableMetadata(schema, table);
        Set<String> primaryColumns = new HashSet<>();
        for (ColumnInfo column : columns) {
            ColumnMetadata catalogColumn = metadata.columns().get(column.getName());
            String defaultValue = catalogColumn == null ? column.getColumn_default() : catalogColumn.defaultValue();
            column.setColumn_default(normalizeDefault(column.getData_type(), defaultValue));
            if (catalogColumn != null && catalogColumn.comment() != null) {
                column.setComment(catalogColumn.comment());
            }
            if (column.getIs_primary_key()) {
                primaryColumns.add(column.getName());
            }
        }
        for (IndexInfo index : indexes) {
            boolean primary = metadata.primaryIndex() != null
                ? metadata.primaryIndex().equals(index.getName())
                : index.getIs_unique() && (table + "_PRIMARY_KEY_INDEX").equals(index.getName())
                    && !primaryColumns.isEmpty() && primaryColumns.size() == index.getColumns().size()
                    && primaryColumns.containsAll(index.getColumns());
            if (primary) {
                index.setIs_primary(true);
            }
        }
        fillMissingColumnComments(schema, table, columns);
        return metadata.tableComment() != null ? metadata.tableComment() : tableComment(schema, table);
    }

    private TableMetadata readTableMetadata(String schema, String table) {
        String resolvedSchema;
        try {
            resolvedSchema = resolveSchema(schema);
        } catch (SQLException unavailable) {
            return TableMetadata.EMPTY;
        }
        if (resolvedSchema == null || resolvedSchema.isBlank()) {
            return TableMetadata.EMPTY;
        }
        try (PreparedStatement statement = connection.prepareStatement(TABLE_METADATA)) {
            statement.setString(1, resolvedSchema);
            statement.setString(2, table);
            try (ResultSet rows = statement.executeQuery()) {
                Map<String, ColumnMetadata> columns = new HashMap<>();
                String comment = null;
                String primaryIndex = null;
                while (rows.next()) {
                    columns.put(rows.getString("COLUMN_NAME"), new ColumnMetadata(
                        rows.getString("DATA_DEFAULT"), rows.getString("COLUMN_COMMENT")
                    ));
                    comment = rows.getString("TABLE_COMMENT");
                    primaryIndex = rows.getString("PRIMARY_INDEX");
                }
                return new TableMetadata(columns, comment, primaryIndex);
            }
        } catch (SQLException unavailable) {
            return TableMetadata.EMPTY;
        }
    }

    private static String normalizeDefault(String dataType, String value) {
        if (value == null) {
            return null;
        }
        int terminator = value.indexOf('\0');
        String expression = (terminator < 0 ? value : value.substring(0, terminator)).trim();
        Matcher sequence = BROKEN_SEQUENCE_DEFAULT.matcher(expression);
        if (sequence.matches()) {
            return sequence.group(1);
        }
        String type = dataType == null ? "" : dataType.toUpperCase(Locale.ROOT).trim();
        if ((type.equals("DATE") || type.startsWith("TIMESTAMP")) && ZERO_DATE.matcher(expression).matches()) {
            return null;
        }
        if (NUMERIC_TYPE.matcher(type).matches() && expression.length() >= 2
            && expression.startsWith("'") && expression.endsWith("'")) {
            String literal = expression.substring(1, expression.length() - 1);
            if (NUMERIC_LITERAL.matcher(literal).matches()) {
                return literal;
            }
        }
        return expression;
    }

    List<ObjectInfo> listSequences(String schema) throws SQLException {
        return querySequences(schema, null, (rows, userView) ->
            new ObjectInfo(rows.getString("SEQUENCE_NAME"), "SEQUENCE", schema, rows.getString("COMMENTS")));
    }

    ObjectSource getSequenceSource(String schema, String name) throws SQLException {
        String sequence = StandardJdbcMetadata.quoteIdentifier(schema, "\"") + "."
            + StandardJdbcMetadata.quoteIdentifier(name, "\"");
        List<ObjectSource> sources = querySequences(schema, name, (rows, userView) -> {
            int cache = rows.getInt("CACHE_SIZE");
            boolean cycle = userView ? flag(rows, "CYCLE_FLAG") : rows.getBoolean("CYCLE_OPTION");
            // Exports share this DDL. USER_SEQUENCES has only a runtime position, not START_VALUE.
            String origin = userView
                ? " /* START WITH from USER_SEQUENCES.LAST_NUMBER (runtime position), ORDER_FLAG="
                    + (flag(rows, "ORDER_FLAG") ? "Y" : "N") + " */"
                : "";
            String source = "CREATE SEQUENCE " + sequence
                + " START WITH " + integer(rows, userView ? "LAST_NUMBER" : "START_VALUE") + origin
                + " INCREMENT BY " + integer(rows, userView ? "INCREMENT_BY" : "INCREMENT")
                + " MINVALUE " + integer(rows, userView ? "MIN_VALUE" : "MINIMUM_VALUE")
                + " MAXVALUE " + integer(rows, userView ? "MAX_VALUE" : "MAXIMUM_VALUE")
                + (cycle ? " CYCLE" : " NO CYCLE")
                + (cache <= 1 ? " NO CACHE" : " CACHE " + cache) + ";";
            return new ObjectSource(name, "SEQUENCE", schema, source, false);
        });
        if (sources.isEmpty()) throw new SQLException("SUNDB sequence not found: " + schema + "." + name);
        return sources.getFirst();
    }

    private static boolean flag(ResultSet rows, String column) throws SQLException {
        String value = rows.getString(column);
        if ("Y".equalsIgnoreCase(value)) return true;
        if ("N".equalsIgnoreCase(value)) return false;
        throw new SQLException("Invalid SUNDB sequence flag: " + column);
    }

    @FunctionalInterface
    private interface SequenceRow<T> {
        T read(ResultSet rows, boolean userView) throws SQLException;
    }

    private <T> List<T> querySequences(String schema, String name, SequenceRow<T> reader) throws SQLException {
        SQLException unavailable = null;
        try {
            List<T> results = readSequences(schema, name, false, reader);
            if (!results.isEmpty()) return results;
        } catch (SQLException failure) {
            // Only retry catalog SQL/access errors. Preserve timeouts, disconnects and invalid metadata.
            if (!catalogUnavailable(failure)) throw failure;
            unavailable = failure;
        }
        try {
            return readSequences(schema, name, true, reader);
        } catch (SQLException failure) {
            if (unavailable != null) {
                unavailable.addSuppressed(failure);
                throw unavailable;
            }
            // An empty primary lookup remains valid if the optional dictionary is absent.
            if (catalogUnavailable(failure)) return List.of();
            throw failure;
        }
    }

    private static boolean catalogUnavailable(SQLException failure) {
        return failure.getSQLState() != null && failure.getSQLState().startsWith("42");
    }

    private <T> List<T> readSequences(String schema, String name, boolean userView, SequenceRow<T> reader)
        throws SQLException {
        String sql = name == null ? (userView ? USER_SEQUENCES : SEQUENCES)
            : (userView ? USER_SEQUENCE_DEFINITION : SEQUENCE_DEFINITION);
        List<T> results = new ArrayList<>();
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            statement.setString(1, schema);
            if (name != null) statement.setString(2, name);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) results.add(reader.read(rows, userView));
            }
        }
        return results;
    }

    private static String integer(ResultSet rows, String column) throws SQLException {
        BigDecimal value = rows.getBigDecimal(column);
        if (value == null) {
            throw new SQLException("Missing SUNDB sequence metadata: " + column);
        }
        return value.toBigIntegerExact().toString();
    }

    private record ColumnMetadata(String defaultValue, String comment) {}

    private record TableMetadata(Map<String, ColumnMetadata> columns, String tableComment, String primaryIndex) {
        private static final TableMetadata EMPTY = new TableMetadata(Map.of(), null, null);
    }
}

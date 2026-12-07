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
        List<ObjectInfo> sequences = new ArrayList<>();
        try (PreparedStatement statement = connection.prepareStatement(SEQUENCES)) {
            statement.setString(1, schema);
            try (ResultSet rows = statement.executeQuery()) {
                while (rows.next()) {
                    sequences.add(new ObjectInfo(rows.getString("SEQUENCE_NAME"), "SEQUENCE", schema, rows.getString("COMMENTS")));
                }
            }
        }
        return sequences;
    }

    ObjectSource getSequenceSource(String schema, String name) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(SEQUENCE_DEFINITION)) {
            statement.setString(1, schema);
            statement.setString(2, name);
            try (ResultSet rows = statement.executeQuery()) {
                if (!rows.next()) {
                    throw new SQLException("SUNDB sequence not found: " + schema + "." + name);
                }
                int cache = rows.getInt("CACHE_SIZE");
                String sequence = StandardJdbcMetadata.quoteIdentifier(schema, "\"") + "."
                    + StandardJdbcMetadata.quoteIdentifier(name, "\"");
                String source = "CREATE SEQUENCE " + sequence
                    + " START WITH " + integer(rows, "START_VALUE")
                    + " INCREMENT BY " + integer(rows, "INCREMENT")
                    + " MINVALUE " + integer(rows, "MINIMUM_VALUE")
                    + " MAXVALUE " + integer(rows, "MAXIMUM_VALUE")
                    + (rows.getBoolean("CYCLE_OPTION") ? " CYCLE" : " NO CYCLE")
                    + (cache <= 1 ? " NO CACHE" : " CACHE " + cache) + ";";
                return new ObjectSource(name, "SEQUENCE", schema, source, false);
            }
        }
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

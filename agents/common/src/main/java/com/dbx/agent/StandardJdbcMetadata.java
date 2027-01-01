package com.dbx.agent;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

public final class StandardJdbcMetadata {
    public static final StandardJdbcMetadata INSTANCE = new StandardJdbcMetadata();

    private StandardJdbcMetadata() {
    }

    public List<DatabaseInfo> listDatabases(Connection conn, String configuredDatabase) {
        return unchecked(() -> {
            Set<String> names = new LinkedHashSet<>();
            try {
                try (ResultSet rs = conn.getMetaData().getCatalogs()) {
                    while (rs.next()) {
                        addNonBlank(names, rs.getString("TABLE_CAT"));
                    }
                }
            } catch (Exception ignored) {
            }
            addNonBlank(names, configuredDatabase);
            addNonBlank(names, conn.getCatalog());

            List<DatabaseInfo> result = new ArrayList<>();
            for (String name : names) {
                result.add(new DatabaseInfo(name));
            }
            return result;
        });
    }

    public List<String> listSchemas(Connection conn, JdbcAgentProfile profile) {
        return listSchemas(conn, profile, null);
    }

    public List<String> listSchemas(Connection conn, JdbcAgentProfile profile, String configuredCatalog) {
        return unchecked(() -> {
            Set<String> names = new LinkedHashSet<>();
            DatabaseMetaData meta = conn.getMetaData();
            String catalog = blankToNull(configuredCatalog);
            try {
                String currentCatalog = conn.getCatalog();
                if (currentCatalog != null && !currentCatalog.trim().isEmpty()) {
                    catalog = currentCatalog.trim();
                }
            } catch (Exception | AbstractMethodError ignored) {
            }
            try {
                appendSchemas(names, meta.getSchemas(catalog, null));
            } catch (Exception | AbstractMethodError first) {
                try {
                    appendSchemas(names, meta.getSchemas());
                } catch (Exception | AbstractMethodError ignored) {
                }
            }
            // HANA's databaseName (for example HXE) is not a JDBC catalog.
            // Its driver returns no rows, rather than throwing, for that catalog.
            // Retry without it before falling back to only the current schema.
            if (names.isEmpty() && catalog != null && profile.getCatalogFallbackEnabled()) {
                try {
                    appendSchemas(names, meta.getSchemas(null, null));
                } catch (Exception | AbstractMethodError ignored) {
                }
            }
            try {
                addNonBlank(names, conn.getSchema());
            } catch (Exception | AbstractMethodError ignored) {
            }

            List<String> result = new ArrayList<>();
            for (String name : names) {
                if (!profile.getExcludedSchemas().contains(name.toUpperCase(Locale.ROOT))) {
                    result.add(name);
                }
            }
            Collections.sort(result);
            return result;
        });
    }

    public List<TableInfo> listTables(Connection conn, JdbcAgentProfile profile, String configuredDatabase, String schema) {
        return listTables(conn, profile, configuredDatabase, schema, MetadataListConstraints.NONE);
    }

    public List<TableInfo> listTables(
        Connection conn,
        JdbcAgentProfile profile,
        String configuredDatabase,
        String schema,
        MetadataListConstraints constraints
    ) {
        return unchecked(() -> {
            MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
            if (!normalized.includesTableLikeTypes()) {
                return Collections.emptyList();
            }
            DatabaseMetaData meta = conn.getMetaData();
            List<TableInfo> result = new ArrayList<>();
            appendTables(result, meta, profile, null, schema, normalized);
            if (result.isEmpty() && profile.getCatalogFallbackEnabled() && !configuredDatabase.trim().isEmpty()) {
                appendTables(result, meta, profile, configuredDatabase, schema, normalized);
            }
            result.sort(Comparator.comparing(TableInfo::getName));
            return normalized.filterTables(result);
        });
    }

    public List<ObjectInfo> listObjects(List<TableInfo> tables, String schema) {
        return listObjects(tables, schema, MetadataListConstraints.NONE);
    }

    public List<ObjectInfo> listObjects(List<TableInfo> tables, String schema, MetadataListConstraints constraints) {
        List<ObjectInfo> result = new ArrayList<>();
        for (TableInfo table : tables) {
            result.add(new ObjectInfo(table.getName(), table.getTable_type(), schema, table.getComment(), table.getValid()));
        }
        return MetadataListConstraints.orNone(constraints).filterObjects(result);
    }

    public List<ObjectInfo> listObjects(
        Connection conn,
        JdbcAgentProfile profile,
        String configuredDatabase,
        String schema,
        MetadataListConstraints constraints
    ) {
        return unchecked(() -> {
            MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
            MetadataListConstraints tableConstraints =
                new MetadataListConstraints(normalized.getFilter(), null, null, normalized.getObjectTypes());
            List<ObjectInfo> result = new ArrayList<>(
                listObjects(listTables(conn, profile, configuredDatabase, schema, tableConstraints), schema)
            );
            DatabaseMetaData meta = conn.getMetaData();
            appendRoutines(result, meta, profile.getEscapeSchemaWildcards(), null, schema, schema);
            if (!containsRoutine(result)
                && profile.getCatalogFallbackEnabled()
                && configuredDatabase != null
                && !configuredDatabase.trim().isEmpty()) {
                appendRoutines(result, meta, profile.getEscapeSchemaWildcards(), configuredDatabase, schema, schema);
            }
            // The generic JDBC table/routine metadata never lists Oracle triggers, so the
            // schema "触发器" group is empty for JDBC Oracle connections unless we read them
            // directly from the dictionary (#13498). Non-Oracle databases either lack the
            // dictionary views or don't expose triggers this way, so the query is Oracle-only.
            if (isOracle(meta)) {
                try {
                    result.addAll(new OracleTriggerReader(conn, oracleEngine(meta)).listSchemaObjects(schema));
                } catch (Exception | AbstractMethodError ignored) {
                    // Trigger metadata is best-effort; never fail the whole object group.
                }
            }
            result.sort(Comparator.comparing(ObjectInfo::getName));
            return normalized.filterObjects(result);
        });
    }

    private static boolean isOracle(DatabaseMetaData meta) {
        try {
            String productName = meta.getDatabaseProductName();
            return productName != null
                && (productName.toLowerCase(Locale.ROOT).contains("oracle")
                    || productName.toLowerCase(Locale.ROOT).contains("oceanbase"));
        } catch (Exception | AbstractMethodError ignored) {
            return false;
        }
    }

    private static String oracleEngine(DatabaseMetaData meta) {
        try {
            String productName = meta.getDatabaseProductName();
            if (productName != null && productName.toLowerCase(Locale.ROOT).contains("oceanbase")) {
                return "oceanbase-oracle";
            }
        } catch (Exception | AbstractMethodError ignored) {
            // fall through to plain oracle
        }
        return "oracle";
    }

    public List<String> listDataTypes(Connection conn) {
        return unchecked(() -> {
            Set<String> seen = new LinkedHashSet<>();
            List<String> names = new ArrayList<>();
            try (ResultSet rs = conn.getMetaData().getTypeInfo()) {
                while (rs.next()) {
                    String name = rs.getString("TYPE_NAME");
                    if (name == null || name.trim().isEmpty()) {
                        continue;
                    }
                    String trimmed = name.trim();
                    if (seen.add(trimmed.toLowerCase(Locale.ROOT))) {
                        names.add(trimmed);
                    }
                }
            }
            return names;
        });
    }

    public CompletionAssistantResponse completionAssistantSearch(
        Connection conn,
        JdbcAgentProfile profile,
        String configuredDatabase,
        CompletionAssistantRequest request
    ) {
        return unchecked(() -> {
            int limit = boundedLimit(request.getMax_results());
            List<CompletionAssistantCandidate> candidates = new ArrayList<>();
            List<CompletionAssistantObjectKind> kinds = normalizedObjectKinds(request);
            DatabaseMetaData meta = conn.getMetaData();
            String catalog = blankToNull(request.getDatabase());
            String schema = completionSchema(request);

            if (containsKind(kinds, CompletionAssistantObjectKind.SCHEMA)) {
                appendCompletionSchemas(candidates, meta, profile, request, limit);
            }
            if (candidates.size() < limit && containsTableLike(kinds)) {
                appendCompletionTables(candidates, meta, profile, catalog, schema, request, kinds, limit);
                if (candidates.isEmpty() && catalog != null && profile.getCatalogFallbackEnabled()) {
                    appendCompletionTables(candidates, meta, profile, null, schema, request, kinds, limit);
                }
                if (candidates.isEmpty()
                    && profile.getCatalogFallbackEnabled()
                    && hasConfiguredDatabase(configuredDatabase)
                    && !configuredDatabase.equals(catalog)) {
                    appendCompletionTables(candidates, meta, profile, configuredDatabase, schema, request, kinds, limit);
                }
            }
            if (candidates.size() < limit && containsKind(kinds, CompletionAssistantObjectKind.COLUMN)) {
                appendCompletionColumns(candidates, meta, profile, catalog, schema, request, limit);
                if (candidates.isEmpty() && catalog != null && profile.getCatalogFallbackEnabled()) {
                    appendCompletionColumns(candidates, meta, profile, null, schema, request, limit);
                }
                if (candidates.isEmpty()
                    && profile.getCatalogFallbackEnabled()
                    && hasConfiguredDatabase(configuredDatabase)
                    && !configuredDatabase.equals(catalog)) {
                    appendCompletionColumns(candidates, meta, profile, configuredDatabase, schema, request, limit);
                }
            }

            return new CompletionAssistantResponse(candidates, candidates.size() >= limit, false);
        });
    }

    public List<ColumnInfo> getColumns(Connection conn, JdbcAgentProfile profile, String configuredDatabase, String schema, String table) {
        return unchecked(() -> {
            DatabaseMetaData meta = conn.getMetaData();
            Set<String> primaryKeys = primaryKeys(meta, null, schema, table);
            List<ColumnInfo> result = new ArrayList<>();
            appendColumns(result, meta, null, schema, table, primaryKeys);

            // Some drivers resolve table names case-insensitively in SQL but use the exact
            // table pattern for DatabaseMetaData. Retry only when the driver opts in and
            // getTables() identifies one unambiguous table name.
            if (profile.getCaseInsensitiveTableMetadata() && (result.isEmpty() || primaryKeys.isEmpty())) {
                String resolvedTable = resolveCaseInsensitiveTableName(meta, profile, null, schema, table);
                if (resolvedTable != null && !resolvedTable.equals(table)) {
                    Set<String> resolvedPrimaryKeys = primaryKeys(meta, null, schema, resolvedTable);
                    if (result.isEmpty()) {
                        appendColumns(result, meta, null, schema, resolvedTable, resolvedPrimaryKeys);
                    } else {
                        markPrimaryKeys(result, resolvedPrimaryKeys);
                    }
                }
            }

            if (!result.isEmpty() && primaryKeys.isEmpty() && profile.getCatalogFallbackEnabled() && hasConfiguredDatabase(configuredDatabase)) {
                Set<String> fallbackPrimaryKeys = primaryKeys(meta, configuredDatabase, schema, table);
                if (profile.getCaseInsensitiveTableMetadata() && fallbackPrimaryKeys.isEmpty()) {
                    String resolvedTable = resolveCaseInsensitiveTableName(meta, profile, configuredDatabase, schema, table);
                    if (resolvedTable != null && !resolvedTable.equals(table)) {
                        fallbackPrimaryKeys = primaryKeys(meta, configuredDatabase, schema, resolvedTable);
                    }
                }
                markPrimaryKeys(result, fallbackPrimaryKeys);
            }
            if (result.isEmpty() && profile.getCatalogFallbackEnabled() && hasConfiguredDatabase(configuredDatabase)) {
                Set<String> fallbackPrimaryKeys = primaryKeys(meta, configuredDatabase, schema, table);
                appendColumns(result, meta, configuredDatabase, schema, table, fallbackPrimaryKeys);
                if (result.isEmpty() && profile.getCaseInsensitiveTableMetadata()) {
                    String resolvedTable = resolveCaseInsensitiveTableName(meta, profile, configuredDatabase, schema, table);
                    if (resolvedTable != null && !resolvedTable.equals(table)) {
                        Set<String> resolvedPrimaryKeys = primaryKeys(meta, configuredDatabase, schema, resolvedTable);
                        appendColumns(result, meta, configuredDatabase, schema, resolvedTable, resolvedPrimaryKeys);
                    }
                }
            }
            return result;
        });
    }

    public List<IndexInfo> listIndexes(
        Connection conn,
        JdbcAgentProfile profile,
        String configuredDatabase,
        String schema,
        String table
    ) {
        return unchecked(() -> {
            List<IndexInfo> result = listIndexesInternal(conn, null, schema, table);
            if (result.isEmpty() && profile.getCaseInsensitiveTableMetadata()) {
                String resolvedTable = resolveCaseInsensitiveTableName(conn.getMetaData(), profile, null, schema, table);
                if (resolvedTable != null && !resolvedTable.equals(table)) {
                    result = listIndexesInternal(conn, null, schema, resolvedTable);
                }
            }
            if (result.isEmpty() && profile.getCatalogFallbackEnabled() && hasConfiguredDatabase(configuredDatabase)) {
                result = listIndexesInternal(conn, configuredDatabase, schema, table);
                if (result.isEmpty() && profile.getCaseInsensitiveTableMetadata()) {
                    String resolvedTable = resolveCaseInsensitiveTableName(conn.getMetaData(), profile, configuredDatabase, schema, table);
                    if (resolvedTable != null && !resolvedTable.equals(table)) {
                        result = listIndexesInternal(conn, configuredDatabase, schema, resolvedTable);
                    }
                }
            }
            return result;
        });
    }

    private List<IndexInfo> listIndexesInternal(Connection conn, String catalog, String schema, String table) {
        return unchecked(() -> {
            DatabaseMetaData meta = conn.getMetaData();
            Map<String, List<IndexColumn>> indexes = new LinkedHashMap<>();
            Map<String, Boolean> unique = new LinkedHashMap<>();
            try (ResultSet rs = meta.getIndexInfo(blankToNull(catalog), blankToNull(schema), table, false, false)) {
                while (rs.next()) {
                    String name = rs.getString("INDEX_NAME");
                    String column = rs.getString("COLUMN_NAME");
                    if (name == null || column == null) {
                        continue;
                    }
                    indexes.computeIfAbsent(name, ignored -> new ArrayList<>()).add(
                        new IndexColumn(rs.getShort("ORDINAL_POSITION"), column)
                    );
                    unique.put(name, !rs.getBoolean("NON_UNIQUE"));
                }
            }

            List<IndexInfo> result = new ArrayList<>();
            for (Map.Entry<String, List<IndexColumn>> entry : indexes.entrySet()) {
                List<IndexColumn> orderedColumns = entry.getValue();
                orderedColumns.sort(Comparator.comparingInt(IndexColumn::getOrdinal));
                List<String> columns = new ArrayList<>();
                for (IndexColumn column : orderedColumns) {
                    columns.add(column.getName());
                }
                String name = entry.getKey();
                result.add(new IndexInfo(
                    name,
                    columns,
                    Boolean.TRUE.equals(unique.get(name)),
                    "PRIMARY".equalsIgnoreCase(name),
                    null,
                    null,
                    null,
                    null
                ));
            }
            return result;
        });
    }

    public List<ForeignKeyInfo> listForeignKeys(Connection conn, String schema, String table) {
        return unchecked(() -> {
            DatabaseMetaData meta = conn.getMetaData();
            List<ForeignKeyInfo> result = new ArrayList<>();
            try (ResultSet rs = meta.getImportedKeys(null, blankToNull(schema), table)) {
                while (rs.next()) {
                    String name = rs.getString("FK_NAME");
                    result.add(new ForeignKeyInfo(
                        name == null ? "" : name,
                        rs.getString("FKCOLUMN_NAME"),
                        rs.getString("PKTABLE_NAME"),
                        rs.getString("PKCOLUMN_NAME")
                    ));
                }
            }
            return result;
        });
    }

    public List<TriggerInfo> listTriggers(String schema, String table) {
        return Collections.emptyList();
    }

    private static String[] getDriverTableTypes(DatabaseMetaData meta, JdbcAgentProfile profile) throws Exception {
        Set<String> configuredTypes = new LinkedHashSet<>();
        for (String type : profile.getTableTypes()) {
            if (type != null) {
                configuredTypes.add(type.toUpperCase(Locale.ROOT));
            }
        }
        try (ResultSet rs = meta.getTableTypes()) {
            List<String> types = new ArrayList<>();
            while (rs.next()) {
                String type = rs.getString("TABLE_TYPE");
                if (type != null && configuredTypes.contains(type.toUpperCase(Locale.ROOT))) {
                    types.add(type);
                }
            }
            if (!types.isEmpty()) {
                return types.toArray(new String[0]);
            }
        } catch (Exception ignored) {
        }
        return profile.getTableTypes().toArray(new String[profile.getTableTypes().size()]);
    }

    public static String getIdentifierQuote(Connection conn, JdbcAgentProfile profile) {
        try {
            String quote = conn.getMetaData().getIdentifierQuoteString();
            if (quote != null && !quote.trim().isEmpty()) {
                return quote.trim();
            }
        } catch (Exception ignored) {
        }
        return profile.getIdentifierQuote();
    }

    public static String quoteIdentifier(String identifier, String quote) {
        return quote + identifier.replace(quote, quote + quote) + quote;
    }

    public static String schemaSwitchSql(Connection conn, JdbcAgentProfile profile, String schema) {
        if (profile.getSkipExecutionContext()) {
            return profile.schemaSwitchSql(schema);
        }
        String quote = getIdentifierQuote(conn, profile);
        return profile.schemaSwitchSql(schema, quote);
    }

    private void appendTables(
        List<TableInfo> result,
        DatabaseMetaData meta,
        JdbcAgentProfile profile,
        String catalog,
        String schema,
        MetadataListConstraints constraints
    ) throws Exception {
        String[] tableTypes = constrainedTableTypes(getDriverTableTypes(meta, profile), constraints);
        if (tableTypes.length == 0) {
            return;
        }
        // JDBC has no portable metadata limit/offset. Use table types for safe pushdown and filter/page locally.
        // schema 是 DatabaseMetaData.getTables() 的 schemaPattern，_ 和 % 具有通配符语义；
        // HANA 存在 _SYS_RT 等含下划线的 schema，需按 getSearchStringEscape() 转义，避免混入其他 schema 的对象。
        try (ResultSet rs = meta.getTables(catalog, escapeSchemaPattern(meta, schema, profile.getEscapeSchemaWildcards()), "%", tableTypes)) {
            while (rs.next()) {
                result.add(new TableInfo(
                    rs.getString("TABLE_NAME"),
                    normalizeTableType(rs.getString("TABLE_TYPE")),
                    rs.getString("REMARKS")
                ));
            }
        }
    }

    private static String[] constrainedTableTypes(String[] tableTypes, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        if (!normalized.hasObjectTypes()) {
            return tableTypes;
        }
        List<String> result = new ArrayList<>();
        for (String tableType : tableTypes) {
            if (normalized.tableTypeAllowed(tableType)) {
                result.add(tableType);
            }
        }
        return result.toArray(new String[0]);
    }

    private void appendCompletionSchemas(
        List<CompletionAssistantCandidate> result,
        DatabaseMetaData meta,
        JdbcAgentProfile profile,
        CompletionAssistantRequest request,
        int limit
    ) throws Exception {
        Set<String> names = new LinkedHashSet<>();
        try {
            appendSchemas(names, meta.getSchemas(null, null));
        } catch (Exception | AbstractMethodError first) {
            try {
                appendSchemas(names, meta.getSchemas());
            } catch (Exception | AbstractMethodError ignored) {
            }
        }
        List<String> sorted = new ArrayList<>(names);
        Collections.sort(sorted);
        for (String name : sorted) {
            if (result.size() >= limit) {
                return;
            }
            if (profile.getExcludedSchemas().contains(name.toUpperCase(Locale.ROOT)) || !completionNameMatches(name, request)) {
                continue;
            }
            result.add(new CompletionAssistantCandidate(
                name,
                CompletionAssistantCandidateKind.SCHEMA,
                request.getDatabase(),
                name,
                null,
                null,
                null,
                null
            ));
        }
    }

    private void appendCompletionTables(
        List<CompletionAssistantCandidate> result,
        DatabaseMetaData meta,
        JdbcAgentProfile profile,
        String catalog,
        String schema,
        CompletionAssistantRequest request,
        List<CompletionAssistantObjectKind> kinds,
        int limit
    ) throws Exception {
        String[] tableTypes = getDriverTableTypes(meta, profile);
        String schemaPattern = escapeSchemaPattern(meta, schema, profile.getEscapeSchemaWildcards());
        int initialSize = result.size();
        appendCompletionTableMatches(result, meta, catalog, schema, schemaPattern, completionPattern(meta, request), tableTypes, request, kinds, limit, false);
        // When a widened substring lookup (`%ZMESS%`) yields no hits, retry with an in-order
        // subsequence pattern (`%Z%M%E%S%S%`) so fuzzy names like `ZMEST_MESSAGE` are still found.
        if (result.size() == initialSize
            && request.getMatch_mode() == CompletionAssistantMatchMode.CONTAINS
            && request.getMask().trim().length() >= 2) {
            appendCompletionTableMatches(
                result,
                meta,
                catalog,
                schema,
                schemaPattern,
                fuzzyCompletionPattern(meta, request.getMask().trim()),
                tableTypes,
                request,
                kinds,
                limit,
                true
            );
        }
        result.sort(Comparator.comparing(CompletionAssistantCandidate::getName));
    }

    // A null catalog widens JDBC metadata reads to all catalogs. Drivers without
    // catalogs may still return a blank TABLE_CAT for the requested database.
    private static boolean matchesCompletionCatalog(ResultSet row, String requestedCatalog, String lookupCatalog) throws SQLException {
        if (requestedCatalog == null || requestedCatalog.equals(lookupCatalog)) {
            return true;
        }
        String actualCatalog = blankToNull(row.getString("TABLE_CAT"));
        return actualCatalog == null || requestedCatalog.equals(actualCatalog);
    }

    private void appendCompletionTableMatches(
        List<CompletionAssistantCandidate> result,
        DatabaseMetaData meta,
        String catalog,
        String schema,
        String schemaPattern,
        String tableNamePattern,
        String[] tableTypes,
        CompletionAssistantRequest request,
        List<CompletionAssistantObjectKind> kinds,
        int limit,
        boolean fuzzySubsequence
    ) throws Exception {
        String requestedCatalog = blankToNull(request.getDatabase());
        try (ResultSet rs = meta.getTables(catalog, schemaPattern, tableNamePattern, tableTypes)) {
            while (rs.next() && result.size() < limit) {
                if (!matchesCompletionCatalog(rs, requestedCatalog, catalog)) {
                    continue;
                }
                String name = rs.getString("TABLE_NAME");
                String type = normalizeTableType(rs.getString("TABLE_TYPE"));
                CompletionAssistantCandidateKind kind = completionTableKind(type);
                boolean matched = fuzzySubsequence ? completionFuzzyNameMatches(name, request) : completionNameMatches(name, request);
                if (!completionTableKindAllowed(kind, kinds) || !matched) {
                    continue;
                }
                // An unscoped lookup must keep the owner returned by JDBC so
                // alias completion can load columns from that physical table.
                String tableSchema = blankToNull(rs.getString("TABLE_SCHEM"));
                result.add(new CompletionAssistantCandidate(
                    name,
                    kind,
                    request.getDatabase(),
                    tableSchema != null ? tableSchema : schema,
                    null,
                    null,
                    rs.getString("REMARKS"),
                    null
                ));
            }
        }
    }

    private void appendCompletionColumns(
        List<CompletionAssistantCandidate> result,
        DatabaseMetaData meta,
        JdbcAgentProfile profile,
        String catalog,
        String schema,
        CompletionAssistantRequest request,
        int limit
    ) throws Exception {
        String table = request.getParent_name();
        if (table == null || table.trim().isEmpty()) {
            return;
        }
        String requestedCatalog = blankToNull(request.getDatabase());
        try (ResultSet rs = meta.getColumns(
            catalog,
            escapeSchemaPattern(meta, schema, profile.getEscapeSchemaWildcards()),
            escapeSchemaPattern(meta, table, true),
            completionPattern(meta, request)
        )) {
            while (rs.next() && result.size() < limit) {
                if (!matchesCompletionCatalog(rs, requestedCatalog, catalog)) {
                    continue;
                }
                String name = rs.getString("COLUMN_NAME");
                if (!completionNameMatches(name, request)) {
                    continue;
                }
                result.add(new CompletionAssistantCandidate(
                    name,
                    CompletionAssistantCandidateKind.COLUMN,
                    request.getDatabase(),
                    schema,
                    schema,
                    table,
                    rs.getString("REMARKS"),
                    rs.getString("TYPE_NAME")
                ));
            }
        }
    }

    private static List<CompletionAssistantObjectKind> normalizedObjectKinds(CompletionAssistantRequest request) {
        List<CompletionAssistantObjectKind> kinds = request.getObject_kinds();
        if (kinds.isEmpty()) {
            kinds = new ArrayList<>();
            kinds.add(CompletionAssistantObjectKind.TABLE);
            kinds.add(CompletionAssistantObjectKind.VIEW);
        }
        return kinds;
    }

    private static String completionSchema(CompletionAssistantRequest request) {
        String parentSchema = request.getParent_schema();
        if (parentSchema != null && !parentSchema.trim().isEmpty()) {
            return parentSchema;
        }
        return request.getSchema();
    }

    private static String completionPattern(DatabaseMetaData meta, CompletionAssistantRequest request) {
        String mask = request.getMask();
        if (mask.trim().isEmpty()) {
            return "%";
        }
        String escaped = escapeSchemaPattern(meta, mask, true);
        if (request.getMatch_mode() == CompletionAssistantMatchMode.CONTAINS) {
            return "%" + escaped + "%";
        }
        return escaped + "%";
    }

    private static String fuzzyCompletionPattern(DatabaseMetaData meta, String mask) {
        if (mask.isEmpty()) {
            return "%";
        }
        String escape;
        try {
            escape = meta.getSearchStringEscape();
        } catch (Exception ignored) {
            escape = null;
        }
        StringBuilder builder = new StringBuilder(mask.length() * 2 + 2);
        builder.append('%');
        for (int i = 0; i < mask.length(); i++) {
            String piece = String.valueOf(mask.charAt(i));
            if (escape != null && !escape.isEmpty()) {
                piece = piece.replace(escape, escape + escape)
                    .replace("%", escape + "%")
                    .replace("_", escape + "_");
            }
            builder.append(piece).append('%');
        }
        return builder.toString();
    }

    private static boolean completionNameMatches(String name, CompletionAssistantRequest request) {
        if (name == null) {
            return false;
        }
        String mask = request.getMask();
        if (mask.trim().isEmpty()) {
            return true;
        }
        String candidate = request.getCase_sensitive() ? name : name.toLowerCase(Locale.ROOT);
        String expected = request.getCase_sensitive() ? mask : mask.toLowerCase(Locale.ROOT);
        if (request.getMatch_mode() == CompletionAssistantMatchMode.CONTAINS) {
            return candidate.contains(expected);
        }
        return candidate.startsWith(expected);
    }

    private static boolean completionFuzzyNameMatches(String name, CompletionAssistantRequest request) {
        if (name == null) {
            return false;
        }
        String mask = request.getMask().trim();
        if (mask.isEmpty()) {
            return true;
        }
        String candidate = request.getCase_sensitive() ? name : name.toLowerCase(Locale.ROOT);
        String expected = request.getCase_sensitive() ? mask : mask.toLowerCase(Locale.ROOT);
        int cursor = 0;
        for (int i = 0; i < expected.length(); i++) {
            cursor = candidate.indexOf(expected.charAt(i), cursor);
            if (cursor < 0) {
                return false;
            }
            cursor++;
        }
        return true;
    }

    private static int boundedLimit(Integer requested) {
        if (requested == null) {
            return 100;
        }
        return Math.max(1, Math.min(1000, requested));
    }

    private static boolean containsKind(List<CompletionAssistantObjectKind> kinds, CompletionAssistantObjectKind kind) {
        return kinds.contains(kind);
    }

    private static boolean containsTableLike(List<CompletionAssistantObjectKind> kinds) {
        return kinds.contains(CompletionAssistantObjectKind.TABLE) || kinds.contains(CompletionAssistantObjectKind.VIEW);
    }

    private static CompletionAssistantCandidateKind completionTableKind(String type) {
        if ("VIEW".equalsIgnoreCase(type)) {
            return CompletionAssistantCandidateKind.VIEW;
        }
        return CompletionAssistantCandidateKind.TABLE;
    }

    private static boolean completionTableKindAllowed(
        CompletionAssistantCandidateKind kind,
        List<CompletionAssistantObjectKind> requestedKinds
    ) {
        if (kind == CompletionAssistantCandidateKind.VIEW) {
            return requestedKinds.contains(CompletionAssistantObjectKind.VIEW);
        }
        return requestedKinds.contains(CompletionAssistantObjectKind.TABLE);
    }

    private Set<String> primaryKeys(DatabaseMetaData meta, String catalog, String schema, String table) {
        Set<String> keys = new LinkedHashSet<>();
        try (ResultSet rs = meta.getPrimaryKeys(catalog, blankToNull(schema), table)) {
            while (rs.next()) {
                String name = rs.getString("COLUMN_NAME");
                if (name != null) {
                    keys.add(name);
                }
            }
        } catch (Exception ignored) {
        }
        return keys;
    }

    private String resolveCaseInsensitiveTableName(
        DatabaseMetaData meta,
        JdbcAgentProfile profile,
        String catalog,
        String schema,
        String requestedTable
    ) {
        if (requestedTable == null || requestedTable.trim().isEmpty()) {
            return null;
        }
        Set<String> matches = new LinkedHashSet<>();
        String[] tableTypes;
        try {
            tableTypes = getDriverTableTypes(meta, profile);
        } catch (Exception ignored) {
            tableTypes = profile.getTableTypes().toArray(new String[0]);
        }
        try (ResultSet rs = meta.getTables(blankToNull(catalog), blankToNull(schema), "%", tableTypes)) {
            while (rs.next()) {
                String name = rs.getString("TABLE_NAME");
                if (name != null && name.equalsIgnoreCase(requestedTable)) {
                    matches.add(name);
                }
            }
        } catch (Exception ignored) {
            return null;
        }
        return matches.size() == 1 ? matches.iterator().next() : null;
    }

    private static boolean hasConfiguredDatabase(String configuredDatabase) {
        return configuredDatabase != null && !configuredDatabase.trim().isEmpty();
    }

    private static void markPrimaryKeys(List<ColumnInfo> columns, Set<String> primaryKeys) {
        if (primaryKeys.isEmpty()) {
            return;
        }
        for (ColumnInfo column : columns) {
            if (primaryKeys.contains(column.getName())) {
                column.setIs_primary_key(true);
            }
        }
    }

    private static void appendSchemas(Set<String> names, ResultSet rs) throws Exception {
        try (ResultSet closeable = rs) {
            while (closeable.next()) {
                addNonBlank(names, closeable.getString("TABLE_SCHEM"));
            }
        }
    }

    private void appendColumns(
        List<ColumnInfo> result,
        DatabaseMetaData meta,
        String catalog,
        String schema,
        String table,
        Set<String> primaryKeys
    ) throws Exception {
        try (ResultSet rs = meta.getColumns(catalog, blankToNull(schema), table, "%")) {
            while (rs.next()) {
                String name = rs.getString("COLUMN_NAME");
                result.add(new ColumnInfo(
                    name,
                    rs.getString("TYPE_NAME"),
                    rs.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls,
                    rs.getString("COLUMN_DEF"),
                    primaryKeys.contains(name),
                    null,
                    rs.getString("REMARKS"),
                    intOrNull(rs, "COLUMN_SIZE"),
                    intOrNull(rs, "DECIMAL_DIGITS"),
                    characterLength(rs)
                ));
            }
        }
    }

    private static String normalizeTableType(String type) {
        if (type == null || type.trim().isEmpty()) {
            return "TABLE";
        }
        String normalized = type.toUpperCase(Locale.ROOT);
        if ("BASE TABLE".equals(normalized) || "COLUMN TABLE".equals(normalized) || "ROW TABLE".equals(normalized)) {
            return "TABLE";
        }
        if ("CALC VIEW".equals(normalized) || "JOIN VIEW".equals(normalized)
            || "OLAP VIEW".equals(normalized) || "HIERARCHY VIEW".equals(normalized)) {
            return "VIEW";
        }
        return type;
    }

    private static boolean isSqlServer(DatabaseMetaData meta) {
        try {
            String productName = meta.getDatabaseProductName();
            return productName != null && productName.toLowerCase(Locale.ROOT).contains("sql server");
        } catch (Exception | AbstractMethodError ignored) {
            return false;
        }
    }

    /**
     * SQL Server's JDBC driver appends the procedure group number to routine
     * names ("proc;1"). Use the real object name so the tree, source lookup and
     * double-click all address the same routine.
     */
    private static String stripSqlServerRoutineGroup(String name, boolean sqlServer) {
        if (!sqlServer || name == null) return name;
        int semicolon = name.lastIndexOf(';');
        if (semicolon <= 0 || semicolon == name.length() - 1) return name;
        for (int i = semicolon + 1; i < name.length(); i++) {
            char ch = name.charAt(i);
            if (ch < '0' || ch > '9') return name;
        }
        return name.substring(0, semicolon);
    }

    private static void appendRoutines(
        List<ObjectInfo> result,
        DatabaseMetaData meta,
        boolean escapeSchemaWildcards,
        String catalog,
        String schema,
        String schemaLabel
    ) {
        // schema 作为 getProcedures/getFunctions 的 schemaPattern，同样需要转义 _ 和 % 通配符
        // （databend 等驱动除外，见 escapeSchemaPattern）。
        String schemaPattern = escapeSchemaPattern(meta, schema, escapeSchemaWildcards);
        boolean sqlServer = isSqlServer(meta);
        Set<String> procedureNames = new LinkedHashSet<>();
        try (ResultSet rs = meta.getProcedures(catalog, schemaPattern, "%")) {
            while (rs.next()) {
                String name = stripSqlServerRoutineGroup(rs.getString("PROCEDURE_NAME"), sqlServer);
                if (name != null && !name.trim().isEmpty()) {
                    procedureNames.add(name);
                    result.add(new ObjectInfo(name, "PROCEDURE", schemaLabel, rs.getString("REMARKS")));
                }
            }
        } catch (Exception | AbstractMethodError ignored) {
            // Some JDBC drivers don't implement routine metadata.
        }
        try (ResultSet rs = meta.getFunctions(catalog, schemaPattern, "%")) {
            while (rs.next()) {
                String name = stripSqlServerRoutineGroup(rs.getString("FUNCTION_NAME"), sqlServer);
                if (name != null && !name.trim().isEmpty() && !procedureNames.contains(name)) {
                    result.add(new ObjectInfo(name, "FUNCTION", schemaLabel, rs.getString("REMARKS")));
                }
            }
        } catch (Exception | AbstractMethodError ignored) {
            // Some JDBC drivers don't implement function metadata separately.
        }
    }

    private static boolean containsRoutine(List<ObjectInfo> objects) {
        for (ObjectInfo object : objects) {
            if ("PROCEDURE".equalsIgnoreCase(object.getObject_type())
                || "FUNCTION".equalsIgnoreCase(object.getObject_type())) {
                return true;
            }
        }
        return false;
    }

    private static Integer intOrNull(ResultSet rs, String column) throws Exception {
        Object value = rs.getObject(column);
        return value instanceof Number ? ((Number) value).intValue() : null;
    }

    private static Integer characterLength(ResultSet rs) throws Exception {
        String typeName = rs.getString("TYPE_NAME");
        if (typeName == null) {
            return null;
        }
        String normalized = typeName.toLowerCase(Locale.ROOT);
        if (!normalized.contains("char") && !normalized.contains("text")) {
            return null;
        }
        return intOrNull(rs, "COLUMN_SIZE");
    }

    private static String blankToNull(String value) {
        return value == null || value.trim().isEmpty() ? null : value;
    }

    /**
     * 将 schema 名转义为可安全用作 {@link DatabaseMetaData#getTables(String, String, String, String[])}
     * 等 schemaPattern 参数的形式。
     *
     * <p>JDBC 的 schemaPattern 把 {@code _}（匹配任意单字符）和 {@code %}（匹配任意字符序列）当作通配符。
     * 当 schema 名本身含有这些字符时（例如 HANA 的 {@code _SYS_RT}、{@code _SYS_BIC}，或被引号引用的含
     * {@code %} 的 schema），直接作为 schemaPattern 传入会误匹配到其他 schema 的对象。参考 DBeaver 的
     * {@code JDBCUtils.escapeWildCards()}，按 {@link DatabaseMetaData#getSearchStringEscape()} 对通配符做转义。
     *
     * <p>当 schema 为空白（将映射为 {@code null}，表示不做 schema 过滤）或驱动未提供转义字符时，原样返回。
     */
    private static String escapeSchemaPattern(DatabaseMetaData meta, String schema, boolean escapeWildcards) {
        String normalized = blankToNull(schema);
        if (normalized == null) {
            return null;
        }
        // 某些驱动（如 databend）的 getSearchStringEscape() 返回 '\'，但其 getTables/getProcedures 把 _ 当字面量
        // 且忽略转义，转义反而匹配不到，导致含 _ 的库名（如 my_db）返回 0 行（#8114）。
        // 这类驱动通过 profile.escapeSchemaWildcards=false 关闭转义。
        if (!escapeWildcards) {
            return normalized;
        }
        String escape;
        try {
            escape = meta.getSearchStringEscape();
        } catch (Exception ignored) {
            escape = null;
        }
        if (escape == null || escape.isEmpty()) {
            return normalized;
        }
        // 先转义 escape 自身，再转义 % 和 _，顺序与 PreparedStatement.setEscapeProcessing / DBeaver 一致。
        String escapedEscape = normalized.replace(escape, escape + escape);
        String escapedPercent = escapedEscape.replace("%", escape + "%");
        String escapedUnderscore = escapedPercent.replace("_", escape + "_");
        return escapedUnderscore;
    }

    private static void addNonBlank(Set<String> values, String value) {
        if (value != null && !value.trim().isEmpty()) {
            values.add(value);
        }
    }

    private static <T> T unchecked(ThrowingSupplier<T> supplier) {
        try {
            return supplier.get();
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static final class IndexColumn {
        private final int ordinal;
        private final String name;

        private IndexColumn(int ordinal, String name) {
            this.ordinal = ordinal;
            this.name = name;
        }

        private int getOrdinal() {
            return ordinal;
        }

        private String getName() {
            return name;
        }
    }

    private interface ThrowingSupplier<T> {
        T get() throws Exception;
    }
}

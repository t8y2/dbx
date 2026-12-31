package com.dbx.agent.saphana;

import com.dbx.agent.CompletionAssistantCandidate;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.CompletionAssistantResponse;
import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.BlobBoundExecutor;
import com.dbx.agent.BlobBoundStatement;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MetadataSqlSupport;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

public final class SapHanaAgent extends ConfiguredJdbcAgent {
    public static final JdbcAgentProfile SAPHANA_PROFILE = new JdbcAgentProfile(
        "com.sap.db.jdbc.Driver",
        "jdbc:sap://{host}:{port}/?databaseName={database}",
        30015,
        false,
        Collections.emptySet(),
        Arrays.asList("COLUMN TABLE", "ROW TABLE", "TABLE", "VIEW", "CALC VIEW", "JOIN VIEW", "OLAP VIEW", "HIERARCHY VIEW")
    );

    public SapHanaAgent() {
        super(SAPHANA_PROFILE);
    }

    @Override
    public boolean supportsBlobBindStatements() {
        return true;
    }

    @Override
    public QueryResult executeBlobBoundStatements(List<String> previews, List<BlobBoundStatement> statements,
        String schema, int timeoutSecs, boolean transaction) {
        return BlobBoundExecutor.execute(requireConnected(), previews, statements, schema,
            this::setSchemaSQL, this::resetSchemaSQL, timeoutSecs, transaction);
    }

    @Override
    protected boolean includeColumnCommentsInTableDdl() {
        return true;
    }

    @Override
    public List<TableInfo> listTables(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints normalized = MetadataListConstraints.orNone(constraints);
        if (!normalized.includesTableLikeTypes()) {
            return Collections.emptyList();
        }
        String normalizedSchema = blankToNull(schema);
        if (normalizedSchema != null && normalized.hasFilter()) {
            List<TableInfo> catalogTables = queryCatalogTables(normalizedSchema, normalized);
            if (catalogTables != null) {
                return catalogTables;
            }
        }
        return super.listTables(schema, normalized);
    }

    @Override
    public CompletionAssistantResponse completionAssistantSearch(CompletionAssistantRequest request) {
        if (request != null && isTableLikeOnlyCompletionRequest(request.getObject_kinds())) {
            CompletionAssistantResponse response = queryCompletionTables(request);
            if (response != null) {
                return response;
            }
        }
        return super.completionAssistantSearch(request);
    }

    private List<TableInfo> queryCatalogTables(String schema, MetadataListConstraints constraints) {
        boolean includeTables = constraints.tableTypeAllowed("TABLE");
        boolean includeViews = constraints.tableTypeAllowed("VIEW");
        if (!includeTables && !includeViews) {
            return Collections.emptyList();
        }
        try {
            List<TableInfo> exact = executeCatalogTablesQuery(schema, includeTables, includeViews, constraints);
            if (exact == null || !exact.isEmpty() || constraints.isExactIdentity()) {
                return exact;
            }
            // An empty filtered page says nothing about whether the selected
            // schema exists. Resolve one owner independently of the filter.
            String fallback = resolveFallbackSchema(schema);
            return fallback == null ? exact : executeCatalogTablesQuery(fallback, includeTables, includeViews, constraints);
        } catch (Exception ignored) {
            // Fall back to JDBC DatabaseMetaData when SYS.TABLES/SYS.VIEWS cannot be queried.
            return null;
        }
    }

    private String resolveFallbackSchema(String schema) throws Exception {
        String sql = "SELECT SCHEMA_NAME FROM SYS.SCHEMAS WHERE UPPER(SCHEMA_NAME) = UPPER(?)";
        try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
            stmt.setString(1, schema);
            try (ResultSet rs = stmt.executeQuery()) {
                Set<String> matches = new LinkedHashSet<>();
                while (rs.next()) {
                    String name = rs.getString("SCHEMA_NAME");
                    if (schema.equals(name)) {
                        return null;
                    }
                    matches.add(name);
                }
                String upper = schema.toUpperCase(Locale.ROOT);
                if (matches.contains(upper)) {
                    return upper;
                }
                return matches.size() == 1 ? matches.iterator().next() : null;
            }
        }
    }

    private List<TableInfo> executeCatalogTablesQuery(
        String schema,
        boolean includeTables,
        boolean includeViews,
        MetadataListConstraints constraints
    ) throws Exception {
        String pattern = constraints.fuzzyLikePattern('\\').toUpperCase(Locale.ROOT);
        List<Object> args = new ArrayList<>();
        StringBuilder unionSql = new StringBuilder();
        if (includeTables) {
            unionSql.append("SELECT TABLE_NAME AS OBJECT_NAME, 'TABLE' AS OBJECT_TYPE, COMMENTS FROM SYS.TABLES WHERE SCHEMA_NAME = ?")
                .append(" AND (UPPER(TABLE_NAME) LIKE ? ESCAPE '\\' OR UPPER(COALESCE(COMMENTS, '')) LIKE ? ESCAPE '\\')");
            args.add(schema);
            args.add(pattern);
            args.add(pattern);
        }
        if (includeViews) {
            if (unionSql.length() > 0) {
                unionSql.append(" UNION ALL ");
            }
            unionSql.append("SELECT VIEW_NAME AS OBJECT_NAME, 'VIEW' AS OBJECT_TYPE, COMMENTS FROM SYS.VIEWS WHERE SCHEMA_NAME = ?")
                .append(" AND (UPPER(VIEW_NAME) LIKE ? ESCAPE '\\' OR UPPER(COALESCE(COMMENTS, '')) LIKE ? ESCAPE '\\')");
            args.add(schema);
            args.add(pattern);
            args.add(pattern);
        }
        StringBuilder sql = new StringBuilder("SELECT OBJECT_NAME, OBJECT_TYPE, COMMENTS FROM (")
            .append(unionSql)
            .append(") T ORDER BY OBJECT_NAME");
        MetadataSqlSupport.appendLimitOffset(sql, args, constraints);
        try (PreparedStatement stmt = requireConnection().prepareStatement(sql.toString())) {
            if (stmt == null) {
                return null;
            }
            bind(stmt, args);
            List<TableInfo> result = new ArrayList<>();
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString("OBJECT_NAME");
                    if (name == null || name.trim().isEmpty()) {
                        continue;
                    }
                    result.add(new TableInfo(name, rs.getString("OBJECT_TYPE"), rs.getString("COMMENTS")));
                }
            }
            return result;
        }
    }

    private CompletionAssistantResponse queryCompletionTables(CompletionAssistantRequest request) {
        List<CompletionAssistantObjectKind> kinds = normalizedCompletionKinds(request.getObject_kinds());
        boolean includeTables = kinds.contains(CompletionAssistantObjectKind.TABLE);
        boolean includeViews = kinds.contains(CompletionAssistantObjectKind.VIEW);
        if (!includeTables && !includeViews) {
            return new CompletionAssistantResponse(Collections.emptyList(), false, false);
        }
        int limit = boundedCompletionLimit(request.getMax_results());
        boolean caseSensitive = request.getCase_sensitive();
        String mask = request.getMask().trim();
        CompletionAssistantMatchMode matchMode = request.getMatch_mode();
        String database = blankToNull(request.getDatabase());
        String schema = request.getGlobal_search() ? null : firstNonBlank(request.getParent_schema(), request.getSchema());

        try {
            if (schema == null) {
                return queryCompletionTablesForSchema(null, false, includeTables, includeViews, mask, matchMode, caseSensitive, limit, database);
            }
            CompletionAssistantResponse exact = queryCompletionTablesForSchema(
                schema,
                false,
                includeTables,
                includeViews,
                mask,
                matchMode,
                caseSensitive,
                limit,
                database
            );
            if (exact == null || !exact.getCandidates().isEmpty() || caseSensitive) {
                return exact;
            }
            String upperSchema = schema.toUpperCase(Locale.ROOT);
            if (!upperSchema.equals(schema)) {
                CompletionAssistantResponse upper = queryCompletionTablesForSchema(
                    upperSchema,
                    false,
                    includeTables,
                    includeViews,
                    mask,
                    matchMode,
                    false,
                    limit,
                    database
                );
                if (upper == null || !upper.getCandidates().isEmpty()) {
                    return upper;
                }
            }
            return queryCompletionTablesForSchema(schema, true, includeTables, includeViews, mask, matchMode, false, limit, database);
        } catch (Exception ignored) {
            // Fall back to StandardJdbcMetadata when SYS.TABLES/SYS.VIEWS is inaccessible.
            return null;
        }
    }

    private CompletionAssistantResponse queryCompletionTablesForSchema(
        String schema,
        boolean caseInsensitiveSchema,
        boolean includeTables,
        boolean includeViews,
        String mask,
        CompletionAssistantMatchMode matchMode,
        boolean caseSensitive,
        int limit,
        String database
    ) throws Exception {
        String primaryPattern = mask.isEmpty()
            ? null
            : matchMode == CompletionAssistantMatchMode.CONTAINS
                ? "%" + escapeLikeLiteral(caseSensitive ? mask : mask.toUpperCase(Locale.ROOT)) + "%"
                : escapeLikeLiteral(caseSensitive ? mask : mask.toUpperCase(Locale.ROOT)) + "%";
        CompletionAssistantResponse primary = executeCompletionTablesQuery(
            schema,
            caseInsensitiveSchema,
            includeTables,
            includeViews,
            primaryPattern,
            caseSensitive,
            limit,
            database
        );
        if (primary == null) {
            return null;
        }
        if (matchMode != CompletionAssistantMatchMode.CONTAINS || mask.length() < 2 || primary.getCandidates().size() >= limit) {
            return primary;
        }
        String fuzzyPattern = buildFuzzyLikePattern(caseSensitive ? mask : mask.toUpperCase(Locale.ROOT));
        CompletionAssistantResponse fuzzy = executeCompletionTablesQuery(
            schema,
            caseInsensitiveSchema,
            includeTables,
            includeViews,
            fuzzyPattern,
            caseSensitive,
            limit,
            database
        );
        if (fuzzy == null || fuzzy.getCandidates().isEmpty()) {
            return primary;
        }
        List<CompletionAssistantCandidate> merged = new ArrayList<>(primary.getCandidates());
        Set<String> seen = new LinkedHashSet<>();
        for (CompletionAssistantCandidate candidate : merged) {
            seen.add(completionCandidateKey(candidate));
        }
        boolean incomplete = primary.getIncomplete() || fuzzy.getIncomplete();
        for (CompletionAssistantCandidate candidate : fuzzy.getCandidates()) {
            if (!seen.add(completionCandidateKey(candidate))) {
                continue;
            }
            if (merged.size() >= limit) {
                incomplete = true;
                break;
            }
            merged.add(candidate);
        }
        return new CompletionAssistantResponse(merged, incomplete, false);
    }

    private CompletionAssistantResponse executeCompletionTablesQuery(
        String schema,
        boolean caseInsensitiveSchema,
        boolean includeTables,
        boolean includeViews,
        String likePattern,
        boolean caseSensitive,
        int limit,
        String database
    ) throws Exception {
        List<Object> args = new ArrayList<>();
        StringBuilder unionSql = new StringBuilder();
        if (includeTables) {
            appendCatalogCompletionBranch(unionSql, args, "SYS.TABLES", "TABLE_NAME", "TABLE", schema, caseInsensitiveSchema, likePattern, caseSensitive);
        }
        if (includeViews) {
            if (unionSql.length() > 0) {
                unionSql.append(" UNION ALL ");
            }
            appendCatalogCompletionBranch(unionSql, args, "SYS.VIEWS", "VIEW_NAME", "VIEW", schema, caseInsensitiveSchema, likePattern, caseSensitive);
        }
        String sql = "SELECT SCHEMA_NAME, OBJECT_NAME, OBJECT_TYPE, COMMENTS FROM ("
            + unionSql
            + ") T ORDER BY OBJECT_NAME, SCHEMA_NAME LIMIT ?";
        args.add(limit + 1);

        try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
            if (stmt == null) {
                return null;
            }
            bind(stmt, args);
            List<CompletionAssistantCandidate> candidates = new ArrayList<>();
            boolean incomplete = false;
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String name = rs.getString("OBJECT_NAME");
                    if (name == null || name.trim().isEmpty()) {
                        continue;
                    }
                    if (candidates.size() >= limit) {
                        incomplete = true;
                        break;
                    }
                    String owner = blankToNull(rs.getString("SCHEMA_NAME"));
                    String objectType = rs.getString("OBJECT_TYPE");
                    CompletionAssistantCandidateKind kind = "VIEW".equalsIgnoreCase(objectType)
                        ? CompletionAssistantCandidateKind.VIEW
                        : CompletionAssistantCandidateKind.TABLE;
                    candidates.add(new CompletionAssistantCandidate(
                        name,
                        kind,
                        database,
                        owner != null ? owner : schema,
                        null,
                        null,
                        rs.getString("COMMENTS"),
                        null
                    ));
                }
            }
            return new CompletionAssistantResponse(candidates, incomplete, false);
        }
    }

    private static void appendCatalogCompletionBranch(
        StringBuilder sql,
        List<Object> args,
        String catalogView,
        String nameColumn,
        String objectType,
        String schema,
        boolean caseInsensitiveSchema,
        String likePattern,
        boolean caseSensitive
    ) {
        sql.append("SELECT SCHEMA_NAME, ")
            .append(nameColumn)
            .append(" AS OBJECT_NAME, '")
            .append(objectType)
            .append("' AS OBJECT_TYPE, COMMENTS FROM ")
            .append(catalogView)
            .append(" WHERE 1 = 1");
        if (schema != null) {
            sql.append(caseInsensitiveSchema ? " AND UPPER(SCHEMA_NAME) = UPPER(?)" : " AND SCHEMA_NAME = ?");
            args.add(schema);
        }
        if (likePattern != null) {
            if (caseSensitive) {
                sql.append(" AND ").append(nameColumn).append(" LIKE ? ESCAPE '\\'");
            } else {
                sql.append(" AND UPPER(").append(nameColumn).append(") LIKE ? ESCAPE '\\'");
            }
            args.add(likePattern);
        }
    }

    private static boolean isTableLikeOnlyCompletionRequest(List<CompletionAssistantObjectKind> kinds) {
        if (kinds == null || kinds.isEmpty()) {
            return true;
        }
        for (CompletionAssistantObjectKind kind : kinds) {
            if (kind != CompletionAssistantObjectKind.TABLE && kind != CompletionAssistantObjectKind.VIEW) {
                return false;
            }
        }
        return true;
    }

    private static List<CompletionAssistantObjectKind> normalizedCompletionKinds(List<CompletionAssistantObjectKind> kinds) {
        if (kinds == null || kinds.isEmpty()) {
            return Arrays.asList(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW);
        }
        return kinds;
    }

    private static int boundedCompletionLimit(Integer requested) {
        if (requested == null) {
            return 100;
        }
        return Math.max(1, Math.min(1000, requested));
    }

    private static String escapeLikeLiteral(String value) {
        return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
    }

    private static String buildFuzzyLikePattern(String value) {
        StringBuilder builder = new StringBuilder(value.length() * 2 + 2);
        builder.append('%');
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch == '\\' || ch == '%' || ch == '_') {
                builder.append('\\');
            }
            builder.append(ch).append('%');
        }
        return builder.toString();
    }

    private static String completionCandidateKey(CompletionAssistantCandidate candidate) {
        String schema = candidate.getSchema() == null ? "" : candidate.getSchema();
        String name = candidate.getName() == null ? "" : candidate.getName();
        String kind = candidate.getKind() == null ? "" : candidate.getKind().name();
        return schema + "\0" + name + "\0" + kind;
    }

    private static String firstNonBlank(String primary, String secondary) {
        String first = blankToNull(primary);
        return first != null ? first : blankToNull(secondary);
    }

    private static String blankToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static void bind(PreparedStatement stmt, List<Object> args) throws Exception {
        for (int i = 0; i < args.size(); i++) {
            Object arg = args.get(i);
            if (arg instanceof Integer) {
                stmt.setInt(i + 1, (Integer) arg);
            } else {
                stmt.setString(i + 1, arg == null ? null : String.valueOf(arg));
            }
        }
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        String normalizedType = objectType == null ? "" : objectType.trim().toUpperCase(Locale.ROOT);
        String catalogRelation;
        String nameColumn;
        switch (normalizedType) {
            case "PROCEDURE":
                catalogRelation = "SYS.PROCEDURES";
                nameColumn = "PROCEDURE_NAME";
                break;
            case "VIEW":
                catalogRelation = "SYS.VIEWS";
                nameColumn = "VIEW_NAME";
                break;
            default:
                return super.getObjectSource(schema, name, objectType);
        }

        return unchecked(() -> {
            boolean hasSchema = schema != null && !schema.trim().isEmpty();
            String resolvedSchema = schema;
            String source = "";
            if (hasSchema) {
                String sql = "SELECT DEFINITION FROM " + catalogRelation + " WHERE SCHEMA_NAME = ? AND " + nameColumn + " = ?";
                try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
                    stmt.setString(1, schema);
                    stmt.setString(2, name);
                    try (ResultSet rs = stmt.executeQuery()) {
                        if (rs.next()) {
                            String definition = rs.getString(1);
                            source = definition == null ? "" : definition;
                        }
                    }
                }
            } else {
                String sql = "SELECT SCHEMA_NAME, DEFINITION FROM " + catalogRelation
                    + " WHERE SCHEMA_NAME = CURRENT_SCHEMA AND " + nameColumn + " = ?";
                try (PreparedStatement stmt = requireConnection().prepareStatement(sql)) {
                    stmt.setString(1, name);
                    try (ResultSet rs = stmt.executeQuery()) {
                        if (rs.next()) {
                            String currentSchema = rs.getString(1);
                            if (currentSchema != null && !currentSchema.trim().isEmpty()) {
                                resolvedSchema = currentSchema;
                            }
                            String definition = rs.getString(2);
                            source = definition == null ? "" : definition;
                        }
                    }
                }
            }
            boolean editable = !"VIEW".equals(normalizedType) || !source.trim().isEmpty();
            return new ObjectSource(name, normalizedType, resolvedSchema, source, editable);
        });
    }

    public static void main(String[] args) {
        MultiSessionJsonRpcServer.withBlobBindings(SapHanaAgent::new).run();
    }
}

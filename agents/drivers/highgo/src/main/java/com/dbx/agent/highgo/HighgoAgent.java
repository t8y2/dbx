package com.dbx.agent.highgo;

import com.dbx.agent.CompletionAssistantCandidate;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.CompletionAssistantResponse;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.PostgresLikeAgent;
import com.dbx.agent.PostgresLikeAgentProfile;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.Map;
import java.util.TreeMap;

public final class HighgoAgent extends PostgresLikeAgent {
    public static final PostgresLikeAgentProfile HIGHGO_PROFILE = new PostgresLikeAgentProfile(
        "com.highgo.jdbc.Driver",
        "jdbc:highgo://{host}:{port}/{database}"
    );

    public HighgoAgent() {
        super(HIGHGO_PROFILE);
    }

    @Override
    public String setSchemaSQL(String schema) {
        if ("public".equals(schema)) {
            return super.setSchemaSQL(schema);
        }
        return super.setSchemaSQL(schema) + ", public";
    }

    /** Object types that only exist in the IvorySQL Oracle compatibility dictionaries. */
    private static final Set<String> DICTIONARY_OBJECT_TYPES = Set.of("PACKAGE", "PACKAGE_BODY", "SYNONYM");

    /** Reuse a filtered listing briefly so rapid typing coalesces into one catalog scan. */
    private static final long OBJECT_LIST_CACHE_TTL_MILLIS = 3_000L;

    private Connection dictionaryProbeConnection;
    private Boolean dictionaryProbeResult;
    /**
     * Cache is scoped to this agent instance. Each connection owns its own agent
     * process (the pool is keyed per connection), so the key deliberately omits
     * connection/database identity and cannot be shared across databases.
     */
    private final Map<String, CachedObjectList> objectListCache = new HashMap<>();

    @Override
    public List<ObjectInfo> listObjects(String schema) {
        return listObjects(schema, MetadataListConstraints.NONE);
    }

    @Override
    public List<ObjectInfo> listObjects(String schema, MetadataListConstraints constraints) {
        MetadataListConstraints limits = MetadataListConstraints.orNone(constraints);
        if (schema == null || schema.isEmpty()) {
            return new ArrayList<>();
        }
        List<String> requestedTypes = limits.getObjectTypes();
        // Skip the PostgreSQL catalog listing entirely when the caller only asks for
        // dictionary objects (sidebar search fires one request per object group, so
        // this avoids re-listing every table/procedure for a "package" search).
        boolean dictionaryOnly = requestedTypes != null
            && !requestedTypes.isEmpty()
            && DICTIONARY_OBJECT_TYPES.containsAll(requestedTypes);
        boolean needPostgresObjects = !dictionaryOnly;
        boolean needPackages = requestedTypes == null || requestedTypes.contains("PACKAGE");
        boolean needPackageBodies = requestedTypes == null || requestedTypes.contains("PACKAGE_BODY");
        boolean needSynonyms = requestedTypes == null || requestedTypes.contains("SYNONYM");

        boolean cacheable = limits.hasFilter() && !limits.isExactIdentity();
        String cacheKey = schema + '|' + needPostgresObjects + '|' + needPackages + '|' + needPackageBodies + '|' + needSynonyms;
        if (cacheable) {
            CachedObjectList cached = objectListCache.get(cacheKey);
            if (cached != null && System.currentTimeMillis() - cached.createdAt < OBJECT_LIST_CACHE_TTL_MILLIS) {
                return limits.filterObjects(cached.objects);
            }
        }

        List<ObjectInfo> result = new ArrayList<>();
        if (needPostgresObjects) {
            result.addAll(super.listObjects(schema));
        }
        if ((needPackages || needPackageBodies || needSynonyms) && supportsOracleDictionaries()) {
            appendOracleObjects(schema, needPackages, needPackageBodies, needSynonyms, result);
        }
        if (cacheable) {
            if (objectListCache.size() >= 32) {
                objectListCache.clear();
            }
            objectListCache.put(cacheKey, new CachedObjectList(List.copyOf(result), System.currentTimeMillis()));
        }
        return limits.filterObjects(result);
    }

    private void appendOracleObjects(String schema, boolean packages, boolean packageBodies, boolean synonyms, List<ObjectInfo> target) {
        // Query each branch only when requested and keep them independent: a missing
        // compatibility view (sys.all_synonyms on some builds) must not hide packages.
        if (packages) {
            appendDictionaryBranch(schema, "PACKAGE",
                "SELECT object_name FROM sys.all_objects "
                    + "WHERE owner IN (?, ?, ?) AND object_type = 'PACKAGE'",
                target);
        }
        if (packageBodies) {
            appendDictionaryBranch(schema, "PACKAGE_BODY",
                "SELECT object_name FROM sys.all_objects "
                    + "WHERE owner IN (?, ?, ?) AND object_type = 'PACKAGE BODY'",
                target);
        }
        if (synonyms) {
            appendDictionaryBranch(schema, "SYNONYM",
                "SELECT synonym_name FROM sys.all_synonyms WHERE owner IN (?, ?, ?)",
                target);
        }
    }

    private void appendDictionaryBranch(String schema, String objectType, String sql, List<ObjectInfo> target) {
        Connection conn = getConnection();
        if (conn == null) {
            return;
        }
        List<ObjectInfo> rows = new ArrayList<>();
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
            // Compare owner without a function wrapper so the dictionary index can be used.
            stmt.setString(1, schema);
            stmt.setString(2, schema.toUpperCase(Locale.ROOT));
            stmt.setString(3, schema.toLowerCase(Locale.ROOT));
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    rows.add(new ObjectInfo(rs.getString(1), objectType, schema, null));
                }
            }
        } catch (Exception e) {
            // The IvorySQL dictionary views are optional; a missing view must not
            // break the standard PostgreSQL object listing.
            System.err.println("[highgo] list " + objectType + " failed: "
                + e.getClass().getSimpleName() + ": " + e.getMessage());
            return;
        }
        rows.sort((left, right) -> left.getName().compareToIgnoreCase(right.getName()));
        target.addAll(rows);
    }

    private boolean supportsOracleDictionaries() {
        Connection conn = getConnection();
        if (conn == null) {
            return false;
        }
        if (conn == dictionaryProbeConnection && dictionaryProbeResult != null) {
            return dictionaryProbeResult;
        }
        boolean supported = false;
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT current_setting('ivorysql.compatible_mode', true) AS mode, "
                + "to_regclass('sys.all_objects') AS objects_view")) {
            try (ResultSet rs = stmt.executeQuery()) {
                if (rs.next()) {
                    supported = rs.getString("objects_view") != null
                        && "oracle".equalsIgnoreCase(rs.getString("mode"));
                }
            }
        } catch (Exception e) {
            supported = false;
        }
        if (dictionaryProbeConnection != conn) {
            objectListCache.clear();
        }
        dictionaryProbeConnection = conn;
        dictionaryProbeResult = supported;
        return supported;
    }

    private static final class CachedObjectList {
        private final List<ObjectInfo> objects;
        private final long createdAt;

        private CachedObjectList(List<ObjectInfo> objects, long createdAt) {
            this.objects = objects;
            this.createdAt = createdAt;
        }
    }

    @Override
    public ObjectSource getObjectSource(String schema, String name, String objectType) {
        String upperType = objectType == null ? "" : objectType.trim().toUpperCase();
        switch (upperType) {
            case "PACKAGE":
                return packageObjectSource(name, objectType, schema, "PACKAGE");
            case "PACKAGE BODY":
            case "PACKAGE_BODY":
                return packageObjectSource(name, objectType, schema, "PACKAGE BODY");
            case "SEQUENCE":
                String alterDdl = sequenceEditDdl(schema, name);
                if (!alterDdl.isEmpty()) {
                    return new ObjectSource(name, objectType, schema, alterDdl, true);
                }
                return new ObjectSource(name, objectType, schema, sequenceDdl(schema, name), false);
            case "SYNONYM":
                return new ObjectSource(name, objectType, schema, synonymDdl(schema, name), false);
            case "VIEW":
            case "MATERIALIZED VIEW":
                return viewObjectSource(schema, name, objectType);
            default:
                return super.getObjectSource(schema, name, objectType);
        }
    }

    /**
     * 读取视图定义。
     *
     * <p>基类用 {@code to_regclass('"schema"."name"')} 传参，但瀚高在 Oracle 兼容模式下会把
     * 双引号标识符折叠成大写，导致小写视图解析不到、源码返回空。这里对纯小写名字改用
     * 不带引号的 {@code schema.name}（不加引号按小写解析），其它名字保留引号形式。</p>
     */
    private ObjectSource viewObjectSource(String schema, String name, String objectType) {
        Connection conn = getConnection();
        if (conn == null) {
            return new ObjectSource(name, objectType, schema, "", false);
        }
        String qualified = unquotedQualifiedName(schema, name);
        String sql = "SELECT " + getProfile().catalogPrefixedFunction("get_viewdef") + "("
            + getProfile().catalogBuiltinFunction("to_regclass") + "(?), true)";
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
            stmt.setString(1, qualified);
            try (ResultSet rs = stmt.executeQuery()) {
                String source = rs.next() ? rs.getString(1) : null;
                return new ObjectSource(name, objectType, schema, source == null ? "" : source, false);
            }
        } catch (Exception e) {
            System.err.println("[highgo] view source failed for " + qualified + ": "
                + e.getClass().getSimpleName() + ": " + e.getMessage());
            return new ObjectSource(name, objectType, schema, "", false);
        }
    }

    private static String unquotedQualifiedName(String schema, String name) {
        String simpleName = name == null ? "" : name;
        String simpleSchema = schema == null ? "" : schema;
        boolean nameIsSimple = simpleName.matches("[a-z_][a-z0-9_$]*");
        boolean schemaIsSimple = simpleSchema.isEmpty() || simpleSchema.matches("[a-z_][a-z0-9_$]*");
        if (nameIsSimple && schemaIsSimple) {
            return simpleSchema.isEmpty() ? simpleName : simpleSchema + "." + simpleName;
        }
        String quotedName = quoteIdentifier(simpleName);
        return simpleSchema.isEmpty() ? quotedName : quoteIdentifier(simpleSchema) + "." + quotedName;
    }

    private static String quoteIdentifier(String identifier) {
        return "\"" + identifier.replace("\"", "\"\"") + "\"";
    }

    /**
     * Dictionary lookups compare owner/name case-insensitively because Oracle-compat
     * clients pass bare identifiers that the server resolves with its own folding
     * rules. Trade-off: two objects that differ only by case (created quoted, e.g.
     * "Foo" vs "FOO") would match the same row; such pairs are not distinguishable
     * through these sys.* views, so the first row wins. This mirrors how the
     * compatibility mode exposes the dictionary and is documented here instead of
     * silently changing match semantics.
     */
    private String packageSource(String schema, String name, String dictionaryType) {
        Connection conn = getConnection();
        if (conn == null) {
            return "";
        }
        StringBuilder builder = new StringBuilder();
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT text FROM sys.all_source "
                + "WHERE upper(owner) = upper(?) AND upper(name) = upper(?) AND upper(type) = ? "
                + "ORDER BY line")) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            stmt.setString(3, dictionaryType);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String line = rs.getString(1);
                    if (line != null) {
                        builder.append(line);
                        if (!line.endsWith("\n")) {
                            builder.append('\n');
                        }
                    }
                }
            }
        } catch (Exception e) {
            return "";
        }
        return builder.toString().trim();
    }

    private ObjectSource packageObjectSource(String name, String objectType, String schema, String dictionaryType) {
        String source = packageSource(schema, name, dictionaryType);
        if (source.isEmpty()) {
            return new ObjectSource(name, objectType, schema, "", false);
        }
        return new ObjectSource(name, objectType, schema, editablePackageSource(source), true);
    }

    /** ALL_SOURCE 的文本不带 CREATE OR REPLACE 头，补齐后才能直接执行保存。 */
    private static String editablePackageSource(String source) {
        String text = source.trim();
        while (text.endsWith("/")) {
            text = text.substring(0, text.length() - 1).trim();
        }
        String upper = text.toUpperCase();
        if (upper.startsWith("CREATE OR REPLACE ")) {
            return text;
        }
        if (upper.startsWith("CREATE ")) {
            return "CREATE OR REPLACE " + text.substring("CREATE ".length());
        }
        return "CREATE OR REPLACE " + text;
    }

    private String sequenceDdl(String schema, String name) {
        Connection conn = getConnection();
        if (conn == null) {
            return "";
        }
        String ddl = sequenceDdlFrom(conn, schema, name,
            "SELECT * FROM sys.all_sequences WHERE upper(sequence_owner) = upper(?) AND upper(sequence_name) = upper(?)", false);
        if (ddl.isEmpty()) {
            ddl = sequenceDdlFrom(conn, schema, name,
                "SELECT * FROM pg_sequences WHERE upper(schemaname) = upper(?) AND upper(sequencename) = upper(?)", false);
        }
        return ddl;
    }

    /** 序列的编辑形式：ALTER 不会重建序列，也不会重置当前值。 */
    private String sequenceEditDdl(String schema, String name) {
        Connection conn = getConnection();
        if (conn == null) {
            return "";
        }
        String ddl = sequenceDdlFrom(conn, schema, name,
            "SELECT * FROM sys.all_sequences WHERE upper(sequence_owner) = upper(?) AND upper(sequence_name) = upper(?)", true);
        if (ddl.isEmpty()) {
            ddl = sequenceDdlFrom(conn, schema, name,
                "SELECT * FROM pg_sequences WHERE upper(schemaname) = upper(?) AND upper(sequencename) = upper(?)", true);
        }
        return ddl;
    }

    private String sequenceDdlFrom(Connection conn, String schema, String name, String sql, boolean alter) {
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) {
                    return "";
                }
                String increment = firstNonNull(safeGet(rs, "increment_by"), safeGet(rs, "increment"));
                String minValue = firstNonNull(safeGet(rs, "min_value"), safeGet(rs, "minimum_value"));
                String maxValue = firstNonNull(safeGet(rs, "max_value"), safeGet(rs, "maximum_value"));
                String startWith = firstNonNull(safeGet(rs, "last_number"), safeGet(rs, "start_value"));
                String cacheSize = firstNonNull(safeGet(rs, "cache_size"), safeGet(rs, "cache"));
                String cycle = firstNonNull(safeGet(rs, "cycle_flag"), safeGet(rs, "cycle"));
                StringBuilder ddl = new StringBuilder();
                if (alter) {
                    ddl.append("-- 修改起始值需自行写成 ALTER SEQUENCE ").append(schema).append('.').append(name)
                        .append(" RESTART WITH n;（会重置当前值）").append('\n');
                    ddl.append("ALTER SEQUENCE ").append(schema).append('.').append(name).append('\n');
                } else {
                    ddl.append("CREATE SEQUENCE ").append(schema).append('.').append(name).append('\n');
                }
                appendSequenceOption(ddl, "INCREMENT BY ", increment);
                appendSequenceOption(ddl, "MINVALUE ", minValue);
                appendSequenceOption(ddl, "MAXVALUE ", maxValue);
                if (!alter) {
                    appendSequenceOption(ddl, "START WITH ", startWith);
                }
                appendSequenceOption(ddl, "CACHE ", cacheSize);
                if (cycle != null) {
                    ddl.append("    ");
                    boolean cycles = "Y".equalsIgnoreCase(cycle) || "YES".equalsIgnoreCase(cycle) || "TRUE".equalsIgnoreCase(cycle);
                    ddl.append(cycles ? "CYCLE" : "NOCYCLE").append('\n');
                }
                return ddl.toString().trim() + ";";
            }
        } catch (Exception e) {
            System.err.println("[highgo] sequence ddl query failed: "
                + e.getClass().getSimpleName() + ": " + e.getMessage());
            return "";
        }
    }

    private static void appendSequenceOption(StringBuilder ddl, String label, String value) {
        if (value == null || value.trim().isEmpty()) {
            return;
        }
        ddl.append("    ").append(label).append(value.trim()).append('\n');
    }

    private static String firstNonNull(String... values) {
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) {
                return value.trim();
            }
        }
        return null;
    }

    private String synonymDdl(String schema, String name) {
        Connection conn = getConnection();
        if (conn == null) {
            return "";
        }
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT table_owner, table_name, db_link FROM sys.all_synonyms "
                + "WHERE upper(owner) = upper(?) AND upper(synonym_name) = upper(?)")) {
            stmt.setString(1, schema);
            stmt.setString(2, name);
            try (ResultSet rs = stmt.executeQuery()) {
                if (!rs.next()) {
                    return "";
                }
                StringBuilder ddl = new StringBuilder();
                ddl.append("CREATE OR REPLACE SYNONYM ").append(schema).append('.').append(name)
                    .append(" FOR ").append(rs.getString("table_owner")).append('.').append(rs.getString("table_name"));
                String dbLink = rs.getString("db_link");
                if (dbLink != null && !dbLink.trim().isEmpty()) {
                    ddl.append('@').append(dbLink);
                }
                return ddl.append(';').toString();
            }
        } catch (Exception e) {
            return "";
        }
    }

    @Override
    public CompletionAssistantResponse completionAssistantSearch(CompletionAssistantRequest request) {
        if (request == null || !supportsOracleDictionaries()) {
            return super.completionAssistantSearch(request);
        }
        String packageName = request.getParent_name();
        boolean routineRequested = false;
        for (CompletionAssistantObjectKind kind : request.getObject_kinds()) {
            if (kind == CompletionAssistantObjectKind.ROUTINE
                || kind == CompletionAssistantObjectKind.PROCEDURE
                || kind == CompletionAssistantObjectKind.FUNCTION) {
                routineRequested = true;
                break;
            }
        }
        if (!routineRequested || packageName == null || packageName.trim().isEmpty()) {
            return super.completionAssistantSearch(request);
        }
        String parentSchema = request.getParent_schema();
        String schema = parentSchema == null || parentSchema.trim().isEmpty()
            ? request.getSchema()
            : parentSchema.trim();
        Integer requestedLimit = request.getMax_results();
        int limit = requestedLimit == null || requestedLimit <= 0 ? 1000 : Math.min(requestedLimit, 1000);

        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        Connection conn = getConnection();
        if (conn == null) {
            return new CompletionAssistantResponse(candidates, false, false);
        }
        String package_ = packageName.trim();
        Map<String, PackageMember> members = new LinkedHashMap<>();
        try {
            loadPackageMemberNames(conn, schema, package_, members);
        } catch (Exception namesError) {
            System.err.println("[highgo] package member name query failed: "
                + namesError.getClass().getSimpleName() + ": " + namesError.getMessage());
        }
        try {
            loadPackageMemberArguments(conn, schema, package_, members);
        } catch (Exception argsError) {
            System.err.println("[highgo] package member argument query failed: "
                + argsError.getClass().getSimpleName() + ": " + argsError.getMessage());
        }
        List<PackageMember> matched = new ArrayList<>();
        for (PackageMember member : members.values()) {
            if (matchesMask(member.name, request)) {
                matched.add(member);
            }
        }
        if (matched.size() > limit) {
            matched = matched.subList(0, limit);
        }
        candidates.addAll(packageCandidates(matched, schema, package_, request, limit));
        return new CompletionAssistantResponse(candidates, members.size() > limit, false);
    }

    private int loadPackageMemberNames(
        Connection conn,
        String schema,
        String packageName,
        Map<String, PackageMember> members
    ) throws Exception {
        int rowCount = 0;
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT procedure_name, subprogram_id FROM sys.all_procedures "
                + "WHERE object_type = 'PACKAGE' AND procedure_name IS NOT NULL "
                + "AND upper(owner) = upper(?) AND upper(object_name) = upper(?) "
                + "ORDER BY subprogram_id, procedure_name")) {
            stmt.setString(1, schema);
            stmt.setString(2, packageName);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    String memberName = trimToNull(safeGet(rs, "procedure_name"));
                    if (memberName == null) {
                        continue;
                    }
                    rowCount++;
                    memberFor(members, memberName, safeInt(rs, "subprogram_id"));
                }
            }
        }
        return rowCount;
    }

    private int loadPackageMemberArguments(
        Connection conn,
        String schema,
        String packageName,
        Map<String, PackageMember> members
    ) throws Exception {
        int rowCount = 0;
        try (PreparedStatement stmt = conn.prepareStatement(
            "SELECT * FROM sys.all_arguments "
                + "WHERE upper(owner) = upper(?) AND upper(package_name) = upper(?)")) {
            stmt.setString(1, schema);
            stmt.setString(2, packageName);
            try (ResultSet rs = stmt.executeQuery()) {
                while (rs.next()) {
                    Integer level = safeInt(rs, "data_level");
                    if (level != null && level > 0) {
                        // Nested record attribute rows are not subprogram signatures.
                        continue;
                    }
                    String memberName = safeGet(rs, "procedure_name");
                    if (memberName == null || memberName.trim().isEmpty()
                        || memberName.trim().equalsIgnoreCase(packageName)) {
                        memberName = safeGet(rs, "object_name");
                    }
                    memberName = trimToNull(memberName);
                    if (memberName == null || memberName.equalsIgnoreCase(packageName)) {
                        continue;
                    }
                    rowCount++;
                    PackageMember member = memberFor(members, memberName, safeInt(rs, "subprogram_id"));
                    Integer position = safeInt(rs, "position");
                    if (position == null) {
                        continue;
                    }
                    String dataType = argumentType(rs);
                    if (position == 0) {
                        // POSITION 0 is the return value row of a package function.
                        member.function = true;
                        member.returnType = dataType;
                    } else {
                        String signature = argumentSignature(rs, dataType);
                        if (!signature.isEmpty()) {
                            member.arguments.put(position, signature);
                        }
                    }
                }
            }
        }
        return rowCount;
    }

    private static PackageMember memberFor(Map<String, PackageMember> members, String name, Integer subprogramId) {
        String key = name + '\u0000' + (subprogramId == null ? "" : subprogramId);
        PackageMember member = members.get(key);
        if (member == null) {
            member = new PackageMember(name);
            members.put(key, member);
        }
        return member;
    }

    private static boolean matchesMask(String name, CompletionAssistantRequest request) {
        String mask = nullToEmpty(request.getMask()).trim();
        if (mask.isEmpty()) {
            return true;
        }
        boolean contains = request.getMatch_mode() == CompletionAssistantMatchMode.CONTAINS;
        String value = name;
        // LIKE semantics: '%' and '_' are wildcards only for the escaped mask.
        StringBuilder regex = new StringBuilder();
        for (int i = 0; i < mask.length(); i++) {
            char c = mask.charAt(i);
            if (c == '%') {
                regex.append(".*");
            } else if (c == '_') {
                regex.append('.');
            } else {
                regex.append(java.util.regex.Pattern.quote(String.valueOf(c)));
            }
        }
        String pattern = contains ? ".*" + regex + ".*" : regex + ".*";
        return java.util.regex.Pattern.compile(pattern, java.util.regex.Pattern.CASE_INSENSITIVE)
            .matcher(value)
            .matches();
    }

    private List<CompletionAssistantCandidate> packageCandidates(
        Iterable<PackageMember> members,
        String schema,
        String packageName,
        CompletionAssistantRequest request,
        int limit
    ) {
        String database = request.getDatabase().isEmpty() ? null : request.getDatabase();
        List<CompletionAssistantCandidate> candidates = new ArrayList<>();
        for (PackageMember member : members) {
            if (candidates.size() >= limit) {
                break;
            }
            String signature = member.arguments.isEmpty() ? null : String.join(", ", member.arguments.values());
            candidates.add(new CompletionAssistantCandidate(
                member.name,
                member.function ? CompletionAssistantCandidateKind.FUNCTION : CompletionAssistantCandidateKind.PROCEDURE,
                database,
                schema,
                schema,
                packageName,
                null,
                member.function ? member.returnType : null,
                signature,
                null
            ));
        }
        return candidates;
    }

    private static String argumentSignature(ResultSet rs, String dataType) throws Exception {
        return formatArgumentSignature(safeGet(rs, "argument_name"), safeGet(rs, "in_out"), dataType);
    }

    /** Pure formatter for one routine argument: "name direction type", empty parts skipped. */
    static String formatArgumentSignature(String name, String inOut, String dataType) {
        List<String> parts = new ArrayList<>();
        String normalizedName = nullToEmpty(name).trim();
        if (!normalizedName.isEmpty()) {
            parts.add(normalizedName);
        }
        String direction = nullToEmpty(inOut).replace('/', ' ').trim().replaceAll("\\s+", " ");
        if (!direction.isEmpty()) {
            parts.add(direction);
        }
        String normalizedType = nullToEmpty(dataType).trim();
        if (!normalizedType.isEmpty()) {
            parts.add(normalizedType);
        }
        return String.join(" ", parts);
    }

    private static String argumentType(ResultSet rs) throws Exception {
        return formatArgumentType(
            safeGet(rs, "type_name"),
            safeGet(rs, "type_owner"),
            safeGet(rs, "type_subname"),
            safeGet(rs, "data_type"),
            safeGet(rs, "data_precision"),
            safeGet(rs, "data_scale"),
            safeGet(rs, "data_length"));
    }

    /**
     * Pure formatter for an argument type. User-defined types use
     * owner.type.subtype, NUMBER-like types append (precision[, scale]) and
     * character types append (length); everything else is returned untouched.
     */
    static String formatArgumentType(
        String typeName,
        String typeOwner,
        String typeSubname,
        String dataType,
        String precision,
        String scale,
        String length
    ) {
        String normalizedTypeName = nullToEmpty(typeName).trim();
        if (!normalizedTypeName.isEmpty()) {
            String owner = nullToEmpty(typeOwner).trim();
            String subName = nullToEmpty(typeSubname).trim();
            StringBuilder builder = new StringBuilder();
            if (!owner.isEmpty()) {
                builder.append(owner).append('.');
            }
            builder.append(normalizedTypeName);
            if (!subName.isEmpty()) {
                builder.append('.').append(subName);
            }
            return builder.toString();
        }
        String declaredType = nullToEmpty(dataType).trim();
        String upperType = declaredType.toUpperCase(Locale.ROOT);
        if ("NUMBER".equals(upperType) || "NUMERIC".equals(upperType) || "DECIMAL".equals(upperType)) {
            String normalizedPrecision = trimToNull(precision);
            if (normalizedPrecision != null) {
                String normalizedScale = trimToNull(scale);
                return normalizedScale == null ? declaredType + "(" + normalizedPrecision + ")" : declaredType + "(" + normalizedPrecision + ", " + normalizedScale + ")";
            }
        } else if ("CHAR".equals(upperType) || "VARCHAR".equals(upperType) || "VARCHAR2".equals(upperType)
            || "NCHAR".equals(upperType) || "NVARCHAR2".equals(upperType) || "RAW".equals(upperType)) {
            String normalizedLength = trimToNull(length);
            if (normalizedLength != null) {
                return declaredType + "(" + normalizedLength + ")";
            }
        }
        return declaredType;
    }

    private static String safeGet(ResultSet rs, String label) {
        try {
            return rs.getString(label);
        } catch (Exception ignored) {
            return null;
        }
    }

    private static Integer safeInt(ResultSet rs, String label) {
        try {
            int value = rs.getInt(label);
            return rs.wasNull() ? null : value;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String trimToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String nullToEmpty(String value) {
        return value == null ? "" : value;
    }

    private static final class PackageMember {
        private final String name;
        private final Map<Integer, String> arguments = new TreeMap<>();
        private boolean function;
        private String returnType;

        private PackageMember(String name) {
            this.name = name;
        }
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(HighgoAgent::new).run();
    }
}

package com.dbx.agent.saphana;

import com.dbx.agent.CompletionAssistantCandidate;
import com.dbx.agent.CompletionAssistantCandidateKind;
import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.TestSupport;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SapHanaAgentMetadataTest {
    @Test
    void listsAllHanaViewTypesAndClassifiesThemAsViews() {
        List<TableInfo> tables = metadataAgent().listTables("_SYS_BIC");

        assertEquals(6, tables.size());
        assertEquals(5, tables.stream().filter(table -> "VIEW".equals(table.getTable_type())).count());
        assertEquals(1, tables.stream().filter(table -> "TABLE".equals(table.getTable_type())).count());
    }

    @Test
    void viewOnlyObjectListingIncludesModeledViews() {
        var objects = metadataAgent().listObjects("_SYS_BIC", new MetadataListConstraints(null, null, null, List.of("VIEW")));

        assertEquals(5, objects.size());
        assertTrue(objects.stream().allMatch(object -> "VIEW".equals(object.getObject_type())));
        assertTrue(objects.stream().allMatch(object -> "_SYS_BIC".equals(object.getSchema())));
    }

    @Test
    void viewCompletionIncludesModeledViewsWithoutTables() throws ReflectiveOperationException {
        CompletionAssistantRequest request = completionRequest("_SYS_BIC", "", CompletionAssistantMatchMode.PREFIX, List.of(CompletionAssistantObjectKind.VIEW), 100);
        var result = metadataAgent().completionAssistantSearch(request);

        assertEquals(5, result.getCandidates().size());
        assertTrue(result.getCandidates().stream().allMatch(candidate -> candidate.getKind() == CompletionAssistantCandidateKind.VIEW));
    }

    @Test
    void completionAssistantFindsFuzzySubsequenceTableCaseInsensitivelyFromSystemCatalog() throws ReflectiveOperationException {
        List<List<Object>> executedParams = new ArrayList<>();
        SapHanaAgent agent = catalogAgent(executedParams, params -> {
            if (params.contains("SAPHANADB") && params.contains("%Z%M%E%S%S%")) {
                return List.of(mapOf("SCHEMA_NAME", "SAPHANADB", "OBJECT_NAME", "ZMEST_MESSAGE", "OBJECT_TYPE", "TABLE", "COMMENTS", "Message queue"));
            }
            return List.of();
        });

        CompletionAssistantRequest request = completionRequest("saphanadb", "zmess", CompletionAssistantMatchMode.CONTAINS, List.of(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW), 200);
        var result = agent.completionAssistantSearch(request);

        assertEquals(List.of("ZMEST_MESSAGE"), result.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());
        assertEquals("SAPHANADB", result.getCandidates().get(0).getSchema());
        assertEquals("Message queue", result.getCandidates().get(0).getComment());
        assertTrue(executedParams.stream().anyMatch(params -> params.contains("SAPHANADB") && params.contains("%Z%M%E%S%S%")));
    }

    @Test
    void completionAssistantMergesContainsAndFuzzySubsequenceMatchesWithoutDuplicates() throws ReflectiveOperationException {
        List<List<Object>> executedParams = new ArrayList<>();
        SapHanaAgent agent = catalogAgent(executedParams, params -> {
            if (params.contains("%ZMESS%")) {
                return List.of(mapOf("SCHEMA_NAME", "SAPHANADB", "OBJECT_NAME", "APP_ZMESS_LOG", "OBJECT_TYPE", "TABLE", "COMMENTS", null));
            }
            if (params.contains("%Z%M%E%S%S%")) {
                return List.of(
                    mapOf("SCHEMA_NAME", "SAPHANADB", "OBJECT_NAME", "APP_ZMESS_LOG", "OBJECT_TYPE", "TABLE", "COMMENTS", null),
                    mapOf("SCHEMA_NAME", "SAPHANADB", "OBJECT_NAME", "ZMEST_MESSAGE", "OBJECT_TYPE", "TABLE", "COMMENTS", null)
                );
            }
            return List.of();
        });

        CompletionAssistantRequest request = completionRequest("SAPHANADB", "ZMESS", CompletionAssistantMatchMode.CONTAINS, List.of(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW), 200);
        var result = agent.completionAssistantSearch(request);

        assertEquals(List.of("APP_ZMESS_LOG", "ZMEST_MESSAGE"), result.getCandidates().stream().map(CompletionAssistantCandidate::getName).toList());
    }

    @Test
    void listTablesPushesDownFuzzyFilterAndCaseInsensitiveSchemaToSystemCatalog() {
        List<List<Object>> executedParams = new ArrayList<>();
        SapHanaAgent agent = catalogAgent(executedParams, params -> {
            if (params.equals(List.of("saphanadb"))) {
                return List.of(mapOf("SCHEMA_NAME", "SAPHANADB"));
            }
            if (params.contains("SAPHANADB") && params.contains("%Z%M%E%S%S%")) {
                return List.of(mapOf("OBJECT_NAME", "ZMEST_MESSAGE", "OBJECT_TYPE", "TABLE", "COMMENTS", "Message table"));
            }
            return List.of();
        });

        List<TableInfo> tables = agent.listTables("saphanadb", new MetadataListConstraints("zmess", 50, null, null));

        assertEquals(1, tables.size());
        assertEquals("ZMEST_MESSAGE", tables.get(0).getName());
        assertEquals("TABLE", tables.get(0).getTable_type());
        assertTrue(executedParams.stream().anyMatch(params -> params.contains("SAPHANADB") && params.contains("%Z%M%E%S%S%") && params.contains(50)));
    }

    @Test
    void filteredTableMissDoesNotCrossIntoAnotherVisibleSchema() {
        List<List<Object>> executedParams = new ArrayList<>();
        SapHanaAgent agent = catalogAgent(executedParams, params -> {
            if (params.equals(List.of("Sales"))) {
                return List.of(mapOf("SCHEMA_NAME", "SALES"), mapOf("SCHEMA_NAME", "Sales"));
            }
            if (params.contains("SALES")) {
                return List.of(mapOf("OBJECT_NAME", "ORDERS", "OBJECT_TYPE", "TABLE"));
            }
            return List.of();
        });

        assertTrue(agent.listTables("Sales", new MetadataListConstraints("orders", 50, null, null)).isEmpty());
        assertTrue(executedParams.stream().noneMatch(params -> params.contains("SALES")));
    }

    private static CompletionAssistantRequest completionRequest(
        String schema,
        String mask,
        CompletionAssistantMatchMode matchMode,
        List<CompletionAssistantObjectKind> kinds,
        int maxResults
    ) throws ReflectiveOperationException {
        CompletionAssistantRequest request = new CompletionAssistantRequest();
        setField(request, "schema", schema);
        setField(request, "parent_schema", schema);
        setField(request, "mask", mask);
        setField(request, "match_mode", matchMode);
        setField(request, "object_kinds", kinds);
        setField(request, "max_results", maxResults);
        return request;
    }

    private static void setField(Object target, String name, Object value) throws ReflectiveOperationException {
        var field = target.getClass().getDeclaredField(name);
        field.setAccessible(true);
        field.set(target, value);
    }

    private static SapHanaAgent catalogAgent(List<List<Object>> executedParams, CatalogQueryHandler queryHandler) {
        Connection conn = proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                List<Object> params = new ArrayList<>();
                return proxy(PreparedStatement.class, (stmtMethod, stmtArgs) -> {
                    if ("setString".equals(stmtMethod.getName()) || "setInt".equals(stmtMethod.getName())) {
                        int index = (Integer) stmtArgs[0];
                        while (params.size() < index) {
                            params.add(null);
                        }
                        params.set(index - 1, stmtArgs[1]);
                        return null;
                    }
                    if ("executeQuery".equals(stmtMethod.getName())) {
                        List<Object> snapshot = new ArrayList<>(params);
                        executedParams.add(snapshot);
                        return rows(queryHandler.rowsFor(snapshot));
                    }
                    return defaultValue(stmtMethod.getReturnType());
                });
            }
            return defaultValue(method.getReturnType());
        });
        SapHanaAgent agent = new SapHanaAgent();
        TestSupport.setPrivateConnection(agent, conn);
        return agent;
    }

    private static Map<String, String> mapOf(String... entries) {
        Map<String, String> map = new LinkedHashMap<>();
        for (int i = 0; i < entries.length; i += 2) {
            map.put(entries[i], entries[i + 1]);
        }
        return map;
    }

    private interface CatalogQueryHandler {
        List<Map<String, String>> rowsFor(List<Object> params);
    }

    private static SapHanaAgent metadataAgent() {
        DatabaseMetaData meta = proxy(DatabaseMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getSearchStringEscape":
                    return "\\";
                case "getTableTypes":
                    return rows(List.of("TABLE", "VIEW", "CALC VIEW", "JOIN VIEW", "OLAP VIEW", "HIERARCHY VIEW", "SYNONYM")
                        .stream().map(type -> Map.of("TABLE_TYPE", type)).toList());
                case "getTables":
                    // Preserve JDBC type filtering: excluded types must never appear in this fixture's result.
                    assertTrue(List.of("_SYS_BIC", "\\_SYS\\_BIC").contains(args[1]));
                    List<String> requested = Arrays.asList((String[]) args[3]);
                    assertTrue(!requested.contains("SYNONYM"));
                    return rows(List.of("TABLE", "VIEW", "CALC VIEW", "JOIN VIEW", "OLAP VIEW", "HIERARCHY VIEW")
                        .stream().filter(requested::contains)
                        .map(type -> Map.of("TABLE_NAME", "package/" + type.replace(' ', '_'), "TABLE_TYPE", type)).toList());
                case "getProcedures":
                case "getFunctions":
                    return rows(List.of());
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        Connection conn = proxy(Connection.class, (method, args) -> {
            if ("getMetaData".equals(method.getName())) return meta;
            return defaultValue(method.getReturnType());
        });
        SapHanaAgent agent = new SapHanaAgent();
        TestSupport.setPrivateConnection(agent, conn);
        return agent;
    }

    private static ResultSet rows(List<Map<String, String>> values) {
        AtomicInteger index = new AtomicInteger(-1);
        return proxy(ResultSet.class, (method, args) -> {
            if ("next".equals(method.getName())) return index.incrementAndGet() < values.size();
            if ("getString".equals(method.getName())) return values.get(index.get()).get(args[0]);
            return defaultValue(method.getReturnType());
        });
    }

    private static <T> T proxy(Class<T> type, Handler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] { type },
            (proxy, method, args) -> handler.handle(method, args)));
    }

    private static Object defaultValue(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class) return 0;
        if (type == long.class) return 0L;
        return null;
    }

    private interface Handler {
        Object handle(Method method, Object[] args) throws Throwable;
    }
}

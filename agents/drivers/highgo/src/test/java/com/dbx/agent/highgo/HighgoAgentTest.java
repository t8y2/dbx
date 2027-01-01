package com.dbx.agent.highgo;

import com.dbx.agent.CompletionAssistantMatchMode;
import com.dbx.agent.CompletionAssistantObjectKind;
import com.dbx.agent.CompletionAssistantRequest;
import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.util.Arrays;
import java.util.List;

class HighgoAgentTest extends JdbcFakeExecutionBehaviorTest {
    @Override
    protected DatabaseAgent createAgent() {
        return new HighgoAgent();
    }

    @Override
    protected String resultSetSql() {
        return "CALL sample_proc()";
    }

    @Test
    void declaresHighgoPostgresLikeProfile() {
        HighgoAgent agent = new HighgoAgent();

        Assertions.assertEquals("com.highgo.jdbc.Driver", agent.getProfile().getDriverClass());
        Assertions.assertEquals("jdbc:highgo://{host}:{port}/{database}", agent.getProfile().getUrlTemplate());
    }

    @Test
    void preservesPublicFunctionsWhenSwitchingSchemas() {
        HighgoAgent agent = new HighgoAgent();

        Assertions.assertEquals("SET search_path TO \"app\", public", agent.setSchemaSQL("app"));
        Assertions.assertEquals("SET search_path TO \"public\"", agent.setSchemaSQL("public"));
        Assertions.assertEquals("SET search_path TO \"PUBLIC\", public", agent.setSchemaSQL("PUBLIC"));
    }

    @Test
    void readsViewSourceWithQuotedRegclassParameter() {
        HighgoAgent agent = new HighgoAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.getObjectSource("bad\"schema", "view's name", "VIEW");

        Assertions.assertEquals(
            Arrays.asList(
                "SELECT pg_catalog.pg_get_viewdef(pg_catalog.to_regclass(?), true)",
                "param:1=\"bad\"\"schema\".\"view's name\""
            ),
            JdbcMetadataSqlFake.statements
        );
    }

    @Test
    void formatsArgumentSignatures() {
        Assertions.assertEquals("V_ID IN OUT NUMBER", HighgoAgent.formatArgumentSignature("V_ID", "IN/OUT", "NUMBER"));
        Assertions.assertEquals("V_NAME VARCHAR2(64)", HighgoAgent.formatArgumentSignature("V_NAME", null, "VARCHAR2(64)"));
        Assertions.assertEquals("IN NUMBER", HighgoAgent.formatArgumentSignature(null, "IN", "NUMBER"));
        Assertions.assertEquals("", HighgoAgent.formatArgumentSignature(null, null, null));
    }

    @Test
    void formatsUserDefinedArgumentTypes() {
        Assertions.assertEquals("APP.MY_TYPE.SUB", HighgoAgent.formatArgumentType("MY_TYPE", "APP", "SUB", null, null, null, null));
        Assertions.assertEquals("MY_TYPE", HighgoAgent.formatArgumentType("MY_TYPE", null, null, null, null, null, null));
    }

    @Test
    void formatsNumericAndCharacterArgumentTypes() {
        Assertions.assertEquals("NUMBER(10, 2)", HighgoAgent.formatArgumentType(null, null, null, "NUMBER", "10", "2", null));
        Assertions.assertEquals("NUMBER(10)", HighgoAgent.formatArgumentType(null, null, null, "NUMBER", "10", null, null));
        Assertions.assertEquals("VARCHAR2(64)", HighgoAgent.formatArgumentType(null, null, null, "VARCHAR2", null, null, "64"));
        Assertions.assertEquals("DATE", HighgoAgent.formatArgumentType(null, null, null, "DATE", null, null, null));
    }

    @Test
    void escapesCompletionMasksForLikePatterns() {
        Assertions.assertEquals("design~_%", HighgoAgent.completionLikePattern("design_", CompletionAssistantMatchMode.PREFIX));
        Assertions.assertEquals("%node%", HighgoAgent.completionLikePattern(" node ", CompletionAssistantMatchMode.CONTAINS));
        Assertions.assertEquals("100~%%", HighgoAgent.completionLikePattern("100%", CompletionAssistantMatchMode.PREFIX));
        Assertions.assertEquals("", HighgoAgent.completionLikePattern("  ", CompletionAssistantMatchMode.PREFIX));
    }

    @Test
    void completesTablesThroughPgCatalogWithSchemaAndPrefix() {
        HighgoAgent agent = new HighgoAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.completionAssistantSearch(request(
            List.of(CompletionAssistantObjectKind.TABLE, CompletionAssistantObjectKind.VIEW),
            "rmw",
            "design_",
            null
        ));

        String sql = JdbcMetadataSqlFake.statements.stream()
            .filter(statement -> statement.contains("FROM pg_catalog.pg_class c"))
            .findFirst()
            .orElseThrow(() -> new AssertionError("table completion query not executed"));
        Assertions.assertTrue(sql.contains("c.relkind IN (?, ?, ?, ?, ?)"));
        Assertions.assertTrue(sql.contains("n.nspname = ?"));
        Assertions.assertTrue(sql.contains("c.relname ILIKE ? ESCAPE '~'"));
        Assertions.assertTrue(sql.contains("LIMIT ?"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:6=rmw"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:7=design~_%"));
    }

    @Test
    void completesColumnsForTheAliasedTableOnly() {
        HighgoAgent agent = new HighgoAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.completionAssistantSearch(request(
            List.of(CompletionAssistantObjectKind.COLUMN),
            "rmw",
            "city",
            "design_rms_g_nodeb"
        ));

        String sql = JdbcMetadataSqlFake.statements.stream()
            .filter(statement -> statement.contains("FROM pg_catalog.pg_attribute a"))
            .findFirst()
            .orElseThrow(() -> new AssertionError("column completion query not executed"));
        Assertions.assertTrue(sql.contains("lower(c.relname) = lower(?)"));
        Assertions.assertTrue(sql.contains("a.attname ILIKE ? ESCAPE '~'"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:1=design_rms_g_nodeb"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:2=rmw"));
        Assertions.assertTrue(JdbcMetadataSqlFake.statements.contains("param:3=city%"));
    }

    private static CompletionAssistantRequest request(
        List<CompletionAssistantObjectKind> kinds,
        String schema,
        String mask,
        String parentName
    ) {
        CompletionAssistantRequest request = new CompletionAssistantRequest();
        setField(request, "database", "highgo_db");
        setField(request, "schema", schema);
        setField(request, "parent_schema", schema);
        setField(request, "parent_name", parentName);
        setField(request, "object_kinds", kinds);
        setField(request, "mask", mask);
        setField(request, "max_results", 200);
        setField(request, "match_mode", CompletionAssistantMatchMode.PREFIX);
        return request;
    }

    private static void setField(Object target, String name, Object value) {
        try {
            java.lang.reflect.Field field = target.getClass().getDeclaredField(name);
            field.setAccessible(true);
            field.set(target, value);
        } catch (Exception error) {
            throw new IllegalStateException("cannot set " + name, error);
        }
    }

    @Test
    void listIndexesSelectsPartialIndexPredicateWithPgCatalog() {
        HighgoAgent agent = new HighgoAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("public", "orders");

        String sql = String.join("\n", JdbcMetadataSqlFake.statements);
        Assertions.assertTrue(sql.contains("pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
    }
}

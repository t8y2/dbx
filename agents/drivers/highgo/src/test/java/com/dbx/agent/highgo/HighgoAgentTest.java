package com.dbx.agent.highgo;

import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.util.Arrays;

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
}

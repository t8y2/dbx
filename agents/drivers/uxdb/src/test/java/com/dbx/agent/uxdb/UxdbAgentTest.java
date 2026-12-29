package com.dbx.agent.uxdb;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;
import java.lang.reflect.Field;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class UxdbAgentTest {
    @Test
    void profileUsesOfficialJdbcSettings() {
        assertEquals("com.uxsino.uxdb.Driver", UxdbAgent.UXDB_PROFILE.getDriverClass());
        assertEquals("ux_catalog", UxdbAgent.UXDB_PROFILE.getCatalogSchema());
        assertEquals("ux_catalog.ux_database", UxdbAgent.UXDB_PROFILE.catalogRelation("database"));
        assertEquals(
            "jdbc:uxdb://localhost:52025/uxdb",
            UxdbAgent.UXDB_PROFILE.buildUrl(new ConnectParams("localhost", 0, "uxdb", "uxdb", "", "", "", false))
        );
    }

    @Test
    void usesPostgresStyleSchemaSearchPath() {
        assertEquals("SET search_path TO \"public\"", new UxdbAgent().setSchemaSQL("public"));
        assertEquals("RESET search_path", new UxdbAgent().resetSchemaSQL());
    }

    @Test
    void resolvesDriverScramAuthenticatorWithOngresScramClasses() throws Exception {
        Class<?> authenticator = Class.forName("com.uxsino.uxdb.jre7.sasl.ScramAuthenticator");
        Field[] fields = authenticator.getDeclaredFields();
        assertTrue(
            Arrays.stream(fields).anyMatch((field) -> field.getType().getName().equals("com.ongres.scram.client.ScramClient")),
            "ScramAuthenticator must link the ongres ScramClient from the packaged runtime dependencies"
        );
        assertEquals("com.ongres.scram.client.ScramClient", Class.forName("com.ongres.scram.client.ScramClient").getName());
    }

    @Test
    void listIndexesSelectsPartialIndexPredicateWithUxCatalog() {
        UxdbAgent agent = new UxdbAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("public", "orders");

        String sql = String.join("\n", JdbcMetadataSqlFake.statements);
        assertTrue(sql.contains("ux_catalog.ux_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
        assertFalse(sql.contains("pg_catalog"), sql);
    }
}

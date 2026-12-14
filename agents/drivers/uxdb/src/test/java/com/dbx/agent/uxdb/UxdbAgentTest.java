package com.dbx.agent.uxdb;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class UxdbAgentTest {
    @Test
    void scramAuthenticationClassesAreBundled() {
        // #16616: the UXDB driver delegates SCRAM-SHA-256 to ongres scram at
        // runtime. The agent shadowJar must ship that dependency, otherwise
        // scram-protected servers fail with a message-less ScramException.
        // On the pre-fix build these lookups throw ClassNotFoundException.
        assertDoesNotThrow(() -> Class.forName("com.ongres.scram.client.ScramClient"));
        assertDoesNotThrow(() -> Class.forName("com.ongres.scram.common.ScramMechanism"));
        assertDoesNotThrow(() -> Class.forName("com.ongres.scram.common.exception.ScramException"));
    }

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
    void listIndexesSelectsPartialIndexPredicateWithUxCatalog() {
        UxdbAgent agent = new UxdbAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("public", "orders");

        String sql = String.join("\n", JdbcMetadataSqlFake.statements);
        assertTrue(sql.contains("ux_catalog.ux_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
        assertFalse(sql.contains("pg_catalog"), sql);
    }
}

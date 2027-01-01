package com.dbx.agent.highgo;

import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.sql.SQLInvalidAuthorizationSpecException;
import java.sql.SQLWarning;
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
    void expiredLoginKeepsOnlyTheExpiryTimeFromTheNotice() {
        SQLWarning banner = new SQLWarning("Login User: sample\nValied Until: 2026-12-28 16:51:35+08\nLogin Address: private", "00000");
        banner.setNextWarning(new SQLWarning("Your password has expired.Please alter the password.", "01000"));
        SQLInvalidAuthorizationSpecException error = Assertions.assertThrows(
            SQLInvalidAuthorizationSpecException.class, () -> HighgoAgent.checkLoginWarnings(banner)
        );
        Assertions.assertEquals("01000", error.getSQLState());
        Assertions.assertTrue(error.getMessage().contains("Your password has expired."));
        Assertions.assertTrue(error.getMessage().contains("2026-12-28 16:51:35+08"));
        Assertions.assertFalse(error.getMessage().contains("sample"));
        Assertions.assertFalse(error.getMessage().contains("private"));
    }

    @Test
    void expiryDetectionDoesNotDependOnNoticeOrderOrAnAvailableTimestamp() {
        SQLWarning warning = new SQLWarning("YOUR PASSWORD HAS EXPIRED.", "01000");
        warning.setNextWarning(new SQLWarning("Valid Until: 2026-08-30 12:30:07+08:00", "00000"));
        SQLInvalidAuthorizationSpecException error = Assertions.assertThrows(
            SQLInvalidAuthorizationSpecException.class, () -> HighgoAgent.checkLoginWarnings(warning)
        );
        Assertions.assertEquals("YOUR PASSWORD HAS EXPIRED. Valid Until: 2026-08-30 12:30:07+08:00", error.getMessage());
        SQLWarning expired = new SQLWarning("Your password has expired.", "01000");
        expired.setNextWarning(new SQLWarning("Valied Until: 2026-08-30 12:30:07+08:00 private", "00000"));
        error = Assertions.assertThrows(
            SQLInvalidAuthorizationSpecException.class, () -> HighgoAgent.checkLoginWarnings(expired)
        );
        Assertions.assertEquals("Your password has expired.", error.getMessage());
    }

    @Test
    void combinedLoginBannerDoesNotExposeOtherLines() {
        SQLWarning warning = new SQLWarning(
            "Login User: sample\nWARNING: Your password has expired.\nValid Until: 2026-08-30 12:30:07+08\nLogin Address: private",
            "01000", 42
        );
        SQLInvalidAuthorizationSpecException error = Assertions.assertThrows(
            SQLInvalidAuthorizationSpecException.class, () -> HighgoAgent.checkLoginWarnings(warning)
        );
        Assertions.assertEquals("WARNING: Your password has expired. Valid Until: 2026-08-30 12:30:07+08", error.getMessage());
        Assertions.assertEquals(42, error.getErrorCode());
    }

    @Test
    void normalLoginNoticesAndUpcomingExpiryAreNotErrors() {
        Assertions.assertDoesNotThrow(() -> HighgoAgent.checkLoginWarnings(null));
        Assertions.assertDoesNotThrow(() -> HighgoAgent.checkLoginWarnings(
            new SQLWarning("Your password will expire in 3 days.", "01000")
        ));
        Assertions.assertDoesNotThrow(() -> HighgoAgent.checkLoginWarnings(
            new SQLWarning("Your password has expired.", "00000")
        ));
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
    void listIndexesSelectsPartialIndexPredicateWithPgCatalog() {
        HighgoAgent agent = new HighgoAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("public", "orders");

        String sql = String.join("\n", JdbcMetadataSqlFake.statements);
        Assertions.assertTrue(sql.contains("pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
    }
}

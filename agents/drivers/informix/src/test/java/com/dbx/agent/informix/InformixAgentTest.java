package com.dbx.agent.informix;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class InformixAgentTest {
    @Test
    void tableDdlKeepsThePrecisionOfMoney() {
        Assertions.assertTrue(new InformixAgent().moneyTakesPrecision());
    }

    @Test
    void buildsJdbcUrlWithExplicitInformixServerAndLocaleParameters() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "172.26.128.159",
                20013,
                "testdb",
                "",
                "",
                "INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:20013/testdb:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8",
            url
        );
    }

    @Test
    void fallsBackToHostAsInformixServerWhenNoExplicitServerIsConfigured() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "informix-host",
                9088,
                "sysmaster",
                "",
                "",
                "",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://informix-host:9088/sysmaster:INFORMIXSERVER=informix-host",
            url
        );
    }

    @Test
    void fallsBackToInformixServerNameWhenHostIsAnIpAddress() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "172.26.128.159",
                20013,
                "sysmaster",
                "",
                "",
                "",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:20013/sysmaster:INFORMIXSERVER=informix",
            url
        );
    }

    @Test
    void usesInformixServerFromDedicatedFieldWhenProvided() {
        ConnectParams params = new ConnectParams(
            "172.26.128.159",
            20013,
            "testdb",
            "",
            "",
            "CLIENT_LOCALE=en_US.utf8",
            "",
            false
        );
        params.setInformix_server("ol_informix1410");

        String url = InformixAgent.jdbcUrl(params);

        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:20013/testdb:INFORMIXSERVER=ol_informix1410;CLIENT_LOCALE=en_US.utf8",
            url
        );
    }

    @Test
    void preservesManualUrlParametersWithoutAddingLocaleDefaults() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "172.26.128.159",
                20013,
                "testdb",
                "",
                "",
                "DELIMIDENT=y",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:20013/testdb:INFORMIXSERVER=informix;DELIMIDENT=y",
            url
        );
    }

    @Test
    void recognizesInformixServerParameterIgnoringCaseAndWhitespace() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "172.26.128.159",
                20013,
                "testdb",
                "",
                "",
                "informixserver = ol_informix1410;DELIMIDENT=y",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:20013/testdb:informixserver = ol_informix1410;DELIMIDENT=y",
            url
        );
    }

    @Test
    void usesSysmasterWhenDatabaseIsBlank() {
        String url = InformixAgent.jdbcUrl(
            new ConnectParams(
                "informix-host",
                9088,
                "",
                "",
                "",
                "INFORMIXSERVER=informix",
                "",
                false
            )
        );

        Assertions.assertEquals(
            "jdbc:informix-sqli://informix-host:9088/sysmaster:INFORMIXSERVER=informix",
            url
        );
    }

    @Test
    void usesCustomConnectionStringAndRewritesTargetDatabaseWhenSpecified() {
        String customUrl = "jdbc:informix-sqli://172.26.128.159:9088/DB_DEFAULT:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.utf8";
        Assertions.assertEquals(
            customUrl,
            InformixAgent.jdbcUrl(new ConnectParams("", 0, "", "", "", "", customUrl, false))
        );
        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:9088/DB_A:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.utf8",
            InformixAgent.jdbcUrl(new ConnectParams("", 0, "DB_A", "", "", "", customUrl, false))
        );
        Assertions.assertEquals(
            "jdbc:informix-sqli://172.26.128.159:9088/DB_A:INFORMIXSERVER=ol_srv",
            InformixAgent.jdbcUrl(new ConnectParams(
                "", 0, "DB_A", "", "", "",
                "jdbc:informix-sqli://172.26.128.159:9088:INFORMIXSERVER=ol_srv", false
            ))
        );
        Assertions.assertThrows(
            IllegalArgumentException.class,
            () -> InformixAgent.jdbcUrl(new ConnectParams("", 0, "DB_A:INFORMIXSERVER=evil", "", "", "", customUrl, false))
        );
    }

    @Test
    void extractsPrimaryKeyColumnNumbersFromInformixIndexParts() {
        Assertions.assertEquals(
            Set.of(1, 3, 5),
            InformixAgent.primaryKeyColumnNumbers(Arrays.asList(1, -3, 0, 5, null))
        );
    }

    @Test
    void listsDatabasesFromSysmasterCatalog() {
        Assertions.assertEquals("SELECT name FROM sysmaster:sysdatabases ORDER BY name", InformixAgent.databaseCatalogSql());
    }

    @Test
    void listsSchemasFromTableAndRoutineOwnersWithoutLoginFallback() {
        InformixAgent agent = new InformixAgent();
        java.sql.Connection connection = JdbcMetadataSqlFake.connection();
        TestSupport.setPrivateConnection(agent, connection);
        ConnectParams params = new ConnectParams();
        params.setUsername("current_owner");
        agent.afterConnect(params, connection);

        Assertions.assertEquals(List.of(), agent.listSchemas());

        Assertions.assertEquals(
            List.of("SELECT owner FROM systables WHERE tabid >= 100 AND owner IS NOT NULL "
                    + "UNION SELECT owner FROM sysprocedures WHERE owner IS NOT NULL ORDER BY owner"),
            JdbcMetadataSqlFake.statements
        );
        Assertions.assertEquals(
            List.of("table_owner", "routine_owner"),
            InformixAgent.normalizeSchemaOwners(List.of("table_owner", "routine_owner", "routine_owner", " "))
        );
        Assertions.assertTrue(InformixAgent.schemaCatalogSql().contains("sysprocedures"));
        Assertions.assertFalse(InformixAgent.normalizeSchemaOwners(List.of("routine_owner", " ")).contains("current_owner"));
        Assertions.assertNotEquals(InformixAgent.databaseCatalogSql(), InformixAgent.schemaCatalogSql());
    }

    @Test
    void unqualifiedMetadataUsesCurrentLoginOwnerWithoutCrossOwnerFallback() {
        InformixAgent agent = new InformixAgent();
        java.sql.Connection connection = JdbcMetadataSqlFake.connection();
        TestSupport.setPrivateConnection(agent, connection);
        ConnectParams params = new ConnectParams();
        params.setUsername("app_owner");
        agent.afterConnect(params, connection);

        agent.listTables("");
        agent.listObjects(null, new MetadataListConstraints("sync", 10, null, List.of("PROCEDURE", "FUNCTION")));

        Assertions.assertTrue(JdbcMetadataSqlFake.statements.get(0).contains("AND owner = ?"));
        Assertions.assertEquals("param:1=app_owner", JdbcMetadataSqlFake.statements.get(1));
        String objectSql = JdbcMetadataSqlFake.statements.get(2);
        Assertions.assertTrue(objectSql.contains("isproc = 'f' AND owner = ?"), objectSql);
        Assertions.assertTrue(objectSql.contains("isproc = 't' AND owner = ?"), objectSql);
        Assertions.assertFalse(objectSql.contains("owner <> 'informix'"), objectSql);
        Assertions.assertEquals("param:1=app_owner", JdbcMetadataSqlFake.statements.get(3));
        Assertions.assertEquals("param:3=app_owner", JdbcMetadataSqlFake.statements.get(5));
    }

    @Test
    void unqualifiedMetadataFailsClosedWithoutALoginOwner() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        IllegalStateException error = Assertions.assertThrows(
            IllegalStateException.class,
            () -> agent.listTables("")
        );

        Assertions.assertTrue(error.getMessage().contains("metadata owner is unavailable"), error.getMessage());
    }

    @Test
    void unconstrainedTableMetadataFiltersByRequestedOwner() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listTables("xtdpcky");

        String sql = JdbcMetadataSqlFake.statements.get(0);
        Assertions.assertTrue(sql.contains("FROM systables"), sql);
        Assertions.assertTrue(sql.contains("AND owner = ?"), sql);
        Assertions.assertEquals("param:1=xtdpcky", JdbcMetadataSqlFake.statements.get(1));
    }

    @Test
    void constrainedTableMetadataUsesInformixSkipFirstPushdown() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listTables("xtdpcky", new MetadataListConstraints("ord", 25, 50, List.of("TABLE")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        Assertions.assertTrue(sql.startsWith("SELECT SKIP 50 FIRST 25 tabname"), sql);
        Assertions.assertTrue(sql.contains("tabtype IN ('T')"), sql);
        Assertions.assertTrue(sql.contains("AND owner = ?"), sql);
        Assertions.assertTrue(sql.contains("UPPER(tabname) LIKE ? ESCAPE '\\\\'"), sql);
        Assertions.assertTrue(sql.endsWith("ORDER BY tabname"), sql);
        Assertions.assertEquals(
            List.of("param:1=xtdpcky", "param:2=%O%R%D%"),
            JdbcMetadataSqlFake.statements.subList(1, 3)
        );
    }

    @Test
    void constrainedObjectMetadataUsesInformixUnionPushdown() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listObjects("xtdpcky", new MetadataListConstraints("sync", 10, null, List.of("PROCEDURE", "FUNCTION")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        Assertions.assertTrue(sql.startsWith("SELECT FIRST 10 object_name, object_type FROM ("), sql);
        Assertions.assertTrue(sql.contains("FROM sysprocedures"), sql);
        Assertions.assertTrue(sql.contains("isproc = 'f' AND owner = ?"), sql);
        Assertions.assertTrue(sql.contains("isproc = 't' AND owner = ?"), sql);
        Assertions.assertTrue(sql.endsWith("ORDER BY object_order, object_name"), sql);
        Assertions.assertEquals(
            List.of("param:1=xtdpcky", "param:2=%S%Y%N%C%", "param:3=xtdpcky", "param:4=%S%Y%N%C%"),
            JdbcMetadataSqlFake.statements.subList(1, 5)
        );
    }

    @Test
    void columnAndPrimaryKeyMetadataFilterDuplicateTableNamesByOwner() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.getColumns("xtdpcky", "orders");

        String primaryKeySql = JdbcMetadataSqlFake.statements.get(0);
        String columnsSql = JdbcMetadataSqlFake.statements.get(3);
        Assertions.assertTrue(primaryKeySql.contains("WHERE t.tabname = ? AND c.constrtype = 'P' AND t.owner = ?"), primaryKeySql);
        Assertions.assertTrue(columnsSql.contains("WHERE t.tabname = ? AND t.owner = ?"), columnsSql);
        Assertions.assertTrue(columnsSql.contains("c.collength"), columnsSql);
        Assertions.assertEquals(
            List.of(
                "param:1=orders",
                "param:2=xtdpcky",
                "param:1=orders",
                "param:2=xtdpcky"
            ),
            List.of(
                JdbcMetadataSqlFake.statements.get(1),
                JdbcMetadataSqlFake.statements.get(2),
                JdbcMetadataSqlFake.statements.get(4),
                JdbcMetadataSqlFake.statements.get(5)
            )
        );
    }

    @Test
    void decodesColumnLengthPrecisionAndScaleFromCollength() {
        // 256 in coltype marks NOT NULL and must not change the result.
        Assertions.assertEquals(8, InformixAgent.characterMaximumLength(256, 8));
        // VARCHAR(20) and VARCHAR(200, 150), whose collength is negative in the SMALLINT column.
        Assertions.assertEquals(20, InformixAgent.characterMaximumLength(13, 20));
        Assertions.assertEquals(200, InformixAgent.characterMaximumLength(13, 150 * 256 + 200 - 65536));
        Assertions.assertNull(InformixAgent.characterMaximumLength(5, 12 * 256 + 2));

        Assertions.assertEquals(12, InformixAgent.numericPrecision(5 + 256, 12 * 256 + 2));
        Assertions.assertEquals(2, InformixAgent.numericScale(5 + 256, 12 * 256 + 2));
        Assertions.assertEquals(0, InformixAgent.numericScale(8, 16 * 256));
        // DECIMAL(16) without a scale.
        Assertions.assertEquals(16, InformixAgent.numericPrecision(5, 16 * 256 + 255));
        Assertions.assertNull(InformixAgent.numericScale(5, 16 * 256 + 255));
        Assertions.assertNull(InformixAgent.numericPrecision(2, 4));
    }

    @Test
    void routineSourceAndTriggerMetadataUseRequestedOwner() {
        InformixAgent agent = new InformixAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.getObjectSource("xtdpcky", "sync_orders", "PROCEDURE");
        agent.listTriggers("xtdpcky", "orders");

        String sourceSql = JdbcMetadataSqlFake.statements.get(0);
        String triggerSql = JdbcMetadataSqlFake.statements.get(3);
        Assertions.assertTrue(sourceSql.contains("AND p.owner = ?"), sourceSql);
        Assertions.assertTrue(triggerSql.contains("WHERE s.tabname = ? AND s.owner = ?"), triggerSql);
        Assertions.assertEquals("param:2=xtdpcky", JdbcMetadataSqlFake.statements.get(2));
        Assertions.assertEquals("param:2=xtdpcky", JdbcMetadataSqlFake.statements.get(5));
    }

    @Test
    void sanitizesNonAsciiUserDirWhilePreservingAsciiPaths() {
        String original = System.getProperty("user.dir");
        try {
            System.setProperty("user.dir", "/tmp/ascii/informix");
            InformixAgent.sanitizeNonAsciiUserDir();
            Assertions.assertEquals("/tmp/ascii/informix", System.getProperty("user.dir"));

            System.setProperty("user.dir", "C:\\Users\\测试用户\\.dbx\\agents\\drivers\\informix");
            InformixAgent.sanitizeNonAsciiUserDir();
            Assertions.assertEquals(".", System.getProperty("user.dir"));

            System.setProperty("user.dir", "C:\\Users\\Jos\u00e9\\.dbx\\agents\\drivers\\informix");
            InformixAgent.sanitizeNonAsciiUserDir();
            Assertions.assertEquals(".", System.getProperty("user.dir"));
        } finally {
            if (original == null) {
                System.clearProperty("user.dir");
            } else {
                System.setProperty("user.dir", original);
            }
        }
    }

    @Test
    void informixDriverHandshakeSucceedsPastEncodingWhenUserDirContainsCjkCharacters() throws Exception {
        Class.forName("com.informix.jdbc.IfxDriver");
        String original = System.getProperty("user.dir");
        AtomicReference<byte[]> receivedHandshake = new AtomicReference<>(new byte[0]);
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            Thread acceptor = new Thread(() -> {
                try (Socket client = server.accept()) {
                    byte[] buffer = new byte[4096];
                    int read = client.getInputStream().read(buffer);
                    if (read > 0) {
                        receivedHandshake.set(Arrays.copyOf(buffer, read));
                    }
                } catch (Exception ignored) {
                }
            });
            acceptor.setDaemon(true);
            acceptor.start();

            System.setProperty("user.dir", "/tmp/测试用户/.dbx/agents/drivers/informix");
            ConnectParams params = new ConnectParams(
                "127.0.0.1",
                server.getLocalPort(),
                "testdb",
                "informix",
                "secret",
                "DB_LOCALE=en_US.57372;CLIENT_LOCALE=en_US.57372",
                "",
                false
            );
            params.setInformix_server("informix");

            SQLException error = Assertions.assertThrows(
                SQLException.class,
                () -> new InformixAgent().openConnection(params)
            );
            acceptor.join(2000);

            Assertions.assertNotEquals(-23103, error.getErrorCode(), error.getMessage());
            Assertions.assertFalse(error.getMessage().contains("Code-set conversion function failed"), error.getMessage());
            byte[] handshake = receivedHandshake.get();
            Assertions.assertTrue(handshake.length > 0, "expected Informix ASF handshake packet to be sent");
            String wire = new String(handshake, StandardCharsets.ISO_8859_1);
            Assertions.assertTrue(wire.contains("en_US.57372"), wire);
            Assertions.assertEquals(".", System.getProperty("user.dir"));
        } finally {
            if (original == null) {
                System.clearProperty("user.dir");
            } else {
                System.setProperty("user.dir", original);
            }
        }
    }

    @Test
    void overrideAndStripLocaleParamsPreserveOtherParametersAndRejectUnsafeLocales() {
        Assertions.assertEquals(
            "INFORMIXSERVER=informix;DELIMIDENT=y;CLIENT_LOCALE=en_US.57372;DB_LOCALE=en_US.57372",
            InformixAgent.overrideLocaleParams("INFORMIXSERVER=informix;DELIMIDENT=y", "en_US.57372")
        );
        Assertions.assertEquals(
            "DB_LOCALE=en_US.819;CLIENT_LOCALE=en_US.819;DELIMIDENT=y",
            InformixAgent.overrideLocaleParams(
                "DB_LOCALE=en_US.57372;CLIENT_LOCALE=en_US.57372;DELIMIDENT=y",
                "en_US.819"
            )
        );
        Assertions.assertEquals(
            "DB_LOCALE=en_US.819",
            InformixAgent.overrideLocaleParams("DB_LOCALE=en_US.819", "en_US.57372;CONNECTIONCLASS=evil")
        );
        Assertions.assertEquals(
            "INFORMIXSERVER=informix;DELIMIDENT=y",
            InformixAgent.stripLocaleParams(
                "INFORMIXSERVER=informix;DB_LOCALE=en_US.57372;CLIENT_LOCALE=en_US.57372;DELIMIDENT=y"
            )
        );
    }

    @Test
    void opensIso88591DatabaseOnFirstAttemptWithoutForcedUtf8Locale() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection expected = stubConnection(null);
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            return expected;
        });

        Connection actual = agent.openConnection(new ConnectParams("10.0.0.1", 9088, "legacy_db", "informix", "pw", "", "", false));

        Assertions.assertSame(expected, actual);
        Assertions.assertEquals(
            List.of("jdbc:informix-sqli://10.0.0.1:9088/legacy_db:INFORMIXSERVER=informix"),
            attemptedUrls
        );
    }

    @Test
    void customUrlRewritesActualProbeAndRetryOptions() throws Exception {
        List<String> attempts = new ArrayList<>();
        Connection target = stubConnection(null);
        InformixAgent agent = new InformixAgent((url, params) -> {
            attempts.add(url);
            if (url.contains("/sysmaster:")) {
                return stubConnection("en_US.57372");
            }
            if (url.contains("DB_LOCALE=en_US.57372")) {
                return target;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });
        String base = "jdbc:informix-sqli://[::1]:9088/";
        String url = base + "db_a:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.819";
        ConnectParams params = new ConnectParams("", 0, "", "", "", "", url, false);
        Assertions.assertSame(target, agent.openConnection(params));
        Assertions.assertSame(target, agent.openConnection(params));
        String retry = base + "db_a:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.57372;DB_LOCALE=en_US.57372";
        Assertions.assertEquals(List.of(url, base + "sysmaster:INFORMIXSERVER=ol_srv;LOGINTIMEOUT=10", retry, retry), attempts);
        Assertions.assertEquals(url, params.getConnection_string());
    }

    @Test
    void resolvesUtf8DatabaseLocaleFromSysmasterOnLocaleMismatchAndCachesResult() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection targetConn = stubConnection(null);
        Connection probeConn = stubConnection("en_US.57372   ");
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            if (url.contains("/sysmaster:")) {
                return probeConn;
            }
            if (url.contains("DB_LOCALE=en_US.57372") && url.contains("CLIENT_LOCALE=en_US.57372")) {
                return targetConn;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });
        ConnectParams params = new ConnectParams("10.0.0.1", 9088, "utf8_db", "informix", "pw", "", "", false);

        Assertions.assertSame(targetConn, agent.openConnection(params));
        Assertions.assertSame(targetConn, agent.openConnection(params));

        Assertions.assertEquals(
            List.of(
                "jdbc:informix-sqli://10.0.0.1:9088/utf8_db:INFORMIXSERVER=informix",
                "jdbc:informix-sqli://10.0.0.1:9088/sysmaster:INFORMIXSERVER=informix;LOGINTIMEOUT=10",
                "jdbc:informix-sqli://10.0.0.1:9088/utf8_db:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.57372;DB_LOCALE=en_US.57372",
                "jdbc:informix-sqli://10.0.0.1:9088/utf8_db:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.57372;DB_LOCALE=en_US.57372"
            ),
            attemptedUrls
        );
    }

    @Test
    void fallsBackToUtf8LocaleWhenSysmasterProbeIsUnavailableAndNoLocaleWasConfigured() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection targetConn = stubConnection(null);
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            if (url.contains("/sysmaster:")) {
                throw new SQLException("No connect permission", "IX000", -387);
            }
            if (url.contains("CLIENT_LOCALE=en_US.utf8") && url.contains("DB_LOCALE=en_US.utf8")) {
                return targetConn;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });

        Connection actual = agent.openConnection(new ConnectParams("10.0.0.1", 9088, "utf8_db", "informix", "pw", "", "", false));

        Assertions.assertSame(targetConn, actual);
        Assertions.assertEquals(
            List.of(
                "jdbc:informix-sqli://10.0.0.1:9088/utf8_db:INFORMIXSERVER=informix",
                "jdbc:informix-sqli://10.0.0.1:9088/sysmaster:INFORMIXSERVER=informix;LOGINTIMEOUT=10",
                "jdbc:informix-sqli://10.0.0.1:9088/utf8_db:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8"
            ),
            attemptedUrls
        );
    }

    @Test
    void crossLocaleSwitchPreservesCustomUrlParamsAndResolvesTargetDatabaseLocale() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection targetConn = stubConnection(null);
        Connection probeConn = stubConnection("en_US.819");
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            if (url.contains("/sysmaster:")) {
                // Sysmaster probe must strip the caller's UTF-8 DB_LOCALE so it opens en_US.819 sysmaster.
                Assertions.assertFalse(url.contains("en_US.57372"), url);
                return probeConn;
            }
            if (url.contains("DB_LOCALE=en_US.819") && url.contains("CLIENT_LOCALE=en_US.819") && url.contains("DELIMIDENT=y")) {
                return targetConn;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });
        ConnectParams params = new ConnectParams(
            "10.0.0.1",
            9088,
            "legacy_db",
            "informix",
            "pw",
            "DB_LOCALE=en_US.57372;CLIENT_LOCALE=en_US.57372;DELIMIDENT=y",
            "",
            false
        );

        Assertions.assertSame(targetConn, agent.openConnection(params));
        Assertions.assertEquals(
            List.of(
                "jdbc:informix-sqli://10.0.0.1:9088/legacy_db:INFORMIXSERVER=informix;DB_LOCALE=en_US.57372;CLIENT_LOCALE=en_US.57372;DELIMIDENT=y",
                "jdbc:informix-sqli://10.0.0.1:9088/sysmaster:INFORMIXSERVER=informix;DELIMIDENT=y;LOGINTIMEOUT=10",
                "jdbc:informix-sqli://10.0.0.1:9088/legacy_db:INFORMIXSERVER=informix;DB_LOCALE=en_US.819;CLIENT_LOCALE=en_US.819;DELIMIDENT=y"
            ),
            attemptedUrls
        );
    }

    @Test
    void utf8SysmasterFallsBackDirectlyWithoutRecursiveProbe() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection sysmasterConn = stubConnection(null);
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            if (url.contains("CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8")) {
                return sysmasterConn;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });

        Connection actual = agent.openConnection(new ConnectParams("10.0.0.1", 9088, "", "informix", "pw", "", "", false));

        Assertions.assertSame(sysmasterConn, actual);
        Assertions.assertEquals(
            List.of(
                "jdbc:informix-sqli://10.0.0.1:9088/sysmaster:INFORMIXSERVER=informix",
                "jdbc:informix-sqli://10.0.0.1:9088/sysmaster:INFORMIXSERVER=informix;CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8"
            ),
            attemptedUrls
        );
    }

    @Test
    void evictsStaleCachedLocaleAndReProbesWhenDatabaseCollationChanges() throws Exception {
        List<String> attemptedUrls = new ArrayList<>();
        Connection firstConn = stubConnection(null);
        Connection secondConn = stubConnection(null);
        AtomicReference<String> activeCollate = new AtomicReference<>("en_US.57372");
        InformixAgent agent = new InformixAgent((url, params) -> {
            attemptedUrls.add(url);
            if (url.contains("/sysmaster:")) {
                return stubConnection(activeCollate.get());
            }
            String expected = activeCollate.get();
            if (url.contains("DB_LOCALE=" + expected) && url.contains("CLIENT_LOCALE=" + expected)) {
                return "en_US.57372".equals(expected) ? firstConn : secondConn;
            }
            throw new SQLException("Database locale information mismatch.", "IX000", -23197);
        });
        ConnectParams params = new ConnectParams("10.0.0.1", 9088, "appdb", "informix", "pw", "", "", false);

        Assertions.assertSame(firstConn, agent.openConnection(params));
        activeCollate.set("zh_CN.57372");
        Assertions.assertSame(secondConn, agent.openConnection(params));
        Assertions.assertTrue(
            attemptedUrls.get(attemptedUrls.size() - 1).contains("CLIENT_LOCALE=zh_CN.57372;DB_LOCALE=zh_CN.57372"),
            attemptedUrls.toString()
        );
    }

    @Test
    void stopsLocaleRecoveryOnTargetPermissionOrTimeoutFailure() {
        for (SQLException failure : List.of(
            new SQLException("Permission denied", "42000", -387),
            new java.sql.SQLTimeoutException("Timed out", "HYT00", -908)
        )) {
            List<String> attempted = new ArrayList<>();
            InformixAgent agent = new InformixAgent((url, params) -> {
                attempted.add(url);
                if (url.contains("/sysmaster:")) {
                    return stubConnection("en_US.819");
                }
                if (url.contains("DB_LOCALE=en_US.819")) {
                    throw failure;
                }
                throw new SQLException("Locale mismatch", "IX000", -23197);
            });
            ConnectParams params = new ConnectParams("10.0.0.1", 9088, "appdb", "informix", "pw", "", "", false);
            SQLException error = Assertions.assertThrows(SQLException.class, () -> agent.openConnection(params));
            Assertions.assertSame(failure, error.getCause());
            Assertions.assertEquals(failure.getErrorCode(), error.getErrorCode());
            Assertions.assertEquals(failure.getSQLState(), error.getSQLState());
            Assertions.assertEquals(3, attempted.size(), attempted.toString());
        }
    }

    @Test
    void doesNotRetryIdenticalProbedAndDefaultUtf8Urls() {
        List<String> attempted = new ArrayList<>();
        InformixAgent agent = new InformixAgent((url, params) -> {
            attempted.add(url);
            if (url.contains("/sysmaster:")) {
                return stubConnection("en_US.utf8");
            }
            throw new SQLException("Locale mismatch", "IX000", -23197);
        });
        ConnectParams params = new ConnectParams("10.0.0.1", 9088, "appdb", "informix", "pw", "", "", false);
        SQLException error = Assertions.assertThrows(SQLException.class, () -> agent.openConnection(params));
        Assertions.assertEquals(-23197, error.getErrorCode());
        Assertions.assertEquals(3, attempted.size(), attempted.toString());
        Assertions.assertEquals(3L, attempted.stream().distinct().count());
    }

    @Test
    void nonLocaleMismatchFailureDoesNotProbeSysmaster() {
        AtomicInteger attempts = new AtomicInteger();
        InformixAgent agent = new InformixAgent((url, params) -> {
            attempts.incrementAndGet();
            throw new SQLException("Incorrect password or user", "28000", -951);
        });

        SQLException error = Assertions.assertThrows(
            SQLException.class,
            () -> agent.openConnection(new ConnectParams("10.0.0.1", 9088, "appdb", "informix", "bad", "", "", false))
        );

        Assertions.assertEquals(1, attempts.get());
        Assertions.assertEquals(-951, error.getErrorCode());
    }

    private static Connection stubConnection(String sysdbslocaleCollate) {
        return (Connection) Proxy.newProxyInstance(
            Connection.class.getClassLoader(),
            new Class<?>[]{Connection.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "prepareStatement" -> stubPreparedStatement(sysdbslocaleCollate);
                case "close" -> null;
                case "isClosed" -> false;
                default -> null;
            }
        );
    }

    private static PreparedStatement stubPreparedStatement(String collate) {
        return (PreparedStatement) Proxy.newProxyInstance(
            PreparedStatement.class.getClassLoader(),
            new Class<?>[]{PreparedStatement.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "setString", "close" -> null;
                case "executeQuery" -> stubResultSet(collate);
                default -> null;
            }
        );
    }

    private static ResultSet stubResultSet(String collate) {
        AtomicInteger row = new AtomicInteger(0);
        return (ResultSet) Proxy.newProxyInstance(
            ResultSet.class.getClassLoader(),
            new Class<?>[]{ResultSet.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "next" -> collate != null && row.incrementAndGet() == 1;
                case "getString" -> collate;
                case "close" -> null;
                default -> null;
            }
        );
    }
}

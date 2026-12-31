package com.dbx.agent.goldendb;

import com.dbx.agent.ConnectParams;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class GoldendbAgentUrlTest {
    @Test
    void preservesExplicitGoldendbClusterJdbcUrlVerbatim() {
        String clusterUrl = "jdbc:goldendb:masterslave://10.0.0.1:5519, 10.0.0.2:5519,10.0.0.3:5519/spn_db"
            + "?characterEncoding=utf8&zeroDateTimeBehavior=convertToNull&allowMultiQueryies=true"
            + "&useBlackList=true&socketTimeout=60000&intervalTime=3000&blackTaskTime=30"
            + "&allowMultiQueries=true&rewriteBatchedStatements=true";
        ConnectParams params = new ConnectParams("127.0.0.1", 3306, "spn_db", "u", "p", "", clusterUrl, false);

        assertEquals(clusterUrl, GoldendbAgent.buildUrl(params));
    }

    @Test
    void mergesMissingUrlParamsIntoExplicitCustomJdbcUrlWithoutOverwritingExistingKeys() {
        ConnectParams params = new ConnectParams(
            "10.0.0.1",
            5519,
            "spn_db",
            "u",
            "p",
            "?characterEncoding=gbk&socketTimeout=60000&useBlackList=true",
            "jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db?characterEncoding=utf8",
            false
        );

        assertEquals(
            "jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db?characterEncoding=utf8&socketTimeout=60000&useBlackList=true",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void fallsBackToGoldendbSchemeWhenCustomDriverHasNoExplicitConnectionString() {
        ConnectParams singleHost = new ConnectParams(
            "10.0.0.1",
            5519,
            "spn_db",
            "u",
            "p",
            "characterEncoding=utf8",
            "",
            false,
            "com.goldendb.jdbc.Driver",
            List.of("/drivers/goldendb.jar")
        );
        assertEquals("jdbc:goldendb://10.0.0.1:5519/spn_db?characterEncoding=utf8", GoldendbAgent.buildUrl(singleHost));

        ConnectParams multiHost = new ConnectParams(
            "10.0.0.1:5519, 10.0.0.2:5519",
            5519,
            "spn_db",
            "u",
            "p",
            "useBlackList=true",
            "goldendb://10.0.0.1:5519,10.0.0.2:5519/spn_db",
            false
        );
        multiHost.setDriver_profile("goldendb-custom");
        assertEquals(
            "jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db?useBlackList=true",
            GoldendbAgent.buildUrl(multiHost)
        );
    }

    @Test
    void ignoresInternalGoldendbDisplaySchemeAndBuildsMysqlUrl() {
        ConnectParams params = new ConnectParams("10.0.0.1", 5519, "spn_db", "u", "p", "", "goldendb://10.0.0.1:5519/spn_db", false);

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519/spn_db?useSSL=false&allowPublicKeyRetrieval=true",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void buildsMultiHostMysqlUrlForBundledDriver() {
        ConnectParams params = new ConnectParams(
            "10.0.0.1:5519, 10.0.0.2:5519, 10.0.0.3",
            5519,
            "spn_db",
            "u",
            "p",
            "?characterEncoding=utf8&socketTimeout=60000",
            "",
            false
        );

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519,10.0.0.2:5519,10.0.0.3:5519/spn_db?useSSL=false&allowPublicKeyRetrieval=true&characterEncoding=utf8&socketTimeout=60000",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void respectsExplicitSslAndPublicKeyParamsInUrlParams() {
        ConnectParams params = new ConnectParams(
            "10.0.0.1",
            5519,
            "spn_db",
            "u",
            "p",
            "useSSL=true&allowPublicKeyRetrieval=false&rewriteBatchedStatements=true",
            "",
            false
        );

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519/spn_db?useSSL=true&allowPublicKeyRetrieval=false&rewriteBatchedStatements=true",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void externalDriverLoaderRejectsMissingJarFile() {
        IOException error = assertThrows(
            IOException.class,
            () -> GoldendbDriverLoader.loadExternal(List.of("/nonexistent/goldendb-jdbc.jar"), "")
        );
        assertTrue(error.getMessage().contains("Custom GoldenDB JDBC JAR does not exist"));
    }

    @Test
    void loadsExternalDriverJarCachesIdentityConnectsAndReportsRejectedUrls(@TempDir Path tempDir) throws Exception {
        Path jarPath = compileStubDriverJar(tempDir);

        GoldendbDriverLoader.LoadedDriver first = GoldendbDriverLoader.loadExternal(
            List.of(jarPath.toString()),
            "com.goldendb.test.StubGoldendbDriver"
        );
        try {
            GoldendbDriverLoader.LoadedDriver second = GoldendbDriverLoader.loadExternal(
                List.of(jarPath.toString()),
                "com.goldendb.test.StubGoldendbDriver"
            );
            assertSame(first, second);
            assertTrue(first.identity().startsWith("com.goldendb.test.StubGoldendbDriver|"));

            GoldendbAgent agent = new GoldendbAgent();
            ConnectParams accepted = new ConnectParams(
                "10.0.0.1",
                5519,
                "spn_db",
                "spn_user",
                "secret",
                "",
                "jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db",
                false,
                "com.goldendb.test.StubGoldendbDriver",
                List.of(jarPath.toString())
            );
            agent.loadDriver(accepted);
            assertEquals(first.identity(), agent.loadedDriverIdentity());
            try (Connection connection = agent.openConnection(accepted)) {
                assertNotNull(connection);
                assertEquals("jdbc:goldendb:masterslave://10.0.0.1:5519,10.0.0.2:5519/spn_db", connection.getCatalog());
            }

            ConnectParams rejected = new ConnectParams(
                "10.0.0.1",
                5519,
                "spn_db",
                "spn_user",
                "secret",
                "",
                "jdbc:unsupported://10.0.0.1:5519/spn_db",
                false,
                "com.goldendb.test.StubGoldendbDriver",
                List.of(jarPath.toString())
            );
            SQLException error = assertThrows(SQLException.class, () -> agent.openConnection(rejected));
            assertTrue(error.getMessage().contains("Selected GoldenDB JDBC driver does not accept URL"));
        } finally {
            GoldendbDriverLoader.closeCachedForTest(first.identity());
        }
    }

    private static Path compileStubDriverJar(Path tempDir) throws Exception {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        assertNotNull(compiler, "JDK compiler is required for external driver test");
        Path srcDir = tempDir.resolve("src");
        Path classesDir = tempDir.resolve("classes");
        Path pkgDir = srcDir.resolve("com/goldendb/test");
        Files.createDirectories(pkgDir);
        Files.createDirectories(classesDir);

        Path sourceFile = pkgDir.resolve("StubGoldendbDriver.java");
        Files.writeString(
            sourceFile,
            """
            package com.goldendb.test;

            import java.lang.reflect.Proxy;
            import java.sql.Connection;
            import java.sql.Driver;
            import java.sql.DriverPropertyInfo;
            import java.sql.SQLException;
            import java.util.Properties;
            import java.util.logging.Logger;

            public final class StubGoldendbDriver implements Driver {
                @Override
                public Connection connect(String url, Properties info) throws SQLException {
                    if (!acceptsURL(url)) {
                        return null;
                    }
                    return (Connection) Proxy.newProxyInstance(
                        Connection.class.getClassLoader(),
                        new Class<?>[]{Connection.class},
                        (proxy, method, args) -> {
                            if ("getCatalog".equals(method.getName())) return url;
                            if ("close".equals(method.getName())) return null;
                            if ("isClosed".equals(method.getName())) return false;
                            return null;
                        }
                    );
                }

                @Override
                public boolean acceptsURL(String url) {
                    return url != null && url.startsWith("jdbc:goldendb:");
                }

                @Override
                public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) {
                    return new DriverPropertyInfo[0];
                }

                @Override
                public int getMajorVersion() { return 1; }

                @Override
                public int getMinorVersion() { return 0; }

                @Override
                public boolean jdbcCompliant() { return false; }

                @Override
                public Logger getParentLogger() { return Logger.getGlobal(); }
            }
            """,
            StandardCharsets.UTF_8
        );

        int compiled = compiler.run(null, null, null, "-d", classesDir.toString(), sourceFile.toString());
        assertEquals(0, compiled, "Stub driver compilation failed");

        Path jarPath = tempDir.resolve("stub-goldendb-driver.jar");
        try (JarOutputStream jar = new JarOutputStream(Files.newOutputStream(jarPath))) {
            Path classFile = classesDir.resolve("com/goldendb/test/StubGoldendbDriver.class");
            jar.putNextEntry(new JarEntry("com/goldendb/test/StubGoldendbDriver.class"));
            jar.write(Files.readAllBytes(classFile));
            jar.closeEntry();
        }
        return jarPath;
    }
}

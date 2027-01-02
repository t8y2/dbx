package app.dbx.jdbc;

import com.fasterxml.jackson.databind.JsonNode;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class OceanbaseMetadataTest {
    private static Object defaultValue(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class) return 0;
        if (type == long.class) return 0L;
        return null;
    }

    private static JsonNode metadata(String product, String[][] values, boolean fail, AtomicInteger statements) throws Exception {
        return metadata(product, null, true, values, fail, statements);
    }

    private static JsonNode metadata(String product, String url, boolean autoCommit, String[][] values, boolean fail, AtomicInteger statements) throws Exception {
        DatabaseMetaData jdbc = (DatabaseMetaData) Proxy.newProxyInstance(DatabaseMetaData.class.getClassLoader(), new Class<?>[]{DatabaseMetaData.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getDatabaseProductName" -> product;
                case "getURL" -> url;
                case "getDatabaseProductVersion" -> "4.2.5.7";
                default -> defaultValue(method.getReturnType());
            });
        AtomicInteger index = new AtomicInteger(-1);
        ResultSet rows = (ResultSet) Proxy.newProxyInstance(ResultSet.class.getClassLoader(), new Class<?>[]{ResultSet.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "next" -> index.incrementAndGet() < values.length;
                case "getString" -> values[index.get()][(Integer) args[0] - 1];
                default -> defaultValue(method.getReturnType());
            });
        AtomicInteger timeout = new AtomicInteger();
        Statement statement = (Statement) Proxy.newProxyInstance(Statement.class.getClassLoader(), new Class<?>[]{Statement.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "setQueryTimeout" -> { timeout.set((Integer) args[0]); yield null; }
                case "executeQuery" -> {
                    assertTrue(timeout.get() > 0 && timeout.get() <= 5);
                    if (product.equals("OceanBase")) {
                        assertEquals("SHOW VARIABLES LIKE 'ob_compatibility_mode'", args[0]);
                    } else {
                        String sql = (String) args[0];
                        String expected = switch (statements.get()) {
                            case 1 -> "SELECT setting FROM sys_catalog.sys_settings WHERE LOWER(name) = 'database_mode'";
                            case 2 -> "SELECT setting FROM pg_catalog.pg_settings WHERE LOWER(name) = 'database_mode'";
                            case 3 -> "SHOW database_mode";
                            default -> throw new AssertionError("Unexpected mode probe: " + sql);
                        };
                        assertEquals(expected, sql);
                        if ("pg-only".equals(url) && statements.get() == 1) throw new SQLException("missing sys_settings", "42P01");
                        if ("show-only".equals(url) && statements.get() < 3) throw new SQLException("catalog unavailable");
                        if ("cancelled".equals(url)) throw new SQLException("cancelled", "57014");
                    }
                    if (fail) throw new SQLException("isolated metadata unavailable");
                    yield rows;
                }
                default -> defaultValue(method.getReturnType());
            });
        Connection connection = (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getMetaData" -> jdbc;
                case "getAutoCommit" -> autoCommit;
                case "createStatement" -> { statements.incrementAndGet(); yield statement; }
                case "commit", "rollback", "setAutoCommit" -> throw new AssertionError("Metadata must not change transactions");
                default -> defaultValue(method.getReturnType());
            });
        Method reader = DbxJdbcPlugin.class.getDeclaredMethod("databaseInfo", Connection.class);
        reader.setAccessible(true);
        return (JsonNode) reader.invoke(null, connection);
    }

    @Test
    void actualOceanbaseModeIsReadFromTheSameConnection() throws Exception {
        for (String mode : new String[]{"ORACLE", "mysql"}) {
            AtomicInteger statements = new AtomicInteger();
            JsonNode info = metadata("OceanBase", new String[][]{{"ob_compatibility_mode", mode}}, false, statements);
            assertEquals(mode.toLowerCase(java.util.Locale.ROOT), info.path("compatibilityMode").asText());
            assertEquals("OceanBase", info.path("productName").asText());
            assertEquals(1, statements.get());
        }
    }

    @Test
    void absentAmbiguousUnknownOrDeniedModesKeepOrdinaryMetadata() throws Exception {
        for (String[][] values : new String[][][]{
            {}, {{"ob_compatibility_mode", "UNKNOWN"}}, {{"other_variable", "ORACLE"}},
            {{"ob_compatibility_mode", "ORACLE"}, {"ob_compatibility_mode", "ORACLE"}},
            {{"ob_compatibility_mode", null}}
        }) {
            JsonNode info = metadata("OceanBase", values, false, new AtomicInteger());
            assertFalse(info.has("compatibilityMode"));
            assertEquals("4.2.5.7", info.path("productVersion").asText());
        }
        JsonNode failed = metadata("OceanBase", new String[0][], true, new AtomicInteger());
        assertFalse(failed.has("compatibilityMode"));
        assertEquals("OceanBase", failed.path("productName").asText());
    }

    @Test
    void kingbaseReportsOnlyTheModeOfTheConnectedDatabase() throws Exception {
        for (String mode : new String[]{"PG", "Oracle", "mysql", "SQLServer"}) {
            AtomicInteger calls = new AtomicInteger();
            JsonNode info = metadata("KingbaseES", new String[][]{{mode}}, false, calls);
            assertEquals(mode.toLowerCase(java.util.Locale.ROOT), info.path("compatibilityMode").asText());
            assertEquals(1, calls.get());
        }
        AtomicInteger calls = new AtomicInteger();
        assertFalse(metadata("KingbaseES", new String[][]{{"future"}}, false, calls).has("compatibilityMode"));
        assertEquals(1, calls.getAndSet(0));
        assertFalse(metadata("KingbaseES", new String[][]{{"pg"}, {"mysql"}}, false, calls).has("compatibilityMode"));
        assertEquals(1, calls.get());
        assertEquals("KingbaseES", metadata("KingbaseES", new String[0][], true, new AtomicInteger()).path("productName").asText());
    }

    @Test
    void kingbaseUsesOnlyExplicitModesInNativeProbeOrder() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        JsonNode legacy = metadata("KingbaseES", "pg-only", true, new String[][]{{"Oracle"}}, false, calls);
        assertEquals("oracle", legacy.path("compatibilityMode").asText());
        assertEquals(2, calls.getAndSet(0));
        JsonNode oldest = metadata("KingbaseES", "show-only", true, new String[][]{{"mysql"}}, false, calls);
        assertEquals("mysql", oldest.path("compatibilityMode").asText());
        assertEquals(3, calls.getAndSet(0));
        assertFalse(metadata("KingbaseES", "show-only", true, new String[0][], true, calls).has("compatibilityMode"));
        assertEquals(3, calls.getAndSet(0));
        assertFalse(metadata("KingbaseES", "cancelled", true, new String[0][], false, calls).has("compatibilityMode"));
        assertEquals(1, calls.getAndSet(0));
        assertFalse(metadata("KingbaseES", new String[0][], false, calls).has("compatibilityMode"));
        assertEquals(3, calls.get());
    }

    @Test
    void kingbaseModeRequiresAnExactUrlOrProductAndSkipsManualTransactions() throws Exception {
        AtomicInteger calls = new AtomicInteger();
        String[][] mode = {{"MYSQL"}};
        String url = "JDBC:KINGBASE8://localhost/demo";
        assertFalse(metadata("KingbaseES", url, false, mode, false, calls).has("compatibilityMode"));
        assertFalse(metadata("PostgreSQL", "jdbc:kingbaseother://localhost/demo", true, mode, false, calls).has("compatibilityMode"));
        assertEquals(0, calls.get());
        assertEquals("mysql", metadata("PostgreSQL", url, true, mode, false, calls).path("compatibilityMode").asText());
        assertEquals(1, calls.get());
    }

    @Test
    void otherProductsDoNotReceiveOceanbaseSql() throws Exception {
        for (String product : new String[]{"Oracle", "H2", "MySQL"}) {
            AtomicInteger statements = new AtomicInteger();
            JsonNode info = metadata(product, new String[0][], false, statements);
            assertEquals(product, info.path("productName").asText());
            assertFalse(info.has("compatibilityMode"));
            assertEquals(0, statements.get());
        }
    }
}

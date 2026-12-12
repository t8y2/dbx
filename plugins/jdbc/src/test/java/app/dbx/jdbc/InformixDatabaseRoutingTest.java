package app.dbx.jdbc;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Proxy;
import java.sql.*;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.logging.Logger;

import static org.junit.jupiter.api.Assertions.*;

final class InformixDatabaseRoutingTest {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final List<Physical> PHYSICAL = new CopyOnWriteArrayList<>();

    @AfterEach
    void cleanup() throws Exception {
        call("close", MAPPER.createObjectNode());
        var registeredField = DbxJdbcPlugin.class.getDeclaredField("registeredDriver");
        registeredField.setAccessible(true);
        Driver registered = (Driver) registeredField.get(null);
        if (registered != null) {
            DriverManager.deregisterDriver(registered);
            registeredField.set(null, null);
        }
        var registeredKeyField = DbxJdbcPlugin.class.getDeclaredField("registeredDriverKey");
        registeredKeyField.setAccessible(true);
        registeredKeyField.set(null, "");
        var logicalField = DbxJdbcPlugin.class.getDeclaredField("logicalDriverKey");
        logicalField.setAccessible(true);
        logicalField.set(null, null);
        PHYSICAL.clear();
    }

    @Test
    void urlRewritingTargetsRequestedDatabaseAndPreservesColonProperties() {
        ObjectNode ifx = config("jdbc:informix-sqli://10.0.0.1:9088/DB_DEFAULT:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.utf8")
            .put("database", "DB_A")
            .put("url_params", "DB_LOCALE=en_US.utf8");
        assertEquals(
            "jdbc:informix-sqli://10.0.0.1:9088/DB_A:INFORMIXSERVER=ol_srv;CLIENT_LOCALE=en_US.utf8;DB_LOCALE=en_US.utf8;",
            DbxJdbcPlugin.jdbcUrl(ifx)
        );

        ObjectNode gb8s = config("jdbc:gbasedbt-sqli://10.0.0.1:9088/DB_DEFAULT:GBASEDBTSERVER=gbase01")
            .put("database", "DB_B")
            .put("url_params", "CLIENT_LOCALE=zh_CN.utf8");
        assertEquals(
            "jdbc:gbasedbt-sqli://10.0.0.1:9088/DB_B:GBASEDBTSERVER=gbase01;CLIENT_LOCALE=zh_CN.utf8;",
            DbxJdbcPlugin.jdbcUrl(gb8s)
        );

        ObjectNode noDbPath = config("jdbc:informix-sqli://10.0.0.1:9088:INFORMIXSERVER=ol_srv")
            .put("database", "DB_A");
        assertEquals(
            "jdbc:informix-sqli://10.0.0.1:9088/DB_A:INFORMIXSERVER=ol_srv",
            DbxJdbcPlugin.jdbcUrl(noDbPath)
        );

        assertThrows(
            IllegalArgumentException.class,
            () -> DbxJdbcPlugin.jdbcUrl(
                config("jdbc:informix-sqli://10.0.0.1:9088/DB_DEFAULT:INFORMIXSERVER=ol_srv")
                    .put("database", "DB_A:INFORMIXSERVER=evil")
            )
        );
    }

    @Test
    void switchesPhysicalDatabaseAcrossInformixAndGbase8sRequestsAndProtectsActiveTransactions() throws Exception {
        for (String baseUrl : List.of(
            "jdbc:informix-sqli://informix-routing.test:9088/DB_DEFAULT:INFORMIXSERVER=ol_srv",
            "jdbc:gbasedbt-sqli://informix-routing.test:9088/DB_DEFAULT:GBASEDBTSERVER=gbase01"
        )) {
            PHYSICAL.clear();
            for (String target : List.of("DB_DEFAULT", "DB_A", "DB_DEFAULT")) {
                JsonNode schemas = ok(call("listSchemas", params(baseUrl, target)));
                assertEquals(List.of(target + "_owner"), MAPPER.convertValue(schemas, List.class));
            }
            assertEquals(List.of("DB_DEFAULT", "DB_A", "DB_DEFAULT"), PHYSICAL.stream().map(p -> p.database).toList());

            // listDatabases falls back to sysmaster:sysdatabases when getCatalogs() is empty.
            JsonNode databases = ok(call("listDatabases", params(baseUrl, null)));
            List<String> names = new ArrayList<>();
            for (JsonNode item : databases) {
                names.add(item.path("name").asText());
            }
            assertTrue(names.contains("DB_DEFAULT"), names.toString());
            assertTrue(names.contains("DB_A"), names.toString());
            assertTrue(names.contains("DB_B"), names.toString());

            // Active transaction blocks database switch without closing the active owner.
            ok(call("beginManualTransaction", params(baseUrl, "DB_DEFAULT")));
            Physical active = PHYSICAL.getLast();
            assertFalse(active.autoCommit);
            assertTrue(call("listSchemas", params(baseUrl, "DB_A")).has("error"));
            assertFalse(active.closed);
            ok(call("rollbackManualTransaction", params(baseUrl, "DB_DEFAULT")));
            assertEquals(List.of("DB_A_owner"), MAPPER.convertValue(ok(call("listSchemas", params(baseUrl, "DB_A"))), List.class));

            call("close", MAPPER.createObjectNode());
        }
    }

    private static ObjectNode config(String url) {
        ObjectNode config = MAPPER.createObjectNode()
            .put("connection_string", url)
            .put("jdbc_driver_class", FakeDriver.class.getName());
        config.putArray("jdbc_driver_paths");
        return config;
    }

    private static ObjectNode params(String baseUrl, String target) {
        ObjectNode params = MAPPER.createObjectNode();
        params.set("connection", config(baseUrl));
        if (target != null) params.put("database", target);
        return params;
    }

    private static JsonNode call(String method, ObjectNode params) throws Exception {
        ObjectNode request = MAPPER.createObjectNode().put("id", 1).put("method", method);
        request.set("params", params);
        var handler = DbxJdbcPlugin.class.getDeclaredMethod("handleLine", String.class);
        handler.setAccessible(true);
        return (JsonNode) handler.invoke(null, request.toString());
    }

    private static JsonNode ok(JsonNode response) {
        assertFalse(response.has("error"), response.toString());
        return response.path("result");
    }

    private static String extractDatabase(String url) {
        int schemeEnd = url.indexOf("://");
        int slash = url.indexOf('/', schemeEnd + 3);
        int colon = url.indexOf(':', slash + 1);
        return colon >= 0 ? url.substring(slash + 1, colon) : url.substring(slash + 1);
    }

    public static final class FakeDriver implements Driver {
        public Connection connect(String url, Properties properties) {
            if (!acceptsURL(url)) return null;
            Physical physical = new Physical(extractDatabase(url), url);
            PHYSICAL.add(physical);
            return physical.connection;
        }
        public boolean acceptsURL(String url) {
            return url != null
                && url.contains("informix-routing.test")
                && (url.startsWith("jdbc:informix-sqli:") || url.startsWith("jdbc:gbasedbt-sqli:"));
        }
        public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) { return new DriverPropertyInfo[0]; }
        public int getMajorVersion() { return 1; }
        public int getMinorVersion() { return 0; }
        public boolean jdbcCompliant() { return false; }
        public Logger getParentLogger() { return Logger.getGlobal(); }
    }

    private static final class Physical {
        final String database;
        final String url;
        final Connection connection;
        boolean closed;
        boolean autoCommit = true;

        Physical(String database, String url) {
            this.database = database;
            this.url = url;
            DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (object, method, args) -> switch (method.getName()) {
                case "supportsTransactions" -> true;
                case "getURL" -> this.url;
                case "getCatalogs" -> singleColumnResultSet(List.of());
                case "getSchemas" -> {
                    int[] row = {-1};
                    List<String> schemas = List.of(database + "_owner");
                    yield proxy(ResultSet.class, (rs, op, values) -> switch (op.getName()) {
                        case "next" -> ++row[0] < schemas.size();
                        case "getString" -> "TABLE_CATALOG".equals(values[0]) ? database : schemas.get(row[0]);
                        default -> defaultValue(op.getReturnType());
                    });
                }
                default -> defaultValue(method.getReturnType());
            });
            Statement statement = proxy(Statement.class, (object, method, args) -> switch (method.getName()) {
                case "executeQuery" -> {
                    String sql = args != null && args.length > 0 ? String.valueOf(args[0]) : "";
                    if (sql.contains("sysmaster:sysdatabases")) {
                        yield singleColumnResultSet(List.of("DB_DEFAULT  ", "DB_A", "DB_B   "));
                    }
                    yield singleColumnResultSet(List.of());
                }
                default -> defaultValue(method.getReturnType());
            });
            connection = proxy(Connection.class, (object, method, args) -> switch (method.getName()) {
                case "getMetaData" -> metadata;
                case "createStatement" -> statement;
                case "getCatalog" -> database;
                case "getAutoCommit" -> autoCommit;
                case "setAutoCommit" -> { autoCommit = (boolean) args[0]; yield null; }
                case "isClosed" -> closed;
                case "close" -> { closed = true; yield null; }
                case "rollback" -> null;
                default -> defaultValue(method.getReturnType());
            });
        }
    }

    private static ResultSet singleColumnResultSet(List<String> values) {
        int[] row = {-1};
        return proxy(ResultSet.class, (rs, op, args) -> switch (op.getName()) {
            case "next" -> ++row[0] < values.size();
            case "getString" -> values.get(row[0]);
            default -> defaultValue(op.getReturnType());
        });
    }

    private static <T> T proxy(Class<T> type, java.lang.reflect.InvocationHandler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, handler));
    }

    private static Object defaultValue(Class<?> type) {
        if (type == boolean.class) return false;
        if (type == int.class) return 0;
        if (type == long.class) return 0L;
        return null;
    }
}

package app.dbx.jdbc;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class KingbaseViewSourceTest {
    private static Connection driver(List<String> queries, String error) {
        return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class},
            (proxy, method, args) -> {
                if ("getAutoCommit".equals(method.getName())) return true;
                assertEquals("prepareStatement", method.getName());
                String sql = (String) args[0];
                queries.add(sql);
                if (sql.contains("sys_get_viewdef")) throw new SQLException("catalog", error);
                List<String> bindings = new ArrayList<>();
                return Proxy.newProxyInstance(PreparedStatement.class.getClassLoader(), new Class<?>[]{PreparedStatement.class},
                    (statement, call, params) -> switch (call.getName()) {
                        case "setString" -> { bindings.add((String) params[1]); yield null; }
                        case "executeQuery" -> {
                            assertEquals(List.of("app's", "view's"), bindings);
                            AtomicBoolean first = new AtomicBoolean(true);
                            yield Proxy.newProxyInstance(ResultSet.class.getClassLoader(), new Class<?>[]{ResultSet.class},
                                (rs, read, values) -> switch (read.getName()) {
                                    case "next" -> first.getAndSet(false);
                                    case "getString" -> sql.contains("pg_get_viewdef") ? "SELECT 1" : null;
                                    case "close" -> null;
                                    default -> throw new AssertionError(read.getName());
                                });
                        }
                        case "close" -> null;
                        default -> throw new AssertionError(call.getName());
                    });
            });
    }

    @Test
    void nullDefinitionAndMissingSysFunctionUsePgFunctionWithBoundNames() throws Exception {
        List<String> queries = new ArrayList<>();
        assertEquals("SELECT 1", DbxJdbcPlugin.kingbaseViewSource(driver(queries, "42883"), "app's", "view's", false));
        assertEquals(3, queries.size());
        assertTrue(queries.get(0).contains("information_schema.views"));
        assertTrue(queries.get(2).contains("pg_get_viewdef(c.oid) FROM sys_catalog.sys_class"));
        assertTrue(queries.get(2).contains("relkind = 'v'"));
    }

    @Test
    void materializedUsesOnlyCatalogAndDoesNotRetryCancellation() throws Exception {
        List<String> queries = new ArrayList<>();
        assertEquals("SELECT 1", DbxJdbcPlugin.kingbaseViewSource(driver(queries, "42883"), "app's", "view's", true));
        assertTrue(queries.stream().allMatch(sql -> sql.contains("relkind = 'm'")));
        queries.clear();
        SQLException error = assertThrows(SQLException.class, () ->
            DbxJdbcPlugin.kingbaseViewSource(driver(queries, "57014"), "app's", "view's", true));
        assertEquals("57014", error.getSQLState());
        assertEquals(1, queries.size());
    }
}

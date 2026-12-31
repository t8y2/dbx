package app.dbx.jdbc;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.Savepoint;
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

    // Use real JDBC savepoints and a marker row to detect both a leaked failed
    // probe and an accidental rollback of the caller's transaction.
    private static Connection manual(Connection db, List<String> queries, String failure) {
        return manual(db, queries, failure, false);
    }

    private static Connection manual(Connection db, List<String> queries, String failure, boolean failRollback) {
        return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[]{Connection.class},
            (proxy, method, args) -> switch (method.getName()) {
                case "getAutoCommit" -> db.getAutoCommit();
                case "getMetaData" -> {
                    if ("3F000".equals(failure)) throw new UnsupportedOperationException("schemas unavailable");
                    yield db.getMetaData();
                }
                case "setSavepoint" -> db.setSavepoint();
                case "rollback" -> {
                    assertNotNull(args, "must never roll back the user's whole transaction");
                    if (failRollback) throw new SQLException("rollback failed", "3B001");
                    db.rollback((Savepoint) args[0]);
                    yield null;
                }
                case "releaseSavepoint" -> { db.releaseSavepoint((Savepoint) args[0]); yield null; }
                case "prepareStatement" -> {
                    String sql = (String) args[0];
                    queries.add(sql);
                    if (sql.contains("sys_get_viewdef") || ("3F000".equals(failure) && sql.contains("sys_catalog."))) {
                        try (var marker = db.createStatement()) {
                            marker.executeUpdate("INSERT INTO audit VALUES (2)");
                        }
                        throw new SQLException("failed probe", failure);
                    }
                    String value = sql.contains("information_schema.views") ? "NULL" : "'SELECT 1'";
                    yield db.prepareStatement("SELECT " + value + " WHERE ? = 'owner' AND ? = 'v'");
                }
                default -> throw new AssertionError(method.getName());
            });
    }

    @Test
    void manualTransactionUsesVisiblePgCatalogBeforeProbingMissingSysCatalog() throws Exception {
        try (var db = DriverManager.getConnection("jdbc:h2:mem:"); var statement = db.createStatement()) {
            statement.execute("CREATE SCHEMA pg_catalog");
            statement.execute("CREATE TABLE audit (id int)");
            db.setAutoCommit(false);
            for (boolean materialized : List.of(true, false)) {
                List<String> queries = new ArrayList<>();
                assertEquals("SELECT 1", DbxJdbcPlugin.kingbaseViewSource(manual(db, queries, "42P01"), "owner", "v", materialized));
                assertEquals(materialized ? 1 : 2, queries.size());
                assertTrue(queries.getLast().contains("pg_get_viewdef(c.oid) FROM pg_catalog.pg_class"));
                assertFalse(db.getAutoCommit());
            }
        }
    }

    @Test
    void manualProbeRollsBackOnlyItsSavepointBeforeRetryOrCancellation() throws Exception {
        try (var db = DriverManager.getConnection("jdbc:h2:mem:"); var statement = db.createStatement()) {
            statement.execute("CREATE SCHEMA sys_catalog");
            statement.execute("CREATE TABLE audit (id int)");
            db.setAutoCommit(false);
            statement.executeUpdate("INSERT INTO audit VALUES (1)");
            List<String> queries = new ArrayList<>();
            assertEquals("SELECT 1", DbxJdbcPlugin.kingbaseViewSource(manual(db, queries, "42883"), "owner", "v", true));
            assertEquals(2, queries.size());
            assertTrue(queries.getLast().contains("pg_get_viewdef(c.oid) FROM sys_catalog.sys_class"));
            queries.clear();
            SQLException error = assertThrows(SQLException.class, () ->
                DbxJdbcPlugin.kingbaseViewSource(manual(db, queries, "57014"), "owner", "v", true));
            assertEquals("57014", error.getSQLState());
            assertEquals(1, queries.size());
            try (ResultSet rows = statement.executeQuery("SELECT id FROM audit")) {
                assertTrue(rows.next());
                assertEquals(1, rows.getInt(1));
                assertFalse(rows.next());
            }
            db.rollback();
            try (ResultSet rows = statement.executeQuery("SELECT id FROM audit")) {
                assertFalse(rows.next(), "view lookup must not commit the caller's changes");
            }
        }
    }

    @Test
    void manualProbeStopsWhenTheDriverCannotRestoreItsSavepoint() throws Exception {
        try (var db = DriverManager.getConnection("jdbc:h2:mem:"); var statement = db.createStatement()) {
            statement.execute("CREATE TABLE audit (id int)");
            db.setAutoCommit(false);
            List<String> queries = new ArrayList<>();
            SQLException error = assertThrows(SQLException.class, () ->
                DbxJdbcPlugin.kingbaseViewSource(manual(db, queries, "42P01", true), "owner", "v", true));
            assertEquals("42P01", error.getSQLState());
            assertEquals("3B001", ((SQLException) error.getSuppressed()[0]).getSQLState());
            assertEquals(1, queries.size());
            db.rollback();
        }
    }

    @Test
    void manualLookupWithNoSchemaMetadataUsesGuardedCatalogFallback() throws Exception {
        try (var db = DriverManager.getConnection("jdbc:h2:mem:"); var statement = db.createStatement()) {
            statement.execute("CREATE TABLE audit (id int)");
            db.setAutoCommit(false);
            List<String> queries = new ArrayList<>();
            assertEquals("SELECT 1", DbxJdbcPlugin.kingbaseViewSource(manual(db, queries, "3F000"), "owner", "v", true));
            assertTrue(queries.getLast().contains("pg_get_viewdef(c.oid) FROM pg_catalog.pg_class"));
            try (ResultSet rows = statement.executeQuery("SELECT id FROM audit")) {
                assertFalse(rows.next(), "failed schema probes must leave no effects in the caller's transaction");
            }
        }
    }
}

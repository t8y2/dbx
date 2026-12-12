package com.dbx.agent;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.Collections;
import java.util.Map;
import java.util.WeakHashMap;
import java.util.function.Function;
import java.util.function.Supplier;

final class JdbcSchemaSwitcher {
    private static final Map<Connection, ResetState> RESET_STATE_BY_CONNECTION =
        Collections.synchronizedMap(new WeakHashMap<>());
    private static final Map<Connection, Boolean> PRESERVED_BY_CONNECTION =
        Collections.synchronizedMap(new WeakHashMap<>());

    private JdbcSchemaSwitcher() {
    }

    static void apply(Connection conn, String schema, Function<String, String> setSchemaSql) throws Exception {
        apply(conn, schema, setSchemaSql, () -> "");
    }

    static void apply(
        Connection conn,
        String schema,
        Function<String, String> setSchemaSql,
        Supplier<String> resetSchemaSql
    ) throws Exception {
        if (schema == null || schema.trim().isEmpty()) {
            if (isPreserved(conn)) {
                return;
            }
            if (!restore(conn, true)) {
                throw new SQLException("Failed to restore the original JDBC schema context");
            }
            return;
        }

        String sql = setSchemaSql.apply(schema);
        if (sql != null && sql.isBlank()) {
            return;
        }

        ResetState resetState = resetState(conn);
        if (sql == null) {
            if (!resetState.schema.supported) {
                throw new SQLException("Cannot read the original JDBC schema before switching");
            }
            resetState.nativeSchema = true;
            resetState.changed = true;
            try {
                conn.setSchema(schema);
            } catch (AbstractMethodError | UnsupportedOperationException error) {
                throw new SQLException("The JDBC driver does not support setting the schema", error);
            }
            return;
        }
        executeSchemaSql(conn, sql);
        resetState.changed = true;
        rememberResetSql(resetState, resetSchemaSql);
    }

    static boolean resetBeforeReturn(Connection conn) {
        return restore(conn, false);
    }

    static void forget(Connection conn) {
        RESET_STATE_BY_CONNECTION.remove(conn);
    }

    static void preserve(Connection conn) {
        PRESERVED_BY_CONNECTION.put(conn, Boolean.TRUE);
    }

    static void releasePreserved(Connection conn) {
        PRESERVED_BY_CONNECTION.remove(conn);
    }

    private static boolean isPreserved(Connection conn) {
        return PRESERVED_BY_CONNECTION.containsKey(conn);
    }

    private static boolean restore(Connection conn, boolean preserveOnFailure) {
        PRESERVED_BY_CONNECTION.remove(conn);
        ResetState resetState = RESET_STATE_BY_CONNECTION.remove(conn);
        if (resetState == null) {
            return true;
        }
        try {
            boolean restored = resetState.restore(conn);
            if (!restored && preserveOnFailure) {
                RESET_STATE_BY_CONNECTION.put(conn, resetState);
            }
            return restored;
        } catch (Exception ignored) {
            if (preserveOnFailure) {
                RESET_STATE_BY_CONNECTION.put(conn, resetState);
            }
            return false;
        }
    }

    private static ResetState resetState(Connection conn) {
        synchronized (RESET_STATE_BY_CONNECTION) {
            return RESET_STATE_BY_CONNECTION.computeIfAbsent(conn, JdbcSchemaSwitcher::captureResetState);
        }
    }

    private static ResetState captureResetState(Connection conn) {
        JdbcValue<String> schema = readJdbcValue(conn, true);
        JdbcValue<String> catalog = readJdbcValue(conn, false);
        return new ResetState(schema, catalog);
    }

    private static JdbcValue<String> readJdbcValue(Connection conn, boolean schema) {
        try {
            return new JdbcValue<>(true, schema ? conn.getSchema() : conn.getCatalog());
        } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
            return new JdbcValue<>(false, null);
        }
    }

    private static void rememberResetSql(ResetState resetState, Supplier<String> resetSchemaSql) {
        try {
            String sql = resetSchemaSql.get();
            if (sql != null && !sql.trim().isEmpty()) {
                resetState.resetSql = sql;
            }
        } catch (RuntimeException ignored) {
            // Drivers without a reset command keep the legacy no-op behavior.
        }
    }

    private static void executeSchemaSql(Connection conn, String schemaSql) throws SQLException {
        try (Statement stmt = conn.createStatement()) {
            stmt.execute(schemaSql);
        } catch (AbstractMethodError error) {
            throw new SQLException(error);
        }
    }

    private static final class JdbcValue<T> {
        private final boolean supported;
        private final T value;

        private JdbcValue(boolean supported, T value) {
            this.supported = supported;
            this.value = value;
        }
    }

    private static final class ResetState {
        private final JdbcValue<String> schema;
        private final JdbcValue<String> catalog;
        private boolean changed;
        private boolean nativeSchema;
        private String resetSql;

        private ResetState(JdbcValue<String> schema, JdbcValue<String> catalog) {
            this.schema = schema;
            this.catalog = catalog;
        }

        private boolean restore(Connection conn) throws Exception {
            if (!changed) {
                return true;
            }
            if (nativeSchema) {
                return restoreSchema(conn);
            }
            if (resetSql != null) {
                executeSchemaSql(conn, resetSql);
                return true;
            }
            if (schema.supported && schema.value != null) {
                return restoreSchema(conn);
            }
            return catalog.supported && catalog.value != null && restoreCatalog(conn);
        }

        private boolean restoreSchema(Connection conn) {
            if (!schema.supported) {
                return false;
            }
            try {
                conn.setSchema(schema.value);
                return true;
            } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                return false;
            }
        }

        private boolean restoreCatalog(Connection conn) {
            if (!catalog.supported) {
                return false;
            }
            try {
                conn.setCatalog(catalog.value);
                return true;
            } catch (SQLException | UnsupportedOperationException | AbstractMethodError ignored) {
                return false;
            }
        }
    }

}

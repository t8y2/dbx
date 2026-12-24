package com.dbx.agent;

import java.io.InputStream;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.Statement;
import java.sql.Savepoint;
import java.sql.SQLException;
import java.math.BigDecimal;
import com.google.gson.JsonElement;
import com.google.gson.JsonPrimitive;
import java.sql.SQLTransientConnectionException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.function.Function;
import java.util.function.Supplier;

public final class BlobBoundExecutor {
    private BlobBoundExecutor() { }

    @FunctionalInterface
    public interface PreparedStatementConfigurer {
        void configure(PreparedStatement statement) throws SQLException;
        default void discardConnection(Connection connection) throws SQLException { connection.close(); }
        default boolean isRollbackConfirmedBusinessError(SQLException error) { return false; }
        default boolean isUnsupportedSavepointRelease(SQLException error) { return false; }
    }

    public static QueryResult execute(Connection conn, List<String> previews, List<BlobBoundStatement> statements,
        String schema, Function<String, String> setSchemaSql, Supplier<String> resetSchemaSql,
        int timeoutSecs, boolean transaction) {
        return execute(conn, previews, statements, schema, setSchemaSql, resetSchemaSql, timeoutSecs,
            transaction, statement -> { });
    }

    public static QueryResult execute(Connection conn, List<String> previews, List<BlobBoundStatement> statements,
        String schema, Function<String, String> setSchemaSql, Supplier<String> resetSchemaSql,
        int timeoutSecs, boolean transaction, PreparedStatementConfigurer configurer) {
        BlobBoundStatement.validate(previews, statements);
        if (timeoutSecs < 0) throw new IllegalArgumentException("BLOB binding timeout must be non-negative");
        try (JdbcExecutor.NativeOperation operation = JdbcExecutor.current().beginNativeOperation()) {
            operation.checkCancelled();
            boolean autoCommit = conn.getAutoCommit();
            if (transaction && !autoCommit) {
                throw new IllegalStateException("Cannot start a one-shot transaction while a manual transaction is open");
            }
            // Typed grid saves are atomic even when execute_batch omits useTransaction.
            // Existing manual transactions keep their batch-only savepoint boundary.
            boolean oneShot = transaction || autoCommit;
            if (oneShot && !conn.getMetaData().supportsTransactions()) {
                throw new UnsupportedOperationException("Transactions are not supported by this JDBC driver");
            }
            if (oneShot) conn.setAutoCommit(false);
            Savepoint savepoint = !oneShot ? conn.setSavepoint() : null;
            boolean finished = !oneShot;
            boolean discarded = false;
            boolean commitAttempted = false;
            try {
                long start = System.currentTimeMillis();
                long affected = executeAll(conn, statements, schema, setSchemaSql, resetSchemaSql, timeoutSecs, operation, configurer);
                operation.checkCancelled();
                if (oneShot) { commitAttempted = true; conn.commit(); }
                if (savepoint != null) releaseSavepoint(conn, savepoint, configurer);
                finished = true;
                return new QueryResult(Collections.emptyList(), Collections.emptyList(), affected,
                    System.currentTimeMillis() - start, false);
            } catch (Exception failure) {
                if (oneShot) {
                    try { conn.rollback(); finished = true; }
                    catch (Exception rollbackFailure) {
                        discarded = true;
                        throw rollbackUnconfirmed(conn, failure, rollbackFailure, configurer);
                    }
                    if (!commitAttempted && failure instanceof SQLException sqlFailure
                        && configurer.isRollbackConfirmedBusinessError(sqlFailure)) {
                        throw AgentRpcError.rollbackConfirmedSql(sqlFailure);
                    }
                }
                if (savepoint != null) {
                    try { conn.rollback(savepoint); }
                    catch (Exception rollbackFailure) { throw rollbackUnconfirmed(conn, failure, rollbackFailure, configurer); }
                    try { releaseSavepoint(conn, savepoint, configurer); }
                    catch (Exception releaseFailure) {
                        SQLTransientConnectionException unsafe = new SQLTransientConnectionException(
                            "BLOB savepoint cleanup failed after batch rollback; discard this connection and treat transaction state as unknown", "08007", releaseFailure);
                        unsafe.addSuppressed(failure);
                        try { configurer.discardConnection(conn); } catch (Exception closeFailure) { unsafe.addSuppressed(closeFailure); }
                        throw unsafe;
                    }
                    if (failure instanceof SQLException sqlFailure && configurer.isRollbackConfirmedBusinessError(sqlFailure)) {
                        throw AgentRpcError.rollbackConfirmedSql(sqlFailure);
                    }
                }
                throw failure;
            } finally {
                if (oneShot) {
                    if (finished) {
                        try { conn.setAutoCommit(autoCommit); }
                        catch (Exception resetFailure) {
                            SQLTransientConnectionException unsafe = new SQLTransientConnectionException(
                                "BLOB transaction connection reset failed; committed writes may exist and operation outcome is unknown", "08007", resetFailure);
                            try { configurer.discardConnection(conn); } catch (Exception closeFailure) { unsafe.addSuppressed(closeFailure); }
                            throw unsafe;
                        }
                    } else if (!discarded) configurer.discardConnection(conn); // Never enable auto-commit after an unconfirmed rollback.
                }
            }
        } catch (RuntimeException failure) {
            throw failure;
        } catch (Exception failure) {
            throw new RuntimeException(failure);
        }
    }

    private static SQLTransientConnectionException rollbackUnconfirmed(Connection conn, Exception failure,
        Exception rollbackFailure, PreparedStatementConfigurer configurer) {
        SQLTransientConnectionException unsafe = new SQLTransientConnectionException(
            "BLOB binding rollback was not confirmed; discard this connection and treat the operation outcome as unknown", "08007", failure);
        unsafe.addSuppressed(rollbackFailure);
        try { configurer.discardConnection(conn); } catch (Exception closeFailure) { unsafe.addSuppressed(closeFailure); }
        return unsafe;
    }

    private static void releaseSavepoint(Connection conn, Savepoint savepoint,
        PreparedStatementConfigurer configurer) throws SQLException {
        try { conn.releaseSavepoint(savepoint); }
        catch (SQLException error) {
            if (!configurer.isUnsupportedSavepointRelease(error)) throw error;
        }
    }

    private static long executeAll(Connection conn, List<BlobBoundStatement> statements, String schema,
        Function<String, String> setSchemaSql, Supplier<String> resetSchemaSql, int timeoutSecs,
        JdbcExecutor.NativeOperation operation, PreparedStatementConfigurer configurer) throws Exception {
        JdbcExecutor executor = JdbcExecutor.current();
        try (BoundResources resources = new BoundResources()) {
            operation.checkCancelled();
            JdbcSchemaSwitcher.apply(conn, schema, setSchemaSql, resetSchemaSql);
            if (statements.stream().allMatch(bound -> !bound.parameters().isEmpty() && bound.blobParameters().isEmpty())
                && statements.stream().map(BlobBoundStatement::sql).distinct().count() == 1) {
                return executeScalarParameterBatch(conn, statements, timeoutSecs, operation, configurer);
            }
            for (BlobBoundStatement bound : statements) {
                operation.checkCancelled();
                String sql = JdbcExecutor.trimSql(bound.sql());
                Statement statement = bound.blobParameters().isEmpty() && bound.parameters().isEmpty() ? conn.createStatement()
                    : isAnonymousBlock(sql) ? conn.prepareCall(sql) : conn.prepareStatement(sql);
                resources.statements.add(executor.trackStatement(statement));
                statement.setQueryTimeout(timeoutSecs);
                if (statement instanceof PreparedStatement prepared) {
                    configurer.configure(prepared);
                    if (!bound.blobParameters().isEmpty()) {
                        int index = 1;
                        for (String hex : bound.blobParameters()) {
                            InputStream stream = new HexStream(hex);
                            resources.streams.add(stream);
                            prepared.setBlob(index++, stream, (long) hex.length() / 2);
                        }
                    } else {
                        int index = 1;
                        for (JsonElement value : bound.parameters()) bindScalar(prepared, index++, value);
                    }
                }
            }
            // Prepare and bind the complete batch before the first write.
            long affected = 0;
            for (int i = 0; i < statements.size(); i++) {
                operation.checkCancelled();
                Statement statement = resources.statements.get(i).statement();
                boolean result = statement instanceof PreparedStatement prepared ? prepared.execute()
                    : statement.execute(JdbcExecutor.trimSql(statements.get(i).sql()));
                if (!result) affected += Math.max(0, statement.getUpdateCount());
                operation.checkCancelled();
            }
            return affected;
        }
    }

    private static long executeScalarParameterBatch(Connection conn, List<BlobBoundStatement> statements,
        int timeoutSecs, JdbcExecutor.NativeOperation operation, PreparedStatementConfigurer configurer) throws Exception {
        String sql = JdbcExecutor.trimSql(statements.get(0).sql());
        try (PreparedStatement prepared = conn.prepareStatement(sql)) {
            JdbcExecutor.TrackedStatement<Statement> tracked = JdbcExecutor.current().trackStatement(prepared);
            try {
                prepared.setQueryTimeout(timeoutSecs);
                configurer.configure(prepared);
                for (BlobBoundStatement bound : statements) {
                    operation.checkCancelled();
                    int index = 1;
                    for (JsonElement value : bound.parameters()) bindScalar(prepared, index++, value);
                    prepared.addBatch();
                }
                operation.checkCancelled();
                int[] counts = prepared.executeBatch();
                long affected = 0;
                for (int count : counts) {
                    if (count == Statement.SUCCESS_NO_INFO) affected++;
                    else if (count >= 0) affected += count;
                }
                return affected;
            } finally {
                tracked.close();
            }
        }
    }

    private static void bindScalar(PreparedStatement statement, int index, JsonElement value) throws SQLException {
        if (value == null || value.isJsonNull()) {
            statement.setObject(index, null);
            return;
        }
        if (value.isJsonArray() || value.isJsonObject()) {
            statement.setString(index, value.toString());
            return;
        }
        JsonPrimitive primitive = value.getAsJsonPrimitive();
        if (primitive.isBoolean()) {
            statement.setBoolean(index, primitive.getAsBoolean());
        } else if (primitive.isNumber()) {
            statement.setBigDecimal(index, new BigDecimal(primitive.getAsString()));
        } else {
            statement.setString(index, primitive.getAsString());
        }
    }

    private static final class BoundResources implements AutoCloseable {
        final List<JdbcExecutor.TrackedStatement<Statement>> statements = new ArrayList<>();
        final List<InputStream> streams = new ArrayList<>();
        @Override public void close() throws Exception {
            Exception failure = null;
            List<AutoCloseable> resources = new ArrayList<>(statements);
            resources.addAll(streams);
            for (AutoCloseable resource : resources) {
                try { resource.close(); }
                catch (Exception error) {
                    if (failure == null) failure = error;
                    else failure.addSuppressed(error);
                }
            }
            if (failure != null) throw failure;
        }
    }

    private static boolean isAnonymousBlock(String sql) {
        String normalized = sql.toUpperCase(Locale.ROOT);
        return normalized.startsWith("DECLARE") || normalized.startsWith("BEGIN");
    }

    /** Decode already-validated hex without retaining a second full byte array. */
    private static final class HexStream extends InputStream {
        private final String hex;
        private int offset;
        private boolean closed;
        HexStream(String hex) { this.hex = hex; }
        @Override public int available() { return closed ? 0 : (hex.length() - offset) / 2; }
        @Override public int read() throws java.io.IOException {
            if (closed) throw new java.io.IOException("BLOB binding stream is closed");
            if (offset == hex.length()) return -1;
            int value = Character.digit(hex.charAt(offset), 16) * 16 + Character.digit(hex.charAt(offset + 1), 16);
            offset += 2;
            return value;
        }
        @Override public void close() { closed = true; }
    }
}

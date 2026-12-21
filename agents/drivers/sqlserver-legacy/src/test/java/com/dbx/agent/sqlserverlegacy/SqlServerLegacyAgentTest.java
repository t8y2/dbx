package com.dbx.agent.sqlserverlegacy;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.IndexInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import javax.net.ssl.SSLException;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.SocketException;
import java.net.SocketTimeoutException;
import java.security.Security;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

class SqlServerLegacyAgentTest {
    @Test
    void autoCommitBatchesCollectEveryResultAndUpdateCountOnce() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        java.util.concurrent.atomic.AtomicInteger index = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger executions = new java.util.concurrent.atomic.AtomicInteger();
        java.util.concurrent.atomic.AtomicInteger drained = new java.util.concurrent.atomic.AtomicInteger();
        ResultSet first = autoCommitRows(drained, 101, 102);
        ResultSet last = autoCommitRows(new java.util.concurrent.atomic.AtomicInteger(), 303);
        java.sql.Statement statement = proxy(java.sql.Statement.class, (method, args) -> {
            switch (method.getName()) {
                case "execute": executions.incrementAndGet(); return true;
                case "setMaxRows": throw new AssertionError("Do not cap the server's batch execution");
                case "getResultSet": return index.get() == 0 ? first : last;
                case "getMoreResults": return index.incrementAndGet() == 2;
                case "getUpdateCount": return index.get() == 1 ? 7 : -1;
                default: return defaultValue(method.getReturnType());
            }
        });
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if (method.getName().equals("createStatement")) return statement;
            if (method.getName().equals("getAutoCommit")) return true;
            if (method.getName().equals("commit") || method.getName().equals("rollback")) {
                throw new AssertionError("Auto-commit query must not commit/rollback implicitly");
            }
            return defaultValue(method.getReturnType());
        }));

        List<com.dbx.agent.QueryResult> results = agent.executeQueryResults(
            "SELECT 101; UPDATE t SET n=7; SELECT 303", null, new com.dbx.agent.ExecuteQueryOptions(1, null, 5));
        Assertions.assertEquals(1, executions.get());
        Assertions.assertEquals(3, results.size());
        Assertions.assertEquals(101, results.get(0).getRows().get(0).get(0));
        Assertions.assertTrue(results.get(0).getTruncated());
        Assertions.assertEquals(2, drained.get());
        Assertions.assertEquals(7, results.get(1).getAffected_rows());
        Assertions.assertEquals(303, results.get(2).getRows().get(0).get(0));
        Assertions.assertTrue(agent.permitsAutomaticReconnect());
    }

    @Test
    void autoCommitBatchPropagatesErrorsAfterTheFirstResult() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        java.util.concurrent.atomic.AtomicInteger executions = new java.util.concurrent.atomic.AtomicInteger();
        java.sql.Statement statement = proxy(java.sql.Statement.class, (method, args) -> {
            switch (method.getName()) {
                case "execute": executions.incrementAndGet(); return true;
                case "getResultSet": return autoCommitRows(new java.util.concurrent.atomic.AtomicInteger(), 101);
                case "getMoreResults": throw new SQLException("late batch error");
                default: return defaultValue(method.getReturnType());
            }
        });
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            if (method.getName().equals("createStatement")) return statement;
            if (method.getName().equals("getAutoCommit")) return true;
            return defaultValue(method.getReturnType());
        }));
        RuntimeException error = Assertions.assertThrows(RuntimeException.class, () -> agent.executeQueryResults(
            "SELECT 101; RAISERROR('late batch error',16,1)", null, new com.dbx.agent.ExecuteQueryOptions(1, null, 5)));
        Assertions.assertTrue(error.getMessage().contains("late batch error"));
        Assertions.assertEquals(1, executions.get());
    }

    private static ResultSet autoCommitRows(java.util.concurrent.atomic.AtomicInteger drained, int... values) {
        java.sql.ResultSetMetaData metadata = proxy(java.sql.ResultSetMetaData.class, (method, args) -> {
            switch (method.getName()) {
                case "getColumnCount": return 1;
                case "getColumnLabel": return "n";
                case "getColumnType": return Types.INTEGER;
                case "getColumnTypeName": return "int";
                default: return defaultValue(method.getReturnType());
            }
        });
        java.util.concurrent.atomic.AtomicInteger row = new java.util.concurrent.atomic.AtomicInteger(-1);
        return proxy(ResultSet.class, (method, args) -> {
            switch (method.getName()) {
                case "next": if (row.incrementAndGet() >= values.length) return false; drained.incrementAndGet(); return true;
                case "getMetaData": return metadata;
                case "getObject":
                case "getInt": return values[row.get()];
                default: return defaultValue(method.getReturnType());
            }
        });
    }

    private static final class ManualFixture {
        final SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        final java.util.concurrent.atomic.AtomicInteger count = new java.util.concurrent.atomic.AtomicInteger();
        final java.util.concurrent.atomic.AtomicInteger begins = new java.util.concurrent.atomic.AtomicInteger();
        final java.util.concurrent.atomic.AtomicInteger rollbacks = new java.util.concurrent.atomic.AtomicInteger();
        final java.util.concurrent.atomic.AtomicBoolean automatic = new java.util.concurrent.atomic.AtomicBoolean(true);
        ManualFixture() {
            DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) ->
                method.getName().equals("supportsTransactions") ? true : defaultValue(method.getReturnType()));
            TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
                switch (method.getName()) {
                    case "getMetaData": return metadata;
                    case "getAutoCommit": return automatic.get();
                    case "setAutoCommit": automatic.set((boolean) args[0]); return null;
                    case "rollback": rollbacks.incrementAndGet(); count.set(0); return null;
                    case "createStatement":
                        return proxy(java.sql.Statement.class, (stmtMethod, stmtArgs) -> {
                            switch (stmtMethod.getName()) {
                                case "executeQuery":
                                    java.util.concurrent.atomic.AtomicBoolean first = new java.util.concurrent.atomic.AtomicBoolean(true);
                                    return proxy(ResultSet.class, (rowMethod, rowArgs) -> {
                                        if (rowMethod.getName().equals("next")) return first.getAndSet(false);
                                        if (rowMethod.getName().equals("getInt")) return count.get();
                                        return defaultValue(rowMethod.getReturnType());
                                    });
                                case "execute":
                                    String sql = (String) stmtArgs[0];
                                    if (sql.contains("BEGIN TRANSACTION")) { begins.incrementAndGet(); count.set(1); }
                                    if (sql.contains("HIDDEN_COMMIT_ERROR")) { count.set(0); throw new SQLException("failure after hidden commit"); }
                                    return false;
                                case "getUpdateCount": return -1;
                                default: return defaultValue(stmtMethod.getReturnType());
                            }
                        });
                    default: return defaultValue(method.getReturnType());
                }
            }));
            agent.beginManualTransaction(null);
        }
    }

    @Test
    void lazyJdbcBeginOpensOnePhysicalTransactionBeforePrintAndReadOnlyExec() {
        ManualFixture fixture = new ManualFixture();
        Assertions.assertEquals(0, fixture.count.get());
        fixture.agent.executeQueryResults("PRINT 'hello'", null, new com.dbx.agent.ExecuteQueryOptions(1, null, 5));
        fixture.agent.executeQueryResults("EXEC('SELECT 1')", null, new com.dbx.agent.ExecuteQueryOptions(1, null, 5));
        Assertions.assertEquals(1, fixture.begins.get());
        Assertions.assertEquals(1, fixture.count.get());
        Assertions.assertFalse(fixture.agent.permitsAutomaticReconnect());
        fixture.agent.rollbackManualTransaction();
        Assertions.assertEquals(1, fixture.rollbacks.get());
    }

    @Test
    void hiddenCommitFollowedByErrorCannotBeReportedAsSuccessfulRollback() {
        ManualFixture fixture = new ManualFixture();
        Assertions.assertThrows(RuntimeException.class, () -> fixture.agent.executeQueryResults(
            "HIDDEN_COMMIT_ERROR", null, new com.dbx.agent.ExecuteQueryOptions(1, null, 5)));
        Assertions.assertEquals(0, fixture.count.get());
        Assertions.assertThrows(IllegalStateException.class, () -> fixture.agent.rollbackManualTransaction());
        Assertions.assertEquals(0, fixture.rollbacks.get());
        Assertions.assertFalse(fixture.agent.permitsAutomaticReconnect());
    }

    @Test
    void manualSessionDisablesReconnectAndCommitAckDoesNotDependOnAutocommitCleanup() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        java.util.concurrent.atomic.AtomicBoolean automatic = new java.util.concurrent.atomic.AtomicBoolean(true);
        java.util.concurrent.atomic.AtomicInteger commits = new java.util.concurrent.atomic.AtomicInteger();
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            if (method.getName().equals("supportsTransactions")) return true;
            return defaultValue(method.getReturnType());
        });
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) -> {
            switch (method.getName()) {
                case "getMetaData": return metadata;
                case "getAutoCommit": return automatic.get();
                case "setAutoCommit":
                    if ((boolean) args[0]) throw new SQLException("cleanup failed");
                    automatic.set(false); return null;
                case "commit": commits.incrementAndGet(); return null;
                default: return defaultValue(method.getReturnType());
            }
        }));
        Assertions.assertTrue(agent.permitsAutomaticReconnect());
        Assertions.assertEquals(true, agent.beginManualTransaction(null).get("manualTransactionBatch"));
        Assertions.assertFalse(agent.permitsAutomaticReconnect());
        Assertions.assertEquals(true, agent.commitManualTransaction().get("ok"));
        Assertions.assertEquals(1, commits.get());
        Assertions.assertFalse(agent.permitsAutomaticReconnect());
        agent.disconnect();
        Assertions.assertTrue(agent.permitsAutomaticReconnect());
    }

    @Test
    void metadataUnsupportedRejectsBeforeChangingAutocommitButUnavailableMetadataUsesActualBegin() {
        SqlServerLegacyAgent unsupported = new SqlServerLegacyAgent();
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> defaultValue(method.getReturnType()));
        TestSupport.setPrivateConnection(unsupported, proxy(Connection.class, (method, args) -> {
            if (method.getName().equals("getMetaData")) return metadata;
            if (method.getName().equals("setAutoCommit")) throw new AssertionError("Unsupported BEGIN must not change the connection");
            return defaultValue(method.getReturnType());
        }));
        Assertions.assertThrows(IllegalStateException.class, () -> unsupported.beginManualTransaction(null));
        SqlServerLegacyAgent unavailable = new SqlServerLegacyAgent();
        java.util.concurrent.atomic.AtomicBoolean automatic = new java.util.concurrent.atomic.AtomicBoolean(true);
        TestSupport.setPrivateConnection(unavailable, proxy(Connection.class, (method, args) -> {
            switch (method.getName()) {
                case "getMetaData": throw new SQLException("metadata unavailable");
                case "getAutoCommit": return automatic.get();
                case "setAutoCommit": automatic.set((boolean) args[0]); return null;
                default: return defaultValue(method.getReturnType());
            }
        }));
        Assertions.assertEquals(true, unavailable.beginManualTransaction(null).get("ok"));
        Assertions.assertFalse(automatic.get());
    }

    @Test
    void sqlServer2000PreloginFailuresTriggerTheOldDriverFallback() {
        // Real mssql-jdbc prelogin rejection for SQL Server 2000.
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("SQL Server version 8 is not supported by this driver.")
        ));
        // Older driver wordings name the supported floor instead
        // (mssql-jdbc R_notSQLServer family).
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("This version of the driver can be used only with SQL Server 2005 or later.")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("该驱动程序只能与 SQL Server 2005 或更高版本一起使用。")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("该驱动程序不支持 SQL Server 8 版")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("The driver does not support SQL Server 8")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("Connection failed", new SocketException("Connection reset"))
        ));
        SQLException chained = new SQLException("Connection failed");
        chained.setNextException(new SQLException("驱动程序收到意外的登录前响应。"));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(chained));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("TLS handshake failed")
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("Login failed for user 'sa'")
        ));
    }

    @Test
    void traditionalChineseSqlServer8RejectionsTriggerTheOldDriverFallback() {
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("此驅動程式不支援 SQL Server 版本 8。")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("此驅動程式不支援 SQL Server 8 版。")
        ));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("此驅動程式不支援 SQL Server 版本 8.0。")
        ));

        SQLException chained = new SQLException("連線失敗");
        chained.setNextException(new SQLException("此驅動程式不支援 SQL Server 版本 8。"));
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(chained));

        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("登入失敗：SQL Server 版本 8 的使用者 'sa' 無法登入。")
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("TLS 交握失敗：此驅動程式不支援 TLSv1。")
        ));
    }

    @Test
    void tlsTimeoutLoginAndTunnelResetsDoNotTriggerJtdsFallback() {
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException(
                "The driver could not establish a secure connection to SQL Server by using Secure Sockets Layer (SSL) encryption. Error: \"Connection reset\".",
                new SSLException("Connection reset", new SocketException("Connection reset"))
            )
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException(
                "The driver could not establish a secure connection to SQL Server by using Secure Sockets Layer (SSL) encryption. Error: \"An existing connection was forcibly closed by the remote host\"."
            )
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException(
                "驱动程序无法通过使用安全套接字层(SSL)加密与 SQL Server 建立安全连接。错误:“Connection reset”。",
                new SocketException("Connection reset")
            )
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException(
                "驅動程式無法使用安全通訊端層 (SSL) 加密與 SQL Server 建立安全連線。錯誤: \"Connection reset\"。"
            )
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("Connection reset while waiting for server", new SocketTimeoutException("Read timed out"))
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("Login failed for user 'sa'", new SocketException("Connection reset"))
        ));
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("Failed to open HTTP tunnel script session: HTTP 502 Bad Gateway", new SocketException("Connection reset"))
        ));
        // Words merely containing "ssl" as an internal substring must not block a genuine prelogin reset.
        Assertions.assertTrue(SqlServerLegacyAgent.shouldFallbackToJtds(
            new SQLException("classloader initialized; Connection reset")
        ));
        // Cyclic nextException chains terminate cleanly.
        SQLException a = new SQLException("outer error");
        SQLException b = new SQLException("inner error");
        a.setNextException(b);
        b.setNextException(a);
        Assertions.assertFalse(SqlServerLegacyAgent.shouldFallbackToJtds(a));
    }

    @Test
    void combineFallbackFailurePreservesPrimaryErrorAndConfiguredTlsProtocol() {
        SQLException primary = new SQLException("The TCP/IP connection to 127.0.0.1 failed: Connection reset", "08S01", 0);
        SQLException fallback = new SQLException("Network error IOException: Connection reset", "08S01", 0);
        ConnectParams disabledEncrypt = new ConnectParams(
            "127.0.0.1",
            14330,
            "appdb",
            "sa",
            "secret",
            "encrypt=false",
            "",
            false
        );

        SQLException combined = SqlServerLegacyAgent.combineFallbackFailure(primary, fallback, disabledEncrypt);

        Assertions.assertTrue(combined.getMessage().contains("The TCP/IP connection to 127.0.0.1 failed: Connection reset"));
        Assertions.assertTrue(combined.getMessage().contains("SQL Server 2000 fallback (jTDS 1.3.1) also failed: Network error IOException: Connection reset"));
        Assertions.assertTrue(combined.getMessage().contains("sslProtocol=disabled"));
        Assertions.assertSame(primary, combined.getCause().getCause());

        ConnectParams tls12 = new ConnectParams(
            "db.example.com",
            1433,
            "appdb",
            "sa",
            "secret",
            "sslProtocol=TLSv1.2",
            "",
            false
        );
        SQLException combinedTls12 = SqlServerLegacyAgent.combineFallbackFailure(primary, fallback, tls12);
        Assertions.assertTrue(combinedTls12.getMessage().contains("sslProtocol=TLSv1.2"));
    }

    @Test
    void jtdsUrlUsesLegacySqlServerSyntax() {
        ConnectParams params = new ConnectParams(
            "db.example.com",
            1433,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx;encrypt=true;sslProtocol=TLSv1",
            "",
            false
        );

        Assertions.assertEquals(
            "jdbc:jtds:sqlserver://db.example.com:1433/appdb;appName=dbx",
            SqlServerLegacyAgent.jtdsUrl(params)
        );
    }

    @Test
    void jtdsUrlPreservesExplicitPortForNamedInstance() {
        ConnectParams params = new ConnectParams(
            "db.example.com\\MSSQLSERVER",
            11433,
            "appdb",
            "sa",
            "secret",
            "",
            "",
            false
        );
        params.setPort_explicit(true);

        Assertions.assertEquals(
            "jdbc:jtds:sqlserver://db.example.com:11433/appdb",
            SqlServerLegacyAgent.jtdsUrl(params)
        );
    }

    @Test
    void metadataSchemaKeepsExplicitSchemaAndResolvesDefault() {
        Assertions.assertEquals("sales", SqlServerLegacyAgent.normalizeMetadataSchema("sales", "dbo"));
        Assertions.assertEquals("tenant_owner", SqlServerLegacyAgent.normalizeMetadataSchema("", "tenant_owner"));
        Assertions.assertEquals("dbo", SqlServerLegacyAgent.normalizeMetadataSchema(null, "  "));
        String unqualifiedSchemaSql = SqlServerLegacyAgent.unqualifiedObjectSchemaSql();
        // SQL Server 2005 has no OBJECT_SCHEMA_NAME; the lookup has to stay on
        // 2005 catalogs (sys.objects/sys.schemas) and 2005 syntax (TOP, no OFFSET).
        Assertions.assertFalse(unqualifiedSchemaSql.contains("OBJECT_SCHEMA_NAME"));
        Assertions.assertFalse(unqualifiedSchemaSql.contains("OFFSET"));
        Assertions.assertEquals(
            "SELECT COALESCE((SELECT TOP 1 s.name FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id "
                + "WHERE o.name = ? AND o.type IN ('U', 'V') "
                + "ORDER BY CASE WHEN s.name = SCHEMA_NAME() THEN 0 WHEN s.name = N'dbo' THEN 1 ELSE 2 END, s.name"
                + "), NULLIF(SCHEMA_NAME(), N''), N'dbo') AS schema_name",
            unqualifiedSchemaSql
        );
        Assertions.assertEquals(
            "SELECT TOP 1 u.name AS schema_name FROM sysobjects o JOIN sysusers u ON o.uid = u.uid "
                + "WHERE o.name = ? AND o.xtype IN ('U', 'V', 'P', 'FN', 'IF', 'TF') "
                + "ORDER BY CASE WHEN u.name = 'dbo' THEN 0 ELSE 1 END, u.name",
            SqlServerLegacyAgent.sqlServer2000ObjectSchemaSql()
        );
    }

    @Test
    void sqlServer2000ObjectSourceReadsOrderedProcedureChunks() {
        Assertions.assertEquals(
            "SELECT c.text AS source_text FROM syscomments c JOIN sysobjects o ON c.id = o.id "
                + "JOIN sysusers u ON o.uid = u.uid WHERE u.name = ? AND o.name = ? AND o.xtype = ? "
                + "ORDER BY c.colid",
            SqlServerLegacyAgent.sqlServer2000ObjectSourceSql()
        );
    }

    /**
     * The object browser asks for object source with the object's kind, so a
     * view must map to sysobjects.xtype 'V' (and a trigger to 'TR') instead of
     * being rejected as an unsupported object type (#10162).
     */
    @Test
    void sqlServer2000ObjectSourceResolvesViewsAndTriggers() {
        List<String> boundXtypes = new java.util.ArrayList<>();
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, objectSourceConnection(boundXtypes));
        setSqlServer2000Mode(agent, true);

        ObjectSource view = agent.getObjectSource("dbo", "V_ORDERS", "VIEW");
        ObjectSource trigger = agent.getObjectSource("dbo", "TR_ORDERS", "TRIGGER");
        ObjectSource procedure = agent.getObjectSource("dbo", "P_ORDERS", "PROCEDURE");

        Assertions.assertEquals(List.of("V", "TR", "P"), boundXtypes);
        Assertions.assertEquals("CREATE VIEW dbo.V_ORDERS AS SELECT 1", view.getSource());
        Assertions.assertEquals("VIEW", view.getObject_type());
        Assertions.assertEquals("dbo", view.getSchema());
        // Legacy catalogs stay read-only in the editor.
        Assertions.assertFalse(view.isEditable());
        Assertions.assertEquals("CREATE VIEW dbo.V_ORDERS AS SELECT 1", trigger.getSource());
        Assertions.assertEquals("CREATE VIEW dbo.V_ORDERS AS SELECT 1", procedure.getSource());
    }

    @Test
    void sqlServer2000ObjectSourceStillRejectsKindsWithoutAnXtype() {
        List<String> boundXtypes = new java.util.ArrayList<>();
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, objectSourceConnection(boundXtypes));
        setSqlServer2000Mode(agent, true);

        IllegalArgumentException error = Assertions.assertThrows(
            IllegalArgumentException.class,
            () -> agent.getObjectSource("dbo", "PKG_ORDERS", "PACKAGE")
        );

        Assertions.assertEquals("Unsupported object type: PACKAGE", error.getMessage());
        Assertions.assertTrue(boundXtypes.isEmpty());
    }

    @Test
    void sqlServer2000ColumnCommentsEnrichJdbcColumnRemarks() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, sqlServer2000CommentConnection(
            Arrays.asList(
                Arrays.asList("ID", "Primary identifier", "MS_Description"),
                Arrays.asList("NAME", "Custom label", "CUSTOM_PROP"),
                Arrays.asList("NAME", "Display name", "MS_Description")
            ),
            null,
            null
        ));
        setSqlServer2000Mode(agent, true);

        List<ColumnInfo> columns = agent.getColumns("dbo", "USERS");

        Assertions.assertEquals(List.of("ID", "NAME", "CREATED_AT"), columns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertEquals("Primary identifier", columns.get(0).getComment());
        // MS_Description outranks other extended properties on the same column.
        Assertions.assertEquals("Display name", columns.get(1).getComment());
        // Columns without an extended property keep their JDBC remark untouched.
        Assertions.assertEquals("JDBC remark", columns.get(2).getComment());
        Assertions.assertTrue(columns.get(0).getIs_nullable());
        Assertions.assertFalse(columns.get(2).getIs_nullable());
        Assertions.assertEquals("getdate()", columns.get(2).getColumn_default());
    }

    @Test
    void sqlServer2000ColumnCommentsFallBackToCompatibilityFunction() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, sqlServer2000CommentConnection(
            null,
            Arrays.asList(
                Arrays.asList("NAME", "Display name from extended property", "MS_Description")
            ),
            null
        ));
        setSqlServer2000Mode(agent, true);

        List<ColumnInfo> columns = agent.getColumns("dbo", "USERS");

        // The sysproperties query is unavailable on this legacy catalog, so the
        // fn_listextendedproperty compatibility function supplies the comment.
        Assertions.assertEquals("Display name from extended property", columns.get(1).getComment());
        Assertions.assertNull(columns.get(0).getComment());
        Assertions.assertEquals("JDBC remark", columns.get(2).getComment());
    }

    @Test
    void modernSqlServerColumnCommentsComeFromExtendedProperties() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, sqlServer2000CommentConnection(
            null,
            Arrays.asList(
                Arrays.asList("NAME", "Display name", "MS_Description")
            ),
            null
        ));
        setSqlServer2000Mode(agent, false);

        List<ColumnInfo> columns = agent.getColumns("dbo", "USERS");

        // mssql-jdbc reports NULL REMARKS for every SQL Server column, so the
        // MS_Description written by the structure editor must be merged in.
        Assertions.assertEquals("Display name", columns.get(1).getComment());
        Assertions.assertNull(columns.get(0).getComment());
        Assertions.assertEquals("JDBC remark", columns.get(2).getComment());
    }

    @Test
    void sqlServer2000ColumnCommentsFailSoftWhenCatalogThrowsRuntimeError() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        TestSupport.setPrivateConnection(agent, sqlServer2000CommentConnection(
            null,
            null,
            new IllegalStateException("legacy catalog proxy failed")
        ));
        setSqlServer2000Mode(agent, true);

        // Comments are optional enrichment: a runtime failure inside the legacy
        // catalog must degrade to comment-less columns instead of failing the
        // whole column listing.
        List<ColumnInfo> columns = agent.getColumns("dbo", "USERS");

        Assertions.assertEquals(List.of("ID", "NAME", "CREATED_AT"), columns.stream().map(ColumnInfo::getName).toList());
        Assertions.assertNull(columns.get(0).getComment());
        Assertions.assertNull(columns.get(1).getComment());
        Assertions.assertEquals("JDBC remark", columns.get(2).getComment());
    }

    @Test
    void sqlServer2000ColumnCommentsMergeWithoutDiscardingJdbcMetadata() {
        ColumnInfo id = new ColumnInfo("ID", "int", false, null, true);
        ColumnInfo name = new ColumnInfo("NAME", "varchar", true, null, false);
        ColumnInfo untouched = new ColumnInfo("CREATED_AT", "datetime", false, "getdate()", false);
        untouched.setComment("JDBC remark");
        List<ColumnInfo> columns = List.of(id, name, untouched);
        Map<String, String> comments = new LinkedHashMap<>();
        comments.put("ID", "Primary identifier");
        comments.put("NAME", "Display name");

        List<ColumnInfo> merged = SqlServerLegacyAgent.mergeSqlServer2000ColumnComments(columns, comments);

        Assertions.assertSame(columns, merged);
        Assertions.assertEquals("Primary identifier", id.getComment());
        Assertions.assertEquals("Display name", name.getComment());
        Assertions.assertEquals("JDBC remark", untouched.getComment());
        Assertions.assertTrue(id.getIs_primary_key());
        Assertions.assertEquals("getdate()", untouched.getColumn_default());

        comments.clear();
        comments.put("name", "Case-insensitive match");
        SqlServerLegacyAgent.mergeSqlServer2000ColumnComments(columns, comments);
        Assertions.assertEquals("Case-insensitive match", name.getComment());
    }

    @Test
    void constructorRelaxesLegacyTlsPolicyBeforeDriverLoading() {
        String key = "jdk.tls.disabledAlgorithms";
        String original = Security.getProperty(key);
        try {
            Security.setProperty(
                key,
                "TLSv1, TLSv1.1, TLS_RSA_*, rsa_pkcs1_sha1 usage HandshakeSignature, 3DES_EDE_CBC, EC keySize < 224"
            );

            new SqlServerLegacyAgent();

            Assertions.assertEquals("EC keySize < 224", Security.getProperty(key));
            String diagnostics = SqlServerLegacyAgent.legacyTlsDiagnostics();
            Assertions.assertTrue(diagnostics.contains("sslProtocol=TLSv1"));
            Assertions.assertTrue(diagnostics.contains("tlsV1Disabled=false"));
            Assertions.assertTrue(diagnostics.contains("tlsRsaDisabled=false"));
            Assertions.assertTrue(diagnostics.contains("rsaPkcs1Sha1HandshakeDisabled=false"));
            Assertions.assertTrue(diagnostics.contains("3desDisabled=false"));
            Assertions.assertTrue(diagnostics.contains("rc4Disabled=false"));
        } finally {
            Security.setProperty(key, original == null ? "" : original);
        }
    }

    @Test
    void usesSelectOneForLegacyConnectionValidation() {
        Assertions.assertEquals("SELECT 1", new SqlServerLegacyAgent().connectionValidationQuery());
    }

    @Test
    void doesNotShareJdbcConnectionsAcrossLegacyAgentSessions() {
        Assertions.assertFalse(new SqlServerLegacyAgent().supportsConnectionPooling());
    }

    @Test
    void sqlServer2000AllNulCharacterPaddingBecomesEmptyString() {
        Assertions.assertEquals(
            "",
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue("\0".repeat(20), Types.VARCHAR, true)
        );
        Assertions.assertEquals(
            "",
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue("", Types.VARCHAR, true)
        );
    }

    @Test
    void sqlServer2000NulNormalizationPreservesNullMixedTextAndOtherModes() {
        Assertions.assertNull(
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue(null, Types.VARCHAR, true)
        );
        Assertions.assertEquals(
            "A\0B",
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue("A\0B", Types.VARCHAR, true)
        );
        Assertions.assertEquals(
            "\0\0",
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue("\0\0", Types.VARBINARY, true)
        );
        Assertions.assertEquals(
            "\0\0",
            SqlServerLegacyAgent.normalizeSqlServer2000ResultValue("\0\0", Types.VARCHAR, false)
        );
    }

    @Test
    void connectionErrorsPreserveDetailsAndIncludeRuntimeDiagnostics() {
        SQLException original = new SQLException("TLS handshake failed", "08001", 1234);

        SQLException error = SqlServerLegacyAgent.withLegacyTlsDiagnostics(original);

        Assertions.assertEquals("08001", error.getSQLState());
        Assertions.assertEquals(1234, error.getErrorCode());
        Assertions.assertSame(original, error.getCause());
        Assertions.assertTrue(error.getMessage().contains("TLS handshake failed"));
        Assertions.assertTrue(error.getMessage().contains("DBX SQL Server legacy TLS diagnostics:"));
    }

    @Test
    void legacyTlsUrlHonorsDisabledEncryptionAndSkipsSslProtocol() {
        ConnectParams params = new ConnectParams(
            "db.example.com",
            14330,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx;sqlserverEncryption=disabled;encrypt=false;trustServerCertificate=false;sslProtocol=TLSv1.2",
            "",
            false
        );

        Assertions.assertEquals(
            "jdbc:sqlserver://db.example.com:14330;databaseName=appdb;applicationName=dbx;encrypt=false;trustServerCertificate=true",
            SqlServerLegacyAgent.legacyTlsUrl(params)
        );
    }

    @Test
    void legacyTlsUrlRejectsUnsupportedEncryptValueInsteadOfSilentDefault() {
        ConnectParams params = new ConnectParams(
            "db.example.com",
            14330,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx;encrypt=strict",
            "",
            false
        );

        IllegalArgumentException error = Assertions.assertThrows(
            IllegalArgumentException.class,
            () -> SqlServerLegacyAgent.legacyTlsUrl(params)
        );
        Assertions.assertTrue(error.getMessage().contains("Unsupported SQL Server encrypt value 'strict'"));
    }

    @Test
    void legacyTlsUrlKeepsNamedInstanceWithoutPort() {
        ConnectParams params = new ConnectParams(
            "db.example.com\\SQLEXPRESS",
            1433,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx",
            "",
            false
        );

        Assertions.assertEquals(
            "jdbc:sqlserver://db.example.com\\SQLEXPRESS;databaseName=appdb;applicationName=dbx;encrypt=true;trustServerCertificate=true;sslProtocol=TLSv1",
            SqlServerLegacyAgent.legacyTlsUrl(params)
        );
    }

    @Test
    void legacyTlsUrlUsesExplicitPortInsteadOfNamedInstanceResolution() {
        ConnectParams params = new ConnectParams(
            "db.example.com\\SQLEXPRESS",
            40030,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx",
            "",
            false
        );

        Assertions.assertEquals(
            "jdbc:sqlserver://db.example.com:40030;databaseName=appdb;applicationName=dbx;encrypt=true;trustServerCertificate=true;sslProtocol=TLSv1",
            SqlServerLegacyAgent.legacyTlsUrl(params)
        );
    }

    @Test
    void legacyTlsUrlUsesExplicitDefaultPortInsteadOfNamedInstanceResolution() {
        ConnectParams params = new ConnectParams(
            "db.example.com\\SQLEXPRESS",
            1433,
            "appdb",
            "sa",
            "secret",
            "applicationName=dbx",
            "",
            false
        );
        params.setPort_explicit(true);

        Assertions.assertEquals(
            "jdbc:sqlserver://db.example.com:1433;databaseName=appdb;applicationName=dbx;encrypt=true;trustServerCertificate=true;sslProtocol=TLSv1",
            SqlServerLegacyAgent.legacyTlsUrl(params)
        );
    }

    @Test
    void legacyTlsUrlNormalizesExplicitConnectionString() {
        ConnectParams params = new ConnectParams(
            "ignored",
            0,
            "",
            "sa",
            "secret",
            "applicationName=dbx",
            "jdbc:sqlserver://db.example.com:1433;encrypt=false;databaseName=custom;trustServerCertificate=false;sslProtocol=TLSv1.2;",
            false
        );

        Assertions.assertEquals(
            "jdbc:sqlserver://db.example.com:1433;databaseName=custom;applicationName=dbx;encrypt=false;trustServerCertificate=true",
            SqlServerLegacyAgent.legacyTlsUrl(params)
        );
    }

    @Test
    void legacyTlsUrlParametersOverrideUrlProtocolCaseInsensitively() {
        ConnectParams params = new ConnectParams("ignored", 0, "", "sa", "secret",
            "SSLPROTOCOL=tlsv1.2", "jdbc:sqlserver://db.example.com:1433;sslProtocol=TLSv1", false);
        Assertions.assertEquals("jdbc:sqlserver://db.example.com:1433;encrypt=true;trustServerCertificate=true;sslProtocol=TLSv1.2",
            SqlServerLegacyAgent.legacyTlsUrl(params));
    }

    @Test
    void legacyTlsUrlRejectsInvalidProtocolRatherThanSilentlyDowngrading() {
        ConnectParams params = new ConnectParams("db.example.com", 1433, "", "sa", "secret",
            "sslProtocol=not-a-protocol", "", false);
        Assertions.assertThrows(IllegalArgumentException.class, () -> SqlServerLegacyAgent.legacyTlsUrl(params));
    }
    @Test
    void legacyTlsUrlSupportsDriverTlsV13() {
        ConnectParams params = new ConnectParams("db.example.com", 1433, "", "sa", "secret",
            "sslProtocol=tlsv1.3", "", false);
        Assertions.assertTrue(SqlServerLegacyAgent.legacyTlsUrl(params).endsWith(";sslProtocol=TLSv1.3"));
    }

    @Test
    void legacyTlsUrlPreservesBracedValuesAndIgnoresEmbeddedProtocolProperties() {
        ConnectParams params = new ConnectParams("ignored", 0, "", "sa", "secret", "",
            "jdbc:sqlserver://db.example.com:1433;applicationName={app;sslProtocol=invalid};sslProtocol={TLSv1.2}", false);
        Assertions.assertEquals("jdbc:sqlserver://db.example.com:1433;applicationName={app;sslProtocol=invalid};encrypt=true;trustServerCertificate=true;sslProtocol=TLSv1.2",
            SqlServerLegacyAgent.legacyTlsUrl(params));
        params.setConnection_string("jdbc:sqlserver://db.example.com:1433;applicationName={app}};sslProtocol=invalid}");
        Assertions.assertTrue(SqlServerLegacyAgent.legacyTlsUrl(params).endsWith(";sslProtocol=TLSv1"));
    }

    @Test
    void legacyTlsDiagnosticsReportsExplicitProtocol() {
        SQLException error = SqlServerLegacyAgent.withLegacyTlsDiagnostics(new SQLException("connection failed"), "13.2", "TLSv1.2");
        Assertions.assertTrue(error.getMessage().contains("sslProtocol=TLSv1.2"));
    }
    @Test
    void relaxedDisabledAlgorithmsRemovesOnlyLegacyTlsEntries() {
        String current =
            "SSLv3, TLSv1, TLSv1.1, DTLSv1.0, RC4, DES, MD5withRSA, TLS_RSA_*, "
                + "rsa_pkcs1_sha1 usage HandshakeSignature, ecdsa_sha1 usage HandshakeSignature, "
                + "dsa_sha1 usage HandshakeSignature, DH keySize < 1024, EC keySize < 224, "
                + "3DES_EDE_CBC, anon, NULL";

        Assertions.assertEquals(
            "SSLv3, ecdsa_sha1 usage HandshakeSignature, dsa_sha1 usage HandshakeSignature, "
                + "EC keySize < 224, anon, NULL",
            SqlServerLegacyAgent.relaxedDisabledAlgorithms(current)
        );
    }

    @Test
    void tableCommentQueryReadsSqlServerExtendedProperty() {
        String sql = SqlServerLegacyAgent.tableCommentSql();

        Assertions.assertTrue(sql.contains("sys.extended_properties"));
        Assertions.assertTrue(sql.contains("ep.minor_id = 0"));
        Assertions.assertTrue(sql.contains("ep.name = N'MS_Description'"));
        Assertions.assertTrue(sql.contains("s.name = ? AND t.name = ?"));
    }

    @Test
    void legacyTableCommentFallbackUsesTheCompatibilityFunction() {
        // #11606: sys.extended_properties is absent on SQL Server 2000, so the table comment
        // reader falls back to ::fn_listextendedproperty, which answers on every version.
        String sql = SqlServerLegacyAgent.sqlServer2000TableCommentSql();

        Assertions.assertTrue(sql.contains("fn_listextendedproperty"));
        Assertions.assertTrue(sql.contains("N'MS_Description'"));
        Assertions.assertTrue(sql.contains("N'TABLE'"));
    }

    @Test
    void columnCommentQueryReadsColumnExtendedPropertiesOnly() {
        String sql = SqlServerLegacyAgent.columnCommentsSql();

        Assertions.assertTrue(sql.contains("sys.extended_properties"));
        Assertions.assertTrue(sql.contains("ep.class = 1"), "index comments share major_id/minor_id with columns");
        Assertions.assertTrue(sql.contains("ep.minor_id = c.column_id"));
        Assertions.assertTrue(sql.contains("ep.name = N'MS_Description'"));
        Assertions.assertTrue(sql.contains("s.name = ? AND o.name = ?"));
    }

    @Test
    void tableCommentDdlUsesExtendedPropertyAndPreservesWhitespace() {
        String ddl = SqlServerLegacyAgent.appendTableCommentDdl(
            "CREATE TABLE [dbo].[Users] ([id] int);\n",
            "dbo",
            "Users",
            "  Owner's table  "
        );

        Assertions.assertTrue(ddl.contains("EXEC sys.sp_addextendedproperty"));
        Assertions.assertTrue(ddl.contains("@value=N'  Owner''s table  '"));
        Assertions.assertTrue(ddl.contains("@level0name=N'dbo'"));
        Assertions.assertTrue(ddl.contains("@level1name=N'Users'"));
    }

    @Test
    void tableCommentDdlIgnoresWhitespaceOnlyComment() {
        String baseDdl = "CREATE TABLE [dbo].[Users] ([id] int);\n";

        Assertions.assertEquals(
            baseDdl,
            SqlServerLegacyAgent.appendTableCommentDdl(baseDdl, "dbo", "Users", "   ")
        );
    }

    @Test
    void physicalConnectionRunsConnectionInitBatches() throws Exception {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        List<String> executed = new ArrayList<>();
        java.sql.Statement statement = proxy(java.sql.Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) {
                executed.add((String) args[0]);
                return true;
            }
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            return defaultValue(method.getReturnType());
        });
        ConnectParams params = new ConnectParams();
        params.setInit_batches(Arrays.asList("SET ARITHABORT ON;", "   ", "SET ANSI_NULLS ON;"));

        agent.afterPhysicalConnect(params, connection);

        Assertions.assertEquals(Arrays.asList("SET ARITHABORT ON;", "SET ANSI_NULLS ON;"), executed);
    }

    @Test
    void initBatchFailureFailsTheConnectionWithTheBatchPosition() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        java.sql.Statement statement = proxy(java.sql.Statement.class, (method, args) -> {
            if ("execute".equals(method.getName())) throw new SQLException("Incorrect syntax near 'ON'");
            return defaultValue(method.getReturnType());
        });
        Connection connection = proxy(Connection.class, (method, args) -> {
            if ("createStatement".equals(method.getName())) return statement;
            return defaultValue(method.getReturnType());
        });
        ConnectParams params = new ConnectParams();
        params.setInit_batches(Arrays.asList("SET ARITHABORT ON", "BROKEN"));

        SQLException error = Assertions.assertThrows(
            SQLException.class,
            () -> agent.afterPhysicalConnect(params, connection)
        );

        Assertions.assertEquals("Connection init script batch 1 failed: Incorrect syntax near 'ON'", error.getMessage());
    }

    /**
     * A connection shaped like a jTDS SQL Server 2000 session: the driver's own
     * JDBC metadata still reports the table columns, while column comments are
     * served by the legacy sysproperties catalog or, when that query fails, by
     * the fn_listextendedproperty compatibility function. Comment rows carry
     * (column_name, column_comment, property_name).
     */
    private static Connection sqlServer2000CommentConnection(
        List<List<Object>> primaryCommentRows,
        List<List<Object>> fallbackCommentRows,
        RuntimeException runtimeError
    ) {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            if ("getColumns".equals(method.getName())) {
                return metadataResultSet(Arrays.asList(
                    Arrays.asList("ID", "int", 1, null, null),
                    Arrays.asList("NAME", "varchar", 1, null, null),
                    Arrays.asList("CREATED_AT", "datetime", 0, "getdate()", "JDBC remark")
                ), JDBC_COLUMN_LABELS);
            }
            if ("getPrimaryKeys".equals(method.getName())) {
                return metadataResultSet(List.of(), JDBC_COLUMN_LABELS);
            }
            return defaultValue(method.getReturnType());
        });
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("getMetaData".equals(name)) {
                return metadata;
            }
            if ("prepareStatement".equals(name)) {
                String sql = (String) args[0];
                if (runtimeError != null) {
                    return failingStatement(runtimeError);
                }
                if (sql.toUpperCase(Locale.ROOT).contains("SYSPROPERTIES")) {
                    return primaryCommentRows == null
                        ? failingStatement(new SQLException("sysproperties catalog unavailable"))
                        : commentStatement(primaryCommentRows);
                }
                return commentStatement(fallbackCommentRows == null ? List.of() : fallbackCommentRows);
            }
            if ("close".equals(name) || "isClosed".equals(name)) {
                return "isClosed".equals(name) ? Boolean.FALSE : null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    /**
     * Connection whose object-source query returns the ordered syscomments
     * chunks and records the xtype the agent bound, so tests can assert the
     * sysobjects.xtype mapping without a live legacy server.
     */
    private static Connection objectSourceConnection(List<String> boundXtypes) {
        return proxy(Connection.class, (method, args) -> {
            if ("prepareStatement".equals(method.getName())) {
                return proxy(PreparedStatement.class, (statementMethod, statementArgs) -> {
                    String name = statementMethod.getName();
                    if ("setString".equals(name) && statementArgs != null && Integer.valueOf(3).equals(statementArgs[0])) {
                        boundXtypes.add((String) statementArgs[1]);
                        return null;
                    }
                    if ("executeQuery".equals(name)) {
                        return metadataResultSet(
                            Arrays.asList(
                                Arrays.asList("CREATE VIEW dbo.V_ORDERS AS "),
                                Arrays.asList("SELECT 1")
                            ),
                            Map.of("SOURCE_TEXT", 0)
                        );
                    }
                    if ("close".equals(name)) {
                        return null;
                    }
                    return defaultValue(statementMethod.getReturnType());
                });
            }
            if ("close".equals(method.getName()) || "isClosed".equals(method.getName())) {
                return "isClosed".equals(method.getName()) ? Boolean.FALSE : null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement commentStatement(List<List<Object>> rows) {
        return proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                return metadataResultSet(rows, COMMENT_LABELS);
            }
            if ("close".equals(method.getName()) || "setMaxRows".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static PreparedStatement failingStatement(Throwable error) {
        return proxy(PreparedStatement.class, (method, args) -> {
            if ("executeQuery".equals(method.getName())) {
                throw error;
            }
            if ("close".equals(method.getName()) || "setMaxRows".equals(method.getName())) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static final Map<String, Integer> JDBC_COLUMN_LABELS = Map.of(
        "COLUMN_NAME", 0,
        "TYPE_NAME", 1,
        "NULLABLE", 2,
        "COLUMN_DEF", 3,
        "REMARKS", 4
    );

    private static final Map<String, Integer> COMMENT_LABELS = Map.of(
        "COLUMN_NAME", 0,
        "COLUMN_COMMENT", 1,
        "PROPERTY_NAME", 2
    );

    private static ResultSet metadataResultSet(List<List<Object>> rows, Map<String, Integer> labels) {
        int[] index = {-1};
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] < rows.size();
            }
            if ("close".equals(name)) {
                return null;
            }
            if ("getString".equals(name) || "getInt".equals(name) || "getObject".equals(name)) {
                Integer position = args[0] instanceof String label ? labels.get(label.toUpperCase(Locale.ROOT)) : null;
                Object value = position == null || index[0] < 0 || index[0] >= rows.size()
                    ? null
                    : rows.get(index[0]).get(position);
                if ("getString".equals(name)) {
                    return value == null ? null : value.toString();
                }
                if ("getInt".equals(name)) {
                    return value instanceof Number number ? number.intValue() : 0;
                }
                return value;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static void setSqlServer2000Mode(SqlServerLegacyAgent agent, boolean value) {
        try {
            Field field = SqlServerLegacyAgent.class.getDeclaredField("sqlServer2000Mode");
            field.setAccessible(true);
            field.set(agent, value);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException("Unable to set SQL Server 2000 mode", e);
        }
    }

    @SuppressWarnings("unchecked")
    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                return handler.handle(method, args);
            }
        };
        return (T) Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler);
    }

    private static Object defaultValue(Class<?> type) {
        if (Boolean.TYPE.equals(type)) {
            return false;
        }
        if (Byte.TYPE.equals(type)) {
            return (byte) 0;
        }
        if (Short.TYPE.equals(type)) {
            return (short) 0;
        }
        if (Integer.TYPE.equals(type)) {
            return 0;
        }
        if (Long.TYPE.equals(type)) {
            return 0L;
        }
        if (Float.TYPE.equals(type)) {
            return 0f;
        }
        if (Double.TYPE.equals(type)) {
            return 0.0d;
        }
        if (Character.TYPE.equals(type)) {
            return '\0';
        }
        return null;
    }

    private interface MethodHandler {
        Object handle(Method method, Object[] args) throws Throwable;
    }

    @Test
    void listIndexesMarksPrimaryKeyByConstraintName() {
        SqlServerLegacyAgent agent = new SqlServerLegacyAgent();
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (method, args) -> {
            if ("getIndexInfo".equals(method.getName())) {
                return metadataResultSet(Arrays.asList(
                    Arrays.asList("PK__orders__3213E83F5A9632C8", "id"),
                    Arrays.asList("PK__orders__3213E83F5A9632C8", "tenant_id"),
                    Arrays.asList("IX_orders_name", "name")
                ), Map.of("INDEX_NAME", 0, "COLUMN_NAME", 1));
            }
            if ("getPrimaryKeys".equals(method.getName())) {
                return metadataResultSet(Arrays.asList(
                    Arrays.asList("PK__orders__3213E83F5A9632C8", "id"),
                    Arrays.asList("PK__orders__3213E83F5A9632C8", "tenant_id")
                ), Map.of("PK_NAME", 0, "COLUMN_NAME", 1));
            }
            return defaultValue(method.getReturnType());
        });
        TestSupport.setPrivateConnection(agent, proxy(Connection.class, (method, args) ->
            "getMetaData".equals(method.getName()) ? metadata : defaultValue(method.getReturnType())));

        List<IndexInfo> indexes = agent.listIndexes("dbo", "orders");

        List<IndexInfo> primary = indexes.stream().filter(IndexInfo::getIs_primary).toList();
        Assertions.assertEquals(1, primary.size(), indexes.toString());
        Assertions.assertEquals("PK__orders__3213E83F5A9632C8", primary.get(0).getName());
        Assertions.assertEquals(List.of("id", "tenant_id"), primary.get(0).getColumns());
    }
}

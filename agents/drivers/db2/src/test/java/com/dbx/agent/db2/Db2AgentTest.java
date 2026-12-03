package com.dbx.agent.db2;

import com.dbx.agent.AbstractJdbcAgent;
import com.dbx.agent.ColumnInfo;
import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.ObjectSource;
import com.dbx.agent.QueryResult;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.Blob;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class Db2AgentTest extends JdbcFakeExecutionBehaviorTest {
    @Override
    protected DatabaseAgent createAgent() {
        return new Db2Agent();
    }

    @Override
    protected String resultSetSql() {
        return "CALL ADMIN_CMD('list applications')";
    }

    @Test
    void buildsJdbcUrlWithDb2PropertySuffix() {
        ConnectParams params = new ConnectParams();
        params.setHost("db.example.com");
        params.setPort(50000);
        params.setDatabase("SAMPLE");
        params.setUrl_params("sslConnection=true");

        assertEquals("jdbc:db2://db.example.com:50000/SAMPLE:sslConnection=true;", Db2Agent.buildUrl(params));
    }

    @Test
    void formatsDecimalResultsWithoutExponentsOrPrecisionLoss() {
        Db2Agent agent = new Db2Agent();
        assertEquals("0.0000000000", agent.resultValue(decimalResult("0E-10"), 1, Types.DECIMAL));
        assertEquals("-0.0000000001", agent.resultValue(decimalResult("-1E-10"), 1, Types.NUMERIC));
        assertEquals("123456789012345678901.1234567890", agent.resultValue(
            decimalResult("123456789012345678901.1234567890"), 1, Types.DECIMAL));
        assertNull(agent.resultValue(decimalResult(null), 1, Types.DECIMAL));
    }

    private static ResultSet decimalResult(String text) {
        BigDecimal value = text == null ? null : new BigDecimal(text);
        return proxy(ResultSet.class, (method, args) -> switch (method.getName()) {
            case "getObject", "getBigDecimal" -> value;
            case "wasNull" -> value == null;
            default -> throw new AssertionError("Unexpected ResultSet method: " + method.getName());
        });
    }

    @Test
    void readsClobValuesAsTextInsteadOfVendorObjectNames() {
        Db2Agent agent = new Db2Agent();
        ResultSet resultSet = proxy(ResultSet.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getString".equals(method.getName())) {
                    return "long text value";
                }
                if ("wasNull".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });

        assertEquals("long text value", agent.resultValue(resultSet, 1, Types.CLOB));
    }

    @Test
    void readsBlobValuesAsHexInsteadOfVendorObjectNames() {
        Db2Agent agent = new Db2Agent();
        ResultSet resultSet = proxy(ResultSet.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("getBytes".equals(method.getName())) {
                    return new byte[] {(byte) 0x89, 0x50, 0x4e};
                }
                if ("wasNull".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });

        assertEquals("0x89504e", agent.resultValue(resultSet, 1, Types.BLOB));
        assertEquals("0x89504e", agent.resultValue(resultSet, 1, Types.BINARY));
        assertEquals("0x89504e", agent.resultValue(resultSet, 1, Types.VARBINARY));
        assertEquals("0x89504e", agent.resultValue(resultSet, 1, Types.LONGVARBINARY));
    }

    @Test
    void defersBlobMaterializationWithoutCallingGetBytes() {
        Db2Agent agent = new Db2Agent();
        AtomicInteger getBytesCalls = new AtomicInteger();
        Blob blob = proxy(Blob.class, (method, args) -> defaultValue(method.getReturnType()));
        ResultSet resultSet = proxy(ResultSet.class, (method, args) -> {
            if ("getBlob".equals(method.getName())) {
                return blob;
            }
            if ("getBytes".equals(method.getName())) {
                getBytesCalls.incrementAndGet();
                return new byte[] {1};
            }
            if ("wasNull".equals(method.getName())) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });

        assertEquals("<BLOB>", agent.deferredResultValue(resultSet, 1, Types.BLOB, "BLOB"));
        assertEquals(0, getBytesCalls.get());
    }

    @Test
    void addsHiddenMarkersForDeferredLobColumns() {
        QueryResult result = new QueryResult(
            Arrays.asList("MAFAPPDATAID", "APP", "DESCRIPTION"),
            Arrays.asList("BIGINT", "BLOB", "CLOB(1M)"),
            Arrays.asList(
                Arrays.asList(1, "<BLOB>", "<CLOB>"),
                Arrays.asList(2, null, null)
            ),
            0L,
            1L,
            false
        );

        Db2Agent.addDeferredLobMarkers(result);

        assertEquals(
            Arrays.asList("MAFAPPDATAID", "APP", "__DBX_LARGE_VALUE_BYTES_L_1", "DESCRIPTION", "__DBX_LARGE_VALUE_BYTES_C_2"),
            result.getColumns()
        );
        assertEquals(Arrays.asList("BIGINT", "BLOB", "VARCHAR", "CLOB(1M)", "VARCHAR"), result.getColumn_types());
        assertEquals(
            Arrays.asList(
                Arrays.asList(1, "<BLOB>", "D:1", "<CLOB>", "D:1"),
                Arrays.asList(2, null, null, null, null)
            ),
            result.getRows()
        );
    }

    @Test
    void listsAllCatalogSchemasWithoutOwnerTypeFiltering() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        TestSupport.setPrivateConnection(agent, connection(
            executedSql,
            rows(row("SCHEMANAME", "APP"), row("SCHEMANAME", "SZ"), row("SCHEMANAME", "TOOLS"))
        ));

        List<String> schemas = agent.listSchemas();

        assertEquals(Arrays.asList("APP", "SZ", "TOOLS"), schemas);
        assertEquals("SELECT SCHEMANAME FROM SYSCAT.SCHEMATA ORDER BY SCHEMANAME", executedSql.get());
        assertFalse(executedSql.get().contains("OWNERTYPE"));
    }

    @Test
    void constrainedTableMetadataUsesDb2CatalogPushdown() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listTables("APP", new MetadataListConstraints("ord", 25, 50, List.of("TABLE")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        assertTrue(sql.contains("FROM SYSCAT.TABLES"));
        assertTrue(sql.contains("TYPE IN (?)"));
        assertTrue(sql.contains("UPPER(TABNAME) LIKE ? ESCAPE '\\\\'"));
        assertTrue(sql.endsWith("OFFSET 50 ROWS FETCH NEXT 25 ROWS ONLY"));
        assertEquals(Arrays.asList("param:1=APP", "param:2=T", "param:3=%O%R%D%"), JdbcMetadataSqlFake.statements.subList(1, 4));
    }

    @Test
    void constrainedObjectMetadataUsesDb2CatalogPushdown() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listObjects("APP", new MetadataListConstraints("sync", 10, null, List.of("PROCEDURE")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        assertTrue(sql.contains("FROM SYSCAT.PROCEDURES"));
        assertTrue(sql.contains("ORDER BY CASE OBJECT_TYPE"));
        assertTrue(sql.endsWith("FETCH FIRST 10 ROWS ONLY"));
        assertEquals(Arrays.asList("param:1=APP", "param:2=%S%Y%N%C%"), JdbcMetadataSqlFake.statements.subList(1, 3));
    }

    @Test
    void constrainedTableMetadataPassesRemarks() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            row("TABNAME", "MY_TABLE", "TYPE", "T", "REMARKS", "Test table comment")
        ));

        List<TableInfo> tables = agent.listTables("APP",
            new MetadataListConstraints(null, 25, null, List.of("TABLE")));

        assertEquals(1, tables.size());
        assertEquals("MY_TABLE", tables.get(0).getName());
        assertEquals("TABLE", tables.get(0).getTable_type());
        assertEquals("Test table comment", tables.get(0).getComment());
    }

    @Test
    void constrainedObjectMetadataPassesRemarks() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            row("OBJECT_NAME", "MY_VIEW", "OBJECT_TYPE", "VIEW", "OBJECT_COMMENT", "Test view comment")
        ));

        List<ObjectInfo> objects = agent.listObjects("APP",
            new MetadataListConstraints("my", 10, null, List.of("VIEW")));

        assertEquals(1, objects.size());
        assertEquals("MY_VIEW", objects.get(0).getName());
        assertEquals("VIEW", objects.get(0).getObject_type());
        assertEquals("Test view comment", objects.get(0).getComment());
    }

    @Test
    void doesNotWeakenCharacterEncoding() throws Exception {
        Method buildProperties = AbstractJdbcAgent.class.getDeclaredMethod(
            "buildConnectionProperties", ConnectParams.class);
        buildProperties.setAccessible(true);
        Properties properties = (Properties) buildProperties.invoke(new Db2Agent(), new ConnectParams());

        assertNull(properties.getProperty("db2.jcc.charsetDecoderEncoder"));
        assertNull(System.getProperty("db2.jcc.charsetDecoderEncoder"));
    }

    @Test
    void tableListingKeepsRowsWhenCatalogCommentCannotBeDecoded() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnectionReturning(singleRowWithUndecodableColumn(
            3, row("TABNAME", "KMH2026_GRZCHXKH", "TYPE", "T", "REMARKS", "ignored"))));

        List<TableInfo> tables = agent.listTables("NRCBREPORT_WT");

        assertEquals(1, tables.size());
        assertEquals("KMH2026_GRZCHXKH", tables.get(0).getName());
        assertEquals("TABLE", tables.get(0).getTable_type());
        assertNull(tables.get(0).getComment());
    }

    @Test
    void constrainedTableListingKeepsRowsWhenCatalogCommentCannotBeDecoded() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnectionReturning(singleRowWithUndecodableColumn(
            3, row("TABNAME", "KMH2026_GRZCHXKH", "TYPE", "T", "REMARKS", "ignored"))));

        List<TableInfo> tables = agent.listTables("NRCBREPORT_WT",
            new MetadataListConstraints(null, 25, null, List.of("TABLE")));

        assertEquals(1, tables.size());
        assertEquals("KMH2026_GRZCHXKH", tables.get(0).getName());
        assertNull(tables.get(0).getComment());
    }

    @Test
    void constrainedObjectListingKeepsRowsWhenCatalogCommentCannotBeDecoded() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnectionReturning(singleRowWithUndecodableColumn(
            3, row("OBJECT_NAME", "KMH_VIEW", "OBJECT_TYPE", "VIEW", "OBJECT_COMMENT", "ignored"))));

        List<ObjectInfo> objects = agent.listObjects("NRCBREPORT_WT",
            new MetadataListConstraints(null, 10, null, List.of("VIEW")));

        assertEquals(1, objects.size());
        assertEquals("KMH_VIEW", objects.get(0).getName());
        assertNull(objects.get(0).getComment());
    }

    @Test
    void columnListingKeepsColumnsWhenCatalogCommentCannotBeDecoded() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            rows(),
            singleRowWithUndecodableColumn("REMARKS", row(
                "COLNAME", "KHXH",
                "TYPENAME", "VARCHAR",
                "NULLS", "Y",
                "DEFAULT", null,
                "LENGTH", 32,
                "SCALE", 0,
                "REMARKS", "ignored"))));

        List<ColumnInfo> columns = agent.getColumns("NRCBREPORT_WT", "KMH2026_GRZCHXKH");

        assertEquals(1, columns.size());
        assertEquals("KHXH", columns.get(0).getName());
        assertEquals("VARCHAR(32)", columns.get(0).getData_type());
        assertNull(columns.get(0).getComment());
    }

    @Test
    void tableListingPropagatesUnrelatedMetadataErrors() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnectionReturning(singleRowWithFailingColumn(
            3, -4476, row("TABNAME", "KMH2026_GRZCHXKH", "TYPE", "T", "REMARKS", "ignored"))));

        RuntimeException error = assertThrows(RuntimeException.class, () -> agent.listTables("NRCBREPORT_WT"));

        assertTrue(error.getCause() instanceof SQLException);
        assertEquals(-4476, ((SQLException) error.getCause()).getErrorCode());
    }

    @Test
    void viewObjectSourceReadsDefinitionFromSyscatViews() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            executedSql,
            row("TEXT", "CREATE VIEW APP.EMP_VIEW AS SELECT ID, NAME FROM APP.EMPLOYEE")
        ));

        ObjectSource source = agent.getObjectSource("APP", "EMP_VIEW", "VIEW");

        assertEquals("CREATE VIEW APP.EMP_VIEW AS SELECT ID, NAME FROM APP.EMPLOYEE", source.getSource());
        assertEquals("SELECT TEXT FROM SYSCAT.VIEWS WHERE VIEWSCHEMA = ? AND VIEWNAME = ?", executedSql.get());
    }

    @Test
    void routineObjectSourceStillReadsSyscatRoutines() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            executedSql,
            row("TEXT", "BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END")
        ));

        ObjectSource source = agent.getObjectSource("APP", "MY_PROC", "PROCEDURE");

        assertEquals("BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END", source.getSource());
        assertEquals("SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ?", executedSql.get());
    }

    private static Connection preparedConnectionReturning(ResultSet resultSet) {
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("prepareStatement".equals(method.getName())) {
                    return preparedStatementReturning(resultSet);
                }
                if ("isClosed".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection sequentialPreparedConnection(ResultSet... resultSets) {
        AtomicInteger nextStatement = new AtomicInteger();
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("prepareStatement".equals(method.getName())) {
                    int index = Math.min(nextStatement.getAndIncrement(), resultSets.length - 1);
                    return preparedStatementReturning(resultSets[index]);
                }
                if ("isClosed".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static PreparedStatement preparedStatementReturning(ResultSet resultSet) {
        return proxy(PreparedStatement.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("executeQuery".equals(name)) {
                    return resultSet;
                }
                if ("close".equals(name) || name.startsWith("set")) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet singleRowWithUndecodableColumn(Object failingColumn, Map<String, Object> row) {
        return singleRowWithFailingColumn(failingColumn, -4220, row);
    }

    private static ResultSet singleRowWithFailingColumn(Object failingColumn, int errorCode, Map<String, Object> row) {
        return proxy(ResultSet.class, new MethodHandler() {
            private int index = -1;

            @Override
            public Object handle(Method method, Object[] args) throws Exception {
                String name = method.getName();
                if ("next".equals(name)) {
                    index += 1;
                    return index < 1;
                }
                if ("getString".equals(name)) {
                    if (args[0].equals(failingColumn)) {
                        throw new SQLException("The value cannot be converted to the database encoding", null, errorCode);
                    }
                    Object value = valueAt(row, args[0]);
                    return value == null ? null : String.valueOf(value);
                }
                if ("getObject".equals(name)) {
                    return valueAt(row, args[0]);
                }
                if ("close".equals(name)) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Object valueAt(Map<String, Object> row, Object column) {
        if (column instanceof Number number) {
            int index = number.intValue() - 1;
            List<Object> values = new ArrayList<>(row.values());
            return index >= 0 && index < values.size() ? values.get(index) : null;
        }
        return row.get(column);
    }

    private static Connection preparedConnection(AtomicReference<String> executedSql, Map<String, Object>... rows) {
        final ResultSet resultSet = rows(rows);
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("prepareStatement".equals(name)) {
                    executedSql.set(String.valueOf(args[0]));
                    return proxy(PreparedStatement.class, new MethodHandler() {
                        @Override
                        public Object handle(Method stmtMethod, Object[] stmtArgs) {
                            String m = stmtMethod.getName();
                            if ("setString".equals(m) || "setObject".equals(m) || "setInt".equals(m)) {
                                return null;
                            }
                            if ("executeQuery".equals(m)) {
                                return resultSet;
                            }
                            if ("close".equals(m)) {
                                return null;
                            }
                            return defaultValue(stmtMethod.getReturnType());
                        }
                    });
                }
                if ("isClosed".equals(name)) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection preparedConnection(Map<String, Object>... rows) {
        final ResultSet resultSet = rows(rows);
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("prepareStatement".equals(name)) {
                    return proxy(PreparedStatement.class, new MethodHandler() {
                        @Override
                        public Object handle(Method stmtMethod, Object[] stmtArgs) {
                            String m = stmtMethod.getName();
                            if ("setString".equals(m) || "setObject".equals(m) || "setInt".equals(m)) {
                                return null;
                            }
                            if ("executeQuery".equals(m)) {
                                return resultSet;
                            }
                            if ("close".equals(m)) {
                                return null;
                            }
                            return defaultValue(stmtMethod.getReturnType());
                        }
                    });
                }
                if ("isClosed".equals(name)) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection connection(AtomicReference<String> executedSql, ResultSet resultSet) {
        Statement statement = proxy(Statement.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("executeQuery".equals(method.getName())) {
                    executedSql.set(String.valueOf(args[0]));
                    return resultSet;
                }
                if ("close".equals(method.getName())) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("createStatement".equals(method.getName())) {
                    return statement;
                }
                if ("isClosed".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet rows(Map<String, Object>... rows) {
        return proxy(ResultSet.class, new MethodHandler() {
            private int index = -1;

            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("next".equals(name)) {
                    index += 1;
                    return index < rows.length;
                }
                if ("getString".equals(name)) {
                    if (args[0] instanceof Number) {
                        int colIndex = ((Number) args[0]).intValue() - 1;
                        String key = rows[index].keySet().stream().skip(colIndex).findFirst().orElse(null);
                        Object value = rows[index].get(key);
                        return value == null ? null : String.valueOf(value);
                    }
                    Object value = rows[index].get(args[0]);
                    return value == null ? null : String.valueOf(value);
                }
                if ("close".equals(name)) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Map<String, Object> row(Object... values) {
        Map<String, Object> row = new LinkedHashMap<>();
        for (int i = 0; i < values.length; i += 2) {
            row.put(String.valueOf(values[i]), values[i + 1]);
        }
        return row;
    }

    private static <T> T proxy(Class<T> type, final MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                return handler.handle(method, args);
            }
        };
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, invocationHandler));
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
        Object handle(Method method, Object[] args) throws Exception;
    }

    // ---------------------------------------------------------------------
    // z/OS catalog
    //
    // The z/OS SYSIBM views use different column names than DB2 LUW's SYSCAT
    // views (CREATOR instead of TBCREATOR, TBOWNER instead of TABSCHEMA, ...).
    // Using the LUW spelling there fails with SQLCODE -206 at runtime, which no
    // amount of compilation would catch, so each query is asserted here.
    // ---------------------------------------------------------------------

    private static Db2Agent zosAgent(Connection connection) throws Exception {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, connection);
        java.lang.reflect.Field field = Db2Agent.class.getDeclaredField("zosCatalog");
        field.setAccessible(true);
        field.set(agent, true);
        return agent;
    }

    @Test
    void zosListDatabasesUsesCurrentServerSpecialRegisterSpelling() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(connection(executedSql, rows(row("1", "DSN4"))));

        agent.listDatabases();

        String sql = executedSql.get();
        assertNotNull(sql);
        // CURRENT SERVER is a special register: the space form works on both
        // z/OS and LUW, the underscore form only on LUW and z/OS rejects it
        // with SQLCODE -206 / SQLSTATE 42703.
        assertTrue(sql.contains("CURRENT SERVER"), sql);
        assertFalse(sql.contains("CURRENT_SERVER"), sql);
    }

    @Test
    void zosListTriggersQueriesTbownerNotTbcreator() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnection(executedSql,
            row("NAME", "TRG1", "TRIGEVENT", "INSERT", "TRIGTIME", "BEFORE")));

        agent.listTriggers("APP", "ORDERS");

        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSTRIGGERS"), sql);
        // TBOWNER is the z/OS column; TBCREATOR raises -206 there.
        assertTrue(sql.contains("TBOWNER = ?"), sql);
        assertFalse(sql.contains("TBCREATOR"), sql);
    }

    @Test
    void zosListForeignKeysQueriesCreatorNotTbcreator() throws Exception {
        // listForeignKeys issues two statements (SYSRELS then SYSFOREIGNKEYS),
        // so the fake has to keep both.
        List<String> executed = new ArrayList<>();
        Db2Agent agent = zosAgent(recordingConnection(executed));

        agent.listForeignKeys("APP", "ORDER_ITEMS");

        assertFalse(executed.isEmpty(), "no statement was prepared");
        String relSql = executed.get(0);
        assertTrue(relSql.contains("SYSIBM.SYSRELS"), relSql);
        assertTrue(relSql.contains("CREATOR = ?"), relSql);
        // TBCREATOR as the predicate column is the DB2 LUW spelling and z/OS
        // rejects it with -206. REFTBCREATOR is a different, valid column that
        // names the referenced table's creator, so only the predicate is checked.
        assertTrue(relSql.contains("REFTBCREATOR"), relSql);
        for (String sql : executed) {
            assertFalse(sql.contains("WHERE TBCREATOR"), sql);
        }
        // The second statement reads SYSFOREIGNKEYS. RELNAME alone is not unique
        // on z/OS: names like IDENT are reused by dozens of tables in one schema,
        // so omitting TBNAME returns another table's columns (串表).
        assertEquals(2, executed.size(), "expected SYSRELS then SYSFOREIGNKEYS: " + executed);
        String fkSql = executed.get(1);
        assertTrue(fkSql.contains("SYSIBM.SYSFOREIGNKEYS"), fkSql);
        assertTrue(fkSql.contains("TBNAME = ?"), "SYSFOREIGNKEYS must be scoped by table name: " + fkSql);
    }

    /** Connection that records every prepared statement and returns an empty result set. */
    private static Connection recordingConnection(final List<String> executed) {
        final ResultSet empty = rows();
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("prepareStatement".equals(method.getName())) {
                    executed.add(String.valueOf(args[0]));
                    return proxy(PreparedStatement.class, new MethodHandler() {
                        @Override
                        public Object handle(Method stmtMethod, Object[] stmtArgs) {
                            String m = stmtMethod.getName();
                            if ("executeQuery".equals(m)) {
                                return empty;
                            }
                            return defaultValue(stmtMethod.getReturnType());
                        }
                    });
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    @Test
    void zosListObjectsFiltersRoutinesToProceduresAndUsesSchema() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnection(executedSql, row("NAME", "P1", "T2", "PROCEDURE")));

        agent.listObjects("APP");

        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSROUTINES"), sql);
        // SYSROUTINES keys on SCHEMA; SYSVIEWS next to it uses CREATOR. Mixing
        // the two up fails with -206 on the real catalog.
        assertTrue(sql.contains("SCHEMA = ?"), sql);
        assertFalse(sql.contains("CREATOR = ?"), sql);
        // Without ROUTINETYPE the list also returns functions.
        assertTrue(sql.contains("ROUTINETYPE = 'P'"), sql);
    }

    @Test
    void zosGetObjectSourceReadsViewDefinitionFromStatementColumn() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        // A long z/OS view definition is split across several STATEMENT rows.
        Db2Agent agent = zosAgent(preparedConnection(executedSql,
            row("STATEMENT", "CREATE VIEW "), row("STATEMENT", "APP.V AS "), row("STATEMENT", "SELECT 1")));

        ObjectSource source = agent.getObjectSource("APP", "LONG_VIEW", "VIEW");

        assertEquals("CREATE VIEW APP.V AS SELECT 1", source.getSource());
        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSVIEWS"), sql);
        // TEXT is an empty column on z/OS; the definition lives in STATEMENT.
        assertTrue(sql.contains("STATEMENT"), sql);
        assertFalse(sql.contains("TEXT"), sql);
        assertTrue(sql.contains("ORDER BY SEQNO"), sql);
    }

    @Test
    void zosGetObjectSourceUsesSchemaForRoutines() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnection(executedSql, row("TEXT", "BEGIN END")));

        agent.getObjectSource("APP", "PROC1", "PROCEDURE");

        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSROUTINES"), sql);
        assertTrue(sql.contains("SCHEMA = ?"), sql);
        assertFalse(sql.contains("CREATOR = ?"), sql);
        // SYSROUTINES has no SEQNO column, unlike SYSVIEWS; ordering by it
        // fails with SQLCODE -208 on the real catalog.
        assertFalse(sql.contains("SEQNO"), sql);
    }

    @Test
    void zosGetObjectSourceUsesCreatorForViews() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnection(executedSql, row("TEXT", "SELECT 1")));

        agent.getObjectSource("APP", "V1", "VIEW");

        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSVIEWS"), sql);
        // SYSVIEWS does key on CREATOR, unlike SYSROUTINES.
        assertTrue(sql.contains("CREATOR = ?"), sql);
    }

    @Test
    void zosColumnsMarksPrimaryKeyFromKeyseq() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnectionReturningKeyseq(executedSql,
            row("NAME", "ID", "COLTYPE", "INTEGER", "LENGTH", 4, "SCALE", 0, "NULLS", "N", "KEYSEQ", 1),
            row("NAME", "NAME", "COLTYPE", "VARCHAR", "LENGTH", 64, "SCALE", 0, "NULLS", "Y", "KEYSEQ", 0)));

        List<ColumnInfo> columns = agent.getColumns("APP", "ORDERS");

        assertEquals(2, columns.size());
        assertTrue(columns.get(0).getIs_primary_key(), "KEYSEQ=1 must be a primary key column");
        assertFalse(columns.get(1).getIs_primary_key(), "KEYSEQ=0 must not be a primary key column");
        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("KEYSEQ"), sql);
    }

    @Test
    void zosTableTypeMapsMToMaterializedView() throws Exception {
        // 'M' is a materialized query table, not an alias. Mapping it to ALIAS
        // (the old behaviour) hid every MQT behind the wrong label.
        java.lang.reflect.Method method = Db2Agent.class.getDeclaredMethod("zosTableType", String.class);
        method.setAccessible(true);

        assertEquals("TABLE", method.invoke(null, "T"));
        assertEquals("VIEW", method.invoke(null, "V"));
        assertEquals("ALIAS", method.invoke(null, "A"));
        assertEquals("MATERIALIZED VIEW", method.invoke(null, "M"));
        assertEquals("AUXILIARY TABLE", method.invoke(null, "X"));
        // Unknown codes pass through untouched instead of being swallowed.
        assertEquals("Z", method.invoke(null, "Z"));
    }

    @Test
    void zosListTablesMapsEveryTypeIncludingMqt() throws Exception {
        AtomicReference<String> executedSql = new AtomicReference<>();
        Db2Agent agent = zosAgent(preparedConnection(executedSql,
            row("NAME", "T1", "TYPE", "T"),
            row("NAME", "V1", "TYPE", "V"),
            row("NAME", "A1", "TYPE", "A"),
            row("NAME", "M1", "TYPE", "M"),
            row("NAME", "X1", "TYPE", "X")));

        List<TableInfo> tables = agent.listTables("APP");

        assertEquals(5, tables.size());
        assertEquals("TABLE", tables.get(0).getTable_type());
        assertEquals("VIEW", tables.get(1).getTable_type());
        assertEquals("ALIAS", tables.get(2).getTable_type());
        assertEquals("MATERIALIZED VIEW", tables.get(3).getTable_type());
        assertEquals("AUXILIARY TABLE", tables.get(4).getTable_type());

        String sql = executedSql.get();
        assertNotNull(sql);
        assertTrue(sql.contains("SYSIBM.SYSTABLES"), sql);
        assertTrue(sql.contains("CREATOR = ?"), sql);
        // All five z/OS type codes must be requested, or MQTs never show up.
        assertTrue(sql.contains("'T','V','A','M','X'"), sql);
    }

    @Test
    void zosForeignKeysScopeToTheRequestedTable() throws Exception {
        // Without TBNAME in the SYSRELS predicate, foreign keys of every table
        // sharing the schema leak into the result ("串表").
        List<String> executed = new ArrayList<>();
        Db2Agent agent = zosAgent(recordingConnection(executed));

        agent.listForeignKeys("APP", "ORDER_ITEMS");

        String relSql = executed.get(0);
        assertTrue(relSql.contains("SYSIBM.SYSRELS"), relSql);
        assertTrue(relSql.contains("CREATOR = ?"), relSql);
        assertTrue(relSql.contains("TBNAME = ?"), "SYSRELS must be scoped by table name: " + relSql);
    }

    @Test
    void zosTriggersScopeToTheRequestedTable() throws Exception {
        List<String> executed = new ArrayList<>();
        Db2Agent agent = zosAgent(recordingConnection(executed));

        agent.listTriggers("APP", "ORDERS");

        String sql = executed.get(0);
        assertTrue(sql.contains("SYSIBM.SYSTRIGGERS"), sql);
        assertTrue(sql.contains("TBOWNER = ?"), sql);
        assertTrue(sql.contains("TBNAME = ?"), "SYSTRIGGERS must be scoped by table name: " + sql);
    }

    /**
     * z/OS column rows carry KEYSEQ, which the shared {@link #rows} helper does
     * not model because it reads every value through {@code getString}. This
     * variant answers {@code getInt(6)} with the raw KEYSEQ value.
     */
    private static Connection preparedConnectionReturningKeyseq(
            AtomicReference<String> executedSql, Map<String, Object>... rows) {
        final ResultSet resultSet = proxy(ResultSet.class, new MethodHandler() {
            private int index = -1;

            @Override
            public Object handle(Method method, Object[] args) {
                String name = method.getName();
                if ("next".equals(name)) {
                    index += 1;
                    return index < rows.length;
                }
                if ("getString".equals(name) && args[0] instanceof Number) {
                    int colIndex = ((Number) args[0]).intValue() - 1;
                    String key = rows[index].keySet().stream().skip(colIndex).findFirst().orElse(null);
                    Object value = rows[index].get(key);
                    return value == null ? null : String.valueOf(value);
                }
                if ("getInt".equals(name) && args[0] instanceof Number) {
                    int colIndex = ((Number) args[0]).intValue() - 1;
                    String key = rows[index].keySet().stream().skip(colIndex).findFirst().orElse(null);
                    Object value = rows[index].get(key);
                    return value instanceof Number ? ((Number) value).intValue() : Integer.valueOf(0);
                }
                if ("wasNull".equals(name)) {
                    return Boolean.FALSE;
                }
                if ("close".equals(name)) {
                    return null;
                }
                return defaultValue(method.getReturnType());
            }
        });
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("prepareStatement".equals(method.getName())) {
                    executedSql.set(String.valueOf(args[0]));
                    return proxy(PreparedStatement.class, new MethodHandler() {
                        @Override
                        public Object handle(Method stmtMethod, Object[] stmtArgs) {
                            String m = stmtMethod.getName();
                            if ("executeQuery".equals(m)) {
                                return resultSet;
                            }
                            if ("close".equals(m) || "setString".equals(m)) {
                                return null;
                            }
                            return defaultValue(stmtMethod.getReturnType());
                        }
                    });
                }
                return defaultValue(method.getReturnType());
            }
        });
    }
}

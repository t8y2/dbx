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
    void doesNotSendDuplicateCredentialsToJccWhenPropertiesIncludeTheLogin() throws Exception {
        ConnectParams params = new ConnectParams();
        params.setUsername("demo");
        params.setPassword("form-only");
        params.setUrl_params(":sslConnection=true;user=demo;sslKeyStorePassword=fixture;");
        Method buildProperties = AbstractJdbcAgent.class.getDeclaredMethod("buildConnectionProperties", ConnectParams.class);
        buildProperties.setAccessible(true);
        Db2Agent agent = new Db2Agent();
        Properties fromForm = (Properties) buildProperties.invoke(agent, params);
        assertNull(fromForm.getProperty("user"));
        assertEquals("form-only", fromForm.getProperty("password"));

        params.setPassword("");
        params.setConnection_string("jdbc:db2://[::1]:50001/SAMPLE:sslConnection=true;password=a&b=c;");
        Properties explicit = (Properties) buildProperties.invoke(agent, params);
        assertEquals("demo", explicit.getProperty("user"));
        assertNull(explicit.getProperty("password"));

        params.setConnection_string("");
        params.setUrl_params("sslConnection=true;user=other;");
        Properties conflicting = (Properties) buildProperties.invoke(agent, params);
        assertEquals("demo", conflicting.getProperty("user"));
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
        assertTrue(sql.contains("TYPE IN (?, ?, ?)"));
        assertTrue(sql.contains("UPPER(TABNAME) LIKE ? ESCAPE '\\\\'"));
        assertTrue(sql.endsWith("OFFSET 50 ROWS FETCH NEXT 25 ROWS ONLY"));
        assertEquals(Arrays.asList("param:1=APP", "param:2=T", "param:3=N", "param:4=A", "param:5=%O%R%D%"), JdbcMetadataSqlFake.statements.subList(1, 6));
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
    void tableListingIncludesNicknamesAndAliases() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        TestSupport.setPrivateConnection(agent, preparedConnection(
            executedSql,
            row("TABNAME", "REMOTE_USERS", "TYPE", "N", "REMARKS", "federation nickname"),
            row("TABNAME", "SYS_USER", "TYPE", "A", "REMARKS", null),
            row("TABNAME", "LOCAL_USERS", "TYPE", "T", "REMARKS", null)
        ));

        List<TableInfo> tables = agent.listTables("APP");

        assertTrue(executedSql.get().contains("TYPE IN ('T','N','A','V')"));
        assertEquals(3, tables.size());
        assertEquals("NICKNAME", tables.get(0).getTable_type());
        assertEquals("ALIAS", tables.get(1).getTable_type());
        assertEquals("TABLE", tables.get(2).getTable_type());
    }

    @Test
    void constrainedTableMetadataCanRequestNicknameAndAliasTypes() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listTables("APP", new MetadataListConstraints(null, 25, null, List.of("TABLE", "NICKNAME", "ALIAS")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        assertTrue(sql.contains("FROM SYSCAT.TABLES"));
        assertTrue(sql.contains("TYPE IN (?, ?, ?)"));
        assertEquals(Arrays.asList("param:1=APP", "param:2=T", "param:3=N", "param:4=A"), JdbcMetadataSqlFake.statements.subList(1, 5));
    }

    @Test
    void tableGroupAndIndividualDb2TypesSurviveFilteringInBothLists() {
        for (String requested : List.of("TABLE", "NICKNAME", "ALIAS")) {
            Db2Agent agent = new Db2Agent();
            MetadataListConstraints constraints = new MetadataListConstraints(null, 25, null, List.of(requested));
            List<String> expected = requested.equals("TABLE") ? List.of("TABLE", "NICKNAME", "ALIAS") : List.of(requested);
            TestSupport.setPrivateConnection(agent, preparedConnection(
                row("TABNAME", "A", "TYPE", "T", "REMARKS", null),
                row("TABNAME", "B", "TYPE", "N", "REMARKS", null),
                row("TABNAME", "C", "TYPE", "A", "REMARKS", null),
                row("TABNAME", "D", "TYPE", "V", "REMARKS", null)
            ));
            assertEquals(expected, agent.listTables("APP", constraints).stream().map(TableInfo::getTable_type).toList());

            TestSupport.setPrivateConnection(agent, preparedConnection(
                row("OBJECT_NAME", "A", "OBJECT_TYPE", "TABLE", "OBJECT_COMMENT", null),
                row("OBJECT_NAME", "B", "OBJECT_TYPE", "NICKNAME", "OBJECT_COMMENT", null),
                row("OBJECT_NAME", "C", "OBJECT_TYPE", "ALIAS", "OBJECT_COMMENT", null),
                row("OBJECT_NAME", "D", "OBJECT_TYPE", "VIEW", "OBJECT_COMMENT", null)
            ));
            assertEquals(expected, agent.listObjects("APP", constraints).stream().map(ObjectInfo::getObject_type).toList());
        }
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
        List<Object> boundParams = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, preparedConnectionCapturingParams(
            executedSql,
            boundParams,
            row("TEXT", "BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END")
        ));

        ObjectSource source = agent.getObjectSource("APP", "MY_PROC", "PROCEDURE");

        assertEquals("BEGIN SELECT 1 FROM SYSIBM.SYSDUMMY1; END", source.getSource());
        assertEquals(
            "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ? AND ROUTINETYPE = ? AND ROUTINEMODULENAME IS NULL ORDER BY SPECIFICNAME",
            executedSql.get()
        );
        assertEquals(Arrays.asList("APP", "MY_PROC", "P"), boundParams);
    }

    @Test
    void functionObjectSourceFiltersRoutineTypeFunction() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        List<Object> boundParams = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, preparedConnectionCapturingParams(
            executedSql,
            boundParams,
            row("TEXT", "CREATE FUNCTION APP.CALC_TAX(AMOUNT DECIMAL(10,2)) RETURNS DECIMAL(10,2) RETURN AMOUNT * 0.1")
        ));

        ObjectSource source = agent.getObjectSource("APP", "CALC_TAX", "FUNCTION");

        assertEquals(
            "CREATE FUNCTION APP.CALC_TAX(AMOUNT DECIMAL(10,2)) RETURNS DECIMAL(10,2) RETURN AMOUNT * 0.1",
            source.getSource()
        );
        assertEquals(
            "SELECT TEXT FROM SYSCAT.ROUTINES WHERE ROUTINESCHEMA = ? AND ROUTINENAME = ? AND ROUTINETYPE = ? AND ROUTINEMODULENAME IS NULL ORDER BY SPECIFICNAME",
            executedSql.get()
        );
        assertEquals(Arrays.asList("APP", "CALC_TAX", "F"), boundParams);
    }

    @Test
    void externalFunctionWithNullTextReturnsEmptySource() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, preparedConnection(row("TEXT", null)));

        ObjectSource source = agent.getObjectSource("APP", "EXT_HASH", "FUNCTION");

        assertEquals("", source.getSource());
    }

    @Test
    void overloadedFunctionObjectSourceSelectsMatchingParameterSignature() {
        Db2Agent agent = new Db2Agent();
        List<String> executedSqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            executedSqls,
            rows(
                row("SPECIFICNAME", "CALC_TAX_0", "TEXT", "CREATE FUNCTION APP.CALC_TAX() RETURNS INTEGER RETURN 0"),
                row("SPECIFICNAME", "CALC_TAX_INT", "TEXT", "CREATE FUNCTION APP.CALC_TAX(X INTEGER) RETURNS INTEGER RETURN X"),
                row("SPECIFICNAME", "CALC_TAX_DEC", "TEXT", "CREATE FUNCTION APP.CALC_TAX(X DECIMAL(10,2)) RETURNS DECIMAL(10,2) RETURN X")
            ),
            rows(
                row("SPECIFICNAME", "CALC_TAX_INT", "TYPESCHEMA", "SYSIBM", "TYPENAME", "INTEGER"),
                row("SPECIFICNAME", "CALC_TAX_DEC", "TYPESCHEMA", "SYSIBM", "TYPENAME", "DECIMAL")
            )
        ));

        ObjectSource source = agent.getObjectSource("APP", "CALC_TAX", "FUNCTION", "DECIMAL");

        assertEquals(
            "CREATE FUNCTION APP.CALC_TAX(X DECIMAL(10,2)) RETURNS DECIMAL(10,2) RETURN X",
            source.getSource()
        );
        assertTrue(executedSqls.get(0).contains("SELECT SPECIFICNAME, TEXT FROM SYSCAT.ROUTINES"));
        assertTrue(executedSqls.get(1).contains("FROM SYSCAT.ROUTINEPARMS"));
    }

    @Test
    void overloadedFunctionObjectSourceSelectsZeroArgSignature() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            new ArrayList<>(),
            rows(
                row("SPECIFICNAME", "CALC_TAX_0", "TEXT", "CREATE FUNCTION APP.CALC_TAX() RETURNS INTEGER RETURN 0"),
                row("SPECIFICNAME", "CALC_TAX_INT", "TEXT", "CREATE FUNCTION APP.CALC_TAX(X INTEGER) RETURNS INTEGER RETURN X")
            ),
            rows(
                row("SPECIFICNAME", "CALC_TAX_INT", "TYPESCHEMA", "SYSIBM", "TYPENAME", "INTEGER")
            )
        ));

        ObjectSource source = agent.getObjectSource("APP", "CALC_TAX", "FUNCTION", "");

        assertEquals("CREATE FUNCTION APP.CALC_TAX() RETURNS INTEGER RETURN 0", source.getSource());
    }

    @Test
    void unconstrainedListObjectsIncludesUserDefinedFunctionsAndRemarks() {
        Db2Agent agent = new Db2Agent();
        List<String> executedSqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            executedSqls,
            rows(row("TABNAME", "ORDERS", "TYPE", "T", "REMARKS", "Order table")),
            rows(row("PROCNAME", "SYNC_ORDERS", "OBJECT_TYPE", "PROCEDURE")),
            rows(row("ROUTINENAME", "CALC_BONUS", "SPECIFICNAME", "CALC_BONUS_1", "REMARKS", "Calculate bonus"))
        ));

        List<ObjectInfo> objects = agent.listObjects("APP");

        assertEquals(3, objects.size());
        assertEquals("ORDERS", objects.get(0).getName());
        assertEquals("TABLE", objects.get(0).getObject_type());
        assertEquals("SYNC_ORDERS", objects.get(1).getName());
        assertEquals("PROCEDURE", objects.get(1).getObject_type());
        assertEquals("CALC_BONUS", objects.get(2).getName());
        assertEquals("FUNCTION", objects.get(2).getObject_type());
        assertEquals("APP", objects.get(2).getSchema());
        assertEquals("Calculate bonus", objects.get(2).getComment());
        assertNull(objects.get(2).getSignature());
        assertEquals(3, executedSqls.size());
        String functionSql = executedSqls.get(2);
        assertTrue(functionSql.contains("FROM SYSCAT.ROUTINES"));
        assertTrue(functionSql.contains("ROUTINETYPE = 'F'"));
        assertTrue(functionSql.contains("ROUTINEMODULENAME IS NULL"));
        assertTrue(functionSql.contains("ORIGIN NOT IN ('B', 'R', 'S', 'T')"));
    }

    @Test
    void constrainedFunctionMetadataUsesDb2CatalogPushdown() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listObjects("APP", new MetadataListConstraints("calc", 20, 5, List.of("FUNCTION")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        assertTrue(sql.contains("FROM SYSCAT.ROUTINES"));
        assertTrue(sql.contains("ROUTINETYPE = 'F'"));
        assertTrue(sql.contains("ROUTINEMODULENAME IS NULL"));
        assertTrue(sql.contains("ORIGIN NOT IN ('B', 'R', 'S', 'T')"));
        assertTrue(sql.contains("UPPER(ROUTINENAME) LIKE ? ESCAPE '\\\\'"));
        assertTrue(sql.contains("WHEN 'FUNCTION' THEN 3"));
        assertTrue(sql.endsWith("OFFSET 5 ROWS FETCH NEXT 20 ROWS ONLY"));
        assertEquals(Arrays.asList("param:1=APP", "param:2=%C%A%L%C%"), JdbcMetadataSqlFake.statements.subList(1, 3));
    }

    @Test
    void constrainedMultiTypeMetadataUnionsTablesProceduresAndFunctions() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listObjects("APP", new MetadataListConstraints(null, 50, null, List.of("TABLE", "VIEW", "PROCEDURE", "FUNCTION")));

        String sql = JdbcMetadataSqlFake.statements.get(0);
        assertTrue(sql.contains("FROM SYSCAT.TABLES"));
        assertTrue(sql.contains("FROM SYSCAT.PROCEDURES"));
        assertTrue(sql.contains("FROM SYSCAT.ROUTINES"));
        assertTrue(sql.contains("UNION ALL"));
        assertTrue(sql.contains("WHEN 'PROCEDURE' THEN 2 WHEN 'FUNCTION' THEN 3"));
    }

    @Test
    void constrainedFunctionListingAttachesOverloadedSignaturesOnlyForDuplicateNames() {
        Db2Agent agent = new Db2Agent();
        List<String> executedSqls = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            executedSqls,
            rows(
                row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", "Default tax", "SPECIFIC_NAME", "CALC_TAX_0"),
                row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", "Tax by amount", "SPECIFIC_NAME", "CALC_TAX_1"),
                row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", "Tax with custom type", "SPECIFIC_NAME", "CALC_TAX_2"),
                row("OBJECT_NAME", "UNIQUE_FN", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", null, "SPECIFIC_NAME", "UNIQUE_FN_1")
            ),
            rows(
                row("SPECIFICNAME", "CALC_TAX_1", "TYPESCHEMA", "SYSIBM", "TYPENAME", "INTEGER"),
                row("SPECIFICNAME", "CALC_TAX_2", "TYPESCHEMA", "APP", "TYPENAME", "MONEY_AMT"),
                row("SPECIFICNAME", "CALC_TAX_2", "TYPESCHEMA", "SYSIBM", "TYPENAME", "VARCHAR")
            )
        ));

        List<ObjectInfo> objects = agent.listObjects("APP", new MetadataListConstraints(null, null, null, List.of("FUNCTION")));

        assertEquals(4, objects.size());
        assertEquals("", objects.get(0).getSignature());
        assertEquals("INTEGER", objects.get(1).getSignature());
        assertEquals("APP.MONEY_AMT, VARCHAR", objects.get(2).getSignature());
        assertNull(objects.get(3).getSignature());
        assertEquals(2, executedSqls.size());
        assertTrue(executedSqls.get(1).contains("FROM SYSCAT.ROUTINEPARMS"));
    }

    @Test
    void secondPageRetainsTheSpecificRoutineForSourceLookup() {
        Db2Agent agent = new Db2Agent();
        List<String> sql = new ArrayList<>();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            sql,
            rows(row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", null, "SPECIFIC_NAME", "CALC_TAX_INT")),
            rows(row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", null, "SPECIFIC_NAME", "CALC_TAX_DEC")),
            rows(row("SPECIFICNAME", "CALC_TAX_INT", "TEXT", "integer source"),
                row("SPECIFICNAME", "CALC_TAX_DEC", "TEXT", "decimal source"))
        ));
        ObjectInfo first = agent.listObjects("APP", new MetadataListConstraints(null, 1, 0, List.of("FUNCTION"))).get(0);
        ObjectInfo second = agent.listObjects("APP", new MetadataListConstraints(null, 1, 1, List.of("FUNCTION"))).get(0);
        assertTrue(sql.get(1).contains("COUNT(*) OVER (PARTITION BY ROUTINENAME)"));
        assertTrue(sql.get(1).endsWith("OFFSET 1 ROWS FETCH NEXT 1 ROWS ONLY"));
        assertEquals("SPECIFIC:CALC_TAX_INT", first.getSignature());
        assertEquals("SPECIFIC:CALC_TAX_DEC", second.getSignature());
        assertEquals("decimal source", agent.getObjectSource("APP", second.getName(), "FUNCTION", second.getSignature()).getSource());
    }

    @Test
    void overloadedFunctionListingFallsBackToSpecificNameWhenRoutineParmsFails() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnectionWithFailureOnSecond(
            rows(
                row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", null, "SPECIFIC_NAME", "CALC_TAX_INT"),
                row("OBJECT_NAME", "CALC_TAX", "OBJECT_TYPE", "FUNCTION", "OBJECT_COMMENT", null, "SPECIFIC_NAME", "CALC_TAX_DEC")
            ),
            new SQLException("Privilege denied on SYSCAT.ROUTINEPARMS", "42501", -551)
        ));

        List<ObjectInfo> objects = agent.listObjects("APP", new MetadataListConstraints(null, null, null, List.of("FUNCTION")));

        assertEquals(2, objects.size());
        assertEquals("SPECIFIC:CALC_TAX_INT", objects.get(0).getSignature());
        assertEquals("SPECIFIC:CALC_TAX_DEC", objects.get(1).getSignature());
    }

    @Test
    void functionListingKeepsRowsWhenCatalogCommentCannotBeDecoded() {
        Db2Agent agent = new Db2Agent();
        TestSupport.setPrivateConnection(agent, sequentialPreparedConnection(
            rows(),
            rows(),
            singleRowWithUndecodableColumn(3, row("ROUTINENAME", "CALC_BONUS", "SPECIFICNAME", "CALC_BONUS_1", "REMARKS", "ignored"))
        ));

        List<ObjectInfo> objects = agent.listObjects("NRCBREPORT_WT");

        assertEquals(1, objects.size());
        assertEquals("CALC_BONUS", objects.get(0).getName());
        assertEquals("FUNCTION", objects.get(0).getObject_type());
        assertNull(objects.get(0).getComment());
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
        return sequentialPreparedConnection(new ArrayList<>(), resultSets);
    }

    private static Connection sequentialPreparedConnection(List<String> executedSqls, ResultSet... resultSets) {
        AtomicInteger nextStatement = new AtomicInteger();
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) {
                if ("prepareStatement".equals(method.getName())) {
                    executedSqls.add(String.valueOf(args[0]));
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

    private static Connection sequentialPreparedConnectionWithFailureOnSecond(ResultSet firstResultSet, SQLException secondFailure) {
        AtomicInteger nextStatement = new AtomicInteger();
        return proxy(Connection.class, new MethodHandler() {
            @Override
            public Object handle(Method method, Object[] args) throws Exception {
                if ("prepareStatement".equals(method.getName())) {
                    if (nextStatement.getAndIncrement() == 0) {
                        return preparedStatementReturning(firstResultSet);
                    }
                    throw secondFailure;
                }
                if ("isClosed".equals(method.getName())) {
                    return false;
                }
                return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection preparedConnectionCapturingParams(
        AtomicReference<String> executedSql,
        List<Object> boundParams,
        Map<String, Object>... rows
    ) {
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
                                boundParams.add(stmtArgs[1]);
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
}

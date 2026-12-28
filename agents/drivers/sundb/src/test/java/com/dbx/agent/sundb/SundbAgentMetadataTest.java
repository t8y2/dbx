package com.dbx.agent.sundb;

import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.MetadataListConstraints;
import com.dbx.agent.ObjectInfo;
import com.dbx.agent.TableInfo;
import com.dbx.agent.test.TestSupport;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

/**
 * SUNDB 服务端只接受自家语法（{@code SHOW DATABASES} 会以 16062 报错），
 * 因此元数据必须交给厂商驱动的 {@link DatabaseMetaData}（内部查询
 * {@code INFORMATION_SCHEMA.DBC_*} 视图），而不是手写 MySQL 语句。
 */
class SundbAgentMetadataTest {
    @Test
    void loadsDatabasesAndSchemasFromDriverMetadata() {
        List<String> statements = new ArrayList<>();
        List<String> metadataRequests = new ArrayList<>();
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(
            agent,
            connection(statements, metadata(emptyRows(), schemas("APP", "PUBLIC"), emptyRows(), emptyRows(), metadataRequests))
        );
        setConfiguredDatabase(agent, "SUNDB");

        List<String> databases = agent.listDatabases().stream().map(DatabaseInfo::getName).toList();
        List<String> schemas = agent.listSchemas();

        // 驱动的 getCatalogs() 是 WHERE 1=0 的占位查询，数据库名来自连接上的 database。
        Assertions.assertEquals(List.of("SUNDB"), databases);
        Assertions.assertEquals(List.of("APP", "PUBLIC"), schemas);
        Assertions.assertEquals(List.of("getSchemas:SUNDB"), metadataRequests);
        Assertions.assertTrue(statements.isEmpty(), "元数据不应执行手写 SQL: " + statements);
    }

    @Test
    void listsTablesThroughDriverMetadataWithSunDbTableTypes() {
        List<String> statements = new ArrayList<>();
        List<String> metadataRequests = new ArrayList<>();
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(
            agent,
            connection(
                statements,
                metadata(
                    emptyRows(),
                    emptyRows(),
                    rows(new String[] {"TABLE_TYPE"}, new Object[][] {{"BASE TABLE"}, {"VIEW"}}),
                    rows(
                        new String[] {"TABLE_NAME", "TABLE_TYPE", "REMARKS"},
                        new Object[][] {{"ITEMS", "BASE TABLE", null}, {"ITEM_VIEW", "VIEW", "视图"}}
                    ),
                    metadataRequests
                )
            )
        );
        setConfiguredDatabase(agent, "SUNDB");

        List<TableInfo> tables = agent.listTables("APP");

        // 只有 DBC_TABLE_TYPE 真实支持的取值才会传给驱动。
        Assertions.assertEquals(List.of("getTables:BASE TABLE", "getTables:VIEW"), metadataRequests);
        Assertions.assertEquals(List.of("ITEMS", "ITEM_VIEW"), tables.stream().map(TableInfo::getName).toList());
        Assertions.assertEquals(List.of("TABLE", "VIEW"), tables.stream().map(TableInfo::getTable_type).toList());
        Assertions.assertEquals("视图", tables.get(1).getComment());
        Assertions.assertTrue(statements.isEmpty(), "元数据不应执行手写 SQL: " + statements);
    }

    @Test
    void retriesSchemasWithoutTheCatalogFilterThatMatchesNoSunDbRows() {
        // 驱动的 getCatalog() 返回 null，所以 schema 查询会用连接上的 database 作为 catalog 过滤；
        // SUNDB 的 CATALOG_NAME 与该值不一致时会返回空集，此时必须退回不带 catalog 的 getSchemas()，
        // 否则对象树会停在空的 schema 节点上（库下的表永远加载不出来）。
        List<String> statements = new ArrayList<>();
        List<String> metadataRequests = new ArrayList<>();
        SundbAgent agent = new SundbAgent();
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "getCatalogs":
                    return emptyRows();
                case "getSchemas":
                    metadataRequests.add("getSchemas:" + args[0]);
                    return args[0] == null ? schemas("APP", "PUBLIC") : emptyRows();
                default:
                    return defaultValue(method.getReturnType());
            }
        });
        TestSupport.setPrivateConnection(agent, connection(statements, metadata));
        setConfiguredDatabase(agent, "SUNDB");

        List<String> schemas = agent.listSchemas();

        Assertions.assertEquals(List.of("getSchemas:SUNDB", "getSchemas:null"), metadataRequests);
        Assertions.assertEquals(List.of("APP", "PUBLIC"), schemas);
        Assertions.assertTrue(statements.isEmpty(), "元数据不应执行手写 SQL: " + statements);
    }

    @Test
    void switchesSchemaWithSetSchemaInsteadOfMysqlUse() {
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(agent, connection(new ArrayList<>(), metadata(
            emptyRows(), emptyRows(), emptyRows(), emptyRows(), new ArrayList<>()
        )));

        Assertions.assertEquals("SET SCHEMA \"APP\"", agent.setSchemaSQL("APP"));
    }

    @Test
    void buildsSunDbJdbcUrlFromProfileTemplate() {
        Assertions.assertEquals("csii.sundb.jdbc.SundbDriver", SundbAgent.SUNDB_PROFILE.getDriverClass());
        Assertions.assertEquals(22581, SundbAgent.SUNDB_PROFILE.getDefaultPort());
        Assertions.assertTrue(SundbAgent.SUNDB_PROFILE.getCaseInsensitiveTableMetadata());

        ConnectParams params = new ConnectParams();
        params.setHost("10.0.0.1");
        params.setPort(22581);
        params.setDatabase("SUNDB");

        Assertions.assertEquals("jdbc:sundb://10.0.0.1:22581/SUNDB", SundbAgent.SUNDB_PROFILE.buildUrl(params));
    }

    @Test
    void exportsCatalogCommentsAndOnlyStandaloneIndexesWithReplayableDefaults() {
        DatabaseMetaData jdbcMetadata = proxy(DatabaseMetaData.class, (proxy, method, args) -> switch (method.getName()) {
            case "getColumns" -> rows(
                new String[] {"COLUMN_NAME", "TYPE_NAME", "NULLABLE", "COLUMN_DEF", "REMARKS", "COLUMN_SIZE", "DECIMAL_DIGITS", "CHAR_OCTET_LENGTH", "DATA_TYPE"},
                new Object[][] {
                    {"ID", "NUMBER", 0, "t APP.ORDER_SEQ.nextval", null, 0, 0, 0, java.sql.Types.NUMERIC},
                    {"AMOUNT", "NUMBER", 1, "'-12.5e+2'", null, 0, 0, 0, java.sql.Types.NUMERIC},
                    {"UPDATED", "TIMESTAMP WITHOUT TIME ZONE", 1, "'0000-00-00 00:00:00'", null, 0, 0, 0, java.sql.Types.TIMESTAMP},
                    {"LABEL", "VARCHAR", 1, "'0'", null, 20, 0, 20, java.sql.Types.VARCHAR},
                    {"CREATED", "TIMESTAMP WITHOUT TIME ZONE", 1, "CURRENT_TIMESTAMP", null, 0, 0, 0, java.sql.Types.TIMESTAMP}
                }
            );
            case "getPrimaryKeys" -> rows(new String[] {"COLUMN_NAME"}, new Object[][] {{"ID"}});
            case "getIndexInfo" -> rows(
                new String[] {"INDEX_NAME", "COLUMN_NAME", "ORDINAL_POSITION", "NON_UNIQUE"},
                new Object[][] {{"CUSTOM_PK_IDX", "ID", 1, false}, {"KEEP_UNIQUE_IDX", "ID", 1, false}}
            );
            case "getImportedKeys", "getTables" -> emptyRows();
            default -> defaultValue(method.getReturnType());
        });
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(agent, catalogConnection(jdbcMetadata, (sql, parameters) -> {
            Assertions.assertEquals(Map.of(1, "APP", 2, "ORDERS"), parameters);
            if (sql.contains("FROM DICTIONARY_SCHEMA.ALL_COL_COMMENTS")) {
                return rows(new String[] {"COLUMN_NAME", "COMMENTS"}, new Object[][] {{"ID", "customer's ID"}});
            }
            if (sql.contains("FROM DICTIONARY_SCHEMA.ALL_TAB_COMMENTS")) {
                return rows(new String[] {"COMMENTS"}, new Object[][] {{"Order list"}});
            }
            Assertions.assertTrue(sql.contains("DICTIONARY_SCHEMA.ALL_CONSTRAINTS"), sql);
            return rows(new String[] {"COLUMN_NAME", "DATA_DEFAULT", "COLUMN_COMMENT", "TABLE_COMMENT", "PRIMARY_INDEX"},
                new Object[][] {{"ID", "t APP.ORDER_SEQ.nextval", "customer's ID", "Order list", "CUSTOM_PK_IDX"}});
        }));

        String ddl = agent.getTableDdl("APP", "ORDERS");

        Assertions.assertTrue(ddl.contains("\"ID\" NUMBER DEFAULT APP.ORDER_SEQ.nextval NOT NULL"), ddl);
        Assertions.assertTrue(ddl.contains("\"AMOUNT\" NUMBER DEFAULT -12.5e+2"), ddl);
        Assertions.assertTrue(ddl.contains("\"UPDATED\" TIMESTAMP WITHOUT TIME ZONE,"), ddl);
        Assertions.assertTrue(ddl.contains("\"LABEL\" VARCHAR(20) DEFAULT '0'"), ddl);
        Assertions.assertTrue(ddl.contains("DEFAULT CURRENT_TIMESTAMP"), ddl);
        Assertions.assertTrue(ddl.contains("PRIMARY KEY (\"ID\")"), ddl);
        Assertions.assertFalse(ddl.contains("CUSTOM_PK_IDX"), ddl);
        Assertions.assertTrue(ddl.contains("CREATE UNIQUE INDEX \"KEEP_UNIQUE_IDX\""), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON COLUMN \"APP\".\"ORDERS\".\"ID\" IS 'customer''s ID'"), ddl);
        Assertions.assertTrue(ddl.contains("COMMENT ON TABLE \"APP\".\"ORDERS\" IS 'Order list'"), ddl);
        Assertions.assertEquals("Order list", agent.getTableComment("APP", "ORDERS"));
        Assertions.assertEquals("customer's ID", agent.getColumns("APP", "ORDERS").get(0).getComment());
    }

    @Test
    void keepsColumnCommentsInDdlWhenJoinedMetadataIsUnavailable() {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (proxy, method, args) -> switch (method.getName()) {
            case "getColumns" -> rows(
                new String[] {"COLUMN_NAME", "TYPE_NAME", "NULLABLE", "COLUMN_DEF", "REMARKS", "COLUMN_SIZE", "DECIMAL_DIGITS"},
                new Object[][] {{"PARAMID", "VARCHAR", 1, null, null, 200, 0}}
            );
            case "getPrimaryKeys", "getIndexInfo", "getImportedKeys", "getTables" -> emptyRows();
            default -> defaultValue(method.getReturnType());
        });
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(agent, catalogConnection(metadata, (sql, parameters) -> {
            Assertions.assertEquals(Map.of(1, "VPNEW", 2, "ALLOWANCE_PARAM"), parameters);
            if (sql.contains("FROM DICTIONARY_SCHEMA.ALL_COL_COMMENTS")) {
                return rows(new String[] {"COLUMN_NAME", "COMMENTS"}, new Object[][] {{"PARAMID", "参数标识"}});
            }
            if (sql.contains("FROM DICTIONARY_SCHEMA.ALL_TAB_COMMENTS")) return emptyRows();
            throw new SQLException("Joined dictionary metadata unavailable");
        }));

        Assertions.assertEquals("参数标识", agent.getColumns("VPNEW", "ALLOWANCE_PARAM").get(0).getComment());
        String ddl = agent.getTableDdl("VPNEW", "ALLOWANCE_PARAM");
        Assertions.assertTrue(ddl.contains("COMMENT ON COLUMN \"VPNEW\".\"ALLOWANCE_PARAM\".\"PARAMID\" IS '参数标识';"), ddl);
        Assertions.assertFalse(ddl.contains("COMMENT ON TABLE"), ddl);
    }

    @Test
    void discoversAndRendersSchemaScopedSequencesWithoutReadingNextval() {
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(agent, catalogConnection(null, (sql, parameters) -> {
            Assertions.assertTrue(sql.contains("FROM INFORMATION_SCHEMA.SEQUENCES"), sql);
            Assertions.assertFalse(sql.contains("NEXTVAL"), sql);
            if (parameters.size() == 1) {
                Assertions.assertEquals(Map.of(1, "Sales Team"), parameters);
                return rows(new String[] {"SEQUENCE_NAME", "COMMENTS"}, new Object[][] {{"Order\"Seq", null}});
            }
            Assertions.assertEquals(Map.of(1, "Sales Team", 2, "Order\"Seq"), parameters);
            return rows(new String[] {"START_VALUE", "MINIMUM_VALUE", "MAXIMUM_VALUE", "INCREMENT", "CYCLE_OPTION", "CACHE_SIZE"},
                new Object[][] {{50, 1, Long.MAX_VALUE, 3, false, 1}});
        }));

        List<ObjectInfo> sequences = agent.listObjects("Sales Team", new MetadataListConstraints(null, null, null, List.of("SEQUENCE")));

        Assertions.assertEquals(List.of("Order\"Seq"), sequences.stream().map(ObjectInfo::getName).toList());
        var source = agent.getObjectSource("Sales Team", sequences.get(0).getName(), "SEQUENCE");
        Assertions.assertEquals("CREATE SEQUENCE \"Sales Team\".\"Order\"\"Seq\" START WITH 50 INCREMENT BY 3 MINVALUE 1"
            + " MAXVALUE 9223372036854775807 NO CYCLE NO CACHE;", source.getSource());
    }

    @Test
    void readsUserSequencesForEmptyCatalogWithoutAdvancingOrLosingPrecision() {
        SundbAgent agent = new SundbAgent();
        TestSupport.setPrivateConnection(agent, catalogConnection(null, (sql, parameters) -> {
            Assertions.assertFalse(sql.contains("NEXTVAL"), sql);
            if (sql.contains("INFORMATION_SCHEMA.SEQUENCES")) return emptyRows();
            Assertions.assertTrue(sql.contains("FROM USER_SEQUENCES"), sql);
            Assertions.assertTrue(sql.contains("SEQUENCE_SCHEMA = ?"), sql);
            if (parameters.size() == 1) {
                Assertions.assertEquals(Map.of(1, "Sales Team"), parameters);
                return rows(new String[] {"SEQUENCE_NAME", "COMMENTS"},
                    new Object[][] {{"S_A", null}, {"S_B", "Order numbers"}});
            }
            Assertions.assertEquals(Map.of(1, "Sales Team", 2, "S_B"), parameters);
            return rows(new String[] {"LAST_NUMBER", "MIN_VALUE", "MAX_VALUE", "INCREMENT_BY", "CYCLE_FLAG", "CACHE_SIZE", "ORDER_FLAG"},
                new Object[][] {{9007199254740993L, 1, Long.MAX_VALUE, -2, "Y", 20, "N"}});
        }));

        var page = agent.listObjects("Sales Team", new MetadataListConstraints(null, 1, 1, List.of("SEQUENCE")));
        Assertions.assertEquals(1, page.size());
        Assertions.assertEquals("S_B", page.getFirst().getName());
        Assertions.assertEquals("Order numbers", page.getFirst().getComment());
        var source = agent.getObjectSource("Sales Team", "S_B", "SEQUENCE");
        Assertions.assertFalse(source.isEditable());
        Assertions.assertTrue(source.getSource().startsWith("CREATE SEQUENCE \"Sales Team\".\"S_B\" START WITH 9007199254740993 "));
        Assertions.assertTrue(source.getSource().contains("USER_SEQUENCES.LAST_NUMBER"));
        Assertions.assertTrue(source.getSource().contains("ORDER_FLAG=N"));
        Assertions.assertTrue(source.getSource().endsWith(" INCREMENT BY -2 MINVALUE 1 MAXVALUE 9223372036854775807 CYCLE CACHE 20;"));
    }

    @Test
    void fallsBackForUnavailableCatalogButPreservesRealErrors() throws SQLException {
        SundbDdlMetadata metadata = new SundbDdlMetadata(catalogConnection(null, (sql, parameters) -> {
            if (sql.contains("INFORMATION_SCHEMA.SEQUENCES")) throw new SQLException("Missing view", "42S02");
            return rows(new String[] {"SEQUENCE_NAME", "COMMENTS"}, new Object[][] {{"S", "comment"}});
        }));
        Assertions.assertEquals("S", metadata.listSequences("APP").getFirst().getName());

        SQLException failure = new SQLException("Connection lost", "08006");
        SundbDdlMetadata disconnected = new SundbDdlMetadata(catalogConnection(null, (sql, parameters) -> {
            Assertions.assertTrue(sql.contains("INFORMATION_SCHEMA.SEQUENCES"));
            throw failure;
        }));
        Assertions.assertSame(failure, Assertions.assertThrows(SQLException.class, () -> disconnected.listSequences("APP")));
    }

    @Test
    void emptySchemaStaysEmptyWhenUserDictionaryIsUnavailable() throws SQLException {
        SundbDdlMetadata metadata = new SundbDdlMetadata(catalogConnection(null, (sql, parameters) -> {
            if (sql.contains("INFORMATION_SCHEMA.SEQUENCES")) return emptyRows();
            throw new SQLException("Missing view", "42S02");
        }));
        Assertions.assertTrue(metadata.listSequences("OTHER").isEmpty());
        SQLException missing = Assertions.assertThrows(SQLException.class, () -> metadata.getSequenceSource("OTHER", "S"));
        Assertions.assertTrue(missing.getMessage().contains("OTHER.S"));
    }

    @FunctionalInterface
    private interface CatalogQuery {
        ResultSet execute(String sql, Map<Integer, String> parameters) throws SQLException;
    }

    private static Connection catalogConnection(DatabaseMetaData jdbcMetadata, CatalogQuery query) {
        return proxy(Connection.class, (connection, method, args) -> switch (method.getName()) {
            case "getMetaData" -> jdbcMetadata;
            case "prepareStatement" -> {
                String sql = (String) args[0];
                Map<Integer, String> parameters = new HashMap<>();
                yield proxy(PreparedStatement.class, (statement, operation, parametersArgs) -> switch (operation.getName()) {
                    case "setString" -> parameters.put((Integer) parametersArgs[0], (String) parametersArgs[1]);
                    case "executeQuery" -> query.execute(sql, parameters);
                    default -> defaultValue(operation.getReturnType());
                });
            }
            default -> defaultValue(method.getReturnType());
        });
    }

    private static void setConfiguredDatabase(SundbAgent agent, String database) {
        try {
            Field field = ConfiguredJdbcAgent.class.getDeclaredField("configuredDatabase");
            field.setAccessible(true);
            field.set(agent, database);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    private static DatabaseMetaData metadata(
        ResultSet catalogs,
        ResultSet schemas,
        ResultSet tableTypes,
        ResultSet tables,
        List<String> metadataRequests
    ) {
        return proxy(DatabaseMetaData.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "getCatalogs":
                    return catalogs;
                case "getSchemas":
                    metadataRequests.add("getSchemas:" + args[0]);
                    return schemas;
                case "getTableTypes":
                    return tableTypes;
                case "getTables":
                    for (Object type : (String[]) args[3]) {
                        metadataRequests.add("getTables:" + type);
                    }
                    return tables;
                case "getIdentifierQuoteString":
                    return "\"";
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static Connection connection(List<String> statements, DatabaseMetaData metadata) {
        return proxy(Connection.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "createStatement":
                    return statement(statements);
                case "prepareStatement":
                    statements.add((String) args[0]);
                    return preparedStatement(statements);
                case "getMetaData":
                    return metadata;
                case "getAutoCommit":
                    return true;
                case "isClosed":
                    return false;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static Statement statement(List<String> statements) {
        ResultSet resultSet = emptyRows();
        return proxy(Statement.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "execute":
                    statements.add((String) args[0]);
                    return false;
                case "executeQuery":
                    statements.add((String) args[0]);
                    return resultSet;
                case "getResultSet":
                    return resultSet;
                case "getUpdateCount":
                    return 0;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static PreparedStatement preparedStatement(List<String> statements) {
        ResultSet resultSet = emptyRows();
        return proxy(PreparedStatement.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "executeQuery":
                    return resultSet;
                case "getResultSet":
                    return resultSet;
                case "getUpdateCount":
                    return 0;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static ResultSet schemas(String... names) {
        Object[][] data = new Object[names.length][];
        for (int i = 0; i < names.length; i++) {
            data[i] = new Object[] {names[i]};
        }
        return rows(new String[] {"TABLE_SCHEM"}, data);
    }

    private static ResultSet rows(String[] columns, Object[][] data) {
        final int[] index = {-1};
        return proxy(ResultSet.class, (proxy, method, args) -> {
            switch (method.getName()) {
                case "next":
                    index[0]++;
                    return index[0] < data.length;
                case "getString": {
                    Object cell = cell(data[index[0]], columns, args[0]);
                    return cell == null ? null : cell.toString();
                }
                case "getInt":
                    return ((Number) cell(data[index[0]], columns, args[0])).intValue();
                case "getShort":
                    return ((Number) cell(data[index[0]], columns, args[0])).shortValue();
                case "getBigDecimal":
                    return new BigDecimal(cell(data[index[0]], columns, args[0]).toString());
                case "getBoolean":
                    return cell(data[index[0]], columns, args[0]);
                case "getObject":
                    return cell(data[index[0]], columns, args[0]);
                case "wasNull":
                    return false;
                case "close":
                    return null;
                default:
                    return defaultValue(method.getReturnType());
            }
        });
    }

    private static Object cell(Object[] row, String[] columns, Object selector) {
        int position = selector instanceof Number
            ? ((Number) selector).intValue() - 1
            : Arrays.asList(columns).indexOf((String) selector);
        return row[position];
    }

    private static ResultSet emptyRows() {
        return rows(new String[0], new Object[0][]);
    }

    private static <T> T proxy(Class<T> type, InvocationHandler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, handler));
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
}

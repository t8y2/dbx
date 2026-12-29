package com.dbx.agent.oscar;

import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.test.TestSupport;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.ResultSet;
import java.util.Arrays;
import java.util.List;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class OscarAgentTest {
    @Test
    void declaresOscarJdbcProfile() {
        JdbcAgentProfile profile = OscarAgent.OSCAR_PROFILE;

        Assertions.assertEquals("com.oscar.Driver", profile.getDriverClass());
        Assertions.assertEquals("jdbc:oscar://{host}:{port}/{database}", profile.getUrlTemplate());
        Assertions.assertEquals(2003, profile.getDefaultPort());
    }

    @Test
    void deduplicatesDatabaseNamesIgnoringCaseAndPreservesJdbcCasing() {
        List<DatabaseInfo> databases = OscarAgent.deduplicateDatabases(List.of(
            new DatabaseInfo("OSRDB"),
            new DatabaseInfo("osrdb"),
            new DatabaseInfo("REPORTING")
        ));

        Assertions.assertEquals(
            List.of("OSRDB", "REPORTING"),
            databases.stream().map(DatabaseInfo::getName).toList()
        );
    }

    @Test
    void includesColumnCommentsInTableDdl() {
        Assertions.assertTrue(new OscarAgent().includeColumnCommentsInTableDdl());
    }

    @Test
    void getTableDdlIncludesTableAndColumnComments() {
        DatabaseMetaData metadata = proxy(DatabaseMetaData.class, (proxy, method, args) -> switch (method.getName()) {
            case "getTableTypes" -> rows(new String[] {"TABLE_TYPE"}, new Object[][] {{"TABLE"}});
            case "getTables" -> rows(
                new String[] {"TABLE_NAME", "TABLE_TYPE", "REMARKS"},
                new Object[][] {{"ORDERS", "TABLE", "系统-字典表"}}
            );
            case "getIndexInfo", "getImportedKeys" -> emptyRows();
            case "getPrimaryKeys" -> rows(new String[] {"COLUMN_NAME"}, new Object[][] {{"ID"}});
            case "getColumns" -> rows(
                new String[] {"COLUMN_NAME", "TYPE_NAME", "NULLABLE", "COLUMN_DEF", "REMARKS", "COLUMN_SIZE", "DECIMAL_DIGITS"},
                new Object[][] {
                    {"ID", "BIGINT", DatabaseMetaData.columnNoNulls, null, "主键", null, null},
                    {"VERSION", "INT", DatabaseMetaData.columnNoNulls, "0", "乐观锁", null, null},
                    {"NAME", "VARCHAR", DatabaseMetaData.columnNullable, null, "角色'名称", 50, null},
                    {"EMPTY", "INT", DatabaseMetaData.columnNullable, null, "   ", null, null}
                }
            );
            default -> defaultValue(method.getReturnType());
        });
        OscarAgent agent = new OscarAgent();
        TestSupport.setPrivateConnection(agent, connection(metadata));

        String ddl = agent.getTableDdl("APP", "ORDERS");

        Assertions.assertEquals(
            "CREATE TABLE \"APP\".\"ORDERS\" (\n"
                + "  \"ID\" BIGINT NOT NULL,\n"
                + "  \"VERSION\" INT NOT NULL DEFAULT 0,\n"
                + "  \"NAME\" VARCHAR(50),\n"
                + "  \"EMPTY\" INT,\n"
                + "  PRIMARY KEY (\"ID\")\n"
                + ");\n"
                + "\nCOMMENT ON TABLE \"APP\".\"ORDERS\" IS '系统-字典表';"
                + "\nCOMMENT ON COLUMN \"APP\".\"ORDERS\".\"ID\" IS '主键';"
                + "\nCOMMENT ON COLUMN \"APP\".\"ORDERS\".\"VERSION\" IS '乐观锁';"
                + "\nCOMMENT ON COLUMN \"APP\".\"ORDERS\".\"NAME\" IS '角色''名称';",
            ddl
        );
    }

    private static Connection connection(DatabaseMetaData metadata) {
        return proxy(Connection.class, (proxy, method, args) -> switch (method.getName()) {
            case "getMetaData" -> metadata;
            case "getAutoCommit" -> true;
            case "isClosed" -> false;
            case "close" -> null;
            default -> defaultValue(method.getReturnType());
        });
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
                case "getObject":
                    return cell(data[index[0]], columns, args[0]);
                case "getInt": {
                    Object cell = cell(data[index[0]], columns, args[0]);
                    return cell instanceof Number ? ((Number) cell).intValue() : 0;
                }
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

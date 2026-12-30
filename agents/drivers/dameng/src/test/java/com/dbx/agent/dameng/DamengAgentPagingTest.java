package com.dbx.agent.dameng;

import com.dbx.agent.JsonRpcServer;
import com.dbx.agent.test.TestSupport;
import dm.jdbc.driver.DmdbTimestamp;
import org.junit.jupiter.api.Test;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Statement;
import java.sql.Types;
import javax.sql.rowset.serial.SerialBlob;
import javax.sql.rowset.serial.SerialClob;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class DamengAgentPagingTest {
    @Test
    void backupCursorPreservesVarchar2LeadingZerosWhenDriverReportsNumeric() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(
            agent, singleValueConnection("CODE", Types.NUMERIC, java.math.BigDecimal.ONE, "001", null, "VARCHAR2")
        );
        JsonRpcServer server = new JsonRpcServer(agent);
        String begin = handleRequest(server, """
            {"jsonrpc":"2.0","id":1,"method":"begin_manual_transaction","params":{}}
            """);
        assertTrue(begin.contains("\"manualTransactionPinned\":true"), begin);
        String page = handleRequest(server, """
            {"jsonrpc":"2.0","id":2,"method":"execute_query_page","params":{"sql":"SELECT CODE FROM sample","pageSize":1}}
            """);
        assertTrue(page.contains("\"rows\":[[\"001\"]]"), page);
        String rollback = handleRequest(server, """
            {"jsonrpc":"2.0","id":3,"method":"rollback_manual_transaction","params":{}}
            """);
        assertTrue(rollback.contains("\"ok\":true"), rollback);
    }

    @Test
    void executeQueryPageSerializesBitValuesAsNumericBytes() {
        assertBitResponse(Boolean.FALSE, "0");
        assertBitResponse(Boolean.TRUE, "1");
    }

    @Test
    void executeQueryPagePreservesNullBitAndBooleanValues() {
        String nullBitResponse = executeSingleValueQuery("FLAG", Types.BIT, null, null, null);
        String booleanResponse = executeSingleValueQuery("FLAG", Types.BOOLEAN, Boolean.TRUE, null, null);

        assertFalse(nullBitResponse.contains("\"error\""), nullBitResponse);
        assertTrue(nullBitResponse.contains("\"rows\":[[null]]"), nullBitResponse);
        assertFalse(booleanResponse.contains("\"error\""), booleanResponse);
        assertTrue(booleanResponse.contains("\"rows\":[[true]]"), booleanResponse);
    }

    @Test
    void executeQueryPageStringifiesTimestampValuesBeforeJsonRpcSerialization() {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(
            agent,
            singleValueConnection(
                "CURRENT_TIMESTAMP",
                Types.TIMESTAMP,
                DmdbTimestamp.valueOf("2026-05-20 12:34:56.123456789"),
                null,
                null
            )
        );
        JsonRpcServer server = new JsonRpcServer(agent);

        String response = handleRequest(server, """
            {
              "jsonrpc": "2.0",
              "id": 1,
              "method": "execute_query_page",
              "params": {
                "sql": "SELECT CURRENT_TIMESTAMP",
                "schema": "SYS",
                "pageSize": 100
              }
            }
            """);

        assertFalse(response.contains("\"error\""), response);
        assertTrue(response.contains("2026-05-20 12:34:56.123456"), response);
    }

    @Test
    void executeQueryPageReadsClobValuesAsText() throws Exception {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(
            agent,
            singleValueConnection(
                "content",
                Types.CLOB,
                new SerialClob("真实文本".toCharArray()),
                "真实文本",
                null
            )
        );
        JsonRpcServer server = new JsonRpcServer(agent);

        String response = handleRequest(server, """
            {
              "jsonrpc": "2.0",
              "id": 1,
              "method": "execute_query_page",
              "params": {
                "sql": "SELECT content FROM sample",
                "schema": "SYS",
                "pageSize": 100
              }
            }
            """);

        assertFalse(response.contains("\"error\""), response);
        assertTrue(response.contains("真实文本"), response);
        assertFalse(response.contains("SerialClob"), response);
    }

    @Test
    void executeQueryPageFormatsBlobValuesAsHexText() throws Exception {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(
            agent,
            singleValueConnection(
                "payload",
                Types.BLOB,
                new SerialBlob(new byte[]{0x01, 0x2A, (byte) 0xFF}),
                null,
                new byte[]{0x01, 0x2A, (byte) 0xFF}
            )
        );
        JsonRpcServer server = new JsonRpcServer(agent);

        String response = handleRequest(server, """
            {
              "jsonrpc": "2.0",
              "id": 1,
              "method": "execute_query_page",
              "params": {
                "sql": "SELECT payload FROM sample",
                "schema": "SYS",
                "pageSize": 100
              }
            }
            """);

        assertFalse(response.contains("\"error\""), response);
        assertTrue(response.contains("0x012aff"), response);
        assertFalse(response.contains("SerialBlob"), response);
    }

    private static void assertBitResponse(Boolean value, String expected) {
        String response = executeSingleValueQuery("FLAG", Types.BIT, value, null, null);

        assertFalse(response.contains("\"error\""), response);
        assertTrue(response.contains("\"rows\":[[" + expected + "]]"), response);
        assertFalse(response.contains("\"rows\":[[" + value + "]]"), response);
    }

    private static String executeSingleValueQuery(
        String columnLabel,
        int sqlType,
        Object objectValue,
        String stringValue,
        byte[] bytesValue
    ) {
        DamengAgent agent = new DamengAgent();
        TestSupport.setPrivateConnection(
            agent,
            singleValueConnection(columnLabel, sqlType, objectValue, stringValue, bytesValue)
        );
        return handleRequest(new JsonRpcServer(agent), """
            {
              "jsonrpc": "2.0",
              "id": 1,
              "method": "execute_query_page",
              "params": {
                "sql": "SELECT FLAG FROM sample",
                "schema": "SYS",
                "pageSize": 100
              }
            }
            """);
    }

    private static Connection singleValueConnection(
        String columnLabel,
        int sqlType,
        Object objectValue,
        String stringValue,
        byte[] bytesValue
    ) {
        return singleValueConnection(columnLabel, sqlType, objectValue, stringValue, bytesValue, null);
    }

    private static Connection singleValueConnection(
        String columnLabel,
        int sqlType,
        Object objectValue,
        String stringValue,
        byte[] bytesValue,
        String typeName
    ) {
        Statement statement = singleValueStatement(columnLabel, sqlType, objectValue, stringValue, bytesValue, typeName);
        boolean[] autoCommit = {true};
        return proxy(Connection.class, (method, args) -> {
            String name = method.getName();
            if ("createStatement".equals(name)) {
                return statement;
            }
            if ("getAutoCommit".equals(name)) {
                return autoCommit[0];
            }
            if ("setAutoCommit".equals(name)) {
                autoCommit[0] = (boolean) args[0];
                return null;
            }
            if ("commit".equals(name) || "rollback".equals(name) || "close".equals(name)) {
                return null;
            }
            if ("isClosed".equals(name)) {
                return false;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static Statement singleValueStatement(
        String columnLabel,
        int sqlType,
        Object objectValue,
        String stringValue,
        byte[] bytesValue,
        String typeName
    ) {
        ResultSet resultSet = singleValueResultSet(columnLabel, sqlType, objectValue, stringValue, bytesValue, typeName);
        return proxy(Statement.class, (method, args) -> {
            String name = method.getName();
            if ("execute".equals(name)) {
                return true;
            }
            if ("getResultSet".equals(name)) {
                return resultSet;
            }
            if ("getUpdateCount".equals(name)) {
                return 0;
            }
            if ("setMaxRows".equals(name) || "setFetchSize".equals(name) || "close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSet singleValueResultSet(
        String columnLabel,
        int sqlType,
        Object objectValue,
        String stringValue,
        byte[] bytesValue,
        String typeName
    ) {
        final int[] index = {-1};
        ResultSetMetaData metadata = singleValueMetadata(columnLabel, sqlType, typeName);
        return proxy(ResultSet.class, (method, args) -> {
            String name = method.getName();
            if ("next".equals(name)) {
                index[0] += 1;
                return index[0] == 0;
            }
            if ("getMetaData".equals(name)) {
                return metadata;
            }
            if ("getObject".equals(name)) {
                return objectValue;
            }
            if ("getBoolean".equals(name)) {
                if (objectValue instanceof Boolean value) {
                    return value;
                }
                if (objectValue instanceof Number value) {
                    return value.intValue() != 0;
                }
                return false;
            }
            if ("getByte".equals(name)) {
                if (objectValue instanceof Boolean value) {
                    return value ? (byte) 1 : (byte) 0;
                }
                if (objectValue instanceof Number value) {
                    return value.byteValue();
                }
                return (byte) 0;
            }
            if ("getBigDecimal".equals(name)) {
                return objectValue;
            }
            if ("getString".equals(name)) {
                return stringValue;
            }
            if ("getBytes".equals(name)) {
                return bytesValue;
            }
            if ("wasNull".equals(name)) {
                return objectValue == null && stringValue == null && bytesValue == null;
            }
            if ("close".equals(name)) {
                return null;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static ResultSetMetaData singleValueMetadata(String columnLabel, int sqlType, String typeName) {
        return proxy(ResultSetMetaData.class, (method, args) -> {
            String name = method.getName();
            if ("getColumnCount".equals(name)) {
                return 1;
            }
            if ("getColumnLabel".equals(name)) {
                return columnLabel;
            }
            if ("getColumnTypeName".equals(name)) {
                return typeName;
            }
            if ("getColumnType".equals(name)) {
                return sqlType;
            }
            return defaultValue(method.getReturnType());
        });
    }

    private static String handleRequest(JsonRpcServer server, String request) {
        try {
            Method method = JsonRpcServer.class.getDeclaredMethod("handleRequest", String.class);
            method.setAccessible(true);
            return (String) method.invoke(server, request);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static <T> T proxy(Class<T> type, MethodHandler handler) {
        InvocationHandler invocationHandler = new InvocationHandler() {
            @Override
            public Object invoke(Object proxy, Method method, Object[] args) {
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
        Object handle(Method method, Object[] args);
    }
}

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
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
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
    void enablesSslFromConnectionParams() {
        ConnectParams params = new ConnectParams();
        params.setHost("db.example.com");
        params.setPort(50001);
        params.setDatabase("SAMPLE");
        params.setSsl(true);

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertEquals("true", properties.getProperty("sslConnection"));
        assertNull(properties.getProperty("sslTrustStoreLocation"));
    }

    @Test
    void leavesSslOffWhenNotRequested() {
        ConnectParams params = new ConnectParams();
        params.setHost("db.example.com");
        params.setPort(50000);
        params.setDatabase("SAMPLE");

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertNull(properties.getProperty("sslConnection"));
    }

    @Test
    void sslUrlParamsWinOverConnectionParams() {
        ConnectParams params = new ConnectParams();
        params.setUrl_params("sslConnection=false");
        params.setSsl(true);

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertNull(properties.getProperty("sslConnection"));
    }

    @Test
    void dropsUserAndPasswordWhenUrlDeclaresThem() {
        ConnectParams params = new ConnectParams();
        params.setHost("DSN4DRDA.Wal-Mart.com");
        params.setPort(59854);
        params.setDatabase("DSN4");
        params.setUsername("DB2ITMCN");
        params.setPassword("secret");
        params.setUrl_params("securityMechanism=18;sslConnection=true;user=DB2ITMCN");

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        // Only keys the URL declares are dropped; password stays in Properties.
        assertNull(properties.getProperty("user"));
        assertEquals("secret", properties.getProperty("password"));
    }

    @Test
    void keepsUserAndPasswordWhenUrlDoesNotDeclareThem() {
        ConnectParams params = new ConnectParams();
        params.setUsername("DB2ITMCN");
        params.setPassword("secret");
        params.setUrl_params("sslConnection=true");

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertEquals("DB2ITMCN", properties.getProperty("user"));
        assertEquals("secret", properties.getProperty("password"));
    }

    @Test
    void dropsDuplicatedPropertiesWhenConnectionStringDeclaresThem() {
        ConnectParams params = new ConnectParams();
        params.setUsername("DB2ITMCN");
        params.setPassword("secret");
        params.setConnection_string(
            "jdbc:db2://host:50001/SAMPLE:user=DB2ITMCN;password=secret;sslConnection=true;");

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertNull(properties.getProperty("user"));
        assertNull(properties.getProperty("password"));
    }

    @Test
    void dropsSslPropertiesWhenConnectionStringDeclaresThem() {
        ConnectParams params = new ConnectParams();
        params.setSsl(true);
        params.setConnection_string(
            "jdbc:db2://host:50001/SAMPLE:sslConnection=true;sslTrustStoreLocation=C:/t.jks;");

        Properties properties = new Db2Agent().buildConnectionProperties(params);

        assertNull(properties.getProperty("sslConnection"));
    }

    @Test
    void buildsTrustStoreFromPemCaCertificate() throws Exception {
        Path pem = writeTempFile("ca", PEM_CERT);
        try {
            ConnectParams params = new ConnectParams();
            params.setSsl(true);
            params.setCa_cert_path(pem.toString());

            Properties properties = new Db2Agent().buildConnectionProperties(params);

            assertEquals("true", properties.getProperty("sslConnection"));
            assertEquals("PKCS12", properties.getProperty("sslTrustStoreType"));
            String location = properties.getProperty("sslTrustStoreLocation");
            assertNotNull(location);
            assertTrue(Files.exists(Paths.get(location)));
            assertNotNull(properties.getProperty("sslTrustStorePassword"));
        } finally {
            Files.deleteIfExists(pem);
        }
    }

    @Test
    void buildsKeyStoreFromPemClientCertificateAndKey() throws Exception {
        Path cert = writeTempFile("client-cert", PEM_CERT);
        Path key = writeTempFile("client-key", PEM_KEY);
        try {
            ConnectParams params = new ConnectParams();
            params.setSsl(true);
            params.setClient_cert_path(cert.toString());
            params.setClient_key_path(key.toString());

            Properties properties = new Db2Agent().buildConnectionProperties(params);

            assertEquals("true", properties.getProperty("sslConnection"));
            assertEquals("PKCS12", properties.getProperty("sslKeyStoreType"));
            String location = properties.getProperty("sslKeyStoreLocation");
            assertNotNull(location);
            assertTrue(Files.exists(Paths.get(location)));
            assertNotNull(properties.getProperty("sslKeyStorePassword"));
        } finally {
            Files.deleteIfExists(cert);
            Files.deleteIfExists(key);
        }
    }

    @Test
    void rejectsNonPemCaCertificateWithHint() throws Exception {
        Path binary = writeTempFile("ca", "not a pem file");
        try {
            ConnectParams params = new ConnectParams();
            params.setSsl(true);
            params.setCa_cert_path(binary.toString());

            IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> new Db2Agent().buildConnectionProperties(params));
            assertTrue(error.getMessage().contains("sslTrustStoreLocation"));
        } finally {
            Files.deleteIfExists(binary);
        }
    }

    @Test
    void requiresClientCertificateAndKeyTogether() throws Exception {
        Path pem = writeTempFile("ca", PEM_CERT);
        try {
            ConnectParams params = new ConnectParams();
            params.setSsl(true);
            params.setClient_cert_path(pem.toString());

            IllegalArgumentException error = assertThrows(IllegalArgumentException.class,
                () -> new Db2Agent().buildConnectionProperties(params));
            assertTrue(error.getMessage().contains("must be provided together"));
        } finally {
            Files.deleteIfExists(pem);
        }
    }

    @Test
    void skipsTrustStoreWhenUrlParamsDeclareOne() throws Exception {
        Path pem = writeTempFile("ca", PEM_CERT);
        try {
            ConnectParams params = new ConnectParams();
            params.setSsl(true);
            params.setCa_cert_path(pem.toString());
            params.setUrl_params("sslTrustStoreLocation=C:/certs/custom.jks");

            Properties properties = new Db2Agent().buildConnectionProperties(params);

            assertNull(properties.getProperty("sslTrustStoreLocation"));
        } finally {
            Files.deleteIfExists(pem);
        }
    }

    private static final String PEM_CERT = """
        -----BEGIN CERTIFICATE-----
        MIIDDTCCAfWgAwIBAgIUDSvCm7ksP7wBduSaJbdfsUPzKGMwDQYJKoZIhvcNAQEL
        BQAwFjEUMBIGA1UEAwwLZGJ4LXRlc3QtY2EwHhcNMjYxMTI1MDE0OTQ5WhcNMzYx
        MTIyMDE0OTQ5WjAWMRQwEgYDVQQDDAtkYngtdGVzdC1jYTCCASIwDQYJKoZIhvcN
        AQEBBQADggEPADCCAQoCggEBALCaWb2rYFIjyJX/J75X94HlB50eXkTB/eSWrrA+
        8KnarR7Dell09zLkqIJr7k66hq8Xu+vac0K4VMdgENu7LZ1J44pnnsf4PbwHDSSn
        4nxked9trji321ymNj7/lGb1oGwYRQy34NEhRfaHA2khgb0iX59GFWsKB0Sooa5r
        LQeN5MN4Zdue2n6X1GUFPxvuTXF+Mywk3bUDuerotsbSG0WrWYV6R+E83JfSDa8C
        bQUH2RjyvLqcEKgWCEruukn83KEdd0+41pqjLqKbHjso8vJ2CUqS22e/DwHwz94r
        tg2Zji+6wPqEGy+cvwBWWijgQ3ejEyiL3dN5XCjjhnoK+XkCAwEAAaNTMFEwHQYD
        VR0OBBYEFLOVrVpaslMnGcTS38BXkblQ5I05MB8GA1UdIwQYMBaAFLOVrVpaslMn
        GcTS38BXkblQ5I05MA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEB
        ACjck4TfCD5DHd/Tb2kssVd1CDvQj6X48J4IcERkJy6189qr2LM46tQYF5ZFs2ZF
        YeK57GguZrLZ/FqVdhwgca+N37i1kV81A7bLaA2CDeP9vyJKionpnl3zEGJ0Ai2h
        fyQwSaq18x/iLQawK/Cd0WgLYOMfnnsq1Pf9XmgKbcpBvXBD8BSCZZHK8Ndjk53M
        8XCjn0ey8kyn7ySBYunIkNqsokRy2nMp7WTvxKTb/a6oaGw/ZeD5ztZT/aDOn7LH
        yaSWivTyYGn/5lQBAG34dVov9DMY4/JU5/c2tW197MIRu7Uwn+XU9448u2longP9
        xjexeqiSgHCcU1IZZvKni+w=
        -----END CERTIFICATE-----
        """;

    private static final String PEM_KEY = """
        -----BEGIN PRIVATE KEY-----
        MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCwmlm9q2BSI8iV
        /ye+V/eB5QedHl5Ewf3klq6wPvCp2q0ew3pZdPcy5KiCa+5OuoavF7vr2nNCuFTH
        YBDbuy2dSeOKZ57H+D28Bw0kp+J8ZHnfba44t9tcpjY+/5Rm9aBsGEUMt+DRIUX2
        hwNpIYG9Il+fRhVrCgdEqKGuay0HjeTDeGXbntp+l9RlBT8b7k1xfjMsJN21A7nq
        6LbG0htFq1mFekfhPNyX0g2vAm0FB9kY8ry6nBCoFghK7rpJ/NyhHXdPuNaaoy6i
        mx47KPLydglKkttnvw8B8M/eK7YNmY4vusD6hBsvnL8AVloo4EN3oxMoi93TeVwo
        44Z6Cvl5AgMBAAECggEAAVXRauEyU7yohhXNR5+jo+xG3/W8UbnDwSgwfu2i5S3d
        lDd3I9kCC3T2HzJQtXCslwNPbOuUZoM9RNqhlf+2yxMlcMTyyuFCGjtVapsIV9ds
        ondSU2R0eKFbFKPbC+I8icSvNPbo8LvXKxN/P5q8v+DUJ0Cg5dPIFUlPG6H8z6tM
        PEgZGKNdc8CQ2hT2V98ugwbLCKIcuAE0p/fZO0+PP6nxcWtvzCG8BX0rYzTnhjOv
        dhCkwpjEGdDPRQlNZhAqw79VdI3L5/cIAdxI+gL00xpCMqYJc/rjzoryWVom+H/p
        ECKCUAN59HTsA/s9NTlS4aep0C2YGDXebeB0tIfQjwKBgQDu7TYwqZEG7dqnC7tY
        ts0AMEYf2WCXBVLm6BD1Ad0EfAT/cnMI7LQdAgYNvjdgJS2C9m2VK36IN9Hw4dfu
        JaP6NmR0wxK+aC4+Fqe53avMSVd3mIG6POvQJHYDgFQxb/8bQsl6CHZmm4GoWL3e
        LpcA00JVkR1waFK3ITe5SyQjqwKBgQC9OQZW6gBYzOtdEAU5Zy8NmWicA+b31jhc
        m8TLwv+mTQnAcR7mUHs8f72Y7tWFtzAEHdDvHrsCU2E88nsPomA03eJ+3Jl1Dxk/
        pmg9NHMpNqNzhP9ArJXf1h2ZUnmUS4R1fEaNMr5qeU28CFX/OdFX1fQAlGEcqfFb
        ie0dh38zawKBgCdb1E134XguvpI+EIKwulyJl0Ov34WBTwLSv9hckjgm5fvesqyJ
        sbIFn1GsQBsKhNDKH4svOwzdhSwVSCjm8nhJdYr2h6PuLY/003R+28ovWsVMzjIL
        zxzepMI25aevN2saOW5s7nRAsb81vzFWo3FzW74UxbC6vsWEJ1XS1wU5AoGAbml0
        4og+VZKVD8OGWN11nkjSup6oShtM3fTim0cYZ5ByTUF0l02E62NaXX+XRiQDN5Oy
        U6Up2AyRI8AVwKSt4ItMW1wbiyuZPwO5tWUCgZzpOUH0s2dBONA2iz2NxdNe4jL2
        8/MVGwnXKw3uKDQzjD5C14e9Nr2PISvVGTL0LSsCgYEAnUTstTJO8a94hehieydO
        gRO39Z966Tu33q+e51i7KspbQidtemgRlgDudwl5q2Ul5D9GRxX78L6HyC7EJBQK
        alrvdlZpqxsDgTukNLfd4YxOSbypcpssIb+Wl1q1YunZoWdnd5tHnc/0bc9jexBX
        iVoQuQuLC+vUZmooBAEkuvE=
        -----END PRIVATE KEY-----
        """;

    private static Path writeTempFile(String prefix, String content) throws Exception {
        Path file = Files.createTempFile(prefix, ".pem");
        Files.writeString(file, content);
        return file;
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
    void listDatabasesUsesCurrentServerSpecialRegister() {
        Db2Agent agent = new Db2Agent();
        AtomicReference<String> executedSql = new AtomicReference<>();
        TestSupport.setPrivateConnection(agent, connection(executedSql, rows(row("1", "DSN4"))));

        List<com.dbx.agent.DatabaseInfo> databases = agent.listDatabases();

        assertEquals(1, databases.size());
        // DB2 special registers take a space, not an underscore. The underscored
        // form is parsed as a column and fails with SQLCODE=-206 / SQLSTATE=42703.
        assertEquals("SELECT CURRENT SERVER FROM SYSIBM.SYSDUMMY1", executedSql.get());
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
}

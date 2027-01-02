package com.dbx.agent.uxdb;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.test.JdbcMetadataSqlFake;
import com.dbx.agent.test.TestSupport;
import org.junit.jupiter.api.Test;
import java.io.IOException;
import java.lang.reflect.Field;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.util.Arrays;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class UxdbAgentTest {
    @Test
    void profileUsesOfficialJdbcSettings() {
        assertEquals("com.uxsino.uxdb.Driver", UxdbAgent.UXDB_PROFILE.getDriverClass());
        assertEquals("ux_catalog", UxdbAgent.UXDB_PROFILE.getCatalogSchema());
        assertEquals("ux_catalog.ux_database", UxdbAgent.UXDB_PROFILE.catalogRelation("database"));
        assertEquals(
            "jdbc:uxdb://localhost:52025/uxdb",
            UxdbAgent.UXDB_PROFILE.buildUrl(new ConnectParams("localhost", 0, "uxdb", "uxdb", "", "", "", false))
        );
    }

    @Test
    void usesPostgresStyleSchemaSearchPath() {
        assertEquals("SET search_path TO \"public\"", new UxdbAgent().setSchemaSQL("public"));
        assertEquals("RESET search_path", new UxdbAgent().resetSchemaSQL());
    }

    @Test
    void resolvesDriverScramAuthenticatorWithOngresScramClasses() throws Exception {
        Class<?> authenticator = Class.forName("com.uxsino.uxdb.jre7.sasl.ScramAuthenticator");
        Field[] fields = authenticator.getDeclaredFields();
        assertTrue(
            Arrays.stream(fields).anyMatch((field) -> field.getType().getName().equals("com.ongres.scram.client.ScramClient")),
            "ScramAuthenticator must link the ongres ScramClient from the packaged runtime dependencies"
        );
        assertEquals("com.ongres.scram.client.ScramClient", Class.forName("com.ongres.scram.client.ScramClient").getName());
    }

    @Test
    void listIndexesSelectsPartialIndexPredicateWithUxCatalog() {
        UxdbAgent agent = new UxdbAgent();
        TestSupport.setPrivateConnection(agent, JdbcMetadataSqlFake.connection());

        agent.listIndexes("public", "orders");

        String sql = String.join("\n", JdbcMetadataSqlFake.statements);
        assertTrue(sql.contains("ux_catalog.ux_get_expr(ix.indpred, ix.indrelid) AS filter_expr"), sql);
        assertFalse(sql.contains("pg_catalog"), sql);
    }

    @Test
    void failedLoginClosesPendingSocketsAndRejectsLateFactoriesBeforeTheyConnect() throws Exception {
        String attemptUrl = "jdbc:dbx-uxdb-failed-login:fixture";
        var driver = new com.uxsino.uxdb.Driver() {
            UxdbLoginSockets.TrackingFactory factory;
            Socket pending;

            @Override
            public Connection connect(String url, Properties info) throws SQLException {
                if (!attemptUrl.equals(url)) return null;
                factory = new UxdbLoginSockets.TrackingFactory(info);
                try {
                    pending = factory.createSocket();
                } catch (IOException error) {
                    throw new SQLException(error);
                }
                throw new SQLTimeoutException("fixture");
            }
        };
        DriverManager.registerDriver(driver);
        try (ServerSocket listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            var properties = new Properties();
            assertThrows(SQLTimeoutException.class, () -> UxdbLoginSockets.connect(attemptUrl, properties));
            assertTrue(driver.pending.isClosed());
            // 登录线程可能已取得工厂，也可能在调用方超时返回后才开始初始化。
            var late = new UxdbLoginSockets.TrackingFactory(properties);
            for (var factory : Arrays.asList(driver.factory, late)) {
                assertThrows(IOException.class, factory::createSocket);
                assertThrows(IOException.class, () -> factory.createSocket(listener.getInetAddress(), listener.getLocalPort()));
            }
            listener.setSoTimeout(250);
            assertThrows(SocketTimeoutException.class, listener::accept);
        } finally {
            DriverManager.deregisterDriver(driver);
        }
    }
}

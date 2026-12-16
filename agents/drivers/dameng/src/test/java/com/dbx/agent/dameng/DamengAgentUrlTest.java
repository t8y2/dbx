package com.dbx.agent.dameng;

import com.dbx.agent.ConnectParams;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import java.lang.reflect.Method;

class DamengAgentUrlTest {
    @Test
    void omitsDatabasePathWhenDatabaseIsBlank() throws Exception {
        String url = invokeBuildUrl(new ConnectParams("127.0.0.1", 5236, "", "SYSDBA", "pwd", "", "", false));

        Assertions.assertEquals("jdbc:dm://127.0.0.1:5236", url);
    }

    @Test
    void appendsDatabasePathWhenDatabaseIsProvided() throws Exception {
        String url = invokeBuildUrl(new ConnectParams("127.0.0.1", 5236, "MAIN", "SYSDBA", "pwd", "", "", false));

        Assertions.assertEquals("jdbc:dm://127.0.0.1:5236/MAIN", url);
    }

    @Test
    void rebuildsLegacyDbxUrlFromConnectionFields() throws Exception {
        ConnectParams params = new ConnectParams(
            "127.0.0.1",
            5236,
            "MAIN",
            "SYSDBA",
            "pwd",
            "",
            "dm://SYSDBA:SYSDBA@legacy-host:5236/OLD",
            false
        );

        String url = invokeBuildUrl(params);

        Assertions.assertEquals("jdbc:dm://127.0.0.1:5236/MAIN", url);
    }

    @Test
    void usesCompleteCustomJdbcUrlWithoutRewritingIt() throws Exception {
        ConnectParams params = new ConnectParams(
            "ignored",
            5236,
            "IGNORED",
            "",
            "",
            "ssl=true",
            "jdbc:dm6://dm6.internal:5237/MAIN?compatibleMode=oracle",
            false
        );

        String url = invokeBuildUrl(params);

        Assertions.assertEquals("jdbc:dm6://dm6.internal:5237/MAIN?compatibleMode=oracle", url);
    }

    @Test
    void appendsDmJdbcUrlParameters() throws Exception {
        String url = invokeBuildUrl(new ConnectParams(
            "127.0.0.1",
            5236,
            "",
            "SYSDBA",
            "pwd",
            "?sslFilesPath=/Users/test/dmcert&sslkeystorePass=secret",
            "",
            false
        ));

        Assertions.assertEquals(
            "jdbc:dm://127.0.0.1:5236?sslFilesPath=/Users/test/dmcert&sslkeystorePass=secret",
            url
        );
    }

    @Test
    void openConnectionPassesCustomDriverPropertiesToDriverManager() throws Exception {
        String captureUrl = "jdbc:dm-capture-props://127.0.0.1:5236/MAIN";
        java.util.Properties[] captured = new java.util.Properties[1];
        java.sql.Driver capturingDriver = new java.sql.Driver() {
            @Override
            public java.sql.Connection connect(String url, java.util.Properties info) {
                if (!acceptsURL(url)) return null;
                captured[0] = new java.util.Properties();
                if (info != null) captured[0].putAll(info);
                return (java.sql.Connection) java.lang.reflect.Proxy.newProxyInstance(
                    getClass().getClassLoader(),
                    new Class<?>[]{java.sql.Connection.class},
                    (proxy, method, args) -> "close".equals(method.getName()) ? null : false
                );
            }
            @Override public boolean acceptsURL(String url) { return captureUrl.equals(url); }
            @Override public java.sql.DriverPropertyInfo[] getPropertyInfo(String url, java.util.Properties info) { return new java.sql.DriverPropertyInfo[0]; }
            @Override public int getMajorVersion() { return 1; }
            @Override public int getMinorVersion() { return 0; }
            @Override public boolean jdbcCompliant() { return false; }
            @Override public java.util.logging.Logger getParentLogger() { return java.util.logging.Logger.getGlobal(); }
        };
        java.sql.DriverManager.registerDriver(capturingDriver);
        try {
            ConnectParams params = new ConnectParams("127.0.0.1", 5236, "MAIN", "SYSDBA", "secret", "", captureUrl, false);
            params.setJdbc_driver_properties(java.util.Map.of(" cipherPath ", "/opt/dm/sm", "sm4Mode", "CBC"));
            DamengAgent agent = new DamengAgent();
            try (java.sql.Connection conn = agent.openConnection(params)) {
                Assertions.assertNotNull(conn);
            }
            Assertions.assertNotNull(captured[0]);
            Assertions.assertEquals("SYSDBA", captured[0].getProperty("user"));
            Assertions.assertEquals("secret", captured[0].getProperty("password"));
            Assertions.assertEquals("/opt/dm/sm", captured[0].getProperty("cipherPath"));
            Assertions.assertEquals("CBC", captured[0].getProperty("sm4Mode"));
        } finally {
            java.sql.DriverManager.deregisterDriver(capturingDriver);
        }
    }

    private static String invokeBuildUrl(ConnectParams params) throws Exception {
        Method method = DamengAgent.class.getDeclaredMethod("buildUrl", ConnectParams.class);
        method.setAccessible(true);
        return (String) method.invoke(null, params);
    }
}

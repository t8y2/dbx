package com.dbx.agent.goldendb;

import com.dbx.agent.ConnectParams;
import java.io.IOException;
import java.util.List;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class GoldendbAgentUrlTest {
    @Test
    void preservesExplicitGoldendbClusterJdbcUrlVerbatim() {
        String clusterUrl = "jdbc:goldendb:masterslave://10.0.0.1:5519, 10.0.0.2:5519,10.0.0.3:5519/spn_db"
            + "?characterEncoding=utf8&zeroDateTimeBehavior=convertToNull&allowMultiQueryies=true"
            + "&useBlackList=true&socketTimeout=60000&intervalTime=3000&blackTaskTime=30"
            + "&allowMultiQueries=true&rewriteBatchedStatements=true";
        ConnectParams params = new ConnectParams("127.0.0.1", 3306, "spn_db", "u", "p", "", clusterUrl, false);

        assertEquals(clusterUrl, GoldendbAgent.buildUrl(params));
    }

    @Test
    void ignoresInternalGoldendbDisplaySchemeAndBuildsMysqlUrl() {
        ConnectParams params = new ConnectParams("10.0.0.1", 5519, "spn_db", "u", "p", "", "goldendb://10.0.0.1:5519/spn_db", false);

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519/spn_db?useSSL=false&allowPublicKeyRetrieval=true",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void buildsMultiHostMysqlUrlForBundledDriver() {
        ConnectParams params = new ConnectParams(
            "10.0.0.1:5519, 10.0.0.2:5519, 10.0.0.3",
            5519,
            "spn_db",
            "u",
            "p",
            "?characterEncoding=utf8&socketTimeout=60000",
            "",
            false
        );

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519,10.0.0.2:5519,10.0.0.3:5519/spn_db?useSSL=false&allowPublicKeyRetrieval=true&characterEncoding=utf8&socketTimeout=60000",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void respectsExplicitSslAndPublicKeyParamsInUrlParams() {
        ConnectParams params = new ConnectParams(
            "10.0.0.1",
            5519,
            "spn_db",
            "u",
            "p",
            "useSSL=true&allowPublicKeyRetrieval=false&rewriteBatchedStatements=true",
            "",
            false
        );

        assertEquals(
            "jdbc:mysql://10.0.0.1:5519/spn_db?useSSL=true&allowPublicKeyRetrieval=false&rewriteBatchedStatements=true",
            GoldendbAgent.buildUrl(params)
        );
    }

    @Test
    void externalDriverLoaderRejectsMissingJarFile() {
        IOException error = assertThrows(
            IOException.class,
            () -> GoldendbDriverLoader.loadExternal(List.of("/nonexistent/goldendb-jdbc.jar"), "")
        );
        assertTrue(error.getMessage().contains("Custom GoldenDB JDBC JAR does not exist"));
    }
}

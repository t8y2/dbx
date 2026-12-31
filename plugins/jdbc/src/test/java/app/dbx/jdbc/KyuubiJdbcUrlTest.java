package app.dbx.jdbc;

import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;
import java.util.Map;
import java.util.Properties;

import static org.junit.jupiter.api.Assertions.assertEquals;

@EnabledIfEnvironmentVariable(named = "DBX_KYUUBI_JDBC_JAR", matches = ".+")
final class KyuubiJdbcUrlTest {
    @ParameterizedTest
    @CsvSource({
        "?x=1, kyuubi.engine.type=TRINO, , ",
        ";hivevar:kyuubi.engine.type=%54RINO, , , ",
        "?kyuubi.engine.type=TRINO, , TRINO, ",
        "'', kyuubi.engine.type=TRINO, TRINO, ",
        "?x=1;kyuubi.engine.type=%54RINO, , TRINO, ",
        "?other=foo%3Bkyuubi.engine.type%3DTRINO, , TRINO, ",
        "'#kyuubi.engine.type=trino', , , trino",
        "?kyuubi.engine.type=TRINO#kyuubi.engine.type=ignored=value, , TRINO, ",
        "?kyuubi.engine.type=TRINO;kyuubi.engine.type=SPARK_SQL, , SPARK_SQL, ",
        "'#kyuubi.engine.type=SPARK_SQL', kyuubi.engine.type=TRINO, TRINO, SPARK_SQL"
    })
    void resolvesEngineFromKyuubiJdbcUrl(String suffix, String params, String hiveConf, String hiveVar) throws Exception {
        String url = DbxJdbcPlugin.appendJdbcUrlParams("jdbc:hive2://example.test/default" + suffix, params);
        // 只加载外部Kyuubi 1.12.0驱动解析URL，核对OpenSession使用的两组配置，不建立连接。
        URL jar = Path.of(System.getenv("DBX_KYUUBI_JDBC_JAR")).toUri().toURL();
        try (var loader = new URLClassLoader(new URL[]{jar}, getClass().getClassLoader())) {
            var utils = loader.loadClass("org.apache.kyuubi.jdbc.hive.Utils");
            var parsed = utils.getMethod("extractURLComponents", String.class, Properties.class).invoke(null, url, new Properties());
            var confs = (Map<?, ?>) parsed.getClass().getMethod("getHiveConfs").invoke(parsed);
            var vars = (Map<?, ?>) parsed.getClass().getMethod("getHiveVars").invoke(parsed);
            assertEquals(hiveConf, confs.get("kyuubi.engine.type"));
            assertEquals(hiveVar, vars.get("kyuubi.engine.type"));
        }
    }
}

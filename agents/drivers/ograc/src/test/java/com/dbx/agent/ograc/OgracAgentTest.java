package com.dbx.agent.ograc;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseAgent;
import com.dbx.agent.test.JdbcFakeExecutionBehaviorTest;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class OgracAgentTest extends JdbcFakeExecutionBehaviorTest {
    @Override
    protected DatabaseAgent createAgent() {
        return new OgracAgent();
    }

    @Override
    protected String resultSetSql() {
        return "CALL sample_proc()";
    }

    @Test
    void buildsTheVendorJdbcUrlFromTheConnectionFields() {
        // oGRAC 驱动只认 jdbc:oGRAC:// 与 org.opengauss.Driver，且库名必须作为
        // database 属性传递，不能拼在 URL 路径里。oGRAC 发布包不从 Maven Central
        // 分发，所以 URL 模板与驱动类是这套集成的对外契约。
        ConnectParams params = new ConnectParams("10.1.2.3", 1611, "warehouse", "ogracdba", "secret", "", "", false);

        Assertions.assertEquals("jdbc:oGRAC://10.1.2.3:1611", OgracAgent.OGRAC_PROFILE.buildUrl(params));
        Assertions.assertEquals("org.opengauss.Driver", OgracAgent.OGRAC_PROFILE.getDriverClass());
    }
}

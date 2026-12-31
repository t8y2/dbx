package com.dbx.agent.dameng;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.ExecuteQueryOptions;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

class DamengProcedureLiveTest {
    // 仅在专用 DM8 测试库启用，账号需要在当前模式创建、执行和删除过程的权限。
    @Test
    @EnabledIfEnvironmentVariable(named = "DBX_TEST_DAMENG_URL", matches = "jdbc:dm://.+")
    void readsInOutAndOutFromGeneratedBlock() throws Exception {
        String name = "DBX_DM_" + UUID.randomUUID().toString().substring(0, 8).toUpperCase(Locale.ROOT);
        String[] statements;
        // 与桌面端参数恢复测试共用声明和生成的调用块，只替换本次测试的过程名。
        try (var input = getClass().getResourceAsStream("/routine-call.sql")) {
            assertNotNull(input);
            statements = new String(input.readAllBytes(), StandardCharsets.UTF_8).trim()
                .replace("DBX_DM_12147", name).split("\\R/\\R");
        }
        assertEquals(2, statements.length);

        DamengAgent agent = new DamengAgent();
        agent.connect(new ConnectParams(
            "", 0, "", System.getenv("DBX_TEST_DAMENG_USER"), System.getenv("DBX_TEST_DAMENG_PASSWORD"),
            "", System.getenv("DBX_TEST_DAMENG_URL"), false
        ));
        try (var statement = agent.getConnection().createStatement()) {
            statement.execute(statements[0]);
            try {
                var arguments = agent.executeQuery("""
                    SELECT ARGUMENT_NAME, DATA_TYPE, IN_OUT, DATA_LENGTH, DATA_PRECISION, DATA_SCALE
                    FROM ALL_ARGUMENTS
                    WHERE OWNER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AND OBJECT_NAME = '%s' AND POSITION >= 0
                    ORDER BY SEQUENCE
                    """.formatted(name), null, new ExecuteQueryOptions()).getRows();
                assertEquals(4, arguments.size());
                for (int index : List.of(1, 3)) {
                    var argument = arguments.get(index);
                    assertEquals("DECIMAL", argument.get(1));
                    assertEquals(index == 1 ? "IN/OUT" : "OUT", argument.get(2));
                    assertEquals("9", String.valueOf(argument.get(4) == null ? argument.get(3) : argument.get(4)));
                    assertEquals("2", String.valueOf(argument.get(5)));
                }
                assertEquals("100", String.valueOf(arguments.get(2).get(3)));
                var results = agent.executeQueryResults(statements[1], null, new ExecuteQueryOptions());
                assertEquals(1, results.size());
                var result = results.get(0);
                assertEquals(List.of("P_TOTAL", "P_TEXT", "P_INPUT"), result.getColumns());
                assertEquals(1, result.getRows().size());
                var row = result.getRows().get(0);
                // 先回显过程实际收到的初值，区分传入时丢失小数和回读时丢失小数。
                assertEquals("7.25", String.valueOf(row.get(2)));
                assertEquals("12.25", String.valueOf(row.get(0)));
                assertEquals("it's ok", row.get(1));
            } finally {
                statement.execute("DROP PROCEDURE " + name);
            }
        } finally {
            agent.disconnect();
        }
    }
}

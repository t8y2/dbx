package com.dbx.agent;

import com.google.gson.JsonParser;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class JsonRpcTableCommentTest {
    @Test
    void readsTableCommentThroughRpc() throws Exception {
        DatabaseAgent agent = new ConfiguredJdbcAgent(new JdbcAgentProfile("", "")) {
            @Override
            public String getTableComment(String schema, String table) {
                assertEquals("Sales Team", schema);
                assertEquals("Orders", table);
                return "客户订单";
            }
        };
        var params = JsonParser.parseString("{\"schema\":\"Sales Team\",\"table\":\"Orders\"}").getAsJsonObject();
        assertEquals("客户订单", new JsonRpcServer(agent).dispatchForRuntime("get_table_comment", params));
    }
}

package com.dbx.agent.trino;

import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

/**
 * A Trino server may render an integral DOUBLE as {@code 68} instead of {@code 68.0}.
 *
 * <p>trino-jdbc 471 decodes result values through typed decoders whose {@code DoubleDecoder}
 * only accepts {@code VALUE_NUMBER_FLOAT} and {@code VALUE_STRING}, so such a page fails the
 * whole fetch with {@code SQLException: Error fetching results}. 460 still decodes through the
 * legacy path; {@code build.gradle} pins it for that reason. This test drives the real driver
 * against a stub server that answers exactly that page, so moving back onto a typed-decoder
 * release fails here instead of on a user's query.
 */
class TrinoDoubleEncodingTest {
    private static final String INTEGRAL_DOUBLE_PAGE = "{\"id\":\"q1\",\"infoUri\":\"%s\","
            + "\"columns\":[{\"name\":\"x\",\"type\":\"double\",\"typeSignature\":{\"rawType\":\"double\",\"arguments\":[]}}],"
            + "\"data\":[[68]],"
            + "\"stats\":{\"state\":\"FINISHED\",\"queued\":false,\"scheduled\":true,\"nodes\":1,\"totalSplits\":1,"
            + "\"queuedSplits\":0,\"runningSplits\":0,\"completedSplits\":1,\"cpuTimeMillis\":1,\"wallTimeMillis\":1,"
            + "\"processedRows\":1,\"processedBytes\":1,\"physicalInputBytes\":0,\"peakMemoryBytes\":0,"
            + "\"spilledBytes\":0,\"rootStage\":null}}";

    @Test
    void anIntegralDoubleTokenStillDecodes() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/statement", TrinoDoubleEncodingTest::answer);
        server.start();
        try (Connection connection = DriverManager.getConnection(
                        "jdbc:trino://127.0.0.1:" + server.getAddress().getPort() + "/memory/default", "test", "");
                Statement statement = connection.createStatement();
                ResultSet rows = statement.executeQuery("SELECT 1 AS x")) {
            Assertions.assertTrue(rows.next(), "the stub page carries one row");
            Assertions.assertEquals(
                    68.0d, rows.getObject(1), "a DOUBLE column whose JSON value is an integer must still decode");
        } finally {
            server.stop(0);
        }
    }

    private static void answer(HttpExchange exchange) throws java.io.IOException {
        String infoUri = "http://127.0.0.1:" + exchange.getLocalAddress().getPort() + "/ui/query.html?q1";
        byte[] body = String.format(INTEGRAL_DOUBLE_PAGE, infoUri).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "application/json");
        exchange.sendResponseHeaders(200, body.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(body);
        }
    }
}

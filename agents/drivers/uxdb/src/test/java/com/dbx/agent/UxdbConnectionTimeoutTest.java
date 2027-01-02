package com.dbx.agent;

import com.dbx.agent.uxdb.UxdbAgent;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.io.DataInputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.sql.SQLTimeoutException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class UxdbConnectionTimeoutTest {
    @Test
    void silentServerReleasesTheLoginSocketAndThePooledCheckout() throws Exception {
        try (var worker = Executors.newSingleThreadExecutor();
             ServerSocket listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
             JdbcConnectionPoolRegistry registry = new JdbcConnectionPoolRegistry()) {
            listener.setSoTimeout(5_000);
            // 接受真实 JDBC 的启动报文但不回包，验证超时后客户端主动释放套接字。
            ConnectParams params = new ConnectParams(
                "127.0.0.1", listener.getLocalPort(), "demo", "fixture", "", "sslmode=disable", "", false
            );
            params.connect_timeout_secs = 1;
            AbstractJdbcAgent agent = new UxdbAgent();
            agent.attachConnectionPoolRegistry(registry);
            var result = worker.submit(() -> agent.connect(params));
            try (Socket peer = listener.accept()) {
                peer.setSoTimeout(4_000);
                assertTrue(peer.getInputStream().transferTo(OutputStream.nullOutputStream()) > 0);
            }
            ExecutionException error = assertThrows(ExecutionException.class, () -> result.get(2, TimeUnit.SECONDS));
            assertTrue(error.getCause().getMessage().matches("(?s).*UXDB login (?:read )?timeout after 1s.*"),
                error::getMessage);
            assertEquals(0, registry.activePhysicalConnectionCount());
            listener.setSoTimeout(250);
            assertThrows(SocketTimeoutException.class, listener::accept);
        }
    }

    @ParameterizedTest
    @CsvSource({"0, 1", "0.5, 0.5"})
    void loginDeadlineEndsAStaggeredResponse(String configuredLoginTimeout, String expectedTimeout) throws Exception {
        try (var worker = Executors.newSingleThreadExecutor();
             ServerSocket listener = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            listener.setSoTimeout(5_000);
            ConnectParams params = new ConnectParams(
                "127.0.0.1", listener.getLocalPort(), "demo", "fixture", "",
                "sslmode=disable&protocolVersion=3&loginTimeout=" + configuredLoginTimeout, "", false
            );
            params.connect_timeout_secs = 1;
            AbstractJdbcAgent agent = new UxdbAgent();
            var result = worker.submit(() -> agent.openConnection(params));
            try (Socket peer = listener.accept()) {
                peer.setSoTimeout(2_000);
                var input = new DataInputStream(peer.getInputStream());
                input.skipNBytes(input.readInt() - 4);
                // Split AuthenticationOk into reads closer together than the one-second socket timeout.
                // Only the total login deadline should close the socket before the last byte.
                peer.setSoTimeout(300);
                var output = peer.getOutputStream();
                boolean closed = false;
                for (byte part : new byte[]{'R', 0, 0, 0, 8, 0, 0, 0, 0}) {
                    output.write(part);
                    output.flush();
                    try {
                        assertEquals(-1, input.read());
                        closed = true;
                        break;
                    } catch (SocketTimeoutException waitingForClient) {
                        // Continue the response so the client has no idle read of one second.
                    }
                }
                assertTrue(closed, "The whole-login deadline must close the startup socket");
            }
            var error = assertThrows(ExecutionException.class, () -> result.get(2, TimeUnit.SECONDS));
            var timeout = assertInstanceOf(SQLTimeoutException.class, error.getCause());
            assertEquals("UXDB login timeout after " + expectedTimeout + "s", timeout.getMessage());
            assertEquals("08001", timeout.getSQLState());
        }
    }
}

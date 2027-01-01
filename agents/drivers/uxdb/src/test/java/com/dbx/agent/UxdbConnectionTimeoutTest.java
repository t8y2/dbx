package com.dbx.agent;

import com.dbx.agent.uxdb.UxdbAgent;
import org.junit.jupiter.api.Test;

import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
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
            assertTrue(error.getCause().getMessage().contains("UXDB login read timeout"), error::getMessage);
            assertEquals(0, registry.activePhysicalConnectionCount());
            listener.setSoTimeout(250);
            assertThrows(SocketTimeoutException.class, listener::accept);
        }
    }
}

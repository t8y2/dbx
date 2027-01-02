package com.dbx.agent;

import com.dbx.agent.uxdb.UxdbAgent;
import org.junit.jupiter.api.Test;

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class UxdbCancellationTest {
    @Test
    void successfulLoginAllowsTheDriverToSendCancelOnANewSocket() throws Exception {
        try (var worker = Executors.newFixedThreadPool(2);
             ServerSocket listener = new ServerSocket(0, 2, InetAddress.getByName("127.0.0.1"))) {
            listener.setSoTimeout(3_000);
            var started = new CountDownLatch(1);
            var server = worker.submit(() -> {
                serveQuery(listener, started);
                return null;
            });
            ConnectParams params = new ConnectParams(
                "127.0.0.1", listener.getLocalPort(), "demo", "fixture", "",
                "sslmode=disable&protocolVersion=3&preferQueryMode=simple&socketTimeout=5", "", false
            );
            params.connect_timeout_secs = 2;
            AbstractJdbcAgent agent = new UxdbAgent();
            try (var connection = agent.openConnection(params);
                 var statement = connection.createStatement()) {
                var query = worker.submit(() -> assertThrows(SQLException.class, () -> statement.execute("SELECT 1")));
                assertTrue(started.await(3, TimeUnit.SECONDS));
                statement.cancel();
                server.get(5, TimeUnit.SECONDS);
                assertEquals("57014", query.get(3, TimeUnit.SECONDS).getSQLState());
            }
        }
    }

    // 仅模拟驱动初始化所需的简单查询协议，取消报文必须经独立套接字抵达。
    private static void serveQuery(ServerSocket listener, CountDownLatch started) throws IOException {
        try (Socket peer = listener.accept()) {
            peer.setSoTimeout(5_000);
            var input = new DataInputStream(peer.getInputStream());
            var output = new DataOutputStream(peer.getOutputStream());
            input.skipNBytes(input.readInt() - 4);
            send(output, 'R', new byte[4]);
            send(output, 'S', "server_version\00012.0\0".getBytes(StandardCharsets.UTF_8));
            send(output, 'K', ByteBuffer.allocate(8).putInt(42).putInt(77).array());
            send(output, 'Z', new byte[]{'I'});
            while (true) {
                assertEquals('Q', input.readUnsignedByte());
                var sql = new String(input.readNBytes(input.readInt() - 4), StandardCharsets.UTF_8).trim();
                if ("SELECT 1".equals(sql)) break;
                if (sql.startsWith("SET ")) {
                    send(output, 'C', new byte[]{'S', 'E', 'T', 0});
                } else {
                    String value = "SHOW RUNNING_MODE".equalsIgnoreCase(sql) ? "UXDB" : "2.1.2.3";
                    byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
                    send(output, 'T', ByteBuffer.allocate(22).putShort((short) 1).put((byte) 'v').put((byte) 0)
                        .putInt(0).putShort((short) 0).putInt(25).putShort((short) -1).putInt(-1).putShort((short) 0).array());
                    send(output, 'D', ByteBuffer.allocate(6 + bytes.length).putShort((short) 1).putInt(bytes.length).put(bytes).array());
                    send(output, 'C', "SELECT 1\0".getBytes(StandardCharsets.UTF_8));
                }
                send(output, 'Z', new byte[]{'I'});
            }
            started.countDown();
            try (Socket cancel = listener.accept()) {
                cancel.setSoTimeout(3_000);
                var request = new DataInputStream(cancel.getInputStream());
                assertEquals(16, request.readInt());
                assertEquals(80877102, request.readInt());
                assertEquals(42, request.readInt());
                assertEquals(77, request.readInt());
            }
            send(output, 'E', "SERROR\0C57014\0Mcancelled\0\0".getBytes(StandardCharsets.UTF_8));
            send(output, 'Z', new byte[]{'I'});
        }
    }

    private static void send(DataOutputStream output, char tag, byte[] data) throws IOException {
        output.writeByte(tag);
        output.writeInt(4 + data.length);
        output.write(data);
    }
}

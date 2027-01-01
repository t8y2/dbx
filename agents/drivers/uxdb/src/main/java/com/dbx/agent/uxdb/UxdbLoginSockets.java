package com.dbx.agent.uxdb;

import com.uxsino.uxdb.UXProperty;

import javax.net.SocketFactory;
import java.io.IOException;
import java.net.InetAddress;
import java.net.Socket;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

final class UxdbLoginSockets {
    private static final String ATTEMPT_KEY = "dbx.uxdb.loginAttempt";
    private static final ConcurrentHashMap<String, List<Socket>> PENDING = new ConcurrentHashMap<>();

    private UxdbLoginSockets() { }

    static Connection connect(String url, Properties properties) throws SQLException {
        // 驱动可另起登录线程，按建连尝试隔离套接字，不依赖调用方的 ThreadLocal。
        String id = UUID.randomUUID().toString();
        UXProperty.SOCKET_FACTORY.set(properties, TrackingFactory.class.getName());
        properties.setProperty(ATTEMPT_KEY, id);
        PENDING.put(id, new ArrayList<>());
        try {
            Connection connection = DriverManager.getConnection(url, properties);
            PENDING.remove(id);
            return connection;
        } catch (SQLException | RuntimeException | Error failure) {
            // UXDB 2.1.2.3p 登录读取超时后可能仍持有已连接的套接字。
            for (Socket socket : PENDING.remove(id)) {
                try {
                    socket.close();
                } catch (IOException closeError) {
                    failure.addSuppressed(closeError);
                }
            }
            throw failure;
        }
    }

    // JDBC 驱动通过反射使用该次建连的属性构造实例。
    public static final class TrackingFactory extends SocketFactory {
        private final String id;

        public TrackingFactory(Properties properties) {
            this.id = properties.getProperty(ATTEMPT_KEY);
        }

        private Socket track(Socket socket) throws IOException {
            if (PENDING.computeIfPresent(id, (key, sockets) -> {
                sockets.add(socket);
                return sockets;
            }) == null) {
                socket.close();
                throw new IOException("UXDB login attempt already finished");
            }
            return socket;
        }

        @Override
        public Socket createSocket() throws IOException {
            return track(getDefault().createSocket());
        }

        @Override
        public Socket createSocket(String host, int port) throws IOException {
            return track(getDefault().createSocket(host, port));
        }

        @Override
        public Socket createSocket(InetAddress host, int port) throws IOException {
            return track(getDefault().createSocket(host, port));
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
            return track(getDefault().createSocket(host, port, local, localPort));
        }

        @Override
        public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
            return track(getDefault().createSocket(host, port, local, localPort));
        }
    }
}

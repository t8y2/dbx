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
    private static final ConcurrentHashMap<String, UxdbLoginSockets> PENDING = new ConcurrentHashMap<>();

    private final List<Socket> sockets = new ArrayList<>();
    private volatile boolean connected;

    private UxdbLoginSockets() { }

    static Connection connect(String url, Properties properties) throws SQLException {
        // 驱动可另起登录线程，按建连尝试隔离套接字，不依赖调用方的 ThreadLocal。
        String id = UUID.randomUUID().toString();
        UXProperty.SOCKET_FACTORY.set(properties, TrackingFactory.class.getName());
        properties.setProperty(ATTEMPT_KEY, id);
        var attempt = new UxdbLoginSockets();
        PENDING.put(id, attempt);
        try {
            Connection connection = DriverManager.getConnection(url, properties);
            // 驱动取消查询时复用本次登录的工厂，后续套接字由驱动直接接管。
            attempt.connected = true;
            PENDING.remove(id);
            attempt.sockets.clear();
            return connection;
        } catch (SQLException | RuntimeException | Error failure) {
            // UXDB 2.1.2.3p 登录读取超时后可能仍持有已连接的套接字。
            PENDING.remove(id);
            for (Socket socket : attempt.sockets) {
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
        private final UxdbLoginSockets attempt;

        public TrackingFactory(Properties properties) {
            this.id = properties.getProperty(ATTEMPT_KEY);
            this.attempt = PENDING.get(id);
        }

        private SocketFactory factory() throws IOException {
            if (attempt == null || (!PENDING.containsKey(id) && !attempt.connected)) {
                throw new IOException("UXDB login attempt already failed");
            }
            return getDefault();
        }

        private Socket track(Socket socket) throws IOException {
            // 工厂创建套接字期间也可能发生登录超时，需与结束跟踪互斥。
            if (PENDING.computeIfPresent(id, (key, login) -> {
                login.sockets.add(socket);
                return login;
            }) == null && !attempt.connected) {
                socket.close();
                throw new IOException("UXDB login attempt already failed");
            }
            return socket;
        }

        @Override
        public Socket createSocket() throws IOException {
            return track(factory().createSocket());
        }

        @Override
        public Socket createSocket(String host, int port) throws IOException {
            return track(factory().createSocket(host, port));
        }

        @Override
        public Socket createSocket(InetAddress host, int port) throws IOException {
            return track(factory().createSocket(host, port));
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress local, int localPort) throws IOException {
            return track(factory().createSocket(host, port, local, localPort));
        }

        @Override
        public Socket createSocket(InetAddress host, int port, InetAddress local, int localPort) throws IOException {
            return track(factory().createSocket(host, port, local, localPort));
        }
    }
}

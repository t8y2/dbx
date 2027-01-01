package com.dbx.agent.uxdb;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.PostgresLikeAgent;
import com.dbx.agent.PostgresLikeAgentProfile;
import com.uxsino.uxdb.Driver;
import com.uxsino.uxdb.UXProperty;

import java.net.SocketTimeoutException;
import java.sql.Connection;
import java.sql.SQLException;
import java.sql.SQLTimeoutException;
import java.util.Properties;

public final class UxdbAgent extends PostgresLikeAgent {
    public static final PostgresLikeAgentProfile UXDB_PROFILE = new PostgresLikeAgentProfile(
        "com.uxsino.uxdb.Driver",
        "jdbc:uxdb://{host}:{port}/{database}",
        52025,
        "ux_catalog",
        "ux_"
    );

    public UxdbAgent() {
        super(UXDB_PROFILE);
    }

    @Override
    protected boolean useConfiguredLoginTimeout() {
        return true;
    }

    @Override
    protected Connection openConnection(ConnectParams params) throws Exception {
        int seconds = loginTimeoutSeconds(params);
        if (seconds <= 0) return super.openConnection(params);

        String url = buildJdbcUrl(params);
        Properties configured = Driver.parseURL(url, new Properties());
        if (configured == null) return openConnection(params, url);
        int original = UXProperty.SOCKET_TIMEOUT.getInt(configured);
        int readTimeout = original > 0 ? Math.min(seconds, original) : seconds;

        // connectTimeout 只限制 TCP 建连。登录阶段等待服务端响应也需要套接字读取上限。
        String loginUrl = JdbcAgentProfile.appendUrlParams(url, "socketTimeout=" + readTimeout);
        Connection connection;
        try {
            // 用户提供的套接字工厂自行管理生命周期，不替换其传输逻辑。
            connection = UXProperty.SOCKET_FACTORY.get(configured) == null
                ? UxdbLoginSockets.connect(loginUrl, buildConnectionProperties(params))
                : openConnection(params, loginUrl);
        } catch (SQLException error) {
            if (error.getCause() instanceof SocketTimeoutException) {
                throw new SQLTimeoutException(
                    "UXDB login read timeout after " + readTimeout + "s", error.getSQLState(), error.getErrorCode(), error
                );
            }
            throw error;
        }
        try {
            // 驱动建连后仍保留 socketTimeout，必须在校验和业务 SQL 前恢复原始设置。
            if (original != readTimeout) connection.setNetworkTimeout(Runnable::run, Math.multiplyExact(original, 1000));
            return connection;
        } catch (SQLException | RuntimeException error) {
            try {
                connection.close();
            } catch (SQLException closeError) {
                error.addSuppressed(closeError);
            }
            throw error;
        }
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(UxdbAgent::new).run();
    }
}

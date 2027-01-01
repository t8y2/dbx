package com.dbx.agent.highgo;

import com.dbx.agent.ConnectParams;
import com.dbx.agent.MultiSessionJsonRpcServer;
import com.dbx.agent.PostgresLikeAgent;
import com.dbx.agent.PostgresLikeAgentProfile;

import java.sql.Connection;
import java.sql.SQLException;
import java.sql.SQLInvalidAuthorizationSpecException;
import java.sql.SQLWarning;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class HighgoAgent extends PostgresLikeAgent {
    private static final Pattern VALID_UNTIL = Pattern.compile(
        "(?im)^\\h*Vali(?:ed|d) Until:\\h*(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d(?:[+-]\\d\\d(?::?\\d\\d)?)?)\\h*$"
    );

    public static final PostgresLikeAgentProfile HIGHGO_PROFILE = new PostgresLikeAgentProfile(
        "com.highgo.jdbc.Driver",
        "jdbc:highgo://{host}:{port}/{database}"
    );

    public HighgoAgent() {
        super(HIGHGO_PROFILE);
    }

    @Override
    protected Connection openTestConnection(ConnectParams params) throws Exception {
        return openInitializedConnection(params);
    }

    @Override
    protected Connection openConnection(ConnectParams params) throws Exception {
        try {
            return super.openConnection(params);
        } catch (SQLException error) {
            if ("08P02".equals(error.getSQLState()) && expired(error)) {
                throw new SQLInvalidAuthorizationSpecException(
                    error.getMessage(), error.getSQLState(), error.getErrorCode(), error
                );
            }
            throw error;
        }
    }

    @Override
    protected void afterPhysicalConnect(ConnectParams params, Connection connection) throws SQLException {
        // 瀚高安全版可接受过期账号的握手，但随后的连接校验会丢失登录告警。
        checkLoginWarnings(connection.getWarnings());
    }

    static void checkLoginWarnings(SQLWarning warnings) throws SQLInvalidAuthorizationSpecException {
        SQLWarning rejection = null;
        String until = "";
        for (SQLWarning warning = warnings; warning != null; warning = warning.getNextWarning()) {
            if ("01000".equals(warning.getSQLState()) && expired(warning)) {
                rejection = warning;
            } else if (warning.getMessage() != null) {
                // 登录横幅同时含账号和地址，只提取到期时间，兼容服务端 Valied 的拼写。
                Matcher matcher = VALID_UNTIL.matcher(warning.getMessage());
                if (matcher.find()) until = " Valid Until: " + matcher.group(1);
            }
        }
        if (rejection != null) {
            throw new SQLInvalidAuthorizationSpecException(
                rejection.getMessage() + until, rejection.getSQLState(), rejection.getErrorCode()
            );
        }
    }

    private static boolean expired(SQLException error) {
        return error.getMessage() != null && error.getMessage().toLowerCase(Locale.ROOT).contains("your password has expired");
    }

    @Override
    public String setSchemaSQL(String schema) {
        if ("public".equals(schema)) {
            return super.setSchemaSQL(schema);
        }
        return super.setSchemaSQL(schema) + ", public";
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(HighgoAgent::new).run();
    }
}

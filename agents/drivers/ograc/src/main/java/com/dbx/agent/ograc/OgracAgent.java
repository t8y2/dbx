package com.dbx.agent.ograc;

import com.dbx.agent.ConfiguredJdbcAgent;
import com.dbx.agent.ConnectParams;
import com.dbx.agent.DatabaseInfo;
import com.dbx.agent.JdbcAgentProfile;
import com.dbx.agent.MultiSessionJsonRpcServer;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.List;
import java.util.Properties;
import java.util.Set;

/**
 * oGRAC Agent。
 *
 * <p>oGRAC 是 openGauss 的多主版本，JDBC 层沿用 {@code org.opengauss.Driver}，
 * 但只接受 {@code jdbc:oGRAC://} 前缀；{@code jdbc:postgresql://} 与
 * {@code jdbc:opengauss://} 都不能连到 oGRAC。驱动 jar 从 oGRAC 源码的
 * {@code build.sh} 产物或官网发布的 {@code oGRAC-x.x.x-JDBC.tar.gz} 获取，
 * 由用户在连接里通过 {@code jdbc_driver_paths} 提供。
 *
 * <p>内核与 openGauss 同源，系统 schema、标识符引号与 {@code search_path}
 * 切换规则都保持一致，因此走 {@link ConfiguredJdbcAgent} 的 JDBC 元数据路线。
 */
public final class OgracAgent extends ConfiguredJdbcAgent {
    /**
     * oGRAC/openGauss 自带的系统 schema。名单必须大写，因为
     * {@code StandardJdbcMetadata} 用 {@code name.toUpperCase(Locale.ROOT)} 比对。
     */
    static final Set<String> OGRAC_EXCLUDED_SCHEMAS = Set.of(
        "AUDITADMIN",
        "AUDITUSER",
        "BLOCKCHAIN",
        "COVERAGE",
        "CSTORE",
        "DB4AI",
        "DBE_PERF",
        "DBE_PLDEBUGGER",
        "DBE_PLDEVELOPER",
        "DBE_SQL_UTIL",
        "INFORMATION_SCHEMA",
        "PG_CATALOG",
        "PKG_SERVICE",
        "SECURITYADMIN",
        "SNAPSHOT",
        "SQLADVISOR",
        "SYSADMIN"
    );

    /** 只向驱动索取 TABLE / VIEW，避免系统对象混进表列表。 */
    static final List<String> OGRAC_TABLE_TYPES = List.of("TABLE", "VIEW");

    /** 驱动的 getCatalogs() 只返回当前库，库列表改查 pg_database。 */
    static final String LIST_DATABASES_SQL =
        "SELECT datname FROM pg_catalog.pg_database WHERE datistemplate = false ORDER BY datname";

    public static final JdbcAgentProfile OGRAC_PROFILE = new JdbcAgentProfile(
        "org.opengauss.Driver",
        "jdbc:oGRAC://{host}:{port}",
        1611,
        false,
        OGRAC_EXCLUDED_SCHEMAS,
        OGRAC_TABLE_TYPES,
        "\"",
        "SET search_path TO",
        true,
        false,
        false,
        false
    );

    public OgracAgent() {
        super(OGRAC_PROFILE);
    }

    @Override
    protected Properties buildConnectionProperties(ConnectParams params) {
        Properties properties = super.buildConnectionProperties(params);
        // oGRAC 的驱动不接受路径形式的库名；database 必须通过连接属性传入。
        String database = params.getDatabase();
        if (database != null && !database.isEmpty()) {
            properties.setProperty("database", database);
        }
        return properties;
    }

    @Override
    public List<DatabaseInfo> listDatabases() {
        return unchecked(() -> {
            List<DatabaseInfo> result = new ArrayList<>();
            try (PreparedStatement statement = requireConnection().prepareStatement(LIST_DATABASES_SQL);
                 ResultSet resultSet = statement.executeQuery()) {
                while (resultSet.next()) {
                    result.add(new DatabaseInfo(resultSet.getString("datname")));
                }
            }
            return result;
        });
    }

    public static void main(String[] args) {
        new MultiSessionJsonRpcServer(OgracAgent::new).run();
    }
}

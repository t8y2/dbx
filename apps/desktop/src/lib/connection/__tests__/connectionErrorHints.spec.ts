import { describe, expect, it } from "vitest";
import { appendConnectionErrorHints, isH2FileVersionMismatchFailure, isMysqlPasswordExpiredFailure, isOraclePasswordExpiredFailure, isPasswordExpiredFailure, isSqliteMissingEncryptionPasswordFailure, takeAgentStartupTrustDirHint } from "@/lib/connection/connectionErrorHints";
import type { ConnectionConfig } from "@/types/database";

function mysqlConfig(urlParams: string | undefined): ConnectionConfig {
  return {
    id: "mysql-test",
    name: "MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    database: undefined,
    url_params: urlParams,
    ssl: false,
  };
}

function jdbcConfig(): ConnectionConfig {
  return {
    id: "jdbc-test",
    name: "TDengine JDBC",
    db_type: "jdbc",
    host: "127.0.0.1",
    port: 6041,
    username: "root",
    password: "",
    database: "dbx_tdengine_demo",
    ssl: false,
  };
}

const t = (key: string, named?: Record<string, unknown>) => {
  if (key === "connection.oceanbaseLoginUsernameHint") return `Login username: ${named?.username}`;
  if (key === "connection.mysqlTlsConnectionFailureHint") return "Set TLS Mode to Disabled.";
  if (key === "connection.mysqlUnsupportedTlsVersionHint") return "Use a TLS 1.2/1.3 server or compatible client. REQUIRE SSL rejects plaintext; SSH alone does not satisfy it.";
  if (key === "connection.mysqlDisabledTlsAccessDeniedHint") return "1045 may indicate REQUIRE SSL, invalid credentials, or grants. Check SHOW GRANTS from a working admin session.";
  if (key === "connection.mysqlUnsupportedCertVersionHint") return "Replace the certificate or use Required mode.";
  if (key === "connection.mysqlMissingPasswordHint") return "No database password was sent.";
  if (key === "connection.mysqlPasswordExpiredHint") return "This MySQL account's password has expired.";
  if (key === "connection.oraclePasswordExpiredHint") return "This Oracle account's password has expired (ORA-28001).";
  if (key === "connection.h2DriverVersionMismatchHint") return "Choose a matching H2 driver version under Driver.";
  if (key === "connection.jdbcMissingRuntimeDependencyHint") return "Install from Maven or import every dependency JAR.";
  if (key === "connection.agentStartupTrustDirHint") return `Add ${named?.dir} to the trusted list.`;
  return key;
};

describe("appendConnectionErrorHints", () => {
  it("names the route a failed connection actually took, so a disabled tunnel is visible", () => {
    const config: ConnectionConfig = {
      ...mysqlConfig(undefined),
      transport_layers: [{ type: "ssh", id: "ssh-1", host: "jump.example.com", port: 22, user: "ops", enabled: false }],
    };
    const message = appendConnectionErrorHints(config, "MySQL connection failed: dial tcp 10.0.0.5:3306: i/o timeout", t);
    expect(message).toContain("dial tcp 10.0.0.5:3306: i/o timeout");
    expect(message).toContain("connection.transportRouteDirect");
  });

  it("adds no route line to a connection that declares no transport layers", () => {
    const plain = "MySQL connection failed: dial tcp 10.0.0.5:3306: i/o timeout";
    expect(appendConnectionErrorHints(mysqlConfig(undefined), plain, t)).toBe(plain);
  });

  const legacyTlsError = "MySQL connection failed: Input/output error: Input/output error: peer is incompatible: ServerDoesNotSupportTls12Or13";
  const accessDenied = "MySQL connection failed: Server error: `ERROR 1045 (28000): Access denied for user 'icc'@'127.0.0.1' (using password: YES)'";

  it("shows the full OceanBase login separately when 1045 reports only the account", () => {
    const username = "dbx_user9@tenant_2#demo_cluster_v44440005";
    const config = { ...mysqlConfig(undefined), driver_profile: "oceanbase", username, password: "test-password" };
    const error = "MySQL connection failed: Server error: ERROR 1045 (42000): Access denied for user 'dbx_user9'@'127.0.0.1' (using password: YES)";
    const message = appendConnectionErrorHints(config, error, t);

    expect(message).toBe(`${error}\n\nLogin username: ${username}`);
    expect(appendConnectionErrorHints(config, message, t)).toBe(message);
    expect(appendConnectionErrorHints({ ...config, driver_profile: undefined }, error, t)).toBe(error);
    expect(appendConnectionErrorHints(config, error.replace("'dbx_user9'", `'${username}'`), t)).not.toContain("Login username:");
    expect(appendConnectionErrorHints(config, error.replace("1045", "1044"), t)).not.toContain("Login username:");
  });

  it.each(["ssl-mode=preferred", "sslMode=REQUIRED", "ssl-mode=verify_ca", "ssl-mode=verify_identity", "ssl-mode=disabled&tlsServerName=db.example.com"])("explains unsupported TLS versions without recommending disabling TLS (%s)", (params) => {
    const message = appendConnectionErrorHints(mysqlConfig(params), legacyTlsError, t);

    expect(message).toContain(legacyTlsError);
    expect(message).toContain(t("connection.mysqlUnsupportedTlsVersionHint"));
    expect(message).not.toContain("Set TLS Mode to Disabled.");
    expect(appendConnectionErrorHints(mysqlConfig(params), message, t)).toBe(message);
  });

  it("retains both attempts while explaining a failed Preferred fallback", () => {
    const error = `MySQL TLS attempt failed: ${legacyTlsError}\n\nMySQL plaintext fallback failed: ${accessDenied}`;
    const message = appendConnectionErrorHints({ ...mysqlConfig("ssl-mode=preferred"), password: "secret" }, error, t);

    expect(message).toContain(error);
    expect(message).toContain(t("connection.mysqlUnsupportedTlsVersionHint"));
    expect(message).not.toContain("Set TLS Mode to Disabled.");
  });

  it.each(["ssl-mode=disabled", "sslMode=DISABLE", "require_ssl=false", "useSSL=false", undefined])("explains Disabled access denial conditionally without replacing it (%s)", (params) => {
    const config = { ...mysqlConfig(params), password: "secret" };
    const message = appendConnectionErrorHints(config, accessDenied, t);

    expect(message).toContain(accessDenied);
    expect(message).toContain(t("connection.mysqlDisabledTlsAccessDeniedHint"));
    expect(appendConnectionErrorHints(config, message, t)).toBe(message);
  });

  it.each(["ssl-mode=preferred", "ssl-mode=required", "ssl-mode=verify_ca"])("does not claim plaintext was used for an ordinary TLS-mode access denial (%s)", (params) => {
    expect(appendConnectionErrorHints({ ...mysqlConfig(params), password: "secret" }, accessDenied, t)).toBe(accessDenied);
  });

  it("keeps missing-password priority and ignores unrelated errors", () => {
    const noPassword = accessDenied.replace("password: YES", "password: NO");
    expect(appendConnectionErrorHints(mysqlConfig("ssl-mode=disabled"), noPassword, t)).toBe("No database password was sent.");
    const unknownPassword = accessDenied.replace(" (using password: YES)", "");
    expect(appendConnectionErrorHints(mysqlConfig("ssl-mode=disabled"), unknownPassword, t)).toBe(unknownPassword);
    expect(appendConnectionErrorHints({ ...mysqlConfig("ssl-mode=disabled"), password: "secret" }, "ERROR 1044 (42000): Access denied for user root", t)).toBe("ERROR 1044 (42000): Access denied for user root");
    expect(appendConnectionErrorHints(jdbcConfig(), legacyTlsError, t)).toBe(legacyTlsError);
    expect(appendConnectionErrorHints(undefined, legacyTlsError, t)).toBe(legacyTlsError);
  });

  it("uses server-reported password use when the saved config omits a transient password", () => {
    const config = mysqlConfig("ssl-mode=disabled");
    const message = appendConnectionErrorHints(config, accessDenied, t);

    expect(message).toContain(accessDenied);
    expect(message).toContain(t("connection.mysqlDisabledTlsAccessDeniedHint"));
  });

  it("recognizes an encrypted SQLite file that was first opened without a password", () => {
    const config = { ...mysqlConfig(undefined), db_type: "sqlite" as const, host: "/tmp/encrypted.db", port: 0 };

    expect(isSqliteMissingEncryptionPasswordFailure(config, "Selected file is not a valid SQLite database file.")).toBe(true);
    expect(isSqliteMissingEncryptionPasswordFailure({ ...config, password: "wrong" }, "Selected file is not a valid SQLite database file.")).toBe(false);
    expect(isSqliteMissingEncryptionPasswordFailure(config, "SQLite connection failed: unable to open database file")).toBe(false);
  });

  it("recognizes MySQL expired password errors (1862 / 1820) and appends a helpful hint", () => {
    const config = { ...mysqlConfig("ssl-mode=disabled"), password: "old" };
    const err1862 = "MySQL connection failed: Server error: `ERROR 1862 (HY000): Your password has expired. To log in you must change it using a client that supports expired passwords.'";
    const err1820 = "MySQL connection failed: Server error: `ERROR 1820 (HY000): You must reset your password using ALTER USER statement before executing this statement.'";

    expect(isMysqlPasswordExpiredFailure(config, err1862)).toBe(true);
    expect(isMysqlPasswordExpiredFailure(config, err1820)).toBe(true);
    expect(isMysqlPasswordExpiredFailure(config, accessDenied)).toBe(false);
    expect(isMysqlPasswordExpiredFailure(jdbcConfig(), err1862)).toBe(false);

    const hinted = appendConnectionErrorHints(config, err1862, t);
    expect(hinted).toContain(err1862);
    expect(hinted).toContain("This MySQL account's password has expired.");
  });

  it("recognizes Oracle expired password errors (ORA-28001) and appends a helpful hint", () => {
    const config: ConnectionConfig = { ...mysqlConfig(undefined), db_type: "oracle", port: 1521, password: "old" };
    const err28001 = "ORA-28001: the password has expired";
    const err28001v23 = "ORA-28001: The account has expired. The password must be changed.";

    expect(isOraclePasswordExpiredFailure(config, err28001)).toBe(true);
    expect(isOraclePasswordExpiredFailure(config, err28001v23)).toBe(true);
    expect(isPasswordExpiredFailure(config, err28001)).toBe(true);
    expect(isOraclePasswordExpiredFailure(mysqlConfig(undefined), err28001)).toBe(false);
    expect(isOraclePasswordExpiredFailure(config, "ORA-01017: invalid username/password; logon denied")).toBe(false);

    const hinted = appendConnectionErrorHints(config, err28001, t);
    expect(hinted).toContain(err28001);
    expect(hinted).toContain("This Oracle account's password has expired (ORA-28001).");
  });

  it("adds a MySQL TLS hint for non-disabled TLS failures", () => {
    const message = appendConnectionErrorHints(mysqlConfig("ssl-mode=preferred"), "MySQL connection failed: TLS handshake failed", t);

    expect(message).toContain("TLS handshake failed");
    expect(message).toContain("Set TLS Mode to Disabled.");
  });

  it("adds the TLS hint for camel-case MySQL sslMode params", () => {
    const message = appendConnectionErrorHints(mysqlConfig("sslMode=REQUIRED"), "MySQL connection failed: Driver error: `Client asked for SSL but server does not have this capability'", t);

    expect(message).toContain("server does not have this capability");
    expect(message).toContain("Set TLS Mode to Disabled.");
  });

  it("recognizes Connector/J TLS aliases", () => {
    const message = appendConnectionErrorHints(mysqlConfig("useSSL=true&requireSSL=true&verifyServerCertificate=true"), "MySQL connection failed: TLS handshake failed", t);

    expect(message).toContain("Set TLS Mode to Disabled.");
  });

  it("treats verifyServerCertificate as verified TLS unless useSSL is disabled", () => {
    const verified = appendConnectionErrorHints(mysqlConfig("verifyServerCertificate=true"), "MySQL connection failed: TLS handshake failed", t);
    const disabled = appendConnectionErrorHints(mysqlConfig("useSSL=false&requireSSL=true&verifyServerCertificate=true"), "MySQL connection failed: TLS handshake failed", t);

    expect(verified).toContain("Set TLS Mode to Disabled.");
    expect(disabled).toBe("MySQL connection failed: TLS handshake failed");
  });

  it("uses the last duplicate Connector/J TLS parameter", () => {
    const enabled = appendConnectionErrorHints(mysqlConfig("useSSL=false&useSSL=true"), "MySQL connection failed: TLS handshake failed", t);
    const disabled = appendConnectionErrorHints(mysqlConfig("useSSL=true&useSSL=false"), "MySQL connection failed: TLS handshake failed", t);

    expect(enabled).toContain("Set TLS Mode to Disabled.");
    expect(disabled).toBe("MySQL connection failed: TLS handshake failed");
  });

  it("prefers native require_ssl over Connector/J TLS aliases", () => {
    const disabled = appendConnectionErrorHints(mysqlConfig("require_ssl=false&verifyServerCertificate=true"), "MySQL connection failed: TLS handshake failed", t);
    const required = appendConnectionErrorHints(mysqlConfig("require_ssl=true&useSSL=false"), "MySQL connection failed: TLS handshake failed", t);

    expect(disabled).toBe("MySQL connection failed: TLS handshake failed");
    expect(required).toContain("Set TLS Mode to Disabled.");
  });

  it("uses the last duplicate native require_ssl value", () => {
    const required = appendConnectionErrorHints(mysqlConfig("require_ssl=false&require_ssl=true"), "MySQL connection failed: TLS handshake failed", t);
    const disabled = appendConnectionErrorHints(mysqlConfig("require_ssl=true&require_ssl=false"), "MySQL connection failed: TLS handshake failed", t);

    expect(required).toContain("Set TLS Mode to Disabled.");
    expect(disabled).toBe("MySQL connection failed: TLS handshake failed");
  });

  it("uses a certificate-specific hint for unsupported certificate versions", () => {
    const error = "MySQL connection failed: invalid peer certificate: Other(OtherError(UnsupportedCertVersion))";
    const message = appendConnectionErrorHints(mysqlConfig("sslMode=VERIFY_CA"), error, t);

    expect(message).toContain("Replace the certificate or use Required mode.");
    expect(message).not.toContain("Set TLS Mode to Disabled.");
  });

  it("does not add the TLS hint when MySQL TLS is disabled", () => {
    const message = appendConnectionErrorHints(mysqlConfig("ssl-mode=disabled"), "MySQL connection failed: TLS handshake failed", t);

    expect(message).toBe("MySQL connection failed: TLS handshake failed");
  });

  it("does not add the TLS hint for non-TLS errors", () => {
    const message = appendConnectionErrorHints(mysqlConfig("ssl-mode=preferred"), "Access denied for user root", t);

    expect(message).toBe("Access denied for user root");
  });

  it("replaces a passwordless MySQL access-denied error with an actionable message", () => {
    const message = appendConnectionErrorHints(mysqlConfig(undefined), "MySQL connection failed: Server error: `ERROR 1045 (28000): Access denied for user 'root'@'192.168.100.133' (using password: NO)'", t);

    expect(message).toBe("No database password was sent.");
    expect(message).not.toContain("192.168.100.133");
  });

  it("keeps the native MySQL access-denied error when a password was supplied", () => {
    const config = { ...mysqlConfig(undefined), password: "wrong-password" };
    const error = "Access denied for user 'root'@'192.168.100.133' (using password: YES)";

    expect(appendConnectionErrorHints(config, error, t)).toBe(error);
  });

  it("adds an installation hint when a custom JDBC driver is missing a runtime dependency", () => {
    const error = "Missing Java class com.alibaba.fastjson.JSONException. Install the required runtime dependency.";
    const message = appendConnectionErrorHints(jdbcConfig(), error, t);

    expect(message).toContain(error);
    expect(message).toContain("Install from Maven or import every dependency JAR.");
  });

  it("does not add the JDBC dependency hint to non-JDBC connections", () => {
    const error = "Missing Java class com.alibaba.fastjson.JSONException. Install the required runtime dependency.";

    expect(appendConnectionErrorHints(mysqlConfig(undefined), error, t)).toBe(error);
  });

  it("guides H2 file version mismatches to the matching driver profile", () => {
    const config: ConnectionConfig = { ...jdbcConfig(), db_type: "h2", name: "H2", port: 0, database: "C:\\data\\old" };
    const error = "H2 connection failed: org.h2.jdbc.JdbcSQLNonTransientException: Unsupported database file version: 1 [90048-214]";
    const message = appendConnectionErrorHints(config, error, t);

    expect(isH2FileVersionMismatchFailure(config, error)).toBe(true);
    expect(message).toContain(error);
    expect(message).toContain("Choose a matching H2 driver version under Driver.");
    expect(appendConnectionErrorHints(config, message, t)).toBe(message);
  });

  it("matches the H2 error code without the error text", () => {
    const config: ConnectionConfig = { ...jdbcConfig(), db_type: "h2", name: "H2", port: 0, database: "C:\\data\\old" };
    const error = "H2 connection failed: [90048-224]";

    expect(appendConnectionErrorHints(config, error, t)).toContain("Choose a matching H2 driver version under Driver.");
  });

  it("does not add the H2 driver hint to other database types or unrelated errors", () => {
    const h2Config: ConnectionConfig = { ...jdbcConfig(), db_type: "h2", name: "H2", port: 0, database: "C:\\data\\old" };

    expect(isH2FileVersionMismatchFailure(undefined, "Unsupported database file version: 1")).toBe(false);
    expect(isH2FileVersionMismatchFailure(jdbcConfig(), "Unsupported database file version: 1")).toBe(false);
    expect(appendConnectionErrorHints(h2Config, "H2 connection failed: Wrong user name or password [28000-214]", t)).toBe("H2 connection failed: Wrong user name or password [28000-214]");
  });

  it("turns the agent startup trust-dir marker into a localized hint with the real directory", () => {
    const config = { ...mysqlConfig(undefined), db_type: "mongodb" as const, port: 27017 };
    const error = "Agent startup timed out (15s)";
    const dir = "C:\\Users\\张三\\$dbx dir\\.dbx\\agents";
    const message = appendConnectionErrorHints(config, `${error}\nDBX_AGENT_STARTUP_TRUST_DIR:${dir}`, t);

    expect(message).toContain(error);
    expect(message).toContain(`Add ${dir} to the trusted list.`);
    expect(message).not.toContain("DBX_AGENT_STARTUP_TRUST_DIR");
    expect(appendConnectionErrorHints(config, message, t)).toBe(message);
  });

  it("keeps the trust-dir hint for non-MySQL configs and unknown configs", () => {
    const raw = "Failed to spawn agent process java: Access is denied\nDBX_AGENT_STARTUP_TRUST_DIR:/home/alice/.dbx/agents";

    for (const config of [jdbcConfig(), undefined]) {
      const message = appendConnectionErrorHints(config, raw, t);
      expect(message).toContain("Failed to spawn agent process java: Access is denied");
      expect(message).toContain("Add /home/alice/.dbx/agents to the trusted list.");
      expect(message).not.toContain("DBX_AGENT_STARTUP_TRUST_DIR");
    }
  });

  it("strips an empty trust-dir marker without inventing a directory", () => {
    const parsed = takeAgentStartupTrustDirHint("Agent startup timed out (15s)\r\nDBX_AGENT_STARTUP_TRUST_DIR:  \r\n");

    expect(parsed).toEqual({ message: "Agent startup timed out (15s)", agentDir: null });
  });
});

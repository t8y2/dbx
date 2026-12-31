import { describe, expect, it } from "vitest";
import { isNonRetryableAuthOrAccessError, isQueryConnectionInterruption, reconnectFailureKind, shouldMarkDisconnected } from "@/lib/connection/connectionHealth";

describe("connectionHealth", () => {
  it.each(["duckdb_worker_exited", "duckdb_worker_killed", "DuckDB worker process exited", "DuckDB worker process was killed", "Lost connection to MySQL server during query", "MySQL server has gone away"])("recognizes a lost query response without changing connection policy: %s", (detail) => {
    const error = new Error(detail);
    expect(isQueryConnectionInterruption(error)).toBe(true);
    expect(shouldMarkDisconnected(error)).toBe(false);
  });

  it("marks localized and JDBC communication errors as disconnected", () => {
    expect(shouldMarkDisconnected("Agent RPC error (-1): dm.jdbc.driver.DMException: 网络通信异常")).toBe(true);
    expect(shouldMarkDisconnected("Agent RPC error (-1): com.mysql.cj.jdbc.exceptions.CommunicationsException: Communications link failure")).toBe(true);
    expect(shouldMarkDisconnected("Agent RPC error (-1): java.sql.SQLRecoverableException: IO 错误: Got minus one from a read call")).toBe(true);
  });

  it("does not mark ordinary SQL or authentication errors as disconnected", () => {
    expect(shouldMarkDisconnected("syntax error at or near SELECT")).toBe(false);
    expect(shouldMarkDisconnected("Access denied for user root")).toBe(false);
  });

  it.each([
    "ORA-03113",
    "ORA-03114",
    "Agent RPC error (-1): java.sql.SQLRecoverableException: ORA-03114",
    "Statement 1 failed: Agent RPC error (-32000): ORA-03113. The manual transaction was rolled back.",
    "Statement 1 failed: ORA-03113. The manual transaction session was discarded; rollback could not be confirmed.",
    "Statement 2 failed: Agent RPC error (-32000): ORA-03114. The manual transaction session was discarded; rollback could not be confirmed. Rollback failed: session unavailable",
  ])("marks a local Oracle disconnect: %s", (message) => {
    expect(shouldMarkDisconnected(message)).toBe(true);
    expect(shouldMarkDisconnected(message, { includeTimeoutSignals: false })).toBe(true);
  });

  it.each([
    ["ORA-03113: end-of-file on communication channel\nORA-02063: preceding line from REMOTE", false],
    ["ORA-02068: following severe error from REMOTE\nORA-03114: not connected to ORACLE", false],
    ["Statement 1 failed: ORA-03113\nORA-02063: preceding line from REMOTE. The manual transaction session was discarded; rollback could not be confirmed.", false],
    ["Statement 1 failed: invalid identifier. The manual transaction session was discarded; rollback could not be confirmed.", false],
    ["java.sql.SQLRecoverableException: Socket read timed out", true],
    ["io.grpc.StatusRuntimeException: DEADLINE_EXCEEDED", true],
  ] as const)("keeps the connection after a remote or timeout pagination error: %s", (message, defaultDecision) => {
    expect(shouldMarkDisconnected(message)).toBe(defaultDecision);
    expect(shouldMarkDisconnected(message, { includeTimeoutSignals: false })).toBe(false);
  });

  it("marks transient etcd gRPC failures as disconnected", () => {
    expect(shouldMarkDisconnected("ETCD_CONNECTION_UNAVAILABLE: etcd is temporarily unavailable")).toBe(true);
    expect(shouldMarkDisconnected("io.grpc.StatusRuntimeException: DEADLINE_EXCEEDED")).toBe(true);
    expect(shouldMarkDisconnected("ETCD_PERMISSION_DENIED: not authorized")).toBe(false);
  });

  it("classifies MySQL/cross-DB auth, host-blocked, limit, and TLS cert errors as non-retryable", () => {
    for (const error of [
      "MySQL connection failed: Server error: ERROR 1045 (28000): Access denied for user 'root'@'10.0.0.1' (using password: YES)",
      "MySQL connection failed: Server error: ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'prod'",
      "MySQL connection failed: Server error: ERROR 1129 (HY000): Host '10.0.0.1' is blocked because of many connection errors",
      "MySQL connection failed: Server error: ERROR 1040 (08004): Too many connections",
      "MySQL connection failed: Server error: ERROR 1698 (28000): Access denied for user 'root'@'localhost'",
      "MySQL connection failed: Server error: ERROR 1862 (HY000): Your password has expired",
      "MySQL connection failed: Server error: ERROR 3118 (HY000): Account is locked",
      "MySQL connection failed: invalid peer certificate: UnknownIssuer",
      "PostgreSQL connection failed: password authentication failed for user app",
      "ORA-01017: invalid username/password; logon denied",
    ]) {
      expect(isNonRetryableAuthOrAccessError(error), error).toBe(true);
    }

    for (const transient of ["MySQL connection failed: Connection refused (os error 61)", "Connection timed out after 5s", "Agent RPC error: ORA-12541: TNS:no listener", "MySQL connection failed: Server error: ERROR 10450 (HY000): synthetic code sharing 1045 prefix"]) {
      expect(isNonRetryableAuthOrAccessError(transient), transient).toBe(false);
    }
  });

  it("separates the scope of immediate MySQL rejections from the reconnect duration", () => {
    for (const error of ["ERROR 1044 (42000)", "Access denied for user 'app'@'%' to database 'prod'"]) {
      expect(reconnectFailureKind(error)).toBe("database");
    }
    for (const error of ["ERROR 1040 (08004)", "errno 1203", "ERROR HY000 (1226)", "Too many connections", "too many clients already"]) {
      expect(reconnectFailureKind(error)).toBe("capacity");
    }
    expect(reconnectFailureKind("ERROR 1045 (28000): Access denied for user")).toBe("auth");
    expect(reconnectFailureKind("ERROR 10440 (42000)")).toBe("transient");
    expect(reconnectFailureKind("ERROR 10400 (08004)")).toBe("transient");
  });
});

it("distinguishes SQL Server login rejection from database and transient failures", () => {
  const error = (code: number) => new Error("SQL Server connection failed: 连接失败 (code: " + code + ", state: 1, class: 14)");
  for (const code of [18452, 18456, 18470, 18486, 18487, 18488, 18489]) {
    expect(reconnectFailureKind(error(code))).toBe("auth");
  }
  expect(reconnectFailureKind("SQL Server connection on routed address `[::1]:1433` failed: 拒绝访问 (code: 4060, state: 1, class: 11)")).toBe("database");
  expect(reconnectFailureKind("Other connection on routed address `test:1433` failed: 拒绝访问 (code: 18456, state: 8, class: 14)")).toBe("transient");
  expect(reconnectFailureKind("SQL Server connection on routed address `server:18456` failed: timeout")).toBe("transient");
  expect(reconnectFailureKind(error(4060))).toBe("database");
  expect(reconnectFailureKind(error(184560))).toBe("transient");
  expect(reconnectFailureKind(error(1205))).toBe("transient");
  expect(reconnectFailureKind("SQL Server connection failed: timeout on port 18456")).toBe("transient");
  expect(reconnectFailureKind("Another driver failed (code: 18456, state: 8, class: 14)")).toBe("transient");
});

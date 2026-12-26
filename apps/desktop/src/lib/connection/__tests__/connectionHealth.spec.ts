import { describe, expect, it } from "vitest";
import { isQueryConnectionInterruption, shouldMarkDisconnected } from "@/lib/connection/connectionHealth";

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
});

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

  it("marks transient etcd gRPC failures as disconnected", () => {
    expect(shouldMarkDisconnected("ETCD_CONNECTION_UNAVAILABLE: etcd is temporarily unavailable")).toBe(true);
    expect(shouldMarkDisconnected("io.grpc.StatusRuntimeException: DEADLINE_EXCEEDED")).toBe(true);
    expect(shouldMarkDisconnected("ETCD_PERMISSION_DENIED: not authorized")).toBe(false);
  });
});

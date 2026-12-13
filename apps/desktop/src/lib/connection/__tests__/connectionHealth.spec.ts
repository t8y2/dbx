import { describe, expect, it } from "vitest";
import { isNonRetryableAuthOrAccessError, shouldMarkDisconnected } from "@/lib/connection/connectionHealth";

describe("connectionHealth", () => {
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
});

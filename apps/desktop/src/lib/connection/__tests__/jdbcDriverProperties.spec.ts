import { describe, expect, it } from "vitest";
import { countConfiguredJdbcDriverProperties, duplicateJdbcDriverPropertyKeys, hasBlankJdbcDriverPropertyKeyWithValue, jdbcDriverPropertyRowsFromRecord, serializeJdbcDriverProperties, supportsJdbcDriverProperties } from "../jdbcDriverProperties";

describe("jdbcDriverProperties helpers", () => {
  it("identifies JDBC-backed database types and legacy/m-jdbc modes", () => {
    expect(supportsJdbcDriverProperties({ db_type: "jdbc" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "dameng" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "h2" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "prestosql" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "gaussdb", driver_profile: "gaussdb-m" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "gaussdb", driver_profile: "gaussdb" })).toBe(false);
    expect(supportsJdbcDriverProperties({ db_type: "sqlserver", driver_profile: "sqlserver-legacy" })).toBe(true);
    expect(supportsJdbcDriverProperties({ db_type: "sqlserver", driver_profile: "sqlserver" })).toBe(false);
    expect(supportsJdbcDriverProperties({ db_type: "mysql" })).toBe(false);
    expect(supportsJdbcDriverProperties({ db_type: "postgres" })).toBe(false);
    expect(supportsJdbcDriverProperties({ db_type: "redis" })).toBe(false);
  });

  it("hydrates sorted rows from saved records while skipping blank keys", () => {
    const rows = jdbcDriverPropertyRowsFromRecord({
      " sm4Mode ": "CBC",
      cipherPath: "/opt/sm/certs",
      "   ": "ignored",
    });
    expect(rows).toEqual([
      { id: "jdbc-prop-0", key: "cipherPath", value: "/opt/sm/certs" },
      { id: "jdbc-prop-1", key: "sm4Mode", value: "CBC" },
    ]);
  });

  it("serializes trimmed keys, ignores blank keys, preserves value whitespace, and lets later duplicates win", () => {
    const rows = [
      { id: "1", key: "  cipherPath ", value: "/opt/sm" },
      { id: "2", key: "   ", value: "orphan-value" },
      { id: "3", key: "sm4Mode", value: "ECB" },
      { id: "4", key: " sm4Mode ", value: "CBC" },
      { id: "5", key: "exactValue", value: " keep spaces " },
    ];
    expect(serializeJdbcDriverProperties(rows)).toEqual({
      cipherPath: "/opt/sm",
      exactValue: " keep spaces ",
      sm4Mode: "CBC",
    });
    expect(countConfiguredJdbcDriverProperties(rows)).toBe(3);
    expect(Array.from(duplicateJdbcDriverPropertyKeys(rows))).toEqual(["sm4Mode"]);
    expect(hasBlankJdbcDriverPropertyKeyWithValue(rows)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { tablespaceQuery } from "../tablespaceQuery";

describe("tablespaceQuery", () => {
  const node = { connectionId: "a", database: "db ' quoted", type: "database" as const };
  it("reads PostgreSQL cluster spaces without interpolating names or calling privileged size functions", () => {
    const sql = tablespaceQuery("postgres", node);
    expect(sql).toMatch(/^SELECT .*tablespace_name/);
    expect(sql).toContain("FROM pg_catalog.pg_tablespace");
    expect(sql).not.toMatch(/quoted|pg_tablespace_size|pg_tablespace_location/);
    expect(tablespaceQuery("postgres", { ...node, type: "schema" })).toBeUndefined();
  });
  it("reads user-accessible Oracle spaces including catalogless schema roots", () => {
    const sql = tablespaceQuery("oracle", node);
    expect(sql).toContain("FROM USER_TABLESPACES");
    expect(sql).not.toMatch(/DBA_|quoted/);
    expect(tablespaceQuery("oracle", { ...node, type: "schema", database: "" })).toBe(sql);
  });
  it("hides the action for unrelated nodes and missing contexts", () => {
    expect(tablespaceQuery("mysql", node)).toBeUndefined();
    expect(tablespaceQuery("oracle", { ...node, type: "table" })).toBeUndefined();
    expect(tablespaceQuery("postgres", { ...node, connectionId: undefined })).toBeUndefined();
    expect(tablespaceQuery("oracle", { ...node, database: undefined })).toBeUndefined();
  });
});

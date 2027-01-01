import { expect, it } from "vitest";
import { canSetGaussdbCompatibility, withGaussdbCompatibility } from "../gaussdbCreateCompatibility";

const native = { db_type: "gaussdb", driver_profile: "gaussdb" } as const;

it.each(["PG", "M", "A", "B", "C", "ORA", "MYSQL", "TD"])("preserves quoted identifiers with %s", (mode) => {
  const sql = 'CREATE DATABASE "app; ""db";';
  expect(withGaussdbCompatibility(sql, native, mode)).toBe(`CREATE DATABASE "app; ""db" DBCOMPATIBILITY = '${mode}';`);
  expect(withGaussdbCompatibility("CREATE DATABASE `table db`;", native, mode)).toContain("`table db` DBCOMPATIBILITY");
});

it("keeps server defaults and declines unsupported profiles or invalid codes", () => {
  const sql = 'CREATE DATABASE "test";';
  expect(withGaussdbCompatibility(sql, native, "")).toBe(sql);
  expect(() => withGaussdbCompatibility(sql, native, "PG' --")).toThrow();
  for (const connection of [{ db_type: "postgres" as const }, { db_type: "opengauss" as const }, { ...native, driver_profile: "opengauss" }, { ...native, driver_profile: "gaussdb-m" }, { ...native, external_config: { gaussdbProductProfile: "huawei-dws" } }]) {
    expect(canSetGaussdbCompatibility(connection)).toBe(false);
    expect(() => withGaussdbCompatibility(sql, connection, "PG")).toThrow();
  }
});

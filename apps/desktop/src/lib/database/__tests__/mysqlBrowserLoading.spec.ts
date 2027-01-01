import { describe, expect, it } from "vitest";
import { supportsMysqlTablePartitions, usesLightweightMysqlBrowser } from "../mysqlBrowserLoading";

describe("native MySQL browser loading policy", () => {
  it.each([undefined, "", "   ", "mysql", " MYSQL "])("allows plain MySQL profile %s", (driver_profile) => {
    expect(usesLightweightMysqlBrowser({ db_type: "mysql", driver_profile, database_info: { productVersion: "5.5.61-38.13", serverComment: "Percona Server" } })).toBe(true);
  });
  it.each(["dolt", "sphinx", "tdsql", "tidb", "starrocks", "selectdb"])("keeps explicit profile %s on its existing path", (driver_profile) => {
    expect(usesLightweightMysqlBrowser({ db_type: "mysql", driver_profile })).toBe(false);
  });
  it.each([{ productVersion: "5.6-MyCat" }, { serverComment: "MYCAT server" }, { productVersion: "5.7-ShardingSphere-Proxy" }])("excludes detected proxy %j", (database_info) => {
    expect(usesLightweightMysqlBrowser({ db_type: "mysql", database_info })).toBe(false);
  });
  it.each(["jdbc", "oracle", "postgres"] as const)("does not change %s", (db_type) => {
    expect(usesLightweightMysqlBrowser({ db_type })).toBe(false);
  });
});

describe("MySQL table partitions policy", () => {
  it.each(["mariadb", " MariaDB "])("shows partitions but keeps %s off the lightweight table path", (driver_profile) => {
    const maria = { db_type: "mysql" as const, driver_profile };
    expect(supportsMysqlTablePartitions(maria)).toBe(true);
    expect(usesLightweightMysqlBrowser(maria)).toBe(false);
    expect(supportsMysqlTablePartitions({ db_type: "jdbc", driver_profile })).toBe(false);
  });
  it.each([undefined, "", "   ", "mysql", " MYSQL ", "tdsql", "TDSQL", " tdsql "])("allows MySQL and TDSQL profile %s", (driver_profile) => {
    expect(supportsMysqlTablePartitions({ db_type: "mysql", driver_profile, database_info: { productVersion: "8.0.30-TXSQL", serverComment: "TDSQL" } })).toBe(true);
  });
  it.each(["dolt", "sphinx", "tidb", "starrocks", "doris", "selectdb", "oceanbase-mysql"])("excludes other MySQL profiles %s", (driver_profile) => {
    expect(supportsMysqlTablePartitions({ db_type: "mysql", driver_profile })).toBe(false);
  });
  it.each([
    { driver_profile: undefined, database_info: { productVersion: "5.6-MyCat" } },
    { driver_profile: undefined, database_info: { serverComment: "MYCAT server" } },
    { driver_profile: undefined, database_info: { productVersion: "5.7-ShardingSphere-Proxy" } },
    { driver_profile: "mariadb", database_info: { serverComment: "MYCAT server" } },
    { driver_profile: "mariadb", database_info: { productVersion: "5.7-ShardingSphere-Proxy" } },
    { driver_profile: "tdsql", database_info: { productVersion: "5.6-MyCat" } },
    { driver_profile: "tdsql", database_info: { productVersion: "5.7-ShardingSphere-Proxy" } },
  ])("excludes detected proxy %j", ({ driver_profile, database_info }) => {
    expect(supportsMysqlTablePartitions({ db_type: "mysql", driver_profile, database_info })).toBe(false);
  });
  it.each(["jdbc", "oracle", "postgres"] as const)("does not enable %s", (db_type) => {
    expect(supportsMysqlTablePartitions({ db_type })).toBe(false);
  });
  it("returns false when connection config is missing", () => {
    expect(supportsMysqlTablePartitions(undefined)).toBe(false);
  });
});

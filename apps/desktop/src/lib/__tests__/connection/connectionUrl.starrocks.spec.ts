import { describe, expect, it } from "vitest";
import { parseConnectionDeepLink } from "@/lib/connection/connectionDeepLink";
import { parseConnectionUrl } from "@/lib/connection/connectionUrl";
import { buildConnectionUrlCopy } from "@/lib/connection/connectionUrlBuilder";

describe("StarRocks MySQL URLs", () => {
  it("retains the selected StarRocks catalog dialect when parsing a Connector/J address", () => {
    const parsed = parseConnectionUrl("jdbc:mysql://fe.example:9030?serverTimezone=GMT%2B8&useSSL=false", "starrocks");
    expect(parsed).toMatchObject({
      dbType: "mysql",
      driverProfile: "starrocks",
      driverLabel: "StarRocks",
      host: "fe.example",
      port: 9030,
      database: undefined,
      urlParams: "serverTimezone=GMT%2B8&useSSL=false",
      ssl: false,
    });
  });

  it("uses the FE port only for the selected profile and retains explicit non-default ports", () => {
    expect(parseConnectionUrl("mysql://fe.example/orders", "starrocks")).toMatchObject({ port: 9030, database: "orders" });
    expect(parseConnectionUrl("mysql://fe.example:9336/orders", "starrocks")).toMatchObject({ port: 9336, driverProfile: "starrocks" });
    expect(parseConnectionUrl("mysql://fe.example/orders")).toMatchObject({ port: 3306, driverProfile: "mysql" });
    expect(parseConnectionUrl("postgresql://db.example/orders", "starrocks")).toMatchObject({ port: 5432, driverProfile: "postgres" });
  });

  it("preserves the dialect across a JDBC copy and explicitly typed connection link", () => {
    const url = buildConnectionUrlCopy({ db_type: "mysql", driver_profile: "starrocks", host: "fe.example", port: 9030, database: "orders", username: "", password: "" }, "jdbcUrl");
    expect(url).toBe("jdbc:mysql://fe.example:9030/orders");
    expect(parseConnectionDeepLink(`dbx://connection/new?type=starrocks&url=${encodeURIComponent(url!)}`)).toMatchObject({ driverProfile: "starrocks", port: 9030, host: "fe.example", database: "orders" });
  });

  it("does not import a Connector/J load balance group as a blank host and a database called loadbalance:", () => {
    const url = "jdbc:mysql:loadbalance://fe1.example:9030,fe2.example:9030,fe3.example:9030?serverTimezone=GMT%2B8&useSSL=false";
    expect(() => parseConnectionUrl(url, "starrocks")).toThrow(/loadbalance/i);
    expect(() => parseConnectionUrl(url.toUpperCase())).toThrow(/loadbalance/i);
  });
});

describe("MySQL protocol selection", () => {
  it.each([
    ["doris", 9030],
    ["selectdb", 9030],
    ["tidb", 4000],
    ["mariadb", 3306],
    ["oceanbase", 2883],
  ] as const)("keeps the selected built-in %s profile", (profile, port) => {
    expect(parseConnectionUrl("jdbc:mysql://db.example/warehouse", profile)).toMatchObject({ dbType: "mysql", driverProfile: profile, port });
  });

  it.each(["jdbc:mysql", "mysql"])("rejects a comma-separated host list in %s URLs", (scheme) => {
    expect(() => parseConnectionUrl(`${scheme}://first.example,second.example/warehouse`, "starrocks")).toThrow(/expected a single host/i);
  });

  it("accepts one IPv6 host with commas in the connection parameters", () => {
    expect(parseConnectionUrl("jdbc:mysql://[2001:db8::1]/warehouse?sessionVariables=a,b", "starrocks")).toMatchObject({
      host: "[2001:db8::1]",
      port: 9030,
      urlParams: "sessionVariables=a,b",
    });
  });

  it.each(["replication", "failover", "sequential"])("rejects opaque Connector/J %s endpoints", (variant) => {
    expect(() => parseConnectionUrl(`jdbc:mysql:${variant}://first.example,second.example/warehouse`, "starrocks")).toThrow(/Unsupported MySQL JDBC URL/);
  });
});

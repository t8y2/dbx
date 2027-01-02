import { expect, it } from "vitest";
import { parseConnectionUrl, applyParsedConnectionUrl } from "@/lib/connection/connectionUrl";
import { connectionDetailUrl } from "@/lib/connection/connectionDetailRows";
import { buildConnectionUrlCopy } from "@/lib/connection/connectionUrlBuilder";

const properties = String.raw`securityMechanism=18;sslConnection=true;sslKeyStoreType=PKCS12;sslKeyStoreLocation=C:\test path\sample%2F&test.p12;`;
const config = { db_type: "db2", name: "sample", host: "example.invalid", port: 50001, username: "", password: "", database: "SAMPLE", url_params: properties } as const;
const prefix = "jdbc:db2://example.invalid:50001/SAMPLE:";

it("keeps Db2 certificate properties separate from the database when filling the form", () => {
  const parsed = parseConnectionUrl(prefix + "user=alice;password=abc%25&=+#;" + properties);
  expect(applyParsedConnectionUrl(config, parsed)).toMatchObject({ ...config, username: "alice", password: "abc%25&=+#", ssl: true });
});

it("copies Db2's literal JDBC suffix and terminates the last property like Db2Agent", () => {
  expect(buildConnectionUrlCopy(config, "jdbcUrl")).toBe(prefix + properties);
  expect(buildConnectionUrlCopy({ ...config, url_params: ":sslConnection=false" }, "jdbcUrl")).toBe(prefix + "sslConnection=false;");
});

it("redacts the complete first and last secret properties, including embedded ampersands", () => {
  const secret = { ...config, url_params: "sslKeyStorePassword=first&part;sslConnection=true;sslTrustStorePassword=last&part;" };
  expect(buildConnectionUrlCopy(secret, "jdbcUrl")).toBe(prefix + "sslKeyStorePassword=***;sslConnection=true;sslTrustStorePassword=***;");
});

it("preserves default ports, IPv6 authorities, and legacy query strings", () => {
  expect(parseConnectionUrl("jdbc:db2://[::1]/APP:sslConnection=false;")).toMatchObject({ port: 50000, database: "APP", ssl: false, urlParams: "sslConnection=false;" });
  expect(parseConnectionUrl("jdbc:db2://example.invalid/APP?currentSchema=DEMO")).toMatchObject({ database: "APP", urlParams: "currentSchema=DEMO" });
  expect(buildConnectionUrlCopy({ ...config, url_params: "" }, "jdbcUrl")).toBe(prefix.slice(0, -1));
});

it("keeps credential values literal when explicitly included and refuses ambiguous separators", () => {
  const userConfig = { ...config, username: "reader", password: "a&b=%25+#" };
  const url = buildConnectionUrlCopy(userConfig, "jdbcUrlWithCredentials")!;
  expect(parseConnectionUrl(url)).toMatchObject({ username: userConfig.username, password: userConfig.password, urlParams: properties });
  expect(buildConnectionUrlCopy(userConfig, "jdbcUrl")).toBe(prefix + properties);
  expect(buildConnectionUrlCopy({ ...userConfig, password: "a;b" }, "jdbcUrlWithCredentials")).toBeNull();
});

it("never folds a literal colon or slash inside a certificate location into the database", () => {
  const raw = "sslConnection=true;sslTrustStoreLocation=/tmp/sample:db.p12;currentSchema=REPORT;";
  expect(parseConnectionUrl(prefix + raw)).toMatchObject({ database: "SAMPLE", urlParams: raw });
  expect(parseConnectionUrl(prefix + "user=demo;password=test;")).toMatchObject({ username: "demo", password: "test", urlParams: "" });
});

it("keeps imported certificate secrets out of DB2 detail previews and legacy query-style JDBC URLs", () => {
  const suffix = "sslKeyStorePassword=fixture&tail;sslConnection=true;sslTrustStorePassword=other&tail;";
  const form = applyParsedConnectionUrl(config, parseConnectionUrl(prefix + suffix));
  const detail = connectionDetailUrl({ ...form, id: "sample" });
  expect(detail).toBe("db2://example.invalid:50001/SAMPLE?sslKeyStorePassword=***;sslConnection=true;sslTrustStorePassword=***;");
  const legacy = "jdbc:db2://example.invalid:50001/SAMPLE?sslConnection=true&sslTrustStorePassword=sample&tail";
  expect(connectionDetailUrl({ ...form, id: "sample", connection_string: legacy })).toBe("jdbc:db2://example.invalid:50001/SAMPLE?sslConnection=true&sslTrustStorePassword=***");
});

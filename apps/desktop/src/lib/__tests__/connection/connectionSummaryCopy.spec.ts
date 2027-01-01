import { describe, expect, it } from "vitest";
import { buildConnectionSummaryCopy, CONNECTION_SUMMARY_COPY_WITH_PASSWORD_FORMATS, connectionSummaryCopyFormats, connectionSummaryHasSecret, type ConnectionSummaryCopyConfig, type ConnectionSummaryField } from "@/lib/connection/connectionSummaryCopy";

const SAVED_CREDENTIAL_SENTINEL = "__DBX_SAVED_CREDENTIAL__:conn-1";

const LABELS: Record<ConnectionSummaryField, string> = {
  name: "Name",
  type: "Type",
  host: "Host",
  port: "Port",
  filePath: "File Path",
  database: "Database",
  schema: "Schema",
  username: "Username",
  password: "Password",
  connectionString: "Connection String",
  urlParams: "URL Parameters",
  ssl: "SSL",
  sshHost: "SSH Host",
  sshPort: "SSH Port",
  sshUser: "SSH User",
  sshPassword: "SSH Password",
};

function config(overrides: Partial<ConnectionSummaryCopyConfig> = {}): ConnectionSummaryCopyConfig {
  return {
    name: "Prod MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "p@ss/w:o#r?d%1=",
    database: "appdb",
    url_params: "",
    ssl: false,
    connection_string: "",
    ...overrides,
  };
}

describe("connectionSummaryCopy", () => {
  it("lists connection fields line by line and omits password by default", () => {
    const text = buildConnectionSummaryCopy(config(), { labels: LABELS });
    expect(text).toBe(["Name: Prod MySQL", "Type: MySQL", "Host: 127.0.0.1", "Port: 3306", "Database: appdb", "Username: root"].join("\n"));
  });

  it("includes verbatim password without URL percent-encoding when requested", () => {
    const text = buildConnectionSummaryCopy(config(), { labels: LABELS, includePassword: true });
    expect(text).toBe(["Name: Prod MySQL", "Type: MySQL", "Host: 127.0.0.1", "Port: 3306", "Database: appdb", "Username: root", "Password: p@ss/w:o#r?d%1="].join("\n"));
  });

  it("respects database override when copying from a specific database node", () => {
    const text = buildConnectionSummaryCopy(config({ database: "default_db" }), { labels: LABELS, database: "analytics" });
    expect(text).toContain("Database: analytics");
    expect(text).not.toContain("Database: default_db");
  });

  it("supports file-based databases with File Path and without Port", () => {
    const sqlite = config({ name: "Local SQLite", db_type: "sqlite", host: "/data/app.db", port: 0, username: "", password: "", database: "" });
    expect(connectionSummaryCopyFormats(sqlite)).toEqual(["details"]);
    expect(buildConnectionSummaryCopy(sqlite, { labels: LABELS })).toBe(["Name: Local SQLite", "Type: SQLite", "File Path: /data/app.db"].join("\n"));
  });

  it("supports non-URL databases such as Nacos and MQ", () => {
    const nacos = config({ name: "Nacos Dev", db_type: "nacos", host: "nacos.internal", port: 8848, username: "nacos", password: "secret", database: "public" });
    expect(connectionSummaryCopyFormats(nacos)).toEqual(["details", "detailsWithPassword"]);
    expect(buildConnectionSummaryCopy(nacos, { labels: LABELS, includePassword: true })).toContain("Password: secret");
  });

  it("redacts secrets in connection_string and url_params unless includePassword is true", () => {
    const item = config({
      password: "",
      connection_string: "postgresql://app:topsecret@db.internal:5432/appdb",
      url_params: "token=abc123&sslmode=require",
      ssl: true,
    });
    expect(connectionSummaryHasSecret(item)).toBe(true);
    const safe = buildConnectionSummaryCopy(item, { labels: LABELS, sslEnabledLabel: "Enabled" })!;
    expect(safe).toContain("Connection String: postgresql://app:***@db.internal:5432/appdb");
    expect(safe).toContain("URL Parameters: token=***&sslmode=require");
    expect(safe).toContain("SSL: Enabled");
    expect(safe).not.toContain("topsecret");
    expect(safe).not.toContain("abc123");

    const full = buildConnectionSummaryCopy(item, { labels: LABELS, includePassword: true, sslEnabledLabel: "Enabled" })!;
    expect(full).toContain("Connection String: postgresql://app:topsecret@db.internal:5432/appdb");
    expect(full).toContain("URL Parameters: token=abc123&sslmode=require");
  });

  it("includes enabled SSH tunnel details and gates SSH password behind includePassword", () => {
    const withSsh = config({
      password: "",
      transport_layers: [
        { type: "ssh", id: "ssh-1", enabled: true, host: "bastion.example.com", port: 2222, user: "ops", password: "ssh-secret" },
        { type: "ssh", id: "ssh-2", enabled: false, host: "disabled.example.com", port: 22, user: "ignored", password: "nope" },
      ],
    });
    expect(connectionSummaryHasSecret(withSsh)).toBe(true);
    expect(connectionSummaryCopyFormats(withSsh)).toEqual(["details", "detailsWithPassword"]);

    const safe = buildConnectionSummaryCopy(withSsh, { labels: LABELS })!;
    expect(safe).toContain("SSH Host: bastion.example.com");
    expect(safe).toContain("SSH Port: 2222");
    expect(safe).toContain("SSH User: ops");
    expect(safe).not.toContain("ssh-secret");
    expect(safe).not.toContain("disabled.example.com");

    const full = buildConnectionSummaryCopy(withSsh, { labels: LABELS, includePassword: true })!;
    expect(full).toContain("SSH Password: ssh-secret");
  });

  it("omits detailsWithPassword when no secret is stored or password is a saved-credential sentinel", () => {
    expect(connectionSummaryCopyFormats(config({ password: "" }))).toEqual(["details"]);
    expect(connectionSummaryCopyFormats(config({ password: SAVED_CREDENTIAL_SENTINEL }))).toEqual(["details"]);
    const full = buildConnectionSummaryCopy(config({ password: SAVED_CREDENTIAL_SENTINEL }), { labels: LABELS, includePassword: true })!;
    expect(full).not.toContain(SAVED_CREDENTIAL_SENTINEL);
    expect(CONNECTION_SUMMARY_COPY_WITH_PASSWORD_FORMATS.has("detailsWithPassword")).toBe(true);
  });

  it("normalizes Redis database index and resolves cluster nodes when host is empty", () => {
    const redis = config({ name: "Redis Cluster", db_type: "redis", host: "", port: 0, redis_connection_mode: "cluster", redis_cluster_nodes: "10.0.0.1:7000,10.0.0.2:7000", database: "2", username: "", password: "" });
    const text = buildConnectionSummaryCopy(redis, { labels: LABELS })!;
    expect(text).toContain("Host: 10.0.0.1:7000,10.0.0.2:7000");
    expect(text).toContain("Database: 2");
    expect(text).not.toContain("Port:");

    const dirtyRedis = config({ db_type: "redis", database: "db2", username: "", password: "" });
    expect(buildConnectionSummaryCopy(dirtyRedis, { labels: LABELS })).toContain("Database: 0");
  });

  it("does not expose username or password for Elasticsearch API-key connections", () => {
    const es = config({ db_type: "elasticsearch", host: "es.internal", port: 9200, username: "stale-user", password: "api-key-value", external_config: { authType: "apiKey" } });
    expect(connectionSummaryHasSecret(es)).toBe(false);
    expect(connectionSummaryCopyFormats(es)).toEqual(["details"]);
    const text = buildConnectionSummaryCopy(es, { labels: LABELS, includePassword: true })!;
    expect(text).not.toContain("stale-user");
    expect(text).not.toContain("api-key-value");
  });

  it("redacts dialect-specific url_params syntax across Teradata, SQL Server, and DB2/Informix", () => {
    const teradata = config({ db_type: "teradata", password: "", url_params: "TMODE=TERA,password=td_secret,CHARSET=UTF8" });
    expect(connectionSummaryHasSecret(teradata)).toBe(true);
    expect(connectionSummaryCopyFormats(teradata)).toEqual(["details", "detailsWithPassword"]);
    expect(buildConnectionSummaryCopy(teradata, { labels: LABELS })).toContain("URL Parameters: TMODE=TERA,password=***,CHARSET=UTF8");
    expect(buildConnectionSummaryCopy(teradata, { labels: LABELS, includePassword: true })).toContain("URL Parameters: TMODE=TERA,password=td_secret,CHARSET=UTF8");

    const sqlServer = config({ db_type: "sqlserver", password: "", url_params: "encrypt=true;password={a;b&c}&trustServerCertificate=true" });
    expect(connectionSummaryHasSecret(sqlServer)).toBe(true);
    expect(buildConnectionSummaryCopy(sqlServer, { labels: LABELS })).toContain("URL Parameters: encrypt=true;password=***&trustServerCertificate=true");
    expect(buildConnectionSummaryCopy(sqlServer, { labels: LABELS, includePassword: true })).toContain("URL Parameters: encrypt=true;password={a;b&c}&trustServerCertificate=true");

    const db2 = config({ db_type: "db2", password: "", url_params: ":currentSchema=APP;password=db2_secret;sslConnection=true" });
    expect(connectionSummaryHasSecret(db2)).toBe(true);
    expect(buildConnectionSummaryCopy(db2, { labels: LABELS })).toContain("URL Parameters: :currentSchema=APP;password=***;sslConnection=true");
    expect(buildConnectionSummaryCopy(db2, { labels: LABELS, includePassword: true })).toContain("URL Parameters: :currentSchema=APP;password=db2_secret;sslConnection=true");

    const unclosedSqlServer = config({ db_type: "sqlserver", password: "", url_params: "encrypt=true;password={unclosed;still_secret" });
    expect(connectionSummaryHasSecret(unclosedSqlServer)).toBe(true);
    expect(buildConnectionSummaryCopy(unclosedSqlServer, { labels: LABELS })).toContain("URL Parameters: encrypt=true;password=***");
  });
});

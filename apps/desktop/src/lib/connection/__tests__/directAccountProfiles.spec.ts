import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { directAccountEndpoint, newAccountFields } from "../directAccountProfiles";

const source: ConnectionConfig = {
  id: "orders",
  name: "Orders",
  host: "DB.example.test",
  port: 6432,
  db_type: "postgres",
  username: "sample",
  password: "sample-only",
  database: "orders",
  default_schema: "private",
  read_only: true,
  production_databases: ["audit"],
  init_script: "SELECT 1",
  save_password: true,
  ssl: true,
};

describe("same-server account profiles", () => {
  it("shares only the direct endpoint when the user and database differ", () => {
    expect(directAccountEndpoint(source)).toBeTruthy();
    expect(directAccountEndpoint({ ...source, host: "db.example.test", driver_profile: "postgres", username: "other", database: "sales" })).toBe(directAccountEndpoint(source));
    for (const patch of [{ host: "other.example.test" }, { port: 5432 }, { db_type: "mysql" as const }, { ssl: false }, { ca_cert_path: "root-ca" }]) expect(directAccountEndpoint({ ...source, ...patch })).not.toBe(directAccountEndpoint(source));
    const mysql = { ...source, db_type: "mysql" as const, port: 3306 };
    expect(directAccountEndpoint(mysql)).toBeTruthy();
    expect(directAccountEndpoint({ ...mysql, driver_profile: "oceanbase" })).toBeUndefined();
  });
  it.each<Partial<ConnectionConfig>>([
    { one_time: true },
    { db_type: "jdbc" },
    { driver_profile: "opengauss" },
    { host: "" },
    { port: 0 },
    { host: "host,second" },
    { connection_string: "postgres://example.test" },
    { url_params: "host=other" },
    { client_cert_path: "cert" },
    { client_key_path: "key" },
    { transport_layers: [{ type: "ssh", id: "tunnel", enabled: true, host: "jump", port: 22, user: "test" }] },
  ])("does not guess routes for %o", (patch) => {
    expect(directAccountEndpoint({ ...source, ...patch })).toBeUndefined();
  });
  it("keeps SSL and production restrictions, excludes credentials, session setup and account-specific scopes", () => {
    const fields = newAccountFields({ ...source, connection_secrets: { test: "example" }, is_production: true });
    expect(fields).toMatchObject({ host: source.host, port: 6432, username: "", password: "", database: "", save_password: false, ssl: true, read_only: true, is_production: true, production_databases: ["audit"] });
    expect(fields.production_databases).not.toBe(source.production_databases);
    for (const k of ["connection_secrets", "default_schema", "init_script", "id", "external_config", "connection_string", "database_info"]) expect(fields).not.toHaveProperty(k);
  });
});

import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { patchConnectionParameter } from "../connectionParameterDocument";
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
  it.each([
    ["postgres", "sslmode", ["require", "verify-ca", "verify-full"]],
    ["mysql", "ssl-mode", ["required", "verify_ca", "verify_identity"]],
  ] as const)("keeps each required %s TLS mode separate and carries it into a blank account", (db_type, name, modes) => {
    const base = { ...source, db_type, ca_cert_path: "example-root.pem", connection_secrets: { test: "example" } };
    const endpoints = new Set([directAccountEndpoint(base)]);
    for (const mode of modes) {
      const url_params = patchConnectionParameter("", name, mode);
      const config = { ...base, url_params };
      const endpoint = directAccountEndpoint(config);
      expect(endpoint).toBeTruthy();
      expect(endpoint).not.toContain(source.password);
      expect(directAccountEndpoint({ ...config, username: "other", database: "sales" })).toBe(endpoint);
      expect(directAccountEndpoint({ ...config, ca_cert_path: "other-root.pem" })).not.toBe(endpoint);
      expect(directAccountEndpoint({ ...config, ssl: false })).not.toBe(endpoint);
      endpoints.add(endpoint);

      const fields = newAccountFields(config);
      expect(fields).toMatchObject({ url_params, ssl: true, ca_cert_path: base.ca_cert_path, username: "", password: "", database: "", save_password: false, read_only: true, production_databases: ["audit"] });
      expect(fields).not.toHaveProperty("connection_secrets");
      expect(fields).not.toHaveProperty("init_script");
      expect(directAccountEndpoint({ ...source, db_type, ...fields })).toBe(endpoint);
    }
    expect(endpoints.size).toBe(modes.length + 1);
  });
  it("retains the three protected combinations saved by the MySQL form", () => {
    const endpoints = new Set<string>();
    for (const [ca, identity] of [
      ["false", "false"],
      ["true", "false"],
      ["true", "true"],
    ] as const) {
      let url_params = patchConnectionParameter("", "require_ssl", "true");
      url_params = patchConnectionParameter(url_params, "verify_ca", ca);
      url_params = patchConnectionParameter(url_params, "verify_identity", identity);
      const config = { ...source, db_type: "mysql" as const, url_params };
      const endpoint = directAccountEndpoint(config);
      expect(endpoint).toBeTruthy();
      endpoints.add(endpoint!);
      const fields = newAccountFields(config);
      expect(fields).toMatchObject({ url_params, ssl: true, username: "", password: "", database: "", save_password: false });
      expect(directAccountEndpoint({ ...config, ...fields })).toBe(endpoint);
      expect(directAccountEndpoint({ ...config, username: "other" })).toBe(endpoint);
      expect(directAccountEndpoint({ ...config, url_params: url_params + "&host=elsewhere" })).toBeUndefined();
    }
    expect(endpoints.size).toBe(3);
  });
  it("uses the managed MySQL name for its sslmode alias without changing the verification level", () => {
    const config = { ...source, db_type: "mysql" as const, url_params: "sslmode=verify_identity", ssl: false };
    expect(directAccountEndpoint(config)).toBeTruthy();
    expect(directAccountEndpoint(config)).toBe(directAccountEndpoint({ ...config, url_params: "ssl-mode=verify_identity" }));
    expect(newAccountFields(config)).toHaveProperty("url_params", "ssl-mode=verify_identity");
  });
  it.each([
    ["postgres", "sslmode=disable"],
    ["postgres", "sslmode=prefer"],
    ["postgres", "sslmode=unknown"],
    ["postgres", "sslmode="],
    ["postgres", "legacy_tls=true"],
    ["postgres", "sslmode=verify_identity"],
    ["postgres", "ssl-mode=require"],
    ["postgres", "sslmode=require&sslmode=require"],
    ["postgres", "sslmode=verify-full&sslmode=disable"],
    ["postgres", "sslmode=require&password=sample-only"],
    ["postgres", "sslmode=require;host=other.example.test"],
    ["postgres", "sslmode=requiresslmode=disable"],
    ["postgres", "sslmode=verify-full%26host%3Dother"],
    ["postgres", "ssl%6dode=require"],
    ["postgres", "sslmode=%72equire"],
    ["postgres", "sslmode=require&"],
    ["postgres", "sslmode=require\n"],
    ["postgres", "sslmode=require#extra"],
    ["postgres", "postgres://db.example.test/?sslmode=require"],
    ["mysql", "ssl-mode=disabled"],
    ["mysql", "ssl-mode=preferred"],
    ["mysql", "ssl-mode=verify-full"],
    ["mysql", "sslmode=require"],
    ["mysql", "ssl-mode=required&sslmode=verify_ca"],
    ["mysql", "ssl-mode=verify_identity&ssl-key=example.pem"],
    ["mysql", "ssl-mode=required=disabled"],
    ["mysql", "ssl-mode=required?host=other.example.test"],
    ["mysql", "require_ssl=true&verify_ca=false&verify_identity=true"],
    ["mysql", "require_ssl=true&verify_ca=true&verify_identity=true&serverName=other"],
    ["mysql", "require_ssl=true&verify_ca=true&verify_identity=false&verify_ca=false"],
    ["mysql", "require_ssl=false&verify_ca=false&verify_identity=false"],
    ["mysql", "require_ssl=true&verify_identity=false"],
    ["postgres", "require_ssl=true&verify_ca=true&verify_identity=true"],
    ["mysql", "tlsServerName=other.example.test"],
  ] as const)("rejects unsafe or non-managed %s parameters without copying %s", (db_type, url_params) => {
    const config = { ...source, db_type, url_params };
    expect(directAccountEndpoint(config)).toBeUndefined();
    expect(newAccountFields(config)).not.toHaveProperty("url_params");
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
    { external_config: {} },
    { transport_layers: [{ type: "ssh", id: "tunnel", enabled: true, host: "jump", port: 22, user: "test" }] },
  ])("does not guess routes for %o", (patch) => {
    const config = { ...source, url_params: "sslmode=verify-full", ...patch };
    expect(directAccountEndpoint({ ...source, ...patch })).toBeUndefined();
    expect(directAccountEndpoint(config)).toBeUndefined();
    expect(newAccountFields(config)).not.toHaveProperty("url_params");
  });
  it("keeps SSL and production restrictions, excludes credentials, session setup and account-specific scopes", () => {
    const fields = newAccountFields({ ...source, connection_secrets: { test: "example" }, is_production: true });
    expect(fields).toMatchObject({ host: source.host, port: 6432, username: "", password: "", database: "", save_password: false, ssl: true, read_only: true, is_production: true, production_databases: ["audit"] });
    expect(fields.production_databases).not.toBe(source.production_databases);
    for (const k of ["connection_secrets", "default_schema", "init_script", "id", "external_config", "connection_string", "database_info"]) expect(fields).not.toHaveProperty(k);
  });
});

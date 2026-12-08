import { describe, expect, it } from "vitest";
import { connectionNeedsPasswordPrompt, connectionUsesPasswordlessAuthentication, withConnectionPassword } from "@/lib/connection/connectionPassword";
import type { ConnectionConfig } from "@/types/database";

function connection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "connection-1",
    name: "Connection",
    db_type: "impala",
    host: "127.0.0.1",
    port: 21050,
    username: "",
    password: "",
    save_password: false,
    ...overrides,
  } as ConnectionConfig;
}

describe("connection password prompting", () => {
  it("stores transient ActiveMQ credentials in the Basic auth block", () => {
    const base = { systemKind: "activemq", adminUrl: "http://localhost:8161/api/jolokia" };
    const broker = connection({ db_type: "mq", driver_profile: "activemq", external_config: { ...base, auth: { kind: "basic", username: "viewer" } } });
    expect(connectionNeedsPasswordPrompt(broker)).toBe(true);
    const prompted = withConnectionPassword(broker, "session-pass");
    expect(prompted.password).toBe("");
    expect(prompted.external_config).toEqual({ ...base, auth: { kind: "basic", username: "viewer", password: "session-pass" } });
    expect(connectionNeedsPasswordPrompt(prompted)).toBe(false);
    expect(connectionNeedsPasswordPrompt(withConnectionPassword(prompted, ""))).toBe(true);
    expect(connectionNeedsPasswordPrompt({ ...broker, external_config: { ...base, auth: { kind: "none" } } })).toBe(false);
  });

  it.each(["sqlserver", "sqlserver-legacy"])("never asks for a SQL password for Windows authentication, including unsupported imported profiles (%s)", (driver_profile) => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "sqlserver", driver_profile, url_params: "sqlserverAuth=windows" }))).toBe(false);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "sqlserver", driver_profile, url_params: "sqlserverAuth=windows", password: "__DBX_SAVED_CREDENTIAL__:ref" }))).toBe(false);
  });

  it("keeps SQL Server password prompting for old connections and SQL authentication", () => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "sqlserver" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "sqlserver", url_params: "sqlserverAuth=sql" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "sqlserver", url_params: "integratedSecurity=true" }))).toBe(true);
  });

  it("treats Impala's default and explicit NOSASL modes as passwordless", () => {
    expect(connectionUsesPasswordlessAuthentication(connection())).toBe(true);
    expect(connectionUsesPasswordlessAuthentication(connection({ url_params: "transportMode=binary;auth=noSasl" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ url_params: "AUTH=NOSASL&fetchSize=1000" }))).toBe(false);
  });

  it("still prompts for Impala authentication modes that can require credentials", () => {
    expect(connectionNeedsPasswordPrompt(connection({ url_params: "auth=LDAP" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ url_params: "principal=impala/_HOST@EXAMPLE.COM" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ url_params: "auth=noSasl;principal=impala/_HOST@EXAMPLE.COM" }))).toBe(true);
  });

  it("allows Kyuubi NONE and NOSASL connections to persist an empty password", () => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "kyuubi", port: 10009, url_params: "auth=NONE" }))).toBe(false);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "kyuubi", port: 10009, url_params: "auth=NOSASL" }))).toBe(false);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "kyuubi", port: 10009, url_params: "" }))).toBe(false);
  });

  it("prompts for Kyuubi authentication modes that require credentials", () => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "kyuubi", port: 10009, url_params: "auth=LDAP" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "kyuubi", port: 10009, url_params: "principal=hive/_HOST@EXAMPLE.COM" }))).toBe(true);
  });

  it("does not change password prompting for other database types", () => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "mysql", port: 3306, url_params: "auth=noSasl" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "postgres", port: 5432, save_password: true }))).toBe(false);
  });
  it("prompts when saving is disabled even if the draft contains a saved reference", () => {
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "mysql", password: "__DBX_SAVED_CREDENTIAL__:ref" }))).toBe(true);
    expect(connectionNeedsPasswordPrompt(connection({ db_type: "mysql", save_password: true, password: "__DBX_SAVED_CREDENTIAL__:ref" }))).toBe(false);
  });
});

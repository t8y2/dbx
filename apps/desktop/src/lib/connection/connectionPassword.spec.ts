import { describe, expect, it } from "vitest";
import type { ConnectionConfig, PluginFormField } from "@/types/database";
import { connectionNeedsPasswordPrompt, isSameConnectionPasswordTarget, pluginConnectionNeedsPasswordPrompt } from "@/lib/connection/connectionPassword";

/** Mirrors the io.dbx.ssh connection-provider password/authentication fields. */
const sshAuthFields: PluginFormField[] = [
  { key: "authentication", label: "Authentication", type: "select", binding: "config", default: "password", options: [] },
  {
    key: "password",
    label: "Password",
    type: "password",
    binding: "password",
    visible_when: { field: "authentication", one_of: ["password", "private-key-password"] },
    required_when: { field: "authentication", one_of: ["password", "private-key-password"] },
  },
];

describe("connectionNeedsPasswordPrompt", () => {
  it("keeps requiring a prompt for password-carrying connections with saving disabled", () => {
    expect(connectionNeedsPasswordPrompt({ db_type: "postgres", save_password: false, password: "" } as never)).toBe(true);
  });

  it("keeps skipping the prompt when a password is stored or saving is allowed", () => {
    expect(connectionNeedsPasswordPrompt({ db_type: "postgres", save_password: false, password: "pw" } as never)).toBe(false);
    expect(connectionNeedsPasswordPrompt({ db_type: "postgres", save_password: true, password: "" } as never)).toBe(false);
  });
});

describe("pluginConnectionNeedsPasswordPrompt", () => {
  it("does not prompt for SSH key auth even with save_password disabled", () => {
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, { authentication: "private-key" })).toBe(false);
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, { authentication: "agent" })).toBe(false);
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, { authentication: "none" })).toBe(false);
  });

  it("prompts when the manifest marks the password field required for the auth mode", () => {
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, { authentication: "password" })).toBe(true);
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, { authentication: "private-key-password" })).toBe(true);
  });

  it("falls back to the manifest field default when external_config omits the condition key", () => {
    // Default "password" → the form (and this check) sees password auth as active.
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, {})).toBe(true);
    expect(pluginConnectionNeedsPasswordPrompt(sshAuthFields, undefined)).toBe(true);
  });

  it("never prompts when the manifest declares no password-bound field", () => {
    const keyPathOnly: PluginFormField[] = [{ key: "private_key_path", label: "Key", type: "text", binding: "config" }];
    expect(pluginConnectionNeedsPasswordPrompt(keyPathOnly, { authentication: "password" })).toBe(false);
    expect(pluginConnectionNeedsPasswordPrompt([], {})).toBe(false);
  });

  it("treats a condition key with no value and no manifest default as unmatched", () => {
    const noDefaultAuth: PluginFormField[] = [
      { key: "authentication", label: "Authentication", type: "select", binding: "config", options: [] },
      {
        key: "password",
        label: "Password",
        type: "password",
        binding: "password",
        visible_when: { field: "authentication", one_of: ["password"] },
        required_when: { field: "authentication", one_of: ["password"] },
      },
    ];
    expect(pluginConnectionNeedsPasswordPrompt(noDefaultAuth, {})).toBe(false);
    expect(pluginConnectionNeedsPasswordPrompt(noDefaultAuth, undefined)).toBe(false);
  });

  it("prompts when the password field is statically required", () => {
    const staticallyRequired: PluginFormField[] = [{ key: "password", label: "Password", type: "password", binding: "password", required: true }];
    expect(pluginConnectionNeedsPasswordPrompt(staticallyRequired, {})).toBe(true);
  });
});

function mysqlConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "mysql-1",
    name: "MySQL",
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "alice",
    password: "old-password",
    database: "app",
    save_password: true,
    ...overrides,
  };
}

describe("isSameConnectionPasswordTarget", () => {
  it("matches when only non-account fields such as name, database, or password differ", () => {
    const saved = mysqlConfig();
    const draft = mysqlConfig({
      name: "Renamed",
      host: " 127.0.0.1 ",
      username: " alice ",
      database: "other_db",
      password: "new-password",
      note: "updated note",
    });
    expect(isSameConnectionPasswordTarget(saved, draft)).toBe(true);
  });

  it("rejects changes to host, port, username (case-sensitive), db_type, or connection_string", () => {
    const saved = mysqlConfig();
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ host: "10.0.0.2" }))).toBe(false);
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ port: 3307 }))).toBe(false);
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ username: "bob" }))).toBe(false);
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ username: "Alice" }))).toBe(false);
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ db_type: "postgres" }))).toBe(false);
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ connection_string: "mysql://other:3306/app" }))).toBe(false);
  });

  it("ignores disabled transport layers and detects changes to enabled transport routes", () => {
    const saved = mysqlConfig({
      transport_layers: [{ id: "ssh-1", type: "ssh", enabled: false, host: "bastion-a", port: 22, user: "ops" }],
    });
    expect(isSameConnectionPasswordTarget(saved, mysqlConfig({ transport_layers: [] }))).toBe(true);

    const tunneled = mysqlConfig({
      transport_layers: [{ id: "ssh-1", type: "ssh", enabled: true, host: "bastion-a", port: 22, user: "ops" }],
    });
    expect(isSameConnectionPasswordTarget(tunneled, mysqlConfig({ transport_layers: [] }))).toBe(false);
    expect(
      isSameConnectionPasswordTarget(
        tunneled,
        mysqlConfig({
          transport_layers: [{ id: "ssh-2", type: "ssh", enabled: true, host: "bastion-b", port: 22, user: "ops" }],
        }),
      ),
    ).toBe(false);
    expect(
      isSameConnectionPasswordTarget(
        tunneled,
        mysqlConfig({
          transport_layers: [{ id: "ssh-2", type: "ssh", name: "Renamed hop", enabled: true, host: "BASTION-A", port: 22, user: "ops" }],
        }),
      ),
    ).toBe(true);
  });

  it("checks Oracle service name/SID, connection type, and sysdba mode", () => {
    const savedOracle: ConnectionConfig = {
      id: "ora-1",
      name: "Oracle",
      db_type: "oracle",
      host: "127.0.0.1",
      port: 1521,
      username: "app_user",
      password: "old",
      database: "FREEPDB1",
      oracle_connection_type: "service_name",
      sysdba: false,
      save_password: true,
    };
    expect(isSameConnectionPasswordTarget(savedOracle, { ...savedOracle, database: "freepdb1", name: "Renamed" })).toBe(true);
    expect(isSameConnectionPasswordTarget(savedOracle, { ...savedOracle, database: "ORCLPDB1" })).toBe(false);
    expect(isSameConnectionPasswordTarget(savedOracle, { ...savedOracle, oracle_connection_type: "sid" })).toBe(false);
    expect(isSameConnectionPasswordTarget(savedOracle, { ...savedOracle, sysdba: true })).toBe(false);
    expect(isSameConnectionPasswordTarget(savedOracle, { ...savedOracle, url_params: "SERVICE NAME=OTHER" })).toBe(false);
    const savedOci: ConnectionConfig = {
      ...savedOracle,
      database: "APP",
      driver_profile: "oci",
      oracle_connection_type: "tns",
      oracle_oci_tns_admin: "/wallet/primary",
    };
    expect(isSameConnectionPasswordTarget(savedOci, { ...savedOci, name: "Renamed" })).toBe(true);
    expect(isSameConnectionPasswordTarget(savedOci, { ...savedOci, oracle_oci_tns_admin: "/wallet/secondary" })).toBe(false);
    expect(isSameConnectionPasswordTarget(savedOci, { ...savedOci, driver_profile: undefined })).toBe(false);
  });
});

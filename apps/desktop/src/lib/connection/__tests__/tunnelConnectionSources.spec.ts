import { describe, expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { sshConnectionSourceBlockReason, sshConnectionSourceOptions, sshConnectionSourceSummary } from "@/lib/connection/tunnelConnectionSources";

const USER = "deploy";
const BASTION_SUMMARY = `${USER}@bastion.internal:2222`;

function connection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: "bastion",
    name: "Bastion",
    db_type: "plugin",
    plugin_id: "io.dbx.ssh",
    plugin_connection_type: "ssh",
    host: "bastion.internal",
    port: 2222,
    username: USER,
    password: "secret",
    database: null,
    external_config: { protocol: "ssh", authentication: "password" },
    ...overrides,
  } as ConnectionConfig;
}

describe("sshConnectionSourceOptions", () => {
  it("lists saved SSH connections with a user@host:port summary", () => {
    const options = sshConnectionSourceOptions([connection()], undefined);

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ id: "bastion", name: "Bastion", summary: BASTION_SUMMARY, blockReason: null });
  });

  it("ignores connections that are not saved SSH connections", () => {
    const options = sshConnectionSourceOptions([connection(), connection({ id: "mysql", name: "MySQL", db_type: "mysql", plugin_id: undefined, plugin_connection_type: undefined }), connection({ id: "other-plugin", plugin_id: "com.example.terminal" })], undefined);

    expect(options.map((option) => option.id)).toEqual(["bastion"]);
  });

  it("marks the connection being edited as unusable", () => {
    const options = sshConnectionSourceOptions([connection()], "bastion");

    expect(options[0].blockReason).toBe("self");
  });

  it("marks a ProxyJump chain and its own tunnels as unusable", () => {
    const nested = connection({
      id: "nested",
      external_config: { protocol: "ssh", authentication: "password", jump_hosts: [{ host: "hop" }] },
    });
    const tunneled = connection({
      id: "tunneled",
      transport_layers: [{ type: "proxy", id: "p1", enabled: true, host: "127.0.0.1", port: 1080 }],
    });

    expect(sshConnectionSourceBlockReason(nested, undefined)).toBe("jumpHosts");
    expect(sshConnectionSourceBlockReason(tunneled, undefined)).toBe("ownTunnel");
  });

  it("rejects credential sources the tunnel dialer cannot run", () => {
    const commandPassword = connection({
      id: "command-password",
      external_config: { protocol: "ssh", authentication: "password", password_source: "command" },
    });
    const commandPassphrase = connection({
      id: "command-passphrase",
      password: "",
      external_config: { protocol: "ssh", authentication: "private-key", private_key_path: "/keys/b", passphrase_command: "op read ..." },
    });
    const inlineKey = connection({
      id: "inline-key",
      password: "",
      external_config: { protocol: "ssh", authentication: "private-key" },
      connection_secrets: { private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    });

    expect(sshConnectionSourceBlockReason(commandPassword, undefined)).toBe("passwordCommand");
    expect(sshConnectionSourceBlockReason(commandPassphrase, undefined)).toBe("passphraseCommand");
    expect(sshConnectionSourceBlockReason(inlineKey, undefined)).toBe("inlinePrivateKey");
  });

  it("rejects a connection whose password is not saved", () => {
    const unsaved = connection({ save_password: false, password: "" });

    expect(sshConnectionSourceBlockReason(unsaved, undefined)).toBe("passwordNotSaved");
  });

  it("accepts a stored passphrase even when a passphrase command is configured", () => {
    const stored = connection({
      password: "",
      external_config: { protocol: "ssh", authentication: "private-key", private_key_path: "/keys/b", passphrase_command: "op read ..." },
      connection_secrets: { private_key_passphrase: "unlock" },
    });

    expect(sshConnectionSourceBlockReason(stored, undefined)).toBeNull();
  });

  it("rejects a protocol that is not SSH", () => {
    const telnet = connection({ external_config: { protocol: "telnet" } });

    expect(sshConnectionSourceBlockReason(telnet, undefined)).toBe("protocol");
  });

  it("sorts options by name and falls back to the summary when a name is missing", () => {
    const options = sshConnectionSourceOptions([connection({ id: "z", name: "Zulu" }), connection({ id: "a", name: "" })], undefined);

    expect(options.map((option) => option.name)).toEqual([BASTION_SUMMARY, "Zulu"]);
  });
});

describe("sshConnectionSourceSummary", () => {
  it("defaults the port and omits an empty user", () => {
    expect(sshConnectionSourceSummary(connection({ port: 0, username: "" }))).toBe("bastion.internal:22");
  });
});

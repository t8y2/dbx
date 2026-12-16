import { describe, expect, it } from "vitest";
import type { SshTunnelConfig } from "@/types/database";
import { applySshAuthMethod, applySshKeySource, inferSshAuthMethod, inferSshKeySource, resolveSshKeySource } from "../sshAuthMethod";

function sshLayer(overrides: Partial<SshTunnelConfig> = {}): SshTunnelConfig {
  return {
    id: "ssh-1",
    host: "jump.example.com",
    port: 22,
    user: "root",
    password: "password-secret",
    key_path: "~/.ssh/id_ed25519",
    private_key: "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----",
    key_passphrase: "key-secret",
    use_ssh_agent: false,
    ssh_agent_sock_path: "/custom/agent.sock",
    auth_method: "password",
    ...overrides,
  };
}

describe("SSH authentication method state", () => {
  it("enables agent authentication while preserving its custom socket", () => {
    const layer = sshLayer();

    applySshAuthMethod(layer, "agent");

    expect(layer).toMatchObject({
      auth_method: "agent",
      use_ssh_agent: true,
      ssh_agent_sock_path: "/custom/agent.sock",
      password: "",
      key_path: "",
      private_key: "",
      key_passphrase: "",
    });
  });

  it.each([
    ["password", "password-secret", "", "", ""],
    ["key", "", "~/.ssh/id_ed25519", "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----", "key-secret"],
    ["key+password", "password-secret", "~/.ssh/id_ed25519", "-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----", "key-secret"],
    ["none", "", "", "", ""],
  ] as const)("disables agent when switching to %s", (method, password, keyPath, privateKey, keyPassphrase) => {
    const layer = sshLayer({ auth_method: "agent", use_ssh_agent: true });

    applySshAuthMethod(layer, method);

    expect(layer.auth_method).toBe(method);
    expect(layer.use_ssh_agent).toBe(false);
    expect(layer.password).toBe(password);
    expect(layer.key_path).toBe(keyPath);
    expect(layer.private_key).toBe(privateKey);
    expect(layer.key_passphrase).toBe(keyPassphrase);
    expect(layer.ssh_agent_sock_path).toBe("/custom/agent.sock");
  });

  it("infers agent for a legacy connection without an auth method", () => {
    const layer = sshLayer({ auth_method: undefined, password: "", key_path: "", private_key: "", use_ssh_agent: true });

    expect(inferSshAuthMethod(layer)).toBe("agent");
    expect(layer.ssh_agent_sock_path).toBe("/custom/agent.sock");
  });

  it("infers key auth when only inline private_key is configured", () => {
    const layer = sshLayer({ auth_method: undefined, password: "", key_path: "", use_ssh_agent: false });

    expect(inferSshAuthMethod(layer)).toBe("key");
  });

  it("switches between file and inline key sources while clearing the opposite field", () => {
    const layer = sshLayer({ key_path: "~/.ssh/id_rsa", private_key: "" });
    expect(inferSshKeySource(layer)).toBe("file");

    expect(applySshKeySource(layer, "inline")).toBe("inline");
    expect(layer.key_path).toBe("");
    expect(resolveSshKeySource(layer, { [layer.id]: "inline" })).toBe("inline");

    layer.private_key = "__DBX_SAVED_CREDENTIAL__:abc";
    expect(inferSshKeySource(layer)).toBe("inline");

    expect(applySshKeySource(layer, "file")).toBe("file");
    expect(layer.private_key).toBe("");
    expect(resolveSshKeySource(layer, { [layer.id]: "file" })).toBe("file");
  });
});

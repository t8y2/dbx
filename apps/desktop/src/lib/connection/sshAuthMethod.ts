import type { SshTunnelConfig } from "@/types/database";

export type SshAuthMethod = NonNullable<SshTunnelConfig["auth_method"]>;
export type SshKeySource = "file" | "inline";

export function inferSshAuthMethod(hop: Partial<SshTunnelConfig>): SshAuthMethod {
  if (hop.key_path?.trim() || hop.private_key?.trim()) return "key";
  if (hop.password) return "password";
  if (hop.use_ssh_agent) return "agent";
  return "none";
}

export function applySshAuthMethod(layer: SshTunnelConfig, value: unknown) {
  const method: SshAuthMethod = value === "key" ? "key" : value === "key+password" ? "key+password" : value === "agent" ? "agent" : value === "none" ? "none" : "password";
  layer.auth_method = method;
  layer.use_ssh_agent = method === "agent";

  if (method !== "password" && method !== "key+password") layer.password = "";
  if (method !== "key" && method !== "key+password") {
    layer.key_path = "";
    layer.private_key = "";
    layer.key_passphrase = "";
  }
}

export function inferSshKeySource(layer: Pick<SshTunnelConfig, "private_key"> | null | undefined): SshKeySource {
  return layer?.private_key?.trim() ? "inline" : "file";
}

export function resolveSshKeySource(layer: Pick<SshTunnelConfig, "id" | "private_key"> | null | undefined, overrides: Readonly<Record<string, SshKeySource>>): SshKeySource {
  if (!layer) return "file";
  return overrides[layer.id] ?? inferSshKeySource(layer);
}

export function applySshKeySource(layer: SshTunnelConfig, source: SshKeySource): SshKeySource {
  if (source === "inline") {
    layer.key_path = "";
    return "inline";
  }
  layer.private_key = "";
  return "file";
}

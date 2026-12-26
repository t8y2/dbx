import { invoke } from "@tauri-apps/api/core";
import { normalizeSshLocalPort, sshLocalPortSupportedForConnection } from "@/lib/connection/sshLocalPort";
import type { ConnectionConfig } from "@/types/database";

export function startupSshForwardPort(connection: ConnectionConfig): number | undefined {
  if (connection.one_time || !sshLocalPortSupportedForConnection(connection)) return;
  const enabledLayers = connection.transport_layers?.filter((layer) => layer.enabled !== false) ?? [];
  const last = enabledLayers[enabledLayers.length - 1];
  if (last?.type === "ssh" && !last.profile_id) return normalizeSshLocalPort(last.local_port);
}

export function loadStartupSshForwardIds(): Promise<string[]> {
  return invoke("load_startup_ssh_forward_ids");
}

export function setStartupSshForward(connectionId: string, enabled: boolean): Promise<void> {
  return invoke("set_startup_ssh_forward", { connectionId, enabled });
}

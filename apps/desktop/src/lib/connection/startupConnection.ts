import { safeLocalStorageGet, safeLocalStorageRemove, safeLocalStorageSet } from "@/lib/backend/safeStorage";

// 不同设备可访问的网络不同，偏好仅在本机按连接 ID 保存。
const prefix = "dbx-manual-start:";

export function autoConnectOnRestore(id?: string): boolean {
  return !id || safeLocalStorageGet(prefix + id) !== "1";
}

export function saveAutoConnectOnRestore(id: string, enabled: boolean): boolean {
  return safeLocalStorageSet(prefix + id, enabled ? "0" : "1");
}

export function removeStartupConnectionPreference(id: string) {
  safeLocalStorageRemove(prefix + id);
}

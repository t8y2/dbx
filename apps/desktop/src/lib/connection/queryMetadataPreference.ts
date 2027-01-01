import { safeLocalStorageGet, safeLocalStorageSet } from "@/lib/backend/safeStorage";

// Local UI preference only. Never add this flag to a connection's JDBC parameters.
const key = (connectionId: string) => `dbx-query-metadata:${connectionId}`;

export function automaticQueryMetadata(connectionId?: string): boolean {
  return !connectionId || safeLocalStorageGet(key(connectionId)) !== "off";
}

export function saveAutomaticQueryMetadata(connectionId: string, enabled: boolean): boolean {
  return safeLocalStorageSet(key(connectionId), enabled ? "on" : "off");
}

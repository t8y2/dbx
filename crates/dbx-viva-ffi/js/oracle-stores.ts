// In place of the web client's stores, caches and guards, for its code of Oracle. Every
// request runs in an engine of its own, and the native client has asked about what writes
// before it runs it.

let connection: any = {};

export function connected(config: unknown) {
  connection = config;
}

export const useConnectionStore = () => ({
  getConfig: () => connection,
  connectedIds: { has: () => true },
  connectionStateRevision: () => 0,
  isCurrentConnectionStateRevision: () => true,
  invalidateOracleTriggerLists: async () => {},
  syncOracleTriggerNodeState: () => {},
});
export const useSettingsStore = () => ({ editorSettings: {} });
export const executeWithProductionSqlGuard = async ({ execute }: { execute: () => Promise<unknown> }) => execute();
export const invalidateObjectDdl = async () => {};
export const invalidateObjectMetadataFacet = async () => {};
export const formatSqlForDisplay = async (sql: string) => sql;
export const MAX_SQL_FORMAT_CHARS = 0;

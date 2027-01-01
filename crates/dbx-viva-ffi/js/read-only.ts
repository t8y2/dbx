// In place of @/lib/database/readOnlyWriteAccess, which also asks the user to unlock writes.
export const connectionIsEffectivelyReadOnly = (connection?: { read_only?: boolean }) => !!connection?.read_only;

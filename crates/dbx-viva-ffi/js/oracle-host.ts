// What the web client's code for Oracle asks its backend for, besides host.ts. oracle.rs
// answers.
import { ask } from "./host";

export * from "./host";
// The texts of the web client are told by their keys, which only its code for what went wrong asks for.
export default { global: { t: (key: string) => key } };

export const buildTableStructureChangeSql = ask("buildTableStructureChangeSql");
export const buildCreatePartitionedTableSql = ask("buildCreatePartitionedTableSql");
export const listConstraints = ask("listConstraints");
export const prepareOracleTriggerSql = ask("prepareOracleTriggerSql");
export const buildDropObjectSql = ask("buildDropObjectSql");

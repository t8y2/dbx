import type { ConnectionConfig } from "@/types/database";
import { gaussdbConnectionMode } from "./jdbcDialect";

// 建库选项按部署形态列出，当前连接的标识符引用方式不能推断目标库的兼容模式。
export const gaussdbCreateModes = {
  common: ["PG", "M"],
  centralized: ["A", "B", "C"],
  distributed: ["ORA", "MYSQL", "TD"],
} as const;

type Connection = Pick<ConnectionConfig, "db_type" | "driver_profile" | "external_config">;

export function canSetGaussdbCompatibility(connection?: Connection): boolean {
  return connection?.db_type === "gaussdb" && (!connection.driver_profile || connection.driver_profile.toLowerCase() === "gaussdb") && gaussdbConnectionMode(connection) === "native";
}

export function withGaussdbCompatibility(sql: string, connection: Connection | undefined, mode: string): string {
  if (!mode) return sql;
  if (
    !canSetGaussdbCompatibility(connection) ||
    !Object.values(gaussdbCreateModes)
      .flat()
      .some((code) => code === mode)
  )
    throw new Error("Invalid GaussDB DBCOMPATIBILITY");
  // 保留原构造器引用的完整库名，包括名称中的分号。
  return `${sql.replace(/;\s*$/, "")} DBCOMPATIBILITY = '${mode}';`;
}

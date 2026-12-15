import type { ConnectionConfig } from "@/types/database";

export function supportsMysqlPoolSettings(config: Pick<ConnectionConfig, "db_type" | "driver_profile">) {
  const profile = config.driver_profile?.trim().toLowerCase();
  return config.db_type === "mysql" && (!profile || profile === "mysql" || profile === "mariadb");
}

/** An empty number input is the empty string even with v-model.number. */
export function mysqlConnectionLimit(value: unknown): number | undefined {
  if (value == null || value === "") return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff) throw new RangeError("Invalid MySQL connection limit");
  return limit;
}

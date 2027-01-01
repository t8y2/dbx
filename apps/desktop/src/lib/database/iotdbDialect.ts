export function iotdbSqlDialect(urlParams: string | undefined, connectionString: string | undefined): string | undefined {
  const merged = new Map<string, string>();
  addIoTDBConnectionParams(merged, connectionString?.split("?", 2)[1]?.split("#", 1)[0]);
  addIoTDBConnectionParams(merged, urlParams);
  return (merged.get("sql_dialect") || merged.get("dialect"))?.trim().toLowerCase();
}

function addIoTDBConnectionParams(target: Map<string, string>, raw: string | undefined) {
  const params = new URLSearchParams((raw ?? "").trim().replace(/^\?/, ""));
  for (const [key, value] of params) target.set(key.toLowerCase(), value);
}

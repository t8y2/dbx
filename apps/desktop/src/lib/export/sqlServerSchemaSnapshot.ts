import * as api from "@/lib/backend/api";
import { filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import { sqlTextFingerprint } from "@/lib/sql/sqlTextFingerprint";
import type { ConnectionConfig } from "@/types/database";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { downloadSavedSqlArchive } from "@/lib/savedSql/savedSqlExport";
import { promptExportSavePath } from "./exportPath";

// 大写字母单独标记，避免在大小写不敏感的文件系统中覆盖同名对象。
// 每段加前缀以避开设备名，长标识符用原名指纹缩短，为解压目录预留路径长度。
function encodeName(name: string): string {
  return encodeURIComponent(name)
    .replaceAll("~", "%7E")
    .replaceAll(".", "%2E")
    .replaceAll("*", "%2A")
    .replace(/%[0-9A-F]{2}|[A-Z]/g, (part) => (part.length === 1 ? "~" + part : part));
}

function pathPart(name: string): string {
  const encoded = encodeName(name);
  if (encoded.length <= 80) return "db-" + encoded;
  const prefix = encodeName(Array.from(name).slice(0, 5).join(""));
  return "long-" + prefix + "-" + sqlTextFingerprint(name).replace(":", "-");
}

export async function collectSqlServerSnapshot(connection: ConnectionConfig, database: string, isCurrent: () => boolean, onProgress?: (schema: string, position: number, total: number) => void) {
  const connectionId = connection.id;
  const files: Record<string, Uint8Array> = {};
  const skipped: string[] = [];
  const encoder = new TextEncoder();
  function checkTarget() {
    if (!isCurrent()) throw new Error("Snapshot target changed");
  }

  // 原生 SQL Server 可返回全部模式，读取对象之前按侧栏的连接配置筛选。
  const schemas = filterSchemaNamesForConnection(await api.listSchemas(connectionId, database, true), connection, database);
  for (const schema of schemas) {
    checkTarget();
    const objects = await api.listObjects(connectionId, database, schema, ["TABLE", "VIEW", "PROCEDURE", "FUNCTION"]);
    for (const [index, object] of objects.entries()) {
      checkTarget();
      const { object_type: kind, name } = object;
      if (kind !== "TABLE" && kind !== "VIEW" && kind !== "PROCEDURE" && kind !== "FUNCTION") continue;
      if (!schema || !name || (object.schema && object.schema !== schema)) throw new Error("Invalid SQL Server snapshot identity");
      const path = pathPart(schema) + "/" + kind.toLowerCase() + "s/" + pathPart(name) + ".sql";
      if (path in files) throw new Error("Duplicate SQL Server snapshot path: " + path);
      onProgress?.(schema, index + 1, objects.length);
      const label = kind + " " + schema + "." + name;
      let sql: string;
      try {
        sql = kind === "TABLE" ? await api.getTableDdl(connectionId, database, schema, name) : (await api.getObjectSource(connectionId, database, schema, name, kind)).source;
      } catch (error) {
        skipped.push(label + " · " + (error instanceof Error ? error.message : String(error)));
        continue;
      }
      if (!sql?.trim() || (kind === "TABLE" && /^CREATE TABLE [^\n]+\(\s*\)\s*;?/im.test(sql))) {
        skipped.push(label);
        continue;
      }
      files[path] = encoder.encode(sql);
    }
  }
  checkTarget();
  return { files, skipped };
}

export async function saveSqlServerSnapshot(files: Record<string, Uint8Array>, isCurrent: () => boolean) {
  const defaultFileName = "sqlserver-schema.zip";
  if (!isTauriRuntime()) {
    await downloadSavedSqlArchive(files, defaultFileName);
    return true;
  }
  const path = await promptExportSavePath({ defaultFileName, filters: [{ name: "ZIP", extensions: ["zip"] }] });
  if (!path || !isCurrent()) return false;
  const [{ zip }, { writeFile }] = await Promise.all([import("fflate"), import("@tauri-apps/plugin-fs")]);
  const bytes = await new Promise<Uint8Array>((resolve, reject) => zip(files, (error, data) => (error ? reject(error) : resolve(data))));
  if (!isCurrent()) return false;
  await writeFile(path, bytes);
  return true;
}

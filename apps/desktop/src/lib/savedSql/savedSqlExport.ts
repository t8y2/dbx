import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { ensureSqlExtension, stripSqlExtension } from "@/lib/savedSql/savedSqlFileName";

export function savedSqlExportFileName(name: string): string {
  return (
    ensureSqlExtension(name)
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
      .trim() || "untitled.sql"
  );
}

export function uniqueSavedSqlExportFileName(name: string, takenNames: Set<string>): string {
  const normalized = savedSqlExportFileName(name);
  const occupied = new Set([...takenNames].map((taken) => taken.toLocaleLowerCase()));
  const base = stripSqlExtension(normalized);
  let candidate = normalized;
  let counter = 2;
  while (occupied.has(candidate.toLocaleLowerCase())) {
    candidate = `${base} (${counter++}).sql`;
  }
  takenNames.add(candidate);
  return candidate;
}

export async function exportSavedSqlFileContent(sql: string, fileName: string): Promise<"saved" | "cancelled"> {
  const defaultFileName = savedSqlExportFileName(fileName);
  if (isTauriRuntime()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { writeTextFile } = await import("@tauri-apps/plugin-fs");
    const path = await save({
      defaultPath: defaultFileName,
      filters: [{ name: "SQL", extensions: ["sql"] }],
    });
    if (!path) return "cancelled";
    await writeTextFile(path, sql);
    return "saved";
  }

  downloadSavedSqlBlob(new Blob([sql], { type: "text/plain;charset=utf-8" }), defaultFileName);
  return "saved";
}

export async function downloadSavedSqlArchive(entries: Record<string, Uint8Array>, fileName: string) {
  const { zip } = await import("fflate");
  const bytes = await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    zip(entries, (error, data) => {
      if (error) reject(error);
      else resolve(data.slice());
    });
  });
  downloadSavedSqlBlob(new Blob([bytes], { type: "application/zip" }), fileName);
}

function downloadSavedSqlBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

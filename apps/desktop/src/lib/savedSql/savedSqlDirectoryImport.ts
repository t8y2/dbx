export interface SavedSqlDirectoryImportEntry {
  name: string;
  path: string;
  is_dir: boolean;
  children: SavedSqlDirectoryImportEntry[];
}

export interface SavedSqlDirectoryImportFile {
  name: string;
  path: string;
  folderNames: string[];
  browserFile?: File;
}

export function collectSavedSqlDirectoryImportFiles(entries: SavedSqlDirectoryImportEntry[], folderNames: string[] = []): SavedSqlDirectoryImportFile[] {
  const files: SavedSqlDirectoryImportFile[] = [];
  for (const entry of entries) {
    if (entry.is_dir) {
      files.push(...collectSavedSqlDirectoryImportFiles(entry.children, [...folderNames, entry.name]));
    } else {
      files.push({ name: entry.name, path: entry.path, folderNames });
    }
  }
  return files;
}

export function collectBrowserSavedSqlDirectoryImportFiles(files: readonly File[]): SavedSqlDirectoryImportFile[] {
  const sqlFiles: SavedSqlDirectoryImportFile[] = [];
  for (const browserFile of files) {
    const path = browserFile.webkitRelativePath;
    const parts = path.split("/");
    if (parts.length < 2 || parts.some((part) => !part || part === "." || part === "..") || !/\.sql$/i.test(browserFile.name)) continue;
    sqlFiles.push({ name: browserFile.name, path, folderNames: parts.slice(1, -1), browserFile });
  }
  return sqlFiles;
}

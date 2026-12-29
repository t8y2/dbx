import { normalizeExternalSqlPath } from "@/lib/sql/sqlFileOpen";

export interface SqlTransferSource {
  root: string;
  path: string;
  directory: boolean;
}

export function topLevelSqlSources(entries: readonly SqlTransferSource[]) {
  const paths = new Map(entries.map((entry) => [normalizeExternalSqlPath(entry.path), entry]));
  return [...paths]
    .filter(([path]) => {
      for (let index = path.lastIndexOf("/"); index > 0; index = path.lastIndexOf("/", index - 1)) {
        if (paths.get(path.slice(0, index))?.directory) return false;
      }
      return true;
    })
    .map(([, entry]) => entry);
}

export function canPasteSqlEntries(entries: readonly SqlTransferSource[], directory: string) {
  const destination = normalizeExternalSqlPath(directory);
  return (
    entries.length > 0 &&
    !entries.some((entry) => {
      const path = normalizeExternalSqlPath(entry.path);
      return entry.directory && (destination === path || destination.startsWith(path + "/"));
    })
  );
}

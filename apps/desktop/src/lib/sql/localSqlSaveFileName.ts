import { defaultSavedQueryFileName } from "./sqlFileOpen";

export interface LocalSqlSaveFileNameSource {
  /** Name the user typed into the "Save to SQL Library" dialog's 文件名 field (#16577). */
  typedName?: string;
  /** Name of the external SQL file the tab is already bound to, if any. */
  currentFileName?: string;
  /** Tab title, only used when there is nothing better to offer. */
  tabTitle: string;
  databaseType?: string;
}

/**
 * Default file name for the native save dialog behind
 * "Save to SQL Library → 保存到本地" (#16577).
 *
 * The dialog's 文件名 field is the name the user chose for this SQL, so it has to
 * win over the tab title: a fresh tab is titled `query_4`, which used to make
 * every local save offer `query_4.sql` even after the entry had been renamed.
 * A tab already bound to a file keeps that file's name (save-as of a copy).
 */
export function localSqlSaveFileName(source: LocalSqlSaveFileNameSource): string {
  const currentFileName = source.currentFileName?.trim() ?? "";
  if (currentFileName) return currentFileName;
  const typedName = source.typedName?.trim() ?? "";
  if (typedName) return defaultSavedQueryFileName(dropKnownExtension(typedName), source.databaseType);
  return defaultSavedQueryFileName(source.tabTitle, source.databaseType);
}

/** Drop a `.sql`/`.js` suffix so the connection's dialect decides the extension. */
function dropKnownExtension(fileName: string): string {
  return fileName.replace(/\.(sql|js)$/i, "");
}

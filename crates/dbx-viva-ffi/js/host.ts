// What the web client's code asks its backend for. The answers come from ai_context.rs and
// tables.rs: they take the questions that are open, find the answers side by side and hand them back.
interface Question {
  id: number;
  method: string;
  args: unknown[];
}

let open: Question[] = [];
let asked = 0;
const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();

const ask =
  (method: string) =>
  (...args: unknown[]): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++asked;
      waiting.set(id, { resolve, reject });
      open.push({ id, method, args });
    });

export function questions(): string {
  const taken = open;
  open = [];
  return JSON.stringify(taken);
}

export function answer(json: string): void {
  for (const { id, value, error } of JSON.parse(json)) {
    const question = waiting.get(id)!;
    waiting.delete(id);
    if (error === undefined) question.resolve(value);
    else question.reject(new Error(error));
  }
}

// In place of @/lib/backend/api, @/lib/metadata/tableMetadataReads and @/i18n.
export const listTables = ask("tables");
export const listSchemas = ask("schemas");
export const vectorListCollections = ask("collections");
export const loadDocsAnnotations = ask("annotations");
export const aiComplete = ask("complete");
export const tableReads = { getColumns: ask("columns"), listIndexes: ask("indexes"), listForeignKeys: ask("foreignKeys") };

// What the menus of tables ask for; tables.rs answers.
export const getColumns = ask("getColumns");
export const getTableComment = ask("getTableComment");
export const listIndexes = ask("listIndexes");
export const listForeignKeys = ask("listForeignKeys");
export const listTriggers = ask("listTriggers");
export const getObjectSource = ask("getObjectSource");
export const getTableDdl = ask("getTableDdl");
export const getTableDisplayDdl = ask("getTableDisplayDdl");
export const buildCreateTableSql = ask("buildCreateTableSql");
export const buildViewDdlSql = ask("buildViewDdlSql");
export const buildDuplicateTableStructureSql = ask("buildDuplicateTableStructureSql");
export const buildCopyTableDataSql = ask("buildCopyTableDataSql");

/** Tell which action was found for the question. */
export const routed = ask("routed");

// The engine has none, and what uses it here wants the length alone.
class TextEncoder {
  encode = (text: string) => ({ byteLength: encodeURIComponent(text).replace(/%../g, "%").length });
}

// Rust ends what takes too long.
Object.assign(globalThis, { setTimeout: () => 0, clearTimeout: () => undefined, TextEncoder });

let locale = "en";
export const currentLocale = () => locale;
export default {}; // the texts, for code that comes along and is not called

/** Say where the user is, which the engine does not know. */
export function locate(code: string, timeZone: string): void {
  locale = code;
  Object.assign(globalThis, { Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone }) }) } });
}

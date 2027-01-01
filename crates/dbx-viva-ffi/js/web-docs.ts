// The entry of web-docs.js: the web client's data dictionary, as the bytes of its file.
// docs.rs runs it and answers what it asks of the database.
import "./text-encoder";
import { applyTemplate } from "@/lib/docs/dataDictionary";
import { startDataDictionaryExport } from "@/lib/docs/dataDictionaryExportTask";
import { saved } from "./docs-host";

export { answer, questions } from "./host";

let reply: Promise<string>;

/** Start on a dictionary. It waits while there are questions. */
export function prepare(json: string): void {
  reply = dictionary(JSON.parse(json)).then((written) => JSON.stringify(written));
}

export const prepared = () => reply;

/** The layout of a template, with the texts of the language in use. */
export const template = (id: string, texts: string): string => JSON.stringify(applyTemplate(id as any, JSON.parse(texts)));

const filled = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? "");

/** warningText and objectLabel of DataDictionaryDialog.vue. */
function dictionary({ connection, databases, schemas, objects, layout, labels, texts, format, lang, continueOnError }: any): Promise<{ file: string; warnings: number }> {
  return new Promise((resolve, reject) => {
    const skipped = (table: string, reason: string) => filled(texts.skipped, { table, reason });
    startDataDictionaryExport({
      connectionId: connection.id,
      databases,
      schemas,
      objects,
      layout,
      labels,
      connection,
      format,
      html: { lang, backToContents: labels.contentsHeading, catalogLabels: { PROCEDURE: texts.procedures, FUNCTION: texts.functions, TRIGGER: texts.triggers } },
      outputPath: "file",
      overwrite: true,
      continueOnError,
      warningText: (warning: any) => {
        if (warning.kind === "tableSkipped") return skipped(warning.table, warning.reason);
        if (warning.kind === "noForeignKeyMetadata") return filled(texts.noForeignKeys, { engine: warning.engine });
        return warning.kind === "commentsUnsupported" ? filled(texts.noComments, { engine: warning.engine }) : "";
      },
      skippedDatabase: skipped,
      missingObject: ({ database, schema, name }) => skipped([database, schema, name].filter(Boolean).join("."), texts.unavailable),
      onSuccess: (_path, warnings) => resolve({ file: base64(saved!), warnings }),
      onFailure: reject,
    });
  });
}

const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
  const text: string[] = [];
  for (let at = 0; at < bytes.length; at += 3) {
    const three = (bytes[at]! << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
    const four = [18, 12, 6, 0].map((shift) => digits[(three >> shift) & 63]).join("");
    text.push(at + 2 < bytes.length ? four : four.slice(0, bytes.length - at + 1).padEnd(4, "="));
  }
  return text.join("");
}

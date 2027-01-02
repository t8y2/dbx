import * as api from "@/lib/backend/api";
import { allowMysqlZeroDateDefaults, buildSingleDdlExportFileContent } from "@/lib/export/ddlExport";
import { applyTableDdlPreviewPreferences } from "@/lib/sql/ddlDisplay";
import { shouldExportPortableDdl } from "@/lib/sql/ddlPreferences";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { supportsDdlStoragePreference } from "@/lib/sql/ddlStorage";
import type { DdlTextPreferences } from "@/lib/sql/ddlTextPreferences";
import type { DatabaseType, ObjectSourceKind } from "@/types/database";
import type { ObjectBrowserRow } from "./objectBrowserRows";

export function tableDdlObjectType(type: ObjectBrowserRow["type"]): ObjectSourceKind | undefined {
  if (type === "VIEW" || type === "MATERIALIZED_VIEW") return type;
  return undefined;
}

export async function objectBrowserStructureExport(
  row: Pick<ObjectBrowserRow, "type" | "name" | "schema">,
  context: { connectionId: string; database: string; selectedSchema?: string; catalog?: string; databaseType: DatabaseType; quoteIdentifiers?: boolean; identifierQuote?: string },
  preferences: DdlTextPreferences,
): Promise<string> {
  const { connectionId, database, selectedSchema, catalog, databaseType } = context;
  const owner = row.schema || selectedSchema || undefined;
  const isTable = row.type === "TABLE";
  const portable = shouldExportPortableDdl(databaseType, isTable, preferences.includeDdlStorage);
  const indexOptions: [boolean?, boolean?, string?] = supportsDdlStoragePreference(databaseType) && isTable && preferences.separateDdlIndexes ? [undefined, true, owner] : [];
  const ddl = await api.getTableDdl(connectionId, database, owner || database, row.name, tableDdlObjectType(row.type), catalog, portable, ...indexOptions);
  return buildSingleDdlExportFileContent(
    allowMysqlZeroDateDefaults(
      applyTableDdlPreviewPreferences(ddl, databaseType, preferences, {
        dialect: sqlFormatDialectForDbType(databaseType),
        schema: owner,
        quoteIdentifiers: context.quoteIdentifiers,
        identifierQuote: context.identifierQuote,
      }),
      databaseType,
    ),
  );
}

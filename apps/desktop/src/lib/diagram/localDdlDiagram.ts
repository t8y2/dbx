import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { columnDefinition, createTableNameIndex, MAX_LOCAL_SCHEMA_SQL_LENGTH, readQualifiedName, skipIfNotExists, splitByDepthComma, splitStatements } from "@/lib/sql/semantic/localSchema";
import { tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { buildDiagramRelationships, diagramTableId, type DiagramTable } from "./erDiagram";

type Token = SqlSemanticToken;
type Adapter = ReturnType<typeof sqlSemanticDialectFor>;

function requireDdl(value: unknown): asserts value {
  if (!value) throw new Error("Invalid or unsupported table definition");
}

function tableName(tokens: Token[], start: number, adapter: Adapter) {
  const path = readQualifiedName(tokens, start, adapter);
  requireDdl(path && path.parts.length <= 2);
  const name = path.parts[path.parts.length - 1].name;
  const schema = path.parts[path.parts.length - 2]?.name;
  requireDdl(name && name !== "__proto__" && !name.includes("\0") && !schema?.includes("\0"));
  return { name, schema, next: path.nextIndex };
}

function keyNames(tokens: Token[], start: number, adapter: Adapter) {
  requireDdl(tokens[start]?.text === "(");
  const end = tokens.findIndex((t, i) => i > start && t.depth === tokens[start].depth && t.text === ")");
  requireDdl(end > start + 1);
  const columns = splitByDepthComma(tokens.slice(start + 1, end), tokens[start].depth + 1);
  return columns.map(([token, order, extra]) => {
    requireDdl(tokenIsIdentifier(token) && !extra && (!order || order.normalized === "asc" || order.normalized === "desc"));
    return adapter.normalizeIdentifier(unquoteSqlSemanticIdentifier(token), token.kind === "quoted_identifier");
  });
}

export function parseLocalDdlDiagram(sql: string, dialect: "mysql" | "postgres") {
  requireDdl(sql.length <= MAX_LOCAL_SCHEMA_SQL_LENGTH);
  const adapter = sqlSemanticDialectFor({ dialect });
  const tokens = tokenizeSqlSemantic(sql, dialect, { mysqlBackslashEscape: dialect === "mysql", mysqlDashCommentRequiresWhitespace: dialect === "mysql", nestedBlockComments: dialect === "postgres" });
  requireDdl(!tokens.some((token) => token.closed === false));
  const columnKey = (name: string) => (dialect === "mysql" ? name.toLowerCase() : name);
  const tables: DiagramTable[] = [];
  const byName = new Map<string, DiagramTable>();
  const fields = new Map<DiagramTable, Map<string, DiagramTable["columns"][number]>>();
  const references: { table: DiagramTable; source: string[]; target: ReturnType<typeof tableName>; columns: string[]; name: string }[] = [];
  const primaryKeys = new Map<DiagramTable, string[]>();
  let skipped = 0;
  let columnCount = 0;

  function parsePart(table: DiagramTable, part: Token[], alter: boolean) {
    const columns = fields.get(table)!;
    const depth = part[0].depth;
    const offset = part[0].normalized === "constraint" ? 2 : 0;
    const first = part[offset]?.normalized;
    const column = !alter && columnDefinition(part, table.name, table.schema, adapter);
    if (column) {
      columnCount++;
      requireDdl(column.dataType && !columns.has(columnKey(column.name)) && columnCount <= 2000);
      const primary = part.some((t, i) => t.depth === depth && t.normalized === "primary" && part[i + 1]?.normalized === "key");
      const field = { name: column.name, data_type: column.dataType, is_primary_key: primary, is_nullable: column.isNullable !== false, column_default: null, extra: null };
      columns.set(columnKey(column.name), field);
      table.columns.push(field);
    } else if (first === "primary" && part[offset + 1]?.normalized === "key") {
      requireDdl(!primaryKeys.has(table));
      primaryKeys.set(table, keyNames(part, offset + 2, adapter));
      return;
    } else if (first !== "foreign") {
      if (alter || !["unique", "key", "index", "check"].includes(first)) skipped++;
      return;
    }
    const ref = part.findIndex((token) => token.depth === depth && token.normalized === "references");
    if (ref < 0 && column) return;
    requireDdl(ref > 0);
    const target = tableName(part, ref + 1, adapter);
    const source = column
      ? [column.name]
      : keyNames(
          part,
          part.findIndex((token) => token.text === "("),
          adapter,
        );
    const targetFields = part[target.next]?.text === "(" ? keyNames(part, target.next, adapter) : [];
    requireDdl(targetFields.length === 0 || source.length === targetFields.length);
    const name = offset ? unquoteSqlSemanticIdentifier(part[1]) : "fk_" + (references.length + 1);
    references.push({ table, source, target, columns: targetFields, name });
  }

  for (const statement of splitStatements(tokens)) {
    const create = createTableNameIndex(statement);
    const alter = statement[0].normalized === "alter" && statement[1]?.normalized === "table";
    if (create < 0 && !alter) {
      skipped++;
      continue;
    }
    const start = alter ? (statement[2]?.normalized === "only" ? 3 : 2) : skipIfNotExists(statement, create);
    const { name, schema, next } = tableName(statement, start, adapter);
    const id = diagramTableId({ name, schema }, true);
    requireDdl(!id.includes("\0"));
    if (alter) {
      const table = byName.get(id);
      for (const part of splitByDepthComma(statement.slice(next), 0)) {
        if (!table || table.schema !== schema || part[0].normalized !== "add" || !part[1]) skipped++;
        else parsePart(table, part.slice(1), true);
      }
      continue;
    }
    const end = statement.findIndex((token) => token.text === ")" && token.depth === 0);
    requireDdl(!byName.has(id) && tables.length < 150 && statement[next]?.text === "(" && end > next);
    const table: DiagramTable = { name, schema, columns: [], foreignKeys: [] };
    fields.set(table, new Map());
    const parts = splitByDepthComma(statement.slice(next + 1, end), 1);
    for (const part of parts) parsePart(table, part, false);
    requireDdl(table.columns.length);
    byName.set(id, table);
    tables.push(table);
  }
  requireDdl(tables.length);
  for (const [table, keys] of primaryKeys) {
    for (const key of keys) {
      const field = fields.get(table)!.get(columnKey(key));
      requireDdl(field);
      field.is_primary_key = true;
      field.is_nullable = false;
    }
  }
  // 全部表都读完再匹配外键，缺失的模式、表或列不能借用其他模式的同名对象。
  for (const { table, source, target, columns, name } of references) {
    const schema = target.schema ?? table.schema;
    const parent = byName.get(diagramTableId({ schema, name: target.name }, true));
    const targetKeys = columns.length || !parent ? columns : (primaryKeys.get(parent) ?? parent.columns.filter((c) => c.is_primary_key).map((c) => c.name));
    const pairs = source.map((field, i) => ({
      column: fields.get(table)!.get(columnKey(field))?.name,
      ref: parent && targetKeys[i] ? fields.get(parent)!.get(columnKey(targetKeys[i]))?.name : undefined,
    }));
    if (!parent || parent.schema !== schema || source.length !== targetKeys.length || pairs.some(({ column, ref }) => !column || !ref)) {
      skipped++;
      continue;
    }
    for (const { column, ref } of pairs) table.foreignKeys.push({ name, column: column!, ref_schema: schema, ref_table: target.name, ref_column: ref! });
  }
  // 文件没有运行时默认模式，使用已核实的画布标识匹配，避免纯表名引用被其他模式遮蔽。
  const resolved = tables.map((table) => ({
    ...table,
    name: diagramTableId(table, true),
    schema: undefined,
    foreignKeys: table.foreignKeys.map((key) => ({ ...key, ref_schema: undefined, ref_table: diagramTableId({ name: key.ref_table, schema: key.ref_schema ?? undefined }, true) })),
  }));
  return { tables, relationships: buildDiagramRelationships(resolved), skipped };
}

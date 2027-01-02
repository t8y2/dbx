import type { ColumnInfo, ForeignKeyInfo } from "@/types/database";
import { isNumericLiteral, isNumericType } from "@/lib/dataGrid/dataGridColumnFilter";
import { sqlParameterLiteral } from "@/lib/sql/sqlParameters";
import { mysqlUtf8Literal } from "@/lib/table/mysqlTableEngine";
import { quoteTableIdentifier, quoteTableIdentifierIfNeeded } from "@/lib/table/tableSelectSql";

export type BuilderDialect = "postgres" | "mysql" | "sqlite" | "sqlserver";
type SelectColumn = Pick<ColumnInfo, "name" | "data_type"> & { selected?: boolean; alias?: string };
type JoinPair = { left: string; right: string };

export interface SelectTable {
  id: number;
  name: string;
  schema: string;
  columns: SelectColumn[];
  foreignKeys: ForeignKeyInfo[];
  join: "INNER" | "LEFT";
  on: JoinPair[];
}

export const filterOperators = ["=", "<>", ">", ">=", "<", "<=", "LIKE", "IS NULL", "IS NOT NULL"] as const;
export interface SelectDraft {
  tables: SelectTable[];
  filters: { field: string; op: (typeof filterOperators)[number]; value: string; combine: "AND" | "OR" }[];
  order: { field: string; direction: "ASC" | "DESC" }[];
  limit: string;
}

export function selectFields(tables: SelectTable[]) {
  return tables.flatMap((table) => table.columns.map((column, index) => ({ key: `${table.id}:${index}`, table, column })));
}

export function suggestedJoin(previous: SelectTable[], added: SelectTable): JoinPair[] {
  const suggestions: JoinPair[][] = [];
  function match(owner: SelectTable, parent: SelectTable) {
    const keys = owner.foreignKeys.filter((fk) => fk.ref_table === parent.name && (fk.ref_schema || owner.schema) === parent.schema);
    if (!keys.length) return;
    // 复合外键必须完整匹配。多个关系或缺失列时让用户指定，不挑选第一条。
    if (keys.length > 1 && keys.some((fk) => !fk.name || fk.name !== keys[0]!.name)) {
      suggestions.push([]);
      return;
    }
    const pairs = keys.map((key) => {
      const child = `${owner.id}:${owner.columns.findIndex((c) => c.name === key.column)}`;
      const target = `${parent.id}:${parent.columns.findIndex((c) => c.name === key.ref_column)}`;
      return owner === added ? { left: target, right: child } : { left: child, right: target };
    });
    suggestions.push(pairs.some(({ left, right }) => left.endsWith(":-1") || right.endsWith(":-1")) ? [] : pairs);
  }
  for (const table of previous) {
    match(table, added);
    match(added, table);
  }
  return suggestions.length === 1 ? suggestions[0]! : [];
}

function filterLiteral(value: string, dialect: BuilderDialect) {
  if (value.includes("\\")) {
    if (dialect === "mysql") return mysqlUtf8Literal(value);
    if (dialect === "postgres") return "E" + sqlParameterLiteral({ kind: "string", value: value.replaceAll("\\", "\\\\") });
  }
  return (dialect === "sqlserver" ? "N" : "") + sqlParameterLiteral({ kind: "string", value });
}

export function buildVisualSelect(draft: SelectDraft, dialect: BuilderDialect, quoteIdentifiers: boolean, includeDatabaseName = false) {
  const invalid = (error: string) => ({ sql: "", error });
  const quote = (name: string) => (!quoteIdentifiers && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? quoteTableIdentifierIfNeeded(dialect, name) : quoteTableIdentifier(dialect, name));
  const fields = new Map(selectFields(draft.tables).map((field) => [field.key, { ...field, sql: `t${field.table.id}.${quote(field.column.name)}` }]));
  const projections: string[] = [];
  const aliases = new Set<string>();
  for (const { column, sql } of fields.values()) {
    if (!column.selected) continue;
    const alias = column.alias?.trim();
    const output = (alias || column.name).toLowerCase();
    if (aliases.has(output) || alias?.includes("\0")) return invalid("alias");
    aliases.add(output);
    projections.push(alias ? `${sql} AS ${quote(alias)}` : sql);
  }
  if (!projections.length) return invalid("columns");
  const limit = draft.limit.trim();
  if (limit && (!/^[1-9]\d*$/.test(limit) || Number(limit) > 2147483647)) return invalid("limit");
  const top = dialect === "sqlserver" && limit ? ` TOP (${limit})` : "";
  const lines = [`SELECT${top} ${projections.join(", ")}`];
  const available = new Set<SelectTable>();
  for (const table of draft.tables) {
    const qualifier = dialect === "mysql" && !includeDatabaseName ? "" : table.schema;
    const name = [qualifier, table.name].filter(Boolean).map(quote).join(".") + ` AS t${table.id}`;
    if (!available.size) lines.push("FROM " + name);
    else {
      if (!table.on.length) return invalid("join");
      const conditions: string[] = [];
      for (const pair of table.on) {
        const left = fields.get(pair.left);
        const right = fields.get(pair.right);
        if (!left || !available.has(left.table) || right?.table !== table) return invalid("join");
        conditions.push(`${left.sql} = ${right.sql}`);
      }
      lines.push(`${table.join} JOIN ${name} ON ${conditions.join(" AND ")}`);
    }
    available.add(table);
  }
  let where = "";
  for (const filter of draft.filters) {
    const field = fields.get(filter.field);
    if (!field || filter.value.includes("\0")) return invalid("filter");
    let predicate = `${field.sql} ${filter.op}`;
    if (!filter.op.startsWith("IS ")) {
      const numeric = filter.op !== "LIKE" && isNumericType(field.column.data_type);
      if (numeric && !isNumericLiteral(filter.value)) return invalid("filter");
      predicate += " " + (numeric ? filter.value : filterLiteral(filter.value, dialect));
    }
    where = where ? `(${where} ${filter.combine} ${predicate})` : predicate;
  }
  if (where) lines.push("WHERE " + where);
  const order: string[] = [];
  for (const sort of draft.order) {
    const field = fields.get(sort.field);
    if (!field) return invalid("filter");
    order.push(`${field.sql} ${sort.direction}`);
  }
  if (order.length) lines.push("ORDER BY " + order.join(", "));
  if (limit && dialect !== "sqlserver") lines.push("LIMIT " + limit);
  return { sql: lines.join("\n") + ";", error: "" };
}

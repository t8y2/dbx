import { expect, it } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { completedReviewSql, supportsGeneratedSqlReview } from "../aiGeneratedSqlReview";

const done = { type: "agent_end" };
const answer = ["First", "```sql", "SELECT 1", "```", "```sh", "echo sample", "```", "```postgresql", "SELECT 2", "```"].join("\n");

it("offers review only on a generic SQL query target", () => {
  const connection: ConnectionConfig = { id: "test", name: "local", host: "localhost", port: 5432, db_type: "postgres", database: "sales", username: "", password: "" };
  expect(supportsGeneratedSqlReview(undefined)).toBe(false);
  for (const db_type of ["postgres", "mysql", "sqlserver"] as const) expect(supportsGeneratedSqlReview({ ...connection, db_type }), db_type).toBe(true);
  for (const db_type of ["redis", "mq", "plugin", "neo4j", "nebula", "mongodb", "nacos"] as const) expect(supportsGeneratedSqlReview({ ...connection, db_type }), db_type).toBe(false);
});

it("preserves complete SQL blocks in reply order while excluding shell commands", () => {
  expect(completedReviewSql(answer, [done])).toEqual(["SELECT 1", "SELECT 2"]);
  expect(completedReviewSql(answer.slice(0, -3), [done])).toEqual([]);
  expect(completedReviewSql(answer, [])).toEqual([]);
});

it.each(["error", "output_truncated", "production_write_blocked", "write_sql_confirmation_required", "tool_call_start", "tool_approval_required", "tool_approval_resolved"])("ignores a generation containing %s", (type) => {
  expect(completedReviewSql(answer, [{ type }, done])).toEqual([]);
});

it.each(["get_current_time", "list_databases", "list_tables", "get_columns"])("reviews completed Ask SQL after a successful %s call", (tool_name) => {
  const call = { tool_name, tool_call_id: "lookup" };
  expect(completedReviewSql(answer, [{ ...call, type: "tool_call_start" }, { ...call, type: "tool_call_end", is_error: false }, done])).toEqual(["SELECT 1", "SELECT 2"]);
});

it("accepts parallel metadata calls only after both have finished successfully", () => {
  const time = { type: "tool_call_start", tool_name: "get_current_time", tool_call_id: "a" };
  const tables = { type: "tool_call_start", tool_name: "list_tables", tool_call_id: "b" };
  const result = { ...tables, type: "tool_call_end", is_error: false };
  const finish = { ...time, type: "tool_call_end", is_error: false };
  expect(completedReviewSql(answer, [time, tables, result, finish, done])).toEqual(["SELECT 1", "SELECT 2"]);
  expect(completedReviewSql(answer, [time, tables, result, done])).toEqual([]);
  expect(completedReviewSql(answer, [time, tables, result, finish])).toEqual([]);
  expect(completedReviewSql(answer, [time, { ...finish, is_error: true }, done])).toEqual([]);
  expect(completedReviewSql(answer, [time, { ...finish, tool_name: "list_tables" }, done])).toEqual([]);
  expect(completedReviewSql(answer, [finish, done])).toEqual([]);
});

it.each(["execute_query", "execute_redis_command", "custom_lookup"])("does not offer SQL after a non-Ask tool %s", (tool_name) => {
  const call = { tool_name, tool_call_id: "other" };
  expect(completedReviewSql(answer, [{ ...call, type: "tool_call_start" }, { ...call, type: "tool_call_end", is_error: false }, done])).toEqual([]);
});

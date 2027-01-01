import { expect, it } from "vitest";
import { completedReviewSql } from "../aiGeneratedSqlReview";

const done = { type: "agent_end" };
const answer = ["First", "```sql", "SELECT 1", "```", "```sh", "echo sample", "```", "```postgresql", "SELECT 2", "```"].join("\n");

it("preserves complete SQL blocks in reply order while excluding shell commands", () => {
  expect(completedReviewSql(answer, [done])).toEqual(["SELECT 1", "SELECT 2"]);
  expect(completedReviewSql(answer.slice(0, -3), [done])).toEqual([]);
  expect(completedReviewSql(answer, [])).toEqual([]);
});

it.each(["error", "output_truncated", "write_sql_confirmation_required", "tool_call_start"])("ignores a generation containing %s", (type) => {
  expect(completedReviewSql(answer, [{ type }, done])).toEqual([]);
});

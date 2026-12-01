import { describe, expect, it } from "vitest";
import { formatTransposedMarkdown } from "../transposedMarkdownExport";

const LABELS = { field: "Field", comment: "Comment", data: "Data" };
const COLUMNS = ["order_no", "customer_code", "quantity"];
const COMMENTS = ["Order number", "Customer code", "Quantity"];

describe("formatTransposedMarkdown", () => {
  it("renders one value column per record and numbers them when there are several", () => {
    const { markdown, recordCount } = formatTransposedMarkdown(COLUMNS, COMMENTS, [["ORD-1001", "C-2002", 42], ["ORD-1002", "C-2003", 7]], { labels: LABELS, includeComment: false });
    expect(recordCount).toBe(2);
    expect(markdown).toBe(["| Field | Data 1 | Data 2 |", "| --- | --- | --- |", "| order_no | ORD-1001 | ORD-1002 |", "| customer_code | C-2002 | C-2003 |", "| quantity | 42 | 7 |", ""].join("\n"));
  });

  it("omits the record number for a single record", () => {
    const { markdown } = formatTransposedMarkdown(["id"], [undefined], [[1]], { labels: LABELS, includeComment: false });
    expect(markdown).toContain("| Field | Data |");
    expect(markdown).toContain("| id | 1 |");
  });

  it("inserts the comment column when requested", () => {
    const { markdown } = formatTransposedMarkdown(COLUMNS, COMMENTS, [["ORD-1001", "C-2002", 42]], { labels: LABELS, includeComment: true });
    expect(markdown).toContain("| Field | Comment | Data |");
    expect(markdown).toContain("| order_no | Order number | ORD-1001 |");
  });

  it("leaves the comment cell empty when a field has no comment", () => {
    const { markdown } = formatTransposedMarkdown(["a", "b"], ["note", undefined], [[1, 2]], { labels: LABELS, includeComment: true });
    expect(markdown).toContain("| a | note | 1 |");
    expect(markdown).toContain("| b |  | 2 |");
  });

  it("escapes backslashes before pipes and turns line breaks into <br>", () => {
    const { markdown } = formatTransposedMarkdown(["a"], ["line1\nline2"], [["x|y\\z"]], { labels: LABELS, includeComment: true });
    expect(markdown).toContain("| a | line1<br>line2 | x\\|y\\\\z |");
  });

  it("renders null values as NULL and keeps empty strings empty", () => {
    const { markdown } = formatTransposedMarkdown(["a", "b"], [], [[null, ""]], { labels: LABELS, includeComment: false });
    expect(markdown).toContain("| a | NULL |");
    expect(markdown).toContain("| b |  |");
  });

  it("uses the description as the field name in description-first mode", () => {
    const { markdown } = formatTransposedMarkdown(COLUMNS, COMMENTS, [["ORD-1001", "C-2002", 42]], { labels: LABELS, includeComment: true, nameMode: "description" });
    expect(markdown).toContain("| Field | Comment | Data |");
    expect(markdown).toContain("| Order number | order_no | ORD-1001 |");
  });

  it("falls back to the alias in description-first mode when a field has no comment", () => {
    const { markdown } = formatTransposedMarkdown(["a"], [null], [[1]], { labels: LABELS, includeComment: true, nameMode: "description" });
    expect(markdown).toContain("| a |  | 1 |");
  });

  it("does not add a comment column when comments are disabled", () => {
    const { markdown } = formatTransposedMarkdown(COLUMNS, COMMENTS, [["ORD-1001", "C-2002", 42]], { labels: LABELS, includeComment: false });
    expect(markdown).not.toContain("Comment");
  });
});

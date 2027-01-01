import { expect, it } from "vitest";
import { classifySqlRisk } from "@/lib/sql/sqlRisk";
import { duckDbFileQuery } from "../duckDbFileQuery";

it.each([
  ["/data/销售's; 2026.csv", "SELECT * FROM read_csv('/data/销售''s; 2026.csv') LIMIT 1000;"],
  ["D:\\Data Files\\May.PARQUET", "SELECT * FROM read_parquet('D:\\Data Files\\May.PARQUET') LIMIT 1000;"],
])("builds one read-only statement for %s", (file, expected) => {
  const sql = duckDbFileQuery(file)!;
  expect(sql).toBe(expected);
  const assessment = classifySqlRisk(sql, { dialect: "duckdb" });
  expect(assessment.risk).toBe("read");
  expect(assessment.statements).toHaveLength(1);
});
it.each(["demo.csv", "s3://data/file.csv", "//host/share/file.csv", "/tmp/*/source.parquet", "/data/file[2].csv", "C:\\Data [2026]\\orders.csv", "/tmp/report{1}.csv", "/data/batch{a,b}/report.parquet", "/data/?.csv", "/data/a\0b.csv", "/data/x.CSV.sql", "/data/a\nb.csv"])(
  "rejects a non-local, ambiguous, or unsupported selection %#",
  (path) => {
    expect(duckDbFileQuery(path)).toBeNull();
  },
);

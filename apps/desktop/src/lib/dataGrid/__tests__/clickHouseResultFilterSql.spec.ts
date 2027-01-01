import { describe, expect, it } from "vitest";
import { clickHouseResultFilterSource } from "../clickHouseResultFilterSql";

describe("clickHouseResultFilterSource", () => {
  it.each(["SELECT name FROM samples LIMIT 12", "SELECT format AS settings FROM (SELECT 1 AS format) AS t", "SELECT format AS settings", "SELECT 'FORMAT JSONCompact' AS name", String.raw`SELECT 'it\'s FORMAT JSONCompact' AS name`, "SELECT name FROM samples SETTINGS max_threads = 1"])(
    "keeps wrappable SELECT %s",
    (sql) => {
      expect(clickHouseResultFilterSource(`  ${sql};  `)).toBe(sql);
    },
  );

  it.each([
    "SELECT name FROM samples FORMAT JSONCompact",
    String.raw`SELECT 'it\'s' AS name FORMAT JSONCompact`,
    "SELECT name FROM samples FORMAT `JSONCompact` SETTINGS max_threads = 1",
    "SELECT name FROM samples SETTINGS max_threads = 1 FORMAT JSONCompact",
    "SELECT name FROM samples FORMAT JSONCompact // report format",
    "SELECT name FROM samples FORMAT JSONCompact /* outer /* inner */ end */",
    "SELECT name FROM samples INTO OUTFILE 'results.tsv'",
    "SELECT 1; SELECT 2",
    "INSERT INTO samples VALUES ('a')",
  ])("rejects unsupported source %s", (sql) => {
    expect(clickHouseResultFilterSource(sql)).toBeUndefined();
  });
});

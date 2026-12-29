import { describe, expect, it } from "vitest";
import { invalidDexpOptionLine } from "@/lib/backend/damengExportOptions";

describe("dexp option validation", () => {
  it("accepts a blank list, lower case and CRLF", () => {
    expect(invalidDexpOptionLine("  ")).toBeNull();
    expect(invalidDexpOptionLine("\uFEFF rows = n\r\nparallel=4\n\nDROP=y\nTABLE_PARALLEL=128")).toBeNull();
  });
  it.each(["\u0085PARALLEL=2", "USERID=x", "FILE=a", "LOG=a", "PARFILE=b", "SCHEMAS=A", "TABLES=B", "ROWS", "rows=Y", "DROP=Y FILE=a", "GRANTS=N\rLOG=b", "INDEXES=N\0", "COMPRESS=", "PARALLEL=0", "PARALLEL=129", "PARALLEL=02", "TABLE_PARALLEL=+1"])("reports the original line for %s", (line) => {
    expect(invalidDexpOptionLine("ROWS=N\n\n" + line)).toBe(3);
  });
});

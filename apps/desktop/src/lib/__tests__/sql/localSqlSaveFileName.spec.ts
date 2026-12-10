// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import { defaultSavedQueryFileName } from "@/lib/sql/sqlFileOpen";
import { localSqlSaveFileName } from "@/lib/sql/localSqlSaveFileName";

describe("localSqlSaveFileName (#16577)", () => {
  it("carries the dialog name into the save dialog instead of the tab title", () => {
    const typedName = "1231313.sql";
    // The pre-fix call site passed the tab title only, so the native dialog offered
    // `query-4.sql` even though the user had renamed the entry (#16577 screenshot).
    expect(defaultSavedQueryFileName("query-4", "mysql")).toBe("query-4.sql");
    expect(localSqlSaveFileName({ typedName, tabTitle: "query-4", databaseType: "mysql" })).toBe(typedName);
  });

  it("keeps the pre-fix tab-title fallback when the dialog name is empty", () => {
    expect(localSqlSaveFileName({ typedName: undefined, tabTitle: "query-4", databaseType: "mysql" })).toBe("query-4.sql");
    expect(localSqlSaveFileName({ typedName: "   ", tabTitle: "query-4", databaseType: "mysql" })).toBe("query-4.sql");
  });

  it("adds the dialect extension when the typed name has none", () => {
    expect(localSqlSaveFileName({ typedName: "orders report", tabTitle: "query-4", databaseType: "mysql" })).toBe("orders_report.sql");
    expect(localSqlSaveFileName({ typedName: "orders", tabTitle: "query-4", databaseType: "mongodb" })).toBe("orders.js");
  });

  it("replaces a foreign known extension with the dialect one", () => {
    expect(localSqlSaveFileName({ typedName: "orders.sql", tabTitle: "query-4", databaseType: "mongodb" })).toBe("orders.js");
  });

  it("keeps an already-bound external file name over the dialog name", () => {
    expect(localSqlSaveFileName({ typedName: "renamed.sql", currentFileName: "existing.sql", tabTitle: "existing", databaseType: "mysql" })).toBe("existing.sql");
  });
});

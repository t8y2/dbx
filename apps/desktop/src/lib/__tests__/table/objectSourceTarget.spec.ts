import { describe, expect, it } from "vitest";
import { objectSourceTabMatches, type ObjectSourceTarget } from "@/lib/table/objectSourceTarget";
import type { QueryTab } from "@/types/database";

/** A source tab for `APP.PKG` on the test connection. */
function sourceTab(overrides: Partial<QueryTab> = {}): QueryTab {
  return {
    id: "tab-test",
    connectionId: "conn-test",
    database: "ORCL",
    catalog: "",
    schema: "APP",
    objectSource: { name: "PKG", schema: "APP", objectType: "PACKAGE_BODY" },
    ...overrides,
  } as QueryTab;
}

const target: ObjectSourceTarget = { connectionId: "conn-test", database: "ORCL", schema: "APP", objectType: "package-body", name: "PKG" };

describe("objectSourceTabMatches", () => {
  it("matches the tab that shows the compiled object, whatever spelling each side uses", () => {
    expect(objectSourceTabMatches(sourceTab(), target)).toBe(true);
  });

  it("ignores a tab for the same object opened through another connection", () => {
    // Compiling APP.PKG on the test connection must not touch the production tab.
    const production = sourceTab({ id: "tab-prod", connectionId: "conn-prod" });
    expect(objectSourceTabMatches(production, target)).toBe(false);
  });

  it("separates a package from its body", () => {
    const spec = sourceTab({ id: "tab-spec", objectSource: { name: "PKG", schema: "APP", objectType: "PACKAGE" } });
    expect(objectSourceTabMatches(spec, target)).toBe(false);
  });

  it("separates the same name in another database or catalog", () => {
    expect(objectSourceTabMatches(sourceTab({ database: "OTHER" }), target)).toBe(false);
    expect(objectSourceTabMatches(sourceTab({ catalog: "OTHER_CATALOG" }), target)).toBe(false);
  });

  it("falls back to the tab schema, then the tab database, when the source carries no owner", () => {
    const tabSchema = sourceTab({ objectSource: { name: "PKG", objectType: "PACKAGE_BODY" } as QueryTab["objectSource"] });
    expect(objectSourceTabMatches(tabSchema, target)).toBe(true);
    const tabDatabase = sourceTab({ schema: undefined, objectSource: { name: "PKG", objectType: "PACKAGE_BODY" } as QueryTab["objectSource"] });
    expect(objectSourceTabMatches(tabDatabase, target)).toBe(false);
    // Oracle treats the database as the owner when no schema is set on either side.
    expect(objectSourceTabMatches(tabDatabase, { ...target, database: "ORCL", schema: "ORCL" })).toBe(true);
  });

  it("never matches a tab that is not an object source", () => {
    expect(objectSourceTabMatches(sourceTab({ objectSource: undefined }), target)).toBe(false);
  });

  it("does not match a renamed object", () => {
    expect(objectSourceTabMatches(sourceTab({ objectSource: { name: "OTHER", schema: "APP", objectType: "PACKAGE_BODY" } }), target)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { resolvePlDebugEditorTarget } from "../plDebugEditorTarget";

function resolve(documentText: string, selected?: string, occurrence = 0) {
  let from = selected ? documentText.indexOf(selected) : 0;
  for (let index = 0; index < occurrence; index++) from = documentText.indexOf(selected!, from + 1);
  expect(from).toBeGreaterThanOrEqual(0);
  return resolvePlDebugEditorTarget({ documentText, selection: { from, to: from + (selected?.length ?? 0), head: from }, schema: "APP" });
}

describe("editor PL/SQL debugger target", () => {
  it.each(["PROCEDURE", "FUNCTION"])("opens stored %s without submitting CREATE text", (kind) => {
    const result = resolve(`CREATE OR REPLACE ${kind} app.test_proc AS BEGIN NULL; END;`);
    expect(result).toEqual({ ok: true, target: { schema: "APP", objectType: kind, objectName: "TEST_PROC" } });
  });

  it("accepts dictionary headers and exact declaration selection", () => {
    expect(resolve("procedure sample AS BEGIN NULL; END;", "sample")).toEqual({ ok: true, target: { schema: "APP", objectType: "PROCEDURE", objectName: "SAMPLE" } });
  });

  it("preserves quoted identifiers including dots and escaped quotes", () => {
    expect(resolve('CREATE NONEDITIONABLE FUNCTION "A.B"."a""b" RETURN NUMBER AS BEGIN RETURN 1; END;')).toEqual({ ok: true, target: { schema: "A.B", objectType: "FUNCTION", objectName: 'a"b' } });
  });

  it("preserves anonymous selection and full-document normalization", () => {
    expect(resolve("BEGIN\r\n NULL;\r\nEND;\r\n/\r\n")).toEqual({ ok: true, target: { schema: "APP", objectType: "ANONYMOUS", objectName: "", source: "BEGIN\n NULL;\nEND;" } });
    expect(resolve("CREATE PROCEDURE p AS BEGIN NULL; END;", "BEGIN NULL; END;")).toMatchObject({ ok: true, target: { objectType: "ANONYMOUS", source: "BEGIN NULL; END;" } });
  });

  it("does not fall back to a named target for an invalid SQL selection", () => {
    expect(resolve("CREATE PROCEDURE p AS BEGIN SELECT 1 INTO x FROM dual; END;", "SELECT 1")).toEqual({ ok: false, reason: "declaration" });
  });

  it("does not select a local routine from standalone source", () => {
    expect(resolve("CREATE PROCEDURE p AS PROCEDURE inner_p AS BEGIN NULL; END; BEGIN NULL; END;", "inner_p")).toEqual({ ok: false, reason: "declaration" });
  });

  it("does not guess the first target in a multi-object script", () => {
    expect(resolve("CREATE PROCEDURE first_p AS BEGIN NULL; END; /\nCREATE PROCEDURE second_p AS BEGIN NULL; END;")).toEqual({ ok: false, reason: "declaration" });
  });

  const body = `CREATE OR REPLACE PACKAGE BODY app.pkg AS
  PROCEDURE first_p AS
    PROCEDURE target_p AS BEGIN NULL; END;
  BEGIN
    IF 1=1 THEN
      FOR n IN 1..2 LOOP
        CASE n WHEN 1 THEN NULL; ELSE NULL; END CASE;
      END LOOP;
    END IF;
    DECLARE n NUMBER; BEGIN NULL; END;
  END first_p;
  PROCEDURE target_p(n NUMBER DEFAULT 1) AS BEGIN NULL; END target_p;
END pkg;`;

  it("selects the real package member after nested blocks and local routines", () => {
    expect(resolve(body, "target_p", 1)).toEqual({ ok: true, target: { schema: "APP", packageName: "PKG", objectName: "TARGET_P", objectType: "PROCEDURE" }, packageSourceKind: "PACKAGE_BODY" });
  });

  it("does not mistake a same-named nested routine for the package member", () => {
    expect(resolve(body, "target_p")).toEqual({ ok: false, reason: "declaration" });
  });

  it("requires explicit member selection rather than the first or nearest member", () => {
    expect(resolve(body)).toEqual({ ok: false, reason: "declaration" });
    expect(resolve(body, "NULL")).toEqual({ ok: false, reason: "declaration" });
  });

  it("accepts a caret on a package-level declaration name", () => {
    const from = body.lastIndexOf("PROCEDURE target_p") + "PROCEDURE tar".length;
    expect(resolvePlDebugEditorTarget({ documentText: body, selection: { from, to: from, head: from } })).toMatchObject({ ok: true, target: { packageName: "PKG", objectName: "TARGET_P" } });
  });

  it("keeps package spec overloads as one metadata-resolved target", () => {
    const source = "CREATE PACKAGE pkg AS PROCEDURE p(n NUMBER); PROCEDURE p(s VARCHAR2); END;";
    expect(resolve(source, "p", 2)).toMatchObject({ ok: true, target: { packageName: "PKG", objectName: "P" }, packageSourceKind: "PACKAGE" });
  });

  it("does not parse fake declarations in comments or q-quoted strings", () => {
    const source = `-- CREATE PROCEDURE fake AS\nCREATE PACKAGE BODY pkg AS
      x VARCHAR2(100) := q'[PROCEDURE fake AS BEGIN END;]';
      /* PROCEDURE fake AS BEGIN END; */
      PROCEDURE real_p AS BEGIN NULL; END;
    END;`;
    expect(resolve(source, "real_p")).toMatchObject({ ok: true, target: { packageName: "PKG", objectName: "REAL_P" } });
    expect(resolve(source, "fake")).toEqual({ ok: false, reason: "declaration" });
  });

  it("rejects a context/header identity conflict", () => {
    const documentText = "CREATE PROCEDURE other AS BEGIN NULL; END;";
    expect(resolvePlDebugEditorTarget({ documentText, selection: { from: 0, to: 0, head: 0 }, objectSource: { name: "ORIGINAL", objectType: "PROCEDURE" } })).toEqual({ ok: false, reason: "context" });
  });

  it("uses exact object context schema when the header omits it", () => {
    const documentText = 'PROCEDURE "Exact" AS BEGIN NULL; END;';
    expect(resolvePlDebugEditorTarget({ documentText, selection: { from: 0, to: 0, head: 0 }, objectSource: { name: "Exact", objectType: "PROCEDURE", schema: "MixedOwner" } })).toEqual({ ok: true, target: { schema: "MixedOwner", objectName: "Exact", objectType: "PROCEDURE" } });
  });
});

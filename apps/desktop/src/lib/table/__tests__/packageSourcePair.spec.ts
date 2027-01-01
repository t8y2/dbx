import { expect, it } from "vitest";
import { compilePackagePair, dirtyPackagePage, readyPackagePage, type PackagePart, type PackagePage } from "../packageSourcePair";
it("stops after a declined or failed specification and never retries a failed body", async () => {
  for (const failure of ["PACKAGE", "PACKAGE_BODY", undefined]) {
    const calls: PackagePart[] = [];
    expect(
      await compilePackagePair(
        async (part) => {
          calls.push(part);
          return part !== failure;
        },
        () => true,
      ),
    ).toBe(failure === undefined);
    expect(calls).toEqual(failure === "PACKAGE" ? ["PACKAGE"] : ["PACKAGE", "PACKAGE_BODY"]);
  }
});
it("does not submit the body if the dialog changed after saving", async () => {
  let active = true;
  const calls: PackagePart[] = [];
  await compilePackagePair(
    async (part) => {
      active = false;
      calls.push(part);
      return true;
    },
    () => active,
  );
  expect(calls).toEqual(["PACKAGE"]);
});
it("tracks edits independently and refuses an unavailable or read-only body", () => {
  const spec: PackagePage = { content: "a", baseline: "a", draft: "b", editing: true, editable: true, error: "", saveError: "", identity: { connectionId: "c", database: "db", schema: "s", name: "p", objectType: "PACKAGE", revision: 1 } };
  expect(dirtyPackagePage(spec)).toBe(true);
  expect(readyPackagePage(spec)).toBe(true);
  expect(readyPackagePage(undefined)).toBe(false);
  expect(readyPackagePage({ ...spec, error: "permission denied" })).toBe(false);
  expect(readyPackagePage({ ...spec, editable: false })).toBe(false);
  expect(dirtyPackagePage({ ...spec, draft: "a" })).toBe(false);
});

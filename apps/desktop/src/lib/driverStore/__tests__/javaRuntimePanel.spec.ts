import { describe, expect, it } from "vitest";
import { managedJreRows, showsInstalledJreRows } from "@/lib/driverStore/javaRuntimePanel";

describe("showsInstalledJreRows (#13815)", () => {
  it("lists the managed runtimes while Dbx manages the JDK", () => {
    expect(showsInstalledJreRows("managed", 1)).toBe(true);
    expect(showsInstalledJreRows(undefined, 1)).toBe(true);
  });

  it("hides them once a custom JRE or the system Java is selected", () => {
    expect(showsInstalledJreRows("custom", 1)).toBe(false);
    expect(showsInstalledJreRows("system", 1)).toBe(false);
  });

  it("stays hidden when nothing is installed", () => {
    expect(showsInstalledJreRows("managed", 0)).toBe(false);
  });
});

describe("managedJreRows", () => {
  const key = "pinned-0.2.60-21";
  const usage = [
    { id: key, bytes: 42 },
    { id: "stale", bytes: 10 },
  ];

  it("keeps isolated Java removable after switching back to a native driver", () => {
    expect(managedJreRows([], usage)).toEqual([{ key, installed: true }]);
    expect(managedJreRows([])).toEqual([]);
  });

  it("uses the installed driver's health check when a damaged JRE still occupies disk space", () => {
    const driver = { jre: key, jre_installed: false };
    expect(managedJreRows([driver, driver], usage)).toEqual([{ key, installed: false }]);
  });
});

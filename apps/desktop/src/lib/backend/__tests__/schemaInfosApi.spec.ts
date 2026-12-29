import { afterEach, expect, it, vi } from "vitest";
import * as http from "@/lib/backend/http";
import * as tauri from "@/lib/backend/tauri";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("passes schema comments through both transports without changing the names-only API", async () => {
  const schemas = [
    { name: "Sales", comment: "销售数据" },
    { name: "sales", comment: null },
  ];
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json(schemas))
    .mockResolvedValueOnce(Response.json(["Sales", "sales"]));
  vi.stubGlobal("fetch", fetchMock);

  invoke.mockResolvedValueOnce(schemas);
  await expect(tauri.listSchemaInfos("kingbase 1", "test/db")).resolves.toEqual(schemas);
  expect(invoke).toHaveBeenCalledWith("list_schema_infos", { connectionId: "kingbase 1", database: "test/db" });
  await expect(http.listSchemaInfos("kingbase 1", "test/db")).resolves.toEqual(schemas);
  expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/schema/schema-infos?connection_id=kingbase+1&database=test%2Fdb");
  await expect(http.listSchemas("kingbase 1", "test/db")).resolves.toEqual(["Sales", "sales"]);
  expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/schema/schemas?connection_id=kingbase+1&database=test%2Fdb");
});

it("falls back to names-only schemas when the backend answers 404 (older web backend)", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response("<!doctype html><html></html>", { status: 404, headers: { "content-type": "text/html; charset=utf-8" } }))
    .mockResolvedValueOnce(Response.json(["public", "Sales"]));
  vi.stubGlobal("fetch", fetchMock);

  await expect(http.listSchemaInfos("kingbase 1", "test/db")).resolves.toEqual([
    { name: "public", comment: null },
    { name: "Sales", comment: null },
  ]);
  expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/schema/schema-infos?connection_id=kingbase+1&database=test%2Fdb");
  expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/schema/schemas?connection_id=kingbase+1&database=test%2Fdb");
});

it("falls back to names-only schemas when an embedded older backend serves index.html with 200", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }))
    .mockResolvedValueOnce(Response.json(["public"]));
  vi.stubGlobal("fetch", fetchMock);

  await expect(http.listSchemaInfos("kingbase 1", "test/db")).resolves.toEqual([{ name: "public", comment: null }]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not mask non-404 backend failures with the fallback", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(
    Response.json(
      {
        version: 1,
        code: "DBX-LEGACY-0001",
        messageKey: "backendErrors.legacy",
        messageParams: {},
        source: "legacyBackend",
        operationOutcome: "unknown",
        detail: "catalog query failed",
      },
      { status: 500 },
    ),
  );
  vi.stubGlobal("fetch", fetchMock);

  await expect(http.listSchemaInfos("kingbase 1", "test/db")).rejects.toThrow("catalog query failed");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

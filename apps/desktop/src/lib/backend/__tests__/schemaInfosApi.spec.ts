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

it("keeps schema comments when overriding system schema visibility", async () => {
  const schemas = [{ name: "sales", comment: "Sales data" }];
  const fetchMock = vi.fn().mockResolvedValue(Response.json(schemas));
  vi.stubGlobal("fetch", fetchMock);

  await expect(http.listSchemaInfos("kingbase", "test", false)).resolves.toEqual(schemas);
  expect(fetchMock).toHaveBeenCalledWith("/api/schema/schema-infos?connection_id=kingbase&database=test&show_system_schemas=false");
});

import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it("calls the Tauri commands", async () => {
  const backend = await import("@/lib/backend/tauri");
  await backend.getSqlServerServerObjectSupport("c");
  await backend.listSqlServerServerTriggers("c");
  await backend.getSqlServerServerTriggerDefinition("c", "a&b");
  await backend.getSqlServerLinkedServerProperties("c", "a&b");
  expect(invoke.mock.calls).toEqual([
    ["get_sqlserver_server_object_support", { connectionId: "c" }],
    ["list_sqlserver_server_triggers", { connectionId: "c" }],
    ["get_sqlserver_server_trigger_definition", { connectionId: "c", name: "a&b" }],
    ["get_sqlserver_linked_server_properties", { connectionId: "c", name: "a&b" }],
  ]);
});

it("calls the web routes", async () => {
  const fetchMock = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({}) }));
  vi.stubGlobal("fetch", fetchMock);
  const backend = await import("@/lib/backend/http");
  await backend.getSqlServerServerObjectSupport("c");
  await backend.listSqlServerServerTriggers("c");
  await backend.getSqlServerServerTriggerDefinition("c", "a&b");
  await backend.getSqlServerLinkedServerProperties("c", "a&b");
  const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url), "http://localhost"));
  expect(urls.map((url) => url.pathname)).toEqual(["/api/schema/sqlserver/server-object-support", "/api/schema/sqlserver/server-triggers", "/api/schema/sqlserver/server-trigger-definition", "/api/schema/sqlserver/linked-server-properties"]);
  expect(urls.map((url) => url.searchParams.get("connection_id"))).toEqual(["c", "c", "c", "c"]);
  expect(urls.slice(2).map((url) => url.searchParams.get("name"))).toEqual(["a&b", "a&b"]);
});

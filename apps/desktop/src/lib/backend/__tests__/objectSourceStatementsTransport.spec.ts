import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { BuildEditableObjectSourceSqlInput } from "@/lib/table/objectSourceEditor";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const tauri = readFileSync(new URL("../tauri.ts", import.meta.url), "utf8");
const http = readFileSync(new URL("../http.ts", import.meta.url), "utf8");
const api = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
const tauriRegistry = readFileSync(new URL("../../../../../../src-tauri/src/lib.rs", import.meta.url), "utf8");
const tauriCommands = readFileSync(new URL("../../../../../../src-tauri/src/commands/query.rs", import.meta.url), "utf8");
const webRegistry = readFileSync(new URL("../../../../../../crates/dbx-web/src/main.rs", import.meta.url), "utf8");
const webRoutes = readFileSync(new URL("../../../../../../crates/dbx-web/src/routes/query.rs", import.meta.url), "utf8");
const core = readFileSync(new URL("../../../../../../crates/dbx-sql-core/src/object_source_sql.rs", import.meta.url), "utf8");

const operation = { name: "buildNewObjectSourceStatements", command: "build_new_object_source_statements", route: "/query/build-new-object-source-statements" } as const;

const input: BuildEditableObjectSourceSqlInput = {
  databaseType: "mysql",
  objectType: "PROCEDURE",
  schema: "shop",
  name: "new_procedure",
  source: "DELIMITER $$\nCREATE PROCEDURE `shop`.`new_customer_report`()\nBEGIN\n  SELECT 1;\nEND$$\nDELIMITER ;",
};

/**
 * 模板草稿的首次保存只走这一条命令（issue #16030）。前端函数名、Tauri 命令、HTTP 路由与
 * 两端的注册之间没有任何类型检查：任何一侧漏了，保存 spec 里被 mock 掉的 api 照样全绿，
 * 而真实应用里草稿会保存失败。
 */
describe("new object source statements transport contract", () => {
  it("registers the command end to end", () => {
    expect(tauri).toContain(`invoke("${operation.command}", { input })`);
    expect(http).toContain(`post("/api${operation.route}", {`);
    expect(api).toContain(`${operation.name} = forward("${operation.name}")`);
    expect(tauriRegistry).toContain(`commands::query::${operation.command},`);
    expect(tauriCommands).toContain(`pub fn ${operation.command}(`);
    expect(webRegistry).toContain(`"${operation.route}",`);
    expect(webRoutes).toContain(`pub async fn ${operation.command}(`);
    expect(core).toContain(`pub fn ${operation.command}(`);
  });

  describe.each(["http", "tauri"] as const)("%s transport", (transport) => {
    let backend: typeof import("@/lib/backend/http");
    let response: unknown;
    const fetchMock = vi.fn();

    beforeEach(async () => {
      vi.clearAllMocks();
      response = undefined;
      mocks.invoke.mockImplementation(async () => response);
      fetchMock.mockImplementation(async () => ({ ok: true, status: 200, json: async () => response }));
      vi.stubGlobal("fetch", fetchMock);
      backend = await import(transport === "http" ? "@/lib/backend/http" : "@/lib/backend/tauri");
    });

    afterEach(() => vi.unstubAllGlobals());

    it("sends the statement input and returns the statements with the object they declare", async () => {
      response = { statements: ["CREATE PROCEDURE `shop`.`new_customer_report`()\nBEGIN\n  SELECT 1;\nEND;"], target: { schema: "shop", name: "new_customer_report" } };

      await expect(backend.buildNewObjectSourceStatements(input)).resolves.toEqual(response);

      if (transport === "tauri") {
        expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith(operation.command, { input });
      } else {
        const [url, init] = fetchMock.mock.calls.at(-1)!;
        expect(String(url)).toContain(`/api${operation.route}`);
        expect(JSON.parse(String((init as RequestInit).body))).toEqual({ input });
      }
    });

    it("returns statements without a target when the declaration could not be read", async () => {
      response = { statements: ["DROP PROCEDURE `shop`.`p`;"] };

      await expect(backend.buildNewObjectSourceStatements(input)).resolves.toEqual({ statements: ["DROP PROCEDURE `shop`.`p`;"] });
    });
  });
});

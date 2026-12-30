import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionConfig } from "@/types/database";
import { collectSqlServerSnapshot } from "../sqlServerSchemaSnapshot";
const db = vi.hoisted(() => ({ listSchemas: vi.fn(), listObjects: vi.fn(), getTableDdl: vi.fn(), getObjectSource: vi.fn() }));
vi.mock("@/lib/backend/api", () => db);

const config = { id: "server", db_type: "sqlserver" } as ConnectionConfig;
const read = () => collectSqlServerSnapshot(config, "demo", () => true);
const source = "CREATE PROCEDURE dbo.p AS\r\n SELECT N'  测试  ';  \r\n";
beforeEach(() => {
  vi.resetAllMocks();
  db.listSchemas.mockResolvedValue(["dbo"]);
  db.listObjects.mockResolvedValue([
    { object_type: "TABLE", name: "orders" },
    { object_type: "VIEW", name: "totals" },
    { object_type: "PROCEDURE", name: "p" },
    { object_type: "FUNCTION", name: "f" },
  ]);
  db.getTableDdl.mockResolvedValue("CREATE TABLE [dbo].[orders] ([id] int);");
  db.getObjectSource.mockImplementation(async (_id, _db, _schema, name) => ({ source: name === "p" ? source : "CREATE " + name }));
});

describe("SQL Server 结构快照", () => {
  it("目录顺序不影响路径与文件字节，例程保留原始换行和空格", async () => {
    const a = await read();
    db.listObjects.mockResolvedValue([...(await db.listObjects())].reverse());
    const b = await read();
    expect(Object.keys(a.files)).toHaveLength(4);
    expect(a).toEqual(b);
    const procedure = Object.keys(a.files).find((path) => path.includes("/procedures/"))!;
    expect(new TextDecoder().decode(a.files[procedure])).toBe(source);
    db.getObjectSource.mockImplementation(async (_id, _db, _schema, name) => ({ source: name === "p" ? source + "-- change" : "CREATE " + name }));
    const c = await read();
    expect(Object.keys(a.files).filter((path) => new TextDecoder().decode(a.files[path]) !== new TextDecoder().decode(c.files[path]))).toEqual([procedure]);
  });
  it("跨模式同名、大小写、保留名和路径字符不会覆盖文件或逃出目录", async () => {
    db.listSchemas.mockResolvedValue(["dbo", "DBO"]);
    db.listObjects.mockResolvedValue(["a", "A", "../a", "CON", "x\\y", "~A", "表".repeat(128)].map((name) => ({ object_type: "TABLE", name })));
    const { files } = await read();
    const paths = Object.keys(files);
    expect(new Set(paths.map((s) => s.toLowerCase())).size).toBe(14);
    for (const path of paths) {
      expect(path).not.toMatch(/\\|\.\.\/|^\//);
      expect(path.split("/").every((part) => part.length < 256)).toBe(true);
    }
  });
  it("原生接口返回全部模式时只请求本库可见模式的对象和定义", async () => {
    db.listSchemas.mockResolvedValue(["dbo", "private", "sales"]);
    const connection = { ...config, visible_schemas: { demo: ["sales"], other: ["dbo"] } };
    const progress = vi.fn();
    const result = await collectSqlServerSnapshot(connection, "demo", () => true, progress);
    expect(db.listObjects).toHaveBeenCalledTimes(1);
    expect(db.listObjects.mock.calls[0][2]).toBe("sales");
    expect(db.getTableDdl.mock.calls.map((call) => call[2])).toEqual(["sales"]);
    expect(db.getObjectSource.mock.calls.map((call) => call[2])).toEqual(["sales", "sales", "sales"]);
    expect(Object.keys(result.files)).toHaveLength(4);
    expect(progress.mock.calls).toEqual([
      ["sales", 1, 4],
      ["sales", 2, 4],
      ["sales", 3, 4],
      ["sales", 4, 4],
    ]);
  });
  it("可见模式为空时不读取任何对象", async () => {
    db.listSchemas.mockResolvedValue(["dbo", "private"]);
    const result = await collectSqlServerSnapshot({ ...config, visible_schemas: { demo: [] } }, "demo", () => true);
    expect(db.listObjects).not.toHaveBeenCalled();
    expect(result.files).toEqual({});
  });
  it("转义 Windows 通配符且不与原始百分号文本混淆", async () => {
    db.listSchemas.mockResolvedValue(["a*b"]);
    db.listObjects.mockResolvedValue(["x*y", "x%2Ay", "x?y"].map((name) => ({ object_type: "TABLE", name })));
    const paths = Object.keys((await read()).files);
    expect(paths).toHaveLength(3);
    for (const path of paths) expect(path).not.toMatch(/[<>:"\\|?*]/);
    expect(paths).toContain("db-a%2Ab/tables/db-x%2Ay.sql");
  });
  it("长模式及同前缀长对象保持短路径，重排不影响路径与定义对应关系", async () => {
    const prefix = "表".repeat(127);
    db.listSchemas.mockResolvedValue([prefix + "甲", prefix + "乙"]);
    const objects = ["甲", "乙"].map((suffix) => ({ object_type: "TABLE", name: prefix + suffix }));
    db.listObjects.mockResolvedValue(objects);
    db.getTableDdl.mockImplementation(async (_id, _db, schema, name) => schema + "." + name);
    const first = await read();
    db.listObjects.mockResolvedValue([...objects].reverse());
    expect(await read()).toEqual(first);
    const paths = Object.keys(first.files);
    expect(new Set(paths.map((path) => path.toLowerCase())).size).toBe(4);
    for (const path of paths) {
      expect(path.length).toBeLessThan(200);
      expect(() => decodeURIComponent(path)).not.toThrow();
      expect(path.split("/")).toHaveLength(3);
      expect(path).not.toMatch(/[<>:"\\|?*]/);
    }
  });
  it("报告不可读对象，不输出空定义", async () => {
    db.getTableDdl.mockRejectedValue(new Error("denied"));
    db.getObjectSource.mockResolvedValueOnce({ source: "  " });
    const snapshot = await read();
    expect(snapshot.skipped).toHaveLength(2);
    expect(Object.keys(snapshot.files)).toHaveLength(2);
  });
  it("连接变化后不继续发起定义请求", async () => {
    let current = true;
    db.getTableDdl.mockImplementation(async () => {
      current = false;
      return "CREATE TABLE t(id int)";
    });
    await expect(collectSqlServerSnapshot(config, "demo", () => current)).rejects.toThrow();
    expect(db.getObjectSource).not.toHaveBeenCalled();
  });
});

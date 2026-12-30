import { beforeEach, describe, expect, it, vi } from "vitest";
import { collectSqlServerSnapshot } from "../sqlServerSchemaSnapshot";
const db = vi.hoisted(() => ({ listSchemas: vi.fn(), listObjects: vi.fn(), getTableDdl: vi.fn(), getObjectSource: vi.fn() }));
vi.mock("@/lib/backend/api", () => db);

const read = () => collectSqlServerSnapshot("server", "demo", () => true);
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
    await expect(collectSqlServerSnapshot("server", "demo", () => current)).rejects.toThrow();
    expect(db.getObjectSource).not.toHaveBeenCalled();
  });
});

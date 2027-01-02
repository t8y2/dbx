import { effectScope, nextTick, shallowRef } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { isLoadingStructurePreview, showStructurePreviewDialog, structurePreviewDdlPreferences, structurePreviewError, structurePreviewSql } from "@/components/sidebar/sidebarTreeDialogState";
import { useSidebarTreeExportRuntime } from "@/composables/useSidebarTreeExportRuntime";
import type { TreeNode } from "@/types/database";

const { getTableDdl, copyToClipboard, writeTextFile } = vi.hoisted(() => ({ getTableDdl: vi.fn(), copyToClipboard: vi.fn(), writeTextFile: vi.fn() }));
vi.mock("@/lib/common/clipboard", () => ({ copyToClipboard }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@/lib/export/exportPath", () => ({ promptExportSavePath: () => "A.sql" }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeTextFile }));
vi.mock("@/lib/backend/api", () => ({ getTableDdl }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({}) }));
vi.mock("@/composables/useToast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/i18n", () => ({ default: { install() {} } }));
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function createPreview(databaseType = "oracle") {
  const scope = effectScope();
  const table: TreeNode = { id: "a", type: "table", label: "A", connectionId: "c", database: "db", schema: "APP" };
  const activeNode = shallowRef(table);
  const connectionStore = { ensureConnected: vi.fn(), getConfig: () => ({ db_type: databaseType }), treeNodes: [table], selectedTreeNodeIds: [] };
  const settingsStore = { editorSettings: { includeDdlStorage: false, compactDdlSql: true, separateDdlIndexes: false } };
  const runtime = scope.run(() => useSidebarTreeExportRuntime({ activeNode, connectionStore: connectionStore as never, settingsStore: settingsStore as never, acceptedSelectionIds: () => null }))!;
  return {
    runtime,
    activeNode,
    table,
    dispose() {
      showStructurePreviewDialog.value = false;
      scope.stop();
    },
  };
}

it("reloads the captured Oracle table when storage changes, independently of supporting indexes (#17728)", async () => {
  const { runtime, activeNode, table, dispose } = createPreview();
  // Portable metadata has already lost the table and ordinary index attributes. A detached PK is fetched separately.
  getTableDdl.mockImplementation(async (_id, _db, _schema, name, _type, _catalog, portable, _exact, separate) => {
    const pk = separate ? `CREATE UNIQUE INDEX pk ON ${name}(id) PCTFREE 12;` : "";
    return `CREATE TABLE ${name}(id NUMBER)${portable ? "" : " PCTFREE 11"};\nCREATE INDEX ix ON ${name}(id)${portable ? "" : " PCTFREE 13"};\n${pk}`;
  });
  try {
    await runtime.exportStructure();
    activeNode.value = { ...table, id: "b", label: "B" };
    for (const [includeDdlStorage, separateDdlIndexes] of [
      [false, false],
      [true, false],
      [true, true],
      [false, true],
    ] as const) {
      structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage, separateDdlIndexes };
      await nextTick();
      await vi.waitFor(() => expect(isLoadingStructurePreview.value).toBe(false));
      expect(structurePreviewError.value).toBe("");
      expect(getTableDdl).toHaveBeenLastCalledWith("c", "db", "APP", "A", undefined, undefined, !includeDdlStorage, ...(separateDdlIndexes ? [undefined, true, "APP"] : []));
      expect(structurePreviewSql.value.match(/PCTFREE \d+/g) ?? []).toEqual(includeDdlStorage ? ["PCTFREE 11", "PCTFREE 13", ...(separateDdlIndexes ? ["PCTFREE 12"] : [])] : []);
    }
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, compactDdlSql: false };
    await nextTick();
    expect(getTableDdl).toHaveBeenCalledTimes(4);
  } finally {
    dispose();
  }
});

it.each(["includeDdlStorage", "separateDdlIndexes"] as const)("cannot copy or save stale SQL after a failed %s reload and can recover", async (key) => {
  const { runtime, dispose } = createPreview();
  vi.spyOn(console, "error").mockImplementation(() => {});
  getTableDdl.mockResolvedValueOnce("CREATE TABLE A(old_id NUMBER);").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce("CREATE TABLE A(new_id NUMBER);");
  try {
    await runtime.exportStructure();
    expect(structurePreviewSql.value).toContain("old_id");
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, [key]: true };
    await vi.waitFor(() => expect(structurePreviewError.value).toBe("unavailable"));
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, compactDdlSql: false };
    await nextTick();
    await runtime.copyStructurePreview();
    await runtime.saveStructurePreview();
    expect.soft(copyToClipboard).not.toHaveBeenCalled();
    expect.soft(writeTextFile).not.toHaveBeenCalled();
    expect(structurePreviewSql.value).toBe("");
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, [key]: false };
    await vi.waitFor(() => expect(structurePreviewSql.value).toContain("new_id"));
    expect(structurePreviewError.value).toBe("");
    await runtime.copyStructurePreview();
    await runtime.saveStructurePreview();
    expect(copyToClipboard).toHaveBeenCalledWith(structurePreviewSql.value);
    expect(writeTextFile).toHaveBeenCalledWith("A.sql", structurePreviewSql.value);
  } finally {
    dispose();
  }
});

it("preserves the existing OceanBase fallback on failed index reload", async () => {
  const { runtime, dispose } = createPreview("oceanbase-oracle");
  vi.spyOn(console, "error").mockImplementation(() => {});
  getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id NUMBER);").mockRejectedValueOnce(new Error("unavailable"));
  try {
    await runtime.exportStructure();
    const original = structurePreviewSql.value;
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, separateDdlIndexes: true };
    await vi.waitFor(() => expect(structurePreviewError.value).toBe("unavailable"));
    expect(structurePreviewSql.value).toBe(original);
  } finally {
    dispose();
  }
});

it.each(["success", "failure"])("ignores an older request's late %s after reloading storage", async (result) => {
  const { runtime, dispose } = createPreview();
  let finish!: () => void;
  getTableDdl
    .mockImplementationOnce(
      () =>
        new Promise<string>((resolve, reject) => {
          finish = () => (result === "success" ? resolve("CREATE TABLE A(old_id NUMBER);") : reject(new Error("stale")));
        }),
    )
    .mockResolvedValueOnce("CREATE TABLE A(id NUMBER) PCTFREE 11;");
  try {
    const first = runtime.exportStructure();
    await vi.waitFor(() => expect(getTableDdl).toHaveBeenCalledOnce());
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlStorage: true };
    await vi.waitFor(() => expect(structurePreviewSql.value).toContain("PCTFREE 11"));
    finish();
    await first;
    expect(structurePreviewSql.value).toContain("PCTFREE 11");
    expect(structurePreviewError.value).toBe("");
    expect(isLoadingStructurePreview.value).toBe(false);
  } finally {
    dispose();
  }
});

it.each(["oracle", "oceanbase-oracle"] as const)("aligns %s column types on disabling compact SQL without rewriting the exported statements (#16982)", async (databaseType) => {
  const { runtime, dispose } = createPreview(databaseType);
  const ddl = `CREATE TABLE "APP"."A"
   (  "SN" VARCHAR2(210),
  "SOURCE_TABLE" VARCHAR2(210),
  "ID" NUMBER(12,0) DEFAULT 1,
  CONSTRAINT "PK_A" PRIMARY KEY ("ID")
   );
CREATE INDEX "IX" ON "A" ("SN");
COMMENT ON COLUMN "A"."SN" IS 'a  b';`;
  getTableDdl.mockResolvedValue(ddl);
  try {
    await runtime.exportStructure();
    const compact = structurePreviewSql.value;
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, compactDdlSql: false };
    await nextTick();
    const preview = structurePreviewSql.value;
    const columns = preview.split("\n").filter((line) => /VARCHAR2|NUMBER/.test(line));
    expect(columns).toHaveLength(3);
    expect(new Set(columns.map((line) => line.search(/VARCHAR2|NUMBER/))).size).toBe(1);
    expect(preview).toContain('CONSTRAINT "PK_A" PRIMARY KEY ("ID")\n   );\nCREATE INDEX "APP"."IX" ON "APP"."A" ("SN");\nCOMMENT ON COLUMN "APP"."A"."SN" IS \'a  b\';');
    await runtime.copyStructurePreview();
    expect(copyToClipboard).toHaveBeenCalledWith(preview);
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlSchema: false };
    await nextTick();
    expect(structurePreviewSql.value).toContain(ddl.slice(ddl.indexOf("CONSTRAINT")));
    expect(structurePreviewSql.value).toBe(preview.replaceAll('"APP".', ""));
    await runtime.copyStructurePreview();
    expect(copyToClipboard).toHaveBeenLastCalledWith(structurePreviewSql.value);
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, compactDdlSql: true, includeDdlSchema: true };
    await nextTick();
    expect(structurePreviewSql.value).toBe(compact);
    expect(getTableDdl).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});

it("toggles PostgreSQL schema qualification on cached sidebar DDL without an Oracle reload", async () => {
  const { runtime, dispose } = createPreview("postgres");
  getTableDdl.mockResolvedValueOnce("CREATE TABLE A(id INT);\nCREATE INDEX ix ON A(id);");
  try {
    await runtime.exportStructure();
    const qualified = 'CREATE TABLE "APP".A(id INT);\nCREATE INDEX ix ON "APP".A(id);\n';
    expect(structurePreviewSql.value).toBe(qualified);
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlSchema: false };
    await nextTick();
    expect(structurePreviewSql.value).toBe("CREATE TABLE A(id INT);\nCREATE INDEX ix ON A(id);\n");
    structurePreviewDdlPreferences.value = { ...structurePreviewDdlPreferences.value, includeDdlSchema: true };
    await nextTick();
    expect(structurePreviewSql.value).toBe(qualified);
    expect(getTableDdl).toHaveBeenCalledOnce();
  } finally {
    dispose();
  }
});

it("previews MySQL zero date defaults with a sql_mode that accepts them", async () => {
  const { runtime, dispose } = createPreview("mysql");
  getTableDdl.mockResolvedValueOnce("CREATE TABLE `a` (`d` date NOT NULL DEFAULT '0000-00-00')");
  try {
    await runtime.exportStructure();
    expect(structurePreviewSql.value).toMatch(/^SET @dbx_export_sql_mode[^]*CREATE TABLE[^]*;\nSET SESSION sql_mode = @dbx_export_sql_mode;\n$/);
  } finally {
    dispose();
  }
});

import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MYSQL_OPTIONS } from "@/types/schemaDiff";
import { removeSchemaDiffSession, startSchemaDiffSession } from "@/composables/useSchemaDiffSession";
import { canRefreshSchemaSyncDatabaseName, schemaDiffEngineDatabaseType } from "@/lib/schema/schemaDiff";

const apiMock = vi.hoisted(() => ({ prepareSchemaDiff: vi.fn(), executeQuery: vi.fn(), loadSchemaDiffMetadata: vi.fn(), getTableDdl: vi.fn() }));
vi.mock("@/lib/backend/api", () => apiMock);
vi.mock("@/composables/useDialogSources", () => ({ openSchemaDiffSession: vi.fn() }));
vi.mock("@/composables/useExportTracker", () => ({ useExportTracker: () => ({ addSchemaDiffTask: vi.fn(), updateCompareTask: vi.fn() }) }));
vi.mock("@/lib/metadata/objectMetadataCache", () => ({ invalidateObjectMetadataCache: vi.fn() }));

describe("schemaDiffEngineDatabaseType", () => {
  it("resolves the product type of a JDBC connection from the driver profile", () => {
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_profile: "jdbc-oracle" })).toBe("oracle");
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_profile: "jdbc-mysql" })).toBe("mysql");
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_profile: "jdbc-postgresql" })).toBe("postgres");
  });

  it("resolves the product type from the JDBC URL, driver class and labels", () => {
    expect(
      schemaDiffEngineDatabaseType({
        db_type: "jdbc",
        connection_string: "jdbc:oracle:thin:@192.168.58.103:15211:XE",
        jdbc_driver_class: "oracle.jdbc.OracleDriver",
      }),
    ).toBe("oracle");
    expect(
      schemaDiffEngineDatabaseType({
        db_type: "jdbc",
        jdbc_driver_paths: ["/plugins/jdbc/drivers/local/ojdbc8-21.9.0.0.jar"],
        jdbc_driver_class: "com.mysql.cj.jdbc.Driver",
        connection_string: "jdbc:mysql://127.0.0.1:3306/db",
      }),
    ).toBe("mysql");
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_label: "Apache Hive" })).toBe("hive");
  });

  it("keeps generic JDBC connections on the generic type", () => {
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc" })).toBe("jdbc");
    expect(schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_profile: "jdbcx" })).toBe("jdbc");
  });

  it("leaves non-JDBC connections untouched", () => {
    expect(schemaDiffEngineDatabaseType({ db_type: "oracle" })).toBe("oracle");
    expect(schemaDiffEngineDatabaseType({ db_type: "mysql", driver_profile: "starrocks" })).toBe("mysql");
    expect(schemaDiffEngineDatabaseType({ db_type: "postgres" })).toBe("postgres");
    expect(schemaDiffEngineDatabaseType(undefined)).toBeUndefined();
  });
});

describe("schema sync database-name preference", () => {
  const clean = { dirty: false, confirming: false, busy: false };

  it("refreshes only engines with optional database qualifiers", () => {
    for (const type of ["mysql", "doris", "starrocks", "goldendb", "sundb", "databend", "gbase"] as const) {
      expect(canRefreshSchemaSyncDatabaseName(type, clean)).toBe(true);
    }
    expect(canRefreshSchemaSyncDatabaseName("postgres", clean)).toBe(false);
    expect(canRefreshSchemaSyncDatabaseName("oracle", clean)).toBe(false);
  });

  it.each(["dirty", "confirming", "busy"] as const)("preserves scripts that become %s while a refresh is pending", (key) => {
    const state = { ...clean };
    expect(canRefreshSchemaSyncDatabaseName("mysql", state)).toBe(true);
    state[key] = true;
    expect(canRefreshSchemaSyncDatabaseName("mysql", state)).toBe(false);
  });
});

it("forwards targetServerVersion for MySQL comparisons and stores it on the session", async () => {
  vi.clearAllMocks();
  apiMock.prepareSchemaDiff.mockResolvedValue({ diffs: [], syncSql: "" });
  const session = startSchemaDiffSession(
    {
      sourceConnectionId: "mysql-80",
      sourceDatabase: "app",
      sourceSchema: "",
      targetConnectionId: "mysql-57",
      targetDatabase: "app",
      targetSchema: "",
      sourceDbType: "mysql",
      targetDbType: "mysql",
      targetServerVersion: "5.7.44-log",
      options: { ...DEFAULT_MYSQL_OPTIONS, functions: false },
      ignoreComments: false,
      label: "mysql 8.0 -> 5.7",
    },
    { tableListLoader: { load: vi.fn().mockResolvedValue([]) } },
  );
  await vi.waitFor(() => expect(session.status).not.toBe("running"));
  expect(session.status, session.error ?? undefined).toBe("completed");
  expect(session.targetServerVersion).toBe("5.7.44-log");
  expect(apiMock.prepareSchemaDiff.mock.calls[0]?.[0]?.targetServerVersion).toBe("5.7.44-log");
  expect(apiMock.executeQuery).not.toHaveBeenCalled();
  removeSchemaDiffSession(session.id);
});

it.each([true, false])("keeps the JDBC MySQL database qualifier and result search when version lookup succeeds = %s", async (available) => {
  vi.clearAllMocks();
  if (available) apiMock.executeQuery.mockResolvedValueOnce({ rows: [[" 5.7.44-log "]] });
  else apiMock.executeQuery.mockRejectedValueOnce(new Error("version unavailable"));
  apiMock.getTableDdl.mockResolvedValueOnce("CREATE VIEW orders AS SELECT 1");
  apiMock.prepareSchemaDiff.mockResolvedValueOnce({ diffs: [{ type: "added", name: "orders", objectType: "view" }], syncSql: "" });
  const session = startSchemaDiffSession(
    {
      sourceConnectionId: "mysql-80",
      sourceDatabase: "source",
      sourceSchema: "",
      targetConnectionId: "jdbc-57",
      targetDatabase: "destination",
      targetSchema: "",
      sourceDbType: "mysql",
      targetDbType: "jdbc",
      targetEngineDbType: schemaDiffEngineDatabaseType({ db_type: "jdbc", driver_profile: "jdbc-mysql" }),
      options: { ...DEFAULT_MYSQL_OPTIONS, functions: false },
      ignoreComments: false,
      label: "mysql -> jdbc",
    },
    {
      tableListLoader: {
        load: vi
          .fn()
          .mockResolvedValueOnce([{ name: "orders", table_type: "VIEW", comment: "Order history" }])
          .mockResolvedValueOnce([]),
      },
    },
  );
  await vi.waitFor(() => expect(session.status).not.toBe("running"));
  expect(session.status, session.error ?? undefined).toBe("completed");
  expect(apiMock.executeQuery).toHaveBeenCalledWith("jdbc-57", "destination", "SELECT VERSION()", undefined);
  const request = apiMock.prepareSchemaDiff.mock.calls[0][0];
  expect(request).toMatchObject({ databaseType: "mysql", targetSchema: "destination" });
  expect(session.targetServerVersion).toBe(available ? "5.7.44-log" : undefined);
  if (available) expect(request.targetServerVersion).toBe("5.7.44-log");
  else expect(request).not.toHaveProperty("targetServerVersion");
  expect(session.tableSearchText?.get("orders")).toContain("order history");
  removeSchemaDiffSession(session.id);
});

it.each([true, false])("filters batch names before loading metadata and omits incompatible strings (matching pair = %s)", async (matching) => {
  vi.clearAllMocks();
  apiMock.prepareSchemaDiff.mockResolvedValueOnce({ diffs: [], syncSql: "" });
  const selected = matching ? [{ name: "audit_A", table_type: "VIEW" }] : [];
  const load = vi.fn().mockResolvedValue([...selected, { name: "public_users", table_type: "VIEW" }]);
  apiMock.getTableDdl.mockResolvedValue("CREATE VIEW audit_A AS SELECT 1");
  const session = startSchemaDiffSession(
    {
      sourceConnectionId: "source",
      sourceDatabase: "app",
      sourceSchema: "",
      targetConnectionId: "target",
      targetDatabase: "app",
      targetSchema: "",
      sourceDbType: "mysql",
      targetDbType: "mysql",
      targetServerVersion: "8.0.29",
      options: { ...DEFAULT_MYSQL_OPTIONS, functions: false, views: true, batchPatterns: "log_*, audit_?" },
      ignoreComments: false,
      label: "batch",
    },
    { tableListLoader: { load } },
  );
  try {
    await vi.waitFor(() => expect(session.status).not.toBe("running"));
    expect(session.status, session.error ?? undefined).toBe("completed");
    expect(load).toHaveBeenCalledTimes(2);
    const request = apiMock.prepareSchemaDiff.mock.calls[0][0];
    expect(request).toMatchObject({ sourceTables: selected, targetTables: selected });
    expect(request.sourceDetails).toHaveLength(selected.length);
    expect(request.targetDetails).toHaveLength(selected.length);
    expect(request).not.toHaveProperty("batchPatterns");
    expect(apiMock.getTableDdl).toHaveBeenCalledTimes(selected.length * 2);
    expect(apiMock.loadSchemaDiffMetadata).not.toHaveBeenCalled();
  } finally {
    removeSchemaDiffSession(session.id);
  }
});

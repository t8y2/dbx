// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useConnectionStore } from "@/stores/connectionStore";

const mocks = vi.hoisted(() => ({ open: vi.fn(), readFile: vi.fn() }));
vi.mock("@/lib/backend/tauriRuntime", () => ({ isTauriRuntime: () => true }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: mocks.readFile }));

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
  mocks.open.mockReset();
  mocks.readFile.mockReset();
});

const SAMPLE_SQLARK_XML = `<?xml version="1.0" standalone="yes"?>
<CONNECTIONS version="2.0">
  <CONNECTION>
    <connectionName>DM Prod</connectionName>
    <host>10.1.2.3</host>
    <port>5236</port>
    <userName>SYSDBA</userName>
    <dbType>DM8</dbType>
  </CONNECTION>
  <GROUP id="g1" pid="0" name="生产">
    <CONNECTION_REF>DM Prod</CONNECTION_REF>
  </GROUP>
</CONNECTIONS>`;

describe("SQLark native file import pipeline", () => {
  it("allows both .zip and .xml files and imports connection-server.xml", async () => {
    mocks.open.mockResolvedValue("/Users/tester/Downloads/connection-server.xml");
    mocks.readFile.mockResolvedValue(new TextEncoder().encode(SAMPLE_SQLARK_XML));

    const store = useConnectionStore();
    const file = await store.readImportFile("sqlark");

    expect(mocks.open).toHaveBeenCalledWith({
      filters: [{ name: "SQLark (.zip, .xml)", extensions: ["zip", "xml"] }],
      multiple: false,
    });
    expect(mocks.readFile).toHaveBeenCalledWith("/Users/tester/Downloads/connection-server.xml");
    expect(file?.encrypted).toBe(false);

    const preview = await store.parseConnectionsImport(file!.content, null);
    expect(preview.connections).toHaveLength(1);
    expect(preview.connections[0]).toMatchObject({
      name: "DM Prod",
      db_type: "dameng",
      host: "10.1.2.3",
      port: 5236,
      username: "SYSDBA",
    });
    expect(preview.layout?.groups.map((g) => g.name)).toEqual(["生产"]);
    expect(store.lastSqlarkImportStats).toEqual({ passwords: 0, skipped: 0, skippedSsh: [] });
  });

  it("records skipped SSH connections in lastSqlarkImportStats instead of importing them as direct connections", async () => {
    const xmlWithMissingSsh = `<?xml version="1.0" standalone="yes"?>
<CONNECTIONS version="2.0">
  <CONNECTION>
    <connectionName>SSH Only Prod</connectionName>
    <host>10.9.8.7</host>
    <port>5236</port>
    <userName>SYSDBA</userName>
    <dbType>DM8</dbType>
    <openSsh>1</openSsh>
  </CONNECTION>
</CONNECTIONS>`;
    mocks.open.mockResolvedValue("/Users/tester/Downloads/connection-server.xml");
    mocks.readFile.mockResolvedValue(new TextEncoder().encode(xmlWithMissingSsh));

    const store = useConnectionStore();
    const file = await store.readImportFile("sqlark");
    const preview = await store.parseConnectionsImport(file!.content, null);

    expect(preview.connections).toEqual([]);
    expect(store.lastSqlarkImportStats).toEqual({
      passwords: 0,
      skipped: 0,
      skippedSsh: [{ name: "SSH Only Prod", reason: "missing" }],
    });
  });

  it("routes raw SQLark XML passed directly to parseConnectionsImport", async () => {
    const store = useConnectionStore();
    const preview = await store.parseConnectionsImport(SAMPLE_SQLARK_XML, null);
    expect(preview.connections).toHaveLength(1);
    expect(preview.connections[0]).toMatchObject({ name: "DM Prod", db_type: "dameng" });
    expect(preview.layout?.groups.map((g) => g.name)).toEqual(["生产"]);
  });

  it("treats cancelling the file picker as a no-op", async () => {
    mocks.open.mockResolvedValue(null);
    expect(await useConnectionStore().readImportFile("sqlark")).toBeNull();
    expect(mocks.readFile).not.toHaveBeenCalled();
  });
});

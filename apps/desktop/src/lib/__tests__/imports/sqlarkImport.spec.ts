import { describe, expect, it } from "vitest";
import { cbc, ecb, gcm } from "@noble/ciphers/aes.js";
import { deflateRaw } from "pako";
import { isSqlarkImportPayload, isSqlarkXmlDocument, parseSqlarkImport, parseSqlarkXmlImport } from "@/lib/imports/sqlarkImport";

// The fixture is synthesised here with the same primitives SQLark uses, so the
// repository never carries a real user backup (which contains hosts and secrets).
const BACKUP_KEY = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const XML_DETAIL_KEY = "fudih4xp113znwp7";
const XML_SEAL_KEY = Uint8Array.from(Buffer.from("4dee06710b992e027dc2dccdab8f5c59bafb9dd51e49b8cc2ea9318b69110ccc", "hex"));
const XML_SEAL_AAD = new TextEncoder().encode("SQLARK-EXPORT-V1");
const CONNECTION_COLUMNS = ["ID", "DB_TYPE", "DB_VERSION", "CONNECTION_NAME", "CONNECTION_TYPE", "CONNECTION_DETAIL", "HOST", "PORT", "USER_ID", "USER_NAME", "STATE", "COLOR", "SORT", "CREATE_TIME", "UPDATED_TIME", "LAST_ROOT_REFRESH_TIME", "DRIVER_ID", "IS_PRODUCE"];

function encryptXmlDetail(detail: Record<string, unknown>): string {
  const key = new TextEncoder().encode(XML_DETAIL_KEY);
  const iv = new TextEncoder().encode(Array.from(XML_DETAIL_KEY).reverse().join(""));
  return Buffer.from(cbc(key, iv).encrypt(new TextEncoder().encode(JSON.stringify(detail)))).toString("base64");
}

function sealXmlExport(payload: Record<string, unknown>, nonceSeed = 1): string {
  const nonce = new Uint8Array(12);
  for (let i = 0; i < 12; i += 1) nonce[i] = (nonceSeed + i) & 0xff;
  const ciphertextWithTag = gcm(XML_SEAL_KEY, nonce, XML_SEAL_AAD).encrypt(new TextEncoder().encode(JSON.stringify(payload)));
  const merged = new Uint8Array(nonce.length + ciphertextWithTag.length);
  merged.set(nonce, 0);
  merged.set(ciphertextWithTag, nonce.length);
  return `exp:v1:k:${Buffer.from(merged).toString("base64")}`;
}

function encryptBackupLine(statement: string): string {
  const cipher = ecb(BACKUP_KEY).encrypt(new TextEncoder().encode(statement));
  return Buffer.from(cipher).toString("base64");
}

function encryptPassword(password: string, salt: string): string {
  const key = new TextEncoder().encode(salt);
  const iv = new TextEncoder().encode(Array.from(salt).reverse().join(""));
  return Buffer.from(cbc(key, iv).encrypt(new TextEncoder().encode(password))).toString("base64");
}

function insert(table: string, columns: string[], values: (string | null)[]): string {
  const literals = values.map((value) => (value === null ? "null" : `'${value.replace(/'/g, "''")}'`));
  return `INSERT INTO public.${table}(${columns.join(",")})VALUES(${literals.join(",")});`;
}

function connectionRow(options: { id: string; dbType: string; name: string; host: string; port: number; user: string; color?: string; detail: Record<string, unknown> }): string {
  return insert("CONNECTION_INFO", CONNECTION_COLUMNS, [
    options.id,
    options.dbType,
    "8",
    options.name,
    "DEFAULT",
    JSON.stringify(options.detail),
    options.host,
    String(options.port),
    "1",
    options.user,
    "0",
    options.color ?? "",
    "0",
    "2026-01-01 00:00:00.0",
    "2026-01-01 00:00:00.0",
    null,
    "drv-1",
    "0",
  ]);
}

function backupFile(statements: string[], version = "4.1"): Uint8Array {
  const header = [`-- VERSION: ${version}`, "-- FINGERPRINT: synthetictestfingerprint=="];
  return new TextEncoder().encode([...header, ...statements.map(encryptBackupLine)].join("\n"));
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/** Minimal ZIP writer: only what the importer's reader consumes (sizes + method). */
function buildZip(files: Record<string, Uint8Array>, method: 0 | 8 = 8): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  let offset = 0;

  for (const [name, data] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const payload = method === 8 ? deflateRaw(data) : data;

    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(8, method, true);
    localView.setUint32(18, payload.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(20, payload.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    localChunks.push(local, payload);
    centralChunks.push(central);
    offset += local.length + payload.length;
  }

  const centralSize = centralChunks.reduce((size, chunk) => size + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  const entryCount = Object.keys(files).length;
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entryCount, true);
  eocdView.setUint16(10, entryCount, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  return concat([...localChunks, ...centralChunks, eocd]);
}

function payloadFor(files: Record<string, Uint8Array>, method: 0 | 8 = 8) {
  return { format: "sqlark-import" as const, zipBase64: Buffer.from(buildZip(files, method)).toString("base64") };
}

const SALT = "AbCdEfGh12345678";
const SALT_DETAIL = { dbType: "DM", dbVersion: "8", host: "10.1.2.3", port: 5237, user: "SYSDBA", salt: SALT, password: encryptPassword("s3cret", SALT), rememberPassword: true, keepAlive: true, keepAliveInterval: 240 };

function standardFiles(): Record<string, Uint8Array> {
  const groups = [
    insert("CONNECT_GROUP", ["ID", "PID", "USER_ID", "NAME", "CREATE_TIME", "UPDATE_TIME", "STATUS", "SORT", "REMARK"], ["g-prod", "0", "1", "生产", "2026-01-01", "2026-01-01", "1", "1", null]),
    insert("CONNECT_GROUP", ["ID", "PID", "USER_ID", "NAME", "CREATE_TIME", "UPDATE_TIME", "STATUS", "SORT", "REMARK"], ["g-dm", "g-prod", "1", "达梦", "2026-01-01", "2026-01-01", "1", "0", null]),
  ];
  const memberships = [insert("CONNECT_GROUP_DETAIL", ["ID", "GROUP_ID", "CONNECT_ID"], ["m1", "g-dm", "c1"])];
  const connections = [
    connectionRow({ id: "c1", dbType: "DM", name: "核心库", host: "10.1.2.3", port: 5237, user: "SYSDBA", color: "#ff0000", detail: SALT_DETAIL }),
    connectionRow({ id: "c2", dbType: "MYSQL", name: "localhost - MySQL", host: "127.0.0.1", port: 3306, user: "root", detail: { dbType: "MYSQL", host: "127.0.0.1", port: 3306, user: "root", rememberPassword: false } }),
    connectionRow({ id: "c3", dbType: "DB2", name: "unsupported", host: "10.9.9.9", port: 50000, user: "db2inst1", detail: { dbType: "DB2" } }),
  ];
  return {
    ".metadata": new TextEncoder().encode("unused-by-parser"),
    "sqlark_setting.bak": backupFile([...connections, ...groups, ...memberships]),
    "folders/connectInfo.txt": new TextEncoder().encode("c1|核心库\nc2|localhost - MySQL"),
  };
}

describe("SQLark config backup import", () => {
  it("restores connections, recoverable passwords and the nested group tree", async () => {
    const result = await parseSqlarkImport(payloadFor(standardFiles()));

    expect(result.connections).toHaveLength(2);
    expect(result.skippedCount).toBe(1);
    expect(result.skippedSshConnections).toEqual([]);
    expect(result.passwordCount).toBe(1);
    expect(result.version).toBe("4.1");

    const [first, second] = result.connections;
    expect(first).toMatchObject({ name: "核心库", host: "10.1.2.3", port: 5237, username: "SYSDBA", db_type: "dameng", driver_profile: "dm", password: "s3cret", color: "#ff0000", keepalive_interval_secs: 240 });
    // rememberPassword=false keeps the prompt-based flow instead of a bogus secret.
    expect(second).toMatchObject({ name: "localhost - MySQL", db_type: "mysql", password: "" });
    expect(first!.id).not.toBe("c1");

    const layout = result.layout!;
    expect(layout.groups.map((group) => group.name)).toEqual(["生产", "达梦"]);
    const outer = layout.order[0];
    expect(outer.type).toBe("group");
    const inner = outer.type === "group" ? outer.children?.[0] : undefined;
    expect(inner?.type).toBe("group");
    expect(inner?.type === "group" ? inner.children : []).toEqual([{ type: "connection", id: first!.id }]);
    // The ungrouped connection stays at the root.
    expect(layout.order).toContainEqual({ type: "connection", id: second!.id });
  });

  it("reads stored (uncompressed) archive members as well", async () => {
    const result = await parseSqlarkImport(payloadFor(standardFiles(), 0));
    expect(result.connections).toHaveLength(2);
  });

  it("leaves the password empty when the salt cannot decrypt it", async () => {
    const files = standardFiles();
    const broken = {
      ...SALT_DETAIL,
      salt: "FFFFFFFFFFFFFFFF",
    };
    files["sqlark_setting.bak"] = backupFile([connectionRow({ id: "c1", dbType: "DM", name: "wrong-salt", host: "h", port: 5236, user: "u", detail: broken })]);
    const result = await parseSqlarkImport(payloadFor(files));
    expect(result.connections[0]!.password).toBe("");
    expect(result.passwordCount).toBe(0);
  });

  it("decodes escaped quotes and null columns", async () => {
    const files = standardFiles();
    files["sqlark_setting.bak"] = backupFile([connectionRow({ id: "c1", dbType: "DM", name: "O'Brien 库", host: "h", port: 5236, user: "u", detail: { ...SALT_DETAIL, comment: null } })]);
    const result = await parseSqlarkImport(payloadFor(files));
    expect(result.connections[0]!.name).toBe("O'Brien 库");
  });

  it("reports a format change instead of importing nothing silently", async () => {
    const files = standardFiles();
    files["sqlark_setting.bak"] = backupFile([connectionRow({ id: "c1", dbType: "DM", name: "future", host: "h", port: 5236, user: "u", detail: {} })], "5.0");
    await expect(parseSqlarkImport(payloadFor(files))).rejects.toThrow("Unsupported SQLark backup version 5.0");
  });

  it("rejects archives without a backup member or without connections", async () => {
    await expect(parseSqlarkImport(payloadFor({ "readme.txt": new TextEncoder().encode("nope") }))).rejects.toThrow("sqlark_setting.bak is missing");

    const onlyGroups = {
      "sqlark_setting.bak": backupFile([insert("CONNECT_GROUP", ["ID", "PID", "USER_ID", "NAME", "CREATE_TIME", "UPDATE_TIME", "STATUS", "SORT", "REMARK"], ["g1", "0", "1", "空组", "2026-01-01", "2026-01-01", "1", "0", null])]),
    };
    await expect(parseSqlarkImport(payloadFor(onlyGroups))).rejects.toThrow("contains no database connections");
  });

  it("handles enabled SSH in ZIP backups: imports complete SSH, skips missing/incomplete/unreadable SSH, and imports SSH-disabled connections", async () => {
    const sshPassword = encryptPassword("ssh-zip-secret", SALT);
    const dbPassword = encryptPassword("db-zip-secret", SALT);
    const connections = [
      connectionRow({
        id: "c-valid-ssh",
        dbType: "DM",
        name: "ZIP Complete SSH",
        host: "10.1.0.1",
        port: 5236,
        user: "SYSDBA",
        detail: {
          dbType: "DM",
          host: "10.1.0.1",
          port: 5236,
          user: "SYSDBA",
          salt: SALT,
          password: dbPassword,
          rememberPassword: true,
          sshOpen: true,
          sshConnModel: { sshHost: "jump.internal", sshPort: 2222, sshUser: "ops", authWay: "password", salt: SALT, sshPassword, savePassword: true },
        },
      }),
      connectionRow({
        id: "c-missing-ssh",
        dbType: "MYSQL",
        name: "ZIP Missing SSH",
        host: "10.1.0.2",
        port: 3306,
        user: "root",
        detail: { dbType: "MYSQL", host: "10.1.0.2", port: 3306, user: "root", salt: SALT, password: dbPassword, rememberPassword: true, sshOpen: true },
      }),
      connectionRow({
        id: "c-incomplete-ssh",
        dbType: "POSTGRESQL",
        name: "ZIP Incomplete SSH",
        host: "10.1.0.3",
        port: 5432,
        user: "postgres",
        detail: { dbType: "POSTGRESQL", host: "10.1.0.3", port: 5432, user: "postgres", sshOpen: true, sshConnModel: { sshHost: "bastion.internal", sshPort: 22 } },
      }),
      connectionRow({
        id: "c-unreadable-ssh",
        dbType: "ORACLE",
        name: "ZIP Unreadable SSH",
        host: "10.1.0.4",
        port: 1521,
        user: "system",
        detail: { dbType: "ORACLE", host: "10.1.0.4", port: 1521, user: "system", sshOpen: true, sshConnModel: "{not-valid-json" },
      }),
      connectionRow({
        id: "c-disabled-ssh",
        dbType: "MYSQL",
        name: "ZIP Disabled SSH",
        host: "10.1.0.5",
        port: 3306,
        user: "root",
        detail: { dbType: "MYSQL", host: "10.1.0.5", port: 3306, user: "root", sshOpen: false, sshConnModel: { sshHost: "" } },
      }),
    ];

    const result = await parseSqlarkImport(payloadFor({ "sqlark_setting.bak": backupFile(connections) }));

    expect(result.connections.map((c) => c.name)).toEqual(["ZIP Complete SSH", "ZIP Disabled SSH"]);
    expect(result.passwordCount).toBe(1);
    expect(result.connections[0]!.transport_layers).toHaveLength(1);
    expect(result.connections[0]!.transport_layers![0]).toMatchObject({
      type: "ssh",
      enabled: true,
      host: "jump.internal",
      port: 2222,
      user: "ops",
      password: "ssh-zip-secret",
      auth_method: "password",
    });
    expect(result.connections[1]!.transport_layers).toEqual([]);
    expect(result.skippedSshConnections).toEqual([
      { name: "ZIP Missing SSH", reason: "missing" },
      { name: "ZIP Incomplete SSH", reason: "incomplete" },
      { name: "ZIP Unreadable SSH", reason: "unreadable" },
    ]);
  });

  it("recognises its own payload shape only", () => {
    expect(isSqlarkImportPayload({ format: "sqlark-import", zipBase64: "AA==" })).toBe(true);
    expect(isSqlarkImportPayload({ format: "sqlark-import", xmlContent: "<CONNECTIONS/>" })).toBe(true);
    expect(isSqlarkImportPayload({ format: "datagrip-import", dataSources: "" })).toBe(false);
    expect(isSqlarkImportPayload({ format: "sqlark-import", zipBase64: "" })).toBe(false);
    expect(isSqlarkImportPayload({ format: "sqlark-import", xmlContent: "   " })).toBe(false);
    expect(isSqlarkImportPayload(null)).toBe(false);
  });
});

describe("SQLark connection-server.xml import", () => {
  it("imports SQLark 4.5 XML with <sec> credentials, SSH tunnels, nested groups, and diverse DB types", async () => {
    const dmDetailStripped = { dbType: "DM", host: "10.1.2.3", port: 5236, keepAlive: true, keepAliveInterval: 180, sslOpen: true };
    const dmSec = sealXmlExport(
      {
        userName: "SYSDBA",
        connectionDetail: { ...dmDetailStripped, user: "SYSDBA", password: "dm-secret!", rememberPassword: true },
        sshDetail: { sshHost: "bastion.internal", sshPort: 2222, sshUser: "ops", authWay: "password", sshPassword: "ssh-pass", savePassword: true },
      },
      1,
    );

    const oracleStripped = { dbType: "ORACLE", host: "10.2.3.4", port: 1521, serviceName: "ORCLPDB1" };
    const oracleSec = sealXmlExport(
      {
        userName: "app_user",
        connectionDetail: { ...oracleStripped, user: "app_user", password: "ora-secret", rememberPassword: true },
        sshDetail: { sshHost: "jump.internal", sshPort: 22, sshUser: "deploy", authWay: "publicKey", privateKeyPath: "/home/me/.ssh/id_ed25519", passphrase: "key-phrase", savePassphrase: true },
      },
      2,
    );

    const tidbSec = sealXmlExport(
      {
        userName: "tidb_admin",
        connectionDetail: { dbType: "TIDB", host: "10.3.4.5", port: 4000, database: "analytics", password: "ignored-when-not-remembered", rememberPassword: false },
      },
      3,
    );

    const redisSec = sealXmlExport(
      {
        userName: "default",
        connectionDetail: { dbType: "REDIS", host: "10.4.5.6", port: 6379, databaseIndex: 3, password: "redis-auth", rememberPassword: true },
      },
      4,
    );

    const xml = `<?xml version="1.0" standalone="yes"?>
<CONNECTIONS version="2.0">
<CONNECTION>
<connectionName>核心 &amp; 达梦</connectionName>
<host>10.1.2.3</host>
<port>5236</port>
<dbType>DM8</dbType>
<connectionDetail>${encryptXmlDetail(dmDetailStripped)}</connectionDetail>
<color>#ff5500</color>
<rememberPassword>1</rememberPassword>
<openSsh>1</openSsh>
<sshDetail>${encryptXmlDetail({ sshHost: "bastion.internal", sshPort: 2222, authWay: "password" })}</sshDetail>
<sec>${dmSec}</sec>
</CONNECTION>

<CONNECTION>
<connectionName>Oracle Prod</connectionName>
<host>10.2.3.4</host>
<port>1521</port>
<dbType>ORACLE</dbType>
<connectionDetail>${encryptXmlDetail(oracleStripped)}</connectionDetail>
<rememberPassword>1</rememberPassword>
<openSsh>1</openSsh>
<sec>${oracleSec}</sec>
</CONNECTION>

<CONNECTION>
<connectionName>TiDB Cluster</connectionName>
<host>10.3.4.5</host>
<port>4000</port>
<dbType>TIDB</dbType>
<rememberPassword>0</rememberPassword>
<sec>${tidbSec}</sec>
</CONNECTION>

<CONNECTION>
<connectionName>Redis Cache</connectionName>
<host>10.4.5.6</host>
<port>6379</port>
<dbType>REDIS</dbType>
<rememberPassword>1</rememberPassword>
<sec>${redisSec}</sec>
</CONNECTION>

<CONNECTION>
<connectionName>Kingbase &amp; openGauss</connectionName>
<host>10.5.6.7</host>
<port>54321</port>
<userName>SYSTEM</userName>
<dbType>KING_BASE</dbType>
</CONNECTION>

<CONNECTION>
<connectionName>Unsupported DB2</connectionName>
<host>10.9.9.9</host>
<port>50000</port>
<dbType>DB2</dbType>
</CONNECTION>

<GROUP id="g1" pid="0" name="生产环境" sort="1">
  <CONNECTION_REF>Oracle Prod</CONNECTION_REF>
  <GROUP id="g2" pid="g1" name="信创 &amp; 达梦" sort="0">
    <CONNECTION_REF>核心 &amp; 达梦</CONNECTION_REF>
  </GROUP>
</GROUP>
<GROUP id="g3" pid="0" name="缓存">
  <SUB_GROUP id="g4" pid="g3" name="Redis">
    <CONNECTION_REF>Redis Cache</CONNECTION_REF>
  </SUB_GROUP>
</GROUP>
</CONNECTIONS>`;

    const result = await parseSqlarkImport({ format: "sqlark-import", xmlContent: xml });

    expect(result.version).toBe("2.0");
    expect(result.connections).toHaveLength(5);
    expect(result.skippedCount).toBe(1);
    expect(result.passwordCount).toBe(3);

    const [dm, oracle, tidb, redis, kingbase] = result.connections;
    expect(dm).toMatchObject({
      name: "核心 & 达梦",
      db_type: "dameng",
      driver_profile: "dm",
      host: "10.1.2.3",
      port: 5236,
      username: "SYSDBA",
      password: "dm-secret!",
      color: "#ff5500",
      ssl: true,
      keepalive_interval_secs: 180,
    });
    expect(dm!.transport_layers).toHaveLength(1);
    expect(dm!.transport_layers![0]).toMatchObject({
      type: "ssh",
      enabled: true,
      host: "bastion.internal",
      port: 2222,
      user: "ops",
      password: "ssh-pass",
      auth_method: "password",
    });

    expect(oracle).toMatchObject({
      name: "Oracle Prod",
      db_type: "oracle",
      username: "app_user",
      password: "ora-secret",
      database: "ORCLPDB1",
      oracle_connection_type: "service_name",
    });
    expect(oracle!.transport_layers![0]).toMatchObject({
      type: "ssh",
      host: "jump.internal",
      port: 22,
      user: "deploy",
      auth_method: "key",
      key_path: "/home/me/.ssh/id_ed25519",
      key_passphrase: "key-phrase",
    });

    expect(tidb).toMatchObject({
      name: "TiDB Cluster",
      db_type: "mysql",
      driver_profile: "tidb",
      username: "tidb_admin",
      password: "",
      database: "analytics",
    });

    expect(redis).toMatchObject({
      name: "Redis Cache",
      db_type: "redis",
      username: "default",
      password: "redis-auth",
      database: "3",
    });

    expect(kingbase).toMatchObject({
      name: "Kingbase & openGauss",
      db_type: "kingbase",
      username: "SYSTEM",
      password: "",
    });

    const layout = result.layout!;
    expect(layout.groups.map((g) => g.name)).toEqual(["生产环境", "信创 & 达梦", "缓存", "Redis"]);
    // Standalone connections stay at the root.
    expect(layout.order).toContainEqual({ type: "connection", id: tidb!.id });
    expect(layout.order).toContainEqual({ type: "connection", id: kingbase!.id });
  });

  it("imports legacy SQLark XML without <sec>, decrypting salted passwords and <GROUPS>", async () => {
    const legacyDetail = {
      dbType: "POSTGRESQL",
      host: "192.168.10.20",
      port: 5432,
      user: "pgadmin",
      database: "orders",
      salt: SALT,
      password: encryptPassword("legacy-pw", SALT),
      rememberPassword: true,
    };

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CONNECTIONS>
  <CONNECTION>
    <connectionName>Legacy PG</connectionName>
    <host>192.168.10.20</host>
    <port>5432</port>
    <userName>pgadmin</userName>
    <dbType>POSTGRESQL</dbType>
    <connectionDetail>${encryptXmlDetail(legacyDetail)}</connectionDetail>
  </CONNECTION>
  <GROUPS>
    <GROUP>
      <groupName>测试库</groupName>
      <cName>Legacy PG</cName>
    </GROUP>
  </GROUPS>
</CONNECTIONS>`;

    const result = await parseSqlarkXmlImport(xml);
    expect(result.connections).toHaveLength(1);
    expect(result.passwordCount).toBe(1);
    expect(result.connections[0]).toMatchObject({
      name: "Legacy PG",
      db_type: "postgres",
      host: "192.168.10.20",
      port: 5432,
      username: "pgadmin",
      password: "legacy-pw",
      database: "orders",
    });
    expect(result.layout?.groups.map((g) => g.name)).toEqual(["测试库"]);
  });

  it("falls back gracefully when <sec> is corrupted or uses an unknown seal version", async () => {
    const xml = `<CONNECTIONS version="2.0">
  <CONNECTION>
    <connectionName>Broken Sec</connectionName>
    <host>127.0.0.1</host>
    <port>3306</port>
    <dbType>MYSQL</dbType>
    <sec>exp:v1:k:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA</sec>
  </CONNECTION>
</CONNECTIONS>`;

    const result = await parseSqlarkXmlImport(xml);
    expect(result.connections).toHaveLength(1);
    expect(result.passwordCount).toBe(0);
    expect(result.connections[0]).toMatchObject({
      name: "Broken Sec",
      db_type: "mysql",
      host: "127.0.0.1",
      port: 3306,
      username: "root",
      password: "",
    });
  });

  it("distinguishes SQLark XML from Navicat NCX XML and rejects malformed/empty XML", async () => {
    const sqlarkXml = `<CONNECTIONS version="2.0"><CONNECTION><connectionName>A</connectionName><dbType>DM8</dbType><host>127.0.0.1</host></CONNECTION></CONNECTIONS>`;
    const navicatXml = `<?xml version="1.0" encoding="UTF-8"?><Connections Ver="1.1"><Connection ConnectionName="NavicatMySQL" ConnType="MYSQL" Host="127.0.0.1" Port="3306" UserName="root"/></Connections>`;

    expect(isSqlarkXmlDocument(sqlarkXml)).toBe(true);
    expect(isSqlarkXmlDocument(navicatXml)).toBe(false);
    expect(isSqlarkXmlDocument("<not-xml")).toBe(false);

    await expect(parseSqlarkXmlImport("<CONNECTIONS><CONNECTION>")).rejects.toThrow("Invalid SQLark XML file");
    await expect(parseSqlarkXmlImport("<OTHER/>")).rejects.toThrow("<CONNECTIONS> root element is missing");
    await expect(parseSqlarkXmlImport('<CONNECTIONS version="2.0"></CONNECTIONS>')).rejects.toThrow("contains no database connections");
  });

  it("skips XML connections whose SSH tunnel is enabled with missing, incomplete, or unreadable details while importing SSH-disabled connections", async () => {
    const partialSshDetail = encryptXmlDetail({ sshHost: "bastion.internal", sshPort: 2222 });
    const xml = `<?xml version="1.0" standalone="yes"?>
<CONNECTIONS version="2.0">
  <CONNECTION>
    <connectionName>XML Missing SSH</connectionName>
    <host>10.20.0.1</host>
    <port>5236</port>
    <userName>SYSDBA</userName>
    <dbType>DM8</dbType>
    <openSsh>1</openSsh>
  </CONNECTION>
  <CONNECTION>
    <connectionName>XML Incomplete SSH</connectionName>
    <host>10.20.0.2</host>
    <port>3306</port>
    <userName>root</userName>
    <dbType>MYSQL</dbType>
    <openSsh>1</openSsh>
    <sshDetail>${partialSshDetail}</sshDetail>
  </CONNECTION>
  <CONNECTION>
    <connectionName>XML Unreadable SSH Detail</connectionName>
    <host>10.20.0.3</host>
    <port>5432</port>
    <userName>postgres</userName>
    <dbType>POSTGRESQL</dbType>
    <openSsh>1</openSsh>
    <sshDetail>not-valid-ciphertext-or-json</sshDetail>
  </CONNECTION>
  <CONNECTION>
    <connectionName>XML Unreadable Sec SSH</connectionName>
    <host>10.20.0.4</host>
    <port>1521</port>
    <dbType>ORACLE</dbType>
    <openSsh>1</openSsh>
    <sshDetail>${partialSshDetail}</sshDetail>
    <sec>exp:v1:k:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA</sec>
  </CONNECTION>
  <CONNECTION>
    <connectionName>XML Direct SSH Off</connectionName>
    <host>10.20.0.5</host>
    <port>3306</port>
    <userName>root</userName>
    <dbType>MYSQL</dbType>
    <openSsh>0</openSsh>
  </CONNECTION>
</CONNECTIONS>`;

    const result = await parseSqlarkXmlImport(xml);
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]).toMatchObject({
      name: "XML Direct SSH Off",
      db_type: "mysql",
      host: "10.20.0.5",
      transport_layers: [],
    });
    expect(result.skippedCount).toBe(0);
    expect(result.skippedSshConnections).toEqual([
      { name: "XML Missing SSH", reason: "missing" },
      { name: "XML Incomplete SSH", reason: "incomplete" },
      { name: "XML Unreadable SSH Detail", reason: "unreadable" },
      { name: "XML Unreadable Sec SSH", reason: "unreadable" },
    ]);
  });
});

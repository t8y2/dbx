import type { ConnectionConfig, DatabaseType, SidebarLayout, SshTunnelConfig } from "@/types/database";
import type { ConnectionConfigBundle } from "@/lib/connection/connectionConfigTransfer";
import { uuid } from "@/lib/common/utils";
import { buildSidebarLayoutFromFolderPaths } from "@/lib/sidebar/sidebarLayout";
import { DEFAULT_QUERY_TIMEOUT_SECS } from "@/lib/connection/timeoutLimits";

/**
 * SQLark (https://www.sqlark.com) connection & configuration import support.
 *
 * SQLark offers two export formats:
 * 1. "导出配置" (`.zip`): holds `sqlark_setting.bak`, one base64 line per row of
 *    SQLark's internal H2 database, each line being an AES-256-ECB/PKCS5
 *    encrypted `INSERT INTO ... VALUES (...)` statement. Connection passwords
 *    are encrypted a second time with a per-connection 16-char `salt` stored
 *    in the row itself: AES-128-CBC, key = salt, iv = reversed salt.
 * 2. "导出连接" / "批量导出连接" (`.xml`, e.g. `connection-server.xml`):
 *    a `<CONNECTIONS version="2.0">` XML document with `<CONNECTION>` entries
 *    and nested `<GROUP>` / `<SUB_GROUP>` trees referencing connections via
 *    `<CONNECTION_REF>`. Detail blobs (`connectionDetail`, `sshDetail`,
 *    `sslDetail`, `superAttr`) are AES-128-CBC encrypted with SQLark's fixed
 *    XML key (`XML_DETAIL_AES_KEY`, iv = reversed key). Starting in SQLark 4.5,
 *    credentials (`userName`, revealed `connectionDetail`, revealed `sshDetail`)
 *    are sealed in `<sec>exp:v1:k:...</sec>` using AES-256-GCM with AAD
 *    `SQLARK-EXPORT-V1` and a fixed key derived via HKDF-SHA256.
 */
const BACKUP_AES_KEY = "0123456789abcdef0123456789abcdef";
const XML_DETAIL_AES_KEY = "fudih4xp113znwp7";
const XML_EXPORT_SEAL_PREFIX = "exp:v1:k:";
const XML_EXPORT_SEAL_AAD = "SQLARK-EXPORT-V1";
const XML_EXPORT_SEAL_KEY_HEX = "4dee06710b992e027dc2dccdab8f5c59bafb9dd51e49b8cc2ea9318b69110ccc";
const SQLARK_SUPPORTED_MAJOR = 4;
/** Refuse pathological archives instead of inflating them into an unbounded parse. */
const MAX_BACKUP_BYTES = 128 * 1024 * 1024;

type PartialConnection = Omit<ConnectionConfig, "id">;

type Profile = { dbType: DatabaseType; profile: string; label: string; port: number; user: string };

/** SQLark `DB_TYPE` / `<dbType>` values. */
const typeMap: Record<string, Profile> = {
  DM: { dbType: "dameng", profile: "dm", label: "达梦 Dameng", port: 5236, user: "SYSDBA" },
  DM7: { dbType: "dameng", profile: "dm", label: "达梦 Dameng", port: 5236, user: "SYSDBA" },
  DM8: { dbType: "dameng", profile: "dm", label: "达梦 Dameng", port: 5236, user: "SYSDBA" },
  DAMENG: { dbType: "dameng", profile: "dm", label: "达梦 Dameng", port: 5236, user: "SYSDBA" },
  MYSQL: { dbType: "mysql", profile: "mysql", label: "MySQL", port: 3306, user: "root" },
  MARIADB: { dbType: "mysql", profile: "mariadb", label: "MariaDB", port: 3306, user: "root" },
  TIDB: { dbType: "mysql", profile: "tidb", label: "TiDB", port: 4000, user: "root" },
  ORACLE: { dbType: "oracle", profile: "oracle", label: "Oracle", port: 1521, user: "system" },
  POSTGRESQL: { dbType: "postgres", profile: "postgres", label: "PostgreSQL", port: 5432, user: "postgres" },
  POSTGRES: { dbType: "postgres", profile: "postgres", label: "PostgreSQL", port: 5432, user: "postgres" },
  SQLSERVER: { dbType: "sqlserver", profile: "sqlserver", label: "SQL Server", port: 1433, user: "sa" },
  MONGODB: { dbType: "mongodb", profile: "mongodb", label: "MongoDB", port: 27017, user: "" },
  REDIS: { dbType: "redis", profile: "redis", label: "Redis", port: 6379, user: "" },
  OCEANBASE_MYSQL: { dbType: "mysql", profile: "oceanbase", label: "OceanBase", port: 2883, user: "root" },
  OCEANBASE_MYSQL_MODE: { dbType: "mysql", profile: "oceanbase", label: "OceanBase", port: 2883, user: "root" },
  OCEANBASE_ORACLE: { dbType: "oceanbase-oracle", profile: "oceanbase-oracle", label: "OceanBase Oracle Mode", port: 2883, user: "root" },
  KINGBASE: { dbType: "kingbase", profile: "kingbase", label: "KingbaseES", port: 54321, user: "SYSTEM" },
  KING_BASE: { dbType: "kingbase", profile: "kingbase", label: "KingbaseES", port: 54321, user: "SYSTEM" },
  KINGBASEES: { dbType: "kingbase", profile: "kingbase", label: "KingbaseES", port: 54321, user: "SYSTEM" },
  GAUSSDB: { dbType: "gaussdb", profile: "gaussdb", label: "GaussDB", port: 8000, user: "root" },
  HWOPENGAUSS: { dbType: "opengauss", profile: "opengauss", label: "openGauss", port: 5432, user: "omm" },
  OPENGAUSS: { dbType: "opengauss", profile: "opengauss", label: "openGauss", port: 5432, user: "omm" },
  GBASE_A: { dbType: "gbase", profile: "gbase", label: "南大通用 GBase", port: 5258, user: "root" },
  GBASE: { dbType: "gbase", profile: "gbase", label: "南大通用 GBase", port: 5258, user: "root" },
  OSCAR: { dbType: "oscar", profile: "oscar", label: "神通 OSCAR", port: 2003, user: "SYSDBA" },
  SQLITE: { dbType: "sqlite", profile: "sqlite", label: "SQLite", port: 0, user: "" },
};

export type SqlarkImportPayload = { format: "sqlark-import"; zipBase64: string } | { format: "sqlark-import"; xmlContent: string };

export type SqlarkSshSkipReason = "missing" | "incomplete" | "unreadable";

export type SqlarkSkippedSshConnection = {
  name: string;
  reason: SqlarkSshSkipReason;
};

export type SqlarkImportResult = ConnectionConfigBundle & {
  /** How many imported connections carry a recovered password. */
  passwordCount: number;
  /** Connections that were present but of an unsupported/unknown database type. */
  skippedCount: number;
  /** Connections that enabled SSH in SQLark but were skipped because SSH details were missing, incomplete, or unreadable. */
  skippedSshConnections: SqlarkSkippedSshConnection[];
  /** `-- VERSION:` from the backup header or `version` attribute from XML, for diagnostics. */
  version: string;
};

export function isSqlarkImportPayload(value: unknown): value is SqlarkImportPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as { format?: unknown; zipBase64?: unknown; xmlContent?: unknown };
  if (payload.format !== "sqlark-import") return false;
  return (typeof payload.zipBase64 === "string" && payload.zipBase64.length > 0) || (typeof payload.xmlContent === "string" && payload.xmlContent.trim().length > 0);
}

// ---------------------------------------------------------------------------
// ZIP reading
// ---------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

async function readZipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  if (eocd < 0) throw new Error("sqlark_invalid_zip");

  const entryCount = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  const { inflateRaw } = await import("pako");
  const entries = new Map<string, Uint8Array>();

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > view.byteLength || view.getUint32(cursor, true) !== CENTRAL_HEADER_SIGNATURE) break;
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder().decode(nameBytes);
    cursor += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/") || localOffset + 30 > view.byteLength) continue;
    if (view.getUint32(localOffset, true) !== LOCAL_HEADER_SIGNATURE) continue;
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) continue;
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      entries.set(name, raw);
    } else if (method === 8) {
      entries.set(name, inflateRaw(raw));
    }
  }
  return entries;
}

function findEndOfCentralDirectory(view: DataView): number {
  const minOffset = Math.max(0, view.byteLength - 0xffff - 22);
  for (let offset = view.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

function entryBySuffix(entries: Map<string, Uint8Array>, suffix: string): Uint8Array | undefined {
  for (const [name, data] of entries) {
    if (name === suffix || name.endsWith(`/${suffix}`)) return data;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Crypto
// ---------------------------------------------------------------------------

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < hex.length; index += 2) {
    bytes[index / 2] = Number.parseInt(hex.slice(index, index + 2), 16);
  }
  return bytes;
}

let aesModule: Promise<typeof import("@noble/ciphers/aes.js")> | undefined;

/** One reusable AES-256-ECB decryptor; noble applies and validates PKCS#5 padding. */
async function createBackupDecryptor(): Promise<(line: string) => string> {
  const { ecb } = await (aesModule ??= import("@noble/ciphers/aes.js"));
  const cipher = ecb(new TextEncoder().encode(BACKUP_AES_KEY));
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return (line: string) => decoder.decode(cipher.decrypt(base64ToBytes(line)));
}

async function decryptAes128CbcBase64(encrypted: string, keyText: string): Promise<string> {
  if (!encrypted || !keyText) return "";
  let key: Uint8Array;
  let iv: Uint8Array;
  try {
    key = new TextEncoder().encode(keyText);
    iv = new TextEncoder().encode(Array.from(keyText).reverse().join(""));
  } catch {
    return "";
  }
  if (key.length !== 16 || iv.length !== 16) return "";

  let data: Uint8Array;
  try {
    data = base64ToBytes(encrypted);
  } catch {
    return "";
  }
  if (data.length === 0 || data.length % 16 !== 0) return "";

  try {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const cryptoKey = await subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "AES-CBC" }, false, ["decrypt"]);
      const plain = await subtle.decrypt({ name: "AES-CBC", iv: iv as Uint8Array<ArrayBuffer> }, cryptoKey, data as Uint8Array<ArrayBuffer>);
      return new TextDecoder().decode(plain);
    }
    const { cbc } = await (aesModule ??= import("@noble/ciphers/aes.js"));
    return new TextDecoder().decode(cbc(key, iv).decrypt(data));
  } catch {
    return "";
  }
}

async function decryptConnectionPassword(encrypted: string, salt: string): Promise<string> {
  // A password that cannot be decrypted stays empty, so the user is prompted
  // for it on first connect instead of importing a wrong secret.
  return decryptAes128CbcBase64(encrypted, salt);
}

/**
 * Decrypts SQLark 4.5+ `<sec>exp:v1:k:...</sec>` blocks sealed by ExportCodec
 * (AES-256-GCM with 12-byte nonce prefix, 128-bit tag, AAD = `SQLARK-EXPORT-V1`).
 */
async function unsealXmlExportPayload(sealed: string): Promise<Record<string, unknown> | null> {
  const trimmed = sealed.trim();
  if (!trimmed.startsWith(XML_EXPORT_SEAL_PREFIX)) return null;

  let raw: Uint8Array;
  try {
    raw = base64ToBytes(trimmed.slice(XML_EXPORT_SEAL_PREFIX.length));
  } catch {
    return null;
  }
  if (raw.byteLength < 12 + 16) return null;

  const key = hexToBytes(XML_EXPORT_SEAL_KEY_HEX);
  const iv = raw.subarray(0, 12);
  const ciphertextWithTag = raw.subarray(12);
  const aad = new TextEncoder().encode(XML_EXPORT_SEAL_AAD);

  try {
    let plaintextBytes: Uint8Array;
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const cryptoKey = await subtle.importKey("raw", key as Uint8Array<ArrayBuffer>, { name: "AES-GCM" }, false, ["decrypt"]);
      const plain = await subtle.decrypt({ name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: aad as Uint8Array<ArrayBuffer>, tagLength: 128 }, cryptoKey, ciphertextWithTag as Uint8Array<ArrayBuffer>);
      plaintextBytes = new Uint8Array(plain);
    } else {
      const { gcm } = await (aesModule ??= import("@noble/ciphers/aes.js"));
      plaintextBytes = gcm(key, iv, aad).decrypt(ciphertextWithTag);
    }
    const text = new TextDecoder("utf-8", { fatal: false }).decode(plaintextBytes);
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function decryptXmlDetailField(raw: string): Promise<{ data: Record<string, unknown>; unreadable: boolean }> {
  const trimmed = raw.trim();
  if (!trimmed) return { data: {}, unreadable: false };
  if (trimmed.startsWith("{")) {
    const parsed = tryParseJsonObject(trimmed);
    return parsed ? { data: parsed, unreadable: false } : { data: {}, unreadable: true };
  }
  const decrypted = await decryptAes128CbcBase64(trimmed, XML_DETAIL_AES_KEY);
  const parsed = decrypted ? tryParseJsonObject(decrypted) : null;
  return parsed ? { data: parsed, unreadable: false } : { data: {}, unreadable: true };
}

function isSealedCredentialToken(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("lf:v1:") || trimmed.startsWith("exp:v1:");
}

// ---------------------------------------------------------------------------
// SQL statement parsing
// ---------------------------------------------------------------------------

const INSERT_STATEMENT = /^\s*INSERT\s+INTO\s+([A-Za-z0-9_."$]+)\s*\(([^)]*)\)\s*VALUES\s*\(([\s\S]*)\)\s*;?\s*$/i;

type SqlRow = Record<string, string | null>;

function splitSqlValues(input: string): (string | null)[] {
  const values: (string | null)[] = [];
  let index = 0;
  const length = input.length;

  while (index < length) {
    while (index < length && /\s/.test(input.charAt(index))) index += 1;
    if (index >= length) break;

    if (input.charAt(index) === "'") {
      index += 1;
      let text = "";
      while (index < length) {
        const char = input.charAt(index);
        if (char === "'") {
          if (input.charAt(index + 1) === "'") {
            text += "'";
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        text += char;
        index += 1;
      }
      values.push(text);
    } else {
      const start = index;
      while (index < length && input.charAt(index) !== ",") index += 1;
      const raw = input.slice(start, index).trim();
      values.push(/^null$/i.test(raw) ? null : raw);
    }

    while (index < length && /\s/.test(input.charAt(index))) index += 1;
    if (input.charAt(index) === ",") {
      index += 1;
      continue;
    }
    break;
  }
  return values;
}

function parseInsertStatement(statement: string): { table: string; row: SqlRow } | null {
  const match = INSERT_STATEMENT.exec(statement);
  if (!match) return null;

  const table = (match[1].split(".").pop() ?? "").replace(/"/g, "").toUpperCase();
  const columns = match[2]
    .split(",")
    .map((column) => column.trim().replace(/"/g, "").toUpperCase())
    .filter((column) => column.length > 0);
  const values = splitSqlValues(match[3]);
  // A statement whose arity does not line up is a format change, not a row we
  // can safely guess at.
  if (columns.length === 0 || values.length !== columns.length) return null;

  const row: SqlRow = {};
  for (let index = 0; index < columns.length; index += 1) row[columns[index]] = values[index] ?? null;
  return { table, row };
}

function rowText(row: SqlRow, ...keys: string[]): string {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}

function parseDetailJson(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function detailString(detail: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = detail[key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number") return String(value);
  }
  return "";
}

function detailNumber(detail: Record<string, unknown>, key: string): number | undefined {
  const value = detail[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function detailFlag(detail: Record<string, unknown>, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = detail[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value === 1;
    if (typeof value === "string") return /^(1|true|yes|y|on)$/i.test(value.trim());
  }
  return false;
}

function inferProfile(dbType: string): Profile | null {
  const key = dbType
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (!key) return null;
  if (typeMap[key]) return typeMap[key];
  for (const [needle, profile] of Object.entries(typeMap)) {
    if (needle.length >= 3 ? key.includes(needle) : key.startsWith(needle)) return profile;
  }
  return null;
}

function normalizePort(value: string, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

function detailRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") return parseDetailJson(value);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function truthyFlag(value: string): boolean {
  return /^(1|true|yes|y|on)$/i.test(value.trim());
}

async function resolveSqlarkSecret(rawValue: string, salt: string, allowPlaintextWhenUnsalted: boolean): Promise<string> {
  if (!rawValue) return "";
  if (isSealedCredentialToken(rawValue)) return "";
  if (salt) return decryptConnectionPassword(rawValue, salt);
  return allowPlaintextWhenUnsalted ? rawValue : "";
}

type SqlarkSshParseResult = { status: "disabled" } | { status: "ok"; tunnel: { type: "ssh" } & SshTunnelConfig } | { status: "skipped"; reason: SqlarkSshSkipReason };

async function parseSqlarkSshTunnel(options: { detail: Record<string, unknown>; sshOverride: Record<string, unknown>; openSshRaw: string; sshDetailUnreadable: boolean; allowPlaintextWhenUnsalted: boolean }): Promise<SqlarkSshParseResult> {
  const { detail, sshOverride, openSshRaw, sshDetailUnreadable, allowPlaintextWhenUnsalted } = options;
  const enabled = openSshRaw ? truthyFlag(openSshRaw) : detailFlag(detail, "sshOpen", "openSsh");
  if (!enabled) return { status: "disabled" };

  const rawDetailSsh = detail.sshConnModel;
  const detailSshUnreadable =
    (typeof rawDetailSsh === "string" && rawDetailSsh.trim().length > 0 && tryParseJsonObject(rawDetailSsh) === null) || (rawDetailSsh !== undefined && rawDetailSsh !== null && typeof rawDetailSsh !== "string" && (typeof rawDetailSsh !== "object" || Array.isArray(rawDetailSsh)));

  const sshModel: Record<string, unknown> = {
    ...detailRecord(rawDetailSsh),
    ...sshOverride,
  };
  const hasAnySshField = Object.keys(sshModel).length > 0;
  if (!hasAnySshField) {
    return { status: "skipped", reason: sshDetailUnreadable || detailSshUnreadable ? "unreadable" : "missing" };
  }

  const host = detailString(sshModel, "sshHost", "host").trim();
  const user = detailString(sshModel, "sshUser", "user", "username").trim();
  if (!host || !user) {
    return { status: "skipped", reason: sshDetailUnreadable || detailSshUnreadable ? "unreadable" : "incomplete" };
  }

  const port = normalizePort(detailString(sshModel, "sshPort", "port"), 22);
  const authWay = detailString(sshModel, "authWay").toLowerCase();
  const keyPath = detailString(sshModel, "privateKeyPath", "keyPath");
  const usesKey = authWay === "publickey" || (authWay === "passwordandpublickey" && Boolean(keyPath)) || (!authWay && Boolean(keyPath));
  const sshSalt = detailString(sshModel, "salt");
  const savePassword = !("savePassword" in sshModel) || detailFlag(sshModel, "savePassword");
  const savePassphrase = !("savePassphrase" in sshModel) || detailFlag(sshModel, "savePassphrase");

  const password = !usesKey && savePassword ? await resolveSqlarkSecret(detailString(sshModel, "sshPassword", "password"), sshSalt, allowPlaintextWhenUnsalted) : "";
  const keyPassphrase = usesKey && savePassphrase ? await resolveSqlarkSecret(detailString(sshModel, "passphrase"), sshSalt, allowPlaintextWhenUnsalted) : "";

  return {
    status: "ok",
    tunnel: {
      type: "ssh",
      id: uuid(),
      enabled: true,
      host,
      port,
      user,
      password,
      key_path: usesKey ? keyPath : "",
      key_passphrase: keyPassphrase,
      auth_method: usesKey ? "key" : "password",
    },
  };
}

function resolveDatabaseAndOracleType(profile: Profile, detail: Record<string, unknown>): { database?: string; oracleConnectionType?: "service_name" | "sid" } {
  if (profile.dbType === "oracle") {
    const serviceName = detailString(detail, "serviceName");
    if (serviceName) return { database: serviceName, oracleConnectionType: "service_name" };
    const sid = detailString(detail, "sid");
    if (sid) return { database: sid, oracleConnectionType: "sid" };
  }
  if (profile.dbType === "redis") {
    const dbIndex = detailString(detail, "databaseIndex", "database");
    return { database: dbIndex || undefined };
  }
  const database = detailString(detail, "database", "dbName", "defaultSchema");
  return { database: database || undefined };
}

// ---------------------------------------------------------------------------
// Group tree
// ---------------------------------------------------------------------------

type GroupNode = { id: string; parentId: string; name: string; sort: number };

function groupPaths(groups: Map<string, GroupNode>): Map<string, string> {
  const paths = new Map<string, string>();
  for (const id of groups.keys()) {
    const segments: string[] = [];
    const seen = new Set<string>();
    let current: GroupNode | undefined = groups.get(id);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.name) segments.unshift(current.name);
      current = current.parentId && current.parentId !== "0" ? groups.get(current.parentId) : undefined;
    }
    if (segments.length > 0) paths.set(id, segments.join("/"));
  }
  return paths;
}

// ---------------------------------------------------------------------------
// XML parsing (connection-server.xml / connectionInfo.xml)
// ---------------------------------------------------------------------------

type XmlNode = {
  tag: string;
  attributes: Record<string, string>;
  text: string;
  children: XmlNode[];
};

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseXmlAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(raw)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function parseXmlDocument(xml: string): XmlNode {
  const input = xml.replace(/^\uFEFF/, "");
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let cursor = 0;
  const length = input.length;

  while (cursor < length) {
    const nextTag = input.indexOf("<", cursor);
    if (nextTag < 0) {
      if (stack.length > 0) stack[stack.length - 1]!.text += decodeXmlEntities(input.slice(cursor));
      break;
    }

    if (nextTag > cursor && stack.length > 0) {
      stack[stack.length - 1]!.text += decodeXmlEntities(input.slice(cursor, nextTag));
    }

    if (input.startsWith("<!--", nextTag)) {
      const end = input.indexOf("-->", nextTag + 4);
      if (end < 0) throw new Error("Invalid SQLark XML file");
      cursor = end + 3;
      continue;
    }
    if (input.startsWith("<![CDATA[", nextTag)) {
      const end = input.indexOf("]]>", nextTag + 9);
      if (end < 0) throw new Error("Invalid SQLark XML file");
      if (stack.length > 0) stack[stack.length - 1]!.text += input.slice(nextTag + 9, end);
      cursor = end + 3;
      continue;
    }
    if (input.startsWith("<?", nextTag)) {
      const end = input.indexOf("?>", nextTag + 2);
      if (end < 0) throw new Error("Invalid SQLark XML file");
      cursor = end + 2;
      continue;
    }
    if (input.startsWith("<!", nextTag)) {
      const end = input.indexOf(">", nextTag + 2);
      if (end < 0) throw new Error("Invalid SQLark XML file");
      cursor = end + 1;
      continue;
    }

    if (input.startsWith("</", nextTag)) {
      const end = input.indexOf(">", nextTag + 2);
      if (end < 0) throw new Error("Invalid SQLark XML file");
      const closeTag = input.slice(nextTag + 2, end).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeTag) throw new Error("Invalid SQLark XML file");
      cursor = end + 1;
      continue;
    }

    // Find tag end outside quoted attribute values.
    let end = nextTag + 1;
    let quote: string | null = null;
    while (end < length) {
      const ch = input.charAt(end);
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      end += 1;
    }
    if (end >= length) throw new Error("Invalid SQLark XML file");

    let header = input.slice(nextTag + 1, end).trim();
    const selfClosing = header.endsWith("/");
    if (selfClosing) header = header.slice(0, -1).trim();

    const spaceIdx = header.search(/\s/);
    const tag = spaceIdx < 0 ? header : header.slice(0, spaceIdx);
    if (!tag) throw new Error("Invalid SQLark XML file");
    const attrRaw = spaceIdx < 0 ? "" : header.slice(spaceIdx + 1);

    const node: XmlNode = {
      tag,
      attributes: attrRaw ? parseXmlAttributes(attrRaw) : {},
      text: "",
      children: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else if (!root) {
      root = node;
    }
    if (!selfClosing) stack.push(node);
    cursor = end + 1;
  }

  if (!root || stack.length > 0) throw new Error("Invalid SQLark XML file");
  return root;
}

function xmlChildElements(node: XmlNode, tagName: string): XmlNode[] {
  const target = tagName.toUpperCase();
  return node.children.filter((child) => child.tag.toUpperCase() === target);
}

const SQLARK_XML_CHILD_MARKERS = new Set(["connectionName", "dbType", "connectionDetail", "sec"]);

/**
 * Distinguishes SQLark's `connection-server.xml` (`<CONNECTIONS><CONNECTION><connectionName>...`)
 * from Navicat `.ncx` (`<Connections><Connection ConnectionName="..." .../>`), which stores
 * connection fields as XML attributes instead of SQLark's child elements.
 */
export function isSqlarkXmlDocument(xml: string): boolean {
  if (!xml || !xml.trimStart().startsWith("<")) return false;
  try {
    const root = parseXmlDocument(xml);
    if (root.tag.toUpperCase() !== "CONNECTIONS") return false;
    const connections = xmlChildElements(root, "CONNECTION");
    if (connections.length === 0) return false;
    return connections.some((conn) => conn.children.some((child) => SQLARK_XML_CHILD_MARKERS.has(child.tag)));
  } catch {
    return false;
  }
}

function extractXmlGroupPaths(root: XmlNode): Map<string, string> {
  const connectionNameToPath = new Map<string, string>();
  const topGroups = xmlChildElements(root, "GROUP");

  // Support both nested `<GROUP><GROUP>` / `<GROUP><SUB_GROUP>` (SQLark 4.x/4.5)
  // and flat `<GROUP id="..." pid="..." name="...">` lists.
  const flatMeta = new Map<string, { id: string; parentId: string; name: string }>();
  for (const group of topGroups) {
    const id = group.attributes.id?.trim() ?? "";
    const name = group.attributes.name?.trim() ?? "";
    const parentId = group.attributes.pid?.trim() ?? "";
    if (id && name) flatMeta.set(id, { id, parentId, name });
  }

  const resolveFlatPrefix = (group: XmlNode): string[] => {
    const parentId = group.attributes.pid?.trim() ?? "";
    if (!parentId || parentId === "0" || parentId.toUpperCase() === "ROOT") return [];
    const segments: string[] = [];
    const seen = new Set<string>();
    const selfId = group.attributes.id?.trim() ?? "";
    if (selfId) seen.add(selfId);
    let current = flatMeta.get(parentId);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.name) segments.unshift(current.name);
      current = current.parentId && current.parentId !== "0" && current.parentId.toUpperCase() !== "ROOT" ? flatMeta.get(current.parentId) : undefined;
    }
    return segments;
  };

  const walkGroup = (node: XmlNode, ancestorSegments: string[]) => {
    const name = node.attributes.name?.trim() ?? "";
    const segments = name ? [...ancestorSegments, name] : ancestorSegments;
    const path = segments.join("/");
    if (path) {
      for (const ref of xmlChildElements(node, "CONNECTION_REF")) {
        const connectionName = ref.text.trim();
        if (connectionName && !connectionNameToPath.has(connectionName)) {
          connectionNameToPath.set(connectionName, path);
        }
      }
    }
    for (const child of node.children) {
      const upper = child.tag.toUpperCase();
      if (upper === "GROUP" || upper === "SUB_GROUP") {
        walkGroup(child, segments);
      }
    }
  };

  for (const group of topGroups) {
    walkGroup(group, resolveFlatPrefix(group));
  }

  // Legacy `<GROUPS><GROUP><groupName>...</groupName><cName>...</cName></GROUP></GROUPS>`.
  for (const groupsContainer of xmlChildElements(root, "GROUPS")) {
    for (const group of xmlChildElements(groupsContainer, "GROUP")) {
      const groupName = xmlChildElements(group, "groupName")[0]?.text.trim() ?? "";
      if (!groupName) continue;
      for (const connRef of xmlChildElements(group, "cName")) {
        const connectionName = connRef.text.trim();
        if (connectionName && !connectionNameToPath.has(connectionName)) {
          connectionNameToPath.set(connectionName, groupName);
        }
      }
    }
  }

  return connectionNameToPath;
}

export async function parseSqlarkXmlImport(xmlContent: string): Promise<SqlarkImportResult> {
  if (xmlContent.length > MAX_BACKUP_BYTES) throw new Error("SQLark XML file is too large to import");
  const root = parseXmlDocument(xmlContent);
  if (root.tag.toUpperCase() !== "CONNECTIONS") {
    throw new Error("Not a SQLark connection export XML (<CONNECTIONS> root element is missing)");
  }

  const version = (root.attributes.version ?? "").trim();
  const connectionElements = xmlChildElements(root, "CONNECTION");
  if (connectionElements.length === 0) {
    throw new Error("The SQLark XML export contains no database connections");
  }

  const groupPathByName = extractXmlGroupPaths(root);
  const configs: ConnectionConfig[] = [];
  const connectionFolderPaths = new Map<string, string>();
  const seen = new Set<string>();
  let passwordCount = 0;
  let skippedCount = 0;
  const skippedSshConnections: SqlarkSkippedSshConnection[] = [];

  for (const element of connectionElements) {
    const fields: Record<string, string> = {};
    let sealedRaw = "";
    for (const child of element.children) {
      if (child.tag === "sec") {
        sealedRaw = child.text.trim();
      } else if (child.children.length === 0) {
        fields[child.tag] = child.text.trim();
      }
    }

    const baseDetailResult = fields.connectionDetail ? await decryptXmlDetailField(fields.connectionDetail) : { data: {}, unreadable: false };
    const baseSshDetailResult = fields.sshDetail ? await decryptXmlDetailField(fields.sshDetail) : { data: {}, unreadable: false };
    const unsealed = sealedRaw ? await unsealXmlExportPayload(sealedRaw) : null;
    if (sealedRaw && !unsealed) {
      console.warn(`[SQLark Import] Could not unseal <sec> credentials for "${fields.connectionName || fields.host || "unnamed"}"; importing connection without saved credentials.`);
    }

    const sealedDetail = unsealed ? detailRecord(unsealed.connectionDetail) : {};
    const sealedSshDetail = unsealed ? detailRecord(unsealed.sshDetail) : {};
    const detail: Record<string, unknown> = { ...baseDetailResult.data, ...sealedDetail };
    const sshOverride: Record<string, unknown> = { ...baseSshDetailResult.data, ...sealedSshDetail };

    const rawType = fields.dbType || detailString(detail, "dbType");
    const profile = inferProfile(rawType);
    if (!profile) {
      skippedCount += 1;
      console.warn(`[SQLark Import] Skipped connection with unsupported type: "${fields.connectionName || ""}" (type="${rawType}")`);
      continue;
    }

    const host = fields.host || detailString(detail, "host");
    const port = normalizePort(fields.port || detailString(detail, "port"), profile.port);
    const sealedUser = unsealed && typeof unsealed.userName === "string" ? unsealed.userName.trim() : "";
    const username = sealedUser || fields.userName || detailString(detail, "user") || profile.user;
    const rawName = fields.connectionName || "";
    const name = rawName || `${host}:${port}`;

    const sshDetailUnreadable = baseSshDetailResult.unreadable || (Boolean(sealedRaw) && !unsealed) || (baseDetailResult.unreadable && Object.keys(sshOverride).length === 0);
    const sshResult = await parseSqlarkSshTunnel({
      detail,
      sshOverride,
      openSshRaw: fields.openSsh || "",
      sshDetailUnreadable,
      allowPlaintextWhenUnsalted: true,
    });
    if (sshResult.status === "skipped") {
      skippedSshConnections.push({ name, reason: sshResult.reason });
      console.warn(`[SQLark Import] Skipped connection "${name}" because SSH is enabled but SSH details are ${sshResult.reason}.`);
      continue;
    }

    const rememberPassword = fields.rememberPassword ? truthyFlag(fields.rememberPassword) : !("rememberPassword" in detail) || detailFlag(detail, "rememberPassword");
    const salt = detailString(detail, "salt");
    const rawPassword = detailString(detail, "password");
    // In SQLark 4.5+, `<sec>` carries revealed plaintext passwords (with `salt` stripped).
    // Legacy XML exports encrypt `password` with `salt` or omit `salt` for plaintext values.
    const password = rememberPassword ? await resolveSqlarkSecret(rawPassword, salt, true) : "";

    const dedupeKey = [name, profile.dbType, host, port, username].join("\u0000");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (password) passwordCount += 1;

    const keepaliveSeconds = detailFlag(detail, "keepAlive", "needKeepAlive", "keepAliveEnabled") ? (detailNumber(detail, "keepAliveInterval") ?? detailNumber(detail, "keepAliveIntervalSeconds") ?? 0) : 0;
    const { database, oracleConnectionType } = resolveDatabaseAndOracleType(profile, detail);
    const ssl = fields.openSsl ? truthyFlag(fields.openSsl) : detailFlag(detail, "sslOpen");

    const config: PartialConnection = {
      name,
      db_type: profile.dbType,
      driver_profile: profile.profile,
      driver_label: profile.label,
      url_params: "",
      host,
      port,
      username,
      password,
      database,
      color: fields.color || "",
      transport_layers: sshResult.status === "ok" ? [sshResult.tunnel] : [],
      connect_timeout_secs: 10,
      query_timeout_secs: DEFAULT_QUERY_TIMEOUT_SECS,
      keepalive_interval_secs: keepaliveSeconds,
      ssl,
      oracle_connection_type: oracleConnectionType,
      connection_string: undefined,
      jdbc_driver_class: undefined,
      jdbc_driver_paths: [],
    };

    const configWithId: ConnectionConfig = { ...config, id: uuid() };
    configs.push(configWithId);

    const groupPath = groupPathByName.get(rawName) ?? groupPathByName.get(name);
    if (groupPath) connectionFolderPaths.set(configWithId.id, groupPath);
  }

  const layout: SidebarLayout | undefined = buildSidebarLayoutFromFolderPaths(
    configs.map((config) => config.id),
    new Set(connectionFolderPaths.values()),
    connectionFolderPaths,
  );

  return { connections: configs, layout, passwordCount, skippedCount, skippedSshConnections, version };
}

// ---------------------------------------------------------------------------
// Import entry point
// ---------------------------------------------------------------------------

async function parseSqlarkZipImport(zipBase64: string): Promise<SqlarkImportResult> {
  const entries = await readZipEntries(base64ToBytes(zipBase64)).catch(() => {
    throw new Error("Invalid SQLark backup archive");
  });
  const backupEntry = entryBySuffix(entries, "sqlark_setting.bak");
  if (!backupEntry) throw new Error("Not a SQLark configuration backup (sqlark_setting.bak is missing)");
  if (backupEntry.byteLength > MAX_BACKUP_BYTES) throw new Error("SQLark backup is too large to import");

  const backupText = new TextDecoder("utf-8", { fatal: false }).decode(backupEntry);
  const lines = backupText.split(/\r?\n/);
  const versionLine = lines.find((line) => /^\s*--\s*VERSION:/i.test(line));
  if (!versionLine) throw new Error("Not a SQLark configuration backup (missing VERSION header)");
  const version = (versionLine.split(":").slice(1).join(":") ?? "").trim();
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  if (Number.isFinite(major) && major !== SQLARK_SUPPORTED_MAJOR) {
    throw new Error(`Unsupported SQLark backup version ${version} (supported: ${SQLARK_SUPPORTED_MAJOR}.x)`);
  }

  const decrypt = await createBackupDecryptor();

  const connections: SqlRow[] = [];
  const connectionDetail = new Map<string, Record<string, unknown>>();
  const groups = new Map<string, GroupNode>();
  const connectionGroupIds = new Map<string, string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("--")) continue;
    let statement: string;
    try {
      statement = decrypt(trimmed);
    } catch {
      throw new Error("Could not decrypt the SQLark backup; its version may have changed or the file is damaged");
    }
    const parsed = parseInsertStatement(statement);
    if (!parsed) continue;
    const { table, row } = parsed;

    if (table === "CONNECTION_INFO") {
      // Rows carry both the flat columns and a JSON detail blob. The detail is
      // the richer source; keep it aside keyed by connection id.
      const id = rowText(row, "ID");
      const detail = parseDetailJson(rowText(row, "CONNECTION_DETAIL"));
      if (id) connectionDetail.set(id, detail);
      connections.push(row);
    } else if (table === "CONNECT_GROUP") {
      const id = rowText(row, "ID");
      if (!id) continue;
      groups.set(id, {
        id,
        parentId: rowText(row, "PID") || "0",
        name: rowText(row, "NAME"),
        sort: Number(rowText(row, "SORT")) || 0,
      });
    } else if (table === "CONNECT_GROUP_DETAIL") {
      const groupId = rowText(row, "GROUP_ID");
      const connectionId = rowText(row, "CONNECT_ID");
      if (groupId && connectionId && !connectionGroupIds.has(connectionId)) connectionGroupIds.set(connectionId, groupId);
    }
  }

  if (connections.length === 0) {
    throw new Error("The SQLark backup contains no database connections (the export did not include the DB_CONNECTION category)");
  }

  const resolvedGroupPaths = groupPaths(groups);
  const configs: ConnectionConfig[] = [];
  const connectionFolderPaths = new Map<string, string>();
  const seen = new Set<string>();
  let passwordCount = 0;
  let skippedCount = 0;
  const skippedSshConnections: SqlarkSkippedSshConnection[] = [];

  for (const row of connections) {
    const id = rowText(row, "ID");
    const rawDetail = rowText(row, "CONNECTION_DETAIL");
    const detailUnreadable = rawDetail.trim().length > 0 && tryParseJsonObject(rawDetail) === null;
    const detail = (id ? connectionDetail.get(id) : undefined) ?? {};
    const rawType = rowText(row, "DB_TYPE") || detailString(detail, "dbType");
    const profile = inferProfile(rawType);
    if (!profile) {
      skippedCount += 1;
      console.warn(`[SQLark Import] Skipped connection with unsupported type: "${rowText(row, "CONNECTION_NAME")}" (type="${rawType}")`);
      continue;
    }

    const host = rowText(row, "HOST") || detailString(detail, "host");
    const port = normalizePort(rowText(row, "PORT") || detailString(detail, "port"), profile.port);
    const username = rowText(row, "USER_NAME") || detailString(detail, "user") || profile.user;
    const name = rowText(row, "CONNECTION_NAME") || `${host}:${port}`;

    const rawRowSsh = rowText(row, "SSH_DETAIL");
    const rowSshResult = rawRowSsh ? await decryptXmlDetailField(rawRowSsh) : { data: {}, unreadable: false };
    const sshResult = await parseSqlarkSshTunnel({
      detail,
      sshOverride: rowSshResult.data,
      openSshRaw: rowText(row, "OPEN_SSH"),
      sshDetailUnreadable: rowSshResult.unreadable || (detailUnreadable && Object.keys(rowSshResult.data).length === 0),
      allowPlaintextWhenUnsalted: false,
    });
    if (sshResult.status === "skipped") {
      skippedSshConnections.push({ name, reason: sshResult.reason });
      console.warn(`[SQLark Import] Skipped connection "${name}" because SSH is enabled but SSH details are ${sshResult.reason}.`);
      continue;
    }

    const rememberPassword = !("rememberPassword" in detail) || detailFlag(detail, "rememberPassword");
    const salt = detailString(detail, "salt");
    const password = rememberPassword ? await decryptConnectionPassword(detailString(detail, "password"), salt) : "";

    const dedupeKey = [name, profile.dbType, host, port, username].join("\u0000");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (password) passwordCount += 1;

    const keepaliveSeconds = detailFlag(detail, "keepAlive", "needKeepAlive", "keepAliveEnabled") ? (detailNumber(detail, "keepAliveInterval") ?? detailNumber(detail, "keepAliveIntervalSeconds") ?? 0) : 0;
    const { database, oracleConnectionType } = resolveDatabaseAndOracleType(profile, detail);
    const ssl = detailFlag(detail, "sslOpen");

    const config: PartialConnection = {
      name,
      db_type: profile.dbType,
      driver_profile: profile.profile,
      driver_label: profile.label,
      url_params: "",
      host,
      port,
      username,
      password,
      database,
      color: rowText(row, "COLOR"),
      transport_layers: sshResult.status === "ok" ? [sshResult.tunnel] : [],
      connect_timeout_secs: 10,
      query_timeout_secs: DEFAULT_QUERY_TIMEOUT_SECS,
      keepalive_interval_secs: keepaliveSeconds,
      ssl,
      oracle_connection_type: oracleConnectionType,
      connection_string: undefined,
      jdbc_driver_class: undefined,
      jdbc_driver_paths: [],
    };

    const configWithId: ConnectionConfig = { ...config, id: uuid() };
    configs.push(configWithId);

    const groupId = id ? connectionGroupIds.get(id) : undefined;
    const groupPath = groupId ? resolvedGroupPaths.get(groupId) : undefined;
    if (groupPath) connectionFolderPaths.set(configWithId.id, groupPath);
  }

  const layout: SidebarLayout | undefined = buildSidebarLayoutFromFolderPaths(
    configs.map((config) => config.id),
    new Set(connectionFolderPaths.values()),
    connectionFolderPaths,
  );

  return { connections: configs, layout, passwordCount, skippedCount, skippedSshConnections, version };
}

export async function parseSqlarkImport(payload: SqlarkImportPayload): Promise<SqlarkImportResult> {
  if ("xmlContent" in payload) {
    return parseSqlarkXmlImport(payload.xmlContent);
  }
  return parseSqlarkZipImport(payload.zipBase64);
}

/** Password-free convenience wrapper, mirroring the other importers. */
export async function parseSqlarkConnections(payload: SqlarkImportPayload): Promise<ConnectionConfig[]> {
  return (await parseSqlarkImport(payload)).connections;
}

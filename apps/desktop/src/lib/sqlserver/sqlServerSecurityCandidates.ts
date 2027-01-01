import * as api from "@/lib/backend/api";
import type { SqlServerSecurityItem, SqlServerSecurityKind } from "@/types/sqlServerSecurity";
import { isServerSecurityObject, type SqlServerPlatform, type SqlServerSecurityObject } from "./sqlServerSecurityCreate";

export interface SqlServerSecurityCandidates {
  platform: SqlServerPlatform;
  databases: string[];
  languages: string[];
  logins: string[];
  windowsLogins: string[];
  sqlLogins: string[];
  serverRoles: string[];
  users: string[];
  databaseRoles: string[];
  schemas: string[];
  /** Some lists are missing; names can still be typed. */
  incomplete: boolean;
}

export interface SqlServerDatabaseCandidates {
  schemas: string[];
  roles: string[];
  incomplete: boolean;
}

const PLATFORM_SQL = "SELECT CAST(SERVERPROPERTY('EngineEdition') AS int), CAST(PARSENAME(CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), 4) AS int)";
const DATABASES_SQL = "SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name";
const LANGUAGES_SQL = "SELECT name FROM sys.syslanguages ORDER BY name";
const CONTAINMENT_SQL = "SELECT CAST(containment AS int) FROM sys.databases WHERE database_id = DB_ID()";
const SYSTEM_USERS = new Set(["sys", "INFORMATION_SCHEMA", "guest"]);
const SYSTEM_SCHEMAS = new Set(["sys", "INFORMATION_SCHEMA"]);

export function emptySqlServerSecurityCandidates(): SqlServerSecurityCandidates {
  return {
    platform: { engineEdition: null, majorVersion: null, containedDatabase: false },
    databases: [],
    languages: [],
    logins: [],
    windowsLogins: [],
    sqlLogins: [],
    serverRoles: [],
    users: [],
    databaseRoles: [],
    schemas: [],
    incomplete: false,
  };
}

function reader(connectionId: string, database: string, onFailure: () => void) {
  const attempt = async <T>(load: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load;
    } catch {
      onFailure();
      return fallback;
    }
  };
  return {
    rows: (sql: string) =>
      attempt(
        api.executeQuery(connectionId, database, sql).then((result) => result.rows),
        [],
      ),
    items: (kind: SqlServerSecurityKind, scope?: string) =>
      attempt<SqlServerSecurityItem[]>(
        api.listSqlServerSecurityItems(connectionId, kind, scope).then((listing) => {
          if (listing.unavailable) onFailure();
          return listing.items;
        }),
        [],
      ),
  };
}

const names = (items: SqlServerSecurityItem[]) => items.map((item) => item.name);
const firstColumn = (rows: unknown[][]) => rows.map((row) => String(row[0]));
const numberOrNull = (value: unknown) => (value === null || value === undefined || Number.isNaN(Number(value)) ? null : Number(value));

/** Reads only the lists one dialog needs. A list that cannot be read is empty, never an error. */
export async function loadSqlServerSecurityCandidates(connectionId: string, object: SqlServerSecurityObject, database: string): Promise<SqlServerSecurityCandidates> {
  const result = emptySqlServerSecurityCandidates();
  const read = reader(connectionId, database, () => (result.incomplete = true));
  const scope = isServerSecurityObject(object) ? undefined : database;
  const wants = (...objects: SqlServerSecurityObject[]) => objects.includes(object);

  const [facts, databases, languages, logins, serverRoles, users, databaseRoles, schemas, containment] = await Promise.all([
    read.rows(PLATFORM_SQL),
    wants("login") ? read.rows(DATABASES_SQL) : [],
    wants("login") ? read.rows(LANGUAGES_SQL) : [],
    wants("server_role", "user") ? read.items("logins") : [],
    wants("login", "server_role") ? read.items("server_roles") : [],
    wants("database_role", "schema") ? read.items("users", scope) : [],
    wants("user", "database_role", "schema") ? read.items("database_roles", scope) : [],
    wants("user", "database_role", "application_role") ? read.items("schemas", scope) : [],
    // The column does not exist before SQL Server 2012, where the answer is "not contained".
    wants("user")
      ? api.executeQuery(connectionId, database, CONTAINMENT_SQL).then(
          (value) => value.rows,
          () => [],
        )
      : [],
  ]);

  // Logins created from a certificate or key cannot own or join anything interactively.
  const usableLogins = logins.filter((item) => !/CERTIFICATE|ASYMMETRIC/.test(item.type_desc ?? ""));
  result.platform = { engineEdition: numberOrNull(facts[0]?.[0]), majorVersion: numberOrNull(facts[0]?.[1]), containedDatabase: (numberOrNull(containment[0]?.[0]) ?? 0) > 0 };
  result.databases = firstColumn(databases);
  result.languages = firstColumn(languages);
  result.logins = names(usableLogins);
  result.windowsLogins = names(usableLogins.filter((item) => item.type_desc?.startsWith("WINDOWS")));
  result.sqlLogins = names(usableLogins.filter((item) => item.type_desc === "SQL_LOGIN"));
  result.serverRoles = names(serverRoles).filter((name) => name !== "public");
  result.users = names(users).filter((name) => !SYSTEM_USERS.has(name));
  result.databaseRoles = names(databaseRoles).filter((name) => name !== "public");
  result.schemas = names(schemas).filter((name) => !SYSTEM_SCHEMAS.has(name));
  return result;
}

/** Schemas and roles of one database picked on the user mapping page. */
export async function loadSqlServerDatabaseCandidates(connectionId: string, database: string): Promise<SqlServerDatabaseCandidates> {
  const result: SqlServerDatabaseCandidates = { schemas: [], roles: [], incomplete: false };
  const read = reader(connectionId, database, () => (result.incomplete = true));
  const [schemas, roles] = await Promise.all([read.items("schemas", database), read.items("database_roles", database)]);
  result.schemas = names(schemas).filter((name) => !SYSTEM_SCHEMAS.has(name));
  result.roles = names(roles).filter((name) => name !== "public");
  return result;
}

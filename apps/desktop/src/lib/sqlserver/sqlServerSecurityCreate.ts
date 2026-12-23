import type { TreeNode } from "@/types/database";
import type { SqlServerSecurityKind } from "@/types/sqlServerSecurity";
import { quoteSqlServerIdentifier, sqlServerDynamicStatement, sqlServerSecretLiteral, sqlServerStringLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";

export type SqlServerSecurityObject = "login" | "server_role" | "credential" | "user" | "database_role" | "application_role" | "schema";
export type SqlServerUserType = "login" | "without_login" | "windows" | "password";

const SERVER_OBJECTS: readonly SqlServerSecurityObject[] = ["login", "server_role", "credential"];
const DATABASE_OBJECTS: readonly SqlServerSecurityObject[] = ["user", "database_role", "application_role", "schema"];

const FOLDER_KINDS: Record<SqlServerSecurityObject, SqlServerSecurityKind> = {
  login: "logins",
  server_role: "server_roles",
  credential: "credentials",
  user: "users",
  database_role: "database_roles",
  application_role: "application_roles",
  schema: "schemas",
};

/** What the server allows. Unknown values stay null and are treated as a current SQL Server. */
export interface SqlServerPlatform {
  engineEdition: number | null;
  majorVersion: number | null;
  containedDatabase: boolean;
}

export interface SqlServerUserMapping {
  database: string;
  user: string;
  defaultSchema: string;
  roles: string[];
}

export interface SqlServerSecurityCreateForm {
  name: string;
  password: string;
  confirmPassword: string;
  authentication: "windows" | "sql";
  enforcePolicy: boolean;
  enforceExpiration: boolean;
  mustChange: boolean;
  defaultDatabase: string;
  defaultLanguage: string;
  disabled: boolean;
  mappings: SqlServerUserMapping[];
  /** Roles the new principal joins. */
  memberOf: string[];
  members: string[];
  owner: string;
  identity: string;
  userType: SqlServerUserType;
  login: string;
  defaultSchema: string;
  ownedSchemas: string[];
}

export function emptySqlServerSecurityForm(): SqlServerSecurityCreateForm {
  return {
    name: "",
    password: "",
    confirmPassword: "",
    authentication: "sql",
    enforcePolicy: true,
    enforceExpiration: true,
    mustChange: true,
    defaultDatabase: "master",
    defaultLanguage: "",
    disabled: false,
    mappings: [],
    memberOf: [],
    members: [],
    owner: "",
    identity: "",
    userType: "login",
    login: "",
    defaultSchema: "",
    ownedSchemas: [],
  };
}

export function isServerSecurityObject(object: SqlServerSecurityObject): boolean {
  return SERVER_OBJECTS.includes(object);
}

export function sqlServerSecurityPages(object: SqlServerSecurityObject): string[] {
  switch (object) {
    case "login":
      return ["general", "memberOf", "mappings", "status"];
    case "server_role":
      return ["general", "members", "memberOf"];
    case "user":
      return ["general", "ownedSchemas", "memberOf"];
    case "database_role":
      return ["general", "ownedSchemas", "members"];
    case "application_role":
      return ["general", "ownedSchemas"];
    default:
      return ["general"];
  }
}

/** Azure SQL Database, Synapse and Fabric have no server scope a database connection could change. */
export function sqlServerPlatformSupports(object: SqlServerSecurityObject, platform: SqlServerPlatform): boolean {
  if (isServerSecurityObject(object) && isCloudDatabase(platform)) return false;
  return object !== "server_role" || !isBeforeSqlServer2012(platform);
}

export function sqlServerUserTypes(platform: SqlServerPlatform): SqlServerUserType[] {
  if (isCloudDatabase(platform)) return ["login", "without_login", "password"];
  return platform.containedDatabase ? ["login", "without_login", "windows", "password"] : ["login", "without_login", "windows"];
}

function isCloudDatabase(platform: SqlServerPlatform): boolean {
  return [5, 6, 11, 12].includes(platform.engineEdition ?? 0);
}

/** Before 2012 there is no ALTER ROLE ... ADD MEMBER, no THROW and no user-defined server role. */
export function isBeforeSqlServer2012(platform: SqlServerPlatform): boolean {
  return platform.majorVersion !== null && platform.majorVersion < 11;
}

export function sqlServerRoleMemberStatement(scope: "server" | "database", action: "add" | "drop", role: string, member: string, legacy: boolean): string {
  if (!legacy) return `ALTER ${scope === "server" ? "SERVER ROLE" : "ROLE"} ${quoteSqlServerIdentifier(role)} ${action.toUpperCase()} MEMBER ${quoteSqlServerIdentifier(member)};`;
  // The two procedures take their arguments in opposite order.
  const [procedure, names] = scope === "server" ? ["srvrolemember", [member, role]] : ["rolemember", [role, member]];
  return `EXEC sys.sp_${action}${procedure} ${names.map(sqlServerStringLiteral).join(", ")};`;
}

/** Objects offered on a security folder. A folder already reported as unsupported offers nothing. */
export function sqlServerSecurityCreateObjects(node: TreeNode): SqlServerSecurityObject[] {
  const unsupported = (group: TreeNode | undefined) => !!group?.children?.some((child) => child.type === "sqlserver-security-notice" && child.label === "sqlServerSecurity.notices.unsupported");
  const objects = node.database === undefined ? SERVER_OBJECTS : DATABASE_OBJECTS;
  if (node.type === "sqlserver-security-group") return unsupported(node) ? [] : objects.filter((object) => FOLDER_KINDS[object] === node.sqlServerSecurityKind);
  if (node.type !== "sqlserver-security") return [];
  return objects.filter((object) => !unsupported(node.children?.find((group) => group.sqlServerSecurityKind === FOLDER_KINDS[object])));
}

/** The folder that lists the new object. */
export function sqlServerSecurityFolderFor(node: TreeNode, object: SqlServerSecurityObject): Pick<TreeNode, "id"> {
  return node.type === "sqlserver-security-group" ? node : { id: `${node.id}:${FOLDER_KINDS[object]}` };
}

/** SSMS dependency chain: expiration needs the policy, and a forced change needs both. */
export function applySqlServerPasswordPolicy(form: Pick<SqlServerSecurityCreateForm, "enforcePolicy" | "enforceExpiration" | "mustChange">): void {
  if (!form.enforcePolicy) form.enforceExpiration = false;
  if (!form.enforceExpiration) form.mustChange = false;
}

export function sqlServerSecurityUsesPassword(object: SqlServerSecurityObject, form: SqlServerSecurityCreateForm): boolean {
  if (object === "login") return form.authentication === "sql";
  if (object === "user") return form.userType === "password";
  if (object === "credential") return form.password !== "";
  return object === "application_role";
}

export function sqlServerPasswordMismatch(object: SqlServerSecurityObject, form: SqlServerSecurityCreateForm): boolean {
  // A credential secret is optional, so a confirmation without a secret is a mismatch too.
  return (sqlServerSecurityUsesPassword(object, form) || object === "credential") && form.password !== form.confirmPassword;
}

export function canCreateSqlServerSecurityObject(object: SqlServerSecurityObject, form: SqlServerSecurityCreateForm): boolean {
  if (!form.name.trim() || sqlServerPasswordMismatch(object, form)) return false;
  if (sqlServerSecurityUsesPassword(object, form) && !form.password) return false;
  if (object === "credential") return !!form.identity.trim();
  if (object === "user") return form.userType !== "login" || !!form.login;
  if (object === "login") return form.mappings.every((mapping) => !!mapping.user.trim());
  return true;
}

export function buildSqlServerSecurityScript(object: SqlServerSecurityObject, form: SqlServerSecurityCreateForm, platform: SqlServerPlatform, maskSecrets: boolean): SqlServerCreateScript {
  const legacy = isBeforeSqlServer2012(platform);
  const name = form.name.trim();
  const quoted = quoteSqlServerIdentifier(name);
  const secret = () => sqlServerSecretLiteral(form.password, maskSecrets);
  const addServerRole = (role: string, member: string) => sqlServerRoleMemberStatement("server", "add", role, member, legacy);
  const addRole = (role: string, member: string) => sqlServerRoleMemberStatement("database", "add", role, member, legacy);
  const authorization = form.owner ? ` AUTHORIZATION ${quoteSqlServerIdentifier(form.owner)}` : "";
  const ownSchemas = () => form.ownedSchemas.map((schema) => `ALTER AUTHORIZATION ON SCHEMA::${quoteSqlServerIdentifier(schema)} TO ${quoted};`);
  const withOptions = (options: (string | false)[]) => {
    const present = options.filter(Boolean);
    return present.length ? ` WITH ${present.join(", ")}` : "";
  };
  const statements: string[] = [];

  switch (object) {
    case "login": {
      const sql = form.authentication === "sql";
      const options = withOptions([
        sql && `PASSWORD = ${secret()}${form.mustChange ? " MUST_CHANGE" : ""}`,
        !!form.defaultDatabase && `DEFAULT_DATABASE = ${quoteSqlServerIdentifier(form.defaultDatabase)}`,
        !!form.defaultLanguage && `DEFAULT_LANGUAGE = ${quoteSqlServerIdentifier(form.defaultLanguage)}`,
        sql && `CHECK_EXPIRATION = ${form.enforceExpiration ? "ON" : "OFF"}`,
        sql && `CHECK_POLICY = ${form.enforcePolicy ? "ON" : "OFF"}`,
      ]);
      statements.push(`CREATE LOGIN ${quoted}${sql ? "" : " FROM WINDOWS"}${options};`);
      statements.push(...form.memberOf.map((role) => addServerRole(role, name)));
      for (const mapping of form.mappings) {
        const user = mapping.user.trim();
        const schema = withOptions([!!mapping.defaultSchema && `DEFAULT_SCHEMA = ${quoteSqlServerIdentifier(mapping.defaultSchema)}`]);
        statements.push(sqlServerDynamicStatement(`CREATE USER ${quoteSqlServerIdentifier(user)} FOR LOGIN ${quoted}${schema};`, mapping.database));
        statements.push(...mapping.roles.map((role) => sqlServerDynamicStatement(addRole(role, user), mapping.database)));
      }
      if (form.disabled) statements.push(`ALTER LOGIN ${quoted} DISABLE;`);
      break;
    }
    case "server_role":
      statements.push(`CREATE SERVER ROLE ${quoted}${authorization};`);
      statements.push(...form.members.map((member) => addServerRole(name, member)), ...form.memberOf.map((role) => addServerRole(role, name)));
      break;
    case "credential":
      statements.push(`CREATE CREDENTIAL ${quoted} WITH IDENTITY = ${sqlServerStringLiteral(form.identity.trim())}${form.password ? `, SECRET = ${secret()}` : ""};`);
      break;
    case "user": {
      const forLogin = form.userType === "login" || (form.userType === "windows" && form.login);
      const source = forLogin ? ` FOR LOGIN ${quoteSqlServerIdentifier(form.login)}` : form.userType === "without_login" ? " WITHOUT LOGIN" : "";
      const options = withOptions([form.userType === "password" && `PASSWORD = ${secret()}`, !!form.defaultSchema && `DEFAULT_SCHEMA = ${quoteSqlServerIdentifier(form.defaultSchema)}`]);
      statements.push(`CREATE USER ${quoted}${source}${options};`, ...ownSchemas(), ...form.memberOf.map((role) => addRole(role, name)));
      break;
    }
    case "database_role":
      statements.push(`CREATE ROLE ${quoted}${authorization};`, ...ownSchemas(), ...form.members.map((member) => addRole(name, member)));
      break;
    case "application_role": {
      const schema = form.defaultSchema ? `, DEFAULT_SCHEMA = ${quoteSqlServerIdentifier(form.defaultSchema)}` : "";
      statements.push(`CREATE APPLICATION ROLE ${quoted} WITH PASSWORD = ${secret()}${schema};`, ...ownSchemas());
      break;
    }
    case "schema":
      // CREATE SCHEMA must be the only statement of its batch.
      statements.push(sqlServerDynamicStatement(`CREATE SCHEMA ${quoted}${authorization};`));
      break;
  }
  return { statements, transactional: !legacy };
}

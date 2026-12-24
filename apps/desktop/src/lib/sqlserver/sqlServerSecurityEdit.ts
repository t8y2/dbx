import type { SqlServerPermissionState, SqlServerSecurityDetail, SqlServerSecurityKind } from "@/types/sqlServerSecurity";
import { quoteSqlServerIdentifier, sqlServerDynamicStatement, sqlServerSecretLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";
import { sqlServerRoleMemberStatement } from "./sqlServerSecurityCreate";

export interface SqlServerSecurityEditForm {
  /** Empty keeps the password. */
  password: string;
  confirmPassword: string;
  mustChange: boolean;
  enforcePolicy: boolean;
  enforceExpiration: boolean;
  defaultDatabase: string;
  defaultLanguage: string;
  defaultSchema: string;
  disabled: boolean;
  /** Empty when CONNECT SQL is neither granted nor denied. */
  connect: "" | "grant" | "deny";
  login: string;
  owner: string;
  members: string[];
  memberOf: string[];
  ownedSchemas: string[];
}

export interface SqlServerMappedUser {
  user: string;
  defaultSchema: string;
  roles: string[];
}

export interface SqlServerMappingChange {
  database: string;
  before: SqlServerMappedUser | null;
  after: SqlServerMappedUser | null;
}

export type SqlServerPermissionChoice = Exclude<SqlServerPermissionState, "revoke"> | "none";

export interface SqlServerColumnPermission {
  column: string;
  grantor?: string | null;
  state: SqlServerPermissionState;
}

export interface SqlServerPermissionChange {
  /** The securable as GRANT names it; empty for the database itself. */
  target: string;
  permission: string;
  column?: string | null;
  /** Set for permissions that exist already: only its grantor's entry is changed. */
  grantor?: string | null;
  before: SqlServerPermissionChoice;
  after: SqlServerPermissionChoice;
  /** Column entries of the same permission that a change of the whole object would wipe. */
  keptColumns?: SqlServerColumnPermission[];
}

export interface SqlServerSecurityChanges {
  kind: SqlServerSecurityKind;
  name: string;
  before: SqlServerSecurityEditForm;
  after: SqlServerSecurityEditForm;
  mappings: SqlServerMappingChange[];
  permissions: SqlServerPermissionChange[];
}

export function sqlServerSecurityEditForm(detail: SqlServerSecurityDetail): SqlServerSecurityEditForm {
  const value = (key: string) => detail.properties.find((property) => property.key === key)?.value;
  const text = (key: string) => {
    const found = value(key);
    return typeof found === "string" ? found : "";
  };
  const denied = value("connect_denied");
  return {
    password: "",
    confirmPassword: "",
    mustChange: false,
    enforcePolicy: value("password_policy") === true,
    enforceExpiration: value("password_expiration") === true,
    defaultDatabase: text("default_database"),
    defaultLanguage: text("default_language"),
    defaultSchema: text("default_schema"),
    disabled: value("disabled") === true,
    connect: denied === undefined ? "" : denied ? "deny" : "grant",
    login: text("login"),
    owner: text("owner"),
    members: [...(detail.members ?? [])],
    memberOf: [...(detail.member_of ?? [])],
    ownedSchemas: [...(detail.owned_schemas ?? [])],
  };
}

function difference(before: string[], after: string[]) {
  return { added: after.filter((name) => !before.includes(name)), removed: before.filter((name) => !after.includes(name)) };
}

function permissionStatements(principal: string, change: SqlServerPermissionChange): string[] {
  const write = (state: SqlServerPermissionChoice, before: SqlServerPermissionChoice, column?: string | null, grantor?: string | null) => {
    const on = change.target ? ` ON ${change.target}${column ? ` (${quoteSqlServerIdentifier(column)})` : ""}` : "";
    const as = grantor ? ` AS ${quoteSqlServerIdentifier(grantor)}` : "";
    // SQL Server refuses to take back a permission that can be passed on without CASCADE.
    const cascade = before === "grant_with_grant_option" ? " CASCADE" : "";
    // After AS, DENY accepts only the owner of the securable; anyone else who granted the permission is refused.
    if (state === "deny") return `DENY ${change.permission}${on} TO ${principal}${cascade};`;
    if (state === "none") return `REVOKE ${change.permission}${on} FROM ${principal}${cascade}${as};`;
    if (state === "grant" && cascade) return `REVOKE GRANT OPTION FOR ${change.permission}${on} FROM ${principal}${cascade}${as};`;
    return `GRANT ${change.permission}${on} TO ${principal}${state === "grant_with_grant_option" ? " WITH GRANT OPTION" : ""}${as};`;
  };
  const kept = (change.keptColumns ?? [])
    // An excluded column means nothing once the whole object is no longer granted.
    .filter((entry) => entry.state !== "revoke" || change.after === "grant" || change.after === "grant_with_grant_option")
    .map((entry) => write(entry.state === "revoke" ? "none" : entry.state, "none", entry.column, entry.grantor));
  // DENY replaces only what the owner granted, so a grant by someone else is taken back first.
  const delegated = change.after === "deny" && change.before !== "none" && change.grantor && change.grantor !== "dbo";
  return [...(delegated ? [write("none", change.before, change.column, change.grantor)] : []), write(change.after, change.before, change.column, change.grantor), ...kept];
}

function mappingStatements(login: string, change: SqlServerMappingChange, legacy: boolean): string[] {
  const { before, after, database } = change;
  const run = (statement: string) => sqlServerDynamicStatement(statement, database);
  if (!after) return before ? [run(`DROP USER ${quoteSqlServerIdentifier(before.user)};`)] : [];
  const user = before?.user ?? after.user.trim();
  const schema = after.defaultSchema && after.defaultSchema !== before?.defaultSchema ? ` WITH DEFAULT_SCHEMA = ${quoteSqlServerIdentifier(after.defaultSchema)}` : "";
  const statements: string[] = [];
  if (!before) statements.push(run(`CREATE USER ${quoteSqlServerIdentifier(user)} FOR LOGIN ${quoteSqlServerIdentifier(login)}${schema};`));
  else if (schema) statements.push(run(`ALTER USER ${quoteSqlServerIdentifier(user)}${schema};`));
  const roles = difference(before?.roles ?? [], after.roles);
  statements.push(...roles.added.map((role) => run(sqlServerRoleMemberStatement("database", "add", role, user, legacy))));
  statements.push(...roles.removed.map((role) => run(sqlServerRoleMemberStatement("database", "drop", role, user, legacy))));
  return statements;
}

/** Only what differs from the server is changed. The password, if any, is always part of the first statement. */
export function buildSqlServerSecurityChanges(changes: SqlServerSecurityChanges, legacy: boolean, maskSecrets: boolean): string[] {
  const { kind, name, before, after } = changes;
  const quoted = quoteSqlServerIdentifier(name);
  const scope = kind === "logins" || kind === "server_roles" ? "server" : "database";
  const statements: string[] = [];

  if (kind === "logins") {
    const options: string[] = [];
    if (after.password) options.push(`PASSWORD = ${sqlServerSecretLiteral(after.password, maskSecrets)}${after.mustChange ? " MUST_CHANGE" : ""}`);
    if (after.defaultDatabase && after.defaultDatabase !== before.defaultDatabase) options.push(`DEFAULT_DATABASE = ${quoteSqlServerIdentifier(after.defaultDatabase)}`);
    if (after.defaultLanguage && after.defaultLanguage !== before.defaultLanguage) options.push(`DEFAULT_LANGUAGE = ${quoteSqlServerIdentifier(after.defaultLanguage)}`);
    // MUST_CHANGE is only accepted together with both checks.
    const forced = !!after.password && after.mustChange;
    if (forced || after.enforceExpiration !== before.enforceExpiration) options.push(`CHECK_EXPIRATION = ${after.enforceExpiration ? "ON" : "OFF"}`);
    if (forced || after.enforcePolicy !== before.enforcePolicy) options.push(`CHECK_POLICY = ${after.enforcePolicy ? "ON" : "OFF"}`);
    if (options.length) statements.push(`ALTER LOGIN ${quoted} WITH ${options.join(", ")};`);
    if (after.connect && after.connect !== before.connect) statements.push(`${after.connect === "deny" ? "DENY" : "GRANT"} CONNECT SQL TO ${quoted};`);
    if (after.disabled !== before.disabled) statements.push(`ALTER LOGIN ${quoted} ${after.disabled ? "DISABLE" : "ENABLE"};`);
  }

  if (kind === "users") {
    if (after.login && after.login !== before.login) statements.push(`ALTER USER ${quoted} WITH LOGIN = ${quoteSqlServerIdentifier(after.login)};`);
    if (after.defaultSchema && after.defaultSchema !== before.defaultSchema) statements.push(`ALTER USER ${quoted} WITH DEFAULT_SCHEMA = ${quoteSqlServerIdentifier(after.defaultSchema)};`);
  }

  if (after.owner && after.owner !== before.owner) statements.push(`ALTER AUTHORIZATION ON ${scope === "server" ? "SERVER ROLE" : "ROLE"}::${quoted} TO ${quoteSqlServerIdentifier(after.owner)};`);
  statements.push(...difference(before.ownedSchemas, after.ownedSchemas).added.map((schema) => `ALTER AUTHORIZATION ON SCHEMA::${quoteSqlServerIdentifier(schema)} TO ${quoted};`));

  const members = difference(before.members, after.members);
  statements.push(...members.added.map((member) => sqlServerRoleMemberStatement(scope, "add", name, member, legacy)));
  statements.push(...members.removed.map((member) => sqlServerRoleMemberStatement(scope, "drop", name, member, legacy)));
  const roles = difference(before.memberOf, after.memberOf);
  statements.push(...roles.added.map((role) => sqlServerRoleMemberStatement(scope, "add", role, name, legacy)));
  statements.push(...roles.removed.map((role) => sqlServerRoleMemberStatement(scope, "drop", role, name, legacy)));

  statements.push(...changes.mappings.flatMap((change) => mappingStatements(name, change, legacy)));
  // A change of the whole object resets its columns, so column changes come last.
  const ordered = [...changes.permissions.filter((change) => !change.column), ...changes.permissions.filter((change) => change.column)];
  statements.push(...ordered.flatMap((change) => permissionStatements(quoted, change)));
  return statements;
}

/** What the user has to confirm: lost access, and ownership transfers, which drop the permissions on the object. */
export function sqlServerSecurityChangeRisks(changes: SqlServerSecurityChanges): { removal: boolean; ownership: boolean } {
  const { before, after } = changes;
  return {
    removal: (after.connect === "deny" && before.connect !== "deny") || changes.mappings.some((change) => change.before && !change.after) || changes.permissions.some((change) => change.after === "none" || change.after === "deny" || change.before === "grant_with_grant_option"),
    ownership: (!!after.owner && after.owner !== before.owner) || difference(before.ownedSchemas, after.ownedSchemas).added.length > 0,
  };
}

/** Folders whose rows show something that changed. */
export function sqlServerSecurityChangedFolders(connectionId: string, database: string | undefined, changes: SqlServerSecurityChanges): string[] {
  const folders: string[] = [];
  if (changes.after.disabled !== changes.before.disabled) folders.push(`${connectionId}:__sqlserver_security:logins`);
  if (difference(changes.before.ownedSchemas, changes.after.ownedSchemas).added.length) folders.push(`${connectionId}:${database}:__sqlserver_security:schemas`);
  for (const change of changes.mappings) if (!change.before || !change.after) folders.push(`${connectionId}:${change.database}:__sqlserver_security:users`);
  return folders;
}

const STEP_MARKER = "DBX_STEP=";

/**
 * Before SQL Server 2012 role membership cannot be changed in a transaction.
 * Those statements run one after the other, stop at the first failure and
 * report which one it was. The masked form stays the plain list of statements.
 */
export function sqlServerSecurityChangeScript(statements: string[], legacy: boolean, maskSecrets: boolean): SqlServerCreateScript {
  if (!legacy) return { statements };
  if (maskSecrets) return { statements, transactional: false };
  const steps = statements.map((statement, index) => `SET @dbx_step = ${index + 1};\n${statement}`);
  const report = `SET @dbx_message = N'${STEP_MARKER}' + CAST(@dbx_step AS nvarchar(10)) + N' ' + ERROR_MESSAGE();\nRAISERROR(N'%s', 16, 1, @dbx_message);`;
  return { statements: [["DECLARE @dbx_step int, @dbx_message nvarchar(2000);", "BEGIN TRY", ...steps, "END TRY", "BEGIN CATCH", report, "END CATCH;"].join("\n")], transactional: false };
}

/** Splits the marker off an error of a script without a transaction. */
export function parseSqlServerStepError(message: string): { message: string; completed: number } {
  const match = new RegExp(`${STEP_MARKER}(\\d+) `).exec(message);
  return match ? { message: message.replace(match[0], ""), completed: Number(match[1]) - 1 } : { message, completed: 0 };
}

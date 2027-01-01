export type SqlServerSecurityKind = "logins" | "server_roles" | "credentials" | "users" | "database_roles" | "application_roles" | "schemas";

/** Expected limitation reported instead of an error: restricted login, Azure SQL Database, very old server. */
export type SqlServerSecurityUnavailable = "permission_denied" | "unsupported";

export interface SqlServerSecurityItem {
  name: string;
  type_desc?: string | null;
  /** Credential identity or schema owner. */
  detail?: string | null;
  disabled: boolean;
  /** Ships with the server or database and cannot be dropped. */
  built_in?: boolean;
}

export interface SqlServerSecurityListing {
  items: SqlServerSecurityItem[];
  unavailable?: SqlServerSecurityUnavailable | null;
  /** The login may only see part of the list. */
  limited: boolean;
}

/** What the current login may change. */
export type SqlServerSecurityEdit = "password" | "default_database" | "default_language" | "default_schema" | "disabled" | "connect" | "login" | "owner" | "members" | "member_of" | "owned_schemas" | "mappings" | "permissions";

export interface SqlServerSecurityDetail {
  kind: SqlServerSecurityKind;
  name: string;
  properties: { key: string; value: string | boolean }[];
  /** Present for roles only. */
  members?: string[] | null;
  member_of?: string[] | null;
  /** Present for database principals only. */
  owned_schemas?: string[] | null;
  /** Empty for built-in objects. */
  editable?: SqlServerSecurityEdit[];
  /** The principal is the one this connection runs as. */
  current?: boolean;
  ddl: string;
}

export type SqlServerPermissionState = "grant" | "grant_with_grant_option" | "deny" | "revoke";

export interface SqlServerPermission {
  permission: string;
  /** Set for column permissions only. */
  column?: string | null;
  grantor?: string | null;
  /** "revoke" excludes one column from a permission granted on its table. */
  state: SqlServerPermissionState;
}

export interface SqlServerSecurable {
  class: number;
  id: number;
  class_desc: string;
  schema?: string | null;
  /** Missing when the login may not see the object. */
  name?: string | null;
  type_desc?: string | null;
  /** How GRANT names it, such as `OBJECT::[dbo].[t]`. Empty for the database, missing when it cannot be named. */
  target?: string | null;
  permissions: SqlServerPermission[];
}

export interface SqlServerSecurables {
  items: SqlServerSecurable[];
  truncated: boolean;
  limited: boolean;
  unavailable?: SqlServerSecurityUnavailable | null;
  ddl: string;
}

export interface SqlServerLoginMapping {
  database: string;
  /** "hidden": no user is visible, but the current login may not see all users of the database. */
  status: "mapped" | "unmapped" | "hidden" | "offline" | "no_access" | "timed_out" | "failed" | "not_checked";
  user?: string | null;
  default_schema?: string | null;
  roles: string[];
  /** The current login may create, change and drop the user. */
  user_editable?: boolean;
  roles_editable?: boolean;
  error?: string | null;
}

export interface SqlServerLoginMappings {
  items: SqlServerLoginMapping[];
  limited: boolean;
}

export type SqlServerSecurityKind = "logins" | "server_roles" | "credentials" | "users" | "database_roles" | "application_roles" | "schemas";

/** Expected limitation reported instead of an error: restricted login, Azure SQL Database, very old server. */
export type SqlServerSecurityUnavailable = "permission_denied" | "unsupported";

export interface SqlServerSecurityItem {
  name: string;
  type_desc?: string | null;
  /** Credential identity or schema owner. */
  detail?: string | null;
  disabled: boolean;
}

export interface SqlServerSecurityListing {
  items: SqlServerSecurityItem[];
  unavailable?: SqlServerSecurityUnavailable | null;
  /** The login may only see part of the list. */
  limited: boolean;
}

export interface SqlServerSecurityDetail {
  kind: SqlServerSecurityKind;
  name: string;
  properties: { key: string; value: string | boolean }[];
  /** Present for roles only. */
  members?: string[] | null;
  member_of?: string[] | null;
  /** Present for database principals only. */
  owned_schemas?: string[] | null;
  ddl: string;
}

export interface SqlServerPermission {
  permission: string;
  /** Set for column permissions only. */
  column?: string | null;
  grantor?: string | null;
  /** "revoke" excludes one column from a permission granted on its table. */
  state: "grant" | "grant_with_grant_option" | "deny" | "revoke";
}

export interface SqlServerSecurable {
  class: number;
  id: number;
  class_desc: string;
  schema?: string | null;
  /** Missing when the login may not see the object. */
  name?: string | null;
  type_desc?: string | null;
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
  error?: string | null;
}

export interface SqlServerLoginMappings {
  items: SqlServerLoginMapping[];
  limited: boolean;
}

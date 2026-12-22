export type SqlServerSecurityKind = "logins" | "server_roles" | "credentials" | "users" | "database_roles" | "schemas";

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
  ddl: string;
}

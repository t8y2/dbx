/** What the connected SQL Server instance offers at server level. */
export interface SqlServerServerObjectSupport {
  linked_servers: boolean;
  server_triggers: boolean;
}

export interface SqlServerServerTriggerInfo {
  name: string;
  enabled: boolean;
  /** Event groups when the trigger was created on one, single events otherwise. */
  events: string[];
  is_clr: boolean;
  created_at?: string | null;
  modified_at?: string | null;
}

export interface SqlServerServerTriggerList {
  triggers: SqlServerServerTriggerInfo[];
  /** False when the login may be missing triggers it has no permission to see. */
  can_view_definitions: boolean;
}

export interface SqlServerServerTriggerDefinition {
  status: "available" | "encrypted" | "permission_denied" | "clr" | "not_found";
  definition?: string | null;
}

export interface SqlServerLinkedServerLogin {
  /** Empty when the login exists but its name may not be seen. */
  local_login?: string | null;
  uses_self_credential: boolean;
  remote_user?: string | null;
}

export interface SqlServerLinkedServerProperties {
  name: string;
  product?: string | null;
  provider?: string | null;
  data_source?: string | null;
  location?: string | null;
  provider_string?: string | null;
  /** False when `provider_string` is empty only because the login may not read it. */
  can_view_provider_string: boolean;
  catalog?: string | null;
  collation_compatible: boolean;
  data_access: boolean;
  rpc: boolean;
  rpc_out: boolean;
  use_remote_collation: boolean;
  collation_name?: string | null;
  connect_timeout: number;
  query_timeout: number;
  promote_rpc_transactions: boolean;
  lazy_schema_validation: boolean;
  logins: SqlServerLinkedServerLogin[];
  /** The mapping for every login that has none of its own. */
  default_login?: SqlServerLinkedServerLogin | null;
  /** False when mappings, including the default one, may exist but not be visible. */
  can_view_all_logins: boolean;
  /** ALTER ANY LINKED SERVER, which the server options need. */
  can_alter_server: boolean;
  /** ALTER ANY LOGIN, which the login mappings need. */
  can_alter_logins: boolean;
}

export type SqlServerLinkedServerTest = "connected" | "timed_out";

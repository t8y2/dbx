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

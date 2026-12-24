import type { SqlServerLinkedServerLogin, SqlServerLinkedServerProperties } from "@/types/sqlServerServerObjects";
import { sqlServerSecretLiteral, sqlServerStringLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";

/** How logins without their own mapping connect to the linked server. */
export type LinkedServerOtherLogins = "not_made" | "no_context" | "current_login" | "specified";

export interface LinkedServerLoginMapping {
  localLogin: string;
  impersonate: boolean;
  remoteUser: string;
  remotePassword: string;
  /** Already on the server, where a mapping cannot be renamed. */
  existing?: boolean;
}

export interface LinkedServerForm {
  name: string;
  type: "sql_server" | "other";
  provider: string;
  productName: string;
  dataSource: string;
  providerString: string;
  location: string;
  catalog: string;
  mappings: LinkedServerLoginMapping[];
  otherLogins: LinkedServerOtherLogins;
  remoteLogin: string;
  remotePassword: string;
  collationCompatible: boolean;
  dataAccess: boolean;
  rpc: boolean;
  rpcOut: boolean;
  useRemoteCollation: boolean;
  collationName: string;
  /** Text inputs of type number can hold either form. */
  connectTimeout: string | number;
  queryTimeout: string | number;
  promoteRpcTransactions: boolean;
  lazySchemaValidation: boolean;
  /** Only for existing servers of type SQL Server whose network name was changed after they were added. */
  networkName?: string;
}

/** The option values are what sp_addlinkedserver sets, so an untouched form scripts none of them. */
export function emptyLinkedServerForm(): LinkedServerForm {
  return {
    name: "",
    type: "sql_server",
    provider: "",
    productName: "",
    dataSource: "",
    providerString: "",
    location: "",
    catalog: "",
    mappings: [],
    otherLogins: "current_login",
    remoteLogin: "",
    remotePassword: "",
    collationCompatible: false,
    dataAccess: true,
    rpc: false,
    rpcOut: false,
    useRemoteCollation: true,
    collationName: "",
    connectTimeout: 0,
    queryTimeout: 0,
    promoteRpcTransactions: true,
    lazySchemaValidation: false,
  };
}

export type LinkedServerFormProblem = "required" | "mappingIncomplete" | "mappingDuplicate" | "invalidTimeout";

export function isTimeout(value: string | number): boolean {
  return /^\d*$/.test(String(value).trim()) && Number(value) <= 2_147_483_647;
}

export function linkedServerFormProblem(form: LinkedServerForm): LinkedServerFormProblem | null {
  if (!form.name.trim() || (form.type === "other" && !form.provider.trim())) return "required";
  if (form.mappings.some((mapping) => !mapping.localLogin.trim() || (!mapping.impersonate && !mapping.remoteUser.trim()))) return "mappingIncomplete";
  // A second mapping for the same login would silently replace the first.
  if (new Set(form.mappings.map((mapping) => mapping.localLogin.trim().toLowerCase())).size < form.mappings.length) return "mappingDuplicate";
  if (form.otherLogins === "specified" && !form.remoteLogin.trim()) return "required";
  if (!isTimeout(form.connectTimeout) || !isTimeout(form.queryTimeout)) return "invalidTimeout";
  return null;
}

// Finds passwords anywhere in a provider string, including inside a quoted
// Extended Properties value. Text it cannot parse is masked up to the next
// separator, or to the end after an unclosed quote: hiding too much is harmless.
const PROVIDER_SECRET = /((?:pwd|passw(?:or)?d|passphrase|secret|token)\s*=\s*)((?:"(?:[^"]|"")*(?:"|$)|'(?:[^']|'')*(?:'|$)|\{(?:[^}]|\}\})*(?:\}|$))?[^;]*)/gi;

export function maskProviderString(value: string): string {
  return value.replace(PROVIDER_SECRET, (match, key: string, secret: string) => (secret.trim() ? `${key}******` : match));
}

function providerStringSecrets(value: string): string[] {
  return [...value.matchAll(PROVIDER_SECRET)].flatMap(([, , secret]) => {
    const text = secret.trim();
    return /^(?:".*"|'.*'|\{.*\})$/s.test(text) ? [text, text.slice(1, -1)] : [text];
  });
}

/** Passwords the script would contain, for redacting errors and for telling the user they are left out. */
export function linkedServerSecrets(form: LinkedServerForm): string[] {
  return [...form.mappings.filter((mapping) => !mapping.impersonate).map((mapping) => mapping.remotePassword), ...(form.otherLogins === "specified" ? [form.remotePassword] : []), ...(form.type === "other" ? providerStringSecrets(form.providerString) : [])].filter(Boolean);
}

// Stands for a password the server never returns, so that scripts show where one belongs.
const UNREADABLE_PASSWORD = "******";

function otherLoginsOf(login: SqlServerLinkedServerLogin | null | undefined): LinkedServerOtherLogins {
  if (!login) return "not_made";
  if (login.uses_self_credential) return "current_login";
  return login.remote_user ? "specified" : "no_context";
}

export interface LinkedServerProperties {
  form: LinkedServerForm;
  /** What the login may not see. A script would silently leave these out. */
  unreadable: { providerString: boolean; mappings: boolean; otherLogins: boolean };
  /** What the login may change. Settings it cannot read completely are left alone. */
  editable: { mappings: boolean; otherLogins: boolean; options: boolean };
  canAlterLogins: boolean;
}

/** Fills the form from an existing server. Passwords are placeholders, so its scripts must be masked. */
export function linkedServerPropertiesForm(properties: SqlServerLinkedServerProperties): LinkedServerProperties {
  const type = properties.product?.trim().toLowerCase() === "sql server" ? "sql_server" : "other";
  const defaultUser = properties.default_login?.uses_self_credential ? "" : (properties.default_login?.remote_user ?? "");
  const dataSource = properties.data_source ?? "";
  const unreadable = {
    providerString: type === "other" && !properties.can_view_provider_string,
    mappings: !properties.can_view_all_logins || properties.logins.some((login) => !login.local_login),
    // A visible default mapping is conclusive; a missing one only when nothing can be hidden.
    otherLogins: !properties.default_login && !properties.can_view_all_logins,
  };
  return {
    unreadable,
    editable: {
      mappings: properties.can_alter_logins && !unreadable.mappings,
      otherLogins: properties.can_alter_logins && !unreadable.otherLogins,
      options: properties.can_alter_server,
    },
    canAlterLogins: properties.can_alter_logins,
    form: {
      name: properties.name,
      type,
      provider: properties.provider ?? "",
      productName: properties.product ?? "",
      dataSource,
      providerString: maskProviderString(properties.provider_string ?? ""),
      location: properties.location ?? "",
      catalog: properties.catalog ?? "",
      mappings: properties.logins.map((login) => {
        const remoteUser = login.uses_self_credential ? "" : (login.remote_user ?? "");
        return { localLogin: login.local_login ?? "", impersonate: login.uses_self_credential, remoteUser, remotePassword: remoteUser && UNREADABLE_PASSWORD };
      }),
      otherLogins: otherLoginsOf(properties.default_login),
      remoteLogin: defaultUser,
      remotePassword: defaultUser && UNREADABLE_PASSWORD,
      collationCompatible: properties.collation_compatible,
      dataAccess: properties.data_access,
      rpc: properties.rpc,
      rpcOut: properties.rpc_out,
      useRemoteCollation: properties.use_remote_collation,
      collationName: properties.collation_name ?? "",
      connectTimeout: properties.connect_timeout,
      queryTimeout: properties.query_timeout,
      promoteRpcTransactions: properties.promote_rpc_transactions,
      lazySchemaValidation: properties.lazy_schema_validation,
      networkName: type === "sql_server" && dataSource && dataSource.toLowerCase() !== properties.name.toLowerCase() ? dataSource : undefined,
    },
  };
}

export function execute(procedure: string, args: Array<[name: string, literal: string]>): string {
  return `EXEC master.dbo.${procedure} ${args.map(([name, literal]) => `@${name} = ${literal}`).join(", ")};`;
}

export function loginMapping(server: string, localLogin: string | null, remote: { user: string; password: string } | "self" | null, mask: boolean): string {
  return execute("sp_addlinkedsrvlogin", [
    ["rmtsrvname", server],
    ["useself", sqlServerStringLiteral(remote === "self" ? "True" : "False")],
    ["locallogin", localLogin === null ? "NULL" : sqlServerStringLiteral(localLogin)],
    ...(remote === "self"
      ? []
      : ([
          ["rmtuser", remote ? sqlServerStringLiteral(remote.user) : "NULL"],
          ["rmtpassword", remote?.password ? sqlServerSecretLiteral(remote.password, mask) : "NULL"],
        ] as Array<[string, string]>)),
  ]);
}

export function otherLoginsStatement(form: LinkedServerForm, server: string, mask: boolean): string {
  switch (form.otherLogins) {
    case "not_made":
      // sp_addlinkedserver maps every login to itself; without that mapping nothing connects.
      return execute("sp_droplinkedsrvlogin", [
        ["rmtsrvname", server],
        ["locallogin", "NULL"],
      ]);
    case "no_context":
      return loginMapping(server, null, null, mask);
    case "current_login":
      return loginMapping(server, null, "self", mask);
    case "specified":
      return loginMapping(server, null, { user: form.remoteLogin.trim(), password: form.remotePassword }, mask);
  }
}

/** Options of sp_serveroption and the fields that hold them. */
export const LINKED_SERVER_FLAGS = [
  ["collation compatible", "collationCompatible"],
  ["data access", "dataAccess"],
  ["rpc", "rpc"],
  ["rpc out", "rpcOut"],
  ["use remote collation", "useRemoteCollation"],
  ["remote proc transaction promotion", "promoteRpcTransactions"],
  ["lazy schema validation", "lazySchemaValidation"],
] as const;

export const LINKED_SERVER_TIMEOUTS = [
  ["connect timeout", "connectTimeout"],
  ["query timeout", "queryTimeout"],
] as const;

function serverOptions(form: LinkedServerForm): Array<[name: string, value: string]> {
  const defaults = emptyLinkedServerForm();
  // The server resets whichever of these two was set first.
  const collation = form.collationCompatible ? "" : form.collationName.trim();
  return [
    ...LINKED_SERVER_FLAGS.filter(([, key]) => form[key] !== defaults[key]).map(([name, key]): [string, string] => [name, String(form[key])]),
    ...(collation ? [["collation name", collation] as [string, string]] : []),
    ...LINKED_SERVER_TIMEOUTS.filter(([, key]) => Number(form[key]) !== defaults[key]).map(([name, key]): [string, string] => [name, String(Number(form[key]))]),
  ];
}

/** Without `droplogins` the server refuses to go while it has login mappings. */
export function dropLinkedServerStatement(name: string): string {
  return execute("sp_dropserver", [
    ["server", sqlServerStringLiteral(name)],
    ["droplogins", sqlServerStringLiteral("droplogins")],
  ]);
}

/** The readable script, one statement per batch as SSMS writes it. */
export function buildLinkedServerScript(form: LinkedServerForm, mask: boolean): SqlServerCreateScript {
  const server = sqlServerStringLiteral(form.name.trim());
  const optional = ([name, value]: [string, string]): Array<[string, string]> => (value.trim() ? [[name, sqlServerStringLiteral(value)]] : []);
  const add = execute("sp_addlinkedserver", [
    ["server", server],
    // SQL Server rejects a provider or any other property for this product name.
    ...(form.type === "sql_server"
      ? ([["srvproduct", sqlServerStringLiteral("SQL Server")]] as Array<[string, string]>)
      : ([
          ["srvproduct", sqlServerStringLiteral(form.productName.trim())],
          ["provider", sqlServerStringLiteral(form.provider.trim())],
          ...optional(["datasrc", form.dataSource]),
          ...optional(["location", form.location]),
          ...optional(["provstr", mask ? maskProviderString(form.providerString) : form.providerString]),
          ...optional(["catalog", form.catalog]),
        ] as Array<[string, string]>)),
  ]);
  return {
    transactional: false,
    statements: [
      add,
      ...(form.networkName
        ? [
            execute("sp_setnetname", [
              ["server", server],
              ["netname", sqlServerStringLiteral(form.networkName)],
            ]),
          ]
        : []),
      otherLoginsStatement(form, server, mask),
      ...form.mappings.map((mapping) => loginMapping(server, mapping.localLogin.trim(), mapping.impersonate ? "self" : mapping.remoteUser.trim() ? { user: mapping.remoteUser.trim(), password: mapping.remotePassword } : null, mask)),
      ...serverOptions(form).map(([name, value]) =>
        execute("sp_serveroption", [
          ["server", server],
          ["optname", sqlServerStringLiteral(name)],
          ["optvalue", sqlServerStringLiteral(value)],
        ]),
      ),
    ],
  };
}

/**
 * What is actually executed. These procedures refuse to run in a transaction,
 * so a failure after the first one removes the server again. The flag is only
 * set once this batch has added it: a server that already existed makes
 * sp_addlinkedserver fail and is never touched.
 */
export function buildLinkedServerBatch(form: LinkedServerForm, mask: boolean): SqlServerCreateScript {
  const [add, ...rest] = buildLinkedServerScript(form, mask).statements;
  const drop = dropLinkedServerStatement(form.name.trim());
  return {
    transactional: false,
    statements: [
      [
        "DECLARE @dbx_created bit;",
        "SET @dbx_created = 0;",
        "BEGIN TRY",
        add,
        "SET @dbx_created = 1;",
        ...rest,
        "END TRY",
        "BEGIN CATCH",
        "IF @dbx_created = 1",
        "BEGIN",
        "BEGIN TRY",
        drop,
        "END TRY",
        "BEGIN CATCH",
        "-- Report the original error, not the failed cleanup.",
        "END CATCH;",
        "END;",
        "THROW;",
        "END CATCH;",
      ].join("\n"),
    ],
  };
}

import { describe, expect, it } from "vitest";
import { buildSqlServerCreateBatch, formatSqlServerCreateScript } from "../sqlServerCreateScript";
import { buildLinkedServerBatch, buildLinkedServerScript, emptyLinkedServerForm, linkedServerFormProblem, linkedServerPropertiesForm, linkedServerSecrets, maskProviderString, type LinkedServerForm } from "../sqlServerLinkedServerScript";

const form = (values: Partial<LinkedServerForm> = {}): LinkedServerForm => ({ ...emptyLinkedServerForm(), name: "SRV", ...values });
const mapping = { localLogin: "app", impersonate: false, remoteUser: "ru", remotePassword: "m@p's" };
const other = { type: "other", provider: "MSOLEDBSQL" } as const;

describe("linked server script", () => {
  it("scripts only the server and the default login rule for an untouched form", () => {
    expect(buildLinkedServerScript(form(), false)).toEqual({
      transactional: false,
      statements: ["EXEC master.dbo.sp_addlinkedserver @server = N'SRV', @srvproduct = N'SQL Server';", "EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'True', @locallogin = NULL;"],
    });
  });

  it("escapes names and values, and leaves out empty properties", () => {
    const [add] = buildLinkedServerScript(form({ ...other, name: " a]b'c ", dataSource: "host\\o'x", catalog: "Sales" }), false).statements;
    expect(add).toBe("EXEC master.dbo.sp_addlinkedserver @server = N'a]b''c', @srvproduct = N'', @provider = N'MSOLEDBSQL', @datasrc = N'host\\o''x', @catalog = N'Sales';");
  });

  it("ignores properties of another data source once SQL Server is selected", () => {
    const values = form({ provider: "MSOLEDBSQL", dataSource: "x", providerString: "PWD=hidden" });
    expect(buildLinkedServerScript(values, false).statements[0]).toBe("EXEC master.dbo.sp_addlinkedserver @server = N'SRV', @srvproduct = N'SQL Server';");
    expect(linkedServerSecrets(values)).toEqual([]);
  });

  it.each([
    ["not_made", "EXEC master.dbo.sp_droplinkedsrvlogin @rmtsrvname = N'SRV', @locallogin = NULL;"],
    ["no_context", "EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'False', @locallogin = NULL, @rmtuser = NULL, @rmtpassword = NULL;"],
    ["current_login", "EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'True', @locallogin = NULL;"],
    ["specified", "EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'False', @locallogin = NULL, @rmtuser = N'u', @rmtpassword = N'p''w';"],
  ] as const)("connects other logins as chosen: %s", (otherLogins, statement) => {
    expect(buildLinkedServerScript(form({ otherLogins, remoteLogin: "u", remotePassword: "p'w" }), false).statements.slice(1)).toEqual([statement]);
  });

  it("maps single logins", () => {
    const statements = buildLinkedServerScript(form({ mappings: [mapping, { ...mapping, localLogin: "DOM\\o'n", impersonate: true }] }), false).statements.slice(2);
    expect(statements).toEqual(["EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'False', @locallogin = N'app', @rmtuser = N'ru', @rmtpassword = N'm@p''s';", "EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'True', @locallogin = N'DOM\\o''n';"]);
  });

  it("scripts only options that differ from the server's defaults", () => {
    const changed = form({ dataAccess: false, rpcOut: true, collationName: "Latin1_General_CI_AS", connectTimeout: "0", queryTimeout: "030", promoteRpcTransactions: false });
    expect(
      buildLinkedServerScript(changed, false)
        .statements.slice(2)
        .map((statement) => statement.replace("EXEC master.dbo.sp_serveroption @server = N'SRV', ", "")),
    ).toEqual([
      "@optname = N'data access', @optvalue = N'false';",
      "@optname = N'rpc out', @optvalue = N'true';",
      "@optname = N'remote proc transaction promotion', @optvalue = N'false';",
      "@optname = N'collation name', @optvalue = N'Latin1_General_CI_AS';",
      "@optname = N'query timeout', @optvalue = N'30';",
    ]);
  });

  it("leaves out a collation name that would reset collation compatibility", () => {
    const statements = buildLinkedServerScript(form({ collationCompatible: true, collationName: "Latin1_General_CI_AS" }), false).statements.slice(2);
    expect(statements).toEqual(["EXEC master.dbo.sp_serveroption @server = N'SRV', @optname = N'collation compatible', @optvalue = N'true';"]);
  });

  it("keeps every password out of masked scripts", () => {
    const values = form({ ...other, providerString: "UID=sa;PWD=pr0v;Encrypt=yes", mappings: [mapping], otherLogins: "specified", remoteLogin: "u", remotePassword: "0ther" });
    expect(linkedServerSecrets(values)).toEqual(["m@p's", "0ther", "pr0v"]);
    for (const build of [buildLinkedServerScript, buildLinkedServerBatch]) {
      const masked = formatSqlServerCreateScript(build(values, true));
      expect(masked).not.toMatch(/pr0v|0ther|m@p/);
      expect(masked).toContain("UID=sa;PWD=******;Encrypt=yes");
      expect(formatSqlServerCreateScript(build(values, false))).toContain("PWD=pr0v");
    }
  });
});

describe("provider string passwords", () => {
  it.each([
    ["PWD=a;UID=b", "PWD=******;UID=b"],
    ["User ID=b; password = a b ;X=1", "User ID=b; password = ******;X=1"],
    ["Password={a;}}b};X=1", "Password=******;X=1"],
    ['Password="a;""b";X=1', "Password=******;X=1"],
    ["Password='a;b'c;X=1", "Password=******;X=1"],
    ['Password="a;b', "Password=******"],
    ['Extended Properties="UID=a;PWD=x;DB=y"', 'Extended Properties="UID=a;PWD=******;DB=y"'],
    ["Jet OLEDB:Database Password=x", "Jet OLEDB:Database Password=******"],
    ["Integrated Security=SSPI;PWD=;X=1", "Integrated Security=SSPI;PWD=;X=1"],
  ])("masks %s", (value, masked) => {
    expect(maskProviderString(value)).toBe(masked);
  });

  it("also redacts the value without its quotes", () => {
    expect(linkedServerSecrets(form({ ...other, providerString: "PWD={a;b}" }))).toEqual(["{a;b}", "a;b"]);
  });
});

describe("linked server batch", () => {
  const batch = buildSqlServerCreateBatch(buildLinkedServerBatch(form({ name: "a'b", rpc: true }), false));

  it("runs outside a transaction, which these procedures refuse", () => {
    expect(batch).not.toMatch(/TRANSACTION;/);
  });

  it("marks the server as created only after adding it, so an existing one is never dropped", () => {
    const steps = ["SET @dbx_created = 0;", "BEGIN TRY", "sp_addlinkedserver", "SET @dbx_created = 1;", "sp_addlinkedsrvlogin", "sp_serveroption", "END TRY\nBEGIN CATCH\nIF @dbx_created = 1\nBEGIN", "sp_dropserver"];
    const positions = steps.map((step) => batch.indexOf(step));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(batch.match(/@dbx_created = 1;/g)).toHaveLength(1);
  });

  it("removes a half-configured server and reports the original error", () => {
    expect(batch.match(/sp_dropserver/g)).toHaveLength(1);
    expect(batch).toMatch(/IF @dbx_created = 1\nBEGIN\nBEGIN TRY\nEXEC master\.dbo\.sp_dropserver @server = N'a''b', @droplogins = N'droplogins';\nEND TRY\nBEGIN CATCH\n--.*\nEND CATCH;\nEND;\nTHROW;\nEND CATCH;$/);
  });
});

describe("linked server form", () => {
  it.each([
    [{}, null],
    [{ name: " " }, "required"],
    [{ type: "other" }, "required"],
    [other, null],
    [{ otherLogins: "specified" }, "required"],
    [{ mappings: [{ ...mapping, remoteUser: "" }] }, "mappingIncomplete"],
    [{ mappings: [{ ...mapping, remoteUser: "", impersonate: true }] }, null],
    [{ mappings: [mapping, { ...mapping, localLogin: "APP" }] }, "mappingDuplicate"],
    [{ queryTimeout: "-1" }, "invalidTimeout"],
    [{ connectTimeout: "1.5" }, "invalidTimeout"],
    [{ connectTimeout: "" }, null],
  ] as Array<[Partial<LinkedServerForm>, string | null]>)("checks %o", (values, problem) => {
    expect(linkedServerFormProblem(form(values))).toBe(problem);
  });
});

describe("properties of an existing server", () => {
  const existing = {
    name: "SRV",
    product: "SQL Server",
    provider: "SQLNCLI",
    data_source: "SRV",
    can_view_provider_string: false,
    collation_compatible: false,
    data_access: true,
    rpc: false,
    rpc_out: false,
    use_remote_collation: true,
    connect_timeout: 0,
    query_timeout: 0,
    promote_rpc_transactions: true,
    lazy_schema_validation: false,
    logins: [],
    default_login: { uses_self_credential: true },
    can_view_all_logins: true,
    can_alter_server: true,
    can_alter_logins: true,
  };
  const statements = (overrides: object) => buildLinkedServerScript(linkedServerPropertiesForm({ ...existing, ...overrides }).form, true).statements;

  it("rebuilds a default SQL Server entry exactly as creating it would", () => {
    expect(statements({})).toEqual(buildLinkedServerScript({ ...emptyLinkedServerForm(), name: "SRV" }, true).statements);
    // The provider string cannot exist for this type, so nothing is missing.
    expect(linkedServerPropertiesForm(existing).unreadable).toEqual({ providerString: false, mappings: false, otherLogins: false });
  });

  it("scripts lazy schema validation only when it is on", () => {
    expect(statements({}).join()).not.toContain("lazy schema validation");
    expect(statements({ lazy_schema_validation: true })).toContain("EXEC master.dbo.sp_serveroption @server = N'SRV', @optname = N'lazy schema validation', @optvalue = N'true';");
  });

  it("keeps a changed network name", () => {
    expect(statements({ data_source: "db01,1444" })[1]).toBe("EXEC master.dbo.sp_setnetname @server = N'SRV', @netname = N'db01,1444';");
  });

  it.each([
    [null, "not_made"],
    [{ uses_self_credential: true }, "current_login"],
    [{ uses_self_credential: false }, "no_context"],
    [{ uses_self_credential: false, remote_user: "u" }, "specified"],
  ])("reads the default mapping %j as %s", (default_login, expected) => {
    expect(linkedServerPropertiesForm({ ...existing, default_login }).form.otherLogins).toBe(expected);
  });

  it("scripts a mapping without a remote user as one without credentials", () => {
    expect(statements({ logins: [{ local_login: "app", uses_self_credential: false }] })).toContain("EXEC master.dbo.sp_addlinkedsrvlogin @rmtsrvname = N'SRV', @useself = N'False', @locallogin = N'app', @rmtuser = NULL, @rmtpassword = NULL;");
  });

  it("reports what a login without permission cannot see", () => {
    const hidden = { ...existing, product: "", can_view_all_logins: false };
    expect(linkedServerPropertiesForm({ ...hidden, default_login: null }).unreadable).toEqual({ providerString: true, mappings: true, otherLogins: true });
    expect(linkedServerPropertiesForm(hidden).unreadable.otherLogins).toBe(false);
    expect(linkedServerPropertiesForm({ ...existing, logins: [{ local_login: null, uses_self_credential: true }] }).unreadable.mappings).toBe(true);
  });
});

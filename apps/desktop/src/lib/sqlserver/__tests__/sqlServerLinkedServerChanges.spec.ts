import { describe, expect, it } from "vitest";
import {
  buildLinkedServerChangeBatch,
  buildLinkedServerChangeScript,
  clearAppliedPasswords,
  linkedServerChanges,
  linkedServerChangeSecrets,
  linkedServerEditForm,
  linkedServerEditProblem,
  linkedServerMappingPassword,
  parseLinkedServerChangeFailure,
  rebaseLinkedServerForm,
} from "../sqlServerLinkedServerChanges";
import { emptyLinkedServerForm, type LinkedServerForm, type LinkedServerLoginMapping } from "../sqlServerLinkedServerScript";

const mapping = (localLogin: string, remoteUser = "", remotePassword = ""): LinkedServerLoginMapping => ({ localLogin, impersonate: !remoteUser, remoteUser, remotePassword });
const existing = (values: Partial<LinkedServerForm> = {}) => linkedServerEditForm({ ...emptyLinkedServerForm(), name: "S'V", mappings: [mapping("app", "remote_app"), mapping("DOM\\ann")], ...values });

/** The statements for an edited copy of `base`, without what they have in common. */
function statements(base: LinkedServerForm, edit: (form: LinkedServerForm) => void, mask = false): string[] {
  const form = linkedServerEditForm(base);
  edit(form);
  expect(linkedServerEditProblem(base, form)).toBeNull();
  return buildLinkedServerChangeScript(linkedServerChanges(base, form), mask).statements.map((statement) => statement.replace(/^EXEC master\.dbo\.(\w+) @(?:server|rmtsrvname) = N'S''V', /, "$1 "));
}

const edited = (base: LinkedServerForm, edit: (form: LinkedServerForm) => void) => {
  const form = linkedServerEditForm(base);
  edit(form);
  return form;
};

describe("linked server changes", () => {
  it("writes nothing for untouched settings, so no password is lost", () => {
    expect(statements(existing({ otherLogins: "specified", remoteLogin: "guest" }), () => {})).toEqual([]);
  });

  it("writes only the mapping that was changed", () => {
    expect(statements(existing({ mappings: [mapping("app", "remote_app"), mapping("etl", "remote_etl")] }), (form) => Object.assign(form.mappings[1], { remoteUser: "new", remotePassword: "p'w" }))).toEqual([
      "sp_addlinkedsrvlogin @useself = N'False', @locallogin = N'etl', @rmtuser = N'new', @rmtpassword = N'p''w';",
    ]);
  });

  it("adds, switches and removes mappings", () => {
    expect(
      statements(existing(), (form) => {
        form.mappings.splice(1, 1);
        form.mappings[0].impersonate = true;
        form.mappings.push(mapping(" new ", "ru", "pw"));
      }),
    ).toEqual(["sp_droplinkedsrvlogin @locallogin = N'DOM\\ann';", "sp_addlinkedsrvlogin @useself = N'True', @locallogin = N'app';", "sp_addlinkedsrvlogin @useself = N'False', @locallogin = N'new', @rmtuser = N'ru', @rmtpassword = N'pw';"]);
  });

  it("takes a password alone as a change", () => {
    expect(statements(existing(), (form) => (form.mappings[0].remotePassword = "n3w"), true)).toEqual(["sp_addlinkedsrvlogin @useself = N'False', @locallogin = N'app', @rmtuser = N'remote_app', @rmtpassword = N'******';"]);
  });

  it("keeps a mapping that was removed and entered again unchanged", () => {
    expect(statements(existing(), (form) => form.mappings.splice(0, 1, mapping("app", "remote_app")))).toEqual([]);
  });

  it.each([
    ["not_made", "sp_droplinkedsrvlogin @locallogin = NULL;"],
    ["no_context", "sp_addlinkedsrvlogin @useself = N'False', @locallogin = NULL, @rmtuser = NULL, @rmtpassword = NULL;"],
    ["specified", "sp_addlinkedsrvlogin @useself = N'False', @locallogin = NULL, @rmtuser = N'u', @rmtpassword = N'pw';"],
  ] as const)("changes how other logins connect: %s", (otherLogins, statement) => {
    expect(statements(existing(), (form) => Object.assign(form, { otherLogins, remoteLogin: "u", remotePassword: "pw" }))).toEqual([statement]);
  });

  it("sets changed options in both directions", () => {
    expect(statements(existing({ rpc: true, queryTimeout: 30 }), (form) => Object.assign(form, { rpc: false, rpcOut: true, connectTimeout: "05", queryTimeout: "" }))).toEqual([
      "sp_serveroption @optname = N'rpc', @optvalue = N'false';",
      "sp_serveroption @optname = N'rpc out', @optvalue = N'true';",
      "sp_serveroption @optname = N'connect timeout', @optvalue = N'5';",
      "sp_serveroption @optname = N'query timeout', @optvalue = N'0';",
    ]);
  });

  it.each([true, false])("switches lazy schema validation: %s", (value) => {
    expect(statements(existing({ lazySchemaValidation: !value }), (form) => (form.lazySchemaValidation = value))).toEqual([`sp_serveroption @optname = N'lazy schema validation', @optvalue = N'${value}';`]);
  });

  it("orders collation name and compatibility so that neither resets the other", () => {
    const compatible = "sp_serveroption @optname = N'collation compatible', @optvalue = ";
    const name = "sp_serveroption @optname = N'collation name', @optvalue = ";
    expect(statements(existing({ collationName: "Old" }), (form) => (form.collationCompatible = true))).toEqual([`${name}NULL;`, `${compatible}N'true';`]);
    expect(statements(existing({ collationCompatible: true }), (form) => Object.assign(form, { collationCompatible: false, collationName: "New" }))).toEqual([`${compatible}N'false';`, `${name}N'New';`]);
    expect(statements(existing({ collationName: "Old" }), (form) => (form.collationName = ""))).toEqual([`${name}NULL;`]);
  });

  it("lists only passwords that would be sent", () => {
    const form = edited(existing(), (form) => {
      form.mappings[0].remotePassword = "one";
      form.mappings[1].remotePassword = "unused";
      form.remotePassword = "unused";
    });
    expect(linkedServerChangeSecrets(existing(), form)).toEqual(["one"]);
  });
});

describe("problems of an edited linked server", () => {
  it.each([
    ["another remote user", (form: LinkedServerForm) => (form.mappings[0].remoteUser = "x"), "passwordRequired"],
    ["another remote user with a password", (form: LinkedServerForm) => Object.assign(form.mappings[0], { remoteUser: "x", remotePassword: "p" }), null],
    ["a mapping replaced by one with another case", (form: LinkedServerForm) => form.mappings.splice(0, 1, mapping("APP", "remote_app")), "passwordRequired"],
    ["another default login", (form: LinkedServerForm) => (form.remoteLogin = "x"), "passwordRequired"],
    ["no default login", (form: LinkedServerForm) => (form.remoteLogin = " "), "required"],
    ["no remote user", (form: LinkedServerForm) => (form.mappings[0].remoteUser = ""), "mappingIncomplete"],
    ["an empty row", (form: LinkedServerForm) => form.mappings.push({ ...mapping(""), impersonate: false }), "mappingIncomplete"],
    ["a login mapped twice", (form: LinkedServerForm) => form.mappings.push(mapping("APP")), "mappingDuplicate"],
    ["a negative timeout", (form: LinkedServerForm) => (form.queryTimeout = "-1"), "invalidTimeout"],
  ])("checks %s", (_name, edit, problem) => {
    const base = existing({ otherLogins: "specified", remoteLogin: "guest" });
    expect(
      linkedServerEditProblem(
        base,
        edited(base, (form) => void edit(form)),
      ),
    ).toBe(problem);
  });

  it("does not object to an existing mapping without credentials", () => {
    const base = existing({ mappings: [{ ...mapping("app"), impersonate: false }] });
    expect(linkedServerEditProblem(base, linkedServerEditForm(base))).toBeNull();
    expect(linkedServerMappingPassword(base, base.mappings[0])).toBeNull();
  });
});

describe("a batch that fails halfway", () => {
  const base = existing();
  const form = edited(base, (form) => {
    form.mappings[0].remotePassword = "n3w";
    form.rpc = true;
    form.rpcOut = true;
  });
  const changes = linkedServerChanges(base, form);

  it("numbers the statements outside a transaction and masks passwords", () => {
    const [batch] = buildLinkedServerChangeBatch(changes, true).statements;
    expect(batch.match(/SET @dbx_step = \d;\nEXEC master\.dbo\.\w+/g)).toEqual(["SET @dbx_step = 1;\nEXEC master.dbo.sp_addlinkedsrvlogin", "SET @dbx_step = 2;\nEXEC master.dbo.sp_serveroption", "SET @dbx_step = 3;\nEXEC master.dbo.sp_serveroption"]);
    expect(batch).not.toMatch(/n3w|TRANSACTION/);
    expect(buildLinkedServerChangeBatch(changes, false).statements[0]).toContain("N'n3w'");
  });

  it("reads the step and the original error back", () => {
    expect(parseLinkedServerChangeFailure("Token error: '[dbx:2:15247]No\npermission.[/dbx]' on server X (code: 50000)")).toEqual({ applied: 1, message: "No\npermission. (15247)" });
    expect(parseLinkedServerChangeFailure("connection lost")).toEqual({ applied: null, message: "connection lost" });
    // The password "2" was redacted.
    expect(parseLinkedServerChangeFailure("[dbx:******:15******47]No.[/dbx]")).toEqual({ applied: null, message: "No." });
  });

  it("keeps only what did not take effect", () => {
    const current = existing({ rpc: true });
    const rest = rebaseLinkedServerForm(clearAppliedPasswords(form, changes.slice(0, 2)), base, current);
    expect(linkedServerChanges(current, rest).map((change) => change.target)).toEqual([{ type: "option", option: "rpcOut" }]);
  });

  it("does not undo what somebody else changed meanwhile", () => {
    const current = existing({ dataAccess: false, otherLogins: "no_context", mappings: [mapping("app", "remote_app"), mapping("theirs")] });
    const rest = rebaseLinkedServerForm(form, base, current);
    expect(linkedServerChanges(current, rest).map((change) => change.target)).toEqual([
      { type: "mapping", login: "app" },
      { type: "option", option: "rpc" },
      { type: "option", option: "rpcOut" },
    ]);
  });

  it("keeps added and removed mappings that are still pending", () => {
    const pending = edited(base, (form) => {
      form.mappings.shift();
      form.mappings.push(mapping("new", "ru", "pw"));
    });
    const targets = (current: LinkedServerForm) => linkedServerChanges(current, rebaseLinkedServerForm(pending, base, current)).map((change) => change.target);
    expect(targets(base)).toEqual([
      { type: "dropMapping", login: "app" },
      { type: "mapping", login: "new" },
    ]);
    expect(targets(existing({ mappings: [mapping("DOM\\ann")] }))).toEqual([{ type: "mapping", login: "new" }]);
  });
});

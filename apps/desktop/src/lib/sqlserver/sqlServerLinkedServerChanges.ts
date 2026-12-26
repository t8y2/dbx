import { sqlServerStringLiteral, type SqlServerCreateScript } from "./sqlServerCreateScript";
import { execute, isTimeout, LINKED_SERVER_FLAGS, LINKED_SERVER_TIMEOUTS, loginMapping, otherLoginsStatement, type LinkedServerForm, type LinkedServerFormProblem, type LinkedServerLoginMapping } from "./sqlServerLinkedServerScript";

export type LinkedServerOption = (typeof LINKED_SERVER_FLAGS)[number][1] | (typeof LINKED_SERVER_TIMEOUTS)[number][1] | "collationName";

/** What one statement changes, for telling the user how far a failed batch came. */
export type LinkedServerChangeTarget = { type: "dropMapping" | "mapping"; login: string } | { type: "otherLogins" } | { type: "option"; option: LinkedServerOption };

export interface LinkedServerChange {
  target: LinkedServerChangeTarget;
  statement: (mask: boolean) => string;
}

export type LinkedServerEditProblem = LinkedServerFormProblem | "passwordRequired";

/** A copy to edit. An empty password stands for the existing one, which cannot be read. */
export function linkedServerEditForm(form: LinkedServerForm): LinkedServerForm {
  return { ...form, remotePassword: "", mappings: form.mappings.map((mapping) => ({ ...mapping, remotePassword: "", existing: true })) };
}

function mappingFor(form: LinkedServerForm, login: string): LinkedServerLoginMapping | undefined {
  return form.mappings.find((mapping) => mapping.localLogin === login);
}

const loginOf = (mapping: LinkedServerLoginMapping) => (mapping.existing ? mapping.localLogin : mapping.localLogin.trim());

function mappingChanged(base: LinkedServerForm, mapping: LinkedServerLoginMapping): boolean {
  const before = mappingFor(base, loginOf(mapping));
  if (!before || before.impersonate !== mapping.impersonate) return true;
  return !mapping.impersonate && (before.remoteUser.trim() !== mapping.remoteUser.trim() || !!mapping.remotePassword);
}

function otherLoginsChanged(base: LinkedServerForm, form: LinkedServerForm): boolean {
  if (base.otherLogins !== form.otherLogins) return true;
  return form.otherLogins === "specified" && (base.remoteLogin.trim() !== form.remoteLogin.trim() || !!form.remotePassword);
}

/** The server resets the collation name when collation compatibility is switched on. */
function collationNameOf(base: LinkedServerForm, form: LinkedServerForm): string {
  if (!form.collationCompatible) return form.collationName.trim();
  return base.collationCompatible ? base.collationName.trim() : "";
}

/**
 * Whether the existing password stays or has to be typed again, because writing
 * a mapping replaces it. Null when there is none to lose.
 */
export function linkedServerMappingPassword(base: LinkedServerForm, mapping: LinkedServerLoginMapping): "kept" | "required" | null {
  const login = loginOf(mapping).toLowerCase();
  if (mapping.impersonate || !base.mappings.some((before) => before.localLogin.toLowerCase() === login && before.remoteUser)) return null;
  return mappingChanged(base, mapping) ? "required" : "kept";
}

export function linkedServerOtherLoginsPassword(base: LinkedServerForm, form: LinkedServerForm): "kept" | "required" | null {
  if (form.otherLogins !== "specified" || base.otherLogins !== "specified") return null;
  return otherLoginsChanged(base, form) ? "required" : "kept";
}

export function linkedServerEditProblem(base: LinkedServerForm, form: LinkedServerForm): LinkedServerEditProblem | null {
  const changed = form.mappings.filter((mapping) => mappingChanged(base, mapping));
  if (changed.some((mapping) => !loginOf(mapping) || (!mapping.impersonate && !mapping.remoteUser.trim()))) return "mappingIncomplete";
  const key = (mapping: LinkedServerLoginMapping) => loginOf(mapping).toLowerCase();
  if (form.mappings.some((mapping, index) => !mapping.existing && form.mappings.some((other, position) => position !== index && key(other) === key(mapping)))) return "mappingDuplicate";
  if (changed.some((mapping) => !mapping.remotePassword && linkedServerMappingPassword(base, mapping) === "required")) return "passwordRequired";
  if (form.otherLogins === "specified" && otherLoginsChanged(base, form)) {
    if (!form.remoteLogin.trim()) return "required";
    if (!form.remotePassword && linkedServerOtherLoginsPassword(base, form) === "required") return "passwordRequired";
  }
  if (!isTimeout(form.connectTimeout) || !isTimeout(form.queryTimeout)) return "invalidTimeout";
  return null;
}

/**
 * The statements that turn `base` into `form`, and nothing else: a mapping that
 * was not changed must not be written, because that would erase its password.
 */
export function linkedServerChanges(base: LinkedServerForm, form: LinkedServerForm): LinkedServerChange[] {
  const server = sqlServerStringLiteral(base.name);
  const option = (key: LinkedServerOption, name: string, value: string | null): LinkedServerChange => ({
    target: { type: "option", option: key },
    statement: () =>
      execute("sp_serveroption", [
        ["server", server],
        ["optname", sqlServerStringLiteral(name)],
        ["optvalue", value === null ? "NULL" : sqlServerStringLiteral(value)],
      ]),
  });
  const kept = new Set(form.mappings.map(loginOf));
  const collationName = collationNameOf(base, form);
  const collation = collationName === base.collationName.trim() ? [] : [option("collationName", "collation name", collationName || null)];
  const flags = LINKED_SERVER_FLAGS.filter(([, key]) => form[key] !== base[key]).map(([name, key]) => option(key, name, String(form[key])));

  return [
    ...base.mappings
      .filter((mapping) => !kept.has(mapping.localLogin))
      .map(({ localLogin }): LinkedServerChange => ({
        target: { type: "dropMapping", login: localLogin },
        statement: () =>
          execute("sp_droplinkedsrvlogin", [
            ["rmtsrvname", server],
            ["locallogin", sqlServerStringLiteral(localLogin)],
          ]),
      })),
    ...form.mappings
      .filter((mapping) => mappingChanged(base, mapping))
      .map((mapping): LinkedServerChange => ({
        target: { type: "mapping", login: loginOf(mapping) },
        statement: (mask) => loginMapping(server, loginOf(mapping), mapping.impersonate ? "self" : { user: mapping.remoteUser.trim(), password: mapping.remotePassword }, mask),
      })),
    ...(otherLoginsChanged(base, form) ? [{ target: { type: "otherLogins" }, statement: (mask) => otherLoginsStatement(form, server, mask) } satisfies LinkedServerChange] : []),
    // Setting either of these two can reset the other, so the one that has to last comes last.
    ...(form.collationCompatible ? [...collation, ...flags] : [...flags, ...collation]),
    ...LINKED_SERVER_TIMEOUTS.filter(([, key]) => Number(form[key]) !== Number(base[key])).map(([name, key]) => option(key, name, String(Number(form[key])))),
  ];
}

/** Passwords the changes contain, for redacting errors and for telling the user they are left out. */
export function linkedServerChangeSecrets(base: LinkedServerForm, form: LinkedServerForm): string[] {
  return [...form.mappings.filter((mapping) => !mapping.impersonate && mappingChanged(base, mapping)).map((mapping) => mapping.remotePassword), ...(form.otherLogins === "specified" ? [form.remotePassword] : [])].filter(Boolean);
}

export function buildLinkedServerChangeScript(changes: readonly LinkedServerChange[], mask: boolean): SqlServerCreateScript {
  return { transactional: false, statements: changes.map((change) => change.statement(mask)) };
}

/**
 * What is actually executed. These procedures refuse to run in a transaction,
 * so the error has to carry the number of the statement that failed.
 */
export function buildLinkedServerChangeBatch(changes: readonly LinkedServerChange[], mask: boolean): SqlServerCreateScript {
  return {
    transactional: false,
    statements: [
      [
        "DECLARE @dbx_step int;",
        "SET @dbx_step = 0;",
        "BEGIN TRY",
        ...changes.flatMap((change, index) => [`SET @dbx_step = ${index + 1};`, change.statement(mask)]),
        "END TRY",
        "BEGIN CATCH",
        "DECLARE @dbx_error nvarchar(2048);",
        "SET @dbx_error = N'[dbx:' + CONVERT(nvarchar(10), @dbx_step) + N':' + CONVERT(nvarchar(10), ERROR_NUMBER()) + N']' + LEFT(ERROR_MESSAGE(), 1900) + N'[/dbx]';",
        "THROW 50000, @dbx_error, 1;",
        "END CATCH;",
      ].join("\n"),
    ],
  };
}

export interface LinkedServerChangeFailure {
  /** How many changes took effect before the failing one, or null when the server did not report it. */
  applied: number | null;
  message: string;
}

export function parseLinkedServerChangeFailure(error: string): LinkedServerChangeFailure {
  const match = /\[dbx:(\d+):(\d+)\](.*)\[\/dbx\]/s.exec(error);
  if (match) return { applied: Math.max(Number(match[1]) - 1, 0), message: `${match[3].trim()} (${match[2]})` };
  // Redacting a very short password can garble the marker.
  return { applied: null, message: error.replace(/\[dbx:[^\]]*\]|\[\/dbx\]/g, "") };
}

/** Forgets the passwords that are stored on the server by now, so they are not written again. */
export function clearAppliedPasswords(form: LinkedServerForm, applied: readonly LinkedServerChange[]): LinkedServerForm {
  const logins = new Set(applied.flatMap(({ target }) => (target.type === "mapping" ? [target.login] : [])));
  return {
    ...form,
    remotePassword: applied.some(({ target }) => target.type === "otherLogins") ? "" : form.remotePassword,
    mappings: form.mappings.map((mapping) => (logins.has(loginOf(mapping)) ? { ...mapping, remotePassword: "" } : mapping)),
  };
}

/**
 * Carries the user's own changes over to freshly read settings. Everything the
 * user did not touch follows the server, so somebody else's change is not undone.
 */
export function rebaseLinkedServerForm(form: LinkedServerForm, before: LinkedServerForm, current: LinkedServerForm): LinkedServerForm {
  const result = linkedServerEditForm(current);
  const keep = <K extends keyof LinkedServerForm>(key: K) => {
    if (form[key] !== before[key]) result[key] = form[key];
  };
  for (const [, key] of LINKED_SERVER_FLAGS) keep(key);
  for (const [, key] of LINKED_SERVER_TIMEOUTS) keep(key);
  keep("collationName");
  if (otherLoginsChanged(before, form)) {
    const { otherLogins, remoteLogin, remotePassword } = form;
    Object.assign(result, { otherLogins, remoteLogin, remotePassword });
  }

  const mine = (login: string) => form.mappings.find((mapping) => loginOf(mapping) === login);
  result.mappings = [
    ...result.mappings.flatMap((mapping) => {
      const own = mine(mapping.localLogin);
      if (!own) return mappingFor(before, mapping.localLogin) ? [] : [mapping];
      return [mappingChanged(before, own) ? { ...own, localLogin: mapping.localLogin, existing: true } : mapping];
    }),
    ...form.mappings.filter((mapping) => mappingChanged(before, mapping) && !mappingFor(current, loginOf(mapping))).map((mapping) => ({ ...mapping, existing: false })),
  ];
  return result;
}

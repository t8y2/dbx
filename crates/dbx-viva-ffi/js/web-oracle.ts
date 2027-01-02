// The entry of web-oracle.js: what the web client does with Oracle beyond the core, by its
// own code. oracle.rs runs it and answers what it asks of the database.
import { executeOracleConstraintPlan, oracleConstraintDefinitionFromInfo, prepareOracleConstraintPlan } from "@/lib/database/oracleConstraints";
import { executeOracleForeignKeyCreatePlan, executeOracleForeignKeyPlan, prepareOracleForeignKeyCreatePlan, prepareOracleForeignKeyPlan, readOracleForeignKeyDefinitions } from "@/lib/database/oracleForeignKeys";
import { executeOracleTriggerStructurePlan, readOracleTriggerSource } from "@/lib/database/oracleTriggerPlan";
import { prepareOracleTriggerStructurePlan } from "@/lib/database/oracleTriggerStructurePlan";
import { inspectExactOracleTriggerSource } from "@/lib/table/objectSourceLoad";
import { canEditStructuredTriggerDraft, createTriggerDrafts } from "@/lib/table/tableStructureEditorState";
import { alterOracleDatabaseLinkSql, createOceanBaseDatabaseLinkSql, createOracleDatabaseLinkSql, dropOracleDatabaseLinkSql, oracleDatabaseLinksFromResult, oracleDatabaseLinksSql, redactOracleDatabaseLinkError, testOracleDatabaseLinkSql } from "@/lib/database/oracleDatabaseLinks";
import { loadOracleSecurity, oracleGrantSources, oracleObjectGrantSources, ORACLE_SECURITY_ROW_LIMIT } from "@/lib/database/oracleSecurity";
import { buildOracleObjectAuthorizationPlan, createOracleUserAdminActions, oracleDirectGrantsSql, oracleGrantObjectsSql } from "@/lib/database/oracleUserAdmin";
import * as api from "./oracle-host";
import { connected } from "./oracle-stores";

export { answer, questions } from "./oracle-host";

let reply: Promise<string>;

/** Start on a request. It waits while there are questions. */
export function prepare(json: string): void {
  const request = JSON.parse(json);
  reply = actions[request.action as keyof typeof actions](request).then((result) => JSON.stringify(result ?? null));
}

export const prepared = () => reply;

const actions = { foreignKeys, planForeignKeys, applyForeignKeys, constraints, planConstraint, applyConstraint, triggerSources, planTriggers, applyTriggers, links, linkSql, linkError, security, principal, userSql, grantObjects };

async function foreignKeys({ target }: any) {
  return readOracleForeignKeyDefinitions(target);
}

/** A table that is not there yet is made with its keys; the checks come first. */
async function planForeignKeys({ target, options, changes, creating }: any) {
  const plan = creating ? await prepareOracleForeignKeyCreatePlan(target, options, changes) : await prepareOracleForeignKeyPlan(target, options, changes);
  return { plan, statements: plan.statements, unverified: "unverified" in plan ? plan.unverified : [] };
}

async function applyForeignKeys({ plan, creating, timeoutSecs }: any) {
  const run = creating ? executeOracleForeignKeyCreatePlan : executeOracleForeignKeyPlan;
  return run(plan, timeoutSecs, () => true);
}

/** The constraints of a table, with what can be edited of each CHECK and UNIQUE. */
async function constraints({ target }: any) {
  const list = await api.listConstraints(target.connectionId, target.database, target.schema, target.tableName);
  return list.map((info: any) => {
    let definition;
    try {
      definition = oracleConstraintDefinitionFromInfo(info, target);
    } catch {
      definition = undefined; // it is only listed
    }
    return { ...info, editable: definition };
  });
}

/** The change of addOracleConstraint and editOracleConstraint of TableStructureEditor.vue.
 * What was read is spread, as its parts are compared in their order. */
function constraintChange({ original, kind, name, expression, columns, state, dropped, policy }: any, { schema, tableName }: any) {
  const change: any = { original, target: null };
  if (kind === "unique") change.indexPolicy = policy;
  if (dropped) return change;
  const index = { owner: schema, name: "", tableOwner: schema, tableName, sharing: "exclusive", metadataComplete: false, indexType: "NORMAL", uniqueness: "UNIQUE", status: "VALID", partitioned: false, visibility: "VISIBLE", secondary: "N", columns: [], directions: [], keyIsExpression: [], includedColumns: [], newNameAvailable: false };
  const definition = original ? { ...original.definition } : kind === "check" ? { name, expression, state } : { name, columns, state, relyRaw: "NULL", index };
  Object.assign(definition, kind === "check" ? { name, expression } : { name, columns });
  definition.state = { ...definition.state, ...state };
  change.target = { kind, definition };
  return change;
}

async function planConstraint({ target, options, edit }: any) {
  const plan = await prepareOracleConstraintPlan(target, options, constraintChange(edit, target));
  return { plan, statements: plan.statements, unverified: [] };
}

async function applyConstraint({ plan, timeoutSecs }: any) {
  return executeOracleConstraintPlan(plan, timeoutSecs, () => true);
}

/** What the editing of the triggers of a table needs of each: its source, which a change is
 * compared with, and whether the form can write it. */
async function triggerSources({ connection, target }: any) {
  connected(connection);
  const list = await api.listTriggers(target.connectionId, target.database, target.schema, target.tableName, undefined, { identityMode: "exact" });
  return Promise.all(
    createTriggerDrafts(list).map(async (draft: any) => {
      const metadata = draft.original.oracle_metadata;
      if (!metadata) return { name: draft.name, original: draft.original };
      const loaded = await readOracleTriggerSource({ connectionId: target.connectionId, database: target.database, owner: metadata.owner, name: metadata.name, executionSchema: target.schema });
      if (!loaded.snapshot?.exists) return { name: draft.name, original: draft.original };
      const inspected = await inspectExactOracleTriggerSource(loaded.snapshot.raw, metadata.owner, metadata.name);
      draft.loadedOracleSource = loaded.snapshot.raw.source;
      draft.loadedOracleStructured = inspected.triggerSource.complete && inspected.triggerSource.prepared?.structuredEditable === true;
      return { name: draft.name, original: draft.original, owner: metadata.owner, source: draft.loadedOracleSource, structured: draft.loadedOracleStructured, editable: canEditStructuredTriggerDraft(target.databaseType, draft) };
    }),
  );
}

/** The preview of refreshSqlPreview of TableStructureEditor.vue, with the drafts of triggers. */
async function triggerPlan({ connection, target, options, triggers, creating }: any) {
  connected(connection);
  const built = creating ? await api.buildCreateTableSql(options) : await api.buildTableStructureChangeSql(options);
  if (built.warnings.length) throw new Error(built.warnings.join("\n"));
  if (!built.triggerOperations?.length) throw new Error("Update the trigger SQL provider and regenerate the table preview; exact trigger operations are missing");
  return prepareOracleTriggerStructurePlan({
    target: { connectionId: target.connectionId, database: target.database, owner: target.schema, tableName: target.tableName, executionSchema: target.schema, parentType: "TABLE", databaseType: target.databaseType, newTable: creating },
    statements: built.statements,
    operations: built.triggerOperations,
    triggers,
  });
}

async function planTriggers(request: any) {
  const plan = await triggerPlan(request);
  return { plan: request, statements: plan.statements, unverified: [] };
}

/** The plan is made again where it runs: the code knows its own only. */
async function applyTriggers({ plan: request, statements, timeoutSecs }: any) {
  const plan = await triggerPlan(request);
  if (JSON.stringify(plan.statements) !== JSON.stringify(statements)) throw new Error("The trigger SQL differs from the confirmed preview; regenerate it");
  const result = await executeOracleTriggerStructurePlan(plan, { confirmed: true, isCurrent: () => true, timeoutSecs });
  return {
    steps: result.steps.map(({ sql, state, error, trigger }: any) => ({ sql, state, error: error || (["invalid", "mismatch"].includes(trigger?.verification) ? trigger.verification : undefined), failed: ["invalid", "mismatch"].includes(trigger?.verification) })),
  };
}

/** The links of OracleDatabaseLinksDialog.vue, and the user they are listed for. */
async function links({ target }: any) {
  const ask = (sql: string, maxRows: number) => api.executeQuery(target.connectionId, target.database, sql, undefined, undefined, { maxRows, timeoutSecs: 15 });
  const list = await ask(oracleDatabaseLinksSql(target.databaseType), 10000);
  const identity = await ask("SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL", 1);
  return { links: oracleDatabaseLinksFromResult(list), user: String(identity.rows[0]?.[0] || "") };
}

/** The statement of its form, or the test of a link. */
async function linkSql({ target, mode, link, form }: any) {
  const oceanbase = target.databaseType === "oceanbase-oracle";
  if (mode === "create") {
    const input = { name: form.name.trim(), username: form.username.trim(), password: form.password, host: form.host, public: form.public };
    return oceanbase ? createOceanBaseDatabaseLinkSql({ ...input, tenant: form.tenant, protocol: form.protocol, cluster: form.protocol === "OB" ? form.cluster : undefined }) : createOracleDatabaseLinkSql(input);
  }
  if (mode === "alter") return alterOracleDatabaseLinkSql(link, form.password);
  if (mode === "drop") return dropOracleDatabaseLinkSql(link, target.databaseType);
  return testOracleDatabaseLinkSql(link, target.databaseType);
}

async function linkError({ error, secret }: any) {
  return redactOracleDatabaseLinkError(error, secret);
}

/** What loadUsers of DatabaseUserAdmin.vue lists of Oracle. The snapshot comes back with
 * the questions about one of the principals. */
async function security({ connection, target }: any) {
  const snapshot = await loadOracleSecurity((sql) => api.executeQuery(target.connectionId, target.database, sql, undefined, undefined, { maxRows: ORACLE_SECURITY_ROW_LIMIT }), connection);
  const names = new Set([...snapshot.currentUser.rows, ...snapshot.users.rows.map((user) => user.name), ...snapshot.roles.rows.map((role) => role.name), "PUBLIC"]);
  const detail = (name: string) => {
    if (snapshot.roles.rows.some((role) => role.name === name)) return "Role";
    const account = snapshot.users.rows.find((row) => row.name === name);
    return account ? account.accountStatus || "Account status unavailable" : "";
  };
  return { snapshot, principals: [...names].filter(Boolean).map((name) => ({ name, detail: detail(name) })).concat({ name: "", detail: "" }) };
}

/** What OracleSecurityDetails.vue shows of a principal, and what can be done with it. */
async function principal({ snapshot, name, target }: any) {
  const sources = name ? oracleGrantSources(snapshot, name) : { grants: oracleObjectGrantSources(snapshot), bounded: false };
  const actions = createOracleUserAdminActions(snapshot, name, target.databaseType === "oracle");
  return {
    sql: name ? oracleDirectGrantsSql(snapshot, name).join("\n") : "",
    incomplete: sources.bounded || Object.values(snapshot).some((read: any) => !["ok", "empty"].includes(read.state) || read.visibility === "limited"),
    bounded: sources.bounded,
    sources: sources.grants.map(({ grant, kind, source, rolePath }: any) => ({
      privilege: grant.privilege,
      kind,
      owner: grant.owner ?? "",
      name: grant.objectName ?? "",
      column: grant.columnName ?? "",
      source,
      grantee: grant.grantee,
      grantor: "grantor" in grant ? (grant.grantor ?? "") : null,
      rolePath: rolePath.join(" → "),
      option: !!("adminOption" in grant ? grant.adminOption : grant.grantable),
    })),
    memberships: snapshot.roleGrants.rows.filter((row: any) => !name || row.grantee === name || row.role === name),
    login: !!actions?.alterLoginSql,
    password: !!actions?.alterPasswordSql,
    oldPassword: !!actions?.supportsOldPassword,
    edits: !!actions?.grantPrivilegesSql,
    isRole: snapshot.roles.rows.some((role: any) => role.name === name),
    profile: snapshot.users.rows.find((row: any) => row.name === name)?.profile ?? "",
    passwordRequired: snapshot.roles.rows.find((row: any) => row.name === name)?.authentication ?? null,
    reads: Object.entries(snapshot).map(([section, read]: any) => ({ section, state: read.state, rows: read.rows.length, complete: read.visibility === "complete", truncated: !!read.truncated, message: read.message ?? "", source: read.source })),
  };
}

/** The statements of a change, as the buttons of DatabaseUserAdmin.vue write them. */
async function userSql({ snapshot, name, change, target }: any) {
  const actions = createOracleUserAdminActions(snapshot, name, target.databaseType === "oracle")!;
  const user = { user: name, host: "" };
  const one = (sql: string) => [{ label: name, sql }];
  if (change.kind === "lock" || change.kind === "unlock") return one(actions.alterLoginSql!(user, change.kind === "unlock"));
  // The passwords are not shown, as the web client does not show them.
  if (change.kind === "password") return [{ label: name, sql: actions.alterPasswordSql!(user, change.password, change.oldPassword || undefined), shown: actions.alterPasswordSql!(user, "***", change.oldPassword ? "***" : "") }];
  const revoke = change.kind === "revoke";
  if (change.scope === "table") {
    const selections = change.access.map((access: any) => ({ database: access.database, preset: access.level, privileges: access.privileges, tables: (access.tables ?? []).map((table: any) => ({ name: table.name, objectType: table.type })) }));
    return buildOracleObjectAuthorizationPlan(actions, name, selections, change.grantable, revoke).steps.map(({ label, sql }) => ({ label, sql }));
  }
  const build = (revoke ? actions.revokePrivilegesSql : actions.grantPrivilegesSql)!;
  return one(build({ user, privileges: change.privileges, database: "", table: "", grantOption: change.grantable, scope: change.scope, role: change.role }));
}

async function grantObjects({ target, owner }: any) {
  const result = await api.executeQuery(target.connectionId, "", oracleGrantObjectsSql(owner), undefined, undefined, { maxRows: ORACLE_SECURITY_ROW_LIMIT });
  return result.rows.map((row: any) => ({ schema: owner, name: String(row[0]), type: String(row[1]) }));
}

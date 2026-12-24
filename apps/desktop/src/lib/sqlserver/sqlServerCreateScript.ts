import { quoteSqlServerIdentifier } from "@/lib/database/sqlServerLinkedServers";

export { quoteSqlServerIdentifier };

const MASKED_SECRET = "N'******'";

export interface SqlServerCreateScript {
  /** Each entry must be valid inside a larger batch; wrap CREATE SCHEMA and similar with `sqlServerDynamicStatement`. */
  statements: string[];
  /** Set to false when a statement refuses to run in a transaction, such as sp_addlinkedserver. */
  transactional?: boolean;
}

export function sqlServerStringLiteral(value: string): string {
  return `N'${value.replace(/'/g, "''")}'`;
}

/** Previews, confirmations and generated scripts must be built with `mask` so a password never leaves the form. */
export function sqlServerSecretLiteral(value: string, mask: boolean): string {
  return mask ? MASKED_SECRET : sqlServerStringLiteral(value);
}

/** Runs a statement that must start its own batch, optionally in another database. */
export function sqlServerDynamicStatement(statement: string, database?: string): string {
  const procedure = database ? `${quoteSqlServerIdentifier(database)}.sys.sp_executesql` : "sys.sp_executesql";
  return `EXEC ${procedure} ${sqlServerStringLiteral(statement)};`;
}

/** The text sent to the server. Transactional scripts leave nothing behind when any statement fails. */
export function buildSqlServerCreateBatch(script: SqlServerCreateScript): string {
  const body = script.statements.join("\n");
  if (script.transactional === false || script.statements.length < 2) return body;
  // This text runs on the user's own session, where a SET option would outlive the batch.
  const restore = "IF @dbx_xact_abort = 0 SET XACT_ABORT OFF;";
  return ["DECLARE @dbx_xact_abort int = @@OPTIONS & 16384;", "SET XACT_ABORT ON;", "BEGIN TRY", "BEGIN TRANSACTION;", body, "COMMIT TRANSACTION;", "END TRY", "BEGIN CATCH", "IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;", restore, "THROW;", "END CATCH;", restore].join("\n");
}

/** The readable form shown to the user, one batch per statement as SSMS scripts it. */
export function formatSqlServerCreateScript(script: SqlServerCreateScript): string {
  return script.statements.map((statement) => `${statement}\nGO\n`).join("\n");
}

export function redactSqlServerSecrets(message: string, secrets: readonly string[]): string {
  return (
    secrets
      .filter(Boolean)
      .flatMap((secret) => [secret.replace(/'/g, "''"), secret])
      // Longest first, or a secret that starts with another one would keep its tail.
      .sort((a, b) => b.length - a.length)
      .reduce((text, secret) => text.split(secret).join("******"), message)
  );
}

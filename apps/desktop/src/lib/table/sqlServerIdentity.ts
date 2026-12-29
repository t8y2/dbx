import type { BackendErrorTranslate } from "@/i18n/backend-errors";
import type { ColumnInfo } from "@/types/database";

export interface SqlServerIdentityDisplayInfo {
  seed: string;
  increment: string;
  currentValue: string | null;
}

export function hasStructuredSqlServerIdentityMetadata(column: Pick<ColumnInfo, "identity_seed" | "identity_increment" | "identity_current"> | null | undefined): boolean {
  if (!column) return false;
  return Boolean(column.identity_seed?.trim() || column.identity_increment?.trim() || column.identity_current?.trim());
}

export function parseSqlServerIdentityInfo(column: Pick<ColumnInfo, "extra" | "identity_seed" | "identity_increment" | "identity_current"> | null | undefined): SqlServerIdentityDisplayInfo | null {
  if (!column) return null;
  const structuredSeed = column.identity_seed?.trim() || null;
  const structuredIncrement = column.identity_increment?.trim() || null;
  const structuredCurrent = column.identity_current?.trim() || null;
  const extraMatch = column.extra?.match(/identity\s*\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/i);
  const hasIdentityExtra = Boolean(extraMatch || column.extra?.toLowerCase().includes("identity"));

  if (!structuredSeed && !structuredIncrement && !structuredCurrent && !hasIdentityExtra) {
    return null;
  }

  return {
    seed: structuredSeed ?? extraMatch?.[1] ?? "1",
    increment: structuredIncrement ?? extraMatch?.[2] ?? "1",
    currentValue: structuredCurrent,
  };
}

/**
 * Mirrors Rust `normalize_sqlserver_identity_reseed_value`: accepts a signed
 * decimal integer up to 38 digits (matching SQL Server bigint / decimal(38,0)).
 */
export function normalizeSqlServerIdentityReseedValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(-?)(\d{1,38})$/.exec(trimmed);
  if (!match) return null;
  const sign = match[1];
  const stripped = match[2].replace(/^0+/, "");
  if (!stripped) return "0";
  return `${sign}${stripped}`;
}

export function isSqlServerIdentityReseedModified(originalCurrent: string | null | undefined, draftCurrent: string | undefined): boolean {
  if (draftCurrent === undefined) return false;
  const originalNorm = originalCurrent ? normalizeSqlServerIdentityReseedValue(originalCurrent) : null;
  const trimmed = draftCurrent.trim();
  if (!trimmed) return originalNorm !== null;
  const draftNorm = normalizeSqlServerIdentityReseedValue(trimmed);
  if (draftNorm === null) return true;
  return draftNorm !== originalNorm;
}

export function isSqlServerIdentityReseedInputValid(originalCurrent: string | null | undefined, draftCurrent: string | undefined): boolean {
  if (draftCurrent === undefined) return true;
  const trimmed = draftCurrent.trim();
  if (!trimmed) return !originalCurrent?.trim();
  return normalizeSqlServerIdentityReseedValue(trimmed) !== null;
}

export function translateSqlServerIdentityWarning(t: BackendErrorTranslate, warning: string): string {
  if (warning === "SQL Server tables can have only one identity column.") {
    return t("structureEditor.sqlServerIdentitySingleColumn");
  }
  const zeroIncrement = /^SQL Server identity column "([\s\S]*)" increment cannot be 0\.$/.exec(warning);
  if (zeroIncrement) {
    return t("structureEditor.sqlServerIdentityZeroIncrement", { column: zeroIncrement[1] });
  }
  const invalidReseed = /^SQL Server identity column "([\s\S]*)" reseed value must be an integer\.$/.exec(warning);
  if (invalidReseed) {
    return t("structureEditor.sqlServerIdentityReseedIntegerHint", { column: invalidReseed[1] });
  }
  const existingChange = /^Changing SQL Server IDENTITY for existing column "([\s\S]*)" is not supported from this editor\.$/.exec(warning);
  if (existingChange) {
    return t("structureEditor.sqlServerIdentityExistingUnsupported", { column: existingChange[1] });
  }
  return warning;
}

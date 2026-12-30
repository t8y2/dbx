import type { SourceIdentitySnapshot } from "./objectSourceIdentity";
export type PackagePart = "PACKAGE" | "PACKAGE_BODY";
export const packageParts: readonly PackagePart[] = ["PACKAGE", "PACKAGE_BODY"];
export interface PackagePage {
  content: string;
  baseline: string;
  draft: string;
  editing: boolean;
  editable: boolean;
  error: string;
  saveError: string;
  identity?: SourceIdentitySnapshot;
}
export function dirtyPackagePage(page: PackagePage | undefined) {
  return !!page?.editing && page.draft !== page.baseline;
}
export function readyPackagePage(page: PackagePage | undefined) {
  return !!page?.identity && page.editable && !page.error && page.editing && !!page.draft.trim();
}
// The two DDL operations cannot be rolled back together. Do not submit the
// body after cancellation, a header failure, or losing the original dialog.
export async function compilePackagePair(save: (part: PackagePart) => Promise<boolean>, current: () => boolean) {
  for (const part of packageParts) {
    if (!current() || !(await save(part))) return false;
  }
  return true;
}

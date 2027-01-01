// The entry of nacos.js. Every function takes and returns JSON.
import { buildNacosMergeDraft, buildNacosSideBySideDiff } from "@/lib/nacos/nacosAdmin";
import { buildNacosContentReplacePlan } from "@/lib/nacos/nacosContentReplace";
import { nacosConfigDiagnosticSeverity, validateNacosConfigContent } from "@/lib/nacos/nacosConfigValidation";
import type { NacosConfigItem } from "@/types/nacos";

/** What is wrong with a configuration, with the places in UTF-16 units. */
export function validate({ text, format }: { text: string; format: string }) {
  return validateNacosConfigContent(text, format).map((found) => ({ ...found, severity: nacosConfigDiagnosticSeverity(found) }));
}

/** The lines of two versions beside each other, and what changed within a line. */
export function diff({ before, after }: { before: string; after: string }) {
  return buildNacosSideBySideDiff(before, after);
}

/** The first version with some of the rows of the second. */
export function draft({ before, after, rows }: { before: string; after: string; rows: number[] }) {
  return buildNacosMergeDraft(before, buildNacosSideBySideDiff(before, after), new Set(rows));
}

export function replacePlan({ configs, search, replacement }: { configs: NacosConfigItem[]; search: string; replacement: string }) {
  return buildNacosContentReplacePlan(configs, search, replacement);
}

import { quoteFirebirdIdentifier } from "@/lib/sidebar/firebirdObjectTemplates";

export interface FirebirdWizardParameter {
  name: string;
  type: string;
}

export const firebirdTriggerEvents = ["INSERT", "UPDATE", "DELETE"] as const;

export type FirebirdWizardDraft = {
  name: string;
  declarations: string;
  body: string;
} & ({ kind: "procedure"; inputs: FirebirdWizardParameter[]; outputs: FirebirdWizardParameter[] } | { kind: "trigger"; table: string; active: boolean; timing: "BEFORE" | "AFTER"; events: (typeof firebirdTriggerEvents)[number][]; position: string });

function parameterList(parameters: FirebirdWizardParameter[]): string {
  return parameters.map((p) => "  " + quoteFirebirdIdentifier(p.name) + " " + p.type.trim()).join(",\n");
}

export function firebirdObjectWizardSql(draft: FirebirdWizardDraft): string | null {
  if (!draft.name.trim()) return null;
  // 向导只创建对象，同名时应让数据库报错，不能沿用脚本模板的 CREATE OR ALTER。
  const name = quoteFirebirdIdentifier(draft.name);
  const lines: string[] = [];
  if (draft.kind === "trigger") {
    if (!draft.table.trim() || !draft.events.length || !/^\d+$/.test(draft.position) || Number(draft.position) > 32767) return null;
    lines.push(`CREATE TRIGGER ${name} FOR ${quoteFirebirdIdentifier(draft.table)}`, `${draft.active ? "ACTIVE" : "INACTIVE"} ${draft.timing} ${draft.events.join(" OR ")} POSITION ${Number(draft.position)}`);
  } else {
    const names = new Set<string>();
    for (const parameter of [...draft.inputs, ...draft.outputs]) {
      if (!parameter.name.trim() || names.has(parameter.name) || !parameter.type.trim() || /[;\r\n]/.test(parameter.type)) return null;
      names.add(parameter.name);
    }
    lines.push(`CREATE PROCEDURE ${name}` + (draft.inputs.length ? ` (\n${parameterList(draft.inputs)}\n)` : ""));
    if (draft.outputs.length) lines.push(`RETURNS (\n${parameterList(draft.outputs)}\n)`);
  }
  lines.push("AS");
  if (draft.declarations.trim()) lines.push(draft.declarations);
  return [...lines, "BEGIN", draft.body, "END;"].join("\n");
}

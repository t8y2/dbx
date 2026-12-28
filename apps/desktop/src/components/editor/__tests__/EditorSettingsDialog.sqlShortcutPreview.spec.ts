import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dialogSource = readFileSync(new URL("../EditorSettingsDialog.vue", import.meta.url), "utf8");

describe("SQL quick-action preview wiring (#17301)", () => {
  it("feeds the formatter keyword case into the preview generator", () => {
    const previewStart = dialogSource.indexOf("const sqlShortcutFormPreviewSql = computed(");
    expect(previewStart).toBeGreaterThan(-1);
    const previewBlock = dialogSource.slice(previewStart, dialogSource.indexOf("function sqlShortcutListSql", previewStart));
    expect(previewBlock).toContain("sqlShortcutDisplaySql(");
    expect(previewBlock).toContain("settingsStore.editorSettings.sqlFormatter.keywordCase");
  });

  it("leaves the stored template canonical while both previews show the generated case", () => {
    // The settings list keeps rendering the stored body verbatim.
    const listStart = dialogSource.indexOf("function sqlShortcutListSql");
    expect(listStart).toBeGreaterThan(-1);
    const listBlock = dialogSource.slice(listStart, dialogSource.indexOf("function sqlShortcutDatabaseTypesLabel", listStart));
    // The settings list keeps rendering the stored body verbatim, now through
    // the scoped-database helper upstream added for #17163 (#17169).
    expect(listBlock).toContain("sqlShortcutListDisplaySql(action)");

    // The read-only built-in preview (count) renders the generated preview too,
    // not the canonical body stored in the form.
    const readOnlyStart = dialogSource.indexOf('<div v-else-if="sqlShortcutFormIsBuiltin"');
    expect(readOnlyStart).toBeGreaterThan(-1);
    const readOnlyBlock = dialogSource.slice(readOnlyStart, dialogSource.indexOf("<!-- Custom add/edit", readOnlyStart));
    expect(readOnlyBlock).toContain("{{ sqlShortcutFormPreviewSql }}");
    expect(readOnlyBlock).not.toContain("{{ sqlShortcutForm.sql }}");
  });
});

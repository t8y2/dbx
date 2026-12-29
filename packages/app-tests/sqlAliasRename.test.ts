import { strict as assert } from "node:assert";
import { test } from "vitest";
import { normalizeShortcutSettings } from "../../apps/desktop/src/lib/editor/shortcutRegistry.ts";
import { EditorState } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import * as langSql from "@codemirror/lang-sql";
import { createDbxCodeMirrorSqlDialect } from "../../apps/desktop/src/lib/editor/codemirrorSqlDialect.ts";
import { applySqlAliasRenameEdits, buildSqlAliasRenamePlan } from "../../apps/desktop/src/lib/sql/semantic/aliasRename.ts";
import { resolveSqlAliasRenameSession } from "../../apps/desktop/src/lib/editor/codemirrorSqlAliasRename.ts";

test("resolves and renames table aliases within a single statement using CodeMirror SQL syntax tree windows", () => {
  const sql = ["SELECT u.id, 'u.id' AS text_val FROM users u WHERE u.active = 1;", "WITH recent AS (SELECT o.user_id FROM orders o WHERE o.total > 50)", "SELECT u.id, r.user_id FROM users u JOIN recent r ON r.user_id = u.id WHERE EXISTS (SELECT 1 FROM logs l WHERE l.uid = u.id);"].join("\n");

  const dialect = createDbxCodeMirrorSqlDialect(langSql, "mysql", "mysql");
  let state = EditorState.create({
    doc: sql,
    extensions: [langSql.sql({ dialect }), history()],
  });

  const secondStmtAliasPos = sql.indexOf("r.user_id = u.id") + "r.user_id = ".length;
  const session = resolveSqlAliasRenameSession(state, secondStmtAliasPos, { databaseType: "mysql" });
  assert.ok(session, "expected rename session on second statement alias `u`");
  assert.equal(session.target.currentName, "u");
  assert.equal(session.documentOccurrences.length, 4);

  const plan = buildSqlAliasRenamePlan(session.statementSql, session.target, "usr", {
    databaseType: "mysql",
    statementOffset: session.statementOffset,
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;

  state = state.update({
    changes: plan.edits.map((edit) => ({ from: edit.start, to: edit.end, insert: edit.newText })),
    selection: { anchor: plan.nextCursor },
    userEvent: "input.renameAlias",
  }).state;

  const expected = ["SELECT u.id, 'u.id' AS text_val FROM users u WHERE u.active = 1;", "WITH recent AS (SELECT o.user_id FROM orders o WHERE o.total > 50)", "SELECT usr.id, r.user_id FROM users usr JOIN recent r ON r.user_id = usr.id WHERE EXISTS (SELECT 1 FROM logs l WHERE l.uid = usr.id);"].join(
    "\n",
  );
  assert.equal(state.doc.toString(), expected);
  assert.equal(applySqlAliasRenameEdits(sql, plan.edits), expected);
  assert.equal(undoDepth(state), 1);

  assert.equal(
    undo({
      state,
      dispatch: (transaction) => {
        state = transaction.state;
      },
    }),
    true,
  );
  assert.equal(state.doc.toString(), sql);
});

test("clears the renameSqlAlias default when an explicit editor binding already owns Shift+F6", () => {
  const occupied = normalizeShortcutSettings({ toggleCaseSelection: "Shift+F6" }, "Win32");
  assert.equal(occupied.renameSqlAlias, "");
  assert.equal(occupied.toggleCaseSelection, "Shift+F6");

  const fresh = normalizeShortcutSettings(undefined, "MacIntel");
  assert.equal(fresh.renameSqlAlias, "Shift+F6");

  const explicit = normalizeShortcutSettings({ renameSqlAlias: "Alt+Shift+R" }, "Win32");
  assert.equal(explicit.renameSqlAlias, "Alt+Shift+R");
});

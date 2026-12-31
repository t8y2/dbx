# DBX Viva query page

This is the native DBX client in progress. It runs SQL against existing DBX connections. The Viva app loads the Rust library in-process, renders each `QueryResult` returned by `dbx-core`, and keeps edits of a result as drafts until **Commit** writes them to the database.

## Where things are

`workspace.go` is the window. Each area has its own files and state, and reaches the others only through the methods of `workspace` and `queryTab`:

| Area | Files | Core methods |
|---|---|---|
| Window bar, tabs, splitters, start page | `toolbar.go`, `shell_*.go` | |
| Open tabs between runs | `session_file.go` | |
| Panes of tabs | `split_group.go` | |
| Quick open | `quick_*.go` | `quick.*` in `quick.rs` |
| Database search | `search_*.go` | `search.*` in `search.rs`, `quick.columns` |
| Theme | `theme.go` | `appearance.*` in `settings.rs` |
| Connections and their dialog | `connection_*.go` | `connections.*` in `connections.rs`, `tunnels.*` in `tunnels.rs`, `prompts.*` in `prompts.rs` and `passwords.rs`, `bundles.*` in `bundles.rs` |
| Groups of connections in the sidebar | `group_*.go` | `groups.*` and `connections.duplicate` in `groups.rs` |
| Sidebar | `sidebar.go` | |
| Editor and its bar | `editor.go`, `editor_*.go`, `metadata.go` | `editor.*` in `editor.rs`, `safety.rs` and `script.rs`, `tree.*` |
| Running a query | `querytab.go`, `query.go` | `query.*` in `query.rs` |
| Results of a query and their pages | `result_pane.go`, `result_run.go` | `query.*` in `query.rs` |
| Result bars, messages, cell details | `result_toolbar.go`, `result_status.go`, `result_messages.go`, `result_detail.go` | |
| Result grid: headings, sorting, filters | `result_grid.go`, `result_header.go`, `result_view.go`, `result_filter.go`, `result_columns.go`, `result_transpose.go` | |
| Context menu, copying, details of a row or column | `result_menu.go`, `result_copy.go`, `result_record.go` | `grid.extract` in `query.rs` |
| Drafts and values | `resultset.go`, `result_change.go`, `value.go`, `columntype.go` | |
| Panels on the right | `library_dock.go` | |
| History of what ran | `history_*.go` | `history.*` in `history.rs` |
| SQL library: saved queries | `library_*.go` | `library.*` in `library.rs` |
| Settings | `settings_*.go` | `settings.*` in `settings.rs` |
| The rows of a table, WHERE and ORDER BY | `table_page.go`, `table_condition.go`, `table_suggest.go`, `table_filter.go`, `table_sort.go`, `table_values.go` | `table.*` in `table.rs`, `table_filter.rs` |
| What a table is made of, beside its rows | `table_info*.go`, `table_ddl.go` | `table.overview`, `tree.*` |
| Changing a table | `table_structure*.go` | `table.structure`, `table.planChange`, `table.alter` in `table_structure.rs` |
| Saving drafts | `result_save.go`, `result_dialog.go` | `grid.preview`, `grid.save` in `save.rs` |
| Explain plan | `result_plan.go`, `result_plan_*.go` | `explain.*` in `explain.rs` |
| Chart of a result | `result_chart.go`, `result_chart_data.go`; drawn by Viva's `ui/plot` | |
| Saved results (`.dbxresults`, as the web client writes them) | `result_archive.go`, `result_msgpack.go` | |
| Auto refresh, field statistics, comparing results | `result_refresh.go`, `result_fields.go`, `result_compare.go` | |
| Results of earlier runs, full window | `result_keep.go` | |
| Frozen columns, column formatter | `result_freeze.go`, `result_format.go`, `result_format_dialog.go` | `formats.*` in `formats.rs` |
| Exporting | `result_export.go`, `result_export_options.go` | `export.*` in `export.rs` |

- `query.run` stores what it ran in the history when it is called with `history`, and `grid.save` always does. `history.rs` masks passwords and the credentials of connection strings before anything is stored; dbx-core and the web client store SQL as it is.
- `prefs` in `settings_prefs.go` are the settings in use, under the names and defaults of `settingsStore.ts`. They are stored as one JSON object that the desktop client shares; only what changed is written, over what is stored. A new setting is a field of `preferences`, a control in `settings_page.go` and the code that reads `prefs`. Show no setting that does nothing.
- The connection dialog edits a `connectionConfig`, which has the field names of the core's `ConnectionConfig`. `connections.rs` puts it over the saved connection, so what the dialog does not have stays. A new setting is a field there and a control on one of the tabs. `connectionKinds` in `connection_kinds.go` are the database types it offers and the settings each has.
- `prompts.rs` hands what the core asks during an SSH login to `connection_prompt.go`. The core fails such a login when nobody listens.
- `methods.rs` runs every call through `with_login` in `passwords.rs`. A method in its `OPENING` list that needs a password nobody saved, or meets an expired one, asks for it in the window and waits. Calls the user did not make, such as those for completion, are `PASSIVE` or say so with `passive`, and fail instead. A new method that opens a connection belongs in one of the lists.
- `group_layout.go` holds the layout of the groups, which is the web client's `sidebarLayout.ts` and stored as that does. The tree makes its first levels from it in `sidebar.arrange`; the connections themselves stay in `sidebarTree.roots`.
- `bundles.rs` reads and writes the files of the web client's Import / Export. Secrets are only in an encrypted file and never reach Go: a file is read once to choose from and again to import.
- A tab is a `tabPage` (`shell_page.go`). Its text explains what a new kind of tab adds. `w.page()` is the tab on screen, `w.tab()` the same when it is a query or a table.
- `viva-session.json` in the state directory has the open tabs with their SQL as typed, so also a password that is part of it, and nothing of a connection but its ID. A file that cannot be read in full is kept under another name.
- `background.go` runs a call to the core off the UI thread. Only the function the work returns may change the model.
- `core.go` loads `crates/dbx-viva-ffi`, which has one entry, `dbx_viva_call(session, method, params)`. A new method goes in the area's own Rust file and one line of `methods.rs`, and calls the `dbx-core` function the web server uses. The [C header](../../crates/dbx-viva-ffi/include/dbx_viva.h) describes session and response ownership.
- A cell of the grid is not a cell of the result once rows are sorted or filtered or columns hidden or moved. `resultSet.place` and `resultSet.column` translate; drafts are kept by the place in the result.
- A result keeps the `target` it was read from. Reading, counting and saving use that one and not the tab's, which the user can change while the result is shown.
- A statement that writes, such as `DELETE … RETURNING *`, gives a result as a SELECT does. `query.run` marks it with `writes`, sends it as it is written and returns all of its rows, so it has no pages to read. Nothing runs it again but Refresh, which asks: go through `resultPane.readThen` to read a result again, and through `safetyGate.askAgain` to run SQL once more. The core refuses to run it for another page, a sort or an export.
- `explain.rs` reads the plans of PostgreSQL, MySQL, GoldenDB, openGauss, QuestDB, Doris and OceanBase for Oracle. dbx-core only writes the EXPLAIN; the readers follow `explainPlan.ts`. `EXPLAIN ANALYZE` is refused for a statement that writes and runs in a read-only transaction that is rolled back.
- `theme.go` has the colors of the web client's default light and dark theme. They are variables that change with the theme: read them while painting, and set what is made from them in a function given to `themed`. What keeps colors between paints compares `themeRevision`.
- `lucide/*.go` are made with `viva icons -pkg lucide -o lucide/icons.go` from the SVG files of lucide-static 1.67.0, the version the web client uses. `brand/` has the web client's pictures of databases at twice their size.
- `dialects.json` has the words the editor highlights and completes, by database type. `dialects.mjs` writes it from the web client's sources; run it after those change.
- `js/web-sql.js` of the Rust library is the web client's SQL formatter and its parameters of a statement, which `script.rs` runs in QuickJS. `js/build.mjs` makes it from the web client's sources, with a lookahead for the parser of sql-formatter (`js/lookahead.js`) and sets for its word lists (`js/fast-words.js`), which change its speed and not its result. Its first lines have a hash of the sources: `cargo test -p dbx-viva-ffi` fails when one of them, or the version of sql-formatter, changed since. Then run `node crates/dbx-viva-ffi/js/build.mjs` and commit the result. A call has a deadline, a memory limit and a number to cancel it by (`scriptCall` in `editor_script.go`).
- `value.go` and `columntype.go` follow `dataGridCellCoercion.ts` and `dataGridColumnType.ts` of the web client; change both sides together.
- What works without DBX belongs in Viva, as `ui/datagrid` does.

The web client's choice between DOM and canvas rendering (`DATA_GRID_RENDER_MODES`) is not carried over: Viva paints natively and has one renderer. Compare against the web grid in canvas mode, its default.

## Build in CNB

`go.mod` pins the Viva commit of [vivaui/viva#760](https://github.com/vivaui/viva/pull/760), because `ui/datagrid` is not in a release yet. Move it to the release that includes it.

On Linux with Go 1.27 and the Viva GTK 3 runtime, run from the DBX repository root:

```sh
cargo build --locked -p dbx-viva-ffi
(cd apps/desktop-viva && CGO_ENABLED=0 go test -tags vivagtk . && CGO_ENABLED=0 go build -tags vivagtk -o ../../target/debug/dbx-viva)
```

To change Viva and DBX together, join two checkouts with a `go.work` outside both repositories and point `GOWORK` at it:

```
go 1.27.0

use (
	./dbx/apps/desktop-viva
	./viva
)
```

## Run a query

Without `-connection` the window opens with the connections saved in the state directory, which **New Connection** adds to; a password is stored there as the other DBX clients store it. `-connection` adds connections for one run and opens a query on the first. It takes a JSON file containing one DBX `ConnectionConfig` or an array of them. A connection that was edited in the application is a saved one from then on, and is used instead of the one in the file with the same ID. Keep this file outside the repository. Its host and port must be reachable from the Viva process, even when DBX Web reaches the same database by a container hostname.

```sh
target/debug/dbx-viva \
  -library target/debug/libdbx_viva_ffi.so \
  -connection /path/to/connection.json -database dbx \
  -state-dir "$(mktemp -d)" \
  -sql 'SELECT * FROM journey.pilgrims ORDER BY id;'
```

Click **Run** to execute the statement. The size of the panes and the order of the tabs are kept in `viva-layout.json` in the state directory. For comparison with DBX Web, `-result-json FILE` saves the last successful result and `-trace FILE` writes the state of the grid (selection, drafts, editor and scroll position) and the names of the tabs as JSON lines whenever it changes.

## Fonts

`fonts/Geist-Variable.ttf` is the web client's `geist-latin-wght-normal.woff2` as TrueType. `fonts/Geist-Tabular.ttf` is the same font with its tabular digits (`tnum`) as the default ones, which the web client selects in CSS.

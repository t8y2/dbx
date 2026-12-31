# DBX Viva query page

This is the native DBX client in progress. It runs one SQL statement at a time against existing DBX connections. The Viva app loads the Rust library in-process, renders the `QueryResult` returned by `dbx-core`, and keeps edits of the result as drafts. Saving drafts to the database is not implemented yet, and running a query again drops them.

## Where things are

`workspace.go` is the window. Each area has its own files and state, and reaches the others only through the methods of `workspace` and `queryTab`:

| Area | Files | Core methods |
|---|---|---|
| Window bar, tabs, splitters, start page | `toolbar.go`, `shell_*.go` | |
| Theme | `theme.go` | `appearance.*` in `settings.rs` |
| Connections and their dialog | `connection_*.go` | `connections.*` in `connections.rs` |
| Sidebar | `sidebar.go` | |
| Editor and its bar | `editor.go`, `editor_*.go`, `metadata.go` | `editor.*` in `editor.rs`, `tree.*` |
| Running a query | `querytab.go`, `query.go` | `query.*` in `query.rs` |
| Result bars and grid | `result_pane.go`, `result_grid.go` | `grid.*` in `query.rs` |
| Drafts and values | `resultset.go`, `value.go`, `columntype.go` | |

- `background.go` runs a call to the core off the UI thread. Only the function the work returns may change the model.
- `core.go` loads `crates/dbx-viva-ffi`, which has one entry, `dbx_viva_call(session, method, params)`. A new method goes in the area's own Rust file and one line of `methods.rs`, and calls the `dbx-core` function the web server uses. The [C header](../../crates/dbx-viva-ffi/include/dbx_viva.h) describes session and response ownership.
- `theme.go` has the colors of the web client's default light and dark theme. They are variables that change with the theme: read them while painting, and set what is made from them in a function given to `themed`. What keeps colors between paints compares `themeRevision`.
- `lucide/icons.go` is made with `viva icons -pkg lucide -o lucide/icons.go` from the SVG files of lucide-static 1.67.0, the version the web client uses. `brand/` has the web client's pictures of databases at twice their size.
- `dialects.json` has the words the editor highlights and completes, by database type. `dialects.mjs` writes it from the web client's sources; run it after those change.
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

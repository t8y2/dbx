# DBX Viva query page

This is the first native query page. It runs one SQL statement at a time against an existing DBX connection. The Viva app loads the Rust library in-process, renders the `QueryResult` returned by `dbx-core`, and keeps edits of the result as drafts. Saving drafts to the database is not implemented yet, and running a query again drops them.

## Where things are

- `ui/datagrid` in Viva owns the grid: virtual painting, the rectangular selection, keyboard navigation, the clipboard and the in-place editor.
- `result_grid.go` maps a result to that grid: columns, widths, colors and copying.
- `resultset.go` holds the drafts and decides what can be edited. `value.go` and `columntype.go` read input as column values. They follow `dataGridCellCoercion.ts` and `dataGridColumnType.ts` of the web client; change both sides together.
- `crates/dbx-viva-ffi` runs queries, describes the table they read and renders copied cells with the `dbx-core` functions the web server uses. The [C header](../../crates/dbx-viva-ffi/include/dbx_viva.h) describes session and response ownership.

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

Use a JSON file containing one DBX `ConnectionConfig`. Keep this file outside the repository. Its host and port must be reachable from the Viva process, even when DBX Web reaches the same database by a container hostname.

```sh
target/debug/dbx-viva \
  -library target/debug/libdbx_viva_ffi.so \
  -connection /path/to/connection.json -database dbx \
  -state-dir "$(mktemp -d)" \
  -sql 'SELECT * FROM journey.pilgrims ORDER BY id;'
```

Click **Run** to execute the statement. For comparison with DBX Web, `-result-json FILE` saves the last successful result and `-trace FILE` writes the state of the grid (selection, drafts, editor and scroll position) as JSON lines whenever it changes.

## Fonts

`fonts/Geist-Variable.ttf` is the web client's `geist-latin-wght-normal.woff2` as TrueType. `fonts/Geist-Tabular.ttf` is the same font with its tabular digits (`tnum`) as the default ones, which the web client selects in CSS.

# DBX Viva query page

This is the native DBX client in progress. It runs SQL against existing DBX connections. The Viva app loads the Rust library in-process, renders each `QueryResult` returned by `dbx-core`, and keeps edits of a result as drafts until **Commit** writes them to the database.

## Where things are

`workspace.go` is the window. Each area has its own files and state, and reaches the others only through the methods of `workspace` and `queryTab`:

| Area | Files | Core methods |
|---|---|---|
| Window bar, tabs, splitters, start page | `toolbar.go`, `shell_*.go` | |
| Open tabs between runs | `session_file.go` | |
| Panes of tabs | `split_group.go` | |
| Quick open | `quick_*.go` | `quick.*` in `quick.rs`, `search.*` in `file_search.rs` |
| Database search | `search_*.go` | `search.*` in `search.rs`, `quick.columns` |
| Theme | `theme.go` | `appearance.*` in `settings.rs` |
| Languages | `say.go`, `language/` | `appearance.*` in `settings.rs` |
| Connections and their dialog | `connection_*.go` | `connections.*` in `connections.rs`, `tunnels.*` in `tunnels.rs`, `prompts.*` in `prompts.rs` and `passwords.rs`, `bundles.*` in `bundles.rs` and `foreign.rs` |
| Driver manager | `driver_*.go` | `drivers.*` and `jdbc.*` in `drivers.rs` |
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
| Plugins: the Plugin Center, decoders, tools for the assistant, pages | `plugin_*.go`, `ai_approval.go`, `ai_plugin_tools.go` | `plugins.*` in `plugins.rs`, `plugin_codecs.rs`, `plugin_icons.rs` and `plugin_pages.rs` |
| AI assistant and its providers | `ai_*.go`, `settings_ai.go` | `ai.*` in `ai.rs` and `ai_*.rs`, `js/web-ai.ts` |
| History of what ran | `history_*.go` | `history.*` in `history.rs` |
| SQL library: saved queries, and the default query of a database that saves itself | `library_*.go` | `library.*` in `library.rs` |
| Object and database browsers | `objects_*.go` | `objects.*` in `objects.rs` |
| Source of views, routines and triggers | `source_*.go` | `source.*` in `source.rs` |
| Events of MySQL | `objects_event.go` | `events.*` in `events.rs` |
| Running a procedure | `objects_routine.go` | `routine.*` in `routines.rs` |
| Questions before a change | `admin_change.go` | |
| Creating, changing and dropping databases, schemas, extensions, sequences | `admin_*.go` | `admin.*` in `admin.rs`, `sequence.*` in `sequence.rs` |
| Users and privileges | `admin_users.go`; `admin_access.go` chooses databases and tables, `admin_grants.go` is for those on a table; `admin_kinds.go` has which servers have these pages | `roles.*` in `roles.rs`, `accounts.rs` for the MySQL family, `accounts_olap.rs` for what Doris and StarRocks do differently |
| Dashboard and sessions of a server of the PostgreSQL or MySQL family | `admin_dashboard.go`, `admin_sessions.go` | `server.*` in `server.rs` |
| Watching what runs on a SQL Server | `admin_trace.go` | `trace.*` in `trace.rs` |
| Comparing two schemas and deploying the difference | `compare_schemas*.go`, `compare_run.go`, `compare_result.go`, `compare_deploy.go` | `compare.*` in `compare.rs`, on `schema_compare.rs` of dbx-core |
| Comparing the rows of tables and changing the target | `compare_data*.go` | `compare.*` in `compare.rs`, on `table_compare.rs` of dbx-core |
| Redis: databases, keys, values, command line, messages, server information | `redis_*.go` | `redis.*` in `redis.rs`, `redis_editor.rs` |
| Message queues: connections, topics, messages, consumer groups, brokers, permissions | `mq_*.go` | `mq.*` in `mq.rs`, `mq_script.rs` |
| MQTT: subscriptions, messages, chart, publishing | `mq_mqtt_*.go` | `mqtt.*` in `mqtt.rs` |
| Settings | `settings_*.go` | `settings.*` in `settings.rs` |
| Long operations and their list | `task_*.go` | `task.*` in `tasks.rs` |
| Exporting tables and databases | `export_*.go` | `export.table`, `export.databases` in `export_tables.rs` |
| Importing files into tables | `import_*.go` | `import.*` in `import.rs` |
| Running SQL files | `import_script*.go` | `sqlFile.*` in `sql_file.rs` |
| Data tools of the sidebar's menu | `transfer_menu.go` | |
| The grouped menus of the sidebar: their full form and what the user puts in their first level | `sidebar_layout.go`, `sidebar_layout_dialog.go` (arranged by Viva's `MenuItems.Arrange`) | |
| Copying and pasting views, closing a database | `sidebar_views.go`, `sidebar_close_database.go` | `admin.closeDatabase` |
| DDL and sources in a dialog | `ddl_dialog.go` | `viewer` and `layout` of `js/web-tables.ts` |
| The schema filter applied to other databases | `connection_visible.go` | `connections.applyVisibleSchemas` in `visible_schemas.rs` |
| Menus of databases and schemas: default query, settings, filters, other names, all tables at once, what the sidebar shows; copies and exports of several tables | `sidebar_entries.go`, `sidebar_places.go`, `sidebar_names.go`, `admin_database.go`, `connection_visible.go`, `table_peek.go` | `tables.write` with the actions `menus`, `eachTable`, `renameDatabase`, `databaseDdl` and `objectTemplate` in `js/web-tables.ts`, `connections.setSchema`, `connections.setVisible` |
| Data dictionary and the documentation in the browser | `docs_dictionary*.go` | `docs.*` in `docs.rs`, `js/web-docs.ts` |
| Menus of tables: statements to start from, models in a language, structure, copies, maintenance; groups and several at once | `table_write.go`, `table_model.go`, `table_structure_export.go`, `table_clone.go`, `table_upkeep.go`; `sidebar_arrange.go`, `sidebar_pick.go` | `tables.*` in `tables.rs`, `js/web-tables.ts` |
| Consul: connections, its tab with keys, services, health checks, sessions, access rules, mesh, tools and operator data, overview of a cluster | `consul_*.go`, on the page of keys in `kv_*.go` | `consul.*` in `consul.rs`, `kv.*` in `kv.rs` |
| Nacos: connections, configurations, services, users and roles, dashboard | `nacos_*.go` | `nacos.*` in `nacos.rs`, which also runs the rules of `js/nacos.ts` |
| Editor for JSON, YAML, XML and the like, with find and replace | `text_*.go` | |
| InfluxDB and VictoriaMetrics: their forms and URLs; deleting points of InfluxDB 1.x | `connection_influx.go`, `result_dialog.go` | `influx.rs` |
| Cloudflare D1 and Salesforce: their forms, signing in to Salesforce | `connection_salesforce.go` | `salesforce.signIn` in `salesforce.rs` |
| Neo4j and NebulaGraph: nodes of Neo4j as rows that can be edited, and the cells of a graph in a result | `resultset.go` | `table.rs`, `graph.rs` |
| The graph view of a result: nodes and edges, what is around a node, changing a property, export as PNG | `result_graph*.go` (drawn by Viva's `ui/diagram`) | `graph.rs`, `graph_edit.rs` |
| etcd and ZooKeeper: their forms, keys as a tree, values, history | `connection_kv.go`, `kv_page.go`, `kv_tree.go`, `kv_core.go`, `kv_dialogs.go`, `kv_review.go` | `kv.*` in `kv.rs` |
| What is different between servers with keys | `kv_server.go` | |
| etcd: permissions, search, marks, files, watches, leases | `kv_access.go`, `kv_bar.go`, `kv_find.go`, `kv_pick.go`, `kv_files.go`, `kv_watch.go`, `kv_lease.go` | `etcd.*` in `etcd.rs` |
| etcd: import and sync, maintenance, dashboard, users and roles | `kv_transfer.go`, `kv_upkeep.go`, `etcd_dashboard.go`, `etcd_users.go`, `etcd_sidebar.go`; the state of a cluster in `kv_status.go` | `etcd.*` in `etcd.rs` |
| The formats of a value and what is wrong in one | `kv_format.go`, `kv_check.go` | `kv.yaml` in `kv.rs` |
| Linked servers of SQL Server | `linked_servers.go` | `tree.linked` in `linked_servers.rs` |
| More files in a SQLite or DuckDB connection, a copy of a SQLite file | `attached_files.go` | `connections.*` in `attached.rs` |
| MongoDB: its connection form, collections in the sidebar | `mongo_connection.go`, `mongo_sidebar.go` | `mongo.change` in `mongo.rs`, `tree.*` |
| Documents of a collection | `mongo_page.go`, `mongo_field.go`, `mongo_reader.go`, `mongo_core.go` | `mongo.*` in `mongo_documents.rs` |
| What differs between systems: keys, title bar, directories, start check | `platform_*.go`, `library_unix.go`, `library_windows.go` | `session.rs` |
| Packages | `viva.toml`, `packaging/` | |
| The rows of a table, WHERE and ORDER BY | `table_page.go`, `table_condition.go`, `table_suggest.go`, `table_filter*.go`, `table_sort.go`, `table_values.go`, `table_saved.go`, `table_key.go` | `table.*` in `table.rs`, `table_filter.rs` |
| What a table is made of, beside its rows | `table_info*.go`, `table_ddl.go`; the switches of Oracle over the DDL are written by `js/web-tables.ts` | `table.overview`, `tree.*` |
| Packages of Oracle: their members, and the body at one of them | `package_members.go` | `tree.members` in `package_members.rs` |
| Changing a table | `table_structure*.go` | `table.structure`, `table.planChange`, `table.alter` in `table_structure*.rs` |
| Saving drafts | `result_save.go`, `result_dialog.go` | `grid.preview`, `grid.save` in `save.rs` |
| Explain plan | `result_plan.go`, `result_plan_*.go` | `explain.*` in `explain.rs`, `explain_readers.rs` |
| Chart of a result | `result_chart.go`, `result_chart_data.go`; drawn by Viva's `ui/plot` | |
| Saved results (`.dbxresults`, as the web client writes them) | `result_archive.go`, `result_msgpack.go` | |
| Auto refresh, field statistics, comparing results | `result_refresh.go`, `result_fields.go`, `result_compare.go` | |
| Results of earlier runs, full window | `result_keep.go` | |
| Frozen columns, column formatter | `result_freeze.go`, `result_format.go`, `result_format_dialog.go` | `formats.*` in `formats.rs` |
| Exporting | `result_export.go`, `result_export_options.go` | `export.*` in `export.rs` |

- `query.run` stores what it ran in the history when it is called with `history`, and `grid.save` always does. `history.rs` masks passwords and the credentials of connection strings before anything is stored; dbx-core and the web client store SQL as it is.
- `serverPage` in `objects_tabs.go` is what the tabs have in common that list something of a server. They read it when they are first seen, so a restart asks only for the tab on screen.
- `roles.rs`, `sequence.rs` and `routines.rs` write SQL that dbx-core has no function for; they follow the web client's TypeScript, which each file names.
- `redis_codec.go` and `redis_java.go` decode what other programs store in Redis. `testdata/redis_codecs.json` has bytes of each format and what the web client's decoders make of them.
- The command line of Redis asks the core how each command is to be handled (`redis.classify`) and the server which commands it has (`COMMAND DOCS`). `redis.monitor` and `redis.listen` are tasks of `tasks.rs`, with a connection of their own.
- Whatever writes to Redis goes through `guardRedis` in `redis_guard.go`, which asks once on a production connection and shows the commands. A deletion that asks anyway goes through `askRedis`, so that there is one question and not two.
- In a query tab of a Redis connection each line is a command. `redis_editor.rs` splits the text, asks about it and makes rows of the answers.
- `quick_content.go` is the **File content** category of quick open. `dbx_core::file_search` walks the folders, which the desktop client's commands call as well; the folders and kinds of file are kept in `global-search-settings.json` beside the data, as the desktop client keeps them. A match opens its file in a tab at its place. Of the web client's search settings only **File search** is there, and the preview shows the lines around a match and cannot edit.
- `background_tray.go` keeps the client running when its window is closed, as the desktop client does (`settings_tray.go`, `window_choices.rs`): the close button asks once whether to quit or to hide to the tray, and **Settings > Appearance** has the three choices, which are the desktop client's own settings. A hidden window goes on with its tasks and its backups; the icon's menu and a second start of the program show it. Quitting from the icon or the system shows the window first, which may have something to ask. On a Linux desktop without a StatusNotifier host there is no icon and closing quits. `platform_window.go` passes the close button to `requestClose`.
- `backup_*.go` back databases up with the service of dbx-core (`backups.rs`). It takes one backup at a time for all clients of the same data: whoever holds its lock runs what waits and what a schedule has due; a run that was missed starts once, and the history keeps as many as the schedule says. A file is called `.partial` until it is complete. With **Background backups after closing DBX** on, the program runs a second time as `-backup-worker -state-dir <dir>`, without a window (`backup_background.go`): the window starts it, and a login item starts it again after each login (a launch agent on macOS, which also restarts it after a failure; an autostart entry on Linux and a `Run` value on Windows, which do not). The window then hands its own scheduler over and only stands in while the worker does not run. It writes its warnings to `database-backups/worker.log`. Turning the switch off removes the login item and ends the worker, which interrupts what it runs. `quitting.asking` asks before the window interrupts a backup it runs itself.
- `mcp_*.go` are the **MCP** settings and what MCP clients do here. The library serves the desktop client's bridge (`dbx_core::mcp_bridge`, loopback only) and its optional HTTP service (`mcp.rs`, `mcp_http.rs`), which never listens beyond this computer. The rules of the settings are the web client's own (`js/mcp.ts`, built by `js/build-mcp.mjs`), and `dbx-mcp` enforces them.
- `redis_transfer.go` writes backups in the format of the web client: `DUMP` and the rest of the expiry of each key.
- A tab of a Redis database reads keys with `SCAN`, never with `KEYS`. Opening a folder scans for its prefix, as its keys can be further on than the list is. What takes keys away asks with `workspace.redis.question`, which shows the commands. The groups of the user (`redis_groups.go`) only arrange what was read; `redis.run` leaves it to dbx-core which commands are blocked.
- A connection to a message queue keeps all of its settings in `external_config`, which `mq_form.go` and `mq_mqtt_form.go` read and write. Its page (`mq_page.go`) makes a panel (`mqPanel`) when the user goes to a tab, and the panel reads what it shows. `mqAbilities` decides which tabs and buttons there are.
- Whatever changes a message queue goes through `guardMq` in `mq_guard.go`, or through `mqPage.ask` when it takes something away. Both unlock a read-only connection first and ask once on a production connection.
- The value of a Kafka message has the viewer of Redis (`valueText`), with its decoders. `mq_thrift.go` reads Thrift, and `js/mq.js` decodes Protocol Buffers with a schema: it is the web client's code, made with `js/build-mq.mjs`.
- The page of a message queue has files for what only one system has: `kafka…` in `mq_groups.go` and `mq_records.go`, `mq_rabbit.go`, `mq_rocket_*.go` and `mq_pulsar_*.go`.
- The page of an MQTT broker asks for news with `mqtt.poll`, which opens nothing: a connection that was closed stays closed. It names the version of the messages it has, so that the same ones do not come again. `mqtt.rs` merges the stored messages with those that came since, as the desktop client does in `mqtt_cmd.rs`.
- A menu or a form that changes a database asks with `workspace.changes.ask`, which shows the statements, asks once more on a production or read-only connection, and runs them with `runChange`.
- `prefs` in `settings_prefs.go` are the settings in use, under the names and defaults of `settingsStore.ts`. They are stored as one JSON object that the desktop client shares; only what changed is written, over what is stored. A new setting is a field of `preferences`, a control in `settings_page.go` and the code that reads `prefs`. Show no setting that does nothing.
- The connection dialog edits a `connectionConfig`, which has the field names of the core's `ConnectionConfig`. `connections.rs` puts it over the saved connection, so what the dialog does not have stays. A new setting is a field there and a control on one of the tabs. `connectionKinds` in `connection_kinds.go` are the database types it offers and the settings each has.
- `connection_driver.go` has what the databases with a driver to install keep of their own in a connection, and `completeDriver` checks it before a test or a save. `connection_driver_form.go` has their part of the form.
- `drivers.rs` calls the functions of dbx-core that the web client's routes call, so what is downloaded is checked against the SHA-256 of the registry. `required_driver` says which driver a connection needs; `workspace.withDriver` installs one that is missing before it goes on. Work that takes long is a task, and one driver is installed at a time: the others wait in `driverStore.queue`.
- A passive call does not try a login again that the server has refused, until the user connects or saves a connection. `refuses_login` in `passwords.rs` knows the refusals.
- `liveness.rs` closes idle connections and hands on which ones were lost. `noteClosed` in `connection_store.go` takes the sign of an open connection away and leaves its tree and tabs, and the next query connects again. A query that fails asks the core too, because a tunnel ends without a word.
- `connection_watermark.go` is what is written over the results of a connection: on a production database, or as its settings say.
- `prompts.rs` hands what the core asks during an SSH login to `connection_prompt.go`. The core fails such a login when nobody listens.
- `methods.rs` runs every call through `with_login` in `passwords.rs`. A method in its `OPENING` list that needs a password nobody saved, or meets an expired one, asks for it in the window and waits. Calls the user did not make, such as those for completion, are `PASSIVE` or say so with `passive`, and fail instead. A new method that opens a connection belongs in one of the lists.
- `group_layout.go` holds the layout of the groups, which is the web client's `sidebarLayout.ts` and stored as that does. The tree makes its first levels from it in `sidebar.arrange`; the connections themselves stay in `sidebarTree.roots`.
- `bundles.rs` reads and writes the files of the web client's Import / Export. Secrets are only in an encrypted file and never reach Go: a file is read once to choose from and again to import. `foreign.rs` makes the same of the files of Navicat, DBeaver and DataGrip, and `tests/imports/expected.json` is what the web client's importers make of the files beside it.
- A read-only connection can be unlocked for some minutes from its lock in the sidebar or by the question a write asks. The core keeps that time; `writeUnlocks` in `connection_unlock.go` only counts it down.
- A tab is a `tabPage` (`shell_page.go`). Its text explains what a new kind of tab adds. `w.page()` is the tab on screen, `w.tab()` the same when it is a query or a table.
- `viva-session.json` in the state directory has the open tabs with their SQL as typed, so also a password that is part of it, and nothing of a connection but its ID. A file that cannot be read in full is kept under another name.
- `background.go` runs a call to the core off the UI thread. Only the function the work returns may change the model.
- A long operation of the core is a task. Its method calls `Session::start` in `tasks.rs`, which returns the ID of the task at once; the operation calls `report` with how far it is, of which only the newest is kept, and `tell` with what must not be lost. In Go, `runTask` starts it, lists it under **Background Tasks**, hands each update to the model on the UI thread and tells the end: done, cancelled or failed. `backgroundTask.cancel` cancels the task's `CancellationToken`. The operation then stops the core in the core's own way, cleans up and returns an error. An export writes to a file beside its destination and moves it there when it is complete.
- `core.go` loads `crates/dbx-viva-ffi`, which has one entry, `dbx_viva_call(session, method, params)`. A new method goes in the area's own Rust file and one line of `methods.rs`, and calls the `dbx-core` function the web server uses. The [C header](../../crates/dbx-viva-ffi/include/dbx_viva.h) describes session and response ownership.
- A cell of the grid is not a cell of the result once rows are sorted or filtered or columns hidden or moved. `resultSet.place` and `resultSet.column` translate; drafts are kept by the place in the result.
- A result keeps the `target` it was read from. Reading, counting and saving use that one and not the tab's, which the user can change while the result is shown.
- A statement that writes, such as `DELETE … RETURNING *`, gives a result as a SELECT does. `query.run` marks it with `writes`, sends it as it is written and returns all of its rows, so it has no pages to read. Nothing runs it again but Refresh, which asks: go through `resultPane.readThen` to read a result again, and through `safetyGate.askAgain` to run SQL once more. The core refuses to run it for another page, a sort or an export.
- `explain.rs` reads the plans of PostgreSQL, MySQL, GoldenDB, openGauss, QuestDB, Doris, DuckDB and OceanBase for Oracle, `explain_readers.rs` those of SQL Server, Oracle and SQLite. dbx-core only writes the EXPLAIN; the readers follow `explainPlan.ts`. `EXPLAIN ANALYZE` is refused for a statement that writes and runs in a read-only transaction that is rolled back.
- `theme.go` has the colors of the web client's default light and dark theme. They are variables that change with the theme: read them while painting, and set what is made from them in a function given to `themed`. What keeps colors between paints compares `themeRevision`.
- `lucide/*.go` are made with `viva icons -pkg lucide -o lucide/icons.go` from the SVG files of lucide-static 1.67.0, the version the web client uses. `logos/` has the web client's pictures of databases and `brand/` that of DBX.
- `dialects.json` has the words the editor highlights and completes, by database type. `dialects.mjs` writes it from the web client's sources; run it after those change.
- `js/web-sql.js` of the Rust library is the web client's SQL formatter and its parameters of a statement, which `script.rs` runs in QuickJS. `js/build.mjs` makes it from the web client's sources, with a lookahead for the parser of sql-formatter (`js/lookahead.js`) and sets for its word lists (`js/fast-words.js`), which change its speed and not its result. Its first lines have a hash of the sources: `cargo test -p dbx-viva-ffi` fails when one of them, or the version of sql-formatter, changed since. Then run `node crates/dbx-viva-ffi/js/build.mjs` and commit the result. A call has a deadline, a memory limit and a number to cancel it by (`scriptCall` in `editor_script.go`).
- The diagnostics of SQL are the web client's `useQueryEditorDiagnostics.ts` itself: `js/web-diagnostics.js`, which `js/build-diagnostics.mjs` makes and `diagnostics.rs` runs on a thread that keeps it loaded, answering what it asks about the server. `cargo test` tells when the script has to be made again, as for `web-sql.js`. Do not write another analysis of SQL in Go.
- What a model is told is made by the web client's `ai.ts`: `js/web-ai.js`, built and checked like `web-sql.js`, makes the request, and `js/host.ts` stands in for the backend it asks. Such a question waits while `ai_context.rs` answers it, several at a time. Do not put a prompt together anywhere else. The loop of an agent and its tools are `run_agent_loop` of dbx-core, and `ai.ask` is a task that tells its events.
- What the menus of tables write is made by the web client too: `js/web-tables.js` has its templates, its plan of a clone and its texts, for all databases. `hosted.rs` runs such a script and answers what it asks. Its conditions for the entries of the menus come from there as well: `menus` calls them once for a connection. The web client has no REINDEX, and no ANALYZE but for MySQL; those are in `tables.rs`.
- The keys of AI providers stay in the core. `ai.load` says only that there is one, `ai.saveConfig` keeps what the form did not change, and what a provider answers loses its secrets before it is shown.
- A statement with which the assistant wants to change something comes as a proposal. `workspace.agree` in `ai_sql.go` is the only way to let it run: it asks the core what it would ask about typed SQL, refuses on a read-only connection, leaves SQL for a production database to the user, and sends the statement along as `confirmedSql`. The core runs that one and no other. What the user runs from a reply goes through `sqlEditor.runIn`, as typed SQL does.
- The program of a plugin runs with the rights of the user, and nothing here limits it. The user is told so before it is installed, and packages are checked as the core does it. A value goes to a decoder only when the user chooses it, and a tool that is not read-only asks before every call.
- A page of a plugin (`plugin_view.go`) is the only thing that the web engine of the system shows. It loads with the first page; without it the tab says what to install. The page is not trusted: its document is that of `pluginSandboxDocument`, sandboxed by a header so that it has no origin and no storage. Each has a scheme that serves only the files of its plugin, a memory-only store of its own, and no navigation, windows, downloads or network it has not declared. It can post to the application what it likes, so `pluginView.hear` and `plugin_request` take every message as one of the plugin and look at its permissions themselves. The page is the document of its view and no frame in one: WebView2 does not ask the application for all of the files of a frame without an origin. On Windows its address is an `https` one, which `WebScheme.PageURL` tells for the policy.
- `dbx-viva -check-pages` shows the page of a test plugin (`plugin_check`) in a window, and fails unless it loads, reaches its program and is refused everything else. CI runs it on each system.
- A plugin can add types of connections (`plugin_connection.go`, `plugin_connection_form.go`). Its manifest has the fields of the form and when each is shown, and a field says where its value is kept; what is secret goes where the core keeps passwords. The core looks at the values once more before the plugin gets them. Saving a connection that is open leaves it as it is, because closing it would end all that the plugin runs there.
- Plugins add commands and entries of menus. A command opens a page of its plugin, from the quick open (`quick_items.go`) and from the shortcuts (`plugin_shortcuts.go`, `plugin_shortcut_bar.go`): a rail at a side of the window by default, or under the tree, in the toolbar or beside the Plugin Center, as the setting shared with the web client says. The entries for connections, tables and routines are in `plugin_menu.go`; those a program makes are asked for when the menu opens and shown when they arrive. There is no bottom dock and no dialog for a page, so what asks for one opens as a tab.
- The files of a plugin (`plugin_files.go`) can be looked through and, up to 256 KB, looked at. As in the web client nothing is changed there; the pages of the plugins do that.
- What a page can ask for is in `plugin_requests.go` and, for the models, `plugin_ai.go`; the core answers in `plugin_pages.rs`, `plugin_storage.rs` and `plugin_ai.rs`. Reading the clipboard, opening an address and sending a text to a model ask the user first. Files have a number that the user's choice gave the page, and never a path. Media addresses, dropped files, floating windows and commands are not there yet, and the page is told so by `capabilities`.
- A chat is an `aiChat` of its own, so its reply goes on while another is on screen; `assistant.running` has those. It is stored when a question is sent and when the reply has ended, in the store of the desktop client and with what that added to it. The text of an excerpt is not stored.
- What a question needs besides text is an `aiRequest`. Files are read by `ai.attachment`, with the limits and encodings of `aiAttachments.ts`; their content is for one question and the store keeps only their names. Pictures pass the script by: it is told that there are some, and `ai.rs` adds them. The action "auto" is found by the web client's rules, or by a short question to the model that the script asks through `host.ts` and Rust ends after three seconds.
- `aiChat.scope` are the databases a model may look at. Statements run in `aiChat.at` only. The web search has keys of its own (`ai_search.rs`), and a question may use it only when the button was on as it was sent.
- `js/mongo.js` is the web client's rules for documents: what a grid shows of a BSON value and what an edit of it means, how a filter is read and completed. `mongo_script.rs` keeps it in one engine. It is made by `js/build-mongo.mjs`, and `cargo test` tells when that has to run again, as for `web-sql.js`.
- A `documentsPage` keeps the grid in a `queryTab` of its own that is not among the tabs of the window. The result area asks `tab.documents` where that is about documents and not SQL: for a page, a count, a sort and a save.
- Documents come twice: as the web client shows them, where all numbers look alike, and with every type written out. A save goes by the second, so what was not edited keeps its type, also inside of an edited object. A document whose `_id` is an object, a date, a binary or a decimal is found by a condition; the web client does not find those to update.
- `value.go` and `columntype.go` follow `dataGridCellCoercion.ts` and `dataGridColumnType.ts` of the web client; change both sides together.
- What works without DBX belongs in Viva, as `ui/datagrid` does.

The web client's choice between DOM and canvas rendering (`DATA_GRID_RENDER_MODES`) is not carried over: Viva paints natively and has one renderer. Compare against the web grid in canvas mode, its default.

## Languages

The code is written in English, and `say.go` has what shows it in the language of the user: `tr("Cancel")`, `trf("%d tables", count)` for `fmt.Sprintf`, and `trIn("diagram.tableMode", "Table View")` for a word with several meanings, with its path in the locale files of the web client. A text without a translation is shown in English.

- Put `tr` where a text is drawn. What is compared, stored or used as a key stays English, so a language changes no logic. A text that is kept longer than a paint, such as the label of a node in the sidebar, is kept in English too: the language can change while it is there.
- Never put `tr` around a name, a value, SQL or what a server says. A table can be called "Users". A helper that draws both takes texts that are translated already.
- Write a sentence as one text: `trf("Failed to save SQL: %s", err)`, not two pieces and a `+`, because other languages have another order. `tr("Drop " + kind)` is fine when each of the results is a text of the web client. The keys of a command and what follows a colon need no text of their own: "Refresh (%s)" is found by "Refresh".
- The words are those of the web client. Use its exact English, and they are there in 14 languages. `language/make.mjs` makes the tables in `language/tables` from its locale files; a test fails when one of them changed since. Then run `node apps/desktop-viva/language/make.mjs`, which needs no packages, also after a merge that has a conflict in a table.
- `language/texts.json` is for the rest: `add` has texts the web client does not have, with `{name}` where a value goes, and `choose` names the path to take a word from where most places of the web client mean something else. It has Simplified and Traditional Chinese; the 369 texts in it are in English in the other languages.

`language/mark` finds the texts that are drawn without `tr`, and puts it there:

```sh
go run ./language/mark                  # lists them, and what has no translation
go run ./language/mark 'table_*.go'     # marks them in these files; read the diff
```

For each place that draws a text it finds what can get there, through variables, fields, lists, parameters and results. Where only texts of the client can, it marks the place; where names or values can too, it marks the constants on their way, so that data is never looked up. A test does the same and fails for a text that is not marked, has no translation in Chinese, or for data that is looked up. `main.go` there has the exceptions: `keptInEnglish` for what is drawn and is not to be marked, such as SQL, and `sameEverywhere` for names and units. The files of `pending` in `mark_test.go` are not marked yet: mark them, add their texts, and take them off that list.

## Build

`go.mod` pins the Viva commit of [vivaui/viva#760](https://github.com/vivaui/viva/pull/760), because `ui/datagrid` is not in a release yet. Move it to the release that includes it.

From the DBX repository root, on Linux with Go 1.27 and the GTK 3 libraries (on macOS leave out `CGO_ENABLED=0`; on Windows the program is `dbx-viva.exe`):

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

## Build and package on each system

The client is built on the system and the processor it is for, because the Rust library is not cross-compiled here. `.github/workflows/viva-client.yml` does it for macOS, Windows and Linux on x64 and arm64: it tests the client, makes the packages, starts what is in each of them without a window and keeps them as artifacts for a week. It runs when this directory or `crates/dbx-viva-ffi` changes, and by hand.

Everywhere: Rust 1.97, Go 1.27, and Perl for the OpenSSL that SQLCipher brings.

| System | Also needed | Packages |
|---|---|---|
| macOS 12 or later | Xcode command-line tools: Viva reaches Cocoa through cgo | `DBX Viva.app`, `.dmg` |
| Windows 10 or later | Visual Studio Build Tools with C++ (and Clang on arm64), Git Bash, a complete Perl such as Strawberry Perl named by `OPENSSL_SRC_PERL` (that of Git lacks modules), [NSIS](https://nsis.sourceforge.io) for the installer | `-setup.exe` for the current user, `.zip` |
| Linux with GTK 3, and WebKitGTK 4.1 for the pages of plugins (the `.deb` recommends it) | A C compiler; nothing of GTK to build | `.deb`, `.AppImage`, `.tar.gz` with an install script |

```sh
bash apps/desktop-viva/packaging/package.sh    # into target/viva-packages
```

`package.sh` builds the library with the `viva` profile of the root `Cargo.toml` and gives it to `viva package`, the packager of the Viva version `go.mod` pins. `viva.toml` has the name, identifier, version and icon. Without packages, build as above: a program finds the library that is beside it.

```sh
target/debug/dbx-viva -version
target/debug/dbx-viva -check
```

`-check` loads the library, opens a temporary state directory, asks the core for its settings and paints one frame with the text engine of the system. It needs no display and does not touch your data.

The packages are not published, and not signed with a certificate. For that, `viva package` takes what it needs from the environment (`viva help package` lists all of it):

- macOS: a Developer ID certificate (`APPLE_SIGNING_IDENTITY`, or `APPLE_CERTIFICATE` with its password) and credentials for notarization. The library is signed with the bundle. Until then a downloaded app opens only after `xattr -dr com.apple.quarantine "DBX Viva.app"`. `package.sh` signs ad hoc when there is no certificate, which seals the bundle but tells macOS nothing about who made it.
- Windows: a certificate (`WINDOWS_CERTIFICATE_FILE`) or a signing command (`WINDOWS_SIGN_COMMAND`). SmartScreen warns about the installer until then. `dbx_viva_ffi.dll` is packaged as it is and has to be signed before `package.sh` packages it.
- Linux: the packages run on Ubuntu 22.04 and what is newer, the glibc of the system they are built on.

## Its data and that of the desktop client

The identifier is `com.dbx.viva`, so the client can be installed beside the DBX desktop client, `com.dbx.app`, and keeps its data beside it: in `com.dbx.viva` of `~/Library/Application Support`, `%AppData%` or `~/.local/share`. It never opens the data of the desktop client on its own.

`-state-dir`, or `DBX_DATA_DIR` as for every DBX client, opens another directory, also the one of the desktop client. Then:

- Connections, settings, history and the SQL library are shared, passwords included. The client reads the desktop client's key for saved passwords from the credential store of the system (macOS asks for permission) and never writes one there. A directory the client makes has its own key, `.dbx/secret.key`, and the credential store is not used at all.
- It refuses data that an older DBX left unencrypted: the desktop client upgrades that, after a backup.
- Drivers, the Java runtime and the JDBC plugin are not shared. They are in the state directory, or in this client's own directory (`com.dbx.viva`) while it uses the data of the desktop client. Those the desktop client has in `~/.dbx` are neither used nor changed, because it can be running with them; a connection asks to install its driver here once more.
- Both can be open at once. SQLite lets them take turns, but neither sees what the other changes until it is started again, and the last to save wins. The desktop client writes all its connections when one is edited, which undoes what this client changed or deleted since the desktop client was started.
- A second window on the same directory is not opened: starting the client again shows the first one.

An MCP client reaches this client's data when `dbx-mcp` runs with `DBX_DATA_DIR` set to its state directory and `DBX_LOCAL_KEY_POLICY=managed`; without them it uses the desktop client's. The configurations that **Settings > MCP** shows set both. Opening a table, showing a query and approving a statement need the window to be open.

## Run a query

Without `-connection` the window opens with the connections saved in the state directory, which **New Connection** adds to; a password is stored there as the other DBX clients store it. `-connection` adds connections for one run and opens a query on the first. It takes a JSON file containing one DBX `ConnectionConfig` or an array of them. A connection that was edited in the application is a saved one from then on, and is used instead of the one in the file with the same ID. Keep this file outside the repository. Its host and port must be reachable from the Viva process, even when DBX Web reaches the same database by a container hostname.

```sh
target/debug/dbx-viva \
  -connection /path/to/connection.json -database dbx \
  -state-dir "$(mktemp -d)" \
  -sql 'SELECT * FROM journey.pilgrims ORDER BY id;'
```

Click **Run** to execute the statement. The size of the panes and the order of the tabs are kept in `viva-layout.json` in the state directory. For comparison with DBX Web, `-result-json FILE` saves the last successful result and `-trace FILE` writes the state of the grid (selection, drafts, editor and scroll position) and the names of the tabs as JSON lines whenever it changes.

## Fonts

`fonts/Geist-Variable.ttf` is the web client's `geist-latin-wght-normal.woff2` as TrueType. `fonts/Geist-Tabular.ttf` is the same font with its tabular digits (`tnum`) as the default ones, which the web client selects in CSS.

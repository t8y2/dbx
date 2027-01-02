// Command mark finds the texts of the client that are drawn without tr, and puts it there.
//
//	go run ./language/mark                 lists them, and texts without a translation
//	go run ./language/mark table_*.go ...  marks them in these files
//
// For each place that draws a text it finds what can get there, through variables, fields,
// slices, maps, parameters and results. Where that is only texts of the client, the place is
// marked. Where names or values get there too, only the constants on their way are, so that
// data is never looked up. A place it knows nothing of has data.
package main

import (
	"fmt"
	"go/ast"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// keptInEnglish are variables, fields and constants that are drawn and are no texts to
// translate: labels that are kept longer than a paint, which what draws them translates,
// SQL, and what is translated where it is made.
var keptInEnglish = []string{
	"mcp_http.go code", "mcp_http.go problem", "mcp_http.go failure", "mcp_http.go Bearer Token", // names, and what is translated where it is made
	"mcp_page.go curl -fsSL https://dbxio.com/install-mcp | sh", `mcp_page.go powershell -NoProfile -Command "irm https://dbxio.com/install-mcp.ps1 | iex"`, // commands
	// What codemirror-vim says in the web client, which translates none of it.
	"editor_vim.go Mark not set", "editor_vim.go Pattern not found: %s", "editor_vim.go Already at oldest change", "editor_vim.go Already at newest change",
	"editor_vim_ex.go Mark not set", "editor_vim_ex.go Pattern not found: %s", "editor_vim_ex.go Usage: :dbx <action>",
	"editor_vim_ex.go Unknown DBX action: %s", `editor_vim_ex.go Not an editor command ":%s"`, "editor_vim_view.go key", `editor_vim_view.go "recording @" + string(v.mem.recording)`,
	`editor_vim.go "Pattern not found: " + pattern`, `editor_vim_ex.go "Pattern not found: " + pattern`, `editor_vim_ex.go "Pattern not found: " + v.mem.search`,
	`editor_vim_ex.go "Unknown DBX action: " + args[0]`, `editor_vim_ex.go "Not an editor command \":" + input + "\""`,
	"connection_copy.go name", "connection_copy.go driver", "connection_copy.go jdbc:%s://%s/%s%s", "connection_failure.go route", "connection_driver.go projects/%s/instances/%s/databases/%s",
	"connection_driver_form.go SQL Server", "mongo_connection.go MongoDB (Legacy)", "connection_gaussdb.go GaussDB", "connection_driver_form.go SQL Server legacy compatibility component", "driver_agents.go → v", "driver_jdbc.go → v",
	"connection_kv.go v2 (etcd 2.x)", "connection_kv.go v3 (etcd 3.x)", "connection_kv.go zookeeperExample", "kv_dialogs.go %s · TTL %ds", `kv_files.go "[base64:" + v.Data + "]"`, "kv_find.go format.kind", `kv_find.go "rev " + factText(one.key.Modified)`, "kv_lease.go TTL %ds", "kv_lease.go TTL %ds / %s", "kv_page.go row[0]", "kv_transfer.go t.progress", "etcd_dashboard.go card.name", "etcd_users.go done", "kv_page.go name",
	"oracle_users.go oracleProfile", "oracle_users.go oraclePasswordRequired",
	"connection_kinds.go label", "connection_kinds.go urlExample", "connection_kinds.go defaultDatabase", "connection_kinds.go Custom",
	"connection_kinds.go name", "connection_params.go name", "connection_params.go fallback",
	"diagram_sync.go %s (DROP TABLE)", "diagram_sync.go %s (ALTER)", "diagram_sync.go %s (%d cols, CREATE)", "diagram_sync.go %s (%s cols, ALTER)", // as the web client writes them
	"result_binary.go text + \" \" + name", "result_binary.go name", "result_binary.go %d bytes", "result_transform_view.go why", "result_transform_view.go problem", "result_transform.go extension", "result_transform_view.go kind.extension", "result_transform_view.go file.kind.extension",
	"sidebar_node.go label", "history_panel.go badge", "editor_bar.go tip", "say_core.go message", "tab_session.go Tx:",
	"table_structure.go after", "table_structure.go column", "table_structure.go UInt64", "table_structure.go enum(%s)", "table_structure_columns.go preset[0]",
	"redis_console.go db%d>", "redis_form.go insecure", "redis_sidebar.go label",
	"mongo_field.go f.name", "mongo_page.go problem", "mongo_gridfs.go field.label", "mongo_gridfs.go units[unit]", "mongo_gridfs.go about",
	"table_suggest.go label", "ai_partner.go label", "settings_ai_search.go label",
	"settings_about.go system",
	"mq_browser.go problem", "mq_browser.go text", "mq_clients.go rate", "mq_core.go units[unit]", "mq_form.go sample", "mq_form.go Authorization", "mq_page.go text",
	"mq_page.go name", "mq_page.go message", "mq_policies.go text", "mq_policies.go note", "mq_records.go Protobuf", "mq_send.go {\"key\": \"value\"}",
	"mq_exchanges.go (AMQP default)", "mq_form_parts.go placeholder", "mq_form_parts.go title", "mq_host_policies.go ^dbx-", "mq_message_page.go application/json",
	"mq_message_page.go name", "mq_queues.go about", "mq_queues.go label", "mq_queues.go name", "mq_rocket_groups.go label", "mq_rocket_topics.go title", "mq_table.go said", "mq_rocket_groups.go broker", "mq_rocket_groups.go queue",
	"mq_pulsar_stats.go in", "mq_pulsar_stats.go out", `mq_pulsar_stats.go tr("Rate trend") + " (msg/s)"`, `mq_pulsar_stats.go tr("Consumer lag") + " (ms)"`, `mq_raw.go "HTTP " + strconv.Itoa(r.answer.Status)`, "mq_raw.go GET",
	"mq_mqtt_messages.go QoS%d", "mq_mqtt_publish.go QoS:%d   retain:%d", "mq_mqtt_topics.go text", "mq_mqtt_topics.go QoS %d", "mq_mqtt_topics.go QoS %d — %s",
	"ai_partner.go label", "settings_ai_search.go label", "plugin_dialogs.go obstacle", "plugin_page.go obstacle", `plugin_installed.go " · v"`,
	"ai_chat.go \n\n```sql\n%s\n```\n\n", "ai_message.go ↑%s ↓%s tokens", "kv_dialogs.go Blob (Base64)", "settings_ai.go X-Tenant-ID",
	"mongo_field.go name", "elastic_profile.go self %s", "elastic_profile.go total %s", "elastic_profile.go name", "elastic_profile.go %sns", "elastic_response.go HTTP %s", "result_toolbar.go default.%s", "elastic_page.go compare", "elastic_page.go boolClauses[0]", "elastic_sidebar.go DELETE /%s", `elastic_sidebar.go SELECT * FROM "%s"`, "nacos_access.go text", "nacos_dashboard.go shownSize(resource(\"vmsBytes\"))", "nacos_dashboard.go unit", "nacos_editor.go text", "nacos_editor.go reason", "nacos_form.go problem", "nacos_replace_page.go undone", "nacos_services_page.go notice", "nacos_services_page.go blocks[i].note", "nacos_services_page.go intro",
	"store.go PK: %s", "store.go  · SK: %s", "store.go dynamoHost", "store.go text",
	"vector_request.go line", "vector_request.go POST %s/delete?wait=true", "vector_request.go PUT %s?wait=true", "vector_request.go POST %s/search", "vector_request.go POST %s/scroll", "vector_request.go POST /v2/vectordb/entities/%s", "vector_request.go action", "vector_request.go DELETE /v1/objects/{id}", "vector_request.go POST /v1/objects", "vector_request.go POST /v1/graphql", "vector_request.go GET /v1/objects?class=%s&limit=100", "vector_request.go POST %s/delete", "vector_request.go POST %s/upsert", "vector_request.go POST %s/query", "vector_request.go POST %s/get", "mongo_fields.go text",
	"json_tree.go text", "solr_query.go label", "solr_query.go example", "solr_query.go none", "solr_query.go JSON Query", "solr_query.go {\"query\":\"code:BLOMUS*\",\"limit\":20}", "solr_query.go %s - query", "solr_query.go Raw Query Parameters", "solr_query.go key %s", "solr_query.go value %s", "solr_query.go numFound: %d", "solr_query.go %.0f ms", "solr_view.go HTTP %d", "solr_view.go %.0f ms", "solr_view.go uniqueKey: %s", "solr_view.go PK", "solr_view.go copyFields", "solr_view.go example", "solr_view.go heading", "solr_view.go what", "solr_view.go replication enable:", "solr_view.go replicateAfter:", "solr.go instanceDir (%s)", "meili.go heading", "meili.go card.name", "meili_documents.go state", "meili_documents.go default", "meili_settings.go fact[0]", "solr.go caption",
	`table_write.go name + " · INSERT (N)…"`, "settings_updates.go name", "ai_message.go %.1fs", "platform_system.go Linux", "settings_sync.go hint", "settings_about.go fact[0]",
	"consul_services_page.go blocked", "consul_health_page.go blocked", "consul_parts.go title", "consul_services_page.go heading", "consul_transfer.go \"ACL \" + seen", "consul_core.go Datacenter", "consul_overview.go head", "kv_page.go row.name", "kv_dialogs.go words.example", "kv_dialogs.go p.words().example",
	"nacos_access.go text", "nacos_dashboard.go shownSize(resource(\"vmsBytes\"))", "nacos_dashboard.go unit", "nacos_editor.go text", "nacos_editor.go reason", "nacos_form.go problem",
	"nacos_replace_page.go undone", "nacos_services_page.go notice", "nacos_services_page.go blocks[i].note", "nacos_services_page.go intro",
	"mq_exchanges.go (AMQP default)", "mq_form_parts.go placeholder", "mq_form_parts.go title", "mq_host_policies.go ^dbx-", "mq_message_page.go application/json", "mq_message_page.go name", "mq_queues.go about", "mq_queues.go label", "mq_queues.go name",
	"mq_rocket_groups.go label", "mq_rocket_topics.go title", "mq_table.go said", "mq_rocket_groups.go broker", "mq_rocket_groups.go queue",
	"ai_partner.go label", "settings_ai_search.go label", "mq_pulsar_stats.go in", "mq_pulsar_stats.go out", `mq_pulsar_stats.go tr("Rate trend") + " (msg/s)"`, `mq_pulsar_stats.go tr("Consumer lag") + " (ms)"`, `mq_raw.go "HTTP " + strconv.Itoa(r.answer.Status)`, "mq_raw.go GET", "mq_mqtt_messages.go QoS%d", "mq_mqtt_publish.go QoS:%d   retain:%d", "mq_mqtt_topics.go text", "mq_mqtt_topics.go QoS %d", "mq_mqtt_topics.go QoS %d — %s", "plugin_dialogs.go obstacle", "plugin_page.go obstacle", `plugin_installed.go " · v"`, "store.go PK: %s", "store.go  · SK: %s", "store.go dynamoHost", "store.go text", "vector_request.go line", "vector_request.go POST %s/delete?wait=true", "vector_request.go PUT %s?wait=true", "vector_request.go POST %s/search", "vector_request.go POST %s/scroll", "vector_request.go POST /v2/vectordb/entities/%s", "vector_request.go action", "vector_request.go DELETE /v1/objects/{id}", "vector_request.go POST /v1/objects", "vector_request.go POST /v1/graphql", "vector_request.go GET /v1/objects?class=%s&limit=100", "vector_request.go POST %s/delete", "vector_request.go POST %s/upsert", "vector_request.go POST %s/query", "vector_request.go POST %s/get", "mongo_fields.go text",
	"table_write.go statement", "admin_change.go warning", `docs_dictionary.go name + "-data-dictionary." + d.format`, "docs_dictionary.go name", "docs_dictionary_view.go names[]",
	"sidebar_places.go sql",
	`table_write.go name + " · INSERT (N)…"`, "settings_updates.go name", "ai_message.go %.1fs",
}

// sameEverywhere are texts that are written so in every language. Texts without a small
// letter, such as SQL, need no line here.
var sameEverywhere = []string{
	"Bearer Token", "Authorization: Bearer",
	"curl -fsSL https://dbxio.com/install-mcp | sh", `powershell -NoProfile -Command "irm https://dbxio.com/install-mcp.ps1 | iex"`,
	"Antigravity", "Cherry Studio", "CodeBuddy Code CLI", "Codex", "DeepSeek Harness", "OpenCode", "Pi", "Qoder", "Windsurf", "WorkBuddy", "ZCode",
	"Meilisearch", "HBase", "solr-spec", "solr-impl", "lucene-spec", "lucene-impl", "replication enable:", "replicateAfter:",
	"$.user.name", "$name", "${name}", "#{name}", "&name", "<foreach>", "@name", "[${name}]", "@set …;", "ID-${value}", `{"0":"Pending","1":"Paid"}`,
	"#2563eb", "#7c3aed", "#db2777", "#dc2626",
	"kind", "kind:column", "kind:file", "kind:table", "source:remote",
	"sk-...",
	"%d ms", "%d μs", "%s ms", "%s µs", "KiB", "%dpx", "%gpx", "px",
	"topK", "find", "sort", "DBX Viva", "GitHub Gist", "GitLab Snippets", "WebDAV", `{"uploadDate":-1}`, `{"name":1}`, `{ "status": "active" }`, "$external", "mongodb+srv://user:pass@cluster.mongodb.net/mydb", "JavaScript (mongosh)", "en, th, en_US, simple", "example_bucket",
	"Cloudflare API Token", "orders-2026", "Mapping · ES 7+",
	"serfHealth", "DNS TTL %s", "LTime %s",
	"Aa", "Ctrl", "Ctrl+1–%d", "Del", "Esc",
	"DBX · %s", "Eclipse", "JetBrains", "SELECT t.*\nFROM ${1:table} t\nWHERE t.del_flag = 0\nLIMIT 100;",
	"my-database", "my-instance", "my-project", "org.h2.Driver", "sa", "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9...",
	"Apache Hive", "Apache Kylin", "ArgoDB (Transwarp)", "ClickHouse", "Dameng", "DuckDB", "DuckDB 1.5.6", "DuckDB 2.0.1", "GBase 8a", "GBase 8c", "GBase 8s", "Ignite 2.x", "Ignite 3.x",
	"KingbaseES", "Maven Central", "南大通用 GBase 8a",
	"OpenAPI + Prometheus", "OpenAPI", "tag1,tag2", "Nacos 2.x", "Nacos 3.x", "r-nacos",
	"redis-1:6379\nredis-2:6379", "sentinel-1:26379\nsentinel-2:26379", "Redis Pub/Sub",
	"DbUnit", "tenant-a", "Deflate", "Msgpack", "PHP Serialize", "Pickle", "Protobuf", "Stream", "Zlib", "GitHub", "JSON Lines", "Markdown", "MongoDB", "MySQL", "Oracle", "PostgreSQL", "PostgreSQL %s", "SQLite", "npx @dbx-app/mcp-server",
	"AMQP %s", "QoS", "QoS 0", "QoS 1", "QoS 2",
	"sk-...",
	"v2 (etcd 2.x)", "v3 (etcd 3.x)",
	// What the web client's dashboard of etcd has in English everywhere.
	"etcd %s", "etcd %s · %s", "Heartbeat %s", "Read index %s · Slow %s", "WAL fsync %s", "WAL write %s · %s", "Commit %s", "Snapshot %s · Defrag %s", "Defrag %s", "Snapshot apply %s", "Heap %s / %s",
	"RSS %s", "%s goroutines", "%s threads · GOMAXPROCS %s", "CPU %s", "FD %s / %s · %s", "Peer %s", "GC %s · %s objects", "Cluster %s", "Auth revision %s", "Keys %s", "Health %s / %s", "%.1f ms", "%.2f ms",
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(patterns []string) error {
	p, err := load(".", keptInEnglish)
	if err != nil {
		return err
	}
	files := map[string]bool{}
	for name := range p.files {
		files[name] = len(patterns) == 0
		for _, pattern := range patterns {
			if ok, err := filepath.Match(pattern, name); err != nil {
				return err
			} else if ok {
				files[name] = true
			}
		}
	}
	m := p.mark(files)
	if len(patterns) == 0 {
		for _, line := range slices.Concat(m.report(), p.looksUpData(), p.untranslated()) {
			fmt.Println(line)
		}
		return nil
	}
	for name, edits := range m.edits {
		path := filepath.Join(p.dir, name)
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if err := os.WriteFile(path, apply(source, edits), 0o644); err != nil {
			return err
		}
		fmt.Printf("%s: %d\n", name, len(edits))
	}
	return nil
}

// report lists what is not marked, by file and line.
func (m *marking) report() []string {
	var lines []string
	for name, edits := range m.edits {
		for _, e := range edits {
			if e.what != "" {
				lines = append(lines, fmt.Sprintf("%s:%d: %s is drawn without tr", name, e.at.Line, e.what))
			}
		}
	}
	lines = append(lines, m.unsure...)
	slices.Sort(lines)
	return slices.Compact(lines)
}

// untranslated lists the texts that are marked and have no translation in Chinese, which has
// all of them.
func (p *program) untranslated() []string {
	if err := language.Use("zh-CN"); err != nil {
		return []string{err.Error()}
	}
	defer func() { _ = language.Use("en") }()
	seen := map[*place]bool{}
	texts := map[string]string{}
	var look func(e ast.Expr, file string)
	var from func(at *place)
	from = func(at *place) {
		if at == nil || seen[at] {
			return
		}
		seen[at] = true
		for _, one := range at.from {
			if one.place != nil {
				from(one.place)
			} else {
				look(one.expr, one.file)
			}
		}
	}
	look = func(e ast.Expr, file string) {
		e = ast.Unparen(e)
		if text, ok := p.constantText(e); ok {
			texts[text] = file
			return
		}
		if call, ok := e.(*ast.CallExpr); ok {
			switch _, name := p.callee(call); name {
			case "cmp.Or", "firstText":
				for _, one := range call.Args {
					look(one, file)
				}
				return
			case "tr", "trf", "trIn", "fmt.Sprintf":
				return
			}
		}
		from(p.place(e))
	}
	for name, file := range p.files {
		ast.Inspect(file, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok {
				if _, callee := p.callee(call); callee == "tr" || callee == "trf" {
					look(call.Args[0], name)
				}
			}
			return true
		})
	}
	var lines []string
	for text, file := range texts {
		bare := verb.ReplaceAllString(text, "")
		if hasWords(bare) && strings.ContainsFunc(bare, unicode.IsLower) && !slices.Contains(sameEverywhere, text) && !language.Known(text) {
			lines = append(lines, fmt.Sprintf("%s: %q has no translation", file, text))
		}
	}
	slices.Sort(lines)
	return lines
}

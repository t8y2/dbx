package main

import (
	"errors"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"
)

// redisSettings are what only a Redis connection has, by the names the core stores.
type redisSettings struct {
	RedisMode        string   `json:"redis_connection_mode,omitempty"`
	SentinelMaster   string   `json:"redis_sentinel_master"`
	SentinelNodes    string   `json:"redis_sentinel_nodes"`
	SentinelUser     string   `json:"redis_sentinel_username"`
	SentinelPassword string   `json:"redis_sentinel_password"`
	SentinelTLS      bool     `json:"redis_sentinel_tls"`
	ClusterNodes     string   `json:"redis_cluster_nodes"`
	KeySeparator     string   `json:"redis_key_separator"`
	KeyFilter        *string  `json:"redis_key_filter"`
	KeyTemplates     []string `json:"redis_key_templates,omitempty"` // left out for none: the core takes no null
	ScanPageSize     int      `json:"redis_scan_page_size,omitempty"`
}

const (
	standaloneRedis = "standalone"
	sentinelRedis   = "sentinel"
	clusterRedis    = "cluster"

	defaultKeySeparator = ":"
	defaultScanPageSize = 1000
)

var redisModes = words{{standaloneRedis, "Standalone"}, {sentinelRedis, "Sentinel"}, {clusterRedis, "Cluster"}}

var redisPageSizes = []int{200, 1000, 2000, 5000, 10000}

func (k *connectionKind) isRedis() bool { return k.isType("redis") }

// reset fills in what is usual for a new connection of the kind.
func (c *redisSettings) reset(kind *connectionKind) {
	*c = redisSettings{KeySeparator: defaultKeySeparator, KeyTemplates: []string{}}
	if kind.isRedis() {
		c.RedisMode, c.ScanPageSize = standaloneRedis, defaultScanPageSize
	}
}

// declareRedis is the form between the color and the information about the server.
func (d *connectionDialog) declareRedis() {
	config, grid := &d.config, basicGrid
	mode := &config.RedisMode
	if *mode == "" {
		*mode = standaloneRedis
	}
	grid.row(tr("Connection Mode"), func() {
		ui.Row().Gap(8).Children(func() {
			for _, option := range redisModes {
				ui.Key(option.value)
				if choiceButton(tr(option.text), *mode == option.value).Clicked() {
					*mode = option.value
				}
			}
		})
	})
	host := map[string]string{sentinelRedis: "First Sentinel", clusterRedis: "First Seed Node"}[*mode]
	grid.row(firstText(tr(host), tr("Host")), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, tr("Host"), "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	switch *mode {
	case sentinelRedis:
		grid.tall("Sentinel Nodes", func() { nodeList(&config.SentinelNodes, "Sentinel Nodes", "sentinel-1:26379\nsentinel-2:26379") })
		grid.row(tr("Master Name"), func() { lineField(&config.SentinelMaster, "Master Name", "mymaster") })
		grid.row(tr("Sentinel User"), func() { lineField(&config.SentinelUser, "Sentinel User", "") })
		grid.row(tr("Sentinel Password"), func() { d.secret(&config.SentinelPassword, "Sentinel Password", "") })
		grid.row(tr("Sentinel TLS"), func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				on := ui.Checkbox(&config.SentinelTLS, tr("Sentinel TLS")).Size(14, 14)
				ui.Text(tr("Use TLS when connecting to Sentinel nodes")).FontSize(14).Color(mutedInk).LabelFor(on.N().ID)
			})
		})
	case clusterRedis:
		grid.tall("Cluster Seed Nodes", func() { nodeList(&config.ClusterNodes, "Cluster Seed Nodes", "redis-1:6379\nredis-2:6379") })
	}
	grid.row(trIn("connection.user", "User"), func() { lineField(&config.Username, "User", "default") })
	grid.row(tr("Password"), func() { d.secret(&config.Password, "Password", "Optional") })
	d.declareSavePassword()
	grid.row(tr("Key Namespace Separator"), func() { lineField(&config.KeySeparator, "Key Namespace Separator", defaultKeySeparator) })
	grid.tall("Default Key filter", func() {
		filter := ""
		if config.KeyFilter != nil {
			filter = *config.KeyFilter
		}
		if lineField(&filter, "Default Key filter", "order:*").Changed() {
			config.KeyFilter = &filter
		}
		hint(tr("Redis glob pattern, e.g. order:*. Leave blank to show all keys. New tabs use this as their browsing scope without filling the search box; searches stay within this scope. Existing tabs keep their scope."))
	})
	grid.tall("Key search templates", func() {
		text := strings.Join(config.KeyTemplates, "\n")
		if nodeList(&text, "Key search templates", "Example:\nuser:{$userId}\nv3:adui:{$positionID}").Changed() {
			config.KeyTemplates = strings.Split(text, "\n")
		}
		hint(tr("One template per line. When set, these replace the global Redis key templates for this connection."))
	})
}

func nodeList(value *string, label, placeholder string) ui.Box {
	return ui.TextArea(value, tr(label), tr(placeholder)).FillWidth().Height(76)
}

func (d *connectionDialog) declareRedisTLS() {
	config, grid := &d.config, basicGrid
	grid.tall("Skip certificate verification", func() {
		skip := config.boolParameter("insecure")
		row := checkRow(&skip, "Skip certificate verification", "Equivalent to redis-cli --tls --insecure, for self-signed certificates or private CAs.")
		if enabled(row, config.SSL).Changed() {
			insecure := ""
			if skip {
				insecure = "true"
			}
			config.URLParams = setQueryParameter(config.URLParams, "insecure", insecure)
		}
	})
	grid.row(tr("CA certificate (optional)"), func() { d.path(&config.CACert, "CA certificate", "Path to a PEM CA certificate", config.SSL) })
	grid.row(tr("Client certificate (optional)"), func() {
		d.path(&config.ClientCert, "Client certificate", "Path to a PEM client certificate", config.SSL)
	})
	grid.row(tr("Client private key (optional)"), func() {
		d.path(&config.ClientKey, "Client private key", "Path to a PEM client private key", config.SSL)
	})
	grid.row("", func() {
		hint(tr("Leave the CA certificate empty to use the system trust store. Configure both the client certificate and key when the server requires mutual TLS (tls-auth-clients yes)."))
	})
}

// declareRedisBrowsing is the part of the advanced settings about browsing keys.
func (w *workspace) declareRedisBrowsing() {
	config := &w.dialog.config
	advancedGrid.row(tr("Redis scan count"), func() {
		if config.ScanPageSize == 0 { // it was saved before there was a choice
			config.ScanPageSize = defaultScanPageSize
		}
		chosen := strconv.Itoa(config.ScanPageSize)
		offered := redisPageSizes
		if !slices.Contains(offered, config.ScanPageSize) {
			offered = append([]int{config.ScanPageSize}, offered...)
		}
		sizes := make(options, len(offered))
		for i, size := range offered {
			sizes[i].value, sizes[i].name = strconv.Itoa(size), trf("%d keys", size)
		}
		ui.Row().FillWidth().Children(func() {
			var box ui.Box
			chosen, box = choose("Redis scan count", chosen, sizes)
			box.FillWidth()
		})
		if size, err := strconv.Atoi(chosen); err == nil {
			config.ScanPageSize = size
		}
		hint(tr("Keys requested per Redis SCAN page when browsing keys."))
	})
	if w.dialog.redisPreview == nil {
		text := strconv.Itoa(prefs.RedisPreview)
		w.dialog.redisPreview = &text
	}
	advancedGrid.row(tr("Value preview limit"), func() {
		ui.Row().Gap(8).Items(ui.Center).Children(func() {
			ui.TextField(w.dialog.redisPreview, tr("Value preview limit"), "").Width(128).Height(32).FontSize(12)
			ui.Text(tr("KiB")).FontSize(14).Color(mutedInk)
		})
		hint(tr("Maximum String and Bitmap value size loaded in the editor. Default: 1 MiB; range: 1–65536 KiB (64 MiB). Larger values can be downloaded in full. Changing this refreshes open details without unsaved edits."))
	})
}

// keepRedisPreview stores the limit that was set in the form of a connection. It is one
// for all connections.
func (w *workspace) keepRedisPreview(typed *string) {
	if typed == nil {
		return
	}
	if limit, err := strconv.ParseFloat(strings.TrimSpace(*typed), 64); err == nil && !math.IsNaN(limit) {
		w.changePreferences(func(p *preferences) { p.RedisPreview = int(math.Round(min(max(limit, 1), maxRedisPreview))) })
	}
}

var nodeSeparators = regexp.MustCompile(`[\n,;]+`)

// distinctLines are the lines of a list without empty ones and repeats.
func distinctLines(lines []string) []string {
	found := []string{}
	for _, line := range lines {
		if line = strings.TrimSpace(line); line != "" && !slices.Contains(found, line) {
			found = append(found, line)
		}
	}
	return found
}

func normalNodes(text string) []string {
	return slices.DeleteFunc(nodeSeparators.Split(strings.ReplaceAll(text, " ", ""), -1), func(node string) bool { return node == "" })
}

// completeRedis brings the settings of a Redis connection into the form they are stored
// in. The first node of a list is also the host.
func (c *connectionConfig) completeRedis() error {
	if c.DatabaseType != "redis" {
		c.KeyTemplates = []string{} // the core leaves an empty list out, and takes no null
		return nil
	}
	nodes, port := []string(nil), 0
	switch c.RedisMode {
	case sentinelRedis:
		nodes, port = normalNodes(c.SentinelNodes), 26379
		c.SentinelNodes, c.ClusterNodes = strings.Join(nodes, "\n"), ""
		c.SentinelMaster, c.SentinelUser = strings.TrimSpace(c.SentinelMaster), strings.TrimSpace(c.SentinelUser)
	case clusterRedis:
		nodes, port = normalNodes(c.ClusterNodes), 6379
		c.ClusterNodes = strings.Join(nodes, "\n")
	default:
		c.RedisMode, c.ClusterNodes = standaloneRedis, ""
	}
	if c.RedisMode != sentinelRedis {
		c.SentinelMaster, c.SentinelNodes, c.SentinelUser, c.SentinelPassword, c.SentinelTLS = "", "", "", "", false
	}
	if len(nodes) > 0 {
		c.Host, c.Port = redisEndpoint(nodes[0], port)
	}
	c.KeySeparator = strings.TrimSpace(c.KeySeparator)
	if c.KeyFilter != nil {
		if filter := strings.TrimSpace(*c.KeyFilter); filter == "" {
			c.KeyFilter = nil
		} else {
			c.KeyFilter = &filter
		}
	}
	c.KeyTemplates = distinctLines(c.KeyTemplates)
	if c.ScanPageSize < 200 || c.ScanPageSize > 10000 {
		c.ScanPageSize = defaultScanPageSize
	}
	c.Database = redisIndex(c.Database)
	c.ClientCert, c.ClientKey = strings.TrimSpace(c.ClientCert), strings.TrimSpace(c.ClientKey)
	if (c.ClientCert == "") != (c.ClientKey == "") {
		return errors.New("Redis TLS client certificate and private key must be configured together")
	}
	return nil
}

var (
	redisNumber = regexp.MustCompile(`^[+-]?\d+$`)
	redisHead   = regexp.MustCompile(`^(rediss?://)?(.*@)?`)
)

// redisIndex is a database as it is stored: a number, or "" for the first. The core takes
// anything else for the first one.
func redisIndex(database string) string {
	database = strings.TrimSpace(database)
	if database != "" && !redisNumber.MatchString(database) {
		return "0"
	}
	return database
}

// redisEndpoint takes a node apart, which can have the parts of a URL around it.
func redisEndpoint(node string, port int) (string, int) {
	node = node[len(redisHead.FindString(node)):]
	if i := strings.IndexAny(node, "/?#"); i >= 0 {
		node = node[:i]
	}
	host, number, found := strings.Cut(node, ":")
	if rest, ok := strings.CutPrefix(node, "["); ok {
		host, number, _ = strings.Cut(rest, "]")
		number, found = strings.CutPrefix(number, ":")
	} else if strings.Contains(number, ":") {
		return node, port // an IPv6 address without brackets
	}
	if n, err := strconv.Atoi(number); found && err == nil && n > 0 {
		port = n
	}
	return host, port
}

// takeRedisPath reads the database of a redis:// URL. People paste the call of redis-cli,
// whose options then follow it.
func (u *connectionURL) takeRedisPath(scheme string, insecure bool) {
	path := u.database
	u.database, u.ssl = "", scheme == "rediss"
	for _, token := range strings.Fields(path) {
		switch strings.ToLower(token) {
		case "--tls":
			u.ssl = true
		case "--insecure":
			insecure = true
		default:
			if u.database == "" {
				u.database = redisIndex(token)
			}
		}
	}
	if insecure && queryParameter(u.params, "insecure") == "" {
		u.params = setQueryParameter(u.params, "insecure", "true")
	}
}

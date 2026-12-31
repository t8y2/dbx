package main

import (
	"errors"
	"fmt"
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
	KeyTemplates     []string `json:"redis_key_templates"`
	ScanPageSize     int      `json:"redis_scan_page_size,omitempty"`
}

const (
	standaloneRedis = "standalone"
	sentinelRedis   = "sentinel"
	clusterRedis    = "cluster"

	defaultKeySeparator = ":"
	defaultScanPageSize = 1000
)

var redisModes = options{{standaloneRedis, "Standalone"}, {sentinelRedis, "Sentinel"}, {clusterRedis, "Cluster"}}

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
	grid.row("Connection Mode", func() {
		ui.Row().Gap(8).Children(func() {
			for _, option := range redisModes {
				ui.Key(option.value)
				if choiceButton(option.name, *mode == option.value).Clicked() {
					*mode = option.value
				}
			}
		})
	})
	host := map[string]string{sentinelRedis: "First Sentinel", clusterRedis: "First Seed Node"}[*mode]
	grid.row(firstText(host, "Host"), func() {
		ui.Row().FillWidth().Gap(16).Children(func() {
			ui.TextField(&config.Host, "Host", "").Basis(0).Grow(2.11)
			d.number("port", "Port", &config.Port).Basis(0).Grow(1)
		})
	})
	switch *mode {
	case sentinelRedis:
		grid.tall("Sentinel Nodes", func() { nodeList(&config.SentinelNodes, "Sentinel Nodes", "sentinel-1:26379\nsentinel-2:26379") })
		grid.row("Master Name", func() { lineField(&config.SentinelMaster, "Master Name", "mymaster") })
		grid.row("Sentinel User", func() { lineField(&config.SentinelUser, "Sentinel User", "") })
		grid.row("Sentinel Password", func() { d.secret(&config.SentinelPassword, "Sentinel Password", "") })
		grid.row("Sentinel TLS", func() {
			ui.Row().Gap(8).Items(ui.Center).Children(func() {
				on := ui.Checkbox(&config.SentinelTLS, "Sentinel TLS").Size(14, 14)
				ui.Text("Use TLS when connecting to Sentinel nodes").FontSize(14).Color(mutedInk).LabelFor(on.N().ID)
			})
		})
	case clusterRedis:
		grid.tall("Cluster Seed Nodes", func() { nodeList(&config.ClusterNodes, "Cluster Seed Nodes", "redis-1:6379\nredis-2:6379") })
	}
	grid.row("User", func() { lineField(&config.Username, "User", "default") })
	grid.row("Password", func() { d.secret(&config.Password, "Password", "Optional") })
	d.declareSavePassword()
	grid.row("Key Namespace Separator", func() { lineField(&config.KeySeparator, "Key Namespace Separator", defaultKeySeparator) })
	grid.tall("Default Key filter", func() {
		filter := ""
		if config.KeyFilter != nil {
			filter = *config.KeyFilter
		}
		if lineField(&filter, "Default Key filter", "order:*").Changed() {
			config.KeyFilter = &filter
		}
		hint("Redis glob pattern, e.g. order:*. Leave blank to show all keys. New tabs use this as their browsing scope without filling the search box; searches stay within this scope. Existing tabs keep their scope.")
	})
	grid.tall("Key search templates", func() {
		text := strings.Join(config.KeyTemplates, "\n")
		if nodeList(&text, "Key search templates", "Example:\nuser:{$userId}\nv3:adui:{$positionID}").Changed() {
			config.KeyTemplates = strings.Split(text, "\n")
		}
		hint("One template per line. When set, these replace the global Redis key templates for this connection.")
	})
}

func nodeList(value *string, label, placeholder string) ui.Box {
	return ui.TextArea(value, label, placeholder).FillWidth().Height(76)
}

func (d *connectionDialog) declareRedisTLS() {
	config, grid := &d.config, basicGrid
	grid.tall("Skip certificate verification", func() {
		skip := config.boolParameter("insecure")
		row := checkRow(&skip, "Skip certificate verification", "Equivalent to redis-cli --tls --insecure, for self-signed certificates or private CAs.")
		if enabled(row, config.SSL).Changed() {
			config.URLParams = setQueryParameter(config.URLParams, "insecure", map[bool]string{true: "true"}[skip])
		}
	})
	grid.row("CA certificate (optional)", func() { d.path(&config.CACert, "CA certificate", "Path to a PEM CA certificate", config.SSL) })
	grid.row("Client certificate (optional)", func() {
		d.path(&config.ClientCert, "Client certificate", "Path to a PEM client certificate", config.SSL)
	})
	grid.row("Client private key (optional)", func() {
		d.path(&config.ClientKey, "Client private key", "Path to a PEM client private key", config.SSL)
	})
	grid.row("", func() {
		hint("Leave the CA certificate empty to use the system trust store. Configure both the client certificate and key when the server requires mutual TLS (tls-auth-clients yes).")
	})
}

// declareRedisBrowsing is the part of the advanced settings about browsing keys.
func (w *workspace) declareRedisBrowsing() {
	config := &w.dialog.config
	advancedGrid.row("Redis scan count", func() {
		chosen := strconv.Itoa(config.ScanPageSize)
		sizes := make(options, len(redisPageSizes))
		for i, size := range redisPageSizes {
			sizes[i].value, sizes[i].name = strconv.Itoa(size), fmt.Sprintf("%d keys", size)
		}
		ui.Row().FillWidth().Children(func() {
			var box ui.Box
			chosen, box = choose("Redis scan count", chosen, sizes)
			box.FillWidth()
		})
		if size, err := strconv.Atoi(chosen); err == nil {
			config.ScanPageSize = size
		}
		hint("Keys requested per Redis SCAN page when browsing keys.")
	})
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

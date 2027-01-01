package main

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestRedisURLs(t *testing.T) {
	redis := kindByProfile("redis")
	for text, want := range map[string]struct {
		host, database, params, password string
		port                             int
		ssl                              bool
	}{
		"redis://:p%40ss@db.example:6380/3":     {host: "db.example", port: 6380, database: "3", password: "p@ss"},
		"rediss://db.example#insecure":          {host: "db.example", port: 6379, ssl: true, params: "insecure=true"},
		"redis://h:1/0 --tls --insecure":        {host: "h", port: 1, database: "0", ssl: true, params: "insecure=true"},
		"redis://h/orders?insecure=false&name=": {host: "h", port: 6379, database: "0", params: "insecure=false"},
	} {
		got, err := parseConnectionURL(text, redis)
		if err != nil {
			t.Errorf("%s: %v", text, err)
			continue
		}
		if got.kind != redis || got.host != want.host || got.port != want.port || got.database != want.database || got.params != want.params ||
			got.password != want.password || got.ssl != want.ssl {
			t.Errorf("%s is read as %+v", text, got)
		}
	}
}

func TestARedisConnectionIsStoredWithoutWhatItsModeDoesNotUse(t *testing.T) {
	filter := "  "
	config := newConfig(kindByProfile("redis"))
	config.RedisMode, config.SentinelNodes, config.SentinelMaster = sentinelRedis, " a:1, [::1]:7 ;\n\nb", " main "
	config.ClusterNodes, config.KeyFilter, config.KeyTemplates = "c:1", &filter, []string{" user:* ", "", "user:*"}
	if err := config.complete(); err != nil {
		t.Fatal(err)
	}
	if config.SentinelNodes != "a:1\n[::1]:7\nb" || config.SentinelMaster != "main" || config.ClusterNodes != "" || config.Host != "a" || config.Port != 1 {
		t.Errorf("sentinels are stored as %+v", config.redisSettings)
	}
	if config.KeyFilter != nil || !slices.Equal(config.KeyTemplates, []string{"user:*"}) {
		t.Errorf("keys are stored as %+v", config.redisSettings)
	}
	config.RedisMode = standaloneRedis
	if err := config.complete(); err != nil || config.SentinelNodes != "" || config.SentinelMaster != "" {
		t.Errorf("a single server keeps %+v, %v", config.redisSettings, err)
	}
	config.ClientCert = "/a.crt"
	if config.complete() == nil {
		t.Error("a certificate is accepted without its key")
	}
}

func TestRedisEndpoints(t *testing.T) {
	for node, want := range map[string]struct {
		host string
		port int
	}{"a": {"a", 5}, "a:7": {"a", 7}, "redis://u:p@a:7/0": {"a", 7}, "[::1]:7": {"::1", 7}, "[::1]": {"::1", 5}, "::1": {"::1", 5}, "a:x": {"a", 5}} {
		if host, port := redisEndpoint(node, 5); host != want.host || port != want.port {
			t.Errorf("%s is %s and %d", node, host, port)
		}
	}
}

func TestAStoredConnectionCanBeSavedAgain(t *testing.T) {
	config, err := decodeConfig([]byte(`{"id":"a","name":"A","db_type":"mysql","driver_profile":"mysql","host":"h","port":3306}`))
	if err != nil || config.complete() != nil {
		t.Fatal("the connection is not complete")
	}
	written, _ := json.Marshal(config)
	for _, list := range []string{"redis_key_templates", "agent_java_options", "jdbc_driver_paths"} {
		if strings.Contains(string(written), `"`+list+`":null`) {
			t.Errorf("%s is null, which the core refuses", list)
		}
	}
}

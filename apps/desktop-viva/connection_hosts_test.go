package main

import (
	"strings"
	"testing"
)

func TestSeveralHostsAreStoredAsOne(t *testing.T) {
	for _, step := range []struct {
		host, stored string
		port, first  int
	}{
		{"", "127.0.0.1", 0, 5432},
		{"db", "db", 5433, 5433},
		{"a, b:5433,", "a:5432,b:5433", 5432, 5432},
		{"[::1]:6000,b", "[::1]:6000,b:5432", 5432, 6000},
		{"::1", "::1", 5432, 5432},
		{"a:0", "a:0", 5432, 5432},
	} {
		host, port := joinHosts(parseHosts(step.host, step.port, 5432), 5432)
		if host != step.stored || port != step.first {
			t.Errorf("%q is stored as %q and %d", step.host, host, port)
		}
	}
	config, list := connectionConfig{Host: "a:1,b:2", Port: 1}, hostList{}
	list.follow(&config, 5432)
	list.entries = append(list.entries, hostEntry{id: 9}) // without a name yet
	if list.follow(&config, 5432); len(list.entries) != 3 {
		t.Error("the new host is gone")
	}
	config.Host = "c"
	if list.follow(&config, 5432); len(list.entries) != 1 || list.entries[0].host != "c" {
		t.Error("the hosts are not those of the URL")
	}
}

func TestGaussDBKeepsItsModeAndChoices(t *testing.T) {
	c := connectionConfig{DatabaseType: "gaussdb", DriverProfile: "gaussdb", DriverPaths: []string{"/a.jar"}}
	c.setExternal(gaussParallelism, 8)
	c.setGaussMode("dws")
	if err := c.completeGaussDB(); err != nil || c.gaussMode() != "dws" || c.gaussQueryDop() != "8" || len(c.DriverPaths) != 0 {
		t.Fatalf("%v %+v", err, c)
	}
	c.setGaussMode("m-jdbc")
	if c.completeGaussDB() == nil {
		t.Fatal("M mode needs a driver")
	}
	c.DriverPaths, c.URLParams = []string{"/a.jar"}, "targetServerType=slave"
	if err := c.completeGaussDB(); err != nil || c.DriverProfile != gaussMMode || c.DriverClass != gaussMClass || c.gaussTargetServer() != "slave" || strings.Contains(string(c.External), gaussDWS) {
		t.Fatalf("%v %+v %s", err, c, c.External)
	}
}

func TestCassandraStoresNeedAPathForAPassword(t *testing.T) {
	c := connectionConfig{DatabaseType: "cassandra"}
	c.setExternal("tls", tlsStores{TrustPassword: "x"})
	if c.completeCassandra() == nil {
		t.Fatal("a path is missing")
	}
	c.setExternal("tls", tlsStores{TrustPath: " /trust ", TrustPassword: "x"})
	if err := c.completeCassandra(); err != nil || c.stores().TrustPath != "/trust" {
		t.Fatal(err, c.stores())
	}
	c.setExternal("tls", tlsStores{})
	if c.completeCassandra(); c.External != nil {
		t.Fatalf("%s", c.External)
	}
}

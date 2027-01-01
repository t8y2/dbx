package main

import "testing"

func TestAPageProposesOnlyWhatTheFormHas(t *testing.T) {
	server := connectionConfig{DatabaseType: "postgres", Host: "old", Port: 5432, Password: "kept"}
	if err := server.edit(map[string]any{"host": "db.example.test", "port": 6543.0, "note": "", "color": "#0Af"}); err != nil {
		t.Fatal(err)
	}
	if server.Host != "db.example.test" || server.Port != 6543 || server.Password != "kept" || server.Color != "#0Af" {
		t.Errorf("%+v", server)
	}
	for name, proposed := range map[string]map[string]any{
		"another field": {"url_params": "sslmode=disable"}, "a port": {"port": 1.5}, "text for a port": {"port": "1"}, "no name": {"name": " "},
		"an address": {"host": "evil.test/x?"}, "a color": {"color": "red"}, "a number": {"username": 1.0}, "a null byte": {"password": "a\x00"},
	} {
		if server.edit(proposed) == nil {
			t.Errorf("%s was taken", name)
		}
	}
	for _, host := range []string{"10.0.0.1", "::1", "[fe80::1]", "数据库", "a_b"} {
		if !isHost(host) {
			t.Errorf("%s is a host", host)
		}
	}
	// Where the address is a part of something else, there is only the description.
	for _, other := range []connectionConfig{
		{DatabaseType: "sqlite"}, {DatabaseType: "postgres", ConnectionString: "x"}, {DatabaseType: pluginDatabase},
		{DatabaseType: "mongodb", URLParams: "authMechanism=MONGODB-OIDC"},
	} {
		if len(other.editable()) != 3 || other.edit(map[string]any{"host": "a"}) == nil {
			t.Errorf("%s has %v", other.DatabaseType, other.editable())
		}
	}
	cluster := connectionConfig{DatabaseType: "redis"}
	cluster.RedisMode = "cluster"
	if len(cluster.editable()) != 5 {
		t.Errorf("%v", cluster.editable())
	}
}

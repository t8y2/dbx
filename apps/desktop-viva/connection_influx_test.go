package main

import "testing"

func TestInfluxVersionsAreStoredAsTheWebClientDoes(t *testing.T) {
	config := newConfig(kindByProfile("influxdb"))
	config.Username, config.Password = "reader", " token "
	config.changeInflux("1", "3")
	if config.Port != 8181 || config.Username != "" || config.influx().Version != "3" {
		t.Errorf("version 3 is %s on %d for %q", config.influx().Version, config.Port, config.Username)
	}
	if err := config.complete(); err != nil || config.DatabaseType != "influxdb3" || config.DriverProfile != "influxdb" || config.Password != "token" || string(config.External) != `{"version":"3"}` {
		t.Errorf("it is stored as %s, %s with %s, %v", config.DatabaseType, config.DriverProfile, config.External, err)
	}
	if kindOf(config.DatabaseType, config.DriverProfile) != kindByProfile("influxdb3") {
		t.Error("it is opened as another kind")
	}
	config.changeInflux("3", "2")
	config.setInflux(influxSettings{Version: "2", Org: " acme ", Path: "metrics/"})
	if err := config.complete(); err == nil {
		t.Error("version 2 does without a bucket")
	}
	config.Database = "load"
	if err := config.complete(); err != nil || config.Port != 8086 || string(config.External) != `{"version":"2","org":"acme","basePath":"/metrics"}` {
		t.Errorf("version 2 is stored with %s on %d, %v", config.External, config.Port, err)
	}
	config.External = []byte(`{"base_path":"/old"}`)
	if settings := config.influx(); settings != (influxSettings{Version: "1", Path: "/old"}) {
		t.Errorf("an old connection has %+v", settings)
	}
}

func TestMetricsSettingsAreChecked(t *testing.T) {
	for settings, ok := range map[metricsSettings]bool{
		usualMetrics: true, {"", "7d"}: true, {"/select/0/prometheus/", "90ms"}: true, {"prometheus", "1h"}: false, {"/", "0h"}: false, {"/", "1 h"}: false,
	} {
		config := newConfig(kindByProfile("victoriametrics"))
		config.setMetrics(settings)
		if err := config.complete(); (err == nil) != ok {
			t.Errorf("%+v is %v", settings, err)
		} else if ok && config.Database != "metrics" {
			t.Errorf("the database is %q", config.Database)
		}
	}
}

func TestURLsOfServersBehindAPath(t *testing.T) {
	for _, test := range []struct{ kind, url, generated string }{
		{"influxdb", "influxdb://reader:secret@h/influx/", "http://reader@h:8086/influx"},
		{"postgres", "influxdb3://secret@h", "http://h:8181"},
		{"influxdb", "https://h:443", "https://h:443"},
		{"victoriametrics", "http://reader@h:8428/select/0/prometheus", "http://reader@h:8428/select/0/prometheus"},
	} {
		config := newConfig(kindByProfile(test.kind))
		parsed, err := parseConnectionURL(test.url, kindByProfile(test.kind))
		if err != nil {
			t.Errorf("%s is refused: %v", test.url, err)
			continue
		}
		parsed.apply(&config)
		if got := generatedURL(&config, parsed.kind); got != test.generated {
			t.Errorf("%s becomes %s", test.url, got)
		}
	}
}

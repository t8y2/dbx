package main

import (
	"reflect"
	"testing"
)

func TestParseRedisInfo(t *testing.T) {
	got := parseRedisInfo("lost:1\r\n# Server\r\nredis_version:7.4.9\r\nos:Linux 6 x:y\r\n\r\n# Keyspace\r\ndb0:keys=3,expires=0\r\n")
	want := []infoSection{{"Server", [][2]string{{"redis_version", "7.4.9"}, {"os", "Linux 6 x:y"}}}, {"Keyspace", [][2]string{{"db0", "keys=3,expires=0"}}}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%v", got)
	}
}

func TestRedisInfoTexts(t *testing.T) {
	if nodes, texts, err := redisInfoTexts([]byte(`"# A"`)); err != nil || nodes != nil || texts[""] != "# A" {
		t.Error(nodes, texts, err)
	}
	if nodes, texts, err := redisInfoTexts([]byte(`[["a:1","x"],["b:2","y"]]`)); err != nil || len(nodes) != 2 || nodes[1] != "b:2" || texts["b:2"] != "y" {
		t.Error(nodes, texts, err)
	}
	if _, _, err := redisInfoTexts([]byte(`7`)); err == nil {
		t.Error("a number is taken for an answer")
	}
}

package main

import (
	"errors"
	"slices"
	"testing"
)

func TestKeysAreGroupedByTheirSlashes(t *testing.T) {
	keys := []keySummary{{Key: "/app/b"}, {Key: "/app"}, {Key: "/app/a/x"}, {Key: "zeta"}, {Key: "/app/b/"}, {Key: "/"}}
	rows := kvRows(kvTree(keys), map[string]bool{"/app": true, "/app/a": true}, 0)
	var got []string
	for _, row := range rows {
		mark := ""
		if row.node.key != nil {
			mark = "*"
		}
		got = append(got, string(rune('0'+row.depth))+row.node.label+mark)
	}
	if want := []string{"0/app*", "1a", "2x*", "1b*", "1b*", "0/*", "0zeta*"}; !slices.Equal(got, want) {
		t.Fatalf("%q, want %q", got, want)
	}
}

func TestPathsOfZooKeeper(t *testing.T) {
	for text, want := range map[string]string{"": "/", "/": "/", " a//b/ ": "/a/b", "/a/b": "/a/b"} {
		if got := keyPathOf(text); got != want {
			t.Errorf("%q is %q", text, got)
		}
	}
	if parentPath("/a/b") != "/a" || parentPath("/a") != "/" {
		t.Error("the parent is wrong")
	}
}

func TestBytesAreShownAsText(t *testing.T) {
	if text, lossy, ok := (&keyValue{"base64", "aGn/"}).readable(); text != "hi�" || !lossy || !ok {
		t.Error(text, lossy, ok)
	}
	if _, _, ok := (&keyValue{"base64", "%"}).readable(); ok {
		t.Error("that is no Base64")
	}
}

func TestAKeyServerIsTakenFromItsEndpoints(t *testing.T) {
	c := connectionConfig{DatabaseType: "etcd", EtcdEndpoints: " https://a:2380 ,\nhttp://b"}
	if err := c.completeKeyServer(); err != nil || c.EtcdEndpoints != "https://a:2380\nhttp://b" || c.Host != "a" || c.Port != 2380 || !c.SSL {
		t.Errorf("%v %+v", err, c)
	}
	c = connectionConfig{DatabaseType: "zookeeper", ConnectionString: "zookeeper://zk-1:2182\nzk-2/app"}
	if err := c.completeKeyServer(); err != nil || c.ConnectionString != "zk-1:2182,zk-2/app" || c.Host != "zk-1" || c.Port != 2182 {
		t.Errorf("%v %+v", err, c)
	}
	if c.ClientCert = "/a"; c.completeKeyServer() == nil {
		t.Error("a certificate needs its key")
	}
}

func TestWhyAKeyWasRefused(t *testing.T) {
	for text, want := range map[string]string{
		"Agent RPC error (-1): etcd_cas_conflict: x recent stderr: y": keyOutdated,
		"Agent RPC error (-1): etcd_key_already_exists":               keyTaken,
		"Agent RPC error (-1): no leader":                             "no leader",
	} {
		if got := keyProblem(errors.New(text), false); got != want {
			t.Errorf("%q is %q", text, got)
		}
	}
}

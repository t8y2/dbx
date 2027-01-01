package main

import (
	"strings"
	"testing"
)

func TestARemoteFileIsReachedOverSSH(t *testing.T) {
	layer := func(kind string, on bool) transportLayer {
		made := newLayer(kind)
		made.Enabled = on
		return made
	}
	for _, step := range []struct {
		layers []transportLayer
		fine   bool
	}{
		{nil, true},
		{[]transportLayer{layer(sshLayer, true)}, true},
		{[]transportLayer{layer(proxyLayer, true), layer(sshLayer, true), layer(proxyLayer, false)}, true},
		{[]transportLayer{layer(sshLayer, true), layer(proxyLayer, true)}, false},
		{[]transportLayer{layer(httpLayer, true), layer(sshLayer, true)}, false},
	} {
		c := connectionConfig{DatabaseType: "sqlite", Host: "/data.db", Layers: step.layers}
		if problem := c.fileRouteProblem(); (problem == "") != step.fine {
			t.Errorf("%d layers: %q", len(step.layers), problem)
		}
	}
	c := connectionConfig{DatabaseType: "sqlite", Layers: []transportLayer{layer(sshLayer, true)}}
	if c.fileRouteProblem() == "" {
		t.Error("a path is missing")
	}
	c.insertLayer(layer(proxyLayer, true))
	if c.Layers[0].Type != proxyLayer || c.Layers[1].Type != sshLayer {
		t.Error("the proxy is not before the SSH hop")
	}
}

func TestTheWorkerPlaceIsAParameter(t *testing.T) {
	c := connectionConfig{URLParams: "a=1"}
	c.setWorkerPlace("preplaced")
	c.URLParams = setQueryParameter(c.URLParams, workerPath, "/opt/worker")
	if queryParameter(c.URLParams, workerPlace) != "preplaced" || queryParameter(c.URLParams, workerPath) != "/opt/worker" {
		t.Fatal(c.URLParams)
	}
	if c.setWorkerPlace("session"); strings.Contains(c.URLParams, "worker") {
		t.Fatal(c.URLParams)
	}
}

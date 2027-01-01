package main

import (
	"slices"
	"strings"

	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
)

// A SQLite file on another machine is read by a program that runs there. DBX puts it there
// over SSH.

const (
	workerPlace = "dbx_sqlite_worker"
	workerPath  = "dbx_sqlite_worker_path"
)

var workerPlaces = []struct{ value, name, about, example string }{
	{"session", "Session", "DBX uploads the worker over SSH to the file host, then deletes the remote file when you disconnect. Suitable for temporary use.", ""},
	{"persist", "Persist", "DBX uploads the worker over SSH to the file host and leaves it there after disconnect. It is not deleted automatically.", "~/.cache/dbx/sqlite-worker/<digest>"},
	{"preplaced", "Pre-placed", "Upload the worker to the file host yourself, then enter the file's absolute path. DBX will not upload or delete it automatically, but it will verify the file matches this Desktop version.", "/opt/dbx/dbx-sqlite-worker"},
}

func (w *workspace) declareRemoteFile() {
	config, grid := &w.dialog.config, basicGrid
	grid.row(tr("File Path"), func() {
		lineField(&config.Host, "File Path", "/var/lib/app/data.db")
		hint(tr("Enter an absolute path on the final SSH hop."))
		caution(tr("Encrypted (SQLCipher) SQLite databases are not supported over SSH yet."))
	})
	grid.tall("SQLite worker", func() {
		now := firstText(queryParameter(config.URLParams, workerPlace), workerPlaces[0].value)
		place := now
		ui.Flow().FillWidth().Gap(20).Items(ui.Center).Children(func() {
			for i := range workerPlaces {
				one := &workerPlaces[i]
				ui.Key(one.value)
				ui.Row().Hit(ui.ID(), "").Height(32).Gap(6).Items(ui.Center).Tooltip(tr(one.about)).Children(func() {
					dot := radioDot(&place, one.value, tr(one.name))
					ui.Text(tr(one.name)).FontSize(14).Color(ink).LabelFor(dot.N().ID)
					if i == 0 {
						ui.Row().Height(16).PadX(6).Items(ui.Center).Radius(8).Background(muted).Children(func() {
							ui.Text(tr("Default")).FontSize(10).Weight(gfx.WeightMedium).Color(ink)
						})
					}
				})
			}
		})
		if place != now {
			config.setWorkerPlace(place)
		}
		for _, one := range workerPlaces {
			if one.value == place && one.example != "" {
				path := queryParameter(config.URLParams, workerPath)
				before := path
				if ui.TextField(&path, tr("Destination path"), one.example).FillWidth(); path != before {
					config.URLParams = setQueryParameter(config.URLParams, workerPath, path)
				}
			}
		}
	})
	w.declareNeededDriver()
}

// setWorkerPlace leaves out what is usual, and a path that is not used.
func (c *connectionConfig) setWorkerPlace(place string) {
	if place == workerPlaces[0].value {
		place = ""
		c.URLParams = setQueryParameter(c.URLParams, workerPath, "")
	}
	c.URLParams = setQueryParameter(c.URLParams, workerPlace, place)
}

// reachesFile reports whether a layer can be on the way to a SQLite file.
func (l *transportLayer) reachesFile() bool { return l.Type != httpLayer }

// fileRouteProblem is what is wrong with the way to a SQLite file.
func (c *connectionConfig) fileRouteProblem() string {
	if c.DatabaseType != "sqlite" {
		return ""
	}
	on := slices.DeleteFunc(slices.Clone(c.Layers), func(l transportLayer) bool { return !l.Enabled })
	if len(on) > 0 && (on[len(on)-1].Type != sshLayer || slices.ContainsFunc(on, func(l transportLayer) bool { return !l.reachesFile() })) {
		return tr("Remote SQLite supports HTTP CONNECT or SOCKS5 proxy layers only before a final SSH hop. HTTP tunnel layers are not supported.")
	}
	if strings.TrimSpace(c.Host) == "" && len(on) > 0 {
		return tr("Enter an absolute path on the final SSH hop.")
	}
	return ""
}

// insertLayer puts a new layer last, but a proxy to a SQLite file before the last SSH hop.
func (c *connectionConfig) insertLayer(layer transportLayer) {
	at := len(c.Layers)
	switch layer.Type {
	case httpLayer:
		at = 0
	case proxyLayer:
		last := len(c.Layers) - 1
		for last >= 0 && !c.Layers[last].Enabled {
			last--
		}
		if c.DatabaseType == "sqlite" && last >= 0 && c.Layers[last].Type == sshLayer {
			at = last
		}
	}
	c.Layers = slices.Insert(slices.Clone(c.Layers), at, layer)
}

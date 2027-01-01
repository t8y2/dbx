package main

import (
	"net"
	"strconv"
	"strings"

	"github.com/vivaui/viva/ui"

	"github.com/t8y2/dbx/apps/desktop-viva/lucide"
)

// hostEntry is one server of a cluster. Several are stored in the host of the connection,
// as a:5432,b:5433.
type hostEntry struct {
	id   int // names its fields while others come and go
	host string
	port int
}

// hostList are the servers as they are edited, among them those without a name yet.
type hostList struct {
	entries []hostEntry
	last    int
}

func (k *connectionKind) hasHosts() bool { return k.isType("gaussdb", "opengauss", "goldendb") }

func validPort(port, usual int) int {
	if port > 0 && port <= 65535 {
		return port
	}
	return usual
}

func parseHosts(host string, port, usual int) []hostEntry {
	port = validPort(port, usual)
	var entries []hostEntry
	for part := range strings.SplitSeq(host, ",") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		entry := hostEntry{host: part, port: port}
		if name, own, err := net.SplitHostPort(part); err == nil && name != "" {
			if number, err := strconv.Atoi(own); err == nil && validPort(number, 0) > 0 {
				entry.host, entry.port = name, number
			}
		}
		entry.host = strings.TrimSuffix(strings.TrimPrefix(entry.host, "["), "]")
		entries = append(entries, entry)
	}
	if entries == nil {
		return []hostEntry{{host: "127.0.0.1", port: port}}
	}
	return entries
}

// joinHosts is what is stored of the servers. One server keeps its port beside its name.
func joinHosts(entries []hostEntry, usual int) (host string, port int) {
	var named []hostEntry
	for _, entry := range entries {
		if entry.host = strings.TrimSpace(entry.host); entry.host != "" {
			entry.port = validPort(entry.port, usual)
			named = append(named, entry)
		}
	}
	switch len(named) {
	case 0:
		return "", usual
	case 1:
		return named[0].host, named[0].port
	}
	all := make([]string, len(named))
	for i, entry := range named {
		all[i] = net.JoinHostPort(entry.host, strconv.Itoa(entry.port))
	}
	return strings.Join(all, ","), named[0].port
}

// follow takes the servers from the connection when something else has changed them, such as
// a URL that was pasted.
func (l *hostList) follow(config *connectionConfig, usual int) {
	if host, port := joinHosts(l.entries, usual); l.entries != nil && host == config.Host && port == config.Port {
		return
	}
	l.entries = parseHosts(config.Host, config.Port, usual)
	for i := range l.entries {
		l.last++
		l.entries[i].id = l.last
	}
	config.Host, config.Port = joinHosts(l.entries, usual)
}

func (d *connectionDialog) declareHosts() {
	config, list, usual := &d.config, &d.hosts, d.kind.port
	list.follow(config, usual)
	basicGrid.tall("Host", func() {
		ui.Column().FillWidth().Gap(8).Children(func() {
			remove := -1
			for i := range list.entries {
				entry := &list.entries[i]
				ui.KeyInt(entry.id)
				ui.Row().FillWidth().Gap(8).Items(ui.Center).Children(func() {
					ui.TextField(&entry.host, tr("Host"), "127.0.0.1").Basis(0).Grow(1)
					d.number("port "+strconv.Itoa(entry.id), "Port", &entry.port).Width(96).Shrink(0)
					if enabled(squareButton(tr("Delete"), lucide.Trash2), len(list.entries) > 1).Clicked() {
						remove = i
					}
				})
			}
			ui.Key("add")
			ui.Row().Children(func() {
				if compactButton("Add Host", &lucide.Plus).Clicked() {
					list.last++
					list.entries = append(list.entries, hostEntry{id: list.last, port: list.entries[len(list.entries)-1].port})
				}
			})
			if remove >= 0 {
				list.entries = append(list.entries[:remove:remove], list.entries[remove+1:]...)
			}
		})
	})
	config.Host, config.Port = joinHosts(list.entries, usual)
}

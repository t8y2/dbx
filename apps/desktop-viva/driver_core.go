package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
)

// driver is what the core runs a database with that it has no code for: an agent, or JARs
// for the JDBC plugin.
type driver struct {
	Key         string `json:"db_type"`
	Label       string `json:"label"`
	Version     string `json:"version"` // on offer
	Size        int64  `json:"size"`
	Installed   bool   `json:"installed"`
	Current     string `json:"installed_version"`
	Outdated    bool   `json:"update_available"`
	NeedsJava   bool   `json:"requires_java_runtime"`
	Java        string `json:"jre"` // the runtime it needs
	JavaPresent bool   `json:"jre_installed"`
	JDBC        bool   `json:"jdbc"`
}

// javaRuntime is the Java that agents run on.
type javaRuntime struct {
	Mode string `json:"mode"` // managed, system or custom
	Path string `json:"custom_java_path,omitempty"`
}

type driverList struct {
	Drivers []driver    `json:"drivers"`
	Java    javaRuntime `json:"java"`
	Source  string      `json:"source"`
	Offline string      `json:"offline"` // why nothing is known of what is on offer
}

// driverProgress is an update of an installation.
type driverProgress struct {
	Operation  string `json:"operation_id"`
	Step       string `json:"step"`
	Downloaded int64  `json:"downloaded"`
	Total      int64  `json:"total"`
	Driver     string `json:"db_type"`

	Upgraded *struct {
		Upgraded  int `json:"upgraded"`
		Cancelled int `json:"cancelled"`
		Failed    []struct {
			Driver string `json:"db_type"`
			Error  string `json:"error"`
		} `json:"failed"`
	} `json:"upgraded"`
	Imported *driverImport `json:"imported"`
}

type driverImport struct {
	Drivers  int `json:"drivers"`
	Runtimes int `json:"runtimes"`
	Failures []struct {
		Key   string `json:"key"`
		Java  bool   `json:"is_jre"`
		Error string `json:"error"`
	} `json:"failures"`
}

// percent is how much of a download is done, or -1 while that is not known.
func (p *driverProgress) percent() int {
	if p == nil || p.Total <= 0 {
		return -1
	}
	return max(0, min(100, int(math.Round(float64(p.Downloaded)/float64(p.Total)*100))))
}

func (p *driverProgress) text() string {
	if p == nil {
		return ""
	}
	label := "Downloading driver"
	switch p.Step {
	case "jre-extract":
		return "Extracting JRE..."
	case "jdbc-plugin-extract":
		return "Installing JDBC plugin..."
	case "jre":
		label = "Downloading JRE"
	case "jdbc-plugin":
		label = "Downloading JDBC plugin"
	}
	if p.Total <= 0 {
		return label + "..."
	}
	return fmt.Sprintf("%s  %s / %s  (%d%%)", label, downloadSize(p.Downloaded), downloadSize(p.Total), p.percent())
}

func downloadSize(bytes int64) string {
	switch {
	case bytes <= 0:
		return "0 MB"
	case math.Round(float64(bytes)/1024) < 1024:
		return fmt.Sprintf("%.0f KB", float64(bytes)/1024)
	}
	return fmt.Sprintf("%.1f MB", float64(bytes)/1024/1024)
}

// storedSize is a size of what is on the disk.
func storedSize(bytes int64) string {
	switch {
	case bytes < 1024:
		return fmt.Sprintf("%d B", bytes)
	case bytes < 1024*1024:
		return fmt.Sprintf("%.1f KB", float64(bytes)/1024)
	}
	return fmt.Sprintf("%.1f MB", float64(bytes)/1024/1024)
}

// driverCategories are those of driver-category-definitions.ts, and driverPlaces the one of
// each driver.
var driverCategories = []struct{ key, title string }{
	{"sql", "Relational"}, {"analytics", "Analytics"}, {"domestic", "Chinese DBs"}, {"lightweight", "Lightweight"},
	{"document", "Docs/Cache/Search"}, {"graph_ai", "Graph/Vector"}, {"timeseries", "Time series"}, {"mq", "Message queues"},
	{"registry_config", "Registry/Config"},
}

var driverPlaces = func() map[string]string {
	places := map[string]string{}
	for category, drivers := range map[string]string{
		"sql":             "cache db2 firebird informix iris oracle oracle-oci spanner sqlserver-legacy",
		"analytics":       "bigquery databend databricks exasol hive kylin ignite ignite3 phoenix prestosql saphana snowflake spark teradata trino vertica",
		"domestic":        "argo dameng gbase8a gbase8c gbase8s goldendb highgo kingbase oceanbase-oracle oscar sundb transwarp uxdb vastbase xugu yashandb",
		"lightweight":     "access duckdb duckdb-2 sqlite-worker h2",
		"document":        "cassandra mongodb",
		"graph_ai":        "neo4j nebula",
		"timeseries":      "cnosdb influxdb iotdb tdengine",
		"mq":              "kafka rabbitmq rocketmq",
		"registry_config": "etcd etcd2 zookeeper",
	} {
		for driver := range strings.FieldsSeq(drivers) {
			places[driver] = category
		}
	}
	return places
}()

func (d *driver) category() string {
	for _, category := range driverCategories {
		if category.key == driverPlaces[d.Key] {
			return category.title
		}
	}
	return "All Drivers"
}

func (d *driver) matches(query string) bool {
	java := ""
	if d.NeedsJava {
		java = d.Java
	}
	text := strings.Join([]string{d.Label, d.Key, d.Version, d.Current, java, d.category()}, " ")
	return strings.Contains(strings.ToLower(text), query)
}

// driverStatus is which drivers the list shows.
type driverStatus uint8

const (
	allDrivers driverStatus = iota
	installedDrivers
	availableDrivers
)

func (s driverStatus) shows(d *driver) bool {
	return s == allDrivers || (s == installedDrivers) == d.Installed
}

// split tells the drivers with an update, which are shown on top, from the others. Among
// those that are available none is: one that lost its file has to stay in the list.
func (s driverStatus) split(drivers []driver) (outdated, rest []*driver) {
	for i := range drivers {
		d := &drivers[i]
		switch {
		case !s.shows(d):
		case d.Outdated && s != availableDrivers:
			outdated = append(outdated, d)
		default:
			rest = append(rest, d)
		}
	}
	return outdated, rest
}

// upgradesAll reports whether to update everything updates just what is shown.
func (s driverStatus) upgradesAll(drivers []driver) bool {
	outdated, _ := s.split(drivers)
	all := 0
	for i := range drivers {
		if drivers[i].Outdated {
			all++
		}
	}
	return len(outdated) == all
}

// driverWork is what the driver manager is busy with. It does one thing at a time.
type driverWork uint8

const (
	noDriverWork driverWork = iota
	installingDriver
	upgradingDrivers
	installingJava
	importingDriver
	importingDrivers
	exportingDrivers
	removingDriver
	installingPlugin
	removingPlugin
	installingMaven
)

// driverStore is the driver manager: a tab of its own, as the settings are.
type driverStore struct {
	open, front bool
	tab         driverTab

	driverList
	loaded     bool // the list is there, maybe without what is on offer
	refreshing bool
	load       int // tells the reply of the last look from those before

	work     driverWork
	of       string // the driver or the Java runtime it is about
	stop     context.CancelFunc
	queue    []string
	progress map[string]*driverProgress // of each driver, or of the work under ""
	done     int
	total    int
	result   driverProgress // of work on several drivers

	search   string
	category string // "" for all
	status   driverStatus
	draft    javaRuntime // of the form
	saving   bool

	focus   string // the driver the page was opened for
	shines  time.Time
	reached bool // it was scrolled to

	jdbc     jdbcStore
	usage    *driverUsage
	clearing bool
	runtimes driverRuntimes
	export   driverExport
	prompt   driverPrompt
}

const cancelledDownload = "Agent download canceled by user."

func (s *driverStore) driver(key string) *driver {
	i := slices.IndexFunc(s.Drivers, func(d driver) bool { return d.Key == key })
	if i < 0 {
		return nil
	}
	return &s.Drivers[i]
}

func (s *driverStore) label(key string) string {
	if d := s.driver(key); d != nil {
		return d.Label
	}
	return key
}

// outdated is how many drivers have an update, and the JDBC plugin.
func (s *driverStore) outdated() int {
	count := 0
	for i := range s.Drivers {
		if s.Drivers[i].Outdated {
			count++
		}
	}
	return count
}

// hear takes in an update of the work.
func (s *driverStore) hear(update driverProgress) {
	key := update.Driver
	switch {
	case s.work == installingDriver:
		key = s.of // also what comes from the JDBC plugin, for a driver that needs it
	case s.work != upgradingDrivers:
		key = ""
	}
	if s.progress == nil {
		s.progress = map[string]*driverProgress{}
	}
	switch update.Step {
	case "done":
		delete(s.progress, key)
		s.done++
	case "all-done", "":
		clear(s.progress)
	default:
		if update.Total <= 0 && s.progress[key] != nil { // it keeps what it had reached
			update.Downloaded, update.Total = s.progress[key].Downloaded, s.progress[key].Total
		}
		s.progress[key] = &update
	}
}

// active reports whether a driver is being installed.
func (s *driverStore) active(key string) bool {
	return s.work == installingDriver && s.of == key || s.work == upgradingDrivers && s.progress[key] != nil
}

func (s *driverStore) queued(key string) bool { return slices.Contains(s.queue, key) }

// runtimesNeeded are the Java runtimes that drivers name, the newest first.
func (s *driverStore) runtimesNeeded() (keys []string, present map[string]bool) {
	present = map[string]bool{}
	for i := range s.Drivers {
		d := &s.Drivers[i]
		if _, known := present[d.Java]; d.NeedsJava && !d.JDBC && d.Java != "" && !known {
			present[d.Java] = d.JavaPresent
			keys = append(keys, d.Java)
		}
	}
	slices.SortFunc(keys, func(a, b string) int { return cmp.Compare(b, a) })
	return keys, present
}

// readDrivers reads the list: what is on the disk at once, and then what is on offer.
func (w *workspace) readDrivers(refresh bool) {
	s := &w.drivers
	s.load++
	load := s.load
	s.refreshing = true
	read := func(online bool) {
		w.background.run(func() func() {
			var list driverList
			err := w.core.call("drivers.list", map[string]bool{"online": online, "refresh": online && refresh}, &list)
			return func() {
				if load != s.load {
					return
				}
				if online {
					s.refreshing = false
				}
				if err != nil {
					w.report(err)
					return
				}
				if !s.loaded {
					s.draft = list.Java
				}
				if online || !s.loaded {
					s.driverList, s.loaded = list, true
				}
				s.queue = slices.DeleteFunc(s.queue, func(key string) bool {
					d := s.driver(key)
					return d == nil || d.Installed && !d.Outdated
				})
			}
		})
	}
	if !s.loaded {
		read(false)
	}
	read(true)
	w.readDriverUsage()
}

// workOn runs an operation of the core that reports its progress. end is called with why it
// failed, or "", and with whether the user stopped it.
func (w *workspace) workOn(work driverWork, of, method string, params any, end func(failure string, stopped bool)) {
	s := &w.drivers
	ctx, stop := context.WithCancel(context.Background())
	s.work, s.of, s.stop, s.done, s.total = work, of, stop, 0, 0
	clear(s.progress)
	w.background.run(func() func() {
		hear := func(updates []driverProgress) {
			w.background.post(func() {
				for _, update := range updates {
					s.take(update)
				}
			})
		}
		news := followTask(ctx, w.core.call, method, params, hear)
		stop()
		return func() {
			for _, update := range news.Updates {
				s.take(update)
			}
			s.work, s.of, s.stop = noDriverWork, "", nil
			clear(s.progress)
			failure := news.Error
			if news.State == taskDone {
				failure = ""
			}
			end(failure, news.State == taskCancelled || strings.Contains(failure, cancelledDownload))
			w.readDrivers(false)
			w.noteOpenConnections() // what an open one uses is not changed
			w.nextDriver()
		}
	})
}

// doWork is workOn for a call that says nothing until it is over.
func (w *workspace) doWork(work driverWork, of, method string, params, result any, end func(err error)) {
	s := &w.drivers
	s.work, s.of = work, of
	w.background.run(func() func() {
		err := w.core.call(method, params, result)
		return func() {
			s.work, s.of = noDriverWork, ""
			end(err)
			w.readDrivers(false)
			w.noteOpenConnections() // what an open one uses is not changed
			w.nextDriver()
		}
	})
}

// take hears an update, and keeps the result of work on several drivers.
func (s *driverStore) take(update driverProgress) {
	switch {
	case update.Upgraded != nil:
		s.result.Upgraded = update.Upgraded
	case update.Imported != nil:
		s.result.Imported = update.Imported
	default:
		s.hear(update)
	}
}

// installDriver installs a driver or updates it, or has it wait for the one that is.
func (w *workspace) installDriver(key string) {
	s := &w.drivers
	if s.work != noDriverWork {
		if (s.work != installingDriver || s.of != key) && !s.queued(key) {
			s.queue = append(s.queue, key)
		}
		return
	}
	label := s.label(key)
	w.workOn(installingDriver, key, "drivers.install", map[string]string{"driver": key}, func(failure string, stopped bool) {
		switch {
		case stopped:
			w.say(label + " driver install cancelled")
		case failure != "":
			w.warn(fmt.Sprintf("Failed to install %s driver: %s", label, failure))
		default:
			w.say(label + " driver installed")
		}
	})
}

// nextDriver goes on with the drivers that wait.
func (w *workspace) nextDriver() {
	if s := &w.drivers; s.work == noDriverWork && len(s.queue) > 0 {
		next := s.queue[0]
		s.queue = s.queue[1:]
		w.installDriver(next)
	}
}

func (w *workspace) upgradeDrivers() {
	s := &w.drivers
	outdated, _ := s.status.split(s.Drivers)
	s.queue, s.result = nil, driverProgress{}
	w.workOn(upgradingDrivers, "", "drivers.upgradeAll", struct{}{}, func(failure string, stopped bool) {
		result := s.result.Upgraded
		switch {
		case result != nil && len(result.Failed) > 0:
			names := make([]string, len(result.Failed))
			for i, failed := range result.Failed {
				names[i] = s.label(failed.Driver)
			}
			w.warn(fmt.Sprintf("%d driver(s) upgraded. Skipped: %s", result.Upgraded, strings.Join(names, ", ")))
		case result != nil && result.Cancelled > 0:
			w.say(fmt.Sprintf("Upgrade cancelled (%d driver(s) aborted)", result.Cancelled))
		case result != nil:
			w.say(fmt.Sprintf("%d driver(s) upgraded", result.Upgraded))
		case stopped:
			w.say("Upgrade cancelled (0 driver(s) aborted)")
		default:
			w.warn("Batch upgrade failed: " + failure)
		}
	})
	s.total = len(outdated)
}

// cancelDriver stops the installation of one driver, also of several.
func (w *workspace) cancelDriver(key string) {
	s := &w.drivers
	switch progress := s.progress[key]; {
	case s.work == installingDriver && s.stop != nil:
		s.stop()
	case progress != nil:
		request := map[string]string{"operation": progress.Operation, "driver": key}
		w.background.run(func() func() {
			_ = w.core.call("drivers.cancelOne", request, new(any)) // one that is over has no need of it
			return nil
		})
	}
}

func (w *workspace) uninstallDriver(key string) {
	label := w.drivers.label(key)
	w.doWork(removingDriver, key, "drivers.uninstall", map[string]string{"driver": key}, new(any), func(err error) {
		if err != nil {
			w.warn(fmt.Sprintf("Failed to uninstall %s driver: %s", label, err))
			return
		}
		w.say(label + " driver uninstalled")
	})
}

// picked is the file the user chose in a dialog of the system, if any.
func (w *workspace) picked(paths []string, err error) (string, bool) {
	if errors.Is(err, app.ErrCanceled) || err == nil && len(paths) == 0 {
		return "", false
	}
	if err != nil {
		w.report(err)
		return "", false
	}
	return paths[0], true
}

func (s *driverStore) leave(key string) {
	s.queue = slices.DeleteFunc(s.queue, func(other string) bool { return other == key })
}

// say and warn tell the end of something.
func (w *workspace) say(message string)  { w.toaster.Show(message, "", ui.ToastSuccess) }
func (w *workspace) warn(message string) { w.toaster.Show(message, "", ui.ToastError) }

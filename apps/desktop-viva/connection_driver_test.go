package main

import (
	"slices"
	"strings"
	"testing"
	"unsafe"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestDriverURLs(t *testing.T) {
	kind, chosen := kindByProfile, kindByProfile("mysql")
	for _, test := range []struct {
		url  string
		want connectionURL
	}{
		{"jdbc:oracle:thin:@//ora:1522/sales?x=1", connectionURL{kind: kind("oracle"), host: "ora", port: 1522, database: "sales", params: "x=1", oracleType: "service_name"}},
		{"jdbc:oracle:thin:@ora:ORCL", connectionURL{kind: kind("oracle"), host: "ora", port: 1521, database: "ORCL", oracleType: "sid"}},
		{"jdbc:oracle:thin:@prod?TNS_ADMIN=/etc/ora", connectionURL{kind: kind("oracle"), database: "prod", oracleType: "tns", connectionString: "jdbc:oracle:thin:@prod?TNS_ADMIN=/etc/ora"}},
		{"jdbc:db2://h:50001/SALES:user=u;password=p;sslConnection=true;currentSchema=A;",
			connectionURL{kind: kind("db2"), host: "h", port: 50001, username: "u", password: "p", database: "SALES", params: "sslConnection=true;currentSchema=A;", ssl: true}},
		{"jdbc:h2:file:/data/shop;USER=sa;MODE=MySQL", connectionURL{kind: kind("h2"), host: "/data/shop", username: "sa", params: "MODE=MySQL", connectionString: "jdbc:h2:file:/data/shop;USER=sa;MODE=MySQL"}},
		{"jdbc:h2:tcp://h/shop", connectionURL{kind: kind("h2"), host: "h", port: 9092, database: "shop", connectionString: "jdbc:h2:tcp://h/shop"}},
		{"jdbc:hive2://h:10001,k/d;user=u;ssl=true;principal=hive/_HOST@X?a=b", connectionURL{kind: kind("hive"), host: "h", port: 10001, username: "u", database: "d",
			params: "principal=hive/_HOST@X?a=b", ssl: true, connectionString: "jdbc:hive2://h:10001,k/d;user=u;ssl=true;principal=hive/_HOST@X?a=b"}},
		{"jdbc:informix-sqli://h/d:INFORMIXSERVER=one", connectionURL{kind: kind("informix"), host: "h", port: 9088, database: "d", params: "INFORMIXSERVER=one"}},
		{"jdbc:dm://h", connectionURL{kind: kind("dm"), host: "h", port: 5236}},
		{"databend://u:p@h/d", connectionURL{kind: kind("databend"), host: "h", port: 443, username: "u", password: "p", database: "d", params: "ssl=true", ssl: true}},
		{"jdbc:dremio:direct=h;schema=s;user=u;x=1", connectionURL{kind: kind("dremio"), host: "h", port: 31010, username: "u", database: "s", params: "x=1", connectionString: "jdbc:dremio:direct=h;schema=s;user=u;x=1"}},
	} {
		if got, err := parseConnectionURL(test.url, chosen); err != nil || got != test.want {
			t.Errorf("%s is\n%+v, %v, want\n%+v", test.url, got, err, test.want)
		}
	}
}

func TestDriverConnectionsAreCompleted(t *testing.T) {
	for _, test := range []struct {
		profile string
		change  func(*connectionConfig)
		problem string
		check   func(*connectionConfig) bool
	}{
		{"kingbase", func(c *connectionConfig) {}, "KingbaseES requires an existing database before connecting or loading the database list.", nil},
		{"h2", func(c *connectionConfig) {}, "H2 file path cannot be empty", nil},
		{"h2", func(c *connectionConfig) { c.Host = "/data/shop.mv.db" }, "", func(c *connectionConfig) bool {
			return c.ConnectionString == "jdbc:h2:file:/data/shop;AUTO_SERVER=TRUE" && c.Port == 0
		}},
		{"h2", func(c *connectionConfig) { c.Host, c.ConnectionString = "/b", "jdbc:h2:file:/a;PASSWORD=x;MODE=Oracle" }, "", func(c *connectionConfig) bool {
			return c.ConnectionString == "jdbc:h2:file:/b;AUTO_SERVER=TRUE;MODE=Oracle"
		}},
		{"h2", func(c *connectionConfig) { c.setH2File(false) }, "", func(c *connectionConfig) bool { return c.ConnectionString == "" && c.Port == 9092 }},
		{"oracle", func(c *connectionConfig) { c.Username = "SYS" }, "", func(c *connectionConfig) bool { return c.SysDBA && c.OracleType == "service_name" }},
		{"oracle", func(c *connectionConfig) { c.OracleType, c.Database = "tns", "prod" }, "Oracle TNS mode requires the TNS_ADMIN directory containing tnsnames.ora.", nil},
		{"oracle", func(c *connectionConfig) {
			c.OracleType = "tns"
			c.setTNSAdmin("/etc/ora/tnsnames.ora")
			c.Database = "prod"
		}, "", func(c *connectionConfig) bool {
			return c.ConnectionString == "jdbc:oracle:thin:@prod?TNS_ADMIN=%2Fetc%2Fora"
		}},
		{"dm", func(c *connectionConfig) { c.JavaOptions = []string{"-Da=b", "", "-Xmx1g"} }, "Line 2 must be a -Dkey or -Dkey=value system property without shell quotes.", nil},
		{"dm", func(c *connectionConfig) { c.useDriver(damengCustom, damengClass) }, "Select a Dameng JDBC driver JAR.", nil},
		{"dm", func(c *connectionConfig) {
			c.useDriver(damengCustom, damengClass)
			c.DriverPaths, c.Database = []string{" /dm6.jar "}, "D"
		}, "", func(c *connectionConfig) bool {
			return c.ConnectionString == "jdbc:dm6://127.0.0.1:5236/D" && c.DriverPaths[0] == "/dm6.jar"
		}},
		{"dremio", func(c *connectionConfig) { c.Database, c.URLParams = "s", "a=1" }, "", func(c *connectionConfig) bool {
			return c.ConnectionString == "jdbc:dremio:direct=127.0.0.1:31010;a=1;schema=s" && c.Port == 31010
		}},
		{"spanner", func(c *connectionConfig) { c.Database = spannerDatabase([3]string{"p", "i", ""}) }, "Cloud Spanner project, instance, and database are required.", nil},
		{"gbase", func(c *connectionConfig) {}, "", func(c *connectionConfig) bool {
			return c.DriverProfile == "gbase8a" && kindOf(c.DatabaseType, c.DriverProfile).is("gbase")
		}},
	} {
		config := newConfig(kindByProfile(test.profile))
		test.change(&config)
		problem := ""
		if err := config.complete(); err != nil {
			problem = err.Error()
		}
		if problem != test.problem || test.check != nil && !test.check(&config) {
			t.Errorf("%s gives %q, %s at %s:%d with %v", test.profile, problem, config.ConnectionString, config.Host, config.Port, config.DriverPaths)
		}
	}
}

func TestHiveLogins(t *testing.T) {
	config := connectionConfig{DatabaseType: "impala", URLParams: "auth=noSasl;x=1?conf=a#b", JavaOptions: []string{"-Down=1"}}
	login := config.hiveLogin()
	login.kerberos, login.principal, login.krb5, login.ticketCache = true, "impala/_HOST@EXAMPLE.COM", "/etc/krb5.conf", true
	config.setHiveLogin(login)
	if config.URLParams != "x=1;principal=impala/_HOST@EXAMPLE.COM?conf=a#b" || config.hiveLogin() != login {
		t.Errorf("Kerberos is %q, %v", config.URLParams, config.JavaOptions)
	}
	login.kerberos, login.principal, login.krb5, login.ticketCache = false, "", "", false
	config.setHiveLogin(login)
	config.setImpalaLDAP(true)
	if ldap, _ := config.impalaLDAP(); !ldap || config.URLParams != "x=1;auth=LDAP?conf=a#b" || !slices.Equal(config.JavaOptions, []string{"-Down=1"}) {
		t.Errorf("LDAP is %q, %v", config.URLParams, config.JavaOptions)
	}
	config.URLParams = "AuthMech=3"
	if ldap, mechanism := config.impalaLDAP(); ldap || !mechanism {
		t.Error("the mechanism of the JDBC driver is taken for LDAP")
	}
}

func TestParametersOfOtherDrivers(t *testing.T) {
	for _, test := range []struct {
		syntax          parameterSyntax
		text, key, want string
	}{
		{teradataParameters, "A='x,''y',B=2", "A", "x,'y"}, {literalParameters, "a=b%2F&c;d=1", "a", "b%2F&c"}, {hiveParameters, "a=b%2Fc&d=1?x=y", "d", "1"},
	} {
		list := parseParameters(test.text, test.syntax)
		if got, err := list.text(); got != test.text || err != nil || propertyOf(test.text, test.syntax, test.key) != test.want {
			t.Errorf("%q is read as %+v and written as %q, %v", test.text, list.entries, got, err)
		}
	}
	list := parseParameters("a=1", literalParameters)
	list.entries[0].value = "1;2"
	if _, err := list.text(); err == nil {
		t.Error("a separator in a value is written where the driver has no way to")
	}
}

func TestDriverConnectionTexts(t *testing.T) {
	for _, test := range []struct {
		config connectionConfig
		want   string
	}{
		{connectionConfig{DatabaseType: "oracle", DriverProfile: "oracle", Host: "o", Port: 1521, Username: "u", Password: "p^1"},
			"oracle://u@o:1521/ORCL oracle://u:p^1@o:1521/ORCL jdbc:oracle:thin:@//o:1521/ORCL jdbc:oracle:thin:@//o:1521/ORCL?user=u&password=p^1"},
		{connectionConfig{DatabaseType: "db2", DriverProfile: "db2", Host: "h", Port: 50000, Username: "u", Password: "p", Database: "D", URLParams: "a=1;"},
			"jdbc:db2://h:50000/D:a=1; jdbc:db2://h:50000/D:a=1;user=u;password=p;"},
		{connectionConfig{DatabaseType: "saphana", DriverProfile: "saphana", Host: "h", Port: 30015, Database: "T1"}, "jdbc:sap://h:30015/?databaseName=T1"},
		{connectionConfig{DatabaseType: "kingbase", DriverProfile: "kingbase", Host: "h", Port: 54321, Database: "d"}, "kingbase8://h:54321/d jdbc:kingbase8://h:54321/d"},
		{connectionConfig{DatabaseType: "jdbc", DriverProfile: "jdbc", ConnectionString: "jdbc:x://h/d?user=u&password=secret&a=1"}, "jdbc:x://h/d?user=u&password=***&a=1 jdbc:x://h/d?user=u&password=secret&a=1"},
		{connectionConfig{DatabaseType: "h2", DriverProfile: "h2", Host: "/x"}, ""},
	} {
		var got []string
		for _, text := range test.config.texts() {
			if strings.Contains(text.label, "URL") {
				got = append(got, text.text)
			}
		}
		if strings.Join(got, " ") != test.want {
			t.Errorf("%s is\n%s, want\n%s", test.config.DatabaseType, strings.Join(got, "\n"), strings.ReplaceAll(test.want, " ", "\n"))
		}
	}
}

func TestTheURLBuilderNeedsAWholeAddress(t *testing.T) {
	b := urlBuilder{profile: "postgres", host: "::1", port: 5432, database: "a b"}
	if got := b.url(); got != "jdbc:postgresql://[::1]:5432/a%20b" {
		t.Errorf("it is %q", got)
	}
	for _, wrong := range []urlBuilder{
		{profile: "mysql", host: "a b", port: 1, database: "d"}, {profile: "mysql", host: "h", port: 0, database: "d"},
		{profile: "mysql", host: "h", port: 1}, {profile: "oracle", host: "h", port: 1, database: "a/b"}, {profile: "mysql", host: "h:1", port: 1, database: "d"},
	} {
		if got := wrong.url(); got != "" {
			t.Errorf("%+v is %q", wrong, got)
		}
	}
}

// Every form and page is painted once, wide and narrow, which finds what cannot be declared.
func TestTheFormsAndTheDriverManagerCanBePainted(t *testing.T) {
	w := testWorkspace()
	w.core = &coreSession{callMethod: func(uintptr, string, string, *uintptr) unsafe.Pointer { return nil }}
	page := ui.NewPage(ui.PageConfig{Theme: &controls, View: func() {
		w.declareConnectionDialog()
		if w.drivers.front {
			ui.Column().FillWidth().FillHeight().Children(w.declareDrivers)
		}
		w.declareDriverExport()
		w.declareDriverPrompt()
	}})
	for _, width := range []int{1400, 900} {
		window, err := app.NewDriver(desktop.Configure(page, app.Config{Width: width, Height: 700}), nil)
		if err != nil {
			t.Fatal(err)
		}
		paint := func(what string) {
			t.Helper()
			defer func() {
				if problem := recover(); problem != nil {
					t.Fatalf("%s: %v", what, problem)
				}
			}()
			if err := window.Paint(); err != nil {
				t.Fatalf("%s: %v", what, err)
			}
		}
		for i := range connectionKinds {
			kind := &connectionKinds[i]
			w.dialog = connectionDialog{open: true, asked: true, needs: neededDriver{missing: true, driver: "x"}}
			w.dialog.begin(kind, newConfig(kind))
			w.dialog.limits.globals, w.dialog.limits.follows = map[string]int{}, map[string]bool{}
			for _, tab := range w.dialog.tabs() {
				w.dialog.tab = tab
				paint(kind.label + ", " + string(tab))
			}
			w.dialog.tab = basicTab
			for _, change := range []func(*connectionConfig){
				func(c *connectionConfig) { c.OracleType = oracleTNS },
				func(c *connectionConfig) { c.URLParams = "principal=hive/x" },
				func(c *connectionConfig) {
					c.useDriver(map[string]string{"h2": h2Custom, "dameng": damengCustom, "goldendb": goldenCustom, "duckdb": duckdbPreview}[c.DatabaseType], "x")
				},
				func(c *connectionConfig) { c.setH2File(false) },
			} {
				change(&w.dialog.config)
				paint(kind.label)
			}
		}
		w.dialog = connectionDialog{}
		w.drivers.front = true
		w.drivers.Drivers = []driver{{Key: "h2", Label: "H2", Installed: true, Outdated: true}, {Key: "oracle", Label: "Oracle"}}
		w.drivers.jdbc.loaded = true
		w.drivers.jdbc.Local = []jdbcBundle{{ID: "a", Name: "a", Files: []jdbcFile{{FileName: "a.jar"}}}}
		for work := range installingMaven + 1 {
			w.drivers.work, w.drivers.of = work, "h2"
			for _, tab := range []driverTab{agentTab, jdbcTab, storageTab} {
				w.drivers.tab = tab
				paint(string(tab))
			}
		}
		w.drivers.work, w.drivers.front = noDriverWork, false
		w.drivers.prompt = driverPrompt{open: true, label: "H2", progress: &driverProgress{Step: "jre", Total: 10, Downloaded: 3}}
		paint("the installation of a missing driver")
		w.drivers.prompt.failure = "no"
		paint("one that failed")
		w.drivers.prompt = driverPrompt{}
		window.Close()
	}
}

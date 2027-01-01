package main

import (
	"regexp"
	"testing"

	"github.com/vivaui/viva/app"
	"github.com/vivaui/viva/gfx"
	"github.com/vivaui/viva/ui"
	"github.com/vivaui/viva/ui/desktop"
)

func TestParametersKeepWhatIsNotChanged(t *testing.T) {
	const text = "a=1&&b=x%2Fy+z&flag&bad=%zz&a=2"
	list := parseParameters(text, queryParameters)
	if got, err := list.text(); got != text || err != nil {
		t.Fatalf("it is written back as %q, %v", got, err)
	}
	if list.configured() != 5 || list.entries[2].value != "x/y z" || !list.entries[4].opaque {
		t.Fatalf("read as %+v", list.entries)
	}
	if got := setQueryParameter(text, "b", "p&q r"); got != "a=1&&b=p%26q%20r&flag&bad=%zz&a=2" {
		t.Errorf("after a change it is %q", got)
	}
	if got := setQueryParameter(text, "a", ""); got != "&b=x%2Fy+z&flag&bad=%zz" {
		t.Errorf("without a it is %q", got)
	}
}

func TestSQLServerParametersAreInBraces(t *testing.T) {
	list := parseParameters("app=x;pw={a;b}}c};n=1", sqlServerParameters)
	if len(list.entries) != 3 || list.entries[1].value != "a;b}c" {
		t.Fatalf("read as %+v", list.entries)
	}
	list.entries[0].value = "one;two"
	if got, _ := list.text(); got != "app={one;two};pw={a;b}}c};n=1" {
		t.Errorf("written as %q", got)
	}
}

func TestTLSIsReadFromEveryClientsParameters(t *testing.T) {
	for params, want := range map[string]string{
		"": "disabled", "ssl-mode=VERIFY-CA": "verify_ca", "useSSL=true": "preferred", "useSSL=true&verifyServerCertificate=true": "verify_ca",
		"require_ssl=true": "required", "require_ssl=true&verify_ca=true&verify_identity=true": "verify_identity", "tlsServerName=db": "verify_identity",
	} {
		if got := (&connectionConfig{URLParams: params}).mysqlTLS(); got != want {
			t.Errorf("%q is %s, want %s", params, got, want)
		}
	}
	config := connectionConfig{URLParams: "charset=utf8mb4&ssl-mode=preferred"}
	config.setMySQLTLS("verify_ca")
	if config.URLParams != "charset=utf8mb4&require_ssl=true&verify_ca=true&verify_identity=false" || !config.SSL || config.mysqlTLS() != "verify_ca" {
		t.Errorf("verify_ca is stored as %q", config.URLParams)
	}
	config.setPostgresTLS("disable")
	if config.SSL || config.postgresTLS() != "disable" {
		t.Error("PostgreSQL still has TLS")
	}
}

func TestConnectionURLs(t *testing.T) {
	postgres, clickhouse := kindByProfile("postgres"), kindByProfile("clickhouse")
	for _, test := range []struct {
		url    string
		chosen *connectionKind
		want   connectionURL
	}{
		{"postgresql://re%40der:p%23a:ss@db.example.com:6432/orders?sslmode=require&name=Shop", postgres,
			connectionURL{kindByProfile("postgres"), "Shop", "db.example.com", 6432, "re@der", "p#a:ss", "orders", "sslmode=require", true, "", "", ""}},
		{"mysql://root:a#b@[::1]/", postgres, connectionURL{kindByProfile("mysql"), "", "::1", 3306, "root", "a#b", "", "", false, "", "", ""}},
		{"mysql://h/d", kindByProfile("starrocks"), connectionURL{kindByProfile("starrocks"), "", "h", 9030, "", "", "d", "", false, "", "", ""}},
		{"jdbc:mysql://h:3307/d?user=u&password=p%20w&useSSL=false", postgres, connectionURL{kindByProfile("mysql"), "", "h", 3307, "u", "p w", "d", "useSSL=false", false, "", "", ""}},
		{"jdbc:sqlserver://h:1444;databaseName=d;user=u;password={p;w};encrypt=false", postgres,
			connectionURL{kindByProfile("sqlserver"), "", "h", 1444, "u", "p;w", "d", "encrypt=false", false, "", "", ""}},
		{"https://ch.example.com:8443/logs", clickhouse, connectionURL{clickhouse, "", "ch.example.com", 8443, "", "", "logs", "", true, "", "", ""}},
		{"postgres://h/d", kindByProfile("cloudberry"), connectionURL{kindByProfile("cloudberry"), "", "h", 5432, "", "", "d", "", false, "", "", ""}},
	} {
		if got, err := parseConnectionURL(test.url, test.chosen); err != nil || got != test.want {
			t.Errorf("%s is %+v, %v", test.url, got, err)
		}
	}
	for _, wrong := range []string{"jdbc:mysql:loadbalance://a,b/d", "", "localhost", "ftp://h", "https://h", "mysql://:3306/d", "mysql://h:99999"} {
		if _, err := parseConnectionURL(wrong, postgres); err == nil {
			t.Errorf("%q is taken for a connection URL", wrong)
		}
	}
}

func TestAURLWithoutALoginKeepsTheOneThereIs(t *testing.T) {
	config := newConfig(kindByProfile("postgres"))
	config.Password = "kept"
	parsed, _ := parseConnectionURL("postgresql://db/orders", kindByProfile("postgres"))
	parsed.apply(&config)
	if config.Username != "postgres" || config.Password != "kept" || config.Host != "db" {
		t.Errorf("the connection is %s@%s", config.Username, config.Host)
	}
	parsed, _ = parseConnectionURL("mysql://db/orders", kindByProfile("postgres"))
	parsed.apply(&config)
	if config.Username != "" || config.Password != "" || config.DriverLabel != "MySQL" {
		t.Error("the login goes along to another kind of server")
	}
}

func TestGeneratedURLHasNoSecret(t *testing.T) {
	kind := kindByProfile("postgres")
	config := newConfig(kind)
	config.Username, config.Password, config.Database = "a@b", "hidden", "my db"
	config.URLParams, config.SSL = "password=hidden&application_name=x", true
	if got := generatedURL(&config, kind); got != "postgresql://a%40b@127.0.0.1:5432/my%20db?password=%2A%2A%2A&application_name=x&sslmode=require" &&
		got != "postgresql://a%40b@127.0.0.1:5432/my%20db?password=***&application_name=x&sslmode=require" {
		t.Errorf("the URL is %s", got)
	}
}

func TestLayersAreChecked(t *testing.T) {
	kind := kindByProfile("postgres")
	ssh, proxy, http := newLayer(sshLayer), newLayer(proxyLayer), newLayer(httpLayer)
	ssh.Host, proxy.Host, http.URL = "bastion", "proxy", "https://x/dbx_tunnel.php"
	port := 15432
	pinned := ssh
	pinned.LocalPort = &port
	off := newLayer(sshLayer)
	off.Enabled = false
	shared := newLayer(sshLayer)
	shared.ProfileID = "p"
	for _, test := range []struct {
		layers []transportLayer
		want   string
	}{
		{[]transportLayer{http, ssh, proxy}, ""},
		{[]transportLayer{off, shared}, ""},
		{[]transportLayer{newLayer(sshLayer)}, "Layer 1: SSH host is required"},
		{[]transportLayer{ssh, http}, "HTTP Tunnel 2: HTTP tunnel must be the first tunnel / proxy layer"},
		{[]transportLayer{pinned, proxy}, "Layer 1: Local port only applies to the last enabled layer"},
		{[]transportLayer{proxy, pinned}, ""},
	} {
		config := newConfig(kind)
		config.Layers = test.layers
		problem := ""
		if err := config.complete(); err != nil {
			problem = err.Error()
		}
		if problem != test.want {
			t.Errorf("the layers give %q, want %q", problem, test.want)
		}
	}
}

func TestDraftIsNamedWhenTheUserDidNot(t *testing.T) {
	config := newConfig(kindByProfile("postgres"))
	if config.Port != 5432 || config.Username != "postgres" || !config.SavePassword {
		t.Fatalf("a new connection starts at port %d for %s", config.Port, config.Username)
	}
	if err := config.complete(); err != nil || !regexp.MustCompile(`^PostgreSQL_[0-9a-z]{4}$`).MatchString(config.Name) {
		t.Errorf("the name made up is %q, %v", config.Name, err)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(config.ID) {
		t.Errorf("the ID is %q", config.ID)
	}
}

func TestTheDataCharacterSetNeedsAPlainSession(t *testing.T) {
	for _, test := range []struct {
		profile, params string
		fine            bool
	}{
		{"mysql", "", true}, {"mysql", "dataCharset=gbk&charset=utf8mb4&setupMode=standard", true}, {"mariadb", "charset=latin1", true},
		{"mariadb", "dataCharset=GBK", false}, {"mysql", "dataCharset=UTF7", false}, {"mysql", "dataCharset=GBK&DATACHARSET=BIG5", false},
		{"mysql", "dataCharset=GBK&charset=latin1", false}, {"mysql", "dataCharset=GBK&sessionVariables=a%3D1", false}, {"mysql", "dataCharset=GBK&proxySql", false},
	} {
		config := connectionConfig{DatabaseType: "mysql", DriverProfile: test.profile, URLParams: test.params}
		if problem := config.dataCharsetProblem(); (problem == "") != test.fine {
			t.Errorf("%s %s: %q", test.profile, test.params, problem)
		}
	}
}

func TestTheConnectionDialogClosesWhileItIsPainted(t *testing.T) {
	w := testWorkspace()
	page := ui.NewPage(ui.PageConfig{Theme: &controls, View: w.declareConnectionDialog})
	driver, err := app.NewDriver(desktop.Configure(page, app.Config{Width: 900, Height: 700}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer driver.Close()
	w.dialog = connectionDialog{open: true, editing: true}
	w.dialog.begin(&connectionKinds[0], newConfig(&connectionKinds[0]))
	if err := driver.Paint(); err != nil {
		t.Fatal(err)
	}
	if err := driver.Key(gfx.KeyEscape, 0); err != nil {
		t.Fatal(err)
	}
	if err := driver.Paint(); err != nil {
		t.Fatal(err)
	}
	if w.dialog.open {
		t.Error("Escape leaves the dialog open")
	}
}

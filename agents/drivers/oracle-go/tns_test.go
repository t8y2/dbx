package main

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sijms/go-ora/v2/configurations"
)

func TestBuildDSNForConnectResolvesTNSAlias(t *testing.T) {
	tnsAdmin := t.TempDir()
	descriptor := `(DESCRIPTION=(FAILOVER=ON)(ADDRESS_LIST=(ADDRESS=(PROTOCOL=TCP)(HOST=db1.example.com)(PORT=1521))(ADDRESS=(PROTOCOL=TCP)(HOST=db2.example.com)(PORT=1521)))(CONNECT_DATA=(SERVICE_NAME=ORCLPDB1)))`
	writeTNSNames(t, tnsAdmin, "DBX_FAILOVER =\n  "+descriptor+"\n")

	dsn, err := buildDSNForConnect(connectParams{
		Username:         "scott",
		Password:         "tiger",
		ConnectionString: oracleTNSJDBCURL("DBX_FAILOVER", tnsAdmin),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dsn, "connStr=") || !strings.Contains(dsn, "db1.example.com") || !strings.Contains(dsn, "db2.example.com") {
		t.Fatalf("TNS descriptor should preserve all failover addresses, got: %s", dsn)
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Query().Get("PREFETCH_ROWS") != oracleDefaultPrefetchRows {
		t.Fatalf("TNS Oracle DSN should use the DBX prefetch default, got: %s", dsn)
	}
	if parsed.Query().Get("PROGRAM") != "DBX" {
		t.Fatal("TNS Oracle DSN should identify DBX as the client program")
	}
}

func TestBuildDSNForConnectPreservesTNSPrefetchRows(t *testing.T) {
	tnsAdmin := t.TempDir()
	writeTNSNames(t, tnsAdmin, "DBX = (DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example.com)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=XE)))")
	dsn, err := buildDSNForConnect(connectParams{
		ConnectionString: oracleTNSJDBCURL("DBX", tnsAdmin),
		Username:         "scott",
		Password:         "tiger",
		URLParams:        "prefetch_rows=20",
	})
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Query().Get("prefetch_rows") != "20" {
		t.Fatalf("configured TNS prefetch rows should be preserved, got: %s", dsn)
	}
	if parsed.Query().Get("PREFETCH_ROWS") != "" {
		t.Fatalf("default prefetch rows should not be added beside a configured TNS value, got: %s", dsn)
	}
}

func TestBuildDSNForConnectCarriesConfiguredConnectTimeout(t *testing.T) {
	tnsAdmin := t.TempDir()
	writeTNSNames(t, tnsAdmin, "DBX = (DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db.example.com)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=XE)))")
	dsn, err := buildDSNForConnect(connectParams{
		ConnectionString:   oracleTNSJDBCURL("DBX", tnsAdmin),
		Username:           "scott",
		Password:           "tiger",
		ConnectTimeoutSecs: 120,
	})
	if err != nil {
		t.Fatal(err)
	}
	config, err := configurations.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("go-ora rejected the generated TNS DSN: %v (dsn: %s)", err, dsn)
	}
	if config.SessionInfo.ConnectTimeout != 120*time.Second {
		t.Fatalf("TNS driver connect timeout = %v, want 120s; dsn: %s", config.SessionInfo.ConnectTimeout, dsn)
	}
}

func TestBuildDSNForConnectRejectsMissingTNSAdmin(t *testing.T) {
	_, err := buildDSNForConnect(connectParams{ConnectionString: "jdbc:oracle:thin:@DBX_FAILOVER"})
	if err == nil || !strings.Contains(err.Error(), "TNS_ADMIN") {
		t.Fatalf("expected a clear TNS_ADMIN error, got: %v", err)
	}
}

func TestBuildDSNForConnectRejectsUnknownAlias(t *testing.T) {
	tnsAdmin := t.TempDir()
	writeTNSNames(t, tnsAdmin, "KNOWN = (DESCRIPTION=(ADDRESS=(HOST=db.example.com)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=ORCL)))\n")

	_, err := buildDSNForConnect(connectParams{ConnectionString: oracleTNSJDBCURL("MISSING", tnsAdmin)})
	if err == nil || !strings.Contains(err.Error(), `alias "MISSING" was not found`) {
		t.Fatalf("expected an unknown alias error, got: %v", err)
	}
}

func TestBuildDSNForConnectRejectsInvalidTNSAdmin(t *testing.T) {
	_, err := buildDSNForConnect(connectParams{ConnectionString: oracleTNSJDBCURL("DBX", filepath.Join(t.TempDir(), "missing"))})
	if err == nil || !strings.Contains(err.Error(), "not accessible") {
		t.Fatalf("expected an invalid directory error, got: %v", err)
	}
}

func TestReadOracleTNSAliasesSupportsIFILEAndMultipleAliases(t *testing.T) {
	tnsAdmin := t.TempDir()
	includePath := filepath.Join(tnsAdmin, "included.ora")
	if err := os.WriteFile(includePath, []byte("DBX_A, DBX_B = (DESCRIPTION=(ADDRESS=(HOST=db.example.com)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=ORCL)))\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeTNSNames(t, tnsAdmin, "IFILE = included.ora\n")

	aliases, err := readOracleTNSAliases(filepath.Join(tnsAdmin, "tnsnames.ora"), make(map[string]bool), 0)
	if err != nil {
		t.Fatal(err)
	}
	if aliases["DBX_A"] == "" || aliases["DBX_B"] == "" {
		t.Fatalf("expected both aliases from IFILE, got: %#v", aliases)
	}
}

func TestReadOracleTNSAliasesSupportsIndentedEntriesAndInlineComments(t *testing.T) {
	tnsAdmin := t.TempDir()
	writeTNSNames(t, tnsAdmin, `
  DBX_INDENTED =
    (DESCRIPTION =
      (ADDRESS = (PROTOCOL = TCP)(HOST = db.example.com)(PORT = 1521)) # preferred listener
      (CONNECT_DATA = (SERVICE_NAME = ORCL))
    )
`)

	aliases, err := readOracleTNSAliases(filepath.Join(tnsAdmin, "tnsnames.ora"), make(map[string]bool), 0)
	if err != nil {
		t.Fatal(err)
	}
	descriptor := aliases["DBX_INDENTED"]
	if !strings.Contains(descriptor, "HOST = db.example.com") || strings.Contains(descriptor, "preferred listener") {
		t.Fatalf("expected an indented descriptor without comments, got: %q", descriptor)
	}
}

func oracleTNSJDBCURL(alias, tnsAdmin string) string {
	return oracleJDBCThinPrefix + alias + "?TNS_ADMIN=" + url.QueryEscape(tnsAdmin)
}

func writeTNSNames(t *testing.T, dir, contents string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "tnsnames.ora"), []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

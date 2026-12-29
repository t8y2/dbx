package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	go_ora "github.com/sijms/go-ora/v2"
)

func TestOraclePasswordChangeDSNPreservesTargetAndUsesSubmittedPassword(t *testing.T) {
	base := "oracle://scott:oldpass@127.0.0.1:1521/FREEPDB1?SID=XE&TIMEOUT=10&new+password=stale&NewPassword=stale"
	special := "New#Pass&?=+%!'"
	got, err := oraclePasswordChangeDSN(base, special)
	if err != nil {
		t.Fatalf("oraclePasswordChangeDSN failed: %v", err)
	}
	parsed, err := url.Parse(got)
	if err != nil {
		t.Fatalf("url.Parse failed: %v", err)
	}
	q := parsed.Query()
	if q.Get("SID") != "XE" || q.Get("TIMEOUT") != "10" {
		t.Fatalf("existing query parameters were not preserved: %s", got)
	}
	if len(q["new password"]) != 0 || len(q["NewPassword"]) != 0 {
		t.Fatal("old password change options were retained")
	}
	loginDSN, err := oraclePasswordChangeDSN(got, "")
	if err != nil {
		t.Fatal(err)
	}
	login, err := url.Parse(loginDSN)
	if err != nil || len(login.Query()["NEW_PASSWORD"]) != 0 || login.Query().Get("SID") != "XE" {
		t.Fatal("ordinary login DSN retained password change state or lost its target")
	}
	if q.Get("NEW_PASSWORD") != special {
		t.Fatalf("NEW_PASSWORD = %q, want %q", q.Get("NEW_PASSWORD"), special)
	}
}

func TestChangeExpiredPasswordValidation(t *testing.T) {
	if err := changeExpiredPassword(connectParams{}, "", time.Second); err == nil {
		t.Fatal("expected error for empty new password")
	}
	if err := changeExpiredPassword(connectParams{}, "bad\x00pass", time.Second); err == nil {
		t.Fatal("expected error for NUL byte in new password")
	}
}

func TestChangeExpiredPasswordRPCRejectsEmptyNewPassword(t *testing.T) {
	rawParams := map[string]json.RawMessage{
		"host":         json.RawMessage(`"127.0.0.1"`),
		"port":         json.RawMessage(`1521`),
		"username":     json.RawMessage(`"scott"`),
		"password":     json.RawMessage(`"oldpass"`),
		"database":     json.RawMessage(`"FREEPDB1"`),
		"new_password": json.RawMessage(`""`),
	}
	_, _, err := newRuntimeServer().dispatch("change_expired_password", rawParams)
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "empty") {
		t.Fatalf("expected empty password error, got: %v", err)
	}
}

// Live end-to-end test against a real Oracle container (e.g. gvenzl/oracle-free).
// Set DBX_LIVE_ORACLE_EXPIRED_ADMIN_DSN="oracle://sys:OracleRoot_23!@127.0.0.1:15221/FREEPDB1?DBA+PRIVILEGE=SYSDBA"
// to run.
func TestLiveOracleChangeExpiredPasswordThin(t *testing.T) {
	adminDSN := strings.TrimSpace(os.Getenv("DBX_LIVE_ORACLE_EXPIRED_ADMIN_DSN"))
	if adminDSN == "" {
		t.Skip("set DBX_LIVE_ORACLE_EXPIRED_ADMIN_DSN to run live Oracle expired password test")
	}
	parsedAdmin, err := url.Parse(adminDSN)
	if err != nil {
		t.Fatalf("parse admin DSN: %v", err)
	}
	host := parsedAdmin.Hostname()
	port, err := strconv.Atoi(parsedAdmin.Port())
	if err != nil || port == 0 {
		port = 1521
	}
	service := strings.Trim(parsedAdmin.Path, "/")

	sysDB, err := sql.Open("oracle", adminDSN)
	if err != nil {
		t.Fatalf("open admin db: %v", err)
	}
	defer sysDB.Close()

	username := fmt.Sprintf("dbx_exp_%d", time.Now().UnixNano()%1_000_000)
	oldPass := "OldOra_23!"
	newPass := "NewOra#23!$"

	_, _ = sysDB.Exec(fmt.Sprintf(`DROP USER %s CASCADE`, username))
	if _, err := sysDB.Exec(fmt.Sprintf(`CREATE USER %s IDENTIFIED BY "%s" PASSWORD EXPIRE`, username, oldPass)); err != nil {
		t.Fatalf("create expired user: %v", err)
	}
	defer sysDB.Exec(fmt.Sprintf(`DROP USER %s CASCADE`, username))
	if _, err := sysDB.Exec(fmt.Sprintf(`GRANT CREATE SESSION TO %s`, username)); err != nil {
		t.Fatalf("grant create session: %v", err)
	}

	// 1. Normal test_connection fails with ORA-28001.
	oldParams := connectParams{
		Host:     host,
		Port:     port,
		Username: username,
		Password: oldPass,
		Database: service,
	}
	if _, err := openAndPingDB(oldParams, 10*time.Second); err == nil || !strings.Contains(strings.ToUpper(err.Error()), "ORA-28001") {
		t.Fatalf("expected ORA-28001 on expired account, got: %v", err)
	}

	// 2. Native O5LOGON AUTH_NEWPASSWORD resets expired password without ALTER USER privilege.
	if err := changeExpiredPassword(oldParams, newPass, 15*time.Second); err != nil {
		t.Fatalf("changeExpiredPassword failed: %v", err)
	}

	// 3. Reconnect with new password succeeds and executes SELECT 1 FROM DUAL.
	newURL := go_ora.BuildUrl(host, port, service, username, newPass, nil)
	newDB, err := sql.Open("oracle", newURL)
	if err != nil {
		t.Fatalf("open with new password: %v", err)
	}
	defer newDB.Close()
	var val int
	if err := newDB.QueryRow("SELECT 1 FROM DUAL").Scan(&val); err != nil {
		t.Fatalf("SELECT 1 FROM DUAL failed after password reset: %v", err)
	}
	if val != 1 {
		t.Fatalf("got %d, want 1", val)
	}
}

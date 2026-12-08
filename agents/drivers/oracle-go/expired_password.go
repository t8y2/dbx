package main

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"time"

	go_ora "github.com/sijms/go-ora/v2"
	"github.com/sijms/go-ora/v2/converters"
)

func appendOracleURLQueryParam(dsn, key, value string) (string, error) {
	parsed, err := url.Parse(dsn)
	if err != nil {
		return "", err
	}
	query := parsed.Query()
	query.Set(key, value)
	parsed.RawQuery = query.Encode()
	return parsed.String(), nil
}

func connectAndResetThinPassword(dsn string, converter converters.IStringConverter, timeout time.Duration) error {
	connector := go_ora.NewConnector(dsn)
	if converter != nil {
		go_ora.SetStringConverter(connector, converter, nil)
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	conn, err := connector.Connect(ctx)
	if err != nil {
		return err
	}
	_ = conn.Close()
	return nil
}

// changeExpiredPassword resets an expired Oracle account password (ORA-28001)
// using a single non-pooled connection via the native Oracle password-change
// handshake (O5LOGON AUTH_NEWPASSWORD in Thin mode, OCIPasswordChange /
// godror.NewPassword in OCI mode). Neither path requires ALTER USER privileges.
func changeExpiredPassword(params connectParams, newPassword string, timeout time.Duration) error {
	if newPassword == "" {
		return errors.New("new password cannot be empty")
	}
	if strings.ContainsRune(newPassword, '\x00') {
		return errors.New("new password cannot contain NUL characters")
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	if usesOCIProfile(params) {
		return changeExpiredPasswordOCI(params, newPassword, timeout)
	}
	cleaned, legacy, err := oracleLegacyOptions(params)
	if err != nil {
		return err
	}
	dsn, err := buildDSNForConnect(cleaned)
	if err != nil {
		return err
	}
	resetDSN, err := appendOracleURLQueryParam(dsn, "NEW_PASSWORD", newPassword)
	if err != nil {
		return err
	}
	var converter converters.IStringConverter
	if legacy != nil {
		converter = *legacy
	}
	err = connectAndResetThinPassword(resetDSN, converter, timeout)
	if err == nil || legacy != nil {
		return err
	}
	fallback, ok := oracleStringConverterForUnsupportedCharsetError(err)
	if !ok {
		return err
	}
	return connectAndResetThinPassword(resetDSN, fallback, timeout)
}

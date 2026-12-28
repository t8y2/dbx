package gokb

import (
	"crypto/hmac"
	"encoding/hex"

	"github.com/emmansun/gmsm/sm3"
)

// KingbaseES authentication request 13 uses the lowercase hex representation
// of the first HMAC as the message for the second, with the raw salt as key.
func sm3Password(user, password, salt string) string {
	mac := func(key, message string) string {
		h := hmac.New(sm3.New, []byte(key))
		h.Write([]byte(message))
		return hex.EncodeToString(h.Sum(nil))
	}
	return "sm3" + mac(salt, mac(user, password))
}

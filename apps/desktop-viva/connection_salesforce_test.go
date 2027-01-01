package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestSalesforceKeepsOnlyWhatItsWayToSignInUses(t *testing.T) {
	config := newConfig(kindByProfile("salesforce"))
	config.Host = "https://acme.my.salesforce.com"
	all := salesforceAuth{Mode: browserSignIn, Environment: "sandbox", LoginURL: "https://x", ClientID: " id ", RefreshToken: "r", Username: "u", Password: "p"}
	for mode, want := range map[string]string{
		browserSignIn:  `{"auth":{"mode":"oauth","environment":"sandbox","clientId":"id","refreshToken":"r"}}`,
		passwordSignIn: `{"auth":{"mode":"password","environment":"sandbox","clientId":"id","username":"u","password":"p"}}`,
		tokenSignIn:    ``,
	} {
		all.Mode = mode
		config.setSalesforce(all)
		if err := config.complete(); err != nil || string(config.External) != want {
			t.Errorf("%s is stored with %s, %v", mode, config.External, err)
		}
	}
}

func TestSigningInToSalesforceNeedsAnApp(t *testing.T) {
	for want, auth := range map[string]salesforceAuth{
		"Client ID": {Mode: browserSignIn}, "Login URL": {Mode: deviceSignIn, ClientID: "id", Environment: customSalesforce},
		"username": {Mode: passwordSignIn, ClientID: "id"}, "password": {Mode: passwordSignIn, ClientID: "id", Username: "u"},
	} {
		if err := auth.signsIn(); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("without %s it is %v", want, err)
		}
	}
	if auth := (salesforceAuth{Mode: deviceSignIn, ClientID: "id"}); auth.signsIn() != nil {
		t.Error("a code asks for more than the app")
	}
}

func TestATokenGoesIntoTheConnection(t *testing.T) {
	var steps []salesforceStep
	said := `["expired",{"denied":""},{"token":{"accessToken":"a","refreshToken":null,"instanceUrl":"acme.my.salesforce.com/"}},{"code":{"userCode":"AB-CD","verificationUri":"https://v","expiresInSecs":600}}]`
	if err := json.Unmarshal([]byte(said), &steps); err != nil || steps[0] != (salesforceStep{}) || steps[1].Denied == nil || steps[3].Code.Code != "AB-CD" {
		t.Fatalf("the steps are %+v, %v", steps, err)
	}
	config := newConfig(kindByProfile("salesforce"))
	config.setSalesforce(salesforceAuth{Mode: browserSignIn, ClientID: "id", RefreshToken: "old"})
	config.takeToken(*steps[2].Token, time.Unix(0, 0))
	if auth := config.salesforce(); config.Password != "a" || config.Host != "https://acme.my.salesforce.com" || auth.RefreshToken != "old" || auth.AuthorizedAt != "1970-01-01T00:00:00Z" {
		t.Errorf("the connection is to %s with %s", config.Host, config.External)
	}
}

func TestD1NeedsAllOfItsNames(t *testing.T) {
	config := newConfig(kindByProfile("cloudflare-d1"))
	config.Host, config.Password = "account", "token"
	if config.complete() == nil {
		t.Error("it does without a database")
	}
	config.Database, config.SSL = " database ", false
	if err := config.complete(); err != nil || config.Database != "database" || !config.SSL || config.Port != 443 {
		t.Errorf("it is stored with %q on %d, %v", config.Database, config.Port, err)
	}
}

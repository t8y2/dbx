package main

import (
	"crypto/rand"
	"strings"
)

// adminChange is what admin.statement writes the statement for.
type adminChange string

const (
	createSchema     adminChange = "createSchema"
	renameSchema     adminChange = "renameSchema"
	dropSchema       adminChange = "dropSchema"
	commentSchema    adminChange = "commentSchema"
	dropDatabase     adminChange = "dropDatabase"
	commentDatabase  adminChange = "commentDatabase"
	installExtension adminChange = "installExtension"
	dropExtension    adminChange = "dropExtension"
	newView          adminChange = "newView" // what a tab starts with
	newSequence      adminChange = "newSequence"
	newProcedure     adminChange = "newProcedure"
	newFunction      adminChange = "newFunction"
	newTrigger       adminChange = "newTrigger"
)

// adminStatement writes the statement that changes name. value is its new name or comment,
// or the schema of an extension.
func (core *coreSession) adminStatement(at target, change adminChange, name, value string) (sql string, err error) {
	err = core.call("admin.statement", struct {
		target
		Change adminChange `json:"change"`
		Name   string      `json:"name"`
		Value  string      `json:"value"`
	}{at, change, name, value}, &sql)
	return sql, err
}

// planStep is a statement of several that belong together.
type planStep struct {
	Does      string   `json:"does"` // one of stepNames
	Values    []string `json:"values"`
	Database  string   `json:"database"`
	SQL       string   `json:"sql"`
	DependsOn []int    `json:"dependsOn"`
}

// stepNames say what steps do, with a %s for each of their values.
var stepNames = map[string]string{
	"createUser":     "Create user or role",
	"grantAdmin":     "Grant administrative privileges to %s",
	"createDatabase": `Create database "%s"`,
	"grantDatabase":  `Grant %s access to database "%s"`,
	"revokeDatabase": `Revoke %s access to database "%s"`,
	"grantTable":     `Grant %s access to table "%s.%s"`,
	"revokeTable":    `Revoke %s access to table "%s.%s"`,
	"grantCurrent":   `Grant current %s in schema "%s" to %s in "%s"`,
	"grantFuture":    `Grant future %s created by the current role to %s in "%s"`,
	"grantFutureOf":  `Grant future %s created by %s to %s in "%s"`,
}

func (s planStep) label() string {
	values := make([]any, len(s.Values))
	for i, value := range s.Values {
		values[i] = value
	}
	switch s.Does {
	case "grantCurrent", "grantFuture", "grantFutureOf": // of a kind of objects
		values[0] = map[string]string{
			"schemas": trIn("userAdmin.scopeSchemas", "schemas"), "tables": trIn("userAdmin.scopeTables", "tables"),
			"sequences": trIn("userAdmin.scopeSequences", "sequences"), "functions": trIn("userAdmin.scopeFunctions", "functions"),
		}[s.Values[0]]
	}
	return trf(stepNames[s.Does], values...)
}

type statementPlan struct {
	Steps []planStep `json:"steps"`
	SQL   string     `json:"sql"` // of all steps
}

type stepState uint8

const (
	stepDone stepState = iota
	stepFailed
	stepSkipped
)

type stepResult struct {
	state   stepState
	message string // why it failed
}

// run runs the steps in their order, without those that depend on one that was not done.
func (p statementPlan) run(execute func(planStep) error) []stepResult {
	results := make([]stepResult, len(p.Steps))
	for i, step := range p.Steps {
		for _, needed := range step.DependsOn {
			if results[needed].state != stepDone {
				results[i].state = stepSkipped
			}
		}
		if results[i].state == stepSkipped {
			continue
		}
		if err := execute(step); err != nil {
			results[i] = stepResult{stepFailed, err.Error()}
		}
	}
	return results
}

// databaseEncodings are the encodings PostgreSQL can store a database in.
var databaseEncodings = []string{
	"", "BIG5", "EUC_CN", "EUC_JP", "EUC_JIS_2004", "EUC_KR", "EUC_TW", "GB18030", "GBK", "ISO_8859_5", "ISO_8859_6",
	"ISO_8859_7", "ISO_8859_8", "JOHAB", "KOI8R", "KOI8U", "LATIN1", "LATIN2", "LATIN3", "LATIN4", "LATIN5", "LATIN6",
	"LATIN7", "LATIN8", "LATIN9", "LATIN10", "MULE_INTERNAL", "SJIS", "SHIFT_JIS_2004", "SQL_ASCII", "UHC", "UTF8",
	"WIN866", "WIN874", "WIN1250", "WIN1251", "WIN1252", "WIN1253", "WIN1254", "WIN1255", "WIN1256", "WIN1257", "WIN1258",
}

// roleID is what tells a user from the others.
type roleID struct {
	Name string `json:"name"`
	Host string `json:"host"` // from where an account of MySQL logs in
}

func (r roleID) label() string {
	if r.Host == "" {
		return r.Name
	}
	return r.Name + "@" + r.Host
}

// role is one of the users and roles of a server.
type role struct {
	roleID
	Detail  string `json:"detail"`
	Locked  *bool  `json:"locked"` // nil where the server does not tell
	Expired *bool  `json:"expired"`
	Changed string `json:"changed"` // when its password was
}

type roleRequest struct {
	target
	roleID
}

// roleAbilities is what can be done with the users of a server.
type roleAbilities struct {
	Accounts        bool     `json:"accounts"` // they are those of MySQL
	Status          bool     `json:"status"`   // the server tells whether one is locked
	Limits          bool     `json:"limits"`   // the host and the limits can be changed
	Privileges      []string `json:"privileges"`
	TablePrivileges []string `json:"tablePrivileges"`
}

// roleChange is what roles.change writes the statement for.
type roleChange struct {
	ConnectionID string `json:"connectionId"`
	roleID
	Change   string `json:"change"` // password, login, drop, grant, revoke, move or limits
	Password string `json:"password,omitempty"`
	Allowed  bool   `json:"allowed"`      // to log in
	To       string `json:"to,omitempty"` // the host it moves to

	Limits *accountLimits `json:"limits,omitempty"`
	Before *accountLimits `json:"before,omitempty"`

	Scope      privilegeScope `json:"scope,omitempty"`
	On         string         `json:"on"` // the database, the schema or the role
	Table      string         `json:"table"`
	Privileges []string       `json:"privileges"`
	Grantable  bool           `json:"grantable"`
}

type privilegeScope string

const (
	databaseScope privilegeScope = "database"
	schemaScope   privilegeScope = "schema"
	tableScope    privilegeScope = "table"
	roleScope     privilegeScope = "role"
)

// scopePrivileges are what can be granted on what a scope names.
var scopePrivileges = map[privilegeScope][]string{
	databaseScope: {"CONNECT", "CREATE", "TEMPORARY"},
	schemaScope:   {"USAGE", "CREATE"},
	tableScope:    {"SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"},
}

func (core *coreSession) roles(connectionID string) (roles []role, err error) {
	err = core.call("roles.list", target{ConnectionID: connectionID}, &roles)
	return roles, err
}

const passwordAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!_"

// generatePassword makes one that has what servers commonly ask for: upper and lower case
// letters, digits and signs.
func generatePassword() string {
	for {
		random := make([]byte, 24)
		_, _ = rand.Read(random) // never fails
		for i := range random {
			random[i] = passwordAlphabet[random[i]&63]
		}
		password, all := string(random), true
		for _, class := range []string{"ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789", "!_"} {
			all = all && strings.ContainsAny(password, class)
		}
		if all {
			return password
		}
	}
}

// withoutSecret hides a password in a message of the server.
func withoutSecret(message, secret string) string {
	if secret == "" {
		return message
	}
	message = strings.ReplaceAll(message, strings.ReplaceAll(secret, "'", "''"), "***")
	return strings.ReplaceAll(message, secret, "***")
}

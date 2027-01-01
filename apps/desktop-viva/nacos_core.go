package main

import (
	"cmp"
	"encoding/json"
	"net/url"
	"slices"
	"strings"
)

// What nacos.rs takes and returns, which is what the web client's types/nacos.ts has.

const defaultNacosGroup = "DEFAULT_GROUP"

type nacosNamespace struct {
	ID          string `json:"namespace"`
	Name        string `json:"namespaceShowName"`
	Description string `json:"namespaceDesc"`
}

func (n nacosNamespace) label() string { return cmp.Or(n.Name, n.ID, "public") }

// publicNamespace is what a namespace is compared by: servers give the default one an empty
// ID or the ID public.
func publicNamespace(id string) string { return cmp.Or(id, "public") }

// nacosNamespaces are namespaces with the default one only once. The entry with its ID is
// the better of two.
func nacosNamespaces(listed []nacosNamespace) []nacosNamespace {
	var all []nacosNamespace
	for _, n := range listed {
		i := slices.IndexFunc(all, func(known nacosNamespace) bool { return publicNamespace(known.ID) == publicNamespace(n.ID) })
		switch {
		case i < 0:
			all = append(all, n)
		case all[i].ID == "" && n.ID == "public":
			all[i] = n
		}
	}
	return all
}

// nacosCapability is whether the server lets something be done, and if not why.
type nacosCapability struct {
	Supported bool   `json:"supported"`
	Reason    string `json:"reason"`
}

func (c nacosCapability) why() string {
	switch c.Reason {
	case "implementationReadOnly":
		return tr("This implementation currently exposes read operations only; write compatibility is not verified.")
	case "versionUnsupported":
		return tr("This Nacos version does not support the operation.")
	case "endpointUnavailable":
		return tr("This connection does not provide the management endpoint.")
	case "connectionReadOnly":
		return tr("This connection is read-only.")
	}
	return tr("This operation has not been verified for the current implementation.")
}

type nacosInfo struct {
	Address      string `json:"serverAddr"`
	Shown        string `json:"displayServerAddr"`
	Namespace    string `json:"namespace"`
	Version      string `json:"serverVersion"`
	Capabilities struct {
		History       *bool          `json:"supportsConfigHistory"`
		HistoryReason string         `json:"historyUnavailableReason"`
		Services      nacosServing   `json:"serviceManagement"`
		Access        nacosAccessing `json:"accessControl"`
	} `json:"capabilities"`
}

// nacosServing is what can be done with services.
type nacosServing struct {
	List       nacosCapability  `json:"listServices"`
	Get        nacosCapability  `json:"getService"`
	Create     nacosCapability  `json:"createService"`
	Update     nacosCapability  `json:"updateService"`
	Delete     nacosCapability  `json:"deleteService"`
	Instances  nacosCapability  `json:"listInstances"`
	Instance   nacosCapability  `json:"updateInstance"`
	Health     *nacosCapability `json:"updateInstanceHealth"` // nil goes with Instance
	Register   nacosCapability  `json:"registerInstance"`
	Deregister nacosCapability  `json:"deregisterInstance"`
}

func (s *nacosServing) health() nacosCapability {
	if s.Health == nil {
		return s.Instance
	}
	return *s.Health
}

// nacosAccessing is what can be done with users and roles.
type nacosAccessing struct {
	Mode            string          `json:"mode"`
	ListUsers       nacosCapability `json:"listUsers"`
	CreateUser      nacosCapability `json:"createUser"`
	UpdateUser      nacosCapability `json:"updateUser"`
	DeleteUser      nacosCapability `json:"deleteUser"`
	ListRoles       nacosCapability `json:"listRoleBindings"`
	AssignRole      nacosCapability `json:"assignRole"`
	RemoveRole      nacosCapability `json:"removeRole"`
	ListPermissions nacosCapability `json:"listPermissions"`
	Grant           nacosCapability `json:"grantPermission"`
	Revoke          nacosCapability `json:"revokePermission"`
	// Enhanced says that all of it can be read at once.
	Enhanced bool `json:"enhancedWorkspace"`
}

// nacosConfigKey names a configuration.
type nacosConfigKey struct {
	Namespace string `json:"namespace,omitempty"`
	DataID    string `json:"dataId"`
	Group     string `json:"group"`
}

// identity compares configurations within one server.
func (k nacosConfigKey) identity() nacosConfigKey {
	return nacosConfigKey{publicNamespace(k.Namespace), k.DataID, cmp.Or(k.Group, defaultNacosGroup)}
}

// lines names a configuration in a question about it.
func (k nacosConfigKey) lines() string {
	k = k.identity()
	return "namespace=" + k.Namespace + "\ndataId=" + k.DataID + "\ngroup=" + k.Group
}

// nacosConfig is a configuration. The list of them has no content.
type nacosConfig struct {
	nacosConfigKey
	Application string `json:"appName,omitempty"`
	Description string `json:"desc,omitempty"`
	Tags        string `json:"tags,omitempty"`
	Format      string `json:"configType,omitempty"`
	MD5         string `json:"md5,omitempty"`
	Content     string `json:"content"`
}

// nacosPage is one page of a list of the server.
type nacosPage[T any] struct {
	Page  int `json:"pageNo"`
	Size  int `json:"pageSize"`
	Total int `json:"totalCount"`
	Items []T `json:"items"`
}

// pagesOf is how many pages a list has.
func pagesOf(total, size int) int { return max(1, (total+max(size, 1)-1)/max(size, 1)) }

type nacosConfigQuery struct {
	Namespace string `json:"namespace,omitempty"`
	Group     string `json:"group,omitempty"`
	Contains  bool   `json:"groupContains"`
	DataID    string `json:"dataId,omitempty"`
	AppName   string `json:"appName,omitempty"`
	Page      int    `json:"pageNo,omitempty"`
	Size      int    `json:"pageSize,omitempty"`
}

// nacosVersion is one that was published before.
type nacosVersion struct {
	nacosConfigKey
	ID          string `json:"historyId"`
	Number      *int64 `json:"nid,omitempty"`
	Application string `json:"appName"`
	Operation   string `json:"operation"`
	Operator    string `json:"operator"`
	Modified    string `json:"lastModifiedTime"`
	Format      string `json:"configType"`
}

type nacosVersionKey struct {
	nacosConfigKey
	ID     string `json:"historyId"`
	Number *int64 `json:"nid,omitempty"`
}

func (v nacosVersion) key() nacosVersionKey { return nacosVersionKey{v.nacosConfigKey, v.ID, v.Number} }

// nacosLook is what a connection says about itself to this client, from the setting that is
// stored with it.
type nacosLook struct {
	Implementation string   `json:"implementation"`
	Version        string   `json:"versionMode"`
	Plane          string   `json:"apiPlane"`
	Address        string   `json:"serverAddr"`
	Context        string   `json:"contextPath"`
	Console        string   `json:"consoleUrl"`
	RNacosConsole  string   `json:"rnacosConsoleAddr"`
	Group          string   `json:"defaultConfigGroup"`
	Visible        []string `json:"visible"`
}

func (c *connection) nacosLook() (look nacosLook) {
	_ = json.Unmarshal([]byte(c.Nacos), &look) // a connection given for this run may say nothing
	look.Group = strings.TrimSpace(look.Group)
	return look
}

// shows reports whether the sidebar has a namespace.
func (l *nacosLook) shows(namespace string) bool {
	return l.Visible == nil || slices.ContainsFunc(l.Visible, func(id string) bool { return publicNamespace(id) == publicNamespace(namespace) })
}

// console is the address of the server's own pages for a browser, or "" when the connection
// does not tell it.
func (l *nacosLook) console() string {
	on := func(path string) string {
		address, err := url.Parse(strings.TrimSpace(l.Address))
		if err != nil || address.Host == "" {
			return ""
		}
		if context := strings.Trim(strings.TrimSpace(l.Context), "/"); context != "" {
			path = "/" + context
		}
		address.Path, address.RawQuery, address.Fragment = path, "", ""
		return strings.TrimSuffix(address.String(), "/")
	}
	given := func(address string) string { return strings.TrimSuffix(strings.TrimSpace(address), "/") }
	switch {
	case l.Version == "v3" && l.Plane == "console":
		return on("")
	case l.Implementation == "rnacos" || l.Implementation == "" && strings.TrimSpace(l.RNacosConsole) != "":
		return given(l.RNacosConsole)
	case l.Version == "v3":
		return given(l.Console)
	}
	return on("/nacos")
}

// askNacos runs a method of nacos.rs on a connection and hands its reply to then.
func askNacos[T any](w *workspace, method, connectionID string, body any, then func(reply T, err error)) {
	w.background.run(func() func() {
		reply, err := callNacos[T](w.core, method, connectionID, body)
		return func() { then(reply, err) }
	})
}

func callNacos[T any](core *coreSession, method, connectionID string, body any) (reply T, err error) {
	return reply, core.call("nacos."+method, struct {
		ConnectionID string `json:"connectionId"`
		Body         any    `json:"body,omitempty"`
	}{connectionID, body}, &reply)
}

// done is the reply of a method that has nothing to say.
type done struct{}

// guardNacos calls proceed once the user has agreed to what there is to agree to before a
// namespace is changed: on production, where about says what will happen, or to unlock a
// read-only connection.
func (w *workspace) guardNacos(at target, about string, proceed func()) {
	w.gate.ask(w, nacosGuardedAt(at), "Database administration", tr(about), proceed)
}

// askNacosLoss asks before something is taken away. On production the question about that
// takes its place, so that there is one and not two.
func (w *workspace) askNacosLoss(at target, question redisQuestion) {
	about := tr(question.title) + "\n" + firstText(question.details, tr(question.message))
	w.gate.askOr(w, nacosGuardedAt(at), "Database administration", about, func() { w.redis.question.ask(question) }, question.proceed)
}

// nacosGuardedAt is a namespace as a connection names the ones that are for production.
func nacosGuardedAt(at target) target {
	at.Database = publicNamespace(at.Database)
	return at
}

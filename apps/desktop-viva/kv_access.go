package main

import (
	"bytes"
	"encoding/base64"
	"strings"
)

// keysAccess is what the user of a connection to etcd may do, as the roles of the user say;
// see access in etcd.rs.
type keysAccess struct {
	Known    bool       `json:"known"`    // the server told
	Admin    bool       `json:"admin"`    // has the role root, or the server asks nobody
	Anywhere bool       `json:"anywhere"` // may write all keys
	Grants   []keyGrant `json:"grants"`   // where else
}

// keyGrant is a permission of a role: a key, or the keys from one up to another.
type keyGrant struct {
	Access   string    `json:"access"` // read, write or readwrite
	Key      *keyValue `json:"key"`
	End      *keyValue `json:"rangeEnd"`
	Resource string    `json:"resource"` // all, key or prefix
}

var fullAccess = keysAccess{Known: true, Admin: true, Anywhere: true}

func (v *keyValue) bytes() []byte {
	if v == nil {
		return nil
	}
	if !v.binary() {
		return []byte(v.Data)
	}
	data, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(v.Data), ""))
	if err != nil {
		return nil
	}
	return data
}

// covers reports whether the grant lets somebody write a key. An end of one zero byte means
// that there is none.
func (g *keyGrant) covers(key []byte) bool {
	switch {
	case g.Access == "read":
		return false
	case g.Resource == "all":
		return true
	}
	start, end := g.Key.bytes(), g.End.bytes()
	if g.Resource == "key" || len(end) == 0 {
		return bytes.Equal(key, start)
	}
	return bytes.Compare(key, start) >= 0 && (bytes.Equal(end, []byte{0}) || bytes.Compare(key, end) < 0)
}

func (a *keysAccess) writable() bool { return a.Anywhere || len(a.Grants) > 0 }

func (a *keysAccess) covers(key string, name *keyValue) bool {
	data := []byte(key)
	if name != nil {
		data = name.bytes()
	}
	if a.Anywhere {
		return true
	}
	for i := range a.Grants {
		if a.Grants[i].covers(data) {
			return true
		}
	}
	return false
}

// etcd calls an operation on leases or users; see etcd.rs.
func (core *coreSession) etcd(method, connectionID, operation string, params, result any) error {
	return core.call("etcd."+method, map[string]any{"connectionId": connectionID, "operation": operation, "params": params}, result)
}

func (p *keysPage) access() keysAccess {
	if !p.server().roles {
		return fullAccess
	}
	return p.workspace.keysAccess[p.at.ConnectionID]
}

// learnAccess takes in what the server said about the user. What was known before stays when
// it did not answer.
func (w *workspace) learnAccess(connectionID string, access keysAccess, err error) {
	before := w.keysAccess[connectionID]
	if err != nil || !access.Known && before.Known {
		return
	}
	if w.keysAccess == nil {
		w.keysAccess = map[string]keysAccess{}
	}
	w.keysAccess[connectionID] = access
}

// guarded reports whether the user of the connection made it read-only.
func (p *keysPage) guarded() bool {
	c := p.workspace.connection(p.at.ConnectionID)
	return c != nil && c.ReadOnly
}

// readOnly reports whether no key at all can be changed here.
func (p *keysPage) readOnly() bool {
	access := p.access()
	return p.guarded() || !access.writable()
}

// canWrite reports whether a key can be changed here.
func (p *keysPage) canWrite(key string, name *keyValue) bool {
	access := p.access()
	return !p.guarded() && access.covers(key, name)
}

func (p *keysPage) isAdmin() bool { return p.access().Admin }

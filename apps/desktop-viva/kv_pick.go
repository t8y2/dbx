package main

import (
	"cmp"
	"slices"
	"strings"

	"github.com/vivaui/viva/ui"
)

// Keys of etcd can be marked in the tree, to delete them or write them to a file.

// pickable are the keys at a node and below it.
func (n *kvNode) pickable(keys []*keySummary) []*keySummary {
	if n.key != nil {
		keys = append(keys, n.key)
	}
	for _, child := range n.children {
		keys = child.pickable(keys)
	}
	return keys
}

// tally counts for each node how many of its keys are marked.
func tally(nodes []*kvNode, picked map[string]bool) (keys, marked int) {
	for _, node := range nodes {
		node.keys, node.marked = tally(node.children, picked)
		if node.key != nil {
			node.keys++
			if picked[node.key.identity()] {
				node.marked++
			}
		}
		keys, marked = keys+node.keys, marked+node.marked
	}
	return keys, marked
}

func (p *keysPage) pick(node *kvNode) {
	on := node.marked < node.keys
	for _, key := range node.pickable(nil) {
		if on {
			p.picked[key.identity()] = true
		} else {
			delete(p.picked, key.identity())
		}
	}
	tally(p.roots, p.picked)
}

func (p *keysPage) pickAll() {
	for i := range p.keys {
		p.picked[p.keys[i].identity()] = true
	}
	tally(p.roots, p.picked)
}

func (p *keysPage) pickNone() {
	clear(p.picked)
	tally(p.roots, p.picked)
}

// keepPicked forgets the marks of keys that are not in the list any more.
func (p *keysPage) keepPicked() {
	there := make(map[string]bool, len(p.picked))
	for i := range p.keys {
		if id := p.keys[i].identity(); p.picked[id] {
			there[id] = true
		}
	}
	p.picked = there
	tally(p.roots, p.picked)
}

func (p *keysPage) pickedKeys() []keySummary {
	var keys []keySummary
	for i := range p.keys {
		if p.picked[p.keys[i].identity()] {
			keys = append(keys, p.keys[i])
		}
	}
	slices.SortFunc(keys, func(a, b keySummary) int { return cmp.Compare(a.Key, b.Key) })
	return keys
}

func (p *keysPage) canDeletePicked() bool {
	return len(p.picked) > 0 && !p.deleting && !slices.ContainsFunc(p.pickedKeys(), func(k keySummary) bool { return !p.canWrite(k.Key, k.Bytes) })
}

func (p *keysPage) askDeletePicked() {
	keys := p.pickedKeys()
	names := make([]string, len(keys))
	for i := range keys {
		names[i] = keys[i].name().shown()
	}
	p.question.ask(redisQuestion{
		title: "Delete selected etcd keys", message: trf("Delete %d selected keys? This action cannot be undone.", len(keys)),
		details: strings.Join(names, "\n"), action: "Delete", proceed: func() { p.deletePicked(keys) },
	})
}

// deletePicked deletes keys one by one and stops at the first that somebody else changed.
func (p *keysPage) deletePicked(keys []keySummary) {
	w, id := p.workspace, p.at.ConnectionID
	p.change("Batch delete", trf("%d selected", len(keys)), &p.deleting, func() func() {
		deleted := 0
		var err error
		for i := range keys {
			fields := map[string]any{"key": keys[i].Key}
			if keys[i].Bytes != nil {
				fields["keyBytes"] = keys[i].Bytes
			}
			if keys[i].Modified != nil {
				fields["expectedModRevision"] = *keys[i].Modified
			}
			var reply struct {
				Deleted int `json:"deleted"`
			}
			if err = w.core.keys("delete", id, fields, &reply); err != nil {
				break
			}
			deleted += reply.Deleted
		}
		return func() {
			p.deleting = false
			p.pickNone()
			if err != nil {
				w.toaster.Show(trf("Deleted %d keys before the batch stopped: %s", deleted, keyProblem(err, false)), "", ui.ToastError)
			} else {
				w.toaster.Show(trf("Deleted %d keys", deleted), "", ui.ToastSuccess)
			}
			p.read(nil)
		}
	})
}

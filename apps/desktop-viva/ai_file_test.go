package main

import (
	"strings"
	"testing"
)

func TestFilesHaveLimits(t *testing.T) {
	text := func(length int) *aiFile { return &aiFile{Name: "a.csv", Content: strings.Repeat("字", length)} }
	if room, problem := filesRoom(nil); room != 12_000 || problem != "" {
		t.Errorf("got %d %q for the first", room, problem)
	}
	files := []*aiFile{text(12_000), text(12_000), {MediaType: "image/png", Size: 11 << 20}}
	if room, problem := filesRoom(files); room != 8_000 || problem != "" {
		t.Errorf("got %d %q for the third", room, problem)
	}
	if _, problem := filesRoom(append(files, text(8_000))); problem == "" {
		t.Error("there is no room")
	}
	if problem := pictureProblem(files, 1<<20); problem != "" {
		t.Errorf("got %q", problem)
	}
	if pictureProblem(files, 1<<20+1) == "" || pictureProblem([]*aiFile{files[2], files[2], files[2], files[2]}, 1) == "" {
		t.Error("too many pictures")
	}
}

func TestPresetIsKnownByItsEndpoint(t *testing.T) {
	for _, test := range []struct{ kind, endpoint, want string }{
		{"openai-compatible", "https://api.X6.ai/v1/", "x6ai"}, {"openai-compatible", "https://mine.test/v1", "openai-compatible"},
		{"zhipu", "https://api.z.ai/api/coding/paas/v4", "zhipu-coding-plan"}, {"zhipu", "https://mine.test", "zhipu"}, {"codex-cli", "", "codex-cli"},
	} {
		if got := presetOf(test.kind, test.endpoint).id; got != test.want {
			t.Errorf("%s %s: got %s, want %s", test.kind, test.endpoint, got, test.want)
		}
	}
	form := newAIForm(nil)
	form.choose("modelgo")
	change := form.change().Change
	if change["provider"] != "openai-compatible" || change["model"] != "deepseek-flash" || len(change["models"].([]aiModel)) != 1 {
		t.Errorf("got %v", change)
	}
	for i := range aiPartners {
		if p := &aiPartners[i]; p.logo == nil && partnerLogo(p.id).Pix == nil {
			t.Errorf("%s has no logo", p.id)
		}
	}
}

func TestChatLooksAtSeveralDatabases(t *testing.T) {
	c := &aiChat{}
	c.move(target{ConnectionID: "c", Database: "shop"})
	aim := func(database string) { c.move(target{ConnectionID: "c", Database: database}) }
	c.toggleDatabase("stock", aim)
	c.toggleDatabase("shop", aim) // the one it is about stays
	c.mention(mentionTable(target{Database: "stock"}, "", "a", true))
	if got := strings.Join(c.scope, " "); got != "shop stock" || c.mentions[0].label() != "stock.a" {
		t.Errorf("got %s, %s", got, c.mentions[0].label())
	}
	c.aimAt("stock", aim)
	if got := strings.Join(c.scope, " "); got != "shop stock" || c.at.Database != "stock" {
		t.Errorf("got %s at %s", got, c.at.Database)
	}
	c.toggleDatabase("shop", aim)
	c.toggleDatabase("other", aim)
	c.toggleDatabase("other", aim)
	if len(c.scope) != 1 || len(c.mentions) != 1 {
		t.Errorf("got %v %v", c.scope, c.mentions)
	}
	c.move(target{ConnectionID: "c", Database: "new"})
	if len(c.scope) != 1 || c.scope[0] != "new" {
		t.Errorf("got %v elsewhere", c.scope)
	}
}

func TestEffortIsToldByItsLabel(t *testing.T) {
	known := &aiEffortRange{Kind: "enum", Options: []aiEffortOption{{"High", newEffort("enum", "high")}}}
	high, off, number := newEffort("enum", "high"), newEffort("boolean", false), newEffort("integer", 2048)
	for got, want := range map[string]string{
		(*aiEffort)(nil).label(known): "Provider default", high.label(known): "High", high.label(nil): "high", off.label(nil): "Disabled", number.label(nil): "2048",
	} {
		if got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	settings := aiSettings{Selection: aiSelection{Efforts: []aiEffortChoice{{aiChoice{"a", "m"}, high}}}}
	if got := settings.effort(aiChoice{"a", "m"}); got == nil || !got.is(high) || settings.effort(aiChoice{"a", "n"}) != nil {
		t.Errorf("got %v", got)
	}
}

func TestActionIsFoundForAQuestion(t *testing.T) {
	c := (&aiSelection{Auto: true}).newChat()
	if c.action != autoAction || c.doing().id != autoAction {
		t.Errorf("got %s", c.action)
	}
	run := &aiRun{question: &aiMessage{user: true}, message: &aiMessage{}}
	c.run = run
	if c.hear(run, []aiEvent{{Type: "routing"}}); run.status() != "Detecting intent…" {
		t.Errorf("got %q", run.status())
	}
	if c.hear(run, []aiEvent{{Type: "routed", Action: "explain"}}); run.routing || run.question.routed != "explain" {
		t.Errorf("got %+v", run.question)
	}
}

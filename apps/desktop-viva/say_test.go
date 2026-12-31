package main

import (
	"testing"

	"github.com/t8y2/dbx/apps/desktop-viva/language"
)

// What is compared or stored stays English, and names are never looked up.
func TestALanguageChangesOnlyWhatIsShown(t *testing.T) {
	if err := speak("zh-CN"); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = speak("en") }()
	if language.Code() != "zh-CN" || textMenu.Paste != "粘贴" {
		t.Fatalf("%s has %+v", language.Code(), textMenu)
	}
	if got := trf(`Are you sure you want to drop view "%s"?`, "Name"); got != `确定要删除视图「Name」吗？` {
		t.Error(got)
	}
	users := &treeNode{kind: objectNode, of: viewKind, label: "Users"}
	if got := users.dropTitle(); got != "删除视图" || users.label != "Users" {
		t.Error(got, users.label)
	}
}

package main

import (
	"errors"
	"slices"
	"strings"
	"testing"
)

func TestPlanLeavesOutWhatDependsOnAFailure(t *testing.T) {
	plan := statementPlan{Steps: []planStep{
		{SQL: "create"}, {SQL: "grant", DependsOn: []int{0}}, {SQL: "objects", DependsOn: []int{0, 1}}, {SQL: "other", DependsOn: []int{0}},
	}}
	var ran []string
	results := plan.run(func(step planStep) error {
		ran = append(ran, step.SQL)
		if step.SQL == "grant" {
			return errors.New("no")
		}
		return nil
	})
	if want := []string{"create", "grant", "other"}; !slices.Equal(ran, want) {
		t.Errorf("ran %v, want %v", ran, want)
	}
	if want := []stepResult{{}, {stepFailed, "no"}, {state: stepSkipped}, {}}; !slices.Equal(results, want) {
		t.Errorf("results %v, want %v", results, want)
	}
}

func TestPasswordsStayOutOfMessages(t *testing.T) {
	if got := withoutSecret(`near "it''s": it's`, "it's"); got != `near "***": ***` {
		t.Errorf("got %q", got)
	}
	if got := withoutSecret("as it is", ""); got != "as it is" {
		t.Errorf("got %q", got)
	}
	password := generatePassword()
	if len(password) != 24 || !strings.ContainsAny(password, "!_") || !strings.ContainsAny(password, "0123456789") {
		t.Errorf("generated %q", password)
	}
}

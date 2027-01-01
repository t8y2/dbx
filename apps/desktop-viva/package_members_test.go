package main

import (
	"strings"
	"testing"
)

func TestDeclarationOfAPackageMember(t *testing.T) {
	source := "PACKAGE BODY p AS\n  PROCEDURE answer_all IS BEGIN NULL; END;\n  function \"answer\" return number is begin return 1; end;\n  FUNCTION 总数 RETURN NUMBER;\nEND;"
	for name, declared := range map[string]string{"ANSWER_ALL": "PROCEDURE answer_all", "answer": "function \"answer\"", "总数": "FUNCTION 总数", "missing": ""} {
		if got, want := declarationAt(source, name), strings.Index(source, declared); got != max(want, 0) {
			t.Errorf("declarationAt(%s) = %d, want %d", name, got, want)
		}
	}
}

package main

import "testing"

func TestABackupIsNamedAfterItsFile(t *testing.T) {
	for path, want := range map[string]string{
		"/data/商店 shop.db": "商店 shop.backup.db", `C:\files\a.v1.sqlite`: "a.v1.backup.sqlite",
		"/data/plain": "plain.backup.db", "/data/.hidden": ".hidden.backup.db", ":memory:": "memory.backup.db",
	} {
		if got := backupName(path); got != want {
			t.Errorf("the backup of %q is called %q, want %q", path, got, want)
		}
	}
}

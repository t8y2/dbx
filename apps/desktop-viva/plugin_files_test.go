package main

import "testing"

func TestTheDirectoryAboveAFile(t *testing.T) {
	for _, c := range []struct{ uri, root, want string }{
		{"sftp:/", "sftp:/", ""}, {"", "sftp:/", ""}, {"sftp:/home/", "sftp:/", "sftp:/"}, {"sftp:/home/me", "sftp:/", "sftp:/home/"},
		{"sftp:/home/me/", "sftp:/", "sftp:/home/"}, {"sftp:///etc/ssh/", "sftp:///", "sftp:///etc/"}, {"nats://cluster/a", "nats://cluster/", "nats://cluster/"},
		{"nats://cluster/a/b/", "nats://cluster/a/", "nats://cluster/a/"}, {"notes", "notes:/", "notes:/"}, {"rclone:bucket/a/b", "rclone:/", "rclone:bucket/a/"},
	} {
		if got := parentOf(c.uri, c.root); got != c.want {
			t.Errorf("above %q (%q) is %q, not %q", c.uri, c.root, got, c.want)
		}
	}
}

func TestFilesAreSorted(t *testing.T) {
	files := sortFiles([]pluginFile{{Name: "b10", URI: "1"}, {Name: "b9", URI: "2"}, {Name: "z", URI: "3", Kind: "directory"}, {Name: "b10", URI: "1"}})
	if len(files) != 3 || files[0].Name != "z" || files[1].Name != "b9" {
		t.Errorf("%v", files)
	}
}

func TestATabOfFilesComesBack(t *testing.T) {
	w := &workspace{}
	p := &filesPage{serverPage: w.serverPage(target{ConnectionID: "c"}), of: filesPlace{"a", "a.fs", "sftp:/home/"}}
	p.group = &editorGroup{}
	again, ok := w.reopenFiles(saveTab(p)).(*filesPage)
	if !ok || again.at != p.at || again.of != p.of {
		t.Errorf("came back as %+v", again)
	}
}

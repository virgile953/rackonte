package platform

import (
	"os"
	"path/filepath"
	"testing"
)

func TestIsWithinRejectsTraversal(t *testing.T) {
	base := filepath.Join(string(filepath.Separator), "base", "dir")
	cases := []struct {
		path string
		want bool
	}{
		{filepath.Join(base, "file"), true},
		{base, true},
		{filepath.Join(base, "..", "dir2", "file"), false},
		{filepath.Join(base, "..", "outside"), false},
		{filepath.Join(base, "sub", "..", "..", "etc"), false},
	}
	for _, testCase := range cases {
		if got := IsWithin(base, testCase.path); got != testCase.want {
			t.Errorf("IsWithin(%q, %q) = %v, want %v", base, testCase.path, got, testCase.want)
		}
	}
}

func TestSingleFileName(t *testing.T) {
	for _, valid := range []string{"uninstall-request", "update-state.json", "a"} {
		if err := SingleFileName(valid); err != nil {
			t.Errorf("SingleFileName(%q) = %v", valid, err)
		}
	}
	for _, invalid := range []string{"", ".", "..", "a/b", `a\b`, "a\x00b"} {
		if err := SingleFileName(invalid); err == nil {
			t.Errorf("SingleFileName(%q) should fail", invalid)
		}
	}
}

func TestConstantsAndServiceNames(t *testing.T) {
	if ServiceName != "RackonteAgent" || ServiceDisplayName != "Rackonte Agent" {
		t.Fatalf("service identity changed: %q %q", ServiceName, ServiceDisplayName)
	}
	if ServiceDescription != "Rackonte infrastructure monitoring agent" {
		t.Fatalf("service description changed: %q", ServiceDescription)
	}
	if HelperServiceName != "RackonteAgentUpdater" {
		t.Fatalf("helper service name changed: %q", HelperServiceName)
	}
	if Name() != "linux" && Name() != "windows" {
		t.Fatalf("unexpected platform name %q", Name())
	}
	if len(SupportedCollectors()) == 0 {
		t.Fatal("supported collectors must not be empty")
	}
	if got := CurrentHostInfo(); got.Platform != Name() || got.Arch == "" {
		t.Fatalf("host info = %+v", got)
	}
}

func TestFindExecutableExplicitDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "tools dir")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	name := "rackonte-fake-tool"
	candidate := filepath.Join(dir, name)
	if err := os.WriteFile(candidate, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	found, err := FindExecutable(name, dir)
	if err != nil {
		t.Fatalf("FindExecutable: %v", err)
	}
	if found != candidate {
		t.Fatalf("found = %q, want %q", found, candidate)
	}
	if _, err := FindExecutable("definitely-missing-rackonte-tool"); err == nil {
		t.Fatal("expected missing executable error")
	}
}

func TestSecureWriteAtomicReplacesExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "state.json")
	if err := SecureWriteFileAtomic(path, []byte("first"), 0o600); err != nil {
		t.Fatalf("first write: %v", err)
	}
	if err := SecureWriteFileAtomic(path, []byte("second"), 0o600); err != nil {
		t.Fatalf("second write: %v", err)
	}
	data, err := ReadProtectedFile(path, 1024)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if string(data) != "second" {
		t.Fatalf("content = %q", data)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "state.json" {
			t.Fatalf("temporary file left behind: %s", entry.Name())
		}
	}
}

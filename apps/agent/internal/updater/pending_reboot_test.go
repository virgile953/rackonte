package updater

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFilterPendingFileRenameOperationsOnlyRemovesManagedDeletes(t *testing.T) {
	directories := []string{`C:\Program Files\Rackonte\Agent`, `C:\ProgramData\Rackonte\Agent`}
	files := []string{`D:\custom\agent.json`}
	operations := []string{
		`\??\C:\Program Files\Rackonte\Agent\monitoring-agent.exe`, "",
		`\??\C:\Windows\System32\keep.dll`, `\??\C:\Windows\System32\renamed.dll`,
		`\??\C:\Program Files\Rackonte\Agent\monitoring-agent.exe~RF123.TMP`, "",
		`\\?\D:\custom\agent.json`, "",
		`\??\C:\Program Files\Rackonte\Agent\rename-me.txt`, `\??\C:\Program Files\Rackonte\Agent\kept.txt`,
		`\??\D:\custom\other.json`, "",
	}
	filtered, changed := filterPendingFileRenameOperations(operations, func(raw string) bool {
		return matchesPendingDeletePath(raw, directories, files)
	})
	if !changed {
		t.Fatal("expected managed pending deletions to be filtered")
	}
	want := []string{
		`\??\C:\Windows\System32\keep.dll`, `\??\C:\Windows\System32\renamed.dll`,
		`\??\C:\Program Files\Rackonte\Agent\rename-me.txt`, `\??\C:\Program Files\Rackonte\Agent\kept.txt`,
		`\??\D:\custom\other.json`, "",
	}
	if strings.Join(filtered, "|") != strings.Join(want, "|") {
		t.Fatalf("filtered operations = %#v, want %#v", filtered, want)
	}
	unchanged, changed := filterPendingFileRenameOperations([]string{`\??\C:\Windows\x`, ""}, func(string) bool { return false })
	if changed || len(unchanged) != 2 {
		t.Fatalf("unrelated pending delete changed=%v entries=%#v", changed, unchanged)
	}
}

func TestCleanupInstallLeftoversOnlyRemovesKnownAgentTemporaries(t *testing.T) {
	paths, _ := updateTestPaths(t)
	installDir := filepath.Dir(paths.InstallBinary)
	leftovers := []string{
		"monitoring-agent.previous",
		"monitoring-agent.new",
		"monitoring-agent~RF123ABC.TMP",
		".monitoring-agent.tmp-123456",
		".trusted-release-keys.abcdef.tmp",
		".trusted-release-keys.abcdef.previous",
	}
	for _, name := range leftovers {
		if err := os.WriteFile(filepath.Join(installDir, name), []byte("leftover"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	unrelated := filepath.Join(installDir, "operator-notes.txt")
	if err := os.WriteFile(unrelated, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(installDir, "keep-dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := CleanupInstallLeftovers(paths, removeFixedFile); err != nil {
		t.Fatalf("CleanupInstallLeftovers: %v", err)
	}
	for _, name := range leftovers {
		if _, err := os.Lstat(filepath.Join(installDir, name)); !os.IsNotExist(err) {
			t.Errorf("leftover %s was not removed: %v", name, err)
		}
	}
	if _, err := os.Stat(paths.InstallBinary); err != nil {
		t.Fatalf("installed binary must be preserved: %v", err)
	}
	if data, err := os.ReadFile(unrelated); err != nil || string(data) != "keep" {
		t.Fatalf("unrelated operator file changed: %q, %v", data, err)
	}
	if info, err := os.Stat(filepath.Join(installDir, "keep-dir")); err != nil || !info.IsDir() {
		t.Fatalf("unrelated directory changed: %v", err)
	}
}

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRejectReparsePathAcceptsNestedTempPath(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "nested", "helper", "state.json")
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rejectReparsePath(target); err != nil {
		t.Fatalf("rejectReparsePath(%q) = %v, want nil", target, err)
	}
}

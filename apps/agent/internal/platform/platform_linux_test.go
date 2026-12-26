//go:build linux

package platform

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestLinuxSecureWriteFileAtomicPermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "protected")
	path := filepath.Join(dir, "secret.json")
	if err := SecureWriteFileAtomic(path, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("file mode = %o, want 600", info.Mode().Perm())
	}
	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("directory mode = %o, want 700", dirInfo.Mode().Perm())
	}
}

func TestLinuxSecureWriteRejectsSymlinkTarget(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "real.json")
	if err := os.WriteFile(target, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := SecureWriteFileAtomic(link, []byte("overwrite"), 0o600); err == nil {
		t.Fatal("expected symlink target to be rejected")
	}
	raw, err := os.ReadFile(target)
	if err != nil || string(raw) != "original" {
		t.Fatalf("symlink target was modified: %q, %v", raw, err)
	}
}

func TestLinuxReadProtectedFileRejectsSymlinkAndSize(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "real")
	if err := os.WriteFile(real, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadProtectedFile(link, 100); err == nil {
		t.Fatal("expected symlink read rejection")
	}
	if _, err := ReadProtectedFile(real, 4); err == nil {
		t.Fatal("expected size limit rejection")
	}
}

func TestLinuxConfigureCommandIsNoOp(t *testing.T) {
	cmd := exec.Command("true")
	ConfigureCommand(cmd)
	if cmd.SysProcAttr != nil {
		t.Fatalf("Linux ConfigureCommand should leave SysProcAttr nil: %+v", cmd.SysProcAttr)
	}
}

func TestLinuxPaths(t *testing.T) {
	if DefaultConfigPath() != "/etc/monitoring-agent/agent.json" {
		t.Fatalf("DefaultConfigPath = %q", DefaultConfigPath())
	}
	if DefaultDataDir() != "/var/lib/monitoring-agent" {
		t.Fatalf("DefaultDataDir = %q", DefaultDataDir())
	}
	if UninstallRequestPath() != "/var/lib/monitoring-agent/uninstall-request" {
		t.Fatalf("UninstallRequestPath = %q", UninstallRequestPath())
	}
	if InstallDir() != "/usr/local/bin" || ExecutableName() != "monitoring-agent" {
		t.Fatalf("unexpected install paths: %q %q", InstallDir(), ExecutableName())
	}
}

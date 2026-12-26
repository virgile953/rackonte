//go:build windows

package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func TestWindowsConfigSaveProducesProtectedACLAndLoadRejectsInsecureFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Rackonte 配置", "agent.json")
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-windows-acl"
	cfg.Credential = strings.Repeat("w", 40)
	if err := Save(path, cfg); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := platform.VerifyProtectedFile(path); err != nil {
		t.Fatalf("saved config ACL not protected: %v", err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if loaded.MachineID != cfg.MachineID {
		t.Fatalf("loaded machine = %q", loaded.MachineID)
	}
	insecure := filepath.Join(t.TempDir(), "agent.json")
	if err := os.WriteFile(insecure, []byte(`{"serverUrl":"wss://agents.example.test","machineId":"m","credential":"`+strings.Repeat("w", 30)+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(insecure); err == nil {
		t.Fatal("Load must reject a config file with an unprotected ACL")
	}
}

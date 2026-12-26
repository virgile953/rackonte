//go:build linux

package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
)

func installFakeUninstallHelper(t *testing.T, root string) uninstallPaths {
	t.Helper()
	paths := uninstallPaths{
		Helper:      filepath.Join(root, "uninstall-agent"),
		ServiceUnit: filepath.Join(root, "rackonte-agent-uninstall.service"),
		PathUnit:    filepath.Join(root, "rackonte-agent-uninstall.path"),
		Marker:      filepath.Join(root, "data", "uninstall-request"),
	}
	for _, file := range []string{paths.ServiceUnit, paths.PathUnit} {
		if err := os.WriteFile(file, []byte("[Unit]\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(paths.Helper, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return paths
}

func TestSelfUninstallCapabilityRequiresInstalledHelperAndLocalPermission(t *testing.T) {
	root := t.TempDir()
	cfg := config.Defaults()
	cfg.DataDir = filepath.Join(root, "data")
	paths := uninstallPaths{
		Helper:      filepath.Join(root, "uninstall-agent"),
		ServiceUnit: filepath.Join(root, "rackonte-agent-uninstall.service"),
		PathUnit:    filepath.Join(root, "rackonte-agent-uninstall.path"),
		Marker:      filepath.Join(root, "data", "uninstall-request"),
	}
	if containsCapability(agentCapabilities(&cfg, paths), "self-uninstall") {
		t.Fatalf("capability advertised without helper: %#v", agentCapabilities(&cfg, paths))
	}

	paths = installFakeUninstallHelper(t, root)
	if !containsCapability(agentCapabilities(&cfg, paths), "self-uninstall") {
		t.Fatalf("capability missing with helper: %#v", agentCapabilities(&cfg, paths))
	}

	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	if containsCapability(agentCapabilities(&cfg, paths), "self-uninstall") {
		t.Fatalf("capability advertised while remote management disabled: %#v", agentCapabilities(&cfg, paths))
	}
	if err := requestSelfUninstall(&cfg, paths, "request-1", "user-1"); err == nil {
		t.Fatal("expected local restriction to reject self-uninstall")
	}
}

func TestRequestSelfUninstallWritesMarker(t *testing.T) {
	root := t.TempDir()
	paths := installFakeUninstallHelper(t, root)
	cfg := config.Defaults()
	cfg.DataDir = filepath.Dir(paths.Marker)

	if err := requestSelfUninstall(&cfg, paths, "request-2", "user-2"); err != nil {
		t.Fatalf("requestSelfUninstall: %v", err)
	}
	raw, err := os.ReadFile(paths.Marker)
	if err != nil {
		t.Fatalf("read marker: %v", err)
	}
	var marker map[string]any
	if err := json.Unmarshal(raw, &marker); err != nil {
		t.Fatalf("parse marker: %v", err)
	}
	if marker["requestId"] != "request-2" || marker["requestedBy"] != "user-2" {
		t.Fatalf("marker = %#v", marker)
	}
	info, err := os.Stat(paths.Marker)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("marker permissions = %o", info.Mode().Perm())
	}
}

func TestRequestSelfUninstallRejectsMissingHelper(t *testing.T) {
	root := t.TempDir()
	cfg := config.Defaults()
	cfg.DataDir = filepath.Join(root, "data")
	paths := defaultUninstallPaths(&cfg)
	paths.Helper = filepath.Join(root, "missing-helper")
	paths.ServiceUnit = filepath.Join(root, "missing.service")
	paths.PathUnit = filepath.Join(root, "missing.path")
	if err := requestSelfUninstall(&cfg, paths, "request-3", "user-3"); err == nil {
		t.Fatal("expected missing helper error")
	}
	if _, err := os.Stat(paths.Marker); !os.IsNotExist(err) {
		t.Fatalf("marker unexpectedly created: %v", err)
	}
}

func containsCapability(capabilities []string, target string) bool {
	for _, capability := range capabilities {
		if capability == target {
			return true
		}
	}
	return false
}

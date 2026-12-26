//go:build windows

package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func withWindowsUninstallSeams(t *testing.T, markerDir string, helperOK bool) {
	t.Helper()
	oldMarker := fixedUninstallMarker
	oldHelper := windowsHelperInstalled
	oldVerify := verifyProtectedMarkerDir
	fixedUninstallMarker = func() string { return filepath.Join(markerDir, platform.UninstallRequestFileName) }
	windowsHelperInstalled = func() (bool, string) { return helperOK, "test" }
	verifyProtectedMarkerDir = platform.VerifyProtectedDir
	t.Cleanup(func() {
		fixedUninstallMarker = oldMarker
		windowsHelperInstalled = oldHelper
		verifyProtectedMarkerDir = oldVerify
	})
}

func TestWindowsSelfUninstallCapabilityRequiresVerifiedHelperAndProtectedMarker(t *testing.T) {
	markerDir := filepath.Join(t.TempDir(), "data")
	if err := platform.SecureMkdirAll(markerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := config.Defaults()

	withWindowsUninstallSeams(t, markerDir, false)
	paths := defaultUninstallPaths(&cfg)
	if paths.helperInstalled() {
		t.Fatal("helper reported installed without service")
	}
	if strings.Contains(strings.Join(agentCapabilities(&cfg, paths), ","), "self-uninstall") {
		t.Fatal("self-uninstall advertised without operational helper")
	}

	withWindowsUninstallSeams(t, markerDir, true)
	paths = defaultUninstallPaths(&cfg)
	if !paths.helperInstalled() {
		t.Fatal("helper should be installed with seam true and protected marker dir")
	}
	capabilities := agentCapabilities(&cfg, paths)
	joined := strings.Join(capabilities, ",")
	if !strings.Contains(joined, "self-uninstall") {
		t.Fatalf("missing self-uninstall: %v", capabilities)
	}
	if !strings.Contains(joined, "platform.windows") {
		t.Fatalf("missing platform.windows: %v", capabilities)
	}
	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	if strings.Contains(strings.Join(agentCapabilities(&cfg, paths), ","), "self-uninstall") {
		t.Fatal("self-uninstall advertised while remote management disabled")
	}
}

func TestWindowsRequestSelfUninstallWritesFixedMarker(t *testing.T) {
	markerDir := filepath.Join(t.TempDir(), "data")
	if err := platform.SecureMkdirAll(markerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	withWindowsUninstallSeams(t, markerDir, true)
	cfg := config.Defaults()
	paths := defaultUninstallPaths(&cfg)
	if err := requestSelfUninstall(&cfg, paths, "request-win", "user-win"); err != nil {
		t.Fatalf("requestSelfUninstall: %v", err)
	}
	raw, err := platform.ReadProtectedFile(paths.Marker, 4096)
	if err != nil {
		t.Fatalf("read marker: %v", err)
	}
	if !strings.Contains(string(raw), `"requestId":"request-win"`) {
		t.Fatalf("unexpected marker: %s", raw)
	}
	// Arbitrary marker paths must be rejected even if the helper is present.
	bad := paths
	bad.Marker = filepath.Join(t.TempDir(), "elsewhere")
	if err := requestSelfUninstall(&cfg, bad, "request-bad", "user-bad"); err == nil {
		t.Fatal("expected arbitrary marker path rejection")
	}
}

func TestWindowsDefaultUninstallPathsUseFixedMarker(t *testing.T) {
	cfg := config.Defaults()
	paths := defaultUninstallPaths(&cfg)
	if paths.Helper != platform.HelperServiceName {
		t.Fatalf("helper = %q", paths.Helper)
	}
	if !strings.HasSuffix(strings.ToLower(paths.Marker), `\rackonte\agent\state\uninstall-request`) {
		t.Fatalf("marker = %q", paths.Marker)
	}
	if _, err := os.Stat(paths.Marker); err == nil {
		t.Fatal("unexpected marker existence in test environment")
	}
}

package main

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func writeTestConfig(t *testing.T, content string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "agent.json")
	if err := platform.SecureMkdirAll(dir, 0o700); err != nil {
		t.Fatalf("prepare config dir: %v", err)
	}
	if err := platform.SecureWriteFileAtomic(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	return path
}

func TestConfigSummaryReportsValidConfigWithoutSecrets(t *testing.T) {
	credential := "synthetic-credential-value-should-not-print"
	token := "synthetic-enrollment-token-should-not-print"
	path := writeTestConfig(t, `{
  "serverUrl": "https://monitoring.example.invalid",
  "machineId": "machine-test",
  "credential": "`+credential+`",
  "enrollmentToken": "`+token+`",
  "dataDir": "/var/lib/monitoring-agent",
  "logLevel": "debug",
  "enabledCollectors": ["cpu", "memory"],
  "localRestrictions": {"disableRemoteManagement": true}
}`)
	var out strings.Builder
	if err := configSummary(path, &out); err != nil {
		t.Fatalf("configSummary returned error: %v", err)
	}
	summary := out.String()
	for _, want := range []string{
		"config valid: " + path,
		"serverUrl: https://monitoring.example.invalid",
		"identity: machine credential configured",
		"logLevel: debug",
		"enabledCollectors: [cpu memory]",
		"remoteManagementDisabled: true",
	} {
		if !strings.Contains(summary, want) {
			t.Errorf("summary missing %q:\n%s", want, summary)
		}
	}
	for _, secret := range []string{credential, token} {
		if strings.Contains(summary, secret) {
			t.Errorf("summary exposed secret value %q", secret)
		}
	}
}

func TestConfigSummaryRejectsInvalidConfig(t *testing.T) {
	path := writeTestConfig(t, `{"serverUrl": "", "machineId": "machine-test", "credential": "short"}`)
	var out strings.Builder
	if err := configSummary(path, &out); err == nil {
		t.Fatal("expected invalid configuration error")
	}
	if out.Len() != 0 {
		t.Fatalf("invalid config should not write a summary: %s", out.String())
	}
}

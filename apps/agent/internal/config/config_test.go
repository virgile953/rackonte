package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func writeConfigFile(t *testing.T, content string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "agent.json")
	if err := platform.SecureMkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := platform.SecureWriteFileAtomic(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestPathFromArgsAndEnvironment(t *testing.T) {
	t.Setenv("AGENT_CONFIG", "")
	defaultPath, err := PathFromArgs(nil)
	if err != nil {
		t.Fatal(err)
	}
	if defaultPath != DefaultPath {
		t.Fatalf("default path = %q, want %q", defaultPath, DefaultPath)
	}
	envPath := filepath.Join(t.TempDir(), "from-env.json")
	t.Setenv("AGENT_CONFIG", envPath)
	fromEnv, err := PathFromArgs(nil)
	if err != nil || fromEnv != envPath {
		t.Fatalf("environment path = %q, %v", fromEnv, err)
	}
	fromFlag, err := PathFromArgs([]string{"--config", "relative-agent.json"})
	if err != nil {
		t.Fatal(err)
	}
	if !filepath.IsAbs(fromFlag) || !strings.HasSuffix(fromFlag, "relative-agent.json") {
		t.Fatalf("flag path = %q", fromFlag)
	}
	equalsPath := filepath.Join(t.TempDir(), "equals.json")
	fromEquals, err := PathFromArgs([]string{"--config=" + equalsPath})
	if err != nil || fromEquals != equalsPath {
		t.Fatalf("equals path = %q, %v", fromEquals, err)
	}
	if _, err := PathFromArgs([]string{"--config"}); err == nil {
		t.Fatal("expected missing flag value to fail")
	}
}

func TestLoadDefaultsAndExplicitEmptyCollectorList(t *testing.T) {
	path := writeConfigFile(t, `{
		"serverUrl": "wss://agents.example.test",
		"machineId": "machine-123",
		"credential": "`+strings.Repeat("x", 40)+`"
	}`)
	cfg, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.DataDir != platform.DefaultDataDir() || !cfg.DockerEnabled || !cfg.UpdatesEnabled {
		t.Fatalf("defaults not applied: %+v", cfg)
	}
	if cfg.BufferLimit != 720 || cfg.LogLevel != "info" || cfg.AllowInsecureTLS {
		t.Fatalf("defaults not applied: %+v", cfg)
	}
	if cfg.EnabledCollectors != nil {
		t.Fatal("missing enabledCollectors should mean all collectors")
	}
	emptyPath := writeConfigFile(t, `{
		"serverUrl": "wss://agents.example.test",
		"machineId": "machine-123",
		"credential": "`+strings.Repeat("x", 40)+`",
		"enabledCollectors": []
	}`)
	empty, err := Load(emptyPath)
	if err != nil {
		t.Fatal(err)
	}
	if empty.EnabledCollectors == nil || len(empty.EnabledCollectors) != 0 {
		t.Fatalf("explicit empty list was not preserved: %#v", empty.EnabledCollectors)
	}
}

func TestLoadValidation(t *testing.T) {
	base := `{"serverUrl":"wss://agents.example.test","machineId":"machine-123","credential":"` + strings.Repeat("x", 40) + `"}`
	cases := []struct {
		name string
		json string
	}{
		{"missing identity", `{"serverUrl":"wss://agents.example.test"}`},
		{"machine without credential", `{"serverUrl":"wss://agents.example.test","machineId":"machine-123"}`},
		{"short credential", `{"serverUrl":"wss://agents.example.test","machineId":"machine-123","credential":"short"}`},
		{"buffer too small", strings.Replace(base, `"machineId"`, `"bufferLimit":5,"machineId"`, 1)},
		{"bad log level", strings.Replace(base, `"machineId"`, `"logLevel":"trace","machineId"`, 1)},
		{"non-positive interval", strings.Replace(base, `"machineId"`, `"intervals":{"cpu":0},"machineId"`, 1)},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			path := writeConfigFile(t, testCase.json)
			if _, err := Load(path); err == nil {
				t.Fatal("expected validation failure")
			}
		})
	}
}

func TestSaveAndEnrollmentPersistence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "agent.json")
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.EnrollmentToken = "enr_1234567890"
	cfg.EnabledCollectors = []string{}
	if err := Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if err := platform.VerifyProtectedFile(path); err != nil {
			t.Fatalf("config DACL not protected: %v", err)
		}
	} else if info.Mode().Perm() != 0o600 {
		t.Fatalf("config mode = %o, want 600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["dockerEnabled"] != true || decoded["bufferLimit"] != float64(720) {
		t.Fatalf("defaults missing from saved JSON: %s", raw)
	}
	enrolled := cfg.Enrolled("machine-abc", strings.Repeat("c", 48))
	if enrolled.EnrollmentToken != "" {
		t.Fatal("enrollment token should be removed")
	}
	if err := Save(path, enrolled); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.MachineID != "machine-abc" || loaded.Credential != strings.Repeat("c", 48) {
		t.Fatalf("enrollment identity not persisted: %+v", loaded)
	}
	if loaded.EnrollmentToken != "" {
		t.Fatal("enrollment token persisted")
	}
	if loaded.EnabledCollectors == nil || len(loaded.EnabledCollectors) != 0 {
		t.Fatal("empty enabled collector list was not persisted")
	}
}

func TestClonePreservesEmptyLists(t *testing.T) {
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-abc"
	cfg.Credential = strings.Repeat("c", 24)
	cfg.EnabledCollectors = []string{}
	clone := cfg.Clone()
	if clone.EnabledCollectors == nil || len(clone.EnabledCollectors) != 0 {
		t.Fatal("clone lost an explicit empty enabledCollectors list")
	}
	clone.Intervals = map[string]int{"cpu": 10000}
	if cfg.Intervals != nil {
		t.Fatal("mutating clone changed original intervals")
	}
}

func TestSaveAndLoadWithSpacesAndUnicodePaths(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "Rackonte Agent 数据", "sub dir")
	path := filepath.Join(dir, "agent config.json")
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-unicode"
	cfg.Credential = strings.Repeat("u", 40)
	cfg.EnabledCollectors = []string{"cpu", "memory"}
	if err := Save(path, cfg); err != nil {
		t.Fatalf("save: %v", err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if loaded.MachineID != cfg.MachineID || loaded.Credential != cfg.Credential {
		t.Fatalf("loaded config mismatch: %+v", loaded)
	}
	if loaded.DataDir != platform.DefaultDataDir() {
		t.Fatalf("dataDir = %q, want platform default %q", loaded.DataDir, platform.DefaultDataDir())
	}
}

func TestLoadForEnrollmentAllowsMissingIdentity(t *testing.T) {
	path := writeConfigFile(t, `{
		"serverUrl": "wss://agents.example.test",
		"logLevel": "warn"
	}`)
	if _, err := Load(path); err == nil {
		t.Fatal("Load should require an identity or token")
	}
	cfg, err := LoadForEnrollment(path)
	if err != nil {
		t.Fatalf("LoadForEnrollment: %v", err)
	}
	if cfg.ServerURL != "wss://agents.example.test" || cfg.LogLevel != "warn" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if cfg.DataDir != platform.DefaultDataDir() || cfg.BufferLimit != 720 {
		t.Fatalf("defaults not applied: %+v", cfg)
	}
	badPath := writeConfigFile(t, `{"serverUrl": "", "logLevel": "trace"}`)
	if _, err := LoadForEnrollment(badPath); err == nil {
		t.Fatal("LoadForEnrollment should still validate fields")
	}
}

func TestIperf3PathPersistsAndValidates(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "agent.json")
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-iperf"
	cfg.Credential = strings.Repeat("p", 40)
	cfg.Iperf3Path = `C:\Program Files\iperf3\iperf3.exe`
	if err := Save(path, cfg); err != nil {
		t.Fatalf("save: %v", err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if loaded.Iperf3Path != cfg.Iperf3Path {
		t.Fatalf("iperf3Path = %q, want %q", loaded.Iperf3Path, cfg.Iperf3Path)
	}
	for _, bad := range []string{"line1\nline2", "nul\x00path", strings.Repeat("x", 1025)} {
		candidate := cfg
		candidate.Iperf3Path = bad
		if err := candidate.Validate(); err == nil {
			t.Fatalf("expected iperf3Path validation failure for %q", bad)
		}
	}
}

func TestValidateUsesPlatformDefaultDataDir(t *testing.T) {
	cfg := Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.EnrollmentToken = "enr_1234567890"
	cfg.DataDir = ""
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if cfg.DataDir != platform.DefaultDataDir() {
		t.Fatalf("dataDir = %q, want %q", cfg.DataDir, platform.DefaultDataDir())
	}
}

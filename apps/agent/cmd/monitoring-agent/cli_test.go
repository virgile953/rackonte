package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
)

func TestParseCLI(t *testing.T) {
	options, err := parseCLI([]string{"service", "uninstall", "--purge", "--config", "/tmp/agent.json"})
	if err != nil {
		t.Fatal(err)
	}
	if options.command != "service" || len(options.positional) != 1 || options.positional[0] != "uninstall" || !options.purge {
		t.Fatalf("parsed = %+v", options)
	}
	options, err = parseCLI([]string{"doctor", "--json", "--config=/tmp/agent.json"})
	if err != nil {
		t.Fatal(err)
	}
	if options.command != "doctor" || !options.jsonOutput {
		t.Fatalf("parsed = %+v", options)
	}
	options, err = parseCLI([]string{"--config", "/tmp/agent.json", "enroll", "--server-url=https://agents.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	if options.command != "enroll" || options.serverURL != "https://agents.example.test" {
		t.Fatalf("parsed = %+v", options)
	}
	options, err = parseCLI([]string{"enroll", "--replace-identity"})
	if err != nil || options.command != "enroll" || !options.replaceIdentity {
		t.Fatalf("recovery parsed = %+v, %v", options, err)
	}
	if code := run([]string{"status", "--replace-identity", "--config", "/tmp/agent.json"}); code != 2 {
		t.Fatalf("non-enroll replace exit = %d, want 2", code)
	}
}

func TestEnrollReplaceCLIRequiresExistingIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing.json")
	if code := runEnrollWithOptions(path, "http://127.0.0.1:1", true, strings.NewReader("enr_recovery_token_12345\n"), &strings.Builder{}); code != 1 {
		t.Fatalf("missing config recovery exit = %d, want 1", code)
	}
	cfg := config.Defaults()
	cfg.ServerURL = "http://127.0.0.1:1"
	cfg.EnrollmentToken = "enr_placeholder_token_12345"
	if err := config.Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	if code := runEnrollWithOptions(path, "http://127.0.0.1:1", true, strings.NewReader("enr_recovery_token_12345\n"), &strings.Builder{}); code != 1 {
		t.Fatalf("un-enrolled config recovery exit = %d, want 1", code)
	}
}

func TestParseCLIRejectsTokenArguments(t *testing.T) {
	for _, args := range [][]string{
		{"enroll", "--token", "enr_secret"},
		{"enroll", "--token=enr_secret"},
		{"enroll", "-enrollment-token", "enr_secret"},
	} {
		if _, err := parseCLI(args); err == nil || !strings.Contains(err.Error(), "stdin") {
			t.Fatalf("expected stdin-only token error for %v, got %v", args, err)
		}
	}
	if code := run([]string{"enroll", "--token", "enr_secret"}); code != 2 {
		t.Fatalf("run exit code = %d, want 2", code)
	}
}

func TestEnrollReadsTokenFromStdinAndPersistsIdentity(t *testing.T) {
	token := "enr_stdin_secret_token_123456"
	credential := "mch_credential_value_that_is_long_enough"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/agents/enroll" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode enrollment: %v", err)
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if payload["token"] != token {
			t.Errorf("enrollment token mismatch")
		}
		if payload["platform"] != nil && payload["platform"] != "linux" && payload["platform"] != "windows" {
			t.Errorf("unexpected platform %v", payload["platform"])
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"machineId":  "machine-stdin-test",
			"credential": credential,
			"status":     "online",
		})
	}))
	defer server.Close()
	configPath := filepath.Join(t.TempDir(), "nested dir", "agent.json")
	var out strings.Builder
	code := runEnroll(configPath, server.URL, strings.NewReader(token+"\n"), &out)
	if code != 0 {
		t.Fatalf("runEnroll exit = %d", code)
	}
	if strings.Contains(out.String(), token) || strings.Contains(out.String(), credential) {
		t.Fatalf("enroll output leaked secrets: %s", out.String())
	}
	if !strings.Contains(out.String(), "machine-stdin-test") {
		t.Fatalf("enroll output missing machine id: %s", out.String())
	}
	cfg, err := config.Load(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.MachineID != "machine-stdin-test" || cfg.Credential != credential {
		t.Fatalf("identity not persisted: %+v", cfg)
	}
	if cfg.EnrollmentToken != "" {
		t.Fatal("enrollment token must be cleared after enrollment")
	}
	if cfg.ServerURL != server.URL {
		t.Fatalf("serverUrl = %q", cfg.ServerURL)
	}
	// Rerunning enroll must preserve the existing identity.
	code = runEnroll(configPath, server.URL, strings.NewReader("enr_new_token_12345\n"), &out)
	if code == 0 {
		t.Fatal("enroll should refuse to overwrite an existing identity")
	}
	reloaded, err := config.Load(configPath)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.MachineID != "machine-stdin-test" || reloaded.Credential != credential {
		t.Fatal("existing identity was modified")
	}
}

func TestEnrollValidation(t *testing.T) {
	// Missing config and no server URL.
	if code := runEnroll(filepath.Join(t.TempDir(), "agent.json"), "", strings.NewReader("enr_1234567890\n"), &strings.Builder{}); code == 0 {
		t.Fatal("expected missing config error")
	}
	// Empty stdin.
	configPath := filepath.Join(t.TempDir(), "agent.json")
	if code := runEnroll(configPath, "http://127.0.0.1:1", strings.NewReader("\n"), &strings.Builder{}); code == 0 {
		t.Fatal("expected empty token error")
	}
	if _, err := os.Stat(configPath); !os.IsNotExist(err) {
		t.Fatal("config should not be created on failed enrollment input")
	}
	// Whitespace inside token.
	if code := runEnroll(configPath, "http://127.0.0.1:1", strings.NewReader("enr_1234 5678\n"), &strings.Builder{}); code == 0 {
		t.Fatal("expected whitespace token error")
	}
}

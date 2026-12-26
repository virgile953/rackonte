package enrollment

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func TestURLMapping(t *testing.T) {
	cases := []struct {
		input    string
		httpBase string
		wsURL    string
	}{
		{"wss://agents.example.test/ws/agent?token=x", "https://agents.example.test", "wss://agents.example.test/ws/agent?token=x"},
		{"https://agents.example.test", "https://agents.example.test", "wss://agents.example.test/ws/agent"},
		{"ws://127.0.0.1:3001", "http://127.0.0.1:3001", "ws://127.0.0.1:3001/ws/agent"},
		{"http://127.0.0.1:3000/custom", "http://127.0.0.1:3000", "ws://127.0.0.1:3000/custom"},
	}
	for _, testCase := range cases {
		base, err := HTTPBaseFromServerURL(testCase.input)
		if err != nil || base != testCase.httpBase {
			t.Errorf("HTTP base for %s = %q, %v", testCase.input, base, err)
		}
		ws, err := WebSocketURL(testCase.input)
		if err != nil || ws != testCase.wsURL {
			t.Errorf("WebSocket URL for %s = %q, %v", testCase.input, ws, err)
		}
	}
	if _, err := HTTPBaseFromServerURL("ftp://example.test"); err == nil {
		t.Fatal("unsupported scheme should fail")
	}
}

func TestEnrollPersistsIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config", "agent.json")
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/api/v1/agents/enroll" {
			t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
		}
		if !strings.HasPrefix(request.Header.Get("User-Agent"), "monitoring-agent/") {
			t.Errorf("user-agent = %q", request.Header.Get("User-Agent"))
		}
		body, err := io.ReadAll(request.Body)
		if err != nil {
			t.Fatal(err)
		}
		var enrollmentRequest map[string]any
		if err := json.Unmarshal(body, &enrollmentRequest); err != nil {
			t.Fatal(err)
		}
		if enrollmentRequest["token"] != "enr_1234567890" {
			t.Errorf("token = %#v", enrollmentRequest["token"])
		}
		if enrollmentRequest["agentVersion"] != buildinfo.Version {
			t.Errorf("agentVersion = %#v", enrollmentRequest["agentVersion"])
		}
		if enrollmentRequest["protocolVersion"] != float64(1) {
			t.Errorf("protocolVersion = %#v", enrollmentRequest["protocolVersion"])
		}
		if value, present := enrollmentRequest["bootId"]; !present || value != nil {
			t.Errorf("bootId should be explicit null, got %#v (present=%v)", value, present)
		}
		if enrollmentRequest["hardwareSummary"] == "" {
			t.Fatal("hardwareSummary missing")
		}
		writer.Header().Set("content-type", "application/json")
		_, _ = writer.Write([]byte(`{"machineId":"machine-123","credential":"` + strings.Repeat("c", 48) + `","serverTime":123,"status":"online"}`))
	}))
	defer server.Close()

	cfg := config.Defaults()
	cfg.ServerURL = "ws://127.0.0.1:3001"
	cfg.EnrollmentToken = "enr_1234567890"
	updated, err := enrollTo(context.Background(), cfg, path, server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if updated.MachineID != "machine-123" || updated.EnrollmentToken != "" {
		t.Errorf("updated config = %+v", updated)
	}
	loaded, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.MachineID != "machine-123" || loaded.Credential != strings.Repeat("c", 48) {
		t.Errorf("persisted identity = %+v", loaded)
	}
	if loaded.EnrollmentToken != "" {
		t.Fatal("enrollment token was persisted")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if err := platform.VerifyProtectedFile(path); err != nil {
			t.Errorf("config DACL not protected: %v", err)
		}
	} else if info.Mode().Perm() != 0o600 {
		t.Errorf("config permissions = %o", info.Mode().Perm())
	}
}

func TestEnrollFailureLeavesConfigAbsent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusUnauthorized)
		_, _ = writer.Write([]byte(`{"error":{"message":"invalid enrollment token"}}`))
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = "ws://127.0.0.1:3001"
	cfg.EnrollmentToken = "enr_1234567890"
	_, err := enrollTo(context.Background(), cfg, path, server.URL, server.Client())
	if err == nil || !strings.Contains(err.Error(), "invalid enrollment token") {
		t.Errorf("error = %v", err)
	}
	if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
		t.Fatal("configuration should not be written after failed enrollment")
	}
}

func TestEnrollRefusesToOverwriteExistingIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		called = true
		writer.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = "ws://127.0.0.1:3001"
	cfg.MachineID = "machine-existing"
	cfg.Credential = strings.Repeat("e", 48)
	cfg.EnrollmentToken = "enr_1234567890"
	_, err := enrollTo(context.Background(), cfg, path, server.URL, server.Client())
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "refusing to overwrite") {
		t.Fatalf("error = %v", err)
	}
	if called {
		t.Fatal("enrollment request must not be sent for an already enrolled agent")
	}
	if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
		t.Fatal("configuration should not be written when identity is preserved")
	}
}

func TestEnrollReplacePreservesIdentityAndConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	replacement := strings.Repeat("r", 48)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body, err := io.ReadAll(request.Body)
		if err != nil {
			t.Fatal(err)
		}
		var enrollmentRequest map[string]any
		if err := json.Unmarshal(body, &enrollmentRequest); err != nil {
			t.Fatal(err)
		}
		if enrollmentRequest["machineId"] != "machine-existing" {
			t.Errorf("machineId = %#v", enrollmentRequest["machineId"])
		}
		if enrollmentRequest["token"] != "enr_recovery_token" {
			t.Errorf("token = %#v", enrollmentRequest["token"])
		}
		writer.Header().Set("content-type", "application/json")
		_, _ = writer.Write([]byte(`{"machineId":"machine-existing","credential":"` + replacement + `","status":"online"}`))
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = "ws://127.0.0.1:3001"
	cfg.MachineID = "machine-existing"
	cfg.Credential = strings.Repeat("e", 48)
	cfg.EnrollmentToken = "enr_recovery_token"
	cfg.Intervals = map[string]int{"cpu": 15}
	cfg.MonitoredServices = []string{"nginx"}
	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	updated, err := enrollToWithOptions(context.Background(), cfg, path, server.URL, server.Client(), true)
	if err != nil {
		t.Fatal(err)
	}
	if updated.MachineID != "machine-existing" || updated.Credential != replacement {
		t.Fatalf("updated identity = %+v", updated)
	}
	if updated.EnrollmentToken != "" {
		t.Fatal("recovery token was retained")
	}
	if updated.Intervals["cpu"] != 15 || len(updated.MonitoredServices) != 1 || updated.MonitoredServices[0] != "nginx" || updated.LocalRestrictions == nil || !updated.LocalRestrictions.DisableRemoteManagement {
		t.Fatalf("configuration fields were not preserved: %+v", updated)
	}
	loaded, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.MachineID != "machine-existing" || loaded.Credential != replacement || loaded.ServerURL != cfg.ServerURL {
		t.Fatalf("persisted recovery config = %+v", loaded)
	}
}

func TestEnrollReplaceRejectsIdentityMismatchAndMissingIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agent.json")
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("content-type", "application/json")
		_, _ = writer.Write([]byte(`{"machineId":"machine-other","credential":"` + strings.Repeat("r", 48) + `","status":"online"}`))
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = "ws://127.0.0.1:3001"
	cfg.EnrollmentToken = "enr_recovery_token"
	if _, err := enrollToWithOptions(context.Background(), cfg, path, server.URL, server.Client(), true); err == nil || !strings.Contains(err.Error(), "existing enrolled configuration") {
		t.Fatalf("missing identity error = %v", err)
	}
	cfg.MachineID = "machine-existing"
	cfg.Credential = strings.Repeat("e", 48)
	if err := config.Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := enrollToWithOptions(context.Background(), cfg, path, server.URL, server.Client(), true); err == nil || !strings.Contains(err.Error(), "different machine identity") {
		t.Fatalf("mismatch error = %v", err)
	}
	loaded, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.MachineID != "machine-existing" || loaded.Credential != cfg.Credential {
		t.Fatalf("local identity was changed after mismatch: %+v", loaded)
	}
}

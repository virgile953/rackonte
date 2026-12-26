package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
)

func doctorConfig(t *testing.T, serverURL string, insecure bool) (string, config.Config) {
	t.Helper()
	credential := "mch_synthetic_credential_should_not_appear"
	token := "enr_synthetic_token_should_not_appear"
	cfg := config.Defaults()
	cfg.ServerURL = serverURL
	cfg.MachineID = "machine-doctor-test"
	cfg.Credential = credential
	cfg.EnrollmentToken = token
	cfg.AllowInsecureTLS = insecure
	cfg.DataDir = filepath.Join(t.TempDir(), "data")
	path := filepath.Join(t.TempDir(), "agent.json")
	if err := config.Save(path, cfg); err != nil {
		t.Fatal(err)
	}
	return path, cfg
}

func TestDoctorRedactsSecretsAndReportsReachableServer(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			w.Header().Set("content-type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	configPath, cfg := doctorConfig(t, server.URL, false)
	report := buildDoctorReport(context.Background(), configPath)
	if !report.ConfigValid || !report.Connectivity.Reachable || report.Connectivity.StatusCode != 200 {
		t.Fatalf("unexpected report: %+v", report)
	}
	if !report.Enrollment.Enrolled || !report.Enrollment.EnrollmentTokenPending {
		t.Fatalf("unexpected enrollment state: %+v", report.Enrollment)
	}
	if doctorExitCode(report) != 0 {
		t.Fatalf("exit code = %d", doctorExitCode(report))
	}
	var out strings.Builder
	code := runDoctor(configPath, false, &out)
	if code != 0 {
		t.Fatalf("runDoctor exit = %d", code)
	}
	human := out.String()
	out.Reset()
	code = runDoctor(configPath, true, &out)
	if code != 0 {
		t.Fatalf("runDoctor json exit = %d", code)
	}
	var decoded doctorReport
	if err := json.Unmarshal([]byte(out.String()), &decoded); err != nil {
		t.Fatalf("doctor JSON invalid: %v", err)
	}
	if !decoded.ConfigValid || !decoded.Connectivity.Reachable {
		t.Fatalf("decoded report = %+v", decoded)
	}
	combined := human + out.String()
	for _, secret := range []string{cfg.Credential, cfg.EnrollmentToken} {
		if strings.Contains(combined, secret) {
			t.Fatalf("doctor output leaked secret %q", secret)
		}
	}
	lowerHuman := strings.ToLower(human)
	for _, want := range []string{
		"config:", "connectivity", "collectors:", "executables:",
		"permissions:", "locations:", "docker", "tailscale", "iperf3",
	} {
		if !strings.Contains(lowerHuman, want) && !strings.Contains(out.String(), want) {
			t.Errorf("doctor output missing %q", want)
		}
	}
	// Collector summary should list all protocol keys with platform support.
	if len(report.Collectors) != 13 {
		t.Fatalf("collectors summary length = %d", len(report.Collectors))
	}
}

func TestDoctorReportsTLSTrustFailureAndExplicitInsecureOptIn(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()
	wsURL := "wss://" + strings.TrimPrefix(server.URL, "https://")

	strictConfig, _ := doctorConfig(t, wsURL, false)
	report := buildDoctorReport(context.Background(), strictConfig)
	if report.Connectivity.Reachable || !report.Connectivity.TLSError {
		t.Fatalf("expected TLS trust failure: %+v", report.Connectivity)
	}
	if doctorExitCode(report) != 2 {
		t.Fatalf("exit code = %d, want 2", doctorExitCode(report))
	}

	insecureConfig, _ := doctorConfig(t, wsURL, true)
	report = buildDoctorReport(context.Background(), insecureConfig)
	if !report.Connectivity.Reachable || !report.Connectivity.TLSVerificationDisabled {
		t.Fatalf("expected explicit insecure opt-in to connect: %+v", report.Connectivity)
	}
	if len(report.Warnings) == 0 {
		t.Fatal("expected insecure TLS warning")
	}
	if doctorExitCode(report) != 0 {
		t.Fatalf("exit code = %d", doctorExitCode(report))
	}
}

func TestDoctorInvalidConfigExitsNonzero(t *testing.T) {
	path, _ := doctorConfig(t, "https://monitoring.example.invalid", false)
	if code := run([]string{"--check-config", "--config", path}); code != 0 {
		t.Fatalf("expected valid config, got %d", code)
	}
	badPath := filepath.Join(t.TempDir(), "bad.json")
	report := buildDoctorReport(context.Background(), badPath)
	if report.ConfigValid {
		t.Fatal("missing config should be invalid")
	}
	if doctorExitCode(report) != 1 {
		t.Fatalf("exit code = %d, want 1", doctorExitCode(report))
	}
	var out strings.Builder
	if code := runDoctor(badPath, false, &out); code != 1 {
		t.Fatalf("runDoctor exit = %d", code)
	}
	if !strings.Contains(out.String(), "INVALID") {
		t.Fatalf("doctor should report invalid config: %s", out.String())
	}
}

func TestCollectorSummaryHonorsConfigAndPlatformSupport(t *testing.T) {
	cfg := config.Defaults()
	cfg.EnabledCollectors = []string{"cpu", "docker", "updates"}
	cfg.DockerEnabled = false
	summary := summarizeCollectors(cfg)
	byKey := map[string]doctorCollector{}
	for _, item := range summary {
		byKey[item.Key] = item
	}
	if byKey["cpu"].State != "enabled" || !byKey["cpu"].Enabled {
		t.Fatalf("cpu = %+v", byKey["cpu"])
	}
	if byKey["docker"].State != "disabled" || byKey["docker"].Enabled {
		t.Fatalf("docker should be selected but disabled by dockerEnabled: %+v", byKey["docker"])
	}
	if byKey["memory"].State != "disabled" || byKey["memory"].Enabled {
		t.Fatalf("memory should be disabled by config: %+v", byKey["memory"])
	}
}

func TestProbeConnectivityInvalidURL(t *testing.T) {
	cfg := config.Defaults()
	cfg.ServerURL = "ftp://example.invalid"
	result := probeConnectivity(context.Background(), cfg)
	if result.Reachable {
		t.Fatal("invalid scheme must not be reachable")
	}
}

package agent

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/speedtest"
)

func validSpeedtestPayload() map[string]any {
	return map[string]any{
		"testId":             "12345678-1234-4234-8234-123456789012",
		"mode":               "http",
		"latencyUrl":         "http://127.0.0.1:3001/speedtest/latency?test=t&token=a",
		"downloadUrl":        "http://127.0.0.1:3001/speedtest/download?test=t&token=a",
		"uploadUrl":          "http://127.0.0.1:3001/speedtest/upload?test=t&token=a",
		"latencyProbes":      float64(6),
		"downloadDurationMs": float64(6000),
		"uploadDurationMs":   float64(5000),
		"maxDownloadBytes":   float64(64 << 20),
		"maxUploadBytes":     float64(64 << 20),
		"totalTimeoutMs":     float64(30000),
		"target":             "Monitoring server",
	}
}

func validIperf3Payload() map[string]any {
	return map[string]any{
		"testId":          "12345678-1234-4234-8234-123456789012",
		"mode":            "iperf3",
		"targetHost":      "127.0.0.1",
		"targetPort":      float64(5200),
		"durationSeconds": float64(3),
		"latencyProbes":   float64(3),
		"totalTimeoutMs":  float64(30000),
		"target":          "Scaleway – Vitry · ping.online.net:5200",
	}
}

func fakeIperf3Binary(t *testing.T, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell fake iperf3 is only supported on Unix")
	}
	path := filepath.Join(t.TempDir(), "iperf3")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatalf("write fake iperf3: %v", err)
	}
	return path
}

func tcpTestPort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			_ = connection.Close()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-done
	})
	return listener.Addr().(*net.TCPAddr).Port
}

func TestParseSpeedtestPayload(t *testing.T) {
	parsed, err := parseSpeedtestPayload(validSpeedtestPayload())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if parsed.LatencyProbes != 6 || parsed.TotalTimeoutMs != 30000 {
		t.Fatalf("unexpected parsed payload: %+v", parsed)
	}

	invalidProbes := validSpeedtestPayload()
	invalidProbes["latencyProbes"] = float64(99)
	if _, err := parseSpeedtestPayload(invalidProbes); err == nil {
		t.Fatal("expected invalid probe count")
	}

	invalidScheme := validSpeedtestPayload()
	invalidScheme["downloadUrl"] = "ftp://example.com/file"
	if _, err := parseSpeedtestPayload(invalidScheme); err == nil {
		t.Fatal("expected invalid URL scheme")
	}

	unknownField := validSpeedtestPayload()
	unknownField["unexpected"] = true
	if _, err := parseSpeedtestPayload(unknownField); err == nil {
		t.Fatal("expected unknown field rejection")
	}

	shortID := validSpeedtestPayload()
	shortID["testId"] = "short"
	if _, err := parseSpeedtestPayload(shortID); err == nil {
		t.Fatal("expected invalid test id")
	}
}

func TestParseSpeedtestIperf3Payload(t *testing.T) {
	parsed, err := parseSpeedtestPayload(validIperf3Payload())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if parsed.Mode != "iperf3" || parsed.TargetHost != "127.0.0.1" || parsed.TargetPort != 5200 {
		t.Fatalf("unexpected parsed payload: %+v", parsed)
	}

	invalidHost := validIperf3Payload()
	invalidHost["targetHost"] = "bad host"
	if _, err := parseSpeedtestPayload(invalidHost); err == nil {
		t.Fatal("expected invalid target host")
	}

	invalidPort := validIperf3Payload()
	invalidPort["targetPort"] = float64(70000)
	if _, err := parseSpeedtestPayload(invalidPort); err == nil {
		t.Fatal("expected invalid target port")
	}

	shortDuration := validIperf3Payload()
	shortDuration["durationSeconds"] = float64(2)
	if _, err := parseSpeedtestPayload(shortDuration); err == nil {
		t.Fatal("expected invalid duration")
	}

	invalidMode := validIperf3Payload()
	invalidMode["mode"] = "ftp"
	if _, err := parseSpeedtestPayload(invalidMode); err == nil {
		t.Fatal("expected invalid mode")
	}

	legacy := validSpeedtestPayload()
	delete(legacy, "mode")
	parsedLegacy, err := parseSpeedtestPayload(legacy)
	if err != nil || parsedLegacy.Mode != "http" {
		t.Fatalf("legacy payload mode = %q (%v)", parsedLegacy.Mode, err)
	}
}

func TestRunSpeedtestCommandRejectsInvalidPayloadWithoutSession(t *testing.T) {
	runtime := New(config.Config{}, logging.New("error"))
	_, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload: map[string]any{"testId": "short"},
	})
	if err == nil {
		t.Fatal("expected payload validation error")
	}
}

func TestRunSpeedtestCommandCompletesAgainstLocalServer(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/latency", func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte("ok\n"))
	})
	mux.HandleFunc("/download", func(writer http.ResponseWriter, _ *http.Request) {
		chunk := make([]byte, 32*1024)
		deadline := time.Now().Add(1200 * time.Millisecond)
		for time.Now().Before(deadline) {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
			if flusher, ok := writer.(http.Flusher); ok {
				flusher.Flush()
			}
		}
	})
	mux.HandleFunc("/upload", func(writer http.ResponseWriter, request *http.Request) {
		_, _ = io.Copy(io.Discard, request.Body)
		writer.WriteHeader(http.StatusOK)
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	runtime := New(config.Config{}, logging.New("error"))
	payload := validSpeedtestPayload()
	payload["latencyUrl"] = server.URL + "/latency"
	payload["downloadUrl"] = server.URL + "/download"
	payload["uploadUrl"] = server.URL + "/upload"
	payload["downloadDurationMs"] = float64(1000)
	payload["uploadDurationMs"] = float64(1000)
	payload["maxDownloadBytes"] = float64(1 << 20)
	payload["maxUploadBytes"] = float64(1 << 20)
	started := time.Now()
	result, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload:  payload,
		Deadline: time.Now().Add(15 * time.Second).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result["status"] != "complete" {
		t.Fatalf("unexpected result: %#v", result)
	}
	if elapsed := time.Since(started); elapsed > 8*time.Second {
		t.Fatalf("speedtest took too long: %s", elapsed)
	}
}

func TestRunSpeedtestCommandRunsIperf3(t *testing.T) {
	port := tcpTestPort(t)
	runtime := New(config.Config{}, logging.New("error"))
	runtime.iperf3Path = fakeIperf3Binary(t, `printf '[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   0.00-3.00   sec  37.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
`)
	payload := validIperf3Payload()
	payload["targetPort"] = float64(port)
	result, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload:  payload,
		Deadline: time.Now().Add(20 * time.Second).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result["status"] != "complete" || result["mode"] != "iperf3" {
		t.Fatalf("unexpected result: %#v", result)
	}
	if result["downloadMbps"] == nil || result["uploadMbps"] == nil {
		t.Fatalf("missing metrics: %#v", result)
	}
}

func TestRunSpeedtestCommandReportsMissingIperf3(t *testing.T) {
	runtime := New(config.Config{}, logging.New("error"))
	runtime.iperf3Path = filepath.Join(t.TempDir(), "missing-iperf3")
	payload := validIperf3Payload()
	payload["targetPort"] = float64(tcpTestPort(t))
	_, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload:  payload,
		Deadline: time.Now().Add(20 * time.Second).UnixMilli(),
	})
	if err == nil {
		t.Fatal("expected missing iperf3 error")
	}
	if !strings.Contains(err.Error(), "iperf3") || !strings.Contains(err.Error(), "install") {
		t.Fatalf("unclear missing iperf3 error: %v", err)
	}
}

func TestCancelSpeedtestOnlyMatchesActiveID(t *testing.T) {
	runtime := New(config.Config{}, logging.New("error"))
	ctx, cancel := context.WithCancelCause(context.Background())
	defer cancel(nil)
	runtime.speedtestID = "test-1234"
	runtime.speedtestStop = cancel

	if runtime.cancelSpeedtest("other-test") {
		t.Fatal("unrelated test id must not cancel")
	}
	if ctx.Err() != nil {
		t.Fatal("context was cancelled by an unrelated id")
	}
	if !runtime.cancelSpeedtest("test-1234") {
		t.Fatal("expected matching test id to cancel")
	}
	if !errors.Is(context.Cause(ctx), speedtest.ErrCanceled) {
		t.Fatalf("unexpected cancel cause: %v", context.Cause(ctx))
	}
	if runtime.cancelSpeedtest("test-1234") {
		t.Fatal("second cancel call should not match after the run has ended")
	}
}

func TestRunSpeedtestCommandRejectsOverlapWhileCanceledRunUnwinds(t *testing.T) {
	runtime := New(config.Config{}, logging.New("error"))
	runtime.speedtestRun = true
	payload := validIperf3Payload()
	payload["targetPort"] = float64(tcpTestPort(t))
	_, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload:  payload,
		Deadline: time.Now().Add(20 * time.Second).UnixMilli(),
	})
	if err == nil || !strings.Contains(err.Error(), "already running") {
		t.Fatalf("expected overlap rejection, got %v", err)
	}
}

func validExternalSpeedtestPayload() map[string]any {
	port := float64(5200)
	return map[string]any{
		"testId":    "12345678-1234-4234-8234-123456789012",
		"mode":      "iperf3",
		"provider":  "external-iperf3",
		"transport": "tcp",
		"candidates": []any{
			map[string]any{
				"serverId":           "moji",
				"name":               "Moji",
				"host":               "iperf3.moji.fr",
				"transport":          "tcp",
				"ports":              []any{port, float64(5201)},
				"maxDurationSeconds": nil,
				"maxStreams":         nil,
				"maxBitrateMbps":     nil,
				"directions":         []any{"download", "upload"},
			},
		},
		"lastSuccessfulPorts":     map[string]any{"moji": float64(5201)},
		"portStrategy":            "sequential",
		"retry":                   map[string]any{"onBusy": true, "onRefused": true, "onTimeout": true, "maxPortAttempts": float64(3), "minDelayMs": float64(1), "maxDelayMs": float64(2)},
		"serverFallbackEnabled":   true,
		"maxServersAttempted":     float64(1),
		"selectionDeadlineMs":     float64(45000),
		"downloadDurationSeconds": float64(1),
		"uploadDurationSeconds":   float64(1),
		"warmupSeconds":           float64(0),
		"streams":                 float64(2),
		"reportingIntervalMs":     float64(500),
		"ipVersion":               "auto",
		"interfaceName":           "",
		"connectionTimeoutMs":     float64(1000),
		"direction":               "both",
		"latencyProbes":           float64(3),
		"totalTimeoutMs":          float64(30000),
		"maxTestBytes":            float64(0),
		"maxAggregateBitrateMbps": nil,
		"allowPrivateTargets":     false,
		"trustedPrivateCidrs":     []any{},
		"target":                  "Moji · iperf3.moji.fr:5200",
	}
}

func TestParseExternalSpeedtestPayload(t *testing.T) {
	parsed, err := parseSpeedtestPayload(validExternalSpeedtestPayload())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(parsed.Candidates) != 1 || len(parsed.Candidates[0].Ports) != 2 {
		t.Fatalf("candidates = %+v", parsed.Candidates)
	}
	if parsed.DownloadDurationSecs != 1 || parsed.Streams != 2 {
		t.Fatalf("parsed = %+v", parsed)
	}

	unknown := validExternalSpeedtestPayload()
	unknown["unexpected"] = true
	if _, err := parseSpeedtestPayload(unknown); err == nil {
		t.Fatal("expected unknown field rejection")
	}

	udp := validExternalSpeedtestPayload()
	udp["transport"] = "udp"
	for _, candidate := range udp["candidates"].([]any) {
		candidate.(map[string]any)["transport"] = "udp"
	}
	if _, err := parseSpeedtestPayload(udp); err == nil {
		t.Fatal("expected UDP without bitrate to fail")
	}

	invalidPort := validExternalSpeedtestPayload()
	invalidPort["candidates"].([]any)[0].(map[string]any)["ports"] = []any{float64(70000)}
	if _, err := parseSpeedtestPayload(invalidPort); err == nil {
		t.Fatal("expected invalid port to fail")
	}
}

func TestRunSpeedtestCommandRunsExternalFallback(t *testing.T) {
	busyPort := tcpTestPort(t)
	successPort := tcpTestPort(t)
	runtime := New(config.Config{}, logging.New("error"))
	runtime.iperf3Path = fakeIperf3Binary(t, `case " $* " in
  *" -p `+strconv.Itoa(busyPort)+` "*) echo "iperf3: error - the server is busy running a test. try again later" >&2; exit 1;;
esac
printf '[  5]   0.00-0.50   sec  6.25 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
printf '[  5]   0.00-1.00   sec  12.5 MBytes  105 Mbits/sec    0   1.00 MBytes\n'
`)
	payload := validExternalSpeedtestPayload()
	candidates := payload["candidates"].([]any)
	candidates[0].(map[string]any)["host"] = "127.0.0.1"
	candidates[0].(map[string]any)["ports"] = []any{float64(busyPort), float64(successPort)}
	payload["allowPrivateTargets"] = true
	payload["maxTestBytes"] = float64(0)
	result, err := runtime.runSpeedtestCommand(context.Background(), protocol.AgentCommand{
		Payload:  payload,
		Deadline: time.Now().Add(20 * time.Second).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result["status"] != "complete" {
		t.Fatalf("result = %#v", result)
	}
	if result["downloadPort"] != successPort {
		t.Fatalf("downloadPort = %#v", result["downloadPort"])
	}
	attempts, ok := result["attempts"].([]protocol.SpeedtestAttempt)
	if !ok || len(attempts) < 2 {
		t.Fatalf("attempts = %#v", result["attempts"])
	}
}

func TestRunSpeedtestProbeCommand(t *testing.T) {
	openPort := tcpTestPort(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closedPort := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	runtime := New(config.Config{}, logging.New("error"))
	result, err := runtime.runSpeedtestProbeCommand(context.Background(), protocol.AgentCommand{
		Payload: map[string]any{
			"serverId":  "test-server",
			"host":      "127.0.0.1",
			"ports":     []any{float64(openPort), float64(closedPort)},
			"timeoutMs": float64(500),
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if result["serverId"] != "test-server" {
		t.Fatalf("result = %#v", result)
	}
	results, ok := result["results"].([]map[string]any)
	if !ok || len(results) != 2 {
		t.Fatalf("results = %#v", result["results"])
	}
	if results[0]["connected"] != true {
		t.Fatalf("open port result = %#v", results[0])
	}
	if results[1]["connected"] != false {
		t.Fatalf("closed port result = %#v", results[1])
	}
	if results[1]["code"] != speedtest.CodeConnectionRefused {
		t.Fatalf("closed port code = %#v, want %s", results[1]["code"], speedtest.CodeConnectionRefused)
	}
}

func TestRunSpeedtestProbeCommandClassifiesDialFailures(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code string
	}{
		{"dns", &net.DNSError{Err: "no such host", Name: "bad.invalid", IsNotFound: true}, speedtest.CodeDNSFailure},
		{"invalid address", &net.AddrError{Err: "missing port in address", Addr: "bad"}, speedtest.CodeInvalidConfiguration},
		{"unreachable", errors.New("connectex: A socket operation was attempted to an unreachable host."), speedtest.CodeHostUnreachable},
		{"timeout", context.DeadlineExceeded, speedtest.CodeConnectionTimeout},
		{"refused", errors.New("connectex: No connection could be made because the target machine actively refused it."), speedtest.CodeConnectionRefused},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			previousDial := speedtestProbeDial
			t.Cleanup(func() { speedtestProbeDial = previousDial })
			speedtestProbeDial = func(context.Context, string, time.Duration) (net.Conn, error) {
				return nil, testCase.err
			}
			runtime := New(config.Config{}, logging.New("error"))
			result, err := runtime.runSpeedtestProbeCommand(context.Background(), protocol.AgentCommand{
				Payload: map[string]any{
					"serverId":  "test-server",
					"host":      "127.0.0.1",
					"ports":     []any{float64(5200)},
					"timeoutMs": float64(500),
				},
			})
			if err != nil {
				t.Fatalf("unexpected command error: %v", err)
			}
			results, ok := result["results"].([]map[string]any)
			if !ok || len(results) != 1 {
				t.Fatalf("results = %#v", result["results"])
			}
			if results[0]["code"] != testCase.code {
				t.Fatalf("code = %#v, want %q", results[0]["code"], testCase.code)
			}
		})
	}
}

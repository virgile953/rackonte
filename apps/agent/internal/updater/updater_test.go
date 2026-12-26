package updater

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
)

func tempPaths(t *testing.T) (Paths, config.Config) {
	t.Helper()
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	installDir := filepath.Join(root, "install")
	paths := Paths{
		ConfigPath:      filepath.Join(dataDir, "agent.json"),
		DataDir:         dataDir,
		InstallBinary:   filepath.Join(installDir, "monitoring-agent"),
		UpdateDir:       filepath.Join(dataDir, "updates"),
		UpdateRequest:   filepath.Join(dataDir, "state", "update-request.json"),
		UpdateState:     filepath.Join(dataDir, "state", "update-state.json"),
		UninstallMarker: filepath.Join(dataDir, "uninstall-request"),
		HelperService:   "RackonteAgentUpdater",
		AgentService:    "RackonteAgent",
	}
	cfg := config.Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-test"
	cfg.Credential = strings.Repeat("c", 40)
	cfg.DataDir = dataDir
	if err := os.MkdirAll(installDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := config.Save(paths.ConfigPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(paths.InstallBinary, []byte("binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	return paths, cfg
}

func writeMarker(t *testing.T, path string, marker UninstallMarker) {
	t.Helper()
	payload, err := json.Marshal(marker)
	if err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(path, append(payload, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestParseUninstallMarker(t *testing.T) {
	raw := []byte(`{"requestId":"req-1","requestedBy":"user-1","requestedAt":1700000000000}`)
	marker, err := ParseUninstallMarker(raw)
	if err != nil {
		t.Fatal(err)
	}
	if marker.RequestID != "req-1" || marker.RequestedBy != "user-1" || marker.RequestedAt != 1700000000000 {
		t.Fatalf("marker = %+v", marker)
	}
	invalid := []string{
		`{}`,
		`{"requestId":"req","requestedBy":"user","requestedAt":0}`,
		`{"requestId":"req","requestedBy":"user","requestedAt":1,"path":"C:\\evil"}`,
		`{"requestId":"req","requestedBy":"user","requestedAt":1} trailing`,
		`not json`,
	}
	for _, raw := range invalid {
		if _, err := ParseUninstallMarker([]byte(raw)); err == nil {
			t.Errorf("expected marker rejection for %s", raw)
		}
	}
	if _, err := ParseUninstallMarker([]byte(`{"requestId":"` + strings.Repeat("a", MaxMarkerBytes) + `"}`)); err == nil {
		t.Fatal("expected oversized marker rejection")
	}
}

func TestPathsValidateRequiresFixedBasenames(t *testing.T) {
	paths := tempPathsForValidation()
	if err := paths.Validate(); err != nil {
		t.Fatal(err)
	}
	paths.UninstallMarker = filepath.Join(filepath.Dir(paths.UninstallMarker), "other")
	if err := paths.Validate(); err == nil {
		t.Fatal("expected unexpected marker basename rejection")
	}
	paths = tempPathsForValidation()
	paths.UpdateRequest = filepath.Join(filepath.Dir(paths.UpdateRequest), "evil.json")
	if err := paths.Validate(); err == nil {
		t.Fatal("expected unexpected update request basename rejection")
	}
}

func tempPathsForValidation() Paths {
	root := filepath.Join(os.TempDir(), "rackonte-agent-validation")
	executableName := "monitoring-agent"
	if runtime.GOOS == "windows" {
		executableName += ".exe"
	}
	return Paths{
		ConfigPath:      filepath.Join(root, "config", "agent.json"),
		DataDir:         filepath.Join(root, "data"),
		InstallBinary:   filepath.Join(root, "install", executableName),
		UpdateDir:       filepath.Join(root, "data", "updates"),
		UpdateRequest:   filepath.Join(root, "data", "state", "update-request.json"),
		UpdateState:     filepath.Join(root, "data", "state", "update-state.json"),
		UninstallMarker: filepath.Join(root, "data", "uninstall-request"),
		HelperService:   "RackonteAgentUpdater",
		AgentService:    "RackonteAgent",
	}
}

type recordedOps struct {
	mu     sync.Mutex
	events []string
	ops    Operations
}

func (r *recordedOps) record(event string) {
	r.mu.Lock()
	r.events = append(r.events, event)
	r.mu.Unlock()
}

func (r *recordedOps) snapshot() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string{}, r.events...)
}

func TestProcessUninstallCleansProtectedStateWithFixedPaths(t *testing.T) {
	paths, _ := tempPaths(t)
	marker := UninstallMarker{RequestID: "req-1", RequestedBy: "user-1", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	record := &recordedOps{}
	record.ops = Operations{
		ServiceExists: func(name string) bool {
			record.record("exists:" + name)
			return name == paths.AgentService
		},
		StopService: func(name string, timeout time.Duration) error {
			record.record("stop:" + name)
			if name != paths.AgentService {
				return errors.New("helper must not stop itself")
			}
			return nil
		},
		DeleteService: func(name string) error {
			record.record("delete:" + name)
			return nil
		},
		RemoveEventLog: func(source string) error {
			record.record("eventlog:" + source)
			return nil
		},
		RemoveFile: func(path string) error {
			record.record("removefile:" + path)
			return os.Remove(path)
		},
		RemoveDir: func(path string) error {
			record.record("removedir:" + path)
			return os.RemoveAll(path)
		},
		LoadConfig: config.Load,
	}
	if err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), record.ops); err != nil {
		t.Fatalf("ProcessUninstall: %v", err)
	}
	events := record.snapshot()
	joined := strings.Join(events, "\n")
	for _, want := range []string{
		"stop:" + paths.AgentService,
		"delete:" + paths.AgentService,
		"eventlog:RackonteAgent",
		"removedir:" + paths.DataDir,
		"removefile:" + paths.InstallBinary,
		"delete:" + paths.HelperService,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing operation %q in %v", want, events)
		}
	}
	// Helper service deletion must happen last and self-stop must never occur.
	if events[len(events)-1] != "delete:"+paths.HelperService {
		t.Fatalf("helper deletion must be last: %v", events)
	}
	if strings.Contains(joined, "stop:"+paths.HelperService) {
		t.Fatalf("helper must not stop itself: %v", events)
	}
	if _, err := os.Stat(paths.UninstallMarker); !os.IsNotExist(err) {
		t.Fatalf("marker should be removed: %v", err)
	}
	if _, err := os.Stat(paths.InstallBinary); !os.IsNotExist(err) {
		t.Fatalf("binary should be removed: %v", err)
	}
	if _, err := os.Stat(paths.DataDir); !os.IsNotExist(err) {
		t.Fatalf("data dir should be removed: %v", err)
	}
}

func TestProcessUninstallHonorsDisableRemoteManagement(t *testing.T) {
	paths, cfg := tempPaths(t)
	cfg.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	if err := config.Save(paths.ConfigPath, cfg); err != nil {
		t.Fatal(err)
	}
	marker := UninstallMarker{RequestID: "req-2", RequestedBy: "user-2", RequestedAt: 1700000000001}
	writeMarker(t, paths.UninstallMarker, marker)
	called := false
	ops := Operations{
		ServiceExists:  func(string) bool { called = true; return true },
		StopService:    func(string, time.Duration) error { called = true; return nil },
		DeleteService:  func(string) error { called = true; return nil },
		RemoveEventLog: func(string) error { called = true; return nil },
		RemoveFile:     func(string) error { called = true; return nil },
		RemoveDir:      func(string) error { called = true; return nil },
	}
	err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops)
	if !errors.Is(err, ErrRemoteManagementDisabled) {
		t.Fatalf("expected ErrRemoteManagementDisabled, got %v", err)
	}
	if called {
		t.Fatal("destructive operations must not run when remote management is disabled")
	}
	if _, err := os.Stat(paths.ConfigPath); err != nil {
		t.Fatalf("config should remain: %v", err)
	}
}

func TestServiceRejectsInvalidMarkerWithoutDestructiveActions(t *testing.T) {
	paths, _ := tempPaths(t)
	invalidPath := paths.UninstallMarker
	if err := os.MkdirAll(filepath.Dir(invalidPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(invalidPath, []byte(`{"requestId":"x","requestedBy":"y","requestedAt":1,"command":"whoami"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	called := false
	service := &Service{
		Paths:  paths,
		Logger: logging.New("error"),
		Ops: Operations{
			ServiceExists: func(string) bool { called = true; return true },
			StopService:   func(string, time.Duration) error { called = true; return nil },
			DeleteService: func(string) error { called = true; return nil },
			RemoveFile: func(path string) error {
				// Only the invalid marker cleanup is permitted.
				if path != paths.UninstallMarker {
					called = true
				}
				return os.Remove(path)
			},
			RemoveDir: func(string) error { called = true; return nil },
		},
		PollInterval: 10 * time.Millisecond,
	}
	handled, err := service.processOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if handled || called {
		t.Fatalf("invalid marker should not trigger destructive actions (handled=%v called=%v)", handled, called)
	}
	if _, err := os.Stat(invalidPath); !os.IsNotExist(err) {
		t.Fatalf("invalid marker should be discarded: %v", err)
	}
}

func TestServiceUninstallMarkerExitsLoop(t *testing.T) {
	paths, _ := tempPaths(t)
	writeMarker(t, paths.UninstallMarker, UninstallMarker{RequestID: "req-3", RequestedBy: "user-3", RequestedAt: 1700000000002})
	events := &recordedOps{}
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService: func(name string, _ time.Duration) error {
			events.record("stop:" + name)
			return nil
		},
		DeleteService: func(name string) error {
			events.record("delete:" + name)
			return nil
		},
		RemoveEventLog: func(string) error { return nil },
		RemoveFile: func(path string) error {
			_ = os.Remove(path)
			return nil
		},
		RemoveDir: func(path string) error {
			return os.RemoveAll(path)
		},
		LoadConfig: config.Load,
	}
	service := &Service{
		Paths:          paths,
		Logger:         logging.New("error"),
		Ops:            ops,
		PollInterval:   10 * time.Millisecond,
		UninstallDelay: 0,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := service.Run(ctx); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(events.snapshot()) == 0 {
		t.Fatal("expected service operations")
	}
}

func TestServiceProcessesUpdateRequestThroughHandler(t *testing.T) {
	paths, _ := tempPaths(t)
	if err := os.MkdirAll(filepath.Dir(paths.UpdateRequest), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(paths.UpdateRequest, []byte(`{"requestId":"update-1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var seenPath string
	service := &Service{
		Paths:  paths,
		Logger: logging.New("error"),
		Ops: Operations{
			ServiceExists: func(string) bool { return false },
		},
		PollInterval: 5 * time.Millisecond,
		UpdateHandler: func(ctx context.Context, got Paths, logger *logging.Logger) error {
			seenPath = got.UpdateRequest
			return os.Remove(got.UpdateRequest)
		},
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if seenPath != paths.UpdateRequest {
		t.Fatalf("update handler saw %q, want %q", seenPath, paths.UpdateRequest)
	}
	if _, err := os.Stat(paths.UpdateRequest); !os.IsNotExist(err) {
		t.Fatalf("update request should be consumed by handler: %v", err)
	}
}

func TestPolicyCheckFailsClosedOnMissingOrUnreadableConfig(t *testing.T) {
	paths, _ := tempPaths(t)
	if err := os.Remove(paths.ConfigPath); err != nil {
		t.Fatal(err)
	}
	err := CheckUninstallPolicy(paths, Operations{LoadConfig: func(string) (config.Config, error) {
		return config.Config{}, os.ErrNotExist
	}})
	if !errors.Is(err, ErrConfigUnverifiable) {
		t.Fatalf("missing config must fail closed with ErrConfigUnverifiable, got %v", err)
	}
	if err := writePlatformFile(paths.ConfigPath, []byte("not-json"), 0o600); err != nil {
		t.Fatal(err)
	}
	err = CheckUninstallPolicy(paths, Operations{LoadConfig: func(string) (config.Config, error) {
		return config.Config{}, errors.New("corrupt")
	}})
	if !errors.Is(err, ErrConfigUnverifiable) {
		t.Fatalf("expected unverifiable config error, got %v", err)
	}
}

func TestHelperOperationalUnavailableOnNonWindows(t *testing.T) {
	if os.PathSeparator == '\\' {
		t.Skip("non-Windows behavior")
	}
	if HelperInstalled() {
		t.Fatal("helper must not be considered installed on non-Windows")
	}
	if ok, detail := HelperOperational(); ok || detail == "" {
		t.Fatalf("expected false detail, got %v %q", ok, detail)
	}
	if err := RunHelperWindowsService(nil); err == nil {
		t.Fatal("expected unsupported error on non-Windows")
	}
}

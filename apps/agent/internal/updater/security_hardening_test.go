package updater

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

func TestStrictSchemasRejectDuplicateAndCaseVariantJSONKeys(t *testing.T) {
	checksum := strings.Repeat("a", 64)
	duplicateRequest := `{"requestId":"update-request-0001","version":"0.9.0","version":"0.9.1","platform":"windows","arch":"amd64","checksum":"` + checksum + `"}`
	if _, err := ParseUpdateRequest([]byte(duplicateRequest)); err == nil {
		t.Fatal("duplicate update request version key was accepted")
	}
	caseVariantRequest := `{"requestId":"update-request-0001","Version":"0.9.0","platform":"windows","arch":"amd64","checksum":"` + checksum + `"}`
	if _, err := ParseUpdateRequest([]byte(caseVariantRequest)); err == nil {
		t.Fatal("non-canonical case-variant update request key was accepted")
	}
	duplicateMarker := `{"requestId":"req-1","requestedBy":"user-1","requestedBy":"attacker","requestedAt":1700000000000}`
	if _, err := ParseUninstallMarker([]byte(duplicateMarker)); err == nil {
		t.Fatal("duplicate uninstall marker key was accepted")
	}
	paths, _ := updateTestPaths(t)
	duplicateState := `{"schemaVersion":1,"requestId":"update-request-0001","state":"failed","state":"completed","version":"0.9.0","updatedAt":1}`
	if err := writePlatformFile(paths.UpdateState, []byte(duplicateState), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadUpdateState(paths); err == nil {
		t.Fatal("duplicate durable update state key was accepted")
	}
}

func TestParseServiceCommandLineAndHelperServiceValidation(t *testing.T) {
	executable, args := parseServiceCommandLine(`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" updater`)
	if executable != `C:\Program Files\Rackonte\Agent\monitoring-agent.exe` {
		t.Fatalf("executable = %q", executable)
	}
	if len(args) != 3 || args[0] != "--config" || args[1] != `C:\ProgramData\Rackonte\Agent\agent.json` || args[2] != "updater" {
		t.Fatalf("args = %#v", args)
	}
	escapedExecutable, escapedArgs := parseServiceCommandLine(`"C:\dir\a\"b.exe" "arg word"`)
	if escapedExecutable != `C:\dir\a"b.exe` || len(escapedArgs) != 1 || escapedArgs[0] != `arg word` {
		t.Fatalf("escaped parse = %q %#v", escapedExecutable, escapedArgs)
	}
	if parseServiceExecutable(`C:\Rackonte\monitoring-agent.exe --config C:\agent.json updater`) != `C:\Rackonte\monitoring-agent.exe` {
		t.Fatal("unquoted executable parse failed")
	}
	if parseServiceExecutable("") != "" {
		t.Fatal("empty command line should yield empty executable")
	}

	expected := `C:\Program Files\Rackonte\Agent\monitoring-agent.exe`
	valid := `"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" updater`
	configPath, err := validateHelperServiceCommand(valid, expected)
	if err != nil {
		t.Fatalf("valid helper service command rejected: %v", err)
	}
	if configPath != `C:\ProgramData\Rackonte\Agent\agent.json` {
		t.Fatalf("config path = %q", configPath)
	}
	validEquals := `"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" updater --config=C:/ProgramData/Rackonte/Agent/agent.json`
	if _, err := validateHelperServiceCommand(validEquals, expected); err != nil {
		t.Fatalf("valid --config= helper command rejected: %v", err)
	}
	invalid := []string{
		`"C:\Temp\evil.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" updater`,
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json"`,
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" updater`,
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config relative\agent.json updater`,
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" updater cmd.exe`,
		`"C:\Program Files\Rackonte\Agent\monitoring-agent.exe" --config "C:\ProgramData\Rackonte\Agent\agent.json" updater updater`,
	}
	for _, command := range invalid {
		if _, err := validateHelperServiceCommand(command, expected); err == nil {
			t.Errorf("invalid helper service command was accepted: %s", command)
		}
	}
}

func TestHelperManagedBackupPathsStayOutsideAgentWritableStaging(t *testing.T) {
	paths, _ := updateTestPaths(t)
	if err := ValidateUpdatePaths(paths); err != nil {
		t.Fatalf("ValidateUpdatePaths: %v", err)
	}
	stateDir := filepath.Clean(HelperStateDir(paths))
	if !strings.HasPrefix(filepath.Clean(BackupArtifactPath(paths)), stateDir+string(filepath.Separator)) {
		t.Fatalf("backup artifact %q is not under helper state dir %q", BackupArtifactPath(paths), stateDir)
	}
	if !strings.HasPrefix(filepath.Clean(VerifiedStagedPath(paths)), stateDir+string(filepath.Separator)) {
		t.Fatalf("verified staged artifact %q is not under helper state dir %q", VerifiedStagedPath(paths), stateDir)
	}
	if strings.HasPrefix(filepath.Clean(BackupArtifactPath(paths)), filepath.Clean(paths.UpdateDir)+string(filepath.Separator)) {
		t.Fatal("helper backup must not be inside the agent-writable update directory")
	}
	if err := os.Symlink(t.TempDir(), HelperStateDir(paths)); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := ValidateProtectedHelperPaths(paths); err == nil {
		t.Fatal("symlinked helper state directory was accepted")
	}
}

func TestSnapshotVerifiedStagedArtifactPreventsSwapBeforeReplace(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-snapshot",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	ops := host.ops()
	originalReplace := ops.ReplaceBinary
	var replacementPath string
	ops.ReplaceBinary = func(targetPath, replacement string) error {
		replacementPath = replacement
		// Simulate a lower-privileged agent swapping the staging file after
		// verification but before the helper replaces the installed binary.
		if err := writePlatformFile(StagedArtifactPath(paths), []byte("evil-tampered"), 0o755); err != nil {
			return err
		}
		return originalReplace(targetPath, replacement)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), ops); err != nil {
		t.Fatalf("HandleUpdateRequestWithOps: %v", err)
	}
	helperState := filepath.Clean(HelperStateDir(paths))
	if !strings.HasPrefix(filepath.Clean(replacementPath), helperState+string(filepath.Separator)) {
		t.Fatalf("replacement did not use helper-protected snapshot: %q", replacementPath)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("installed = %q", got)
	}
	if state := loadState(t, paths); state.State != StateAwaitingConfirmation {
		t.Fatalf("state = %q", state.State)
	}
}

func TestAutomaticRollbackRejectsTamperedBackup(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-tamper-auto",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	ops := host.ops()
	tampered := false
	ops.VerifyLocal = func(_ context.Context, binaryPath, version string) error {
		if !tampered && version == "0.9.0" {
			tampered = true
			if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.9.0"), 0o755); err != nil {
				return err
			}
		}
		return errors.New("simulated local health failure")
	}
	err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), ops)
	if err == nil || !strings.Contains(err.Error(), "rollback aborted") {
		t.Fatalf("expected rollback abort error, got %v", err)
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "integrity") {
		t.Fatalf("state = %+v", state)
	}
	if host.replaceCalls != 1 {
		t.Fatalf("tampered backup was applied: replaceCalls=%d", host.replaceCalls)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("unexpected installed binary %q", got)
	}
}

func TestExplicitRollbackRejectsTamperedRetainedBackup(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	newRelease := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	updateRequest := UpdateRequest{
		RequestID: "update-request-tamper-base",
		Version:   newRelease.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  newRelease.checksum,
	}
	stageUpdate(t, paths, key, newRelease, updateRequest)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if err := ConfirmAfterServerHandshake(paths, "0.9.0"); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.9.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	rollback := UpdateRequest{
		RequestID:       "update-request-tamper-explicit",
		Version:         oldRelease.version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        oldRelease.checksum,
		Operation:       OperationRollback,
		RollbackVersion: "0.9.0",
	}
	stageUpdate(t, paths, key, oldRelease, rollback)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected tampered retained backup rejection")
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "backup") {
		t.Fatalf("state = %+v", state)
	}
	if host.replaceCalls != 1 {
		t.Fatalf("tampered backup replaced binary: replaceCalls=%d", host.replaceCalls)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("installed = %q", got)
	}
}

func TestInterruptedRecoverySurfacesServiceStartAndVerifyFailures(t *testing.T) {
	for _, mode := range []string{"start", "verify"} {
		t.Run(mode, func(t *testing.T) {
			paths, _ := updateTestPaths(t)
			host := newFakeUpdateHost()
			host.running = true
			target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
			oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
			if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.8.0"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := saveBackupMetadata(paths, BackupMetadata{
				SchemaVersion: 1, Version: "0.8.0", Checksum: oldRelease.checksum, SizeBytes: 5, SavedAt: 1, RequestID: "update-request-recovery-fail",
			}); err != nil {
				t.Fatal(err)
			}
			if err := SaveUpdateState(paths, UpdateState{
				SchemaVersion:   1,
				RequestID:       "update-request-recovery-fail",
				Operation:       OperationUpdate,
				State:           StateInstalling,
				Version:         "0.9.0",
				Checksum:        target.checksum,
				PreviousVersion: "0.8.0",
				UpdatedAt:       1,
			}); err != nil {
				t.Fatal(err)
			}
			ops := host.ops()
			if mode == "start" {
				host.mu.Lock()
				host.failStart = true
				host.mu.Unlock()
			} else {
				ops.VerifyLocal = func(context.Context, string, string) error {
					return errors.New("simulated local verification failure")
				}
			}
			err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), ops)
			if err == nil {
				t.Fatalf("%s failure was not surfaced", mode)
			}
			state := loadState(t, paths)
			if state.State != StateFailed {
				t.Fatalf("%s failure state = %q, want failed (detail=%q)", mode, state.State, state.Detail)
			}
			wantDetail := "agent service failed to start"
			if mode == "verify" {
				wantDetail = "failed local verification"
			}
			if !strings.Contains(state.Detail, wantDetail) {
				t.Fatalf("state detail %q does not surface %s failure", state.Detail, mode)
			}
		})
	}
}

func TestInterruptedRecoveryRejectsUnverifiedBackup(t *testing.T) {
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.9.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := saveBackupMetadata(paths, BackupMetadata{
		SchemaVersion: 1, Version: "0.8.0", Checksum: oldRelease.checksum, SizeBytes: 5, SavedAt: 1, RequestID: "update-request-crash-tamper",
	}); err != nil {
		t.Fatal(err)
	}
	if err := SaveUpdateState(paths, UpdateState{
		SchemaVersion:   1,
		RequestID:       "update-request-crash-tamper",
		Operation:       OperationUpdate,
		State:           StateInstalling,
		Version:         "0.9.0",
		Checksum:        target.checksum,
		PreviousVersion: "0.8.0",
		UpdatedAt:       1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected interrupted recovery with tampered backup to fail")
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "integrity") {
		t.Fatalf("state = %+v", state)
	}
	if host.replaceCalls != 0 {
		t.Fatalf("tampered backup replaced binary: replaceCalls=%d", host.replaceCalls)
	}
}

func TestAwaitingConfirmationTimesOutWithoutRollback(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-confirm-timeout",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if state := loadState(t, paths); state.State != StateAwaitingConfirmation {
		t.Fatalf("state = %q", state.State)
	}
	host.mu.Lock()
	host.now = host.now.Add(DefaultConfirmationTimeout + time.Minute)
	host.mu.Unlock()
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "confirmation timed out") {
		t.Fatalf("timed out state = %+v", state)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("timeout must not roll back installed version, got %q", got)
	}
	if host.replaceCalls != 1 {
		t.Fatalf("timeout performed rollback replacement: replaceCalls=%d", host.replaceCalls)
	}
	if _, err := os.Stat(BackupArtifactPath(paths)); err != nil {
		t.Fatalf("backup must remain for explicit rollback: %v", err)
	}
	if _, err := os.Stat(StagedArtifactPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staging should be cleaned after confirmation timeout: %v", err)
	}
	if IsActiveState(state.State) {
		t.Fatal("timed out state must unblock future updates")
	}
}

func TestProcessUninstallKeepsMarkerForRetryOnFailure(t *testing.T) {
	paths, _ := tempPaths(t)
	marker := UninstallMarker{RequestID: "req-retry", RequestedBy: "user-retry", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	failStop := true
	stopped := false
	records := 0
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService: func(string, time.Duration) error {
			if failStop {
				return errors.New("simulated stop timeout")
			}
			stopped = true
			return nil
		},
		DeleteService:  func(string) error { records++; return nil },
		RemoveEventLog: func(string) error { records++; return nil },
		RemoveFile: func(path string) error {
			records++
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
			return nil
		},
		RemoveDir: func(path string) error {
			records++
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops); err == nil {
		t.Fatal("expected uninstall failure while stop fails")
	}
	if _, err := os.Stat(paths.UninstallMarker); err != nil {
		t.Fatalf("marker must be retained for retry: %v", err)
	}
	if records != 0 || stopped {
		t.Fatalf("failed stop must not perform destructive steps (records=%d stopped=%v)", records, stopped)
	}
	failStop = false
	if err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops); err != nil {
		t.Fatalf("retry uninstall: %v", err)
	}
	if _, err := os.Stat(paths.UninstallMarker); !os.IsNotExist(err) {
		t.Fatalf("marker should be removed after successful retry: %v", err)
	}
	if _, err := os.Stat(paths.InstallBinary); !os.IsNotExist(err) {
		t.Fatalf("binary should be removed after retry: %v", err)
	}
}

func TestCleanupRemoteUninstallRemovesBinaryAndHelperServiceLast(t *testing.T) {
	paths, _ := updateTestPaths(t)
	marker := UninstallMarker{RequestID: "req-cleanup", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("previous"), 0o755); err != nil {
		t.Fatal(err)
	}
	var events []string
	record := func(event string) { events = append(events, event) }
	ops := Operations{
		ServiceExists: func(name string) bool {
			record("exists:" + name)
			return name == paths.AgentService
		},
		StopService: func(name string, _ time.Duration) error {
			record("stop:" + name)
			return nil
		},
		DeleteService: func(name string) error {
			record("delete:" + name)
			return nil
		},
		RemoveEventLog: func(string) error {
			record("eventlog")
			return nil
		},
		RemoveFile: func(path string) error {
			record("removefile:" + path)
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
			return nil
		},
		RemoveDir: func(path string) error {
			record("removedir:" + path)
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := cleanupRemoteUninstall(paths, marker, ops); err != nil {
		t.Fatalf("cleanupRemoteUninstall: %v", err)
	}
	if _, err := os.Stat(paths.InstallBinary); !os.IsNotExist(err) {
		t.Fatalf("installed binary was not removed immediately: %v", err)
	}
	if _, err := os.Stat(paths.DataDir); !os.IsNotExist(err) {
		t.Fatalf("data directory was not purged: %v", err)
	}
	if _, err := os.Stat(paths.UninstallMarker); !os.IsNotExist(err) {
		t.Fatalf("marker was not removed: %v", err)
	}
	joined := strings.Join(events, "\n")
	for _, want := range []string{
		"stop:" + paths.AgentService,
		"delete:" + paths.AgentService,
		"delete:" + paths.HelperService,
		"removedir:" + filepath.Dir(paths.InstallBinary),
		"removedir:" + paths.DataDir,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing operation %q in %v", want, events)
		}
	}
	helperDelete := strings.Index(joined, "delete:"+paths.HelperService)
	installDirRemove := strings.Index(joined, "removedir:"+filepath.Dir(paths.InstallBinary))
	dataPurge := strings.Index(joined, "removedir:"+paths.DataDir)
	if helperDelete < 0 || installDirRemove < 0 || dataPurge < 0 ||
		helperDelete > installDirRemove || installDirRemove > dataPurge {
		t.Fatalf("service/install-dir deletion must precede data/marker purge: %v", events)
	}
}

func TestCleanupRemoteUninstallKeepsMarkerOnStopFailure(t *testing.T) {
	paths, _ := updateTestPaths(t)
	marker := UninstallMarker{RequestID: "req-cleanup-fail", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	deletedService := false
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService: func(string, time.Duration) error {
			return errors.New("simulated stop timeout")
		},
		DeleteService: func(string) error {
			deletedService = true
			return nil
		},
		RemoveEventLog: func(string) error { return nil },
		RemoveFile:     removeFixedFile,
		RemoveDir:      safeRemoveAll,
		LoadConfig:     loadLocalConfig,
	}
	err := cleanupRemoteUninstall(paths, marker, ops)
	if err == nil || !strings.Contains(err.Error(), "stop agent service") {
		t.Fatalf("expected stop failure, got %v", err)
	}
	if deletedService {
		t.Fatal("service deletion ran after stop failure")
	}
	if _, err := os.Stat(paths.UninstallMarker); err != nil {
		t.Fatalf("marker must remain for retry: %v", err)
	}
	if _, err := os.Stat(paths.InstallBinary); err != nil {
		t.Fatalf("binary must remain for retry: %v", err)
	}
}

func TestCleanupRemoteUninstallPurgeFailureOccursAfterIrreversibleDeletion(t *testing.T) {
	paths, _ := updateTestPaths(t)
	marker := UninstallMarker{RequestID: "req-cleanup-purge", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	helperDeleted := false
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService:   func(string, time.Duration) error { return nil },
		DeleteService: func(name string) error {
			if name == paths.HelperService {
				helperDeleted = true
			}
			return nil
		},
		RemoveEventLog: func(string) error { return nil },
		RemoveFile:     removeFixedFile,
		RemoveDir: func(path string) error {
			if path == paths.DataDir {
				return errors.New("simulated purge obstruction")
			}
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := cleanupRemoteUninstall(paths, marker, ops); err == nil {
		t.Fatal("expected purge failure")
	}
	if !helperDeleted {
		t.Fatal("helper service must be deleted before final data/marker purge")
	}
	if _, err := os.Stat(paths.InstallBinary); !os.IsNotExist(err) {
		t.Fatalf("binary must be removed before final purge: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(paths.InstallBinary)); !os.IsNotExist(err) {
		t.Fatalf("install dir must be removed before final purge: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.UninstallMarker, 4096); err != nil {
		t.Fatalf("marker must be restored after final purge failure for retry: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.ConfigPath, 1<<20); err != nil {
		t.Fatalf("config must be restored after final purge failure for retry: %v", err)
	}
	if err := CheckUninstallPolicy(paths, Operations{LoadConfig: loadLocalConfig}); err != nil {
		t.Fatalf("restored policy config must verify for retry: %v", err)
	}
}

func TestCleanupRemoteUninstallPreservesMarkerOnHelperDeletionOrInstallDirFailure(t *testing.T) {
	for _, mode := range []string{"helper-delete", "install-dir"} {
		t.Run(mode, func(t *testing.T) {
			paths, _ := updateTestPaths(t)
			marker := UninstallMarker{RequestID: "req-cleanup-" + mode, RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
			writeMarker(t, paths.UninstallMarker, marker)
			purged := false
			ops := Operations{
				ServiceExists: func(string) bool { return true },
				StopService:   func(string, time.Duration) error { return nil },
				DeleteService: func(name string) error {
					if mode == "helper-delete" && name == paths.HelperService {
						return errors.New("simulated helper service delete failure")
					}
					return nil
				},
				RemoveEventLog: func(string) error { return nil },
				RemoveFile:     removeFixedFile,
				RemoveDir: func(path string) error {
					if mode == "install-dir" && path == filepath.Dir(paths.InstallBinary) {
						return errors.New("simulated install dir removal failure")
					}
					if path == paths.DataDir {
						purged = true
					}
					return safeRemoveAll(path)
				},
				LoadConfig: loadLocalConfig,
			}
			if err := cleanupRemoteUninstall(paths, marker, ops); err == nil {
				t.Fatal("expected failure")
			}
			if purged {
				t.Fatal("data/marker purge must not run after a pre-purge failure")
			}
			if _, err := platform.ReadProtectedFile(paths.UninstallMarker, 4096); err != nil {
				t.Fatalf("marker must remain for retry: %v", err)
			}
			if _, err := platform.ReadProtectedFile(paths.ConfigPath, 1<<20); err != nil {
				t.Fatalf("config must remain for retry: %v", err)
			}
			if _, err := os.Stat(paths.InstallBinary); !os.IsNotExist(err) {
				t.Fatalf("binary removal should have happened before these failures: %v", err)
			}
		})
	}
}

func TestCleanupRemoteUninstallRemovesCustomConfigOutsideDataDir(t *testing.T) {
	paths, _ := updateTestPaths(t)
	customRoot := filepath.Join(t.TempDir(), "custom config")
	if err := platform.SecureMkdirAll(customRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	paths.ConfigPath = filepath.Join(customRoot, "agent.json")
	cfgJSON := `{"serverUrl":"wss://agents.example.test","machineId":"machine-test","credential":"` + strings.Repeat("c", 40) + `","dataDir":"` + strings.ReplaceAll(paths.DataDir, `\`, `\\`) + `","bufferLimit":720,"logLevel":"error"}`
	if err := platform.SecureWriteFileAtomic(paths.ConfigPath, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := UninstallMarker{RequestID: "req-cleanup-custom-config", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	ops := Operations{
		ServiceExists:  func(string) bool { return true },
		StopService:    func(string, time.Duration) error { return nil },
		DeleteService:  func(string) error { return nil },
		RemoveEventLog: func(string) error { return nil },
		RemoveFile:     removeFixedFile,
		RemoveDir:      safeRemoveAll,
		LoadConfig:     loadLocalConfig,
	}
	if err := cleanupRemoteUninstall(paths, marker, ops); err != nil {
		t.Fatalf("cleanupRemoteUninstall: %v", err)
	}
	if _, err := os.Stat(paths.ConfigPath); !os.IsNotExist(err) {
		t.Fatalf("custom config file not removed: %v", err)
	}
	if _, err := os.Stat(customRoot); !os.IsNotExist(err) {
		t.Fatalf("empty custom config directory not removed: %v", err)
	}
	if _, err := os.Stat(paths.DataDir); !os.IsNotExist(err) {
		t.Fatalf("data dir not purged: %v", err)
	}
	if _, err := os.Stat(paths.UninstallMarker); !os.IsNotExist(err) {
		t.Fatalf("marker not removed: %v", err)
	}
}

func TestCleanupRemoteUninstallCustomConfigFailurePreservesMarker(t *testing.T) {
	paths, _ := updateTestPaths(t)
	customRoot := filepath.Join(t.TempDir(), "custom config")
	if err := platform.SecureMkdirAll(customRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	paths.ConfigPath = filepath.Join(customRoot, "agent.json")
	cfgJSON := `{"serverUrl":"wss://agents.example.test","machineId":"machine-test","credential":"` + strings.Repeat("c", 40) + `","dataDir":"` + strings.ReplaceAll(paths.DataDir, `\`, `\\`) + `","bufferLimit":720,"logLevel":"error"}`
	if err := platform.SecureWriteFileAtomic(paths.ConfigPath, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	marker := UninstallMarker{RequestID: "req-cleanup-custom-fail", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	purged := false
	ops := Operations{
		ServiceExists:  func(string) bool { return true },
		StopService:    func(string, time.Duration) error { return nil },
		DeleteService:  func(string) error { return nil },
		RemoveEventLog: func(string) error { return nil },
		RemoveFile: func(path string) error {
			if path == paths.ConfigPath {
				return errors.New("simulated custom config removal failure")
			}
			return removeFixedFile(path)
		},
		RemoveDir: func(path string) error {
			if path == paths.DataDir {
				purged = true
			}
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := cleanupRemoteUninstall(paths, marker, ops); err == nil {
		t.Fatal("expected custom config removal failure")
	}
	if purged {
		t.Fatal("data/marker purge must not run after custom config removal failure")
	}
	if _, err := platform.ReadProtectedFile(paths.UninstallMarker, 4096); err != nil {
		t.Fatalf("marker must remain for retry: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.ConfigPath, 1<<20); err != nil {
		t.Fatalf("config must remain for retry: %v", err)
	}
}

func TestProcessUninstallCustomConfigPreservedOnPurgeFailure(t *testing.T) {
	paths, _ := tempPaths(t)
	customRoot := filepath.Join(t.TempDir(), "custom cfg")
	if err := platform.SecureMkdirAll(customRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	paths.ConfigPath = filepath.Join(customRoot, "agent.json")
	cfg := config.Defaults()
	cfg.ServerURL = "wss://agents.example.test"
	cfg.MachineID = "machine-test"
	cfg.Credential = strings.Repeat("c", 40)
	cfg.DataDir = paths.DataDir
	if err := config.Save(paths.ConfigPath, cfg); err != nil {
		t.Fatal(err)
	}
	marker := UninstallMarker{RequestID: "req-process-custom", RequestedBy: "user", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	helperDeleted := false
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService:   func(string, time.Duration) error { return nil },
		DeleteService: func(name string) error {
			if name == paths.HelperService {
				helperDeleted = true
			}
			return nil
		},
		RemoveEventLog: func(string) error { return nil },
		RemoveFile:     removeFixedFile,
		RemoveDir: func(path string) error {
			if path == paths.DataDir {
				return errors.New("simulated purge failure")
			}
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops); err == nil {
		t.Fatal("expected purge failure")
	}
	if helperDeleted {
		t.Fatal("helper service must not be deleted on purge failure")
	}
	if _, err := platform.ReadProtectedFile(paths.ConfigPath, 1<<20); err != nil {
		t.Fatalf("custom config must remain on purge failure: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.UninstallMarker, 4096); err != nil {
		t.Fatalf("marker must be restored on purge failure: %v", err)
	}
	if err := CheckUninstallPolicy(paths, Operations{LoadConfig: loadLocalConfig}); err != nil {
		t.Fatalf("retained policy config must verify for retry: %v", err)
	}
}

func TestCleanupRemoteUninstallPreservesMarkerAndConfigOnBinaryFailure(t *testing.T) {
	paths, _ := updateTestPaths(t)
	marker := UninstallMarker{RequestID: "req-cleanup-binary", RequestedBy: "user-cleanup", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	previousRemove := removeInstalledBinary
	t.Cleanup(func() { removeInstalledBinary = previousRemove })
	removeInstalledBinary = func(string) error { return errors.New("simulated locked binary") }
	helperDeleted := false
	installDirRemoved := false
	ops := Operations{
		ServiceExists: func(string) bool { return true },
		StopService:   func(string, time.Duration) error { return nil },
		DeleteService: func(name string) error {
			if name == paths.HelperService {
				helperDeleted = true
			}
			return nil
		},
		RemoveEventLog: func(string) error { return nil },
		RemoveFile:     removeFixedFile,
		RemoveDir: func(path string) error {
			if path == filepath.Dir(paths.InstallBinary) {
				installDirRemoved = true
			}
			return safeRemoveAll(path)
		},
		LoadConfig: loadLocalConfig,
	}
	if err := cleanupRemoteUninstall(paths, marker, ops); err == nil {
		t.Fatal("expected binary removal failure")
	}
	if helperDeleted || installDirRemoved {
		t.Fatal("helper service and install dir must remain until binary removal succeeds")
	}
	if _, err := os.Stat(paths.InstallBinary); err != nil {
		t.Fatalf("binary should still exist after simulated lock failure: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.UninstallMarker, 4096); err != nil {
		t.Fatalf("marker must remain intact after binary failure: %v", err)
	}
	if _, err := platform.ReadProtectedFile(paths.ConfigPath, 1<<20); err != nil {
		t.Fatalf("config must remain intact after binary failure: %v", err)
	}
	if err := CheckUninstallPolicy(paths, Operations{LoadConfig: loadLocalConfig}); err != nil {
		t.Fatalf("policy config must remain valid for retry: %v", err)
	}
}

func TestProcessUninstallDelegatesToTemporaryHelperWhenConfigured(t *testing.T) {
	paths, _ := tempPaths(t)
	marker := UninstallMarker{RequestID: "req-delegate", RequestedBy: "user-delegate", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	launched := false
	destructive := false
	ops := Operations{
		ServiceExists:  func(string) bool { destructive = true; return true },
		StopService:    func(string, time.Duration) error { destructive = true; return nil },
		DeleteService:  func(string) error { destructive = true; return nil },
		RemoveEventLog: func(string) error { destructive = true; return nil },
		RemoveFile:     func(string) error { destructive = true; return nil },
		RemoveDir:      func(string) error { destructive = true; return nil },
		LoadConfig:     loadLocalConfig,
		LaunchRemoteUninstallHelper: func() error {
			launched = true
			return nil
		},
	}
	if err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops); err != nil {
		t.Fatalf("ProcessUninstall delegate: %v", err)
	}
	if !launched {
		t.Fatal("protected temporary helper was not launched")
	}
	if destructive {
		t.Fatal("parent helper performed destructive operations instead of delegating")
	}
	if _, err := os.Stat(paths.UninstallMarker); err != nil {
		t.Fatalf("marker must remain for the temporary helper: %v", err)
	}
	release, err := AcquireUpdateLock(paths)
	if err != nil {
		t.Fatalf("update lock was not released on delegate exit: %v", err)
	}
	release()
}

func TestProcessUninstallLaunchFailureKeepsMarkerForRetry(t *testing.T) {
	paths, _ := tempPaths(t)
	marker := UninstallMarker{RequestID: "req-launch-fail", RequestedBy: "user-launch", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	destructive := false
	ops := Operations{
		ServiceExists:  func(string) bool { destructive = true; return true },
		StopService:    func(string, time.Duration) error { destructive = true; return nil },
		DeleteService:  func(string) error { destructive = true; return nil },
		RemoveEventLog: func(string) error { destructive = true; return nil },
		RemoveFile:     func(string) error { destructive = true; return nil },
		RemoveDir:      func(string) error { destructive = true; return nil },
		LoadConfig:     loadLocalConfig,
		LaunchRemoteUninstallHelper: func() error {
			return errors.New("simulated spawn failure")
		},
	}
	err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops)
	if err == nil || !strings.Contains(err.Error(), "launch remote uninstall helper") {
		t.Fatalf("expected launch failure, got %v", err)
	}
	if destructive {
		t.Fatal("launch failure must not perform destructive operations")
	}
	if _, err := os.Stat(paths.UninstallMarker); err != nil {
		t.Fatalf("marker must remain for retry after launch failure: %v", err)
	}
	release, err := AcquireUpdateLock(paths)
	if err != nil {
		t.Fatalf("update lock leaked after launch failure: %v", err)
	}
	release()
}

func TestProcessUninstallDefersWhileUpdateLockHeld(t *testing.T) {
	paths, _ := tempPaths(t)
	marker := UninstallMarker{RequestID: "req-busy", RequestedBy: "user-busy", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	release, err := AcquireUpdateLock(paths)
	if err != nil {
		t.Fatal(err)
	}
	called := false
	ops := Operations{
		ServiceExists:  func(string) bool { called = true; return true },
		StopService:    func(string, time.Duration) error { called = true; return nil },
		DeleteService:  func(string) error { called = true; return nil },
		RemoveEventLog: func(string) error { called = true; return nil },
		RemoveFile:     func(string) error { called = true; return nil },
		RemoveDir:      func(string) error { called = true; return nil },
		LoadConfig:     loadLocalConfig,
	}
	service := &Service{
		Paths:          paths,
		Logger:         logging.New("error"),
		Ops:            ops,
		UninstallDelay: 0,
	}
	handled, err := service.processOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if handled || called {
		t.Fatalf("busy uninstall must be deferred without destructive work (handled=%v called=%v)", handled, called)
	}
	if _, err := os.Stat(paths.UninstallMarker); err != nil {
		t.Fatalf("deferred marker should remain for retry: %v", err)
	}
	release()
}

func TestCleanupHelperStateRemovesBackupArtifactsAndDirectory(t *testing.T) {
	paths, _ := updateTestPaths(t)
	artifact := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.8.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := saveBackupMetadata(paths, BackupMetadata{
		SchemaVersion: 1, Version: "0.8.0", Checksum: artifact.checksum, SizeBytes: 5, SavedAt: 1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := saveSafetyMetadata(paths, BackupMetadata{
		SchemaVersion: 1, Version: "0.8.0", Checksum: artifact.checksum, SizeBytes: 5, SavedAt: 1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(VerifiedStagedPath(paths), []byte("verified"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(filepath.Join(HelperStateDir(paths), ".update-backup.json.tmp-123"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CleanupHelperState(paths, removeFixedFile); err != nil {
		t.Fatalf("CleanupHelperState: %v", err)
	}
	for _, path := range []string{BackupArtifactPath(paths), BackupMetadataPath(paths), SafetyArtifactPath(paths), SafetyMetadataPath(paths), VerifiedStagedPath(paths)} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("helper state file not removed: %s (%v)", path, err)
		}
	}
	if _, err := os.Stat(HelperStateDir(paths)); !os.IsNotExist(err) {
		t.Errorf("helper state directory not removed: %v", err)
	}
}

func TestSafeRemoveAllRejectsReparsePointsAndPreservesTargets(t *testing.T) {
	root := filepath.Join(t.TempDir(), "tree")
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sub, "file.txt"), []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(outside, "keep.txt")
	if err := os.WriteFile(keep, []byte("preserve"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := safeRemoveAll(root); err == nil {
		t.Fatal("expected symlink in removal tree to be rejected")
	}
	if data, err := os.ReadFile(keep); err != nil || string(data) != "preserve" {
		t.Fatalf("symlink target was modified: %q, %v", data, err)
	}
	cleanRoot := filepath.Join(t.TempDir(), "clean")
	if err := os.MkdirAll(filepath.Join(cleanRoot, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cleanRoot, "nested", "f"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := safeRemoveAll(cleanRoot); err != nil {
		t.Fatalf("safeRemoveAll clean tree: %v", err)
	}
	if _, err := os.Stat(cleanRoot); !os.IsNotExist(err) {
		t.Fatalf("clean tree was not removed: %v", err)
	}
}

func TestHelperIdleReconcileSkipsUnchangedInputs(t *testing.T) {
	paths, _ := updateTestPaths(t)
	calls := 0
	service := &Service{
		Paths:  paths,
		Logger: logging.New("error"),
		Ops: Operations{
			ServiceExists: func(string) bool { return false },
		},
		ReconcileHandler: func(context.Context, Paths, *logging.Logger) error {
			calls++
			return nil
		},
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("idle reconcile calls = %d, want 1", calls)
	}
	state := UpdateState{
		SchemaVersion: 1,
		RequestID:     "update-request-idle",
		Operation:     OperationUpdate,
		State:         StateFailed,
		Version:       "0.9.0",
		UpdatedAt:     1,
	}
	if err := SaveUpdateState(paths, state); err != nil {
		t.Fatal(err)
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("reconcile calls after state change = %d, want 2", calls)
	}
}

func TestUpdateAndUninstallPolicyFailClosedWhenConfigMissing(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-no-config",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	if err := os.Remove(paths.ConfigPath); err != nil {
		t.Fatal(err)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected update to fail closed with missing config")
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "unable to verify local agent configuration") {
		t.Fatalf("missing-config update state = %+v", state)
	}
	if host.stopCalls != 0 || host.replaceCalls != 0 {
		t.Fatalf("missing-config update performed destructive steps: %+v", host)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed changed to %q", got)
	}

	marker := UninstallMarker{RequestID: "req-no-config", RequestedBy: "user", RequestedAt: 1700000000000}
	writeMarker(t, paths.UninstallMarker, marker)
	destructive := false
	ops := Operations{
		ServiceExists:  func(string) bool { destructive = true; return true },
		StopService:    func(string, time.Duration) error { destructive = true; return nil },
		DeleteService:  func(string) error { destructive = true; return nil },
		RemoveEventLog: func(string) error { destructive = true; return nil },
		RemoveFile:     func(string) error { destructive = true; return nil },
		RemoveDir:      func(string) error { destructive = true; return nil },
		LoadConfig:     loadLocalConfig,
	}
	err := ProcessUninstall(context.Background(), paths, marker, logging.New("error"), ops)
	if !errors.Is(err, ErrConfigUnverifiable) {
		t.Fatalf("missing config uninstall must fail closed, got %v", err)
	}
	if destructive {
		t.Fatal("missing-config uninstall performed destructive operations")
	}
}

func TestCustomReleaseKeyFileTrustAndFailClosed(t *testing.T) {
	previousPath := TrustedReleaseKeysPath
	previousKeys := TrustedReleasePublicKeys
	t.Cleanup(func() {
		TrustedReleaseKeysPath = previousPath
		TrustedReleasePublicKeys = previousKeys
	})
	root := t.TempDir()
	if err := platform.SecureMkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	key := newTestSigningKey(t)
	release := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-custom-key",
		Version:   release.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  release.checksum,
	}
	manifest := signedManifest(t, key, release)

	missing := filepath.Join(root, "missing", "trusted-release-keys.pem")
	TrustedReleaseKeysPath = func() string { return missing }
	TrustedReleasePublicKeys = []string{key.pem}
	keys, err := LoadTrustedReleaseKeys()
	if err != nil {
		t.Fatalf("missing custom key file must be allowed: %v", err)
	}
	foundOfficial := false
	for _, candidate := range keys {
		if strings.TrimSpace(candidate) == strings.TrimSpace(OfficialReleasePublicKeyPEM) {
			foundOfficial = true
		}
	}
	if !foundOfficial {
		t.Fatal("embedded official key was not retained")
	}

	keyPath := filepath.Join(root, "trusted-release-keys.pem")
	if err := platform.SecureWriteFileAtomic(keyPath, []byte(key.pem+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	TrustedReleaseKeysPath = func() string { return keyPath }
	if _, _, err := SelectVerifiedRelease(manifest, nil, request); err != nil {
		t.Fatalf("custom key file was not trusted for verification: %v", err)
	}
	if !HasTrustedReleaseKeys() {
		t.Fatal("HasTrustedReleaseKeys should be true with valid custom key file")
	}

	// Malformed existing custom key file must fail closed, not fall back.
	if err := platform.SecureWriteFileAtomic(keyPath, []byte("not a pem key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadTrustedReleaseKeys(); err == nil {
		t.Fatal("malformed custom release key file was accepted")
	}
	if HasTrustedReleaseKeys() {
		t.Fatal("malformed custom key file must make capability check fail closed")
	}
	if _, _, err := SelectVerifiedRelease(manifest, nil, request); err == nil || !strings.Contains(err.Error(), "custom release key file") {
		t.Fatalf("expected actionable custom key failure, got %v", err)
	}
	if keys := TrustedReleaseKeys(); keys != nil {
		t.Fatalf("TrustedReleaseKeys must fail closed on malformed file: %v", keys)
	}

	// Extra data / non-combined garbage and private key block types rejected.
	for _, raw := range [][]byte{
		[]byte(key.pem + "\ngarbage\n"),
		[]byte("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"),
		[]byte("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n"),
	} {
		if _, err := parseCustomReleaseKeys(raw); err == nil {
			t.Fatalf("malformed custom key content accepted: %s", raw)
		}
	}

	// Reparse/symlink existing key path fails closed.
	symlinkPath := filepath.Join(root, "link.pem")
	if err := os.Symlink(keyPath, symlinkPath); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	TrustedReleaseKeysPath = func() string { return symlinkPath }
	if _, err := LoadTrustedReleaseKeys(); err == nil {
		t.Fatal("symlinked custom release key path was accepted")
	}
}

func TestCatalogReleaseWithoutProtocolRangeIsRejected(t *testing.T) {
	key := newTestSigningKey(t)
	release := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	payload := map[string]any{
		"schemaVersion": 1,
		"generatedAt":   1_700_000_000_000,
		"releases": []map[string]any{{
			"component":     "agent",
			"version":       release.version,
			"channel":       "stable",
			"platforms":     []string{release.platform},
			"architectures": []string{release.arch},
			"artifacts": []map[string]any{{
				"name":         "monitoring-agent-0.9.0-windows-amd64.exe",
				"platform":     release.platform,
				"architecture": release.arch,
				"checksum":     release.checksum,
				"sizeBytes":    len(release.artifact),
			}},
		}},
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	signature := ed25519.Sign(key.private, payloadRaw)
	envelopeRaw, err := json.Marshal(map[string]any{
		"schemaVersion": 1,
		"payload":       json.RawMessage(payloadRaw),
		"signature":     base64.StdEncoding.EncodeToString(signature),
	})
	if err != nil {
		t.Fatal(err)
	}
	request := UpdateRequest{
		RequestID: "update-request-norange",
		Version:   release.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  release.checksum,
	}
	if _, _, err := SelectVerifiedRelease(envelopeRaw, []string{key.pem}, request); err == nil {
		t.Fatal("catalog entry without protocolRange was accepted")
	}
}

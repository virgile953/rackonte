package updater

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/logging"
)

type testSigningKey struct {
	private ed25519.PrivateKey
	pem     string
}

func newTestSigningKey(t *testing.T) testSigningKey {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	encoded := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	return testSigningKey{private: private, pem: string(encoded)}
}

func withTrustedKeys(t *testing.T, keys ...string) {
	t.Helper()
	previous := TrustedReleasePublicKeys
	TrustedReleasePublicKeys = keys
	t.Cleanup(func() { TrustedReleasePublicKeys = previous })
}

type testRelease struct {
	version   string
	platform  string
	arch      string
	artifact  []byte
	checksum  string
	protocol  int
	revokedAt any
}

func newTestRelease(t *testing.T, version string, artifact []byte) testRelease {
	t.Helper()
	digest := sha256.Sum256(artifact)
	return testRelease{
		version:  version,
		platform: UpdatePlatform,
		arch:     UpdateArch,
		artifact: artifact,
		checksum: hex.EncodeToString(digest[:]),
		protocol: 1,
	}
}

func signedManifest(t *testing.T, key testSigningKey, releases ...testRelease) []byte {
	t.Helper()
	entries := make([]map[string]any, 0, len(releases))
	for _, release := range releases {
		entries = append(entries, map[string]any{
			"version":         release.version,
			"platform":        release.platform,
			"arch":            release.arch,
			"checksum":        release.checksum,
			"sizeBytes":       len(release.artifact),
			"protocolVersion": release.protocol,
			"buildTimestamp":  1_700_000_000_000,
			"artifactFile":    "monitoring-agent-" + release.version + "-windows-amd64.exe",
			"channel":         "stable",
		})
	}
	releasesRaw, err := json.Marshal(entries)
	if err != nil {
		t.Fatal(err)
	}
	signature := ed25519.Sign(key.private, releasesRaw)
	envelope := map[string]any{
		"releases":  json.RawMessage(releasesRaw),
		"signature": base64.StdEncoding.EncodeToString(signature),
	}
	raw, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func signedCatalog(t *testing.T, key testSigningKey, releases ...testRelease) []byte {
	t.Helper()
	entries := make([]map[string]any, 0, len(releases))
	for _, release := range releases {
		entry := map[string]any{
			"component":     "agent",
			"version":       release.version,
			"channel":       "stable",
			"platforms":     []string{release.platform},
			"architectures": []string{release.arch},
			"artifacts": []map[string]any{{
				"name":         fmt.Sprintf("monitoring-agent-%s-%s-%s.exe", release.version, release.platform, release.arch),
				"platform":     release.platform,
				"architecture": release.arch,
				"checksum":     release.checksum,
				"sizeBytes":    len(release.artifact),
			}},
			"protocolRange": map[string]any{"minimum": 1, "maximum": 1},
		}
		if release.revokedAt != nil {
			entry["revokedAt"] = release.revokedAt
		}
		entries = append(entries, entry)
	}
	payload := map[string]any{
		"schemaVersion": 1,
		"generatedAt":   1_700_000_000_000,
		"releases":      entries,
	}
	payloadRaw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	signature := ed25519.Sign(key.private, payloadRaw)
	envelope := map[string]any{
		"schemaVersion": 1,
		"payload":       json.RawMessage(payloadRaw),
		"signature":     base64.StdEncoding.EncodeToString(signature),
	}
	raw, err := json.MarshalIndent(envelope, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func updateTestPaths(t *testing.T) (Paths, string) {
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
	if err := os.MkdirAll(installDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgJSON := `{"serverUrl":"wss://agents.example.test","machineId":"machine-test","credential":"` + strings.Repeat("c", 40) + `","dataDir":"` + strings.ReplaceAll(dataDir, `\`, `\\`) + `","bufferLimit":720,"logLevel":"error"}`
	cfgPath := filepath.Join(dataDir, "agent.json")
	if err := writePlatformFile(cfgPath, []byte(cfgJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(paths.InstallBinary, []byte("0.8.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	return paths, root
}

type fakeUpdateHost struct {
	mu               sync.Mutex
	running          bool
	stopCalls        int
	startCalls       int
	replaceCalls     int
	failStart        bool
	failReplace      bool
	failVerify       bool
	failVerifyTarget string
	now              time.Time
}

func newFakeUpdateHost() *fakeUpdateHost {
	return &fakeUpdateHost{now: time.Unix(1_700_000_000, 0)}
}

func (host *fakeUpdateHost) ops() UpdateOps {
	return UpdateOps{
		Now: func() time.Time {
			host.mu.Lock()
			defer host.mu.Unlock()
			host.now = host.now.Add(time.Second)
			return host.now
		},
		FreeDiskBytes: func(string) (uint64, error) { return 1 << 40, nil },
		LoadConfig:    loadLocalConfig,
		StopService: func(string, time.Duration) error {
			host.mu.Lock()
			defer host.mu.Unlock()
			host.stopCalls++
			host.running = false
			return nil
		},
		StartService: func(string, time.Duration) error {
			host.mu.Lock()
			defer host.mu.Unlock()
			host.startCalls++
			if host.failStart {
				return errors.New("simulated service start failure")
			}
			host.running = true
			return nil
		},
		ServiceRunning: func(string) (bool, error) {
			host.mu.Lock()
			defer host.mu.Unlock()
			return host.running, nil
		},
		InstalledVersion: func(binaryPath string) (string, error) {
			data, err := os.ReadFile(binaryPath)
			if err != nil {
				return "", err
			}
			return strings.TrimSpace(string(data)), nil
		},
		ReplaceBinary: func(target, replacement string) error {
			host.mu.Lock()
			host.replaceCalls++
			fail := host.failReplace
			host.mu.Unlock()
			if fail {
				return errors.New("simulated locked executable")
			}
			data, err := os.ReadFile(replacement)
			if err != nil {
				return err
			}
			return writePlatformFile(target, data, 0o755)
		},
		CopyFile:   defaultCopyFile,
		RemoveFile: removeFixedFile,
		VerifyLocal: func(_ context.Context, binaryPath, version string) error {
			host.mu.Lock()
			running := host.running
			fail := host.failVerify || (host.failVerifyTarget != "" && host.failVerifyTarget == version)
			host.mu.Unlock()
			if fail || !running {
				return errors.New("simulated local health failure")
			}
			data, err := os.ReadFile(binaryPath)
			if err != nil {
				return err
			}
			if strings.TrimSpace(string(data)) != version {
				return fmt.Errorf("version mismatch: got %s want %s", strings.TrimSpace(string(data)), version)
			}
			return nil
		},
	}
}

func stageUpdate(t *testing.T, paths Paths, key testSigningKey, release testRelease, request UpdateRequest) []byte {
	t.Helper()
	metadata := signedManifest(t, key, release)
	if err := StageVerifiedFiles(paths, metadata, release.artifact); err != nil {
		t.Fatal(err)
	}
	request, err := NormalizeUpdateRequest(request)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if err := WriteUpdateRequest(paths, payload); err != nil {
		t.Fatal(err)
	}
	return metadata
}

func readInstalled(t *testing.T, paths Paths) string {
	t.Helper()
	data, err := os.ReadFile(paths.InstallBinary)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(data))
}

func loadState(t *testing.T, paths Paths) UpdateState {
	t.Helper()
	state, existed, err := LoadUpdateState(paths)
	if err != nil || !existed {
		t.Fatalf("LoadUpdateState existed=%v err=%v", existed, err)
	}
	return state
}

func TestParseUpdateRequestStrictValidation(t *testing.T) {
	valid := UpdateRequest{
		RequestID: "update-request-0001",
		Version:   "0.9.0",
		Platform:  "windows",
		Arch:      "amd64",
		Checksum:  strings.Repeat("a", 64),
	}
	if _, err := NormalizeUpdateRequest(valid); err != nil {
		t.Fatalf("valid update rejected: %v", err)
	}
	rollback := valid
	rollback.Operation = OperationRollback
	rollback.RollbackVersion = "0.8.0"
	if _, err := NormalizeUpdateRequest(rollback); err != nil {
		t.Fatalf("valid rollback rejected: %v", err)
	}
	invalid := []UpdateRequest{
		{RequestID: "short", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64)},
		{RequestID: "update-request-0001", Version: "latest", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64)},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "linux", Arch: "amd64", Checksum: strings.Repeat("a", 64)},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "arm64", Checksum: strings.Repeat("a", 64)},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: "ABCD"},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64), Operation: "rollback"},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64), RollbackVersion: "0.8.0"},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64), Operation: "exec"},
		{RequestID: "update-request-0001", Version: "0.9.0", Platform: "windows", Arch: "amd64", Checksum: strings.Repeat("a", 64), Operation: "rollback", RollbackVersion: "0.9.0"},
	}
	for _, candidate := range invalid {
		if _, err := NormalizeUpdateRequest(candidate); err == nil {
			t.Errorf("expected rejection for %+v", candidate)
		}
	}
	for _, raw := range []string{
		`{"requestId":"update-request-0001","version":"0.9.0","platform":"windows","arch":"amd64","checksum":"` + strings.Repeat("a", 64) + `","url":"https://evil.example/agent.exe"}`,
		`{"requestId":"update-request-0001","version":"0.9.0","platform":"windows","arch":"amd64","checksum":"` + strings.Repeat("a", 64) + `","path":"C:\\evil.exe"}`,
		`{"requestId":"update-request-0001","version":"0.9.0","platform":"windows","arch":"amd64","checksum":"` + strings.Repeat("a", 64) + `","args":["/S"]}`,
		`{"requestId":"update-request-0001","version":"0.9.0","platform":"windows","arch":"amd64","checksum":"` + strings.Repeat("a", 64) + `"} trailing`,
	} {
		if _, err := ParseUpdateRequest([]byte(raw)); err == nil {
			t.Errorf("expected strict request rejection for %s", raw)
		}
	}
	if _, err := ParseUpdatePayload(map[string]any{
		"requestId": "update-request-0001",
		"version":   "0.9.0",
		"platform":  "windows",
		"arch":      "amd64",
		"checksum":  strings.Repeat("a", 64),
		"command":   "whoami",
	}); err == nil {
		t.Fatal("expected unknown payload command rejection")
	}
}

func TestSignedReleaseMetadataVerificationManifestAndCatalog(t *testing.T) {
	key := newTestSigningKey(t)
	other := newTestSigningKey(t)
	release := newTestRelease(t, "0.9.0", []byte("agent-0.9.0-binary"))
	request := UpdateRequest{
		RequestID: "update-request-0001",
		Version:   release.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  release.checksum,
	}
	for _, raw := range [][]byte{
		signedManifest(t, key, release),
		signedCatalog(t, key, release),
	} {
		verified, metadata, err := SelectVerifiedRelease(raw, []string{key.pem}, request)
		if err != nil {
			t.Fatalf("verification failed: %v", err)
		}
		if verified.Checksum != release.checksum || verified.SizeBytes != int64(len(release.artifact)) {
			t.Fatalf("verified release = %+v", verified)
		}
		if metadata.Kind != "manifest" && metadata.Kind != "catalog" {
			t.Fatalf("unexpected metadata kind %q", metadata.Kind)
		}
	}
	if !HasTrustedReleaseKeys() {
		t.Fatal("embedded official release key must be trusted by default")
	}

	manifest := signedManifest(t, key, release)
	// Wrong trusted key.
	if _, _, err := SelectVerifiedRelease(manifest, []string{other.pem}, request); err == nil {
		t.Fatal("expected wrong-key signature rejection")
	}
	// Tampered metadata.
	tampered := []byte(strings.Replace(string(manifest), "0.9.0", "0.9.1", 1))
	if _, _, err := SelectVerifiedRelease(tampered, []string{key.pem}, request); err == nil {
		t.Fatal("expected tampered metadata rejection")
	}
	// Unsigned metadata.
	unsigned := []byte(`{"releases":[],"signature":""}`)
	if _, _, err := SelectVerifiedRelease(unsigned, []string{key.pem}, request); err == nil {
		t.Fatal("expected unsigned metadata rejection")
	}
	// Checksum mismatch against request.
	wrong := request
	wrong.Checksum = strings.Repeat("b", 64)
	if _, _, err := SelectVerifiedRelease(manifest, []string{key.pem}, wrong); err == nil {
		t.Fatal("expected checksum mismatch rejection")
	}
	// Wrong platform/arch.
	wrongArch := request
	wrongArch.Arch = "arm64"
	if _, _, err := SelectVerifiedRelease(signedManifest(t, key, testRelease{
		version: release.version, platform: UpdatePlatform, arch: "arm64",
		artifact: release.artifact, checksum: release.checksum, protocol: 1,
	}), []string{key.pem}, wrongArch); err == nil {
		t.Fatal("expected wrong arch rejection")
	}
	// Revoked catalog entry cannot be selected.
	revoked := release
	revoked.revokedAt = 1_700_000_000_500
	if _, _, err := SelectVerifiedRelease(signedCatalog(t, key, revoked), []string{key.pem}, request); err == nil {
		t.Fatal("expected revoked catalog entry rejection")
	}
	// Incompatible protocol range.
	incompatible := signedManifest(t, key, testRelease{
		version: release.version, platform: UpdatePlatform, arch: UpdateArch,
		artifact: release.artifact, checksum: release.checksum, protocol: 2,
	})
	if _, _, err := SelectVerifiedRelease(incompatible, []string{key.pem}, request); err == nil {
		t.Fatal("expected protocol incompatibility rejection")
	}
}

func TestSignedMetadataDuplicateEntriesRejected(t *testing.T) {
	key := newTestSigningKey(t)
	release := newTestRelease(t, "0.9.0", []byte("agent-0.9.0"))
	raw := signedManifest(t, key, release, release)
	request := UpdateRequest{
		RequestID: "update-request-0001",
		Version:   release.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  release.checksum,
	}
	if _, _, err := SelectVerifiedRelease(raw, []string{key.pem}, request); err == nil {
		t.Fatal("expected duplicate matching releases rejection")
	}
}

func TestUpdateLockExclusiveAndConcurrentRejection(t *testing.T) {
	paths, _ := updateTestPaths(t)
	releaseLock, err := AcquireUpdateLock(paths)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := AcquireUpdateLock(paths); !errors.Is(err, ErrUpdateBusy) {
		t.Fatalf("expected ErrUpdateBusy, got %v", err)
	}
	releaseLock()
	second, err := AcquireUpdateLock(paths)
	if err != nil {
		t.Fatalf("lock should be reusable after release: %v", err)
	}
	second()
}

func TestValidateProtectedHelperPathsRejectsSymlinksAndTraversal(t *testing.T) {
	paths, _ := updateTestPaths(t)
	target := t.TempDir()
	if err := os.Symlink(target, paths.UpdateDir); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := ValidateProtectedHelperPaths(paths); err == nil {
		t.Fatal("expected symlinked update directory rejection")
	}
	bad := paths
	bad.UpdateRequest = filepath.Join(filepath.Dir(paths.UpdateRequest), "evil.json")
	if err := ValidateProtectedHelperPaths(bad); err == nil {
		t.Fatal("expected unexpected request basename rejection")
	}
}

func TestUpdateLifecycleAwaitConfirmationFinalizeAndReplayRejection(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-0001",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatalf("HandleUpdateRequestWithOps: %v", err)
	}
	state := loadState(t, paths)
	if state.State != StateAwaitingConfirmation {
		t.Fatalf("state = %q, want awaiting_confirmation", state.State)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("installed = %q", got)
	}
	if host.stopCalls != 1 || host.startCalls != 1 || host.replaceCalls != 1 {
		t.Fatalf("unexpected host calls: %+v", host)
	}
	// Backup and metadata remain available for rollback while staging waits.
	if _, err := os.Stat(BackupArtifactPath(paths)); err != nil {
		t.Fatalf("backup missing: %v", err)
	}
	if _, err := os.Stat(StagedArtifactPath(paths)); err != nil {
		t.Fatalf("staged artifact should remain until finalize: %v", err)
	}
	// Duplicate request replay must not re-execute or stop the service.
	replay, _ := json.Marshal(request)
	if err := WriteUpdateRequest(paths, replay); err != nil {
		t.Fatal(err)
	}
	_ = HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops())
	if host.replaceCalls != 1 || host.stopCalls != 1 {
		t.Fatalf("duplicate replay re-executed update: %+v", host)
	}
	// Transient outage: reconciliation without server confirmation never rolls back.
	for i := 0; i < 3; i++ {
		if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
			t.Fatal(err)
		}
	}
	if state = loadState(t, paths); state.State != StateAwaitingConfirmation {
		t.Fatalf("outage changed state to %q", state.State)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("outage rolled back binary: %q", got)
	}
	if err := ConfirmAfterServerHandshake(paths, "0.9.0"); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	state = loadState(t, paths)
	if state.State != StateCompleted {
		t.Fatalf("state = %q, want completed", state.State)
	}
	if _, err := os.Stat(StagedArtifactPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staging not cleaned after finalize: %v", err)
	}
	if _, err := os.Stat(ConfirmationPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("confirmation not cleaned: %v", err)
	}
	if _, err := os.Stat(BackupArtifactPath(paths)); err != nil {
		t.Fatalf("backup should be retained: %v", err)
	}
	// Replay of a finalized request is rejected without changes.
	if err := WriteUpdateRequest(paths, replay); err != nil {
		t.Fatal(err)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); !errors.Is(err, ErrDuplicateUpdate) {
		t.Fatalf("expected duplicate rejection, got %v", err)
	}
	if _, err := os.Stat(paths.UpdateRequest); !os.IsNotExist(err) {
		t.Fatalf("duplicate request should be consumed: %v", err)
	}
	// Verify state/recent/request file permissions on non-Windows hosts.
	if os.PathSeparator != '\\' {
		info, err := os.Stat(paths.UpdateState)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("state permissions = %o, want 600", info.Mode().Perm())
		}
	}
}

func TestHelperPersistsAwaitingConfirmationBeforeRestartAndKeepsEarlyConfirmation(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-confirm-race",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	// A stale confirmation from a previous request must be cleared before the
	// new awaiting_confirmation state is persisted.
	if err := writePlatformFile(ConfirmationPath(paths), []byte(`{"requestId":"update-request-old","version":"0.8.0","confirmedAt":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ops := host.ops()
	originalStart := ops.StartService
	started := false
	ops.StartService = func(name string, timeout time.Duration) error {
		started = true
		state := loadState(t, paths)
		if state.State != StateAwaitingConfirmation {
			return fmt.Errorf("service started before awaiting_confirmation persisted: state=%s", state.State)
		}
		if _, err := os.Stat(ConfirmationPath(paths)); !os.IsNotExist(err) {
			return fmt.Errorf("stale confirmation file was not removed before restart: %v", err)
		}
		// Simulate the restarted agent announcing awaiting_confirmation,
		// receiving hello and writing its confirmation while VerifyLocal runs.
		payload, err := json.Marshal(Confirmation{
			RequestID:   request.RequestID,
			Version:     target.version,
			ConfirmedAt: time.Now().UnixMilli(),
		})
		if err != nil {
			return err
		}
		payload = append(payload, '\n')
		if err := platformSecureWriteFileAtomic(ConfirmationPath(paths), payload, 0o600); err != nil {
			return err
		}
		return originalStart(name, timeout)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), ops); err != nil {
		t.Fatalf("HandleUpdateRequestWithOps: %v", err)
	}
	if !started {
		t.Fatal("service start was not invoked")
	}
	if state := loadState(t, paths); state.State != StateAwaitingConfirmation {
		t.Fatalf("state = %q, want awaiting_confirmation", state.State)
	}
	// Local verification must not delete the new agent's early confirmation.
	if _, err := os.Stat(ConfirmationPath(paths)); err != nil {
		t.Fatalf("early server confirmation file was removed: %v", err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatalf("ReconcileUpdateWithOps: %v", err)
	}
	if state := loadState(t, paths); state.State != StateCompleted {
		t.Fatalf("state after reconcile = %q, want completed", state.State)
	}
}

func TestHelperFinalizesAwaitingConfirmationPromptlyAndAcceptsFollowupRollback(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	request := UpdateRequest{
		RequestID: "update-request-followup-update",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	confirmErr := make(chan error, 4)
	service := &Service{
		Paths:  paths,
		Logger: logging.New("error"),
		Ops:    Operations{ServiceExists: func(string) bool { return false }},
		UpdateHandler: func(ctx context.Context, p Paths, l *logging.Logger) error {
			if err := HandleUpdateRequestWithOps(ctx, p, l, host.ops()); err != nil {
				return err
			}
			state, existed, err := LoadUpdateState(p)
			if err == nil && existed && state.State == StateAwaitingConfirmation {
				version := state.Version
				go func() {
					// The real restarted agent writes the confirmation file
					// immediately after the server hello (the helper releases
					// its update lock when the handler returns).
					time.Sleep(30 * time.Millisecond)
					confirmErr <- ConfirmAfterServerHandshake(p, version)
				}()
			}
			return nil
		},
		ReconcileHandler: func(ctx context.Context, p Paths, l *logging.Logger) error {
			return ReconcileUpdateWithOps(ctx, p, l, host.ops())
		},
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatalf("service.processOnce update: %v", err)
	}
	select {
	case err := <-confirmErr:
		if err != nil {
			t.Fatalf("confirm after handshake: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("simulated agent confirmation was not recorded")
	}
	if state := loadState(t, paths); state.State != StateCompleted {
		t.Fatalf("helper did not promptly finalize awaiting_confirmation -> completed: %q", state.State)
	}
	if _, err := os.Stat(ConfirmationPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("confirmation not cleaned after finalize: %v", err)
	}

	// Same-request replay remains idempotently rejected after completion.
	replayPayload, _ := json.Marshal(request)
	if err := WriteUpdateRequest(paths, replayPayload); err != nil {
		t.Fatal(err)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); !errors.Is(err, ErrDuplicateUpdate) {
		t.Fatalf("same-request replay expected ErrDuplicateUpdate, got %v", err)
	}
	if state := loadState(t, paths); state.State != StateCompleted {
		t.Fatalf("duplicate replay changed completed state to %q", state.State)
	}

	// A brand new explicit rollback request is accepted immediately once the
	// previous update state is terminal, without manual reconcile/restart.
	rollbackRequest := UpdateRequest{
		RequestID:       "update-request-followup-rollback",
		Version:         oldRelease.version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        oldRelease.checksum,
		Operation:       OperationRollback,
		RollbackVersion: target.version,
	}
	stageUpdate(t, paths, key, oldRelease, rollbackRequest)
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatalf("service.processOnce rollback: %v", err)
	}
	select {
	case err := <-confirmErr:
		if err != nil {
			t.Fatalf("confirm rollback after handshake: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("simulated rollback confirmation was not recorded")
	}
	state := loadState(t, paths)
	if state.Operation != OperationRollback || state.State != StateRolledBack {
		t.Fatalf("follow-up rollback state = %+v, want rolled_back rollback", state)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed after follow-up rollback = %q, want 0.8.0", got)
	}
}

func TestHelperFastPollsWhileAwaitingConfirmation(t *testing.T) {
	paths, _ := updateTestPaths(t)
	if err := SaveUpdateState(paths, UpdateState{
		SchemaVersion:   UpdateStateSchemaVersion,
		RequestID:       "update-request-fastpoll",
		Operation:       OperationUpdate,
		State:           StateAwaitingConfirmation,
		Version:         "0.9.0",
		PreviousVersion: "0.8.0",
		UpdatedAt:       1,
	}); err != nil {
		t.Fatal(err)
	}
	service := &Service{Paths: paths, PollInterval: time.Second}
	if got := service.nextPollInterval(time.Second); got != DefaultConfirmationPollInterval {
		t.Fatalf("awaiting_confirmation poll interval = %s, want %s", got, DefaultConfirmationPollInterval)
	}
	if err := SaveUpdateState(paths, UpdateState{
		SchemaVersion:   UpdateStateSchemaVersion,
		RequestID:       "update-request-fastpoll",
		Operation:       OperationUpdate,
		State:           StateCompleted,
		Version:         "0.9.0",
		PreviousVersion: "0.8.0",
		UpdatedAt:       2,
	}); err != nil {
		t.Fatal(err)
	}
	if got := service.nextPollInterval(time.Second); got != time.Second {
		t.Fatalf("terminal poll interval = %s, want normal poll interval", got)
	}
}

func TestHelperProcessesAgentStagedVerifyingStateHandoff(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-handoff",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	metadata := signedManifest(t, key, target)
	if err := StageVerifiedFiles(paths, metadata, target.artifact); err != nil {
		t.Fatal(err)
	}
	// Agent writes its pre-helper durable verifying state before the request.
	if err := SaveUpdateState(paths, UpdateState{
		SchemaVersion:   1,
		RequestID:       request.RequestID,
		Operation:       OperationUpdate,
		State:           StateVerifying,
		Version:         request.Version,
		Checksum:        request.Checksum,
		PreviousVersion: "0.8.0",
		Detail:          "staged for privileged helper verification",
		UpdatedAt:       1,
	}); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(request)
	if err := WriteUpdateRequest(paths, payload); err != nil {
		t.Fatal(err)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatalf("helper rejected agent-staged handoff: %v", err)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("installed = %q, want 0.9.0", got)
	}
	state := loadState(t, paths)
	if state.State != StateAwaitingConfirmation {
		t.Fatalf("state = %q, want awaiting_confirmation", state.State)
	}
}

func TestUpdateFailureRollsBackOnceAndNeverLoops(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	host.failVerifyTarget = "0.9.0"
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-fail1",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops())
	if err == nil {
		t.Fatal("expected rolled back update error")
	}
	state := loadState(t, paths)
	if state.State != StateRolledBack {
		t.Fatalf("state = %q, want rolled_back (detail=%q)", state.State, state.Detail)
	}
	if !state.RollbackAttempted {
		t.Fatal("rollbackAttempted not set")
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed = %q, want previous 0.8.0", got)
	}
	replacesAfterRollback := host.replaceCalls
	stopsAfterRollback := host.stopCalls
	if replacesAfterRollback != 2 {
		t.Fatalf("expected replace+restore (2), got %d", replacesAfterRollback)
	}
	// Reconciling repeatedly must not start another rollback/evaluation loop.
	for i := 0; i < 3; i++ {
		if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
			t.Fatal(err)
		}
		_ = HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops())
	}
	if host.replaceCalls != replacesAfterRollback || host.stopCalls != stopsAfterRollback {
		t.Fatalf("rollback loop detected: %+v", host)
	}
	if state = loadState(t, paths); state.State != StateRolledBack {
		t.Fatalf("state changed during reconcile to %q", state.State)
	}
}

func TestUpdateTransientStartFailureThenRollbackSucceeds(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	host.failStart = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-startfail",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	// Start failure for new version; rollback start should succeed, so use a
	// wrapper that clears failStart after the first attempt.
	ops := host.ops()
	originalStart := ops.StartService
	startAttempts := 0
	ops.StartService = func(name string, timeout time.Duration) error {
		startAttempts++
		host.mu.Lock()
		host.failStart = startAttempts == 1
		host.mu.Unlock()
		return originalStart(name, timeout)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), ops); err == nil {
		t.Fatal("expected rollback error")
	}
	state := loadState(t, paths)
	if state.State != StateRolledBack {
		t.Fatalf("state = %q (detail=%q)", state.State, state.Detail)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed = %q", got)
	}
	if !host.running {
		t.Fatal("previous service should be running after rollback")
	}
}

func TestReplacementFailureLeavesBinaryUntouchedAndRestartsService(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	host.failReplace = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-locked",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected replacement failure")
	}
	state := loadState(t, paths)
	if state.State != StateFailed {
		t.Fatalf("state = %q", state.State)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("binary changed on failed replacement: %q", got)
	}
	if !host.running {
		t.Fatal("service should be restarted after failed replacement")
	}
	if _, err := os.Stat(paths.UpdateRequest); !os.IsNotExist(err) {
		t.Fatalf("request should be consumed: %v", err)
	}
}

func TestHelperIndependentlyEnforcesLocalRemoteManagementPolicy(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	cfgRaw := `{"serverUrl":"wss://agents.example.test","machineId":"machine-test","credential":"` +
		strings.Repeat("c", 40) + `","dataDir":"` + strings.ReplaceAll(paths.DataDir, `\`, `\\`) +
		`","bufferLimit":720,"logLevel":"error","localRestrictions":{"disableRemoteManagement":true}}`
	if err := writePlatformFile(paths.ConfigPath, []byte(cfgRaw), 0o600); err != nil {
		t.Fatal(err)
	}
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	request := UpdateRequest{
		RequestID: "update-request-policy",
		Version:   target.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  target.checksum,
	}
	stageUpdate(t, paths, key, target, request)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected helper to reject disabled remote management policy")
	}
	state := loadState(t, paths)
	if state.State != StateFailed || !strings.Contains(state.Detail, "remote management is disabled") {
		t.Fatalf("policy rejection state = %+v", state)
	}
	if host.stopCalls != 0 || host.replaceCalls != 0 {
		t.Fatalf("policy rejection performed destructive steps: %+v", host)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed changed to %q", got)
	}
}

func TestInvalidSignatureAndCorruptArtifactFailClosed(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	for _, kind := range []string{"signature", "checksum", "arch"} {
		paths, _ := updateTestPaths(t)
		host := newFakeUpdateHost()
		host.running = true
		target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
		request := UpdateRequest{
			RequestID: "update-request-bad-" + kind,
			Version:   target.version,
			Platform:  UpdatePlatform,
			Arch:      UpdateArch,
			Checksum:  target.checksum,
		}
		metadata := signedManifest(t, key, target)
		artifact := target.artifact
		switch kind {
		case "signature":
			metadata = []byte(strings.Replace(string(metadata), "0.9.0", "0.9.1", 1))
		case "checksum":
			artifact = []byte("0.9.1")
		case "arch":
			other := target
			other.arch = "arm64"
			metadata = signedManifest(t, key, other)
		}
		if err := StageVerifiedFiles(paths, metadata, artifact); err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(request)
		if err := WriteUpdateRequest(paths, payload); err != nil {
			t.Fatal(err)
		}
		if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
			t.Fatalf("%s: expected failure", kind)
		}
		state := loadState(t, paths)
		if state.State != StateFailed {
			t.Fatalf("%s: state = %q", kind, state.State)
		}
		if got := readInstalled(t, paths); got != "0.8.0" {
			t.Fatalf("%s: installed changed to %q", kind, got)
		}
		if host.stopCalls != 0 || host.replaceCalls != 0 {
			t.Fatalf("%s: destructive operation happened: %+v", kind, host)
		}
		if _, err := os.Stat(StagedArtifactPath(paths)); !os.IsNotExist(err) {
			t.Fatalf("%s: staging not cleaned: %v", kind, err)
		}
	}
}

func TestDowngradeAndUnauthorizedRollbackRejected(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	downgrade := newTestRelease(t, "0.7.0", []byte("0.7.0"))
	request := UpdateRequest{
		RequestID: "update-request-downgrade",
		Version:   downgrade.version,
		Platform:  UpdatePlatform,
		Arch:      UpdateArch,
		Checksum:  downgrade.checksum,
	}
	stageUpdate(t, paths, key, downgrade, request)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); !errors.Is(err, ErrDowngradeRejected) {
		t.Fatalf("expected downgrade rejection, got %v", err)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed changed: %q", got)
	}
	if host.stopCalls != 0 {
		t.Fatal("downgrade must not stop service")
	}
	// Rollback without retained backup metadata is rejected.
	rollback := UpdateRequest{
		RequestID:       "update-request-rollback-bad",
		Version:         "0.7.0",
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        downgrade.checksum,
		Operation:       OperationRollback,
		RollbackVersion: "0.8.0",
	}
	stageUpdate(t, paths, key, downgrade, rollback)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected rollback without backup rejection")
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed changed: %q", got)
	}
}

func TestExplicitRollbackOperationRestoresRetainedKnownGood(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	// Complete an update 0.8.0 -> 0.9.0 so backup metadata holds 0.8.0.
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	newRelease := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	updateRequest := UpdateRequest{
		RequestID: "update-request-rollback-base",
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
	// Now explicit rollback to 0.8.0.
	rollbackRequest := UpdateRequest{
		RequestID:       "update-request-rollback-ok",
		Version:         oldRelease.version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        oldRelease.checksum,
		Operation:       OperationRollback,
		RollbackVersion: "0.9.0",
	}
	stageUpdate(t, paths, key, oldRelease, rollbackRequest)
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatalf("rollback apply failed: %v", err)
	}
	state := loadState(t, paths)
	if state.State != StateAwaitingConfirmation || state.Operation != OperationRollback {
		t.Fatalf("state = %+v", state)
	}
	if got := readInstalled(t, paths); got != "0.8.0" {
		t.Fatalf("installed = %q, want 0.8.0", got)
	}
	if _, err := os.Stat(SafetyArtifactPath(paths)); err != nil {
		t.Fatalf("rollback safety backup missing: %v", err)
	}
	if err := ConfirmAfterServerHandshake(paths, "0.8.0"); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	state = loadState(t, paths)
	if state.State != StateRolledBack {
		t.Fatalf("state = %q, want rolled_back", state.State)
	}
	if _, err := os.Stat(StagedArtifactPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staging not cleaned: %v", err)
	}
}

func TestExplicitRollbackPersistsAwaitingConfirmationBeforeRestart(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	newRelease := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	updateRequest := UpdateRequest{
		RequestID: "update-request-rollback-awake-base",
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
	rollbackRequest := UpdateRequest{
		RequestID:       "update-request-rollback-awake",
		Version:         oldRelease.version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        oldRelease.checksum,
		Operation:       OperationRollback,
		RollbackVersion: "0.9.0",
	}
	stageUpdate(t, paths, key, oldRelease, rollbackRequest)
	ops := host.ops()
	originalStart := ops.StartService
	rollbackStartSeen := false
	ops.StartService = func(name string, timeout time.Duration) error {
		state := loadState(t, paths)
		if state.Operation == OperationRollback {
			rollbackStartSeen = true
			if state.State != StateAwaitingConfirmation {
				return fmt.Errorf("rollback service started before awaiting_confirmation persisted: state=%s", state.State)
			}
		}
		return originalStart(name, timeout)
	}
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), ops); err != nil {
		t.Fatalf("explicit rollback apply failed: %v", err)
	}
	if !rollbackStartSeen {
		t.Fatal("rollback service start was not observed")
	}
	state := loadState(t, paths)
	if state.State != StateAwaitingConfirmation || state.Operation != OperationRollback {
		t.Fatalf("state = %+v, want awaiting_confirmation for rollback", state)
	}
	if err := ConfirmAfterServerHandshake(paths, "0.8.0"); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if state = loadState(t, paths); state.State != StateRolledBack {
		t.Fatalf("state = %q, want rolled_back", state.State)
	}
}

func TestRollbackOperationFailureRestoresCurrentBinaryAndNeverLoops(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	newRelease := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	updateRequest := UpdateRequest{
		RequestID: "update-request-rbfail-base",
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
	rollbackRequest := UpdateRequest{
		RequestID:       "update-request-rbfail",
		Version:         oldRelease.version,
		Platform:        UpdatePlatform,
		Arch:            UpdateArch,
		Checksum:        oldRelease.checksum,
		Operation:       OperationRollback,
		RollbackVersion: "0.9.0",
	}
	stageUpdate(t, paths, key, oldRelease, rollbackRequest)
	host.failVerify = true
	replaceBefore := host.replaceCalls
	if err := HandleUpdateRequestWithOps(context.Background(), paths, logging.New("error"), host.ops()); err == nil {
		t.Fatal("expected explicit rollback failure")
	}
	state := loadState(t, paths)
	if state.State != StateFailed {
		t.Fatalf("state = %q, want failed", state.State)
	}
	if got := readInstalled(t, paths); got != "0.9.0" {
		t.Fatalf("safety restore expected 0.9.0, got %q", got)
	}
	// Replacements: rollback install + safety restore = 2 for this request.
	if host.replaceCalls-replaceBefore != 2 {
		t.Fatalf("expected two replacements, got %d", host.replaceCalls-replaceBefore)
	}
	if !strings.Contains(state.Detail, "previous binary restored") {
		t.Fatalf("unexpected detail %q", state.Detail)
	}
	after := host.replaceCalls
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if host.replaceCalls != after {
		t.Fatal("failed rollback must not loop")
	}
}

func TestCrashRecoveryAndCorruptState(t *testing.T) {
	key := newTestSigningKey(t)
	withTrustedKeys(t, key.pem)
	// 1) Interrupted during restarting after replacement completed.
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	host.running = true
	target := newTestRelease(t, "0.9.0", []byte("0.9.0"))
	oldRelease := newTestRelease(t, "0.8.0", []byte("0.8.0"))
	if err := ensureProtectedDir(paths.UpdateDir); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("0.8.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := saveBackupMetadata(paths, BackupMetadata{
		SchemaVersion: 1, Version: "0.8.0", Checksum: oldRelease.checksum, SizeBytes: 5, SavedAt: 1, RequestID: "update-request-crash1",
	}); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(paths.InstallBinary, []byte("0.9.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := SaveUpdateState(paths, UpdateState{
		SchemaVersion:   1,
		RequestID:       "update-request-crash1",
		Operation:       OperationUpdate,
		State:           StateRestarting,
		Version:         "0.9.0",
		Checksum:        target.checksum,
		PreviousVersion: "0.8.0",
		UpdatedAt:       1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	state := loadState(t, paths)
	if state.State != StateAwaitingConfirmation {
		t.Fatalf("recovered state = %q, want awaiting_confirmation", state.State)
	}
	if !host.running {
		t.Fatal("service not restarted during recovery")
	}
	// 2) Interrupted during installing before replacement completed -> restore backup.
	paths2, _ := updateTestPaths(t)
	host2 := newFakeUpdateHost()
	host2.running = true
	if err := ensureProtectedDir(paths2.UpdateDir); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(BackupArtifactPath(paths2), []byte("0.8.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := saveBackupMetadata(paths2, BackupMetadata{
		SchemaVersion: 1, Version: "0.8.0", Checksum: oldRelease.checksum, SizeBytes: 5, SavedAt: 1, RequestID: "update-request-crash2",
	}); err != nil {
		t.Fatal(err)
	}
	if err := SaveUpdateState(paths2, UpdateState{
		SchemaVersion:   1,
		RequestID:       "update-request-crash2",
		Operation:       OperationUpdate,
		State:           StateInstalling,
		Version:         "0.9.0",
		Checksum:        target.checksum,
		PreviousVersion: "0.8.0",
		UpdatedAt:       1,
	}); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths2, logging.New("error"), host2.ops()); err != nil {
		t.Fatal(err)
	}
	state = loadState(t, paths2)
	if state.State != StateRolledBack {
		t.Fatalf("state = %q, want rolled_back", state.State)
	}
	if got := readInstalled(t, paths2); got != "0.8.0" {
		t.Fatalf("installed = %q", got)
	}
	// 3) Corrupt durable state is recovered fail-closed without touching binary.
	paths3, _ := updateTestPaths(t)
	host3 := newFakeUpdateHost()
	host3.running = true
	if err := os.MkdirAll(filepath.Dir(paths3.UpdateState), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(paths3.UpdateState, []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ensureProtectedDir(paths3.UpdateDir); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(StagedArtifactPath(paths3), []byte("stale"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths3, logging.New("error"), host3.ops()); err != nil {
		t.Fatal(err)
	}
	state = loadState(t, paths3)
	if state.State != StateFailed || !strings.Contains(state.Detail, "corrupt") {
		t.Fatalf("corrupt recovery state = %+v", state)
	}
	if got := readInstalled(t, paths3); got != "0.8.0" {
		t.Fatalf("corrupt state touched binary: %q", got)
	}
	if _, err := os.Stat(StagedArtifactPath(paths3)); !os.IsNotExist(err) {
		t.Fatalf("stale staging not cleaned: %v", err)
	}
}

func TestStaleStagingCleanedOnHelperStartup(t *testing.T) {
	paths, _ := updateTestPaths(t)
	host := newFakeUpdateHost()
	if err := StageVerifiedFiles(paths, []byte("{}"), []byte("staged")); err != nil {
		t.Fatal(err)
	}
	if err := writePlatformFile(BackupArtifactPath(paths), []byte("backup"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), host.ops()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(StagedArtifactPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staged artifact not cleaned: %v", err)
	}
	if _, err := os.Stat(StagedMetadataPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staged metadata not cleaned: %v", err)
	}
	if _, err := os.Stat(BackupArtifactPath(paths)); err != nil {
		t.Fatalf("backup must be preserved: %v", err)
	}
}

func TestServiceReconcileHandlerRunsWithoutRequest(t *testing.T) {
	paths, _ := updateTestPaths(t)
	called := 0
	service := &Service{
		Paths:  paths,
		Logger: logging.New("error"),
		Ops: Operations{
			ServiceExists: func(string) bool { return false },
			RemoveFile:    removeFixedFile,
		},
		ReconcileHandler: func(context.Context, Paths, *logging.Logger) error {
			called++
			return nil
		},
	}
	if _, err := service.processOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if called != 1 {
		t.Fatalf("reconcile handler calls = %d, want 1", called)
	}
	defaults := NewDefaultService(logging.New("error"))
	if defaults.UpdateHandler == nil || defaults.ReconcileHandler == nil {
		t.Fatal("default helper service must wire both update handlers")
	}
}

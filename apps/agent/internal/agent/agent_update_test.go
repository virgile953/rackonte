package agent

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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

type updateTestSigning struct {
	private ed25519.PrivateKey
	pem     string
}

func newAgentUpdateSigning(t *testing.T) updateTestSigning {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	return updateTestSigning{
		private: private,
		pem:     string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})),
	}
}

func agentSignedManifest(t *testing.T, signing updateTestSigning, version string, artifact []byte) []byte {
	t.Helper()
	digest := sha256.Sum256(artifact)
	releases := []map[string]any{{
		"version":         version,
		"platform":        "windows",
		"arch":            "amd64",
		"checksum":        hex.EncodeToString(digest[:]),
		"sizeBytes":       len(artifact),
		"protocolVersion": 1,
		"buildTimestamp":  1_700_000_000_000,
		"artifactFile":    "monitoring-agent-" + version + "-windows-amd64.exe",
		"channel":         "stable",
	}}
	releasesRaw, err := json.Marshal(releases)
	if err != nil {
		t.Fatal(err)
	}
	signature := ed25519.Sign(signing.private, releasesRaw)
	raw, err := json.MarshalIndent(map[string]any{
		"releases":  json.RawMessage(releasesRaw),
		"signature": base64.StdEncoding.EncodeToString(signature),
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func agentArtifactDigest(data []byte) string {
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func agentUpdateTestPaths(t *testing.T) updater.Paths {
	t.Helper()
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	return updater.Paths{
		ConfigPath:      filepath.Join(dataDir, "agent.json"),
		DataDir:         dataDir,
		InstallBinary:   filepath.Join(root, "install", "monitoring-agent.exe"),
		UpdateDir:       filepath.Join(dataDir, "updates"),
		UpdateRequest:   filepath.Join(dataDir, "state", "update-request.json"),
		UpdateState:     filepath.Join(dataDir, "state", "update-state.json"),
		UninstallMarker: filepath.Join(dataDir, "uninstall-request"),
		HelperService:   "RackonteAgentUpdater",
		AgentService:    "RackonteAgent",
	}
}

func withAgentUpdateSeams(
	t *testing.T,
	paths updater.Paths,
	version string,
	helperOK bool,
) {
	t.Helper()
	oldPlatform := agentUpdatePlatformOS
	oldArch := agentUpdateHostArch
	oldHelper := agentUpdateHelperStatus
	oldKeys := agentUpdateTrustedKeys
	oldPaths := fixedAgentUpdatePaths
	oldVersion := agentUpdateCurrentVersion
	oldFree := agentUpdateFreeDisk
	oldClient := newAgentUpdateHTTPClientFn
	oldTrusted := updater.TrustedReleasePublicKeys

	agentUpdatePlatformOS = func() string { return protocol.PlatformWindows }
	agentUpdateHostArch = func() string { return "x86_64" }
	agentUpdateHelperStatus = func() (bool, string) {
		if helperOK {
			return true, "test helper operational"
		}
		return false, "helper not installed"
	}
	agentUpdateTrustedKeys = func() bool { return true }
	fixedAgentUpdatePaths = func() updater.Paths { return paths }
	agentUpdateCurrentVersion = func() string { return version }
	agentUpdateFreeDisk = func(string) (uint64, error) { return 1 << 40, nil }
	newAgentUpdateHTTPClientFn = defaultAgentUpdateHTTPClient
	t.Cleanup(func() {
		agentUpdatePlatformOS = oldPlatform
		agentUpdateHostArch = oldArch
		agentUpdateHelperStatus = oldHelper
		agentUpdateTrustedKeys = oldKeys
		fixedAgentUpdatePaths = oldPaths
		agentUpdateCurrentVersion = oldVersion
		agentUpdateFreeDisk = oldFree
		newAgentUpdateHTTPClientFn = oldClient
		updater.TrustedReleasePublicKeys = oldTrusted
	})
}

func TestAgentUpdateCapabilityRequiresOperationalHelperPolicyAndPlatform(t *testing.T) {
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	cfg := config.Defaults()
	capabilities := agentCapabilities(&cfg, uninstallPaths{})
	if !hasCapabilityForUpdateTest(capabilities, protocol.CapabilityAgentUpdateV1) {
		t.Fatalf("agent_update.v1 missing when mechanism operational: %v", capabilities)
	}
	if !hasCapabilityForUpdateTest(capabilities, "commands") {
		t.Fatalf("commands capability required: %v", capabilities)
	}

	// Local restriction disables capability.
	restricted := cfg.Clone()
	restricted.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	if hasCapabilityForUpdateTest(agentCapabilities(&restricted, uninstallPaths{}), protocol.CapabilityAgentUpdateV1) {
		t.Fatal("agent_update.v1 advertised while remote management is disabled")
	}

	// Missing helper disables capability.
	withAgentUpdateSeams(t, paths, "0.8.0", false)
	if hasCapabilityForUpdateTest(agentCapabilities(&cfg, uninstallPaths{}), protocol.CapabilityAgentUpdateV1) {
		t.Fatal("agent_update.v1 advertised without operational helper")
	}

	// Missing trusted keys disables capability.
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	agentUpdateTrustedKeys = func() bool { return false }
	if hasCapabilityForUpdateTest(agentCapabilities(&cfg, uninstallPaths{}), protocol.CapabilityAgentUpdateV1) {
		t.Fatal("agent_update.v1 advertised without trusted release keys")
	}

	// Non-Windows platform or non-amd64 disables capability.
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	agentUpdatePlatformOS = func() string { return protocol.PlatformLinux }
	if hasCapabilityForUpdateTest(agentCapabilities(&cfg, uninstallPaths{}), protocol.CapabilityAgentUpdateV1) {
		t.Fatal("agent_update.v1 advertised on Linux")
	}
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	agentUpdateHostArch = func() string { return "aarch64" }
	if hasCapabilityForUpdateTest(agentCapabilities(&cfg, uninstallPaths{}), protocol.CapabilityAgentUpdateV1) {
		t.Fatal("agent_update.v1 advertised on non-amd64")
	}
}

func TestAgentUpdateCommandStagesVerifiedFilesThroughMachineBoundRoute(t *testing.T) {
	signing := newAgentUpdateSigning(t)
	updater.TrustedReleasePublicKeys = []string{signing.pem}
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	artifact := []byte("windows-agent-0.9.0-payload")
	metadata := agentSignedManifest(t, signing, "0.9.0", artifact)
	checksum := agentArtifactDigest(artifact)
	credential := strings.Repeat("m", 40)
	var metadataAuth atomic.Value
	var artifactAuth atomic.Value
	var metadataPath atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/api/v1/agent-updates/update-request-0001/metadata":
			metadataAuth.Store(request.Header.Get("Authorization"))
			metadataPath.Store(request.URL.String())
			writer.Header().Set("content-type", "application/json")
			_, _ = writer.Write(metadata)
		case "/api/v1/agent-updates/update-request-0001/artifact":
			artifactAuth.Store(request.Header.Get("Authorization"))
			writer.Header().Set("content-length", strconv.Itoa(len(artifact)))
			_, _ = writer.Write(artifact)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()

	cfg := config.Defaults()
	cfg.ServerURL = server.URL
	cfg.MachineID = "machine-test"
	cfg.Credential = credential
	cfg.DataDir = paths.DataDir
	logger := logging.New("error")
	runtime := New(cfg, logger)
	command := protocol.AgentCommand{
		RequestID: "update-request-0001",
		Command:   "agent_update",
		Payload: map[string]any{
			"requestId": "update-request-0001",
			"version":   "0.9.0",
			"platform":  "windows",
			"arch":      "amd64",
			"checksum":  checksum,
		},
	}
	result, err := runtime.handleAgentUpdateCommand(context.Background(), command)
	if err != nil {
		t.Fatalf("handleAgentUpdateCommand: %v", err)
	}
	if result["requested"] != true || result["version"] != "0.9.0" {
		t.Fatalf("unexpected result: %+v", result)
	}
	if got, _ := metadataAuth.Load().(string); got != "Bearer "+credential {
		t.Fatalf("metadata Authorization header = %q", got)
	}
	if got, _ := artifactAuth.Load().(string); got != "Bearer "+credential {
		t.Fatalf("artifact Authorization header = %q", got)
	}
	if got, _ := metadataPath.Load().(string); strings.Contains(got, credential) {
		t.Fatalf("machine credential leaked into URL: %q", got)
	}
	requestRaw, err := updater.ReadUpdateRequest(paths)
	if err != nil {
		t.Fatalf("ReadUpdateRequest: %v", err)
	}
	request, err := updater.ParseUpdateRequest(requestRaw)
	if err != nil || request.RequestID != "update-request-0001" || request.Version != "0.9.0" {
		t.Fatalf("staged request = %+v err=%v", request, err)
	}
	if strings.Contains(string(requestRaw), credential) {
		t.Fatal("credential leaked into update request")
	}
	state, existed, err := updater.LoadUpdateState(paths)
	if err != nil || !existed || state.State != updater.StateVerifying {
		t.Fatalf("durable state = %+v existed=%v err=%v", state, existed, err)
	}
	if strings.Contains(mustReadFile(t, paths.UpdateState), credential) {
		t.Fatal("credential leaked into update state")
	}
	if _, err := os.Stat(updater.StagedArtifactPath(paths)); err != nil {
		t.Fatalf("staged artifact missing: %v", err)
	}
	if _, err := os.Stat(updater.StagedMetadataPath(paths)); err != nil {
		t.Fatalf("staged metadata missing: %v", err)
	}
	// Duplicate and concurrent requests are rejected without another download.
	if _, err := runtime.handleAgentUpdateCommand(context.Background(), command); err == nil {
		t.Fatal("expected duplicate request rejection")
	}
	concurrent := command
	concurrent.Payload = map[string]any{
		"requestId": "update-request-0002",
		"version":   "0.9.0",
		"platform":  "windows",
		"arch":      "amd64",
		"checksum":  checksum,
	}
	if _, err := runtime.handleAgentUpdateCommand(context.Background(), concurrent); err == nil {
		t.Fatal("expected concurrent update rejection")
	}
	// Announcement reports durable state.
	report := runtime.buildAgentUpdateAnnouncement()
	if report == nil || report.RequestID != "update-request-0001" || report.State != updater.StateVerifying {
		t.Fatalf("announcement report = %+v", report)
	}
}

func TestAgentUpdateCommandRejectsStrictPayloadPolicyAndBadMetadata(t *testing.T) {
	signing := newAgentUpdateSigning(t)
	updater.TrustedReleasePublicKeys = []string{signing.pem}
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	artifact := []byte("windows-agent-0.9.0-payload")
	checksum := agentArtifactDigest(artifact)
	validMetadata := agentSignedManifest(t, signing, "0.9.0", artifact)
	var metadataToServe atomic.Value
	metadataToServe.Store(validMetadata)
	var artifactToServe atomic.Value
	artifactToServe.Store(artifact)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch {
		case strings.HasSuffix(request.URL.Path, "/metadata"):
			_, _ = writer.Write(metadataToServe.Load().([]byte))
		case strings.HasSuffix(request.URL.Path, "/artifact"):
			_, _ = writer.Write(artifactToServe.Load().([]byte))
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = server.URL
	cfg.MachineID = "machine-test"
	cfg.Credential = strings.Repeat("s", 40)
	cfg.DataDir = paths.DataDir
	runtime := New(cfg, logging.New("error"))

	basePayload := func() map[string]any {
		return map[string]any{
			"requestId": "update-request-0003",
			"version":   "0.9.0",
			"platform":  "windows",
			"arch":      "amd64",
			"checksum":  checksum,
		}
	}
	run := func(payload map[string]any) (map[string]any, error) {
		return runtime.handleAgentUpdateCommand(context.Background(), protocol.AgentCommand{
			RequestID: "update-request-0003",
			Command:   "agent_update",
			Payload:   payload,
		})
	}
	// Unknown fields (URL/path/args/command) are strictly rejected.
	for _, extra := range []string{"url", "path", "args", "command", "installerArgs"} {
		payload := basePayload()
		payload[extra] = "https://evil.example/agent.exe"
		if _, err := run(payload); err == nil {
			t.Errorf("expected payload rejection for extra field %s", extra)
		}
	}
	// Unauthorized downgrade rejected before download.
	downgrade := basePayload()
	downgrade["version"] = "0.7.0"
	downgrade["checksum"] = strings.Repeat("a", 64)
	if _, err := run(downgrade); err == nil || !strings.Contains(err.Error(), "downgrade") {
		t.Fatalf("expected downgrade rejection, got %v", err)
	}
	// Local restriction blocks execution.
	restricted := cfg.Clone()
	restricted.LocalRestrictions = &config.LocalRestrictions{DisableRemoteManagement: true}
	runtimeRestricted := New(restricted, logging.New("error"))
	if _, err := runtimeRestricted.handleAgentUpdateCommand(context.Background(), protocol.AgentCommand{
		RequestID: "update-request-0004",
		Command:   "agent_update",
		Payload:   basePayload(),
	}); err == nil || !strings.Contains(err.Error(), "remote management is disabled") {
		t.Fatalf("expected local restriction error, got %v", err)
	}
	// Tampered metadata signature fails closed and cleans staging.
	metadataToServe.Store([]byte(strings.Replace(string(validMetadata), "0.9.0", "0.9.1", 1)))
	if _, err := run(basePayload()); err == nil {
		t.Fatal("expected invalid signature failure")
	}
	state, existed, err := updater.LoadUpdateState(paths)
	if err != nil || !existed || state.State != updater.StateFailed {
		t.Fatalf("failed state = %+v existed=%v err=%v", state, existed, err)
	}
	if _, err := os.Stat(paths.UpdateRequest); !os.IsNotExist(err) {
		t.Fatalf("request should not be written on failure: %v", err)
	}
	if _, err := os.Stat(updater.StagedArtifactPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("staging should be cleaned on failure: %v", err)
	}
	// Tampered artifact checksum fails closed.
	metadataToServe.Store(validMetadata)
	artifactToServe.Store([]byte("windows-agent-0.9.1-payload"))
	if _, err := run(basePayload()); err == nil {
		t.Fatal("expected artifact checksum failure")
	}
	if _, err := os.Stat(paths.UpdateRequest); !os.IsNotExist(err) {
		t.Fatalf("request should not be written on checksum failure: %v", err)
	}
}

func TestAgentUpdateConfirmAfterHandshakeWritesFixedConfirmation(t *testing.T) {
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.9.0", true)
	if err := os.MkdirAll(filepath.Dir(paths.UpdateState), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := updater.SaveUpdateState(paths, updater.UpdateState{
		SchemaVersion: 1,
		RequestID:     "update-request-0005",
		Operation:     updater.OperationUpdate,
		State:         updater.StateAwaitingConfirmation,
		Version:       "0.9.0",
		Checksum:      strings.Repeat("a", 64),
		UpdatedAt:     1,
	}); err != nil {
		t.Fatal(err)
	}
	// Mismatched running version must not confirm.
	if err := updater.ConfirmAfterServerHandshake(paths, "0.8.0"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(updater.ConfirmationPath(paths)); !os.IsNotExist(err) {
		t.Fatalf("confirmation written for mismatched version: %v", err)
	}
	if err := updater.ConfirmAfterServerHandshake(paths, "0.9.0"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(updater.ConfirmationPath(paths))
	if err != nil {
		t.Fatalf("read confirmation: %v", err)
	}
	if !strings.Contains(string(raw), `"requestId":"update-request-0005"`) {
		t.Fatalf("unexpected confirmation: %s", raw)
	}
}

func TestAgentWaitsForStableHelperUpdateStateBeforeAnnouncement(t *testing.T) {
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.9.0", true)
	oldTimeout, oldPoll := agentUpdateStateWaitTimeout, agentUpdateStatePollDelay
	agentUpdateStateWaitTimeout = 2 * time.Second
	agentUpdateStatePollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		agentUpdateStateWaitTimeout = oldTimeout
		agentUpdateStatePollDelay = oldPoll
	})
	initial := updater.UpdateState{
		SchemaVersion:   updater.UpdateStateSchemaVersion,
		RequestID:       "update-request-wait",
		Operation:       updater.OperationUpdate,
		State:           updater.StateRollingBack,
		Version:         "0.9.0",
		PreviousVersion: "0.8.0",
		Detail:          "rolling back",
		UpdatedAt:       1,
	}
	if err := updater.SaveUpdateState(paths, initial); err != nil {
		t.Fatal(err)
	}
	cfg := config.Defaults()
	runtime := New(cfg, logging.New("error"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runtime.rootCtx = ctx
	go func() {
		time.Sleep(60 * time.Millisecond)
		next := initial
		next.State = updater.StateRolledBack
		next.Detail = "rollback complete"
		next.UpdatedAt = 2
		_ = updater.SaveUpdateState(paths, next)
	}()
	start := time.Now()
	runtime.waitForStableAgentUpdateState()
	if elapsed := time.Since(start); elapsed < 40*time.Millisecond {
		t.Fatalf("announcement wait returned before transient helper state settled (%s)", elapsed)
	}
	report := runtime.buildAgentUpdateAnnouncement()
	if report == nil || report.RequestID != "update-request-wait" || report.State != updater.StateRolledBack {
		t.Fatalf("announcement report = %+v, want settled rolled_back state", report)
	}
	// awaiting_confirmation is already stable and must not be delayed.
	if err := updater.SaveUpdateState(paths, updater.UpdateState{
		SchemaVersion:   updater.UpdateStateSchemaVersion,
		RequestID:       "update-request-wait",
		Operation:       updater.OperationUpdate,
		State:           updater.StateAwaitingConfirmation,
		Version:         "0.9.0",
		PreviousVersion: "0.8.0",
		Detail:          "waiting for server confirmation",
		UpdatedAt:       3,
	}); err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	runtime.waitForStableAgentUpdateState()
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("awaiting_confirmation announcement was unnecessarily delayed (%s)", elapsed)
	}
	report = runtime.buildAgentUpdateAnnouncement()
	if report == nil || report.State != updater.StateAwaitingConfirmation {
		t.Fatalf("announcement report = %+v, want awaiting_confirmation", report)
	}
}

func TestAgentAcceptsFollowUpRollbackAfterAwaitingConfirmationFinalizes(t *testing.T) {
	signing := newAgentUpdateSigning(t)
	oldTrusted := updater.TrustedReleasePublicKeys
	updater.TrustedReleasePublicKeys = []string{signing.pem}
	t.Cleanup(func() { updater.TrustedReleasePublicKeys = oldTrusted })
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.9.0", true)
	oldWait, oldPoll := agentUpdateFinalizationWaitTimeout, agentUpdateFinalizationPollDelay
	agentUpdateFinalizationWaitTimeout = 3 * time.Second
	agentUpdateFinalizationPollDelay = 10 * time.Millisecond
	t.Cleanup(func() {
		agentUpdateFinalizationWaitTimeout = oldWait
		agentUpdateFinalizationPollDelay = oldPoll
	})

	artifact := []byte("windows-agent-0.7.99-followup-payload")
	checksum := agentArtifactDigest(artifact)
	metadata := agentSignedManifest(t, signing, "0.7.99", artifact)
	rollbackRequestID := "rollback-request-0001"
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch {
		case strings.HasSuffix(request.URL.Path, "/"+rollbackRequestID+"/metadata"):
			writer.Header().Set("content-type", "application/json")
			_, _ = writer.Write(metadata)
		case strings.HasSuffix(request.URL.Path, "/"+rollbackRequestID+"/artifact"):
			writer.Header().Set("content-length", strconv.Itoa(len(artifact)))
			_, _ = writer.Write(artifact)
		default:
			http.NotFound(writer, request)
		}
	}))
	defer server.Close()
	cfg := config.Defaults()
	cfg.ServerURL = server.URL
	cfg.MachineID = "machine-test"
	cfg.Credential = strings.Repeat("f", 40)
	cfg.DataDir = paths.DataDir
	runtime := New(cfg, logging.New("error"))

	// Reproduce the FINAL6 race: server marked the update completed on
	// hello_ok and the agent recorded a matching confirmation file, while the
	// helper still has awaiting_confirmation durable state at command time.
	previousRequestID := "update-request-followup-old"
	if err := updater.SaveUpdateState(paths, updater.UpdateState{
		SchemaVersion:   updater.UpdateStateSchemaVersion,
		RequestID:       previousRequestID,
		Operation:       updater.OperationUpdate,
		State:           updater.StateAwaitingConfirmation,
		Version:         "0.9.0",
		Checksum:        strings.Repeat("a", 64),
		PreviousVersion: "0.7.99",
		Detail:          "waiting for server confirmation",
		UpdatedAt:       time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := updater.ConfirmAfterServerHandshake(paths, "0.9.0"); err != nil {
		t.Fatal(err)
	}
	// Replaying the same request identity remains idempotently rejected even
	// while awaiting_confirmation/finalization.
	if err := runtime.ensureNoActiveAgentUpdate(paths, updater.UpdateRequest{RequestID: previousRequestID}); err == nil ||
		!strings.Contains(err.Error(), "duplicate update request rejected") {
		t.Fatalf("same-request retry during awaiting_confirmation expected duplicate rejection, got %v", err)
	}

	// Simulate the privileged helper finalizing after seeing the confirmation.
	// Delay until after the agent has observed the awaiting state, released
	// the update lock, and entered its bounded finalization wait.
	finalizeDone := make(chan error, 1)
	go func() {
		time.Sleep(80 * time.Millisecond)
		deadline := time.Now().Add(2 * time.Second)
		for {
			err := updater.ReconcileUpdateWithOps(context.Background(), paths, logging.New("error"), updater.UpdateOps{
				RemoveFile: func(path string) error {
					if removeErr := os.Remove(path); removeErr != nil && !os.IsNotExist(removeErr) {
						return removeErr
					}
					return nil
				},
			})
			if err == nil {
				if state, existed, loadErr := updater.LoadUpdateState(paths); loadErr == nil && existed && state.State == updater.StateCompleted {
					finalizeDone <- nil
					return
				}
			} else if !errors.Is(err, updater.ErrUpdateBusy) {
				finalizeDone <- err
				return
			}
			if time.Now().After(deadline) {
				finalizeDone <- errors.New("helper did not finalize awaiting_confirmation in time")
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	result, err := runtime.handleAgentUpdateCommand(context.Background(), protocol.AgentCommand{
		RequestID: rollbackRequestID,
		Command:   "agent_update",
		Payload: map[string]any{
			"requestId":       rollbackRequestID,
			"version":         "0.7.99",
			"platform":        "windows",
			"arch":            "amd64",
			"checksum":        checksum,
			"operation":       "rollback",
			"rollbackVersion": "0.9.0",
		},
	})
	if err != nil {
		t.Fatalf("follow-up rollback rejected while helper finalized: %v", err)
	}
	if result["requested"] != true || result["operation"] != "rollback" {
		t.Fatalf("unexpected follow-up rollback result: %+v", result)
	}
	select {
	case err := <-finalizeDone:
		if err != nil {
			t.Fatalf("helper finalize: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("helper finalize goroutine did not finish")
	}
	state, existed, err := updater.LoadUpdateState(paths)
	if err != nil || !existed {
		t.Fatalf("load update state: existed=%v err=%v", existed, err)
	}
	if state.RequestID != rollbackRequestID || state.Operation != updater.OperationRollback || state.State != updater.StateVerifying {
		t.Fatalf("follow-up state = %+v, want verifying rollback %s", state, rollbackRequestID)
	}
	foundPreviousCompleted := false
	for _, entry := range state.Recent {
		if entry.RequestID == previousRequestID && entry.State == updater.StateCompleted {
			foundPreviousCompleted = true
			break
		}
	}
	if !foundPreviousCompleted {
		t.Fatalf("previous completed update missing from history: %+v", state.Recent)
	}

	// Retrying the same active rollback request preserves idempotent rejection.
	if _, err := runtime.handleAgentUpdateCommand(context.Background(), protocol.AgentCommand{
		RequestID: rollbackRequestID,
		Command:   "agent_update",
		Payload: map[string]any{
			"requestId":       rollbackRequestID,
			"version":         "0.7.99",
			"platform":        "windows",
			"arch":            "amd64",
			"checksum":        checksum,
			"operation":       "rollback",
			"rollbackVersion": "0.9.0",
		},
	}); err == nil || !strings.Contains(err.Error(), "duplicate update request rejected") {
		t.Fatalf("same-request retry expected duplicate rejection, got %v", err)
	}
}

func TestAgentUpdateRollbackPayloadPolicy(t *testing.T) {
	request := updater.UpdateRequest{
		RequestID:       "update-request-rollback",
		Version:         "0.8.0",
		Platform:        "windows",
		Arch:            "amd64",
		Checksum:        strings.Repeat("a", 64),
		Operation:       updater.OperationRollback,
		RollbackVersion: "0.9.0",
	}
	if err := validateAgentUpdateVersionPolicy(request, "0.9.0"); err != nil {
		t.Fatalf("valid rollback policy rejected: %v", err)
	}
	bad := request
	bad.RollbackVersion = "0.8.5"
	if err := validateAgentUpdateVersionPolicy(bad, "0.9.0"); err == nil {
		t.Fatal("expected rollbackVersion mismatch rejection")
	}
	bad = request
	bad.Version = "0.9.5"
	if err := validateAgentUpdateVersionPolicy(bad, "0.9.0"); err == nil {
		t.Fatal("expected rollback target newer-than-installed rejection")
	}
}

func TestAgentUpdateCommandReturnsSanitizedCommandResult(t *testing.T) {
	paths := agentUpdateTestPaths(t)
	withAgentUpdateSeams(t, paths, "0.8.0", false)
	cfg := config.Defaults()
	cfg.ServerURL = "https://agents.example.test"
	cfg.MachineID = "machine-test"
	cfg.Credential = strings.Repeat("z", 40)
	cfg.DataDir = paths.DataDir
	runtime := New(cfg, logging.New("error"))
	runtime.rootCtx = context.Background()
	runtime.bootID = "boot-test"
	runtime.sessionID = "session-test"
	session := &agentSession{
		send: make(chan []byte, 4),
		done: make(chan struct{}),
	}
	session.announced.Store(true)
	runtime.session = session
	runtime.handleCommand(protocol.AgentCommand{
		RequestID: "update-request-0006",
		Command:   "agent_update",
		Payload: map[string]any{
			"requestId": "update-request-0006",
			"version":   "0.9.0",
			"platform":  "windows",
			"arch":      "amd64",
			"checksum":  strings.Repeat("a", 64),
		},
		Deadline: time.Now().Add(time.Minute).UnixMilli(),
	})
	select {
	case raw := <-session.send:
		var result protocol.CommandResultMessage
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		if result.Type != "command_result" || result.OK || result.RequestID != "update-request-0006" {
			t.Fatalf("unexpected command result: %+v", result)
		}
		if result.Error == nil || !strings.Contains(*result.Error, "agent updates are unavailable") {
			t.Fatalf("unexpected error: %v", result.Error)
		}
		if strings.Contains(*result.Error, cfg.Credential) {
			t.Fatal("credential leaked into command error")
		}
	default:
		t.Fatal("no command result was sent")
	}
	// Unknown payload fields are rejected without invoking the helper/download path.
	withAgentUpdateSeams(t, paths, "0.8.0", true)
	runtime.cfg.Store(&cfg)
	runtime.handleCommand(protocol.AgentCommand{
		RequestID: "update-request-0007",
		Command:   "agent_update",
		Payload: map[string]any{
			"requestId": "update-request-0007",
			"version":   "0.9.0",
			"platform":  "windows",
			"arch":      "amd64",
			"checksum":  strings.Repeat("a", 64),
			"url":       "https://evil.example/agent.exe",
		},
		Deadline: time.Now().Add(time.Minute).UnixMilli(),
	})
	select {
	case raw := <-session.send:
		var result protocol.CommandResultMessage
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		if result.OK || result.Error == nil || !strings.Contains(*result.Error, "invalid update request") {
			t.Fatalf("unexpected strict payload result: %+v", result)
		}
	default:
		t.Fatal("no command result was sent for strict payload rejection")
	}
}

func hasCapabilityForUpdateTest(capabilities []string, target string) bool {
	for _, capability := range capabilities {
		if capability == target {
			return true
		}
	}
	return false
}

func mustReadFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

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

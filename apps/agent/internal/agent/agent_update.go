package agent

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/buildinfo"
	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/enrollment"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
	"github.com/virgile953/rackonte/apps/agent/internal/protocol"
	"github.com/virgile953/rackonte/apps/agent/internal/shared"
	"github.com/virgile953/rackonte/apps/agent/internal/updater"
)

const (
	agentUpdateDownloadTimeout = 10 * time.Minute
	maxAgentUpdateErrorBytes   = 4 * 1024
)

// Injectable seams for tests and capability verification.
var (
	agentUpdatePlatformOS      = platform.Name
	agentUpdateHostArch        = platform.NormalizedArch
	agentUpdateHelperStatus    = updater.HelperOperational
	agentUpdateTrustedKeys     = updater.HasTrustedReleaseKeys
	fixedAgentUpdatePaths      = updater.DefaultPaths
	agentUpdateCurrentVersion  = func() string { return buildinfo.Version }
	agentUpdateFreeDisk        = updater.FreeDiskBytes
	agentUpdateNowMillis       = func() int64 { return time.Now().UnixMilli() }
	newAgentUpdateHTTPClientFn = defaultAgentUpdateHTTPClient
)

// agentUpdateOperational reports whether this host can truthfully advertise
// agent_update.v1: Windows amd64, privileged helper installed/operational,
// trusted release keys configured, mechanism paths valid, and local policy
// allowing remote management. commands is required in addition to this check.
func agentUpdateOperational(cfg *config.Config) (bool, string) {
	if agentUpdatePlatformOS() != protocol.PlatformWindows {
		return false, "agent updates are only supported on Windows"
	}
	if agentUpdateHostArch() != "x86_64" {
		return false, "Windows agent updates require amd64"
	}
	if cfg != nil && cfg.LocalRestrictions != nil && cfg.LocalRestrictions.DisableRemoteManagement {
		return false, "remote management is disabled by local configuration"
	}
	if !agentUpdateTrustedKeys() {
		return false, "no trusted release public key is configured"
	}
	if ok, detail := agentUpdateHelperStatus(); !ok {
		return false, detail
	}
	paths := fixedAgentUpdatePaths()
	if err := updater.ValidateProtectedHelperPaths(paths); err != nil {
		return false, "update paths are not protected: " + err.Error()
	}
	return true, "agent update helper is operational"
}

func defaultAgentUpdateHTTPClient(cfg config.Config) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.AllowInsecureTLS {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true} // #nosec G402 -- explicitly opt-in for self-signed agent ingress.
	}
	return &http.Client{
		Transport: transport,
		Timeout:   agentUpdateDownloadTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (runtime *Runtime) handleAgentUpdateCommand(
	ctx context.Context,
	command protocol.AgentCommand,
) (map[string]any, error) {
	cfg := runtime.cfg.Load()
	operational, detail := agentUpdateOperational(cfg)
	if !operational {
		return nil, fmt.Errorf("agent updates are unavailable: %s", detail)
	}
	request, err := updater.ParseUpdatePayload(command.Payload)
	if err != nil {
		return nil, err
	}
	request, err = updater.NormalizeUpdateRequest(request)
	if err != nil {
		return nil, err
	}
	currentVersion := agentUpdateCurrentVersion()
	if err := validateAgentUpdateVersionPolicy(request, currentVersion); err != nil {
		return nil, err
	}
	paths := fixedAgentUpdatePaths()
	if err := updater.ValidateProtectedHelperPaths(paths); err != nil {
		return nil, fmt.Errorf("update paths are not protected")
	}
	if _, _, err := updater.StagingPaths(paths); err != nil {
		return nil, fmt.Errorf("prepare protected update directory: %w", err)
	}

	releaseLock, err := updater.AcquireUpdateLock(paths)
	if err != nil {
		return nil, err
	}
	defer releaseLock()

	if err := runtime.ensureNoActiveAgentUpdate(paths, request); err != nil {
		return nil, err
	}

	state := updater.UpdateState{
		SchemaVersion:   updater.UpdateStateSchemaVersion,
		RequestID:       request.RequestID,
		Operation:       request.NormalizedOperation(),
		State:           updater.StateDownloading,
		Version:         request.Version,
		Checksum:        request.Checksum,
		PreviousVersion: currentVersion,
		Detail:          "downloading signed release metadata and artifact",
		UpdatedAt:       agentUpdateNowMillis(),
		RequestedAt:     agentUpdateNowMillis(),
	}
	if previous, existed, loadErr := updater.LoadUpdateState(paths); loadErr == nil && existed {
		state.Recent = append([]updater.StateHistory{}, previous.Recent...)
	}
	if err := updater.SaveUpdateState(paths, state); err != nil {
		return nil, fmt.Errorf("persist update state: %w", err)
	}

	failRequest := func(cause error) (map[string]any, error) {
		updater.RemoveStagedFiles(paths)
		_ = os.Remove(paths.UpdateRequest)
		state.State = updater.StateFailed
		state.Detail = shared.TruncateBytes(cause.Error(), updater.MaxStateDetail)
		state.UpdatedAt = agentUpdateNowMillis()
		state.Recent = append(state.Recent, updater.StateHistory{
			RequestID: request.RequestID,
			Operation: request.Operation,
			State:     updater.StateFailed,
			Version:   request.Version,
			Detail:    state.Detail,
			At:        state.UpdatedAt,
		})
		if len(state.Recent) > updater.MaxRecentRequests {
			state.Recent = state.Recent[len(state.Recent)-updater.MaxRecentRequests:]
		}
		_ = updater.SaveUpdateState(paths, state)
		return nil, fmt.Errorf("agent update failed: %s", sanitizeAgentUpdateError(cause))
	}

	base, err := enrollment.HTTPBaseFromServerURL(cfg.ServerURL)
	if err != nil {
		return failRequest(fmt.Errorf("invalid server URL"))
	}
	client := newAgentUpdateHTTPClientFn(*cfg)
	metadataRaw, err := downloadAgentUpdateMetadata(ctx, client, base, cfg.Credential, request.RequestID)
	if err != nil {
		return failRequest(err)
	}
	release, _, err := updater.SelectVerifiedRelease(metadataRaw, nil, request)
	if err != nil {
		return failRequest(fmt.Errorf("signed release metadata verification failed: %w", err))
	}
	if release.Version != request.Version || release.Checksum != request.Checksum {
		return failRequest(fmt.Errorf("signed release identity mismatch"))
	}
	if freeBytes, err := agentUpdateFreeDisk(paths.UpdateDir); err == nil {
		needed := uint64(release.SizeBytes) + updater.DefaultDiskSafetyMargin
		if freeBytes < needed {
			return failRequest(fmt.Errorf("insufficient disk space for verified update artifact"))
		}
	}

	state.State = updater.StateVerifying
	state.Detail = "verifying release metadata and artifact"
	state.UpdatedAt = agentUpdateNowMillis()
	if err := updater.SaveUpdateState(paths, state); err != nil {
		return failRequest(fmt.Errorf("persist update state: %w", err))
	}
	artifact, err := downloadAgentUpdateArtifact(ctx, client, base, cfg.Credential, request.RequestID, release)
	if err != nil {
		return failRequest(err)
	}
	if err := updater.StageVerifiedFiles(paths, metadataRaw, artifact); err != nil {
		return failRequest(fmt.Errorf("stage verified update files: %w", err))
	}
	state.State = updater.StateVerifying
	state.Detail = "staged for privileged helper verification"
	state.UpdatedAt = agentUpdateNowMillis()
	if err := updater.SaveUpdateState(paths, state); err != nil {
		return failRequest(fmt.Errorf("persist update state: %w", err))
	}
	requestPayload, err := json.Marshal(request)
	if err != nil {
		return failRequest(fmt.Errorf("encode update request"))
	}
	requestPayload = append(requestPayload, '\n')
	if err := updater.WriteUpdateRequest(paths, requestPayload); err != nil {
		return failRequest(fmt.Errorf("write update request: %w", err))
	}
	return map[string]any{
		"requested": true,
		"requestId": request.RequestID,
		"version":   request.Version,
		"operation": request.NormalizedOperation(),
		"state":     updater.StateVerifying,
	}, nil
}

func (runtime *Runtime) ensureNoActiveAgentUpdate(paths updater.Paths, request updater.UpdateRequest) error {
	state, existed, err := updater.LoadUpdateState(paths)
	if err != nil {
		return fmt.Errorf("durable update state is unreadable or corrupt")
	}
	if existed {
		if state.RequestID == request.RequestID {
			return fmt.Errorf("duplicate update request rejected")
		}
		for _, entry := range state.Recent {
			if entry.RequestID == request.RequestID {
				return fmt.Errorf("duplicate update request rejected")
			}
		}
		if updater.IsActiveState(state.State) {
			return fmt.Errorf("another agent update is already in progress")
		}
	}
	if _, err := os.Lstat(paths.UpdateRequest); err == nil {
		return fmt.Errorf("another agent update request is already pending")
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("update request path is unreadable")
	}
	_ = runtime
	return nil
}

func validateAgentUpdateVersionPolicy(request updater.UpdateRequest, currentVersion string) error {
	if !updaterRegexSemver(currentVersion) {
		return fmt.Errorf("installed agent version is invalid")
	}
	relation, err := updater.CompareSemver(request.Version, currentVersion)
	if err != nil {
		return fmt.Errorf("unable to compare agent versions")
	}
	switch request.NormalizedOperation() {
	case updater.OperationUpdate:
		if relation <= 0 {
			return fmt.Errorf("unauthorized downgrade or replay rejected")
		}
	case updater.OperationRollback:
		if request.RollbackVersion != currentVersion {
			return fmt.Errorf("rollbackVersion does not match installed agent version")
		}
		if relation >= 0 {
			return fmt.Errorf("unauthorized downgrade target rejected")
		}
	default:
		return fmt.Errorf("unsupported update operation")
	}
	return nil
}

func updaterRegexSemver(value string) bool {
	if len(value) == 0 || len(value) > 64 {
		return false
	}
	for _, part := range strings.SplitN(strings.SplitN(value, "-", 2)[0], ".", 3) {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	return strings.Count(strings.SplitN(value, "-", 2)[0], ".") == 2
}

func sanitizeAgentUpdateError(err error) string {
	if err == nil {
		return ""
	}
	message := strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(err.Error(), "\r", " "), "\n", " "))
	return shared.TruncateBytes(message, 300)
}

func downloadAgentUpdateMetadata(
	ctx context.Context,
	client *http.Client,
	base, credential, requestID string,
) ([]byte, error) {
	endpoint := base + "/api/v1/agent-updates/" + url.PathEscape(requestID) + "/metadata"
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("build metadata request")
	}
	request.Header.Set("Authorization", "Bearer "+credential)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "monitoring-agent/"+buildinfo.Version)
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("metadata download failed: network error")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("metadata download rejected: %s", agentUpdateHTTPError(response))
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, updater.MaxMetadataBytes+1))
	if err != nil {
		return nil, fmt.Errorf("metadata download interrupted")
	}
	if len(raw) == 0 || len(raw) > updater.MaxMetadataBytes {
		return nil, fmt.Errorf("metadata response size is invalid")
	}
	return raw, nil
}

func downloadAgentUpdateArtifact(
	ctx context.Context,
	client *http.Client,
	base, credential, requestID string,
	release updater.VerifiedRelease,
) ([]byte, error) {
	endpoint := base + "/api/v1/agent-updates/" + url.PathEscape(requestID) + "/artifact"
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("build artifact request")
	}
	request.Header.Set("Authorization", "Bearer "+credential)
	request.Header.Set("User-Agent", "monitoring-agent/"+buildinfo.Version)
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("artifact download failed: network error")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("artifact download rejected: %s", agentUpdateHTTPError(response))
	}
	if response.ContentLength >= 0 && response.ContentLength != release.SizeBytes {
		return nil, fmt.Errorf("artifact size does not match signed metadata")
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, release.SizeBytes+1))
	if err != nil {
		return nil, fmt.Errorf("artifact download interrupted")
	}
	if int64(len(raw)) != release.SizeBytes {
		return nil, fmt.Errorf("artifact size does not match signed metadata")
	}
	digest := sha256.Sum256(raw)
	if hex.EncodeToString(digest[:]) != release.Checksum {
		return nil, fmt.Errorf("artifact checksum does not match signed metadata")
	}
	return raw, nil
}

func agentUpdateHTTPError(response *http.Response) string {
	status := response.Status
	raw, _ := io.ReadAll(io.LimitReader(response.Body, maxAgentUpdateErrorBytes))
	var parsed struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(raw, &parsed) == nil && parsed.Error.Message != "" {
		return shared.TruncateBytes(status+": "+parsed.Error.Message, 240)
	}
	return status
}

func (runtime *Runtime) buildAgentUpdateAnnouncement() *protocol.AgentUpdateAnnouncement {
	if agentUpdatePlatformOS() != protocol.PlatformWindows {
		return nil
	}
	report := updater.ReadUpdateReport(fixedAgentUpdatePaths())
	if report == nil {
		return nil
	}
	return &protocol.AgentUpdateAnnouncement{
		RequestID: report.RequestID,
		State:     report.State,
		Version:   report.Version,
		Detail:    shared.TruncateBytes(report.Detail, 500),
	}
}

func (runtime *Runtime) confirmAgentUpdateAfterHandshake() {
	if agentUpdatePlatformOS() != protocol.PlatformWindows {
		return
	}
	paths := fixedAgentUpdatePaths()
	report := updater.ReadUpdateReport(paths)
	if report == nil || report.State != updater.StateAwaitingConfirmation {
		// Never take the helper update lock (or create its protected state
		// directory) during ordinary foreground runs without a pending update.
		return
	}
	if err := updater.ConfirmAfterServerHandshake(paths, agentUpdateCurrentVersion()); err != nil {
		runtime.log.Warn("agent update confirmation unavailable", map[string]any{"error": shared.TruncateBytes(err.Error(), 200)})
	}
}

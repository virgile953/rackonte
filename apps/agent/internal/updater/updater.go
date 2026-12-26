// Package updater implements the privileged Rackonte helper service base.
//
// The helper is a separate Windows service (RackonteAgentUpdater) that runs
// elevated so the unprivileged agent can never replace its own executable or
// delete services directly. It watches fixed, protected paths:
//
//   - uninstall marker: %ProgramData%\Rackonte\Agent\uninstall-request
//   - update request:    %ProgramData%\Rackonte\Agent\state\update-request.json
//   - update state:      %ProgramData%\Rackonte\Agent\state\update-state.json
//
// Uninstall processing is implemented here in full. Secure update processing
// (download verification, atomic replacement, rollback and durable state) is
// supplied by workstream I through Service.UpdateHandler; the fixed paths,
// locking/polling loop, ACL-checked marker reading and uninstall handling are
// intentionally kept in this base package so updates and uninstalls share one
// constrained helper.
package updater

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/virgile953/rackonte/apps/agent/internal/config"
	"github.com/virgile953/rackonte/apps/agent/internal/logging"
	"github.com/virgile953/rackonte/apps/agent/internal/platform"
)

const (
	MaxMarkerBytes      = 64 * 1024
	MaxUpdateRequest    = 256 * 1024
	DefaultPollInterval = 1 * time.Second
	DefaultStopTimeout  = 30 * time.Second
	DefaultUninstallAck = 2 * time.Second
)

var (
	// ErrRemoteManagementDisabled is returned when local policy forbids remote
	// uninstall/management.
	ErrRemoteManagementDisabled = errors.New("remote management is disabled by local configuration")
	// ErrConfigUnverifiable is returned when the helper cannot read the local
	// configuration to verify the remote management policy.
	ErrConfigUnverifiable = errors.New("unable to verify local remote management policy")
	// ErrUnsupported is returned for helper operations unavailable on the host.
	ErrUnsupported = errors.New("helper operation is not supported on this platform")
)

// UninstallMarker is the fixed marker JSON written by the agent:
// {"requestId","requestedBy","requestedAt"}. No paths or commands are accepted.
type UninstallMarker struct {
	RequestID   string `json:"requestId"`
	RequestedBy string `json:"requestedBy"`
	RequestedAt int64  `json:"requestedAt"`
}

// Paths are the fixed helper locations. They are never read from marker or
// request files; the helper uses platform defaults only.
type Paths struct {
	ConfigPath      string
	DataDir         string
	InstallBinary   string
	UpdateDir       string
	UpdateRequest   string
	UpdateState     string
	UninstallMarker string
	HelperService   string
	AgentService    string
}

// DefaultPaths returns the fixed protected locations for the current platform.
func DefaultPaths() Paths {
	return Paths{
		ConfigPath:      platform.DefaultConfigPath(),
		DataDir:         platform.DefaultDataDir(),
		InstallBinary:   platform.InstallBinaryPath(),
		UpdateDir:       platform.UpdateDir(),
		UpdateRequest:   platform.UpdateRequestPath(),
		UpdateState:     platform.UpdateStatePath(),
		UninstallMarker: platform.UninstallRequestPath(),
		HelperService:   platform.HelperServiceName,
		AgentService:    platform.ServiceName,
	}
}

// Validate checks that marker/update paths use the fixed basenames.
func (paths Paths) Validate() error {
	if err := platform.SingleFileName(filepath.Base(paths.UninstallMarker)); err != nil {
		return err
	}
	if filepath.Base(paths.UninstallMarker) != platform.UninstallRequestFileName {
		return fmt.Errorf("unexpected uninstall marker name %q", filepath.Base(paths.UninstallMarker))
	}
	if filepath.Base(paths.UpdateRequest) != platform.UpdateRequestFileName {
		return fmt.Errorf("unexpected update request name %q", filepath.Base(paths.UpdateRequest))
	}
	if filepath.Base(paths.UpdateState) != platform.UpdateStateFileName {
		return fmt.Errorf("unexpected update state name %q", filepath.Base(paths.UpdateState))
	}
	if strings.TrimSpace(paths.ConfigPath) == "" || strings.TrimSpace(paths.DataDir) == "" ||
		strings.TrimSpace(paths.InstallBinary) == "" || strings.TrimSpace(paths.UpdateDir) == "" {
		return fmt.Errorf("helper paths are incomplete")
	}
	if !filepath.IsAbs(paths.ConfigPath) {
		return fmt.Errorf("helper config path must be absolute")
	}
	return nil
}

// ParseUninstallMarker strictly decodes the marker JSON, rejecting unknown
// fields and oversized payloads.
func ParseUninstallMarker(raw []byte) (UninstallMarker, error) {
	var marker UninstallMarker
	if len(raw) > MaxMarkerBytes {
		return marker, fmt.Errorf("uninstall marker exceeds %d bytes", MaxMarkerBytes)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&marker); err != nil {
		return marker, fmt.Errorf("invalid uninstall marker: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return marker, fmt.Errorf("invalid uninstall marker: trailing data")
	}
	if strings.TrimSpace(marker.RequestID) == "" || len(marker.RequestID) > 128 {
		return marker, fmt.Errorf("uninstall marker requestId is invalid")
	}
	if len(marker.RequestedBy) > 128 {
		return marker, fmt.Errorf("uninstall marker requestedBy is invalid")
	}
	if marker.RequestedAt <= 0 {
		return marker, fmt.Errorf("uninstall marker requestedAt is invalid")
	}
	return marker, nil
}

// UpdateHandlerFunc processes the fixed update request file. Workstream I
// supplies the real implementation; when nil, the helper logs the pending
// request and leaves it in place.
type UpdateHandlerFunc func(ctx context.Context, paths Paths, logger *logging.Logger) error

// Operations are injectable privileged/system actions used by uninstall
// processing so policy and ordering are unit-testable without touching the
// host service manager.
type Operations struct {
	ServiceExists       func(name string) bool
	StopService         func(name string, timeout time.Duration) error
	DeleteService       func(name string) error
	RemoveEventLog      func(source string) error
	RemoveFile          func(path string) error
	RemoveDir           func(path string) error
	LoadConfig          func(path string) (config.Config, error)
	ServiceStopTimeout  time.Duration
	SkipServiceDeletion bool
}

// DefaultOperations returns the real platform operations.
func DefaultOperations() Operations {
	return defaultOperations()
}

func (ops Operations) serviceExists(name string) bool {
	if ops.ServiceExists != nil {
		return ops.ServiceExists(name)
	}
	return DefaultOperations().ServiceExists(name)
}

func (ops Operations) stopService(name string, timeout time.Duration) error {
	if ops.StopService != nil {
		return ops.StopService(name, timeout)
	}
	return DefaultOperations().StopService(name, timeout)
}

func (ops Operations) deleteService(name string) error {
	if ops.DeleteService != nil {
		return ops.DeleteService(name)
	}
	return DefaultOperations().DeleteService(name)
}

func (ops Operations) removeEventLog(source string) error {
	if ops.RemoveEventLog != nil {
		return ops.RemoveEventLog(source)
	}
	return DefaultOperations().RemoveEventLog(source)
}

func (ops Operations) removeFile(path string) error {
	if ops.RemoveFile != nil {
		return ops.RemoveFile(path)
	}
	return DefaultOperations().RemoveFile(path)
}

func (ops Operations) removeDir(path string) error {
	if ops.RemoveDir != nil {
		return ops.RemoveDir(path)
	}
	return DefaultOperations().RemoveDir(path)
}

func (ops Operations) loadConfig(path string) (config.Config, error) {
	if ops.LoadConfig != nil {
		return ops.LoadConfig(path)
	}
	return DefaultOperations().LoadConfig(path)
}

// CheckUninstallPolicy verifies local configuration does not disable remote
// management. Missing configuration (already removed) is allowed; unreadable
// or invalid configuration fails closed.
func CheckUninstallPolicy(paths Paths, ops Operations) error {
	cfg, err := ops.loadConfig(paths.ConfigPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if _, statErr := os.Stat(paths.ConfigPath); errors.Is(statErr, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("%w: %v", ErrConfigUnverifiable, err)
	}
	if cfg.LocalRestrictions != nil && cfg.LocalRestrictions.DisableRemoteManagement {
		return ErrRemoteManagementDisabled
	}
	return nil
}

// ProcessUninstall performs constrained remote self-uninstall using only the
// fixed paths. It stops/removes the agent service and helper service, removes
// the Windows event source, purges local config/data and removes the installed
// binary (scheduling locked-executable deletion for reboot).
func ProcessUninstall(
	ctx context.Context,
	paths Paths,
	marker UninstallMarker,
	logger *logging.Logger,
	ops Operations,
) error {
	if logger == nil {
		logger = logging.New("info")
	}
	if err := paths.Validate(); err != nil {
		return err
	}
	if err := CheckUninstallPolicy(paths, ops); err != nil {
		return err
	}
	_ = ctx
	logger.Info("processing remote uninstall request", map[string]any{
		"requestId":   marker.RequestID,
		"requestedBy": marker.RequestedBy,
		"requestedAt": marker.RequestedAt,
	})
	var errs []error
	record := func(step string, err error) {
		if err != nil {
			logger.Warn("uninstall step failed", map[string]any{"step": step, "error": err.Error()})
			errs = append(errs, fmt.Errorf("%s: %w", step, err))
		}
	}
	record("remove marker", ops.removeFile(paths.UninstallMarker))

	// Stop the agent gracefully first so a clean service stop is recorded and
	// the SCM recovery policy does not restart it.
	timeout := ops.ServiceStopTimeout
	if timeout <= 0 {
		timeout = DefaultStopTimeout
	}
	if ops.serviceExists(paths.AgentService) {
		record("stop agent service", ops.stopService(paths.AgentService, timeout))
	}
	record("delete agent service", ops.deleteService(paths.AgentService))
	record("remove event log source", ops.removeEventLog(platform.EventLogSource))

	// Close logger sinks before deleting the protected data directory so an
	// open Windows log file/directory handle cannot block removal. Logging after
	// this point still reaches stdout/stderr but not the closed file/event sinks.
	if logger != nil {
		_ = logger.Close()
	}
	// Purge local identity, buffered data, logs, state and update staging.
	if paths.ConfigPath != paths.DataDir && !platform.IsWithin(paths.DataDir, paths.ConfigPath) {
		record("remove config", ops.removeFile(paths.ConfigPath))
	}
	record("purge data directory", ops.removeDir(paths.DataDir))
	record("remove binary", ops.removeFile(paths.InstallBinary))
	if _, statErr := os.Stat(paths.InstallBinary); errors.Is(statErr, os.ErrNotExist) {
		record("remove install directory", ops.removeDir(filepath.Dir(paths.InstallBinary)))
	} else {
		logger.Info("binary is locked; deletion scheduled for next reboot, install directory retained", nil)
	}
	// Delete the helper service entry last; the running helper process exits
	// after processing this request and the SCM removes the marked service.
	if !ops.SkipServiceDeletion {
		record("delete helper service", ops.deleteService(paths.HelperService))
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	logger.Info("remote uninstall completed", map[string]any{
		"requestId":   marker.RequestID,
		"requestedBy": marker.RequestedBy,
	})
	return nil
}

// Service is the helper polling loop. It serializes uninstall and update
// requests; workstream I provides UpdateHandler.
type Service struct {
	Paths            Paths
	Logger           *logging.Logger
	Ops              Operations
	UpdateHandler    UpdateHandlerFunc
	ReconcileHandler UpdateHandlerFunc
	PollInterval     time.Duration
	UninstallDelay   time.Duration
	onAfterUninstall func()
}

// NewDefaultService creates the helper service using fixed platform paths and
// the default uninstall update handler seam.
func NewDefaultService(logger *logging.Logger) *Service {
	return NewDefaultServiceWithConfig(logger, "")
}

// NewDefaultServiceWithConfig builds the helper service using the same local
// agent configuration path as the installed agent. All privileged update,
// install and marker paths remain fixed; only the config path may be
// customized by the installer.
func NewDefaultServiceWithConfig(logger *logging.Logger, configPath string) *Service {
	paths := DefaultPaths()
	if trimmed := strings.TrimSpace(configPath); trimmed != "" {
		paths.ConfigPath = filepath.Clean(trimmed)
	}
	return &Service{
		Paths:            paths,
		Logger:           logger,
		Ops:              DefaultOperations(),
		UpdateHandler:    defaultUpdateHandler(),
		ReconcileHandler: defaultReconcileHandler(),
		PollInterval:     DefaultPollInterval,
		UninstallDelay:   DefaultUninstallAck,
	}
}

// AfterUninstall registers a callback invoked after an uninstall marker is
// processed (used by the Windows service wrapper to stop the helper cleanly).
func (service *Service) AfterUninstall(callback func()) {
	service.onAfterUninstall = callback
}

// Run polls the fixed marker and update request paths until ctx is canceled or
// an uninstall was processed.
func (service *Service) Run(ctx context.Context) error {
	if service.Logger == nil {
		service.Logger = logging.New("info")
	}
	if service.Paths.ConfigPath == "" {
		service.Paths = DefaultPaths()
	}
	if err := service.Paths.Validate(); err != nil {
		return err
	}
	if service.Ops.ServiceExists == nil && service.Ops.StopService == nil && service.Ops.DeleteService == nil {
		service.Ops = DefaultOperations()
	}
	interval := service.PollInterval
	if interval <= 0 {
		interval = DefaultPollInterval
	}
	stop, err := service.processOnce(ctx)
	if err != nil {
		return err
	}
	if stop {
		return nil
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	var lastUpdateNotice string
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			stop, err := service.processOnceWithUpdateNotice(ctx, &lastUpdateNotice)
			if err != nil {
				service.Logger.Warn("helper poll failed", map[string]any{"error": err.Error()})
			}
			if stop {
				return nil
			}
		}
	}
}

func (service *Service) processOnce(ctx context.Context) (bool, error) {
	var notice string
	return service.processOnceWithUpdateNotice(ctx, &notice)
}

func (service *Service) processOnceWithUpdateNotice(ctx context.Context, lastUpdateNotice *string) (bool, error) {
	if service.Paths.ConfigPath == "" {
		service.Paths = DefaultPaths()
	}
	// Uninstall markers take precedence over updates.
	handled, err := service.processUninstallMarker(ctx)
	if err != nil {
		return false, err
	}
	if handled {
		if service.onAfterUninstall != nil {
			service.onAfterUninstall()
		}
		return true, nil
	}
	service.processUpdateRequest(ctx, lastUpdateNotice)
	return false, nil
}

func (service *Service) processUninstallMarker(ctx context.Context) (bool, error) {
	markerPath := service.Paths.UninstallMarker
	if _, err := os.Lstat(markerPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, nil
	}
	raw, err := platform.ReadProtectedFile(markerPath, MaxMarkerBytes)
	if err != nil {
		service.Logger.Warn("uninstall marker rejected", map[string]any{"error": err.Error()})
		_ = service.Ops.removeFile(markerPath)
		return false, nil
	}
	marker, err := ParseUninstallMarker(raw)
	if err != nil {
		service.Logger.Warn("uninstall marker invalid", map[string]any{"error": err.Error()})
		_ = service.Ops.removeFile(markerPath)
		return false, nil
	}
	if service.UninstallDelay > 0 {
		timer := time.NewTimer(service.UninstallDelay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false, nil
		case <-timer.C:
		}
	}
	err = ProcessUninstall(ctx, service.Paths, marker, service.Logger, service.Ops)
	if err != nil {
		if errors.Is(err, ErrRemoteManagementDisabled) || errors.Is(err, ErrConfigUnverifiable) {
			service.Logger.Warn("uninstall marker refused by local policy", map[string]any{"error": err.Error()})
			_ = service.Ops.removeFile(markerPath)
			return false, nil
		}
		service.Logger.Error("uninstall completed with errors", map[string]any{"error": err.Error()})
		return true, nil
	}
	return true, nil
}

func (service *Service) processUpdateRequest(ctx context.Context, lastNotice *string) {
	requestPath := service.Paths.UpdateRequest
	info, err := os.Lstat(requestPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			service.Logger.Warn("update request unreadable", map[string]any{"error": err.Error()})
		}
		if service.ReconcileHandler != nil {
			if err := service.ReconcileHandler(ctx, service.Paths, service.Logger); err != nil {
				service.Logger.Warn("update reconcile failed", map[string]any{"error": err.Error()})
			}
		}
		return
	}
	if service.UpdateHandler == nil {
		notice := fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size())
		if lastNotice != nil && *lastNotice != notice {
			*lastNotice = notice
			service.Logger.Warn("update request pending but update handler is not configured", nil)
		}
		return
	}
	if err := service.UpdateHandler(ctx, service.Paths, service.Logger); err != nil {
		service.Logger.Error("update request processing failed", map[string]any{"error": err.Error()})
	}
}

// ReadUpdateRequest reads the fixed protected update request file with size,
// reparse-point and Windows ACL checks. Workstream I uses this instead of
// reading arbitrary paths from request contents.
func ReadUpdateRequest(paths Paths) ([]byte, error) {
	if err := paths.Validate(); err != nil {
		return nil, err
	}
	return platform.ReadProtectedFile(paths.UpdateRequest, MaxUpdateRequest)
}

// ReadUpdateState reads the durable helper state file using the same fixed
// protected path rules. A missing state file returns os.ErrNotExist.
func ReadUpdateState(paths Paths) ([]byte, error) {
	if err := paths.Validate(); err != nil {
		return nil, err
	}
	return platform.ReadProtectedFile(paths.UpdateState, MaxUpdateRequest)
}

// WriteUpdateState atomically persists durable helper state at the fixed
// protected state path (0600 on Linux, protected restricted DACL on Windows).
func WriteUpdateState(paths Paths, data []byte) error {
	if err := paths.Validate(); err != nil {
		return err
	}
	if len(data) > MaxUpdateRequest {
		return fmt.Errorf("update state exceeds %d bytes", MaxUpdateRequest)
	}
	return platform.SecureWriteFileAtomic(paths.UpdateState, data, 0o600)
}

// WriteUpdateRequest is a convenience for tests/workstream I to stage a fixed
// protected update request file atomically.
func WriteUpdateRequest(paths Paths, data []byte) error {
	if err := paths.Validate(); err != nil {
		return err
	}
	if len(data) > MaxUpdateRequest {
		return fmt.Errorf("update request exceeds %d bytes", MaxUpdateRequest)
	}
	return platform.SecureWriteFileAtomic(paths.UpdateRequest, data, 0o600)
}

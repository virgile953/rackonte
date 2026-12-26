// Package updater implements the privileged Rackonte helper service base.
//
// The helper is a separate Windows service (RackonteAgentUpdater) that runs
// elevated so the unprivileged agent can never replace its own executable or
// delete services directly. It watches fixed, protected paths:
//
//   - uninstall marker: %ProgramData%\Rackonte\Agent\state\uninstall-request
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
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	// DefaultConfirmationTimeout bounds awaiting_confirmation so a server
	// outage or lost agent handshake cannot block future updates forever. On
	// timeout the installed, locally verified version is kept in place and the
	// retained backup remains available for an explicit authorized rollback.
	DefaultConfirmationTimeout = 15 * time.Minute
	// DefaultConfirmationPollInterval is the helper's fast poll cadence while
	// durable state is awaiting_confirmation so server-confirmed updates become
	// durably completed almost immediately and rapid follow-up update/rollback
	// requests are accepted without waiting for the normal 1s/30s cadences.
	DefaultConfirmationPollInterval = 100 * time.Millisecond
	// DefaultConfirmationReconcileWait bounds the immediate post-update wait
	// for the restarted agent's server-handshake confirmation file.
	DefaultConfirmationReconcileWait = 5 * time.Second
	DefaultConfirmationReconcilePoll = 25 * time.Millisecond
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
		strings.TrimSpace(paths.InstallBinary) == "" || strings.TrimSpace(paths.UpdateDir) == "" ||
		strings.TrimSpace(paths.UpdateRequest) == "" || strings.TrimSpace(paths.UpdateState) == "" ||
		strings.TrimSpace(paths.UninstallMarker) == "" {
		return fmt.Errorf("helper paths are incomplete")
	}
	for _, value := range []string{
		paths.ConfigPath,
		paths.DataDir,
		paths.InstallBinary,
		paths.UpdateDir,
		paths.UpdateRequest,
		paths.UpdateState,
		paths.UninstallMarker,
	} {
		if strings.ContainsRune(value, 0) {
			return fmt.Errorf("helper path contains NUL")
		}
		if !filepath.IsAbs(value) {
			return fmt.Errorf("helper paths must be absolute: %q", value)
		}
	}
	if strings.ContainsRune(filepath.Base(paths.InstallBinary), 0) {
		return fmt.Errorf("helper install binary is invalid")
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
	if err := decodeStrictJSON(raw, &marker); err != nil {
		return marker, fmt.Errorf("invalid uninstall marker: %w", err)
	}
	if strings.TrimSpace(marker.RequestID) == "" || len(marker.RequestID) > 128 || strings.ContainsAny(marker.RequestID, "\x00\r\n") {
		return marker, fmt.Errorf("uninstall marker requestId is invalid")
	}
	if len(marker.RequestedBy) > 128 || strings.ContainsAny(marker.RequestedBy, "\x00\r\n") {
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
	// LaunchRemoteUninstallHelper, when non-nil, launches a protected
	// temporary copy of the installed helper executable that finishes
	// uninstall after this process exits (Windows service remote uninstall).
	LaunchRemoteUninstallHelper func() error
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

// CheckUninstallPolicy verifies local configuration exists, is protected and
// does not disable remote management. Missing, unreadable, insecure or invalid
// configuration fails closed so a deleted/corrupted config cannot silently
// enable remote uninstall/update.
func CheckUninstallPolicy(paths Paths, ops Operations) error {
	cfg, err := ops.loadConfig(paths.ConfigPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%w: local configuration is missing", ErrConfigUnverifiable)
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
// binary/install leftovers. On Windows the default operations launch the
// protected temporary helper for lock-safe cleanup; fixed installed paths are
// never scheduled for reboot deletion.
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
	releaseLock, lockErr := AcquireUpdateLock(paths)
	if lockErr != nil {
		return lockErr
	}
	lockReleased := false
	releaseLockOnce := func() {
		if !lockReleased {
			releaseLock()
			lockReleased = true
		}
	}
	defer releaseLockOnce()
	_ = ctx
	logger.Info("processing remote uninstall request", map[string]any{
		"requestId":   marker.RequestID,
		"requestedBy": marker.RequestedBy,
		"requestedAt": marker.RequestedAt,
	})
	if ops.LaunchRemoteUninstallHelper != nil {
		if err := ops.LaunchRemoteUninstallHelper(); err != nil {
			return fmt.Errorf("launch remote uninstall helper: %w", err)
		}
		// The protected temporary copy waits for this process to exit and then
		// performs the cleanup. Leave the fixed marker, services and files in
		// place so interruption can retry; this process exits to release the
		// installed executable image.
		logger.Info("remote uninstall helper launched; exiting to release installed executable", map[string]any{"requestId": marker.RequestID})
		return nil
	}
	var errs []error
	loggerClosed := false
	record := func(step string, err error) {
		if err != nil {
			if !loggerClosed {
				logger.Warn("uninstall step failed", map[string]any{"step": step, "error": err.Error()})
			}
			errs = append(errs, fmt.Errorf("%s: %w", step, err))
		}
	}

	// Keep the fixed marker in place until cleanup has progressed far enough
	// that an interruption can no longer be lost; the marker is removed only
	// after the data directory is purged and immediately before deleting the
	// helper service entry.
	// Stop the agent gracefully first so a clean service stop is recorded and
	// the SCM recovery policy does not restart it.
	timeout := ops.ServiceStopTimeout
	if timeout <= 0 {
		timeout = DefaultStopTimeout
	}
	if ops.serviceExists(paths.AgentService) {
		if err := ops.stopService(paths.AgentService, timeout); err != nil {
			record("stop agent service", err)
			return errors.Join(errs...)
		}
	}
	if err := ops.deleteService(paths.AgentService); err != nil {
		record("delete agent service", err)
		return errors.Join(errs...)
	}
	if err := ops.removeEventLog(platform.EventLogSource); err != nil {
		record("remove event log source", err)
		return errors.Join(errs...)
	}

	// Remove helper state and install leftovers, then the installed binary;
	// keep a custom config file and the marker/data directory until purge
	// succeeds so a failed purge can still be retried with a verifiable local
	// policy configuration. Never schedule the fixed installed path for reboot
	// deletion (a reinstall could be deleted on first boot).
	record("clear pending reboot deletions", ClearPendingRebootDeletions(
		[]string{filepath.Dir(paths.InstallBinary), paths.DataDir},
		paths.ConfigPath,
		platform.TrustedReleaseKeysPath(),
	))
	record("remove helper state", CleanupHelperState(paths, ops.removeFile))
	record("remove install leftovers", CleanupInstallLeftovers(paths, ops.removeFile))
	record("remove binary", ops.removeFile(paths.InstallBinary))
	if _, statErr := os.Stat(paths.InstallBinary); errors.Is(statErr, os.ErrNotExist) {
		record("remove install directory", ops.removeDir(filepath.Dir(paths.InstallBinary)))
	} else {
		logger.Info("binary is still present or locked; install directory retained for retry", nil)
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}

	// Close logger sinks before deleting the protected data directory so an
	// open Windows log file/directory handle cannot block removal. Do not log
	// through the closed logger after this point; errors are returned to the
	// caller for retry.
	if logger != nil {
		_ = logger.Close()
		loggerClosed = true
	}
	// Release the fixed update lock handle before deleting the state/data
	// directory it lives in (Windows cannot delete an open file).
	releaseLockOnce()
	markerPayload, _ := json.Marshal(marker)
	markerPayload = append(markerPayload, '\n')
	if purgeErr := ops.removeDir(paths.DataDir); purgeErr != nil {
		record("purge data directory", purgeErr)
		// Best effort to restore the marker so a later retry can finish the
		// uninstall after the obstruction is removed.
		_ = platform.SecureWriteFileAtomic(paths.UninstallMarker, markerPayload, 0o600)
		return errors.Join(errs...)
	}
	if err := ops.removeFile(paths.UninstallMarker); err != nil && !errors.Is(err, os.ErrNotExist) {
		record("remove marker", err)
		return errors.Join(errs...)
	}
	if paths.ConfigPath != paths.DataDir && !platform.IsWithin(paths.DataDir, paths.ConfigPath) {
		if err := ops.removeFile(paths.ConfigPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			record("remove config", err)
			_ = platform.SecureWriteFileAtomic(paths.UninstallMarker, markerPayload, 0o600)
			return errors.Join(errs...)
		}
		RemoveEmptyCustomConfigDir(paths.ConfigPath, paths.DataDir)
	}
	// Delete the helper service entry last; the running helper process exits
	// after processing this request and the SCM removes the marked service.
	if !ops.SkipServiceDeletion {
		if err := ops.deleteService(paths.HelperService); err != nil {
			record("delete helper service", err)
			return errors.Join(errs...)
		}
	}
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

	confirmationPollInterval time.Duration
	reconcileIdleInterval    time.Duration
	reconciledOnce           bool
	lastReconcileAt          time.Time
	lastInputFingerprint     string
	lastPollError            string
	lastPollErrorAt          time.Time
	suppressedPollErrors     int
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
	var lastUpdateNotice string
	for {
		timer := time.NewTimer(service.nextPollInterval(interval))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
		stop, err := service.processOnceWithUpdateNotice(ctx, &lastUpdateNotice)
		if err != nil {
			service.logPollError(err)
		}
		if stop {
			return nil
		}
	}
}

func (service *Service) nextPollInterval(base time.Duration) time.Duration {
	if base <= 0 {
		base = DefaultPollInterval
	}
	if state, existed, err := LoadUpdateState(service.Paths); err == nil && existed &&
		state.State == StateAwaitingConfirmation {
		fast := service.confirmationPollInterval
		if fast <= 0 {
			fast = DefaultConfirmationPollInterval
		}
		if fast < base {
			return fast
		}
	}
	return base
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
	if err := platform.VerifyProtectedDir(filepath.Dir(markerPath)); err != nil {
		return false, fmt.Errorf("uninstall marker directory is not protected: %w", err)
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
		if errors.Is(err, ErrUpdateBusy) {
			service.Logger.Info("uninstall marker deferred until active update completes", nil)
			return false, nil
		}
		// Keep the helper service running and the fixed marker in place so a
		// later poll can retry idempotent cleanup after a transient failure.
		service.logRepeatedError("uninstall step failed; will retry", err)
		return false, nil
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
		if service.shouldRunReconcile() {
			service.reconcileNow(ctx)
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
		service.logRepeatedError("update request processing failed", err)
		return
	}
	service.finalizeAwaitingConfirmation(ctx)
}

func (service *Service) reconcileNow(ctx context.Context) {
	if service.ReconcileHandler == nil {
		service.markReconciled()
		return
	}
	// Capture the input fingerprint before reconciling. If confirmation or
	// state files change while reconciliation is in flight, the next poll sees
	// the difference and retries instead of sleeping for the idle interval.
	fingerprint := helperInputFingerprint(service.Paths)
	if err := service.ReconcileHandler(ctx, service.Paths, service.Logger); err != nil {
		if !errors.Is(err, ErrUpdateBusy) {
			service.logRepeatedError("update reconcile failed", err)
		}
		return
	}
	service.reconciledOnce = true
	service.lastReconcileAt = time.Now()
	service.lastInputFingerprint = fingerprint
}

func (service *Service) finalizeAwaitingConfirmation(ctx context.Context) {
	if service.ReconcileHandler == nil {
		return
	}
	if _, err := os.Lstat(service.Paths.UpdateRequest); err == nil {
		return
	}
	deadline := time.Now().Add(DefaultConfirmationReconcileWait)
	for {
		state, existed, err := LoadUpdateState(service.Paths)
		if err != nil || !existed || state.State != StateAwaitingConfirmation {
			return
		}
		if _, err := os.Lstat(ConfirmationPath(service.Paths)); err == nil {
			service.reconcileNow(ctx)
			next, existed, err := LoadUpdateState(service.Paths)
			if err != nil || !existed || next.State != StateAwaitingConfirmation {
				return
			}
		}
		if !time.Now().Before(deadline) {
			return
		}
		timer := time.NewTimer(DefaultConfirmationReconcilePoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// helperInputFingerprint captures lightweight stat metadata for the fixed
// helper input files so the idle polling loop can skip expensive ACL-checked
// reconciles until state, staging or confirmation files change. It never reads
// file contents.
func helperInputFingerprint(paths Paths) string {
	var builder strings.Builder
	for _, path := range []string{
		paths.UpdateRequest,
		paths.UpdateState,
		ConfirmationPath(paths),
		StagedMetadataPath(paths),
		StagedArtifactPath(paths),
		VerifiedStagedPath(paths),
		SafetyArtifactPath(paths),
		SafetyMetadataPath(paths),
	} {
		info, err := os.Lstat(path)
		if err != nil {
			builder.WriteString("|missing")
			continue
		}
		fmt.Fprintf(&builder, "|%d:%d:%d", info.Mode(), info.Size(), info.ModTime().UnixNano())
	}
	return builder.String()
}

func (service *Service) shouldRunReconcile() bool {
	if !service.reconciledOnce || service.lastReconcileAt.IsZero() {
		return true
	}
	if helperInputFingerprint(service.Paths) != service.lastInputFingerprint {
		return true
	}
	interval := service.reconcileIdleInterval
	if interval <= 0 {
		interval = 30 * time.Second
	}
	return time.Since(service.lastReconcileAt) >= interval
}

func (service *Service) markReconciled() {
	service.reconciledOnce = true
	service.lastReconcileAt = time.Now()
	service.lastInputFingerprint = helperInputFingerprint(service.Paths)
}

func (service *Service) logPollError(err error) {
	service.logRepeatedError("helper poll failed", err)
}

func (service *Service) logRepeatedError(message string, err error) {
	if service.Logger == nil || err == nil {
		return
	}
	key := message + "|" + err.Error()
	now := time.Now()
	if key == service.lastPollError && !service.lastPollErrorAt.IsZero() && now.Sub(service.lastPollErrorAt) < 5*time.Minute {
		service.suppressedPollErrors++
		return
	}
	fields := map[string]any{"error": err.Error()}
	if service.suppressedPollErrors > 0 {
		fields["suppressed"] = service.suppressedPollErrors
	}
	service.Logger.Warn(message, fields)
	service.lastPollError = key
	service.lastPollErrorAt = now
	service.suppressedPollErrors = 0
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
